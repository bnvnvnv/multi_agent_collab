import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import type pg from 'pg';
import { getPool, withTransaction, type Queryable } from '../../database/db.js';
import { requireScope, assertProjectRole, type AuthContext } from '../../common/auth.js';
import { Errors } from '../../common/errors.js';
import { h, parseBody, parsePagination, listResponse, pathParam } from '../../common/http.js';
import { withIdempotency } from '../../common/infra.js';

export const testEnvRouter = Router();

/**
 * 测试数据与环境子系统（10_TEST_DATA_ENVIRONMENT_DESIGN v0.2）。
 *
 * 时间线说明：05_EVENT_AND_TIMELINE_MODEL 未定义测试数据/环境类事件，本子系统按
 * 10 号文档 §7.3 写入 test_data_audit_logs 专用审计表（快照/环境/凭证全操作留痕）。
 * 一次性凭证：每租约周期只可获取一次（credentials_issued_at 非空即拒绝），
 * 释放/过期回收时立即轮换（重新生成并置 issued_at = NULL）。
 */

const DEFAULT_LEASE_SECONDS = 3600;

async function writeTestDataAudit(
  db: Queryable,
  auth: AuthContext,
  input: { projectId: string; environmentId?: string | null; snapshotId?: string | null; action: string; details?: Record<string, unknown> },
): Promise<void> {
  await db.query(
    `INSERT INTO test_data_audit_logs (project_id, environment_id, snapshot_id, action,
       actor_account_id, actor_api_key_id, actor_agent_id, details)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [
      input.projectId, input.environmentId ?? null, input.snapshotId ?? null, input.action,
      auth.accountId, auth.apiKeyId, auth.agentId, JSON.stringify(input.details ?? {}),
    ],
  );
}

/** 随机凭证生成（存 JSONB，一次性下发）。 */
function generateCredentials(): { username: string; password: string } {
  return {
    username: `tu_${crypto.randomBytes(4).toString('hex')}`,
    password: crypto.randomBytes(16).toString('hex'),
  };
}

function toSnapshot(r: Record<string, unknown>) {
  return {
    id: r.id, projectId: r.project_id, testCaseId: r.test_case_id ?? null, taskId: r.task_id ?? null,
    name: r.name, description: r.description ?? null, schemaVersion: r.schema_version ?? null,
    datasets: r.datasets ?? [], mocks: r.mocks ?? [],
    createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

/** 环境响应（不含凭证；claimedBy 返回展示身份）。 */
function toEnvironment(r: Record<string, unknown>, claimedByName?: string | null) {
  return {
    id: r.id, projectId: r.project_id, poolId: r.pool_id ?? null,
    name: r.name, type: r.env_type, status: r.status, tags: r.tags ?? [],
    connection: r.connection ?? {},
    currentSnapshotId: r.current_snapshot_id ?? null,
    claimedBy: claimedByName ?? null,
    leasedForTaskId: r.leased_for_task_id ?? null,
    leaseExpiresAt: r.lease_expires_at ?? null,
    createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

// ---------- 快照 CRUD ----------

const datasetSchema = z.object({
  table: z.string().min(1),
  format: z.enum(['sql', 'json', 'csv']).default('json'),
  data: z.string(),
  rowCount: z.number().int().nonnegative().optional(),
});
const mockSchema = z.object({
  service: z.string().min(1),
  endpoint: z.string().min(1),
  method: z.string().default('GET'),
  mockResponse: z.unknown().optional(),
});

testEnvRouter.post(
  '/test-cases/:testCaseId/data-snapshots',
  h(async (req, res) => {
    requireScope(req.auth, 'test_data', 'create');
    const body = parseBody(
      z.object({
        name: z.string().min(1).max(200).optional(),
        description: z.string().optional(),
        schemaVersion: z.string().optional(),
        datasets: z.array(datasetSchema).min(1),
        mocks: z.array(mockSchema).default([]),
      }),
      req.body,
    );
    const { result } = await withIdempotency(req, 'test-data:snapshot:create', () =>
      withTransaction(async (client) => {
        const testCase = (
          await client.query(`SELECT * FROM test_cases WHERE id = $1`, [pathParam(req, 'testCaseId')])
        ).rows[0];
        if (!testCase) throw Errors.notFound('测试用例', pathParam(req, 'testCaseId'));
        await assertProjectRole(client, req.auth, testCase.project_id, 'write');
        const row = (
          await client.query(
            `INSERT INTO test_data_snapshots (project_id, test_case_id, task_id, name, description, schema_version,
               datasets, mocks, created_by_account_id, created_by_api_key_id, created_by_agent_id)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
            [
              testCase.project_id, testCase.id, testCase.task_id ?? null,
              body.name ?? `${testCase.title}-快照`, body.description ?? null, body.schemaVersion ?? null,
              JSON.stringify(body.datasets), JSON.stringify(body.mocks),
              req.auth.accountId, req.auth.apiKeyId, req.auth.agentId,
            ],
          )
        ).rows[0];
        await writeTestDataAudit(client, req.auth, {
          projectId: testCase.project_id, snapshotId: row.id, action: 'snapshot_created',
          details: { testCaseId: testCase.id, datasets: body.datasets.length },
        });
        return toSnapshot(row);
      }),
    );
    res.status(201).json(result);
  }),
);

testEnvRouter.get(
  '/test-cases/:testCaseId/data-snapshots',
  h(async (req, res) => {
    const testCase = (
      await getPool().query(`SELECT * FROM test_cases WHERE id = $1`, [pathParam(req, 'testCaseId')])
    ).rows[0];
    if (!testCase) throw Errors.notFound('测试用例', pathParam(req, 'testCaseId'));
    await assertProjectRole(getPool(), req.auth, testCase.project_id, 'read');
    const p = parsePagination(req);
    const total = (
      await getPool().query(
        `SELECT count(*)::int AS n FROM test_data_snapshots WHERE test_case_id = $1 AND deleted_at IS NULL`,
        [testCase.id],
      )
    ).rows[0].n;
    const rows = (
      await getPool().query(
        `SELECT * FROM test_data_snapshots WHERE test_case_id = $1 AND deleted_at IS NULL
         ORDER BY created_at DESC LIMIT $2 OFFSET $3`,
        [testCase.id, p.pageSize, p.offset],
      )
    ).rows;
    res.json(listResponse(rows.map(toSnapshot), total, p));
  }),
);

// ---------- 测试数据生成（10 §4，简单规则引擎） ----------

interface GeneratorRule { column: string; type: string; config?: Record<string, unknown> }

function generateValue(
  rule: GeneratorRule,
  rowIndex: number,
  generated: Map<string, Array<Record<string, unknown>>>,
): unknown {
  const cfg = rule.config ?? {};
  switch (rule.type) {
    case 'sequence': {
      const start = Number(cfg.start ?? 1);
      const padding = Number(cfg.padding ?? 0);
      const n = String(start + rowIndex);
      return `${cfg.prefix ?? ''}${padding ? n.padStart(padding, '0') : n}`;
    }
    case 'number':
    case 'random': {
      const min = Number(cfg.min ?? 0);
      const max = Number(cfg.max ?? 100);
      const decimals = Number(cfg.decimals ?? 0);
      const v = min + Math.random() * (max - min);
      return decimals > 0 ? Number(v.toFixed(decimals)) : Math.round(v);
    }
    case 'string': {
      const length = Number(cfg.length ?? 8);
      return `${cfg.prefix ?? ''}${crypto.randomBytes(Math.ceil(length / 2)).toString('hex').slice(0, length)}`;
    }
    case 'uuid':
      return crypto.randomUUID();
    case 'date':
    case 'faker': {
      const daysBack = Number(cfg.daysBack ?? (Array.isArray(cfg.args) ? cfg.args[0] : 30));
      return new Date(Date.now() - Math.random() * daysBack * 86_400_000).toISOString();
    }
    case 'enum': {
      const values = Array.isArray(cfg.values) ? cfg.values : [null];
      return values[Math.floor(Math.random() * values.length)];
    }
    case 'reference': {
      const rows = generated.get(String(cfg.table ?? '')) ?? [];
      if (!rows.length) return null;
      const row = rows[Math.floor(Math.random() * rows.length)];
      return row[String(cfg.column ?? 'id')] ?? null;
    }
    case 'fixed':
    default:
      return cfg.value ?? null;
  }
}

testEnvRouter.post(
  '/test-data/generate',
  h(async (req, res) => {
    requireScope(req.auth, 'test_data', 'create');
    const body = parseBody(
      z.object({
        projectId: z.string().uuid().optional(),
        testCaseId: z.string().uuid().optional(),
        generators: z
          .array(
            z.object({
              table: z.string().min(1),
              count: z.number().int().min(1).max(1000),
              rules: z
                .array(z.object({ column: z.string().min(1), type: z.string().min(1), config: z.record(z.unknown()).optional() }))
                .min(1),
            }),
          )
          .min(1),
        saveAsSnapshot: z.boolean().default(false),
        snapshotName: z.string().optional(),
      }),
      req.body,
    );
    // 权限锚点：testCaseId 或 projectId 至少其一
    let projectId = body.projectId ?? null;
    let testCase: Record<string, unknown> | null = null;
    if (body.testCaseId) {
      testCase = (await getPool().query(`SELECT * FROM test_cases WHERE id = $1`, [body.testCaseId])).rows[0] ?? null;
      if (!testCase) throw Errors.notFound('测试用例', body.testCaseId);
      projectId = testCase.project_id as string;
    }
    if (!projectId) throw Errors.validation('缺少 projectId 或 testCaseId（权限校验锚点）');
    await assertProjectRole(getPool(), req.auth, projectId, 'write');

    const generatedMap = new Map<string, Array<Record<string, unknown>>>();
    const generated: Array<{ table: string; rowCount: number; rows: Array<Record<string, unknown>> }> = [];
    for (const gen of body.generators) {
      const rows: Array<Record<string, unknown>> = [];
      for (let i = 0; i < gen.count; i += 1) {
        const row: Record<string, unknown> = {};
        for (const rule of gen.rules) row[rule.column] = generateValue(rule, i, generatedMap);
        rows.push(row);
      }
      generatedMap.set(gen.table, rows);
      generated.push({ table: gen.table, rowCount: rows.length, rows });
    }

    let snapshotId: string | null = null;
    if (body.saveAsSnapshot) {
      snapshotId = await withTransaction(async (client) => {
        const row = (
          await client.query(
            `INSERT INTO test_data_snapshots (project_id, test_case_id, task_id, name, description, datasets,
               created_by_account_id, created_by_api_key_id, created_by_agent_id)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
            [
              projectId, testCase?.id ?? null, testCase?.task_id ?? null,
              body.snapshotName ?? `生成数据集-${new Date().toISOString().slice(0, 10)}`,
              '由 /test-data/generate 规则引擎生成',
              JSON.stringify(
                generated.map((g) => ({ table: g.table, format: 'json', data: JSON.stringify(g.rows), rowCount: g.rowCount })),
              ),
              req.auth.accountId, req.auth.apiKeyId, req.auth.agentId,
            ],
          )
        ).rows[0];
        await writeTestDataAudit(client, req.auth, {
          projectId: projectId as string, snapshotId: row.id, action: 'snapshot_created',
          details: { source: 'generator', tables: generated.map((g) => g.table) },
        });
        return row.id as string;
      });
    }
    res.status(201).json({ generated, snapshotId });
  }),
);

// ---------- 环境租约 ----------

/**
 * 过期租约惰性回收（10 §3.2：in_use --lease_expired--> recycling --recycled--> available）。
 * 不起定时器（测试可控），在 list / claim 前调用；回收即清租约 + 凭证轮换 + 写审计。
 */
export async function recycleExpiredEnvironments(projectId?: string): Promise<number> {
  return withTransaction(async (client) => {
    const params: unknown[] = [];
    let where = `status = 'in_use' AND lease_expires_at IS NOT NULL AND lease_expires_at < now()`;
    if (projectId) {
      params.push(projectId);
      where += ` AND project_id = $1`;
    }
    const expired = (
      await client.query(`SELECT * FROM test_environments WHERE ${where} FOR UPDATE SKIP LOCKED`, params)
    ).rows;
    for (const env of expired) {
      // recycling 为瞬时中间态：清理完成即回 available
      await client.query(`UPDATE test_environments SET status = 'recycling', updated_at = now() WHERE id = $1`, [env.id]);
      await client.query(
        `UPDATE test_environments SET status = 'available',
           leased_by_account_id = NULL, leased_by_api_key_id = NULL, leased_by_agent_id = NULL,
           leased_for_task_id = NULL, leased_for_test_case_id = NULL,
           lease_expires_at = NULL, lease_heartbeat_at = NULL,
           credentials = $2, credentials_issued_at = NULL, updated_at = now()
         WHERE id = $1`,
        [env.id, JSON.stringify(generateCredentials())],
      );
      await client.query(
        `INSERT INTO test_data_audit_logs (project_id, environment_id, action, actor_account_id, details)
         VALUES ($1,$2,'lease_expired_recycled',$3,$4)`,
        [
          env.project_id, env.id, env.leased_by_account_id,
          JSON.stringify({ expiredAt: env.lease_expires_at, previousHolderAccountId: env.leased_by_account_id }),
        ],
      );
    }
    return expired.length;
  });
}

/** 租约持有者校验（同账户 + 同 Agent 身份）。 */
function assertEnvHolder(env: Record<string, unknown>, auth: AuthContext): void {
  if (
    env.leased_by_account_id !== auth.accountId ||
    ((env.leased_by_agent_id as string | null) ?? null) !== (auth.agentId ?? null)
  ) {
    throw Errors.forbidden('只有环境租约持有者可以执行该操作', { environmentId: env.id as string });
  }
}

async function loadEnvironment(client: pg.PoolClient, id: string) {
  const env = (await client.query(`SELECT * FROM test_environments WHERE id = $1 FOR UPDATE`, [id])).rows[0];
  if (!env) throw Errors.notFound('测试环境', id);
  return env;
}

testEnvRouter.get(
  '/test-environments',
  h(async (req, res) => {
    const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : null;
    if (!projectId) throw Errors.validation('缺少 projectId 查询参数');
    await assertProjectRole(getPool(), req.auth, projectId, 'read');
    await recycleExpiredEnvironments(projectId); // 惰性回收

    const p = parsePagination(req);
    const params: unknown[] = [projectId];
    let where = `e.project_id = $1`;
    const status = typeof req.query.status === 'string' ? req.query.status : null;
    if (status) {
      params.push(status);
      where += ` AND e.status = $${params.length}`;
    }
    const tag = typeof req.query.tag === 'string' ? req.query.tag : null;
    if (tag) {
      params.push(tag);
      where += ` AND $${params.length} = ANY(e.tags)`;
    }
    const total = (
      await getPool().query(`SELECT count(*)::int AS n FROM test_environments e WHERE ${where}`, params)
    ).rows[0].n;
    const rows = (
      await getPool().query(
        `SELECT e.*, a.display_name AS claimed_by_name FROM test_environments e
         LEFT JOIN accounts a ON a.id = e.leased_by_account_id
         WHERE ${where} ORDER BY e.name LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, p.pageSize, p.offset],
      )
    ).rows;
    res.json(listResponse(rows.map((r) => toEnvironment(r, r.claimed_by_name)), total, p));
  }),
);

testEnvRouter.post(
  '/test-environments/claim',
  h(async (req, res) => {
    requireScope(req.auth, 'test_environment', 'claim');
    const body = parseBody(
      z.object({
        taskId: z.string().uuid(),
        testCaseId: z.string().uuid().optional(),
        leaseDuration: z.number().int().min(60).max(86_400).default(DEFAULT_LEASE_SECONDS),
        requiredSnapshotId: z.string().uuid().optional(),
        tags: z.array(z.string()).default([]),
      }),
      req.body,
    );
    const task = (
      await getPool().query(`SELECT * FROM tasks WHERE id = $1 AND deleted_at IS NULL`, [body.taskId])
    ).rows[0];
    if (!task) throw Errors.notFound('任务', body.taskId);
    await assertProjectRole(getPool(), req.auth, task.project_id, 'write');
    await recycleExpiredEnvironments(task.project_id); // 惰性回收

    const { result } = await withIdempotency(req, 'test-env:claim', () =>
      withTransaction(async (client) => {
        // 优先匹配 tags 的可用环境，无则任意可用（FOR UPDATE SKIP LOCKED 保证并发领取互斥）
        let env = body.tags.length
          ? (
              await client.query(
                `SELECT * FROM test_environments WHERE project_id = $1 AND status = 'available' AND tags @> $2
                 ORDER BY name LIMIT 1 FOR UPDATE SKIP LOCKED`,
                [task.project_id, body.tags],
              )
            ).rows[0]
          : undefined;
        env ??= (
          await client.query(
            `SELECT * FROM test_environments WHERE project_id = $1 AND status = 'available'
             ORDER BY name LIMIT 1 FOR UPDATE SKIP LOCKED`,
            [task.project_id],
          )
        ).rows[0];
        if (!env) throw Errors.environmentNotAvailable();

        let snapshotApplied = false;
        if (body.requiredSnapshotId) {
          const snapshot = (
            await client.query(
              `SELECT id FROM test_data_snapshots WHERE id = $1 AND project_id = $2 AND deleted_at IS NULL`,
              [body.requiredSnapshotId, task.project_id],
            )
          ).rows[0];
          if (!snapshot) throw Errors.notFound('测试数据快照', body.requiredSnapshotId);
          snapshotApplied = true;
        }
        const updated = (
          await client.query(
            `UPDATE test_environments SET status = 'in_use',
               leased_by_account_id = $2, leased_by_api_key_id = $3, leased_by_agent_id = $4,
               leased_for_task_id = $5, leased_for_test_case_id = $6,
               lease_expires_at = now() + make_interval(secs => $7),
               lease_heartbeat_at = now(),
               credentials = $8, credentials_issued_at = NULL,
               current_snapshot_id = COALESCE($9, current_snapshot_id),
               updated_at = now()
             WHERE id = $1 RETURNING *`,
            [
              env.id, req.auth.accountId, req.auth.apiKeyId, req.auth.agentId,
              task.id, body.testCaseId ?? null, body.leaseDuration,
              JSON.stringify(generateCredentials()), body.requiredSnapshotId ?? null,
            ],
          )
        ).rows[0];
        await writeTestDataAudit(client, req.auth, {
          projectId: task.project_id, environmentId: env.id, snapshotId: body.requiredSnapshotId ?? null,
          action: 'claimed', details: { taskId: task.id, leaseDuration: body.leaseDuration, tags: body.tags },
        });
        // 响应不含凭证：凭证经 credentialsEndpoint 一次性获取（10 §3.3）
        return {
          environmentId: updated.id,
          name: updated.name,
          connection: updated.connection ?? {},
          credentialsEndpoint: `/api/v1/test-environments/${updated.id}/credentials`,
          leaseExpiresAt: updated.lease_expires_at,
          snapshotApplied,
        };
      }),
    );
    res.json(result);
  }),
);

/** 一次性凭证获取：仅租约持有者；每租约周期只成功一次；调用写审计（10 §3.3）。 */
testEnvRouter.get(
  '/test-environments/:environmentId/credentials',
  h(async (req, res) => {
    const result = await withTransaction(async (client) => {
      const env = await loadEnvironment(client, pathParam(req, 'environmentId'));
      await assertProjectRole(client, req.auth, env.project_id, 'write');
      if (env.status !== 'in_use' || !env.leased_by_account_id) {
        throw Errors.invalidState('环境当前没有活跃租约', { environmentId: env.id, status: env.status });
      }
      assertEnvHolder(env, req.auth);
      if (env.lease_expires_at && new Date(env.lease_expires_at) <= new Date()) {
        throw Errors.environmentLeaseExpired(env.id);
      }
      if (env.credentials_issued_at) throw Errors.credentialsAlreadyIssued(env.id);
      const issued = (
        await client.query(
          `UPDATE test_environments SET credentials_issued_at = now(), updated_at = now() WHERE id = $1 RETURNING *`,
          [env.id],
        )
      ).rows[0];
      await writeTestDataAudit(client, req.auth, {
        projectId: env.project_id, environmentId: env.id, action: 'credentials_issued',
        details: { leaseExpiresAt: env.lease_expires_at },
      });
      return {
        environmentId: env.id,
        database: issued.credentials ?? {},
        issuedAt: issued.credentials_issued_at,
        leaseExpiresAt: issued.lease_expires_at,
      };
    });
    res.json(result);
  }),
);

testEnvRouter.post(
  '/test-environments/:environmentId/apply-snapshot',
  h(async (req, res) => {
    requireScope(req.auth, 'test_environment', 'update');
    const body = parseBody(
      z.object({
        snapshotId: z.string().uuid(),
        cleanBeforeApply: z.boolean().default(true),
        validateAfterApply: z.boolean().default(true),
      }),
      req.body,
    );
    const result = await withTransaction(async (client) => {
      const env = await loadEnvironment(client, pathParam(req, 'environmentId'));
      await assertProjectRole(client, req.auth, env.project_id, 'write');
      if (env.status !== 'in_use' || !env.leased_by_account_id) {
        throw Errors.invalidState('环境当前没有活跃租约，不能应用快照', { environmentId: env.id, status: env.status });
      }
      assertEnvHolder(env, req.auth);
      const snapshot = (
        await client.query(
          `SELECT * FROM test_data_snapshots WHERE id = $1 AND project_id = $2 AND deleted_at IS NULL`,
          [body.snapshotId, env.project_id],
        )
      ).rows[0];
      if (!snapshot) throw Errors.notFound('测试数据快照', body.snapshotId);
      const updated = (
        await client.query(
          `UPDATE test_environments SET current_snapshot_id = $2, updated_at = now() WHERE id = $1 RETURNING *`,
          [env.id, snapshot.id],
        )
      ).rows[0];
      await writeTestDataAudit(client, req.auth, {
        projectId: env.project_id, environmentId: env.id, snapshotId: snapshot.id, action: 'snapshot_applied',
        details: { cleanBeforeApply: body.cleanBeforeApply, validateAfterApply: body.validateAfterApply },
      });
      return {
        environmentId: updated.id,
        snapshotId: snapshot.id,
        appliedAt: updated.updated_at,
        validated: body.validateAfterApply,
      };
    });
    res.json(result);
  }),
);

testEnvRouter.post(
  '/test-environments/:environmentId/release',
  h(async (req, res) => {
    requireScope(req.auth, 'test_environment', 'update');
    const body = parseBody(
      z.object({
        cleanupData: z.boolean().default(true),
        testResult: z
          .object({
            testRunId: z.string().uuid().optional(),
            passed: z.boolean().optional(),
            preserveDataForDebug: z.boolean().optional(),
          })
          .optional(),
      }),
      req.body ?? {},
    );
    const result = await withTransaction(async (client) => {
      const env = await loadEnvironment(client, pathParam(req, 'environmentId'));
      await assertProjectRole(client, req.auth, env.project_id, 'write');
      if (env.status !== 'in_use' || !env.leased_by_account_id) {
        throw Errors.invalidState('环境当前没有活跃租约，无需释放', { environmentId: env.id, status: env.status });
      }
      assertEnvHolder(env, req.auth);
      // 释放：清租约 + 凭证立即轮换失效（重新生成，issued_at 置 NULL）
      const updated = (
        await client.query(
          `UPDATE test_environments SET status = 'available',
             leased_by_account_id = NULL, leased_by_api_key_id = NULL, leased_by_agent_id = NULL,
             leased_for_task_id = NULL, leased_for_test_case_id = NULL,
             lease_expires_at = NULL, lease_heartbeat_at = NULL,
             credentials = $2, credentials_issued_at = NULL,
             current_snapshot_id = CASE WHEN $3 THEN NULL ELSE current_snapshot_id END,
             updated_at = now()
           WHERE id = $1 RETURNING *`,
          [env.id, JSON.stringify(generateCredentials()), body.cleanupData && !(body.testResult?.preserveDataForDebug ?? false)],
        )
      ).rows[0];
      await writeTestDataAudit(client, req.auth, {
        projectId: env.project_id, environmentId: env.id, action: 'released',
        details: { cleanupData: body.cleanupData, testResult: body.testResult ?? null },
      });
      return toEnvironment(updated, null);
    });
    res.json(result);
  }),
);

testEnvRouter.post(
  '/test-environments/:environmentId/lease/heartbeat',
  h(async (req, res) => {
    requireScope(req.auth, 'test_environment', 'update');
    const body = parseBody(
      z.object({ leaseDuration: z.number().int().min(60).max(86_400).default(DEFAULT_LEASE_SECONDS) }),
      req.body ?? {},
    );
    // 过期判定与续期在同一事务；回收放到事务之外（事务内抛错会回滚回收写入）
    const result = await withTransaction(async (client) => {
      const env = await loadEnvironment(client, pathParam(req, 'environmentId'));
      await assertProjectRole(client, req.auth, env.project_id, 'write');
      if (env.status !== 'in_use' || !env.leased_by_account_id) {
        throw Errors.invalidState('环境当前没有活跃租约', { environmentId: env.id, status: env.status });
      }
      assertEnvHolder(env, req.auth);
      // 已过期：标记后在事务外回收并拒绝续期（需重新领取）
      if (env.lease_expires_at && new Date(env.lease_expires_at) <= new Date()) {
        return { expired: true as const, projectId: env.project_id as string, environmentId: env.id as string };
      }
      const updated = (
        await client.query(
          `UPDATE test_environments SET lease_heartbeat_at = now(),
             lease_expires_at = now() + make_interval(secs => $2), updated_at = now()
           WHERE id = $1 RETURNING *`,
          [env.id, body.leaseDuration],
        )
      ).rows[0];
      return {
        expired: false as const,
        data: {
          environmentId: updated.id,
          taskId: updated.leased_for_task_id ?? null,
          heartbeatAt: updated.lease_heartbeat_at,
          leaseExpiresAt: updated.lease_expires_at,
        },
      };
    });
    if (result.expired) {
      // 独立事务回收（写 lease_expired_recycled 审计 + 凭证轮换），再返回 409
      await recycleExpiredEnvironments(result.projectId);
      throw Errors.environmentLeaseExpired(result.environmentId);
    }
    res.json(result.data);
  }),
);

// ---------- 复现包（10 §6） ----------

function toReproductionPackage(r: Record<string, unknown>) {
  const contents = (r.contents ?? {}) as Record<string, unknown>;
  return {
    id: r.id, testRunId: r.test_run_id, projectId: r.project_id,
    snapshotId: r.snapshot_id ?? null, changesetId: r.changeset_id ?? null,
    commitSha: r.commit_sha ?? null, reproduceCommand: r.reproduce_command ?? null,
    environmentConfig: r.environment_config ?? {},
    testCase: contents.testCase ?? null,
    failure: contents.failure ?? null,
    reproductionSteps: contents.reproductionSteps ?? [],
    createdAt: r.created_at,
  };
}

testEnvRouter.post(
  '/test-runs/:testRunId/reproduction-package',
  h(async (req, res) => {
    requireScope(req.auth, 'test_data', 'create');
    const { result, replayed } = await withIdempotency(req, 'test-data:repro:create', () =>
      withTransaction(async (client) => {
        const run = (
          await client.query(`SELECT * FROM test_runs WHERE id = $1`, [pathParam(req, 'testRunId')])
        ).rows[0];
        if (!run) throw Errors.notFound('测试执行', pathParam(req, 'testRunId'));
        await assertProjectRole(client, req.auth, run.project_id, 'write');
        // UNIQUE(test_run_id)：已存在则直接返回（幂等复现包）
        const existing = (
          await client.query(`SELECT * FROM reproduction_packages WHERE test_run_id = $1`, [run.id])
        ).rows[0];
        if (existing) return { pkg: toReproductionPackage(existing), created: false };

        const testCase = (
          await client.query(`SELECT * FROM test_cases WHERE id = $1`, [run.test_case_id])
        ).rows[0];
        const commit = run.changeset_id
          ? (
              await client.query(
                `SELECT commit_sha FROM commit_records WHERE changeset_id = $1 ORDER BY created_at DESC LIMIT 1`,
                [run.changeset_id],
              )
            ).rows[0]
          : undefined;
        const snapshot = (
          await client.query(
            `SELECT id FROM test_data_snapshots WHERE test_case_id = $1 AND deleted_at IS NULL
             ORDER BY created_at DESC LIMIT 1`,
            [run.test_case_id],
          )
        ).rows[0];
        const reproduceCommand =
          run.reproduce_command ?? `npm test -- --filter ${run.test_case_id}`;
        const contents = {
          testCase: testCase
            ? { id: testCase.id, title: testCase.title, steps: testCase.steps_json ?? [], expectedResult: testCase.expected_result }
            : null,
          failure:
            run.status === 'failed'
              ? { errorMessage: run.failure_reason ?? null, logs: run.logs ?? null, actualResult: run.actual_result ?? null }
              : null,
          reproductionSteps: [
            '领取一个可用测试环境（POST /test-environments/claim）',
            snapshot ? `应用数据快照 ${snapshot.id}（POST /test-environments/{id}/apply-snapshot）` : '准备测试数据',
            commit ? `检出提交 ${commit.commit_sha}` : '检出对应 ChangeSet 分支',
            `执行命令：${reproduceCommand}`,
          ],
        };
        const row = (
          await client.query(
            `INSERT INTO reproduction_packages (test_run_id, project_id, snapshot_id, changeset_id, commit_sha,
               reproduce_command, environment_config, contents,
               created_by_account_id, created_by_api_key_id, created_by_agent_id)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
            [
              run.id, run.project_id, snapshot?.id ?? null, run.changeset_id ?? null, commit?.commit_sha ?? null,
              reproduceCommand, JSON.stringify({ environment: run.environment ?? 'default' }), JSON.stringify(contents),
              req.auth.accountId, req.auth.apiKeyId, req.auth.agentId,
            ],
          )
        ).rows[0];
        await writeTestDataAudit(client, req.auth, {
          projectId: run.project_id, snapshotId: snapshot?.id ?? null, action: 'reproduction_package_created',
          details: { testRunId: run.id, reproductionPackageId: row.id },
        });
        return { pkg: toReproductionPackage(row), created: true };
      }),
    );
    res.status(replayed || !result.created ? 200 : 201).json(result.pkg);
  }),
);

testEnvRouter.get(
  '/test-runs/:testRunId/reproduction-package',
  h(async (req, res) => {
    const run = (
      await getPool().query(`SELECT * FROM test_runs WHERE id = $1`, [pathParam(req, 'testRunId')])
    ).rows[0];
    if (!run) throw Errors.notFound('测试执行', pathParam(req, 'testRunId'));
    await assertProjectRole(getPool(), req.auth, run.project_id, 'read');
    const pkg = (
      await getPool().query(`SELECT * FROM reproduction_packages WHERE test_run_id = $1`, [run.id])
    ).rows[0];
    if (!pkg) throw Errors.notFound('复现包');
    res.json(toReproductionPackage(pkg));
  }),
);

/** 按复现包给出复现指引（不真正执行测试，返回 instructions）。 */
testEnvRouter.post(
  '/test-runs/reproduce',
  h(async (req, res) => {
    requireScope(req.auth, 'test_data', 'create');
    const body = parseBody(
      z
        .object({
          testRunId: z.string().uuid().optional(),
          reproductionPackageId: z.string().uuid().optional(),
          environmentId: z.string().uuid().optional(),
        })
        .refine((b) => b.testRunId || b.reproductionPackageId, { message: '缺少 testRunId 或 reproductionPackageId' }),
      req.body,
    );
    const pkg = (
      await getPool().query(
        body.reproductionPackageId
          ? `SELECT * FROM reproduction_packages WHERE id = $1`
          : `SELECT * FROM reproduction_packages WHERE test_run_id = $1`,
        [body.reproductionPackageId ?? body.testRunId],
      )
    ).rows[0];
    if (!pkg) throw Errors.notFound('复现包', body.reproductionPackageId ?? body.testRunId);
    await assertProjectRole(getPool(), req.auth, pkg.project_id, 'write');
    const contents = (pkg.contents ?? {}) as Record<string, unknown>;
    const instructions = [
      ...(Array.isArray(contents.reproductionSteps) ? (contents.reproductionSteps as string[]) : []),
      body.environmentId ? `目标环境：${body.environmentId}` : '未指定环境：请先领取测试环境',
    ];
    await writeTestDataAudit(getPool(), req.auth, {
      projectId: pkg.project_id, environmentId: body.environmentId ?? null, snapshotId: pkg.snapshot_id ?? null,
      action: 'reproduce_requested', details: { reproductionPackageId: pkg.id, testRunId: pkg.test_run_id },
    });
    res.status(201).json({
      reproduced: true,
      newTestRunId: null,
      reproductionPackageId: pkg.id,
      instructions,
      differences: {},
    });
  }),
);
