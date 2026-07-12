import crypto from 'node:crypto';
import { Router, type Request } from 'express';
import { z } from 'zod';
import { getPool, withTransaction, type Queryable } from '../../database/db.js';
import { requireScope, assertProjectRole, type AuthContext } from '../../common/auth.js';
import { Errors } from '../../common/errors.js';
import { h, parseBody, parsePagination, listResponse, pathParam } from '../../common/http.js';
import { withIdempotency, writeTimeline } from '../../common/infra.js';
import { appLogger } from '../../observability/logger.js';
import {
  recordRuntimeWorkerError,
  recordRuntimeWorkerSuccess,
} from '../../observability/workers.js';
import {
  decryptEnvironmentCredentials,
  encryptEnvironmentCredentials,
  getTestEnvironmentCapability,
  requireTestEnvironmentProvider,
} from './capability.js';
import type {
  DatabaseCredentials,
  PublicDatabaseConnection,
  SnapshotDataset,
} from './docker-postgres-provider.js';
import { enqueueAcceptanceJob } from '../runner/runner-jobs.js';

export const testEnvRouter = Router();

/** 测试数据与真实隔离环境子系统（10_TEST_DATA_ENVIRONMENT_DESIGN v0.2）。 */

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
    const { result } = await withIdempotency(req, 'test-data:snapshot:create', async (client) => {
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
      },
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

interface StoredEnvironmentCredentials {
  database: DatabaseCredentials;
}

type EnvironmentOperationType = 'provision' | 'apply_snapshot' | 'release' | 'recycle';
const ENVIRONMENT_OPERATION_LEASE_SECONDS = 600;

interface ProvisionOperationReservation {
  replay: null;
  operation: Record<string, unknown>;
  token: string;
  task: Record<string, unknown>;
  environment: Record<string, unknown>;
  snapshot: Record<string, unknown> | null;
  generation: number;
}

type EnvironmentOperationReplay =
  | { state: 'succeeded'; response: Record<string, unknown> }
  | { state: 'running'; operationId: string; leaseExpiresAt: string };

function sha256(value: string): string {
  return `sha256:${crypto.createHash('sha256').update(value).digest('hex')}`;
}

function operationIdentity(req: Request, operationType: EnvironmentOperationType) {
  const suppliedKey = typeof req.headers['idempotency-key'] === 'string'
    ? req.headers['idempotency-key'].trim()
    : '';
  const key = suppliedKey || req.requestId;
  const subject = req.auth.agentId
    ? `agent:${req.auth.agentId}`
    : `api-key:${req.auth.apiKeyId}`;
  const requestHash = crypto.createHash('sha256')
    .update(`${req.method} ${req.baseUrl}${req.path}\n${JSON.stringify(req.body ?? {})}`)
    .digest('hex');
  return { key, subject, requestHash, operationType };
}

function assertOperationToken(operation: Record<string, unknown>, rawToken: string): void {
  if (
    operation.status !== 'running'
    || operation.lease_token_hash !== sha256(rawToken)
    || new Date(operation.lease_expires_at as string).getTime() <= Date.now()
  ) {
    throw Errors.conflict('TEST_ENV_OPERATION_LEASE_LOST', '测试环境操作租约已失效，不能提交外部副作用结果', {
      operationId: operation.id,
      environmentId: operation.environment_id,
    });
  }
}

function replayEnvironmentOperation(
  operation: Record<string, unknown>,
  requestHash: string,
): EnvironmentOperationReplay {
  if (operation.request_hash !== requestHash) {
    throw Errors.conflict('IDEMPOTENCY_KEY_REUSED', '同一 Idempotency-Key 被用于不同测试环境请求');
  }
  if (operation.status === 'succeeded' && operation.response_json) {
    return { state: 'succeeded', response: operation.response_json as Record<string, unknown> };
  }
  if (operation.status === 'running') {
    return {
      state: 'running',
      operationId: operation.id as string,
      leaseExpiresAt: new Date(operation.lease_expires_at as string).toISOString(),
    };
  }
  throw Errors.conflict('TEST_ENV_OPERATION_FAILED', '相同幂等请求此前执行失败，请使用新的 Idempotency-Key', {
    operationId: operation.id,
    errorCode: operation.error_code ?? null,
  });
}

async function awaitEnvironmentOperation(
  replay: EnvironmentOperationReplay,
  requestHash: string,
): Promise<Record<string, unknown>> {
  if (replay.state === 'succeeded') return replay.response;
  const waitMs = Math.min(
    300_000,
    Math.max(10_000, Number(process.env.TEST_ENV_IDEMPOTENCY_WAIT_MS ?? 180_000)),
  );
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    const operation = (
      await getPool().query('SELECT * FROM test_environment_operations WHERE id = $1', [replay.operationId])
    ).rows[0];
    if (!operation) throw Errors.conflict('TEST_ENV_OPERATION_LOST', '幂等测试环境操作记录不存在');
    const current = replayEnvironmentOperation(operation, requestHash);
    if (current.state === 'succeeded') return current.response;
  }
  throw Errors.conflict('TEST_ENV_OPERATION_IN_PROGRESS', '同一测试环境操作仍在执行', {
    operationId: replay.operationId,
    leaseExpiresAt: replay.leaseExpiresAt,
  });
}

async function failEnvironmentOperation(
  operationId: string,
  rawToken: string,
  details: Record<string, unknown>,
  options: { resetToAvailable: boolean },
): Promise<void> {
  await withTransaction(async (client) => {
    const operation = (
      await client.query('SELECT * FROM test_environment_operations WHERE id = $1 FOR UPDATE', [operationId])
    ).rows[0];
    if (!operation || operation.status !== 'running' || operation.lease_token_hash !== sha256(rawToken)) return;
    await client.query(
      `UPDATE test_environment_operations
          SET status = 'failed', error_code = $2, error_details = $3,
              completed_at = now(), updated_at = now()
        WHERE id = $1`,
      [operation.id, String(details.operation ?? 'provider_failure'), JSON.stringify(details)],
    );
    if (options.resetToAvailable) {
      await client.query(
        `UPDATE test_environments
            SET status = 'available', connection = '{}'::jsonb, current_snapshot_id = NULL,
                leased_by_account_id = NULL, leased_by_api_key_id = NULL, leased_by_agent_id = NULL,
                leased_for_task_id = NULL, leased_for_test_case_id = NULL,
                lease_expires_at = NULL, lease_heartbeat_at = NULL, lease_duration_seconds = NULL,
                credentials = NULL, credentials_issued_at = NULL,
                credential_ciphertext = NULL, credential_iv = NULL, credential_tag = NULL,
                provider_name = NULL, provider_resource_id = NULL, provider_state = '{}'::jsonb,
                provisioned_at = NULL, updated_at = now()
          WHERE id = $1 AND status = 'maintenance' AND provider_generation = $2`,
        [operation.environment_id, operation.generation],
      );
    } else {
      await client.query(
        `UPDATE test_environments
            SET status = 'error', lease_expires_at = LEAST(COALESCE(lease_expires_at, now()), now()),
                updated_at = now()
          WHERE id = $1 AND provider_generation = $2`,
        [operation.environment_id, operation.generation],
      );
    }
  });
}

function assertLeaseHolder(environment: Record<string, unknown>, auth: AuthContext): void {
  if (
    environment.leased_by_account_id !== auth.accountId
    || environment.leased_by_api_key_id !== auth.apiKeyId
    || (environment.leased_by_agent_id ?? null) !== (auth.agentId ?? null)
  ) {
    throw Errors.forbidden('只有当前测试环境租约持有者可以执行该操作', {
      environmentId: environment.id,
      projectId: environment.project_id,
    });
  }
}

function assertActiveLease(environment: Record<string, unknown>, auth: AuthContext): void {
  assertLeaseHolder(environment, auth);
  if (environment.status !== 'in_use' || !environment.lease_expires_at) {
    throw Errors.invalidState('测试环境当前没有有效租约', {
      environmentId: environment.id,
      status: environment.status,
    });
  }
  if (new Date(environment.lease_expires_at as string).getTime() <= Date.now()) {
    throw Errors.environmentLeaseExpired(environment.id as string);
  }
}

function environmentConnection(environment: Record<string, unknown>): PublicDatabaseConnection {
  const connection = (environment.connection ?? {}) as { database?: Partial<PublicDatabaseConnection> };
  const database = connection.database;
  if (
    !database
    || typeof database.host !== 'string'
    || typeof database.port !== 'number'
    || typeof database.database !== 'string'
  ) {
    throw Errors.serverConfiguration('测试环境连接元数据不完整', { environmentId: environment.id });
  }
  return database as PublicDatabaseConnection;
}

function environmentCredentials(environment: Record<string, unknown>): StoredEnvironmentCredentials {
  if (
    typeof environment.credential_ciphertext !== 'string'
    || typeof environment.credential_iv !== 'string'
    || typeof environment.credential_tag !== 'string'
  ) {
    throw Errors.serverConfiguration('测试环境缺少加密凭证', { environmentId: environment.id });
  }
  return decryptEnvironmentCredentials<StoredEnvironmentCredentials>(
    environment.id as string,
    Number(environment.provider_generation),
    {
      ciphertext: environment.credential_ciphertext,
      iv: environment.credential_iv,
      tag: environment.credential_tag,
    },
  );
}

function providerFailure(operation: string, cause?: unknown): never {
  const providerMessage = cause instanceof Error ? cause.message.slice(0, 2_000) : null;
  throw Errors.serverConfiguration('真实测试环境 Provider 操作失败', { operation, providerMessage });
}

async function writeSystemRecycleFacts(environment: Record<string, unknown>, success: boolean): Promise<void> {
  const pool = getPool();
  await withTransaction(async (client) => {
    await client.query(
      `INSERT INTO test_data_audit_logs (project_id, environment_id, action, details)
       VALUES ($1,$2,$3,$4)`,
      [
        environment.project_id,
        environment.id,
        success ? 'environment_recycled' : 'environment_recycle_failed',
        JSON.stringify({ providerResourceId: environment.provider_resource_id, actor: 'system' }),
      ],
    );
    const timeline = (
      await client.query(
        `INSERT INTO timeline_events (
           project_id, event_type, target_type, target_id, actor_display_name, summary, payload
         ) VALUES ($1,$2,'test_environment',$3,'system',$4,$5) RETURNING id`,
        [
          environment.project_id,
          success ? 'test_environment.recycled' : 'test_environment.recycle_failed',
          environment.id,
          success
            ? `测试环境「${environment.name}」租约到期并完成真实资源回收`
            : `测试环境「${environment.name}」真实资源回收失败，已隔离等待重试`,
          JSON.stringify({ providerResourceId: environment.provider_resource_id }),
        ],
      )
    ).rows[0];
    await client.query(
      `INSERT INTO event_outbox (event_type, payload) VALUES ($1,$2)`,
      [
        success ? 'test_environment.recycled' : 'test_environment.recycle_failed',
        JSON.stringify({
          eventId: timeline.id,
          projectId: environment.project_id,
          targetType: 'test_environment',
          targetId: environment.id,
          providerResourceId: environment.provider_resource_id,
        }),
      ],
    );
  });
}

/** 过期租约只在真实资源销毁成功后回到 available；失败资源进入 error 并由后续轮询重试。 */
export async function recycleExpiredEnvironments(projectId?: string): Promise<number> {
  const provider = requireTestEnvironmentProvider();
  const params: unknown[] = [];
  let projectFilter = '';
  if (projectId) {
    params.push(projectId);
    projectFilter = `AND project_id = $${params.length}`;
  }
  const candidates = (
    await getPool().query(
      `SELECT id FROM test_environments
        WHERE provider_name = 'docker-postgres' AND provider_resource_id IS NOT NULL
          AND lease_expires_at <= now() AND status IN ('in_use','error') ${projectFilter}
        ORDER BY lease_expires_at LIMIT 50`,
      params,
    )
  ).rows;
  let recycled = 0;
  for (const candidate of candidates) {
    const token = crypto.randomBytes(32).toString('base64url');
    const reserved = await withTransaction(async (client) => {
      const environment = (
        await client.query(
          `SELECT * FROM test_environments
            WHERE id = $1 AND provider_resource_id IS NOT NULL
              AND lease_expires_at <= now() AND status IN ('in_use','error')
            FOR UPDATE`,
          [candidate.id],
        )
      ).rows[0];
      if (!environment) return undefined;
      const active = (
        await client.query(
          `SELECT id FROM test_environment_operations
            WHERE environment_id = $1 AND status = 'running' FOR UPDATE`,
          [environment.id],
        )
      ).rows[0];
      if (active) return undefined;
      const operation = (
        await client.query(
          `INSERT INTO test_environment_operations
             (environment_id, project_id, operation_type, generation, snapshot_id,
              lease_token_hash, lease_expires_at, idempotency_subject, idempotency_key,
              request_hash, request_json, provider_resource_id)
           VALUES ($1,$2,'recycle',$3,$4,$5,
                   now() + make_interval(secs => $6),'system:testenv-recycler',$7,$8,'{}'::jsonb,$9)
           RETURNING *`,
          [
            environment.id,
            environment.project_id,
            environment.provider_generation,
            environment.current_snapshot_id,
            sha256(token),
            ENVIRONMENT_OPERATION_LEASE_SECONDS,
            crypto.randomUUID(),
            crypto.createHash('sha256').update(`${environment.id}:${environment.provider_generation}`).digest('hex'),
            environment.provider_resource_id,
          ],
        )
      ).rows[0];
      await client.query(
        `UPDATE test_environments SET status = 'recycling', updated_at = now() WHERE id = $1`,
        [environment.id],
      );
      return { environment, operation };
    });
    if (!reserved) continue;
    try {
      await provider.destroy(reserved.environment.provider_resource_id as string);
      await withTransaction(async (client) => {
        const operation = (
          await client.query('SELECT * FROM test_environment_operations WHERE id = $1 FOR UPDATE', [reserved.operation.id])
        ).rows[0];
        assertOperationToken(operation, token);
        const cleared = await client.query(
          `UPDATE test_environments
            SET status = 'available', connection = '{}'::jsonb, current_snapshot_id = NULL,
                leased_by_account_id = NULL, leased_by_api_key_id = NULL, leased_by_agent_id = NULL,
                leased_for_task_id = NULL, leased_for_test_case_id = NULL,
                lease_expires_at = NULL, lease_heartbeat_at = NULL, lease_duration_seconds = NULL,
                credentials = NULL, credentials_issued_at = NULL,
                credential_ciphertext = NULL, credential_iv = NULL, credential_tag = NULL,
                provider_name = NULL, provider_resource_id = NULL, provider_state = '{}'::jsonb,
                provisioned_at = NULL, last_health_check_at = now(), updated_at = now()
           WHERE id = $1 AND status = 'recycling' AND provider_generation = $2
             AND provider_resource_id = $3`,
          [reserved.environment.id, operation.generation, operation.provider_resource_id],
        );
        if (cleared.rowCount !== 1) {
          throw Errors.conflict('TEST_ENV_OPERATION_STALE', '回收操作对应的环境代次已失效', {
            environmentId: reserved.environment.id,
          });
        }
        await client.query(
          `UPDATE test_environment_operations
              SET status = 'succeeded', response_json = $2, completed_at = now(), updated_at = now()
            WHERE id = $1`,
          [operation.id, JSON.stringify({ environmentId: reserved.environment.id, status: 'available' })],
        );
      });
      recycled += 1;
      await writeSystemRecycleFacts(reserved.environment, true);
    } catch {
      await failEnvironmentOperation(
        reserved.operation.id,
        token,
        { operation: 'recycle', providerResourceId: reserved.environment.provider_resource_id },
        { resetToAvailable: false },
      );
      await writeSystemRecycleFacts(reserved.environment, false);
    }
  }
  return recycled;
}

/** Reconcile operation leases and Docker labels after process/container crashes. */
export async function reconcileTestEnvironmentResources(): Promise<void> {
  const provider = requireTestEnvironmentProvider();
  let resources = await provider.listManagedResources();
  const staleOperations = (
    await getPool().query(
      `SELECT id FROM test_environment_operations
        WHERE status = 'running' AND lease_expires_at <= now()
        ORDER BY lease_expires_at LIMIT 50`,
    )
  ).rows;
  for (const candidate of staleOperations) {
    const takeoverToken = crypto.randomBytes(32).toString('base64url');
    const operation = await withTransaction(async (client) => (
      await client.query(
        `UPDATE test_environment_operations
            SET lease_token_hash = $2,
                lease_expires_at = now() + make_interval(secs => $3), updated_at = now()
          WHERE id = $1 AND status = 'running' AND lease_expires_at <= now()
          RETURNING *`,
        [candidate.id, sha256(takeoverToken), ENVIRONMENT_OPERATION_LEASE_SECONDS],
      )
    ).rows[0] as Record<string, unknown> | undefined);
    if (!operation) continue;

    const matching = resources.filter((resource) =>
      resource.environmentId === operation.environment_id
      && resource.generation === Number(operation.generation));
    const resourceIds = new Set([
      ...matching.map((resource) => resource.resourceId),
      ...(typeof operation.provider_resource_id === 'string' ? [operation.provider_resource_id] : []),
    ]);
    if (operation.operation_type === 'provision') {
      let destroyed = true;
      for (const resourceId of resourceIds) {
        destroyed = await provider.destroy(resourceId).then(() => destroyed, () => false);
      }
      await failEnvironmentOperation(
        operation.id as string,
        takeoverToken,
        { operation: 'stale_provision_reconciled', resourceIds: [...resourceIds] },
        { resetToAvailable: destroyed },
      );
      continue;
    }
    if (operation.operation_type === 'release' || operation.operation_type === 'recycle') {
      let destroyed = true;
      for (const resourceId of resourceIds) {
        destroyed = await provider.destroy(resourceId).then(() => destroyed, () => false);
      }
      if (!destroyed) {
        await failEnvironmentOperation(
          operation.id as string,
          takeoverToken,
          { operation: 'stale_destroy_retry_failed', resourceIds: [...resourceIds] },
          { resetToAvailable: false },
        );
        continue;
      }
      await withTransaction(async (client) => {
        const current = (
          await client.query('SELECT * FROM test_environment_operations WHERE id = $1 FOR UPDATE', [operation.id])
        ).rows[0];
        assertOperationToken(current, takeoverToken);
        await client.query(
          `UPDATE test_environments
              SET status = 'available', connection = '{}'::jsonb, current_snapshot_id = NULL,
                  leased_by_account_id = NULL, leased_by_api_key_id = NULL, leased_by_agent_id = NULL,
                  leased_for_task_id = NULL, leased_for_test_case_id = NULL,
                  lease_expires_at = NULL, lease_heartbeat_at = NULL, lease_duration_seconds = NULL,
                  credentials = NULL, credentials_issued_at = NULL,
                  credential_ciphertext = NULL, credential_iv = NULL, credential_tag = NULL,
                  provider_name = NULL, provider_resource_id = NULL, provider_state = '{}'::jsonb,
                  provisioned_at = NULL, last_health_check_at = now(), updated_at = now()
            WHERE id = $1 AND provider_generation = $2 AND status IN ('recycling','error')`,
          [current.environment_id, current.generation],
        );
        await client.query(
          `UPDATE test_environment_operations
              SET status = 'succeeded', response_json = $2, completed_at = now(), updated_at = now()
            WHERE id = $1`,
          [current.id, JSON.stringify({ environmentId: current.environment_id, status: 'available', recovered: true })],
        );
      });
      continue;
    }
    await failEnvironmentOperation(
      operation.id as string,
      takeoverToken,
      { operation: 'stale_snapshot_apply_quarantined' },
      { resetToAvailable: false },
    );
  }

  resources = await provider.listManagedResources();
  const environments = (
    await getPool().query(
      `SELECT e.*,
              EXISTS (
                SELECT 1 FROM test_environment_operations operation
                 WHERE operation.environment_id = e.id AND operation.status = 'running'
                   AND operation.lease_expires_at > now()
              ) AS has_active_operation
         FROM test_environments e
        WHERE e.provider_name = 'docker-postgres' OR e.status IN ('in_use','recycling','maintenance','error')`,
    )
  ).rows;
  const matchedResourceIds = new Set<string>();
  const activeOperations = (
    await getPool().query(
      `SELECT environment_id, generation, provider_resource_id
         FROM test_environment_operations
        WHERE status = 'running' AND lease_expires_at > now()`,
    )
  ).rows;
  for (const operation of activeOperations) {
    for (const resource of resources) {
      if (
        (operation.provider_resource_id && resource.resourceId === operation.provider_resource_id)
        || (
          resource.environmentId === operation.environment_id
          && resource.generation === Number(operation.generation)
        )
      ) {
        matchedResourceIds.add(resource.resourceId);
      }
    }
  }
  for (const environment of environments) {
    const matching = resources.find((resource) =>
      resource.resourceId === environment.provider_resource_id
      && resource.environmentId === environment.id
      && resource.generation === Number(environment.provider_generation));
    if (matching) matchedResourceIds.add(matching.resourceId);
    if (environment.status === 'maintenance' && environment.has_active_operation) continue;
    if (environment.status !== 'in_use') continue;
    if (!matching || matching.health !== 'healthy') {
      await getPool().query(
        `UPDATE test_environments
            SET status = 'error', lease_expires_at = now(), last_health_check_at = now(),
                provider_state = jsonb_set(provider_state, '{health}', to_jsonb($2::text)), updated_at = now()
          WHERE id = $1 AND status = 'in_use' AND provider_generation = $3`,
        [environment.id, matching?.health ?? 'missing', environment.provider_generation],
      );
    } else {
      await getPool().query(
        `UPDATE test_environments
            SET last_health_check_at = now(),
                provider_state = jsonb_set(provider_state, '{health}', '"healthy"'::jsonb), updated_at = now()
          WHERE id = $1 AND status = 'in_use' AND provider_generation = $2`,
        [environment.id, environment.provider_generation],
      );
    }
  }
  for (const resource of resources) {
    if (!matchedResourceIds.has(resource.resourceId)) {
      await provider.destroy(resource.resourceId).catch(() => undefined);
    }
  }
}

let recycleTimer: NodeJS.Timeout | null = null;
let recycleCycle: Promise<void> | null = null;

async function runTestEnvironmentCycle(): Promise<void> {
  await reconcileTestEnvironmentResources();
  await recycleExpiredEnvironments();
  recordRuntimeWorkerSuccess('test_environment');
}

function scheduleTestEnvironmentCycle(): void {
  if (recycleCycle) return;
  recycleCycle = runTestEnvironmentCycle()
    .catch((error) => {
      recordRuntimeWorkerError('test_environment', error);
      appLogger.error('test_environment_reconcile_failed', { error });
    })
    .finally(() => {
      recycleCycle = null;
    });
}

export async function startTestEnvironmentService(): Promise<void> {
  if (recycleTimer || !getTestEnvironmentCapability().available) return;
  const interval = Math.min(300_000, Math.max(5_000, Number(process.env.TEST_ENV_RECYCLE_POLL_MS ?? 30_000)));
  try {
    await runTestEnvironmentCycle();
  } catch (error) {
    recordRuntimeWorkerError('test_environment', error);
    appLogger.error('test_environment_start_failed', { error });
    throw error;
  }
  recycleTimer = setInterval(scheduleTestEnvironmentCycle, interval);
  recycleTimer.unref();
}

export async function stopTestEnvironmentService(): Promise<void> {
  if (recycleTimer) clearInterval(recycleTimer);
  recycleTimer = null;
  await recycleCycle?.catch(() => undefined);
  recycleCycle = null;
}

testEnvRouter.get(
  '/test-environments',
  h(async (req, res) => {
    const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : null;
    if (!projectId) throw Errors.validation('缺少 projectId 查询参数');
    await assertProjectRole(getPool(), req.auth, projectId, 'read');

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
    const provider = requireTestEnvironmentProvider();
    const body = parseBody(
      z.object({
        taskId: z.string().uuid(),
        testCaseId: z.string().uuid().optional(),
        leaseDuration: z.number().int().min(60).max(86_400).default(3_600),
        requiredSnapshotId: z.string().uuid().optional(),
        tags: z.array(z.string().min(1).max(100)).max(20).default([]),
      }),
      req.body,
    );
    const identity = operationIdentity(req, 'provision');
    const reservation = await withTransaction(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `${identity.subject}:${identity.operationType}:${identity.key}`,
      ]);
      const existing = (
        await client.query(
          `SELECT * FROM test_environment_operations
            WHERE idempotency_subject = $1 AND idempotency_key = $2 AND operation_type = $3`,
          [identity.subject, identity.key, identity.operationType],
        )
      ).rows[0];
      if (existing) return { replay: replayEnvironmentOperation(existing, identity.requestHash) };
      const task = (
        await client.query('SELECT * FROM tasks WHERE id = $1 AND deleted_at IS NULL', [body.taskId])
      ).rows[0];
      if (!task) throw Errors.notFound('任务', body.taskId);
      await assertProjectRole(client, req.auth, task.project_id, 'write');
      if (body.testCaseId) {
        const testCase = (
          await client.query('SELECT id FROM test_cases WHERE id = $1 AND task_id = $2 AND project_id = $3', [
            body.testCaseId,
            task.id,
            task.project_id,
          ])
        ).rows[0];
        if (!testCase) throw Errors.notFound('测试用例', body.testCaseId);
      }
      const snapshot = body.requiredSnapshotId
        ? (
            await client.query(
              'SELECT * FROM test_data_snapshots WHERE id = $1 AND project_id = $2 AND deleted_at IS NULL',
              [body.requiredSnapshotId, task.project_id],
            )
          ).rows[0]
        : null;
      if (body.requiredSnapshotId && !snapshot) throw Errors.notFound('测试数据快照', body.requiredSnapshotId);
      if (snapshot && Array.isArray(snapshot.mocks) && snapshot.mocks.length > 0) {
        throw Errors.validation('docker-postgres Provider 不支持外部服务 Mock，不能声称已应用该快照', {
          snapshotId: snapshot.id,
        });
      }
      const environment = (
        await client.query(
          `SELECT * FROM test_environments
            WHERE project_id = $1 AND status = 'available' AND env_type IN ('docker','postgres')
              AND tags @> $2::text[]
            ORDER BY updated_at, name
            FOR UPDATE SKIP LOCKED LIMIT 1`,
          [task.project_id, body.tags],
        )
      ).rows[0];
      if (!environment) throw Errors.environmentNotAvailable();

      const generation = Number(environment.provider_generation) + 1;
      const token = crypto.randomBytes(32).toString('base64url');
      const operation = (
        await client.query(
          `INSERT INTO test_environment_operations
             (environment_id, project_id, operation_type, generation, snapshot_id,
              lease_token_hash, lease_expires_at, idempotency_subject, idempotency_key,
              request_hash, request_json, requested_by_account_id, requested_by_api_key_id,
              requested_by_agent_id)
           VALUES ($1,$2,'provision',$3,$4,$5,
                   now() + make_interval(secs => $6),$7,$8,$9,$10,$11,$12,$13)
           RETURNING *`,
          [
            environment.id,
            task.project_id,
            generation,
            snapshot?.id ?? null,
            sha256(token),
            ENVIRONMENT_OPERATION_LEASE_SECONDS,
            identity.subject,
            identity.key,
            identity.requestHash,
            JSON.stringify(body),
            req.auth.accountId,
            req.auth.apiKeyId,
            req.auth.agentId,
          ],
        )
      ).rows[0];
      await client.query(
        `UPDATE test_environments
            SET status = 'maintenance', provider_generation = $2, current_snapshot_id = NULL,
                last_health_check_at = NULL, updated_at = now()
          WHERE id = $1`,
        [environment.id, generation],
      );
      return { replay: null, operation, token, task, environment, snapshot, generation };
    });
    if (reservation.replay) {
      res.json(await awaitEnvironmentOperation(reservation.replay, identity.requestHash));
      return;
    }
    const active = reservation as ProvisionOperationReservation;

    let provisioned: Awaited<ReturnType<typeof provider.provision>> | null = null;
    let providerResourceCleared = true;
    try {
      provisioned = await provider.provision(active.environment.id as string, active.generation);
      const ready = provisioned;
      providerResourceCleared = false;
      await getPool().query(
        `UPDATE test_environment_operations SET provider_resource_id = $2, updated_at = now()
          WHERE id = $1 AND status = 'running' AND lease_token_hash = $3`,
        [active.operation.id, ready.resourceId, sha256(active.token)],
      );
      let snapshotResult = null;
      if (active.snapshot) {
        snapshotResult = await provider.applySnapshot(
          ready.connection.database,
          ready.credentials.database,
          active.snapshot.datasets as SnapshotDataset[],
          { cleanBeforeApply: true, validateAfterApply: true },
        );
      }
      const encrypted = encryptEnvironmentCredentials(
        active.environment.id as string,
        active.generation,
        ready.credentials,
      );
      const result = await withTransaction(async (client) => {
        const operation = (
          await client.query('SELECT * FROM test_environment_operations WHERE id = $1 FOR UPDATE', [active.operation.id])
        ).rows[0];
        assertOperationToken(operation, active.token);
        const environment = (
          await client.query('SELECT * FROM test_environments WHERE id = $1 FOR UPDATE', [active.environment.id])
        ).rows[0];
        if (environment.status !== 'maintenance' || Number(environment.provider_generation) !== active.generation) {
          throw Errors.conflict('TEST_ENV_OPERATION_STALE', '测试环境已被其他代次接管', {
            environmentId: environment.id,
            generation: active.generation,
          });
        }
        const updated = (
          await client.query(
            `UPDATE test_environments
                SET env_type = 'docker', status = 'in_use', connection = $2, current_snapshot_id = $3,
                    leased_by_account_id = $4, leased_by_api_key_id = $5, leased_by_agent_id = $6,
                    leased_for_task_id = $7, leased_for_test_case_id = $8,
                    lease_expires_at = now() + make_interval(secs => $9), lease_heartbeat_at = now(),
                    lease_duration_seconds = $9, credentials = NULL, credentials_issued_at = NULL,
                    credential_ciphertext = $10, credential_iv = $11, credential_tag = $12,
                    provider_name = $13, provider_resource_id = $14, provider_generation = $15,
                    provider_state = $16, provisioned_at = now(), last_health_check_at = now(), updated_at = now()
              WHERE id = $1 RETURNING *`,
            [
              environment.id,
              JSON.stringify(ready.connection),
              active.snapshot?.id ?? null,
              req.auth.accountId,
              req.auth.apiKeyId,
              req.auth.agentId,
              active.task.id,
              body.testCaseId ?? null,
              body.leaseDuration,
              encrypted.ciphertext,
              encrypted.iv,
              encrypted.tag,
              ready.providerName,
              ready.resourceId,
              active.generation,
              JSON.stringify(ready.providerState),
            ],
          )
        ).rows[0];
        await writeTestDataAudit(client, req.auth, {
          projectId: active.task.project_id as string,
          environmentId: environment.id,
          snapshotId: (active.snapshot?.id as string | undefined) ?? null,
          action: 'environment_claimed',
          details: {
            taskId: active.task.id,
            generation: active.generation,
            provider: ready.providerName,
            snapshotResult,
            operationId: operation.id,
          },
        });
        await writeTimeline(client, req.auth, {
          projectId: active.task.project_id as string,
          eventType: 'test_environment.claimed',
          targetType: 'test_environment',
          targetId: environment.id,
          summary: `领取并启动真实测试环境「${environment.name}」`,
          payload: {
            taskId: active.task.id,
            generation: active.generation,
            snapshotId: active.snapshot?.id ?? null,
            operationId: operation.id,
          },
        });
        if (body.testCaseId && active.snapshot) {
          const activeChangeset = (
            await client.query(
              `SELECT cs.id FROM changesets cs
                JOIN git_verifications gv ON gv.id = cs.git_verification_id AND gv.status = 'verified'
               WHERE cs.task_id = $1 AND cs.status <> 'superseded'
               ORDER BY cs.submitted_at DESC LIMIT 1`,
              [active.task.id],
            )
          ).rows[0];
          if (activeChangeset) {
            await enqueueAcceptanceJob(client, req.auth, body.testCaseId, activeChangeset.id);
          }
        }
        const response = {
          environmentId: updated.id,
          connection: updated.connection,
          credentialsEndpoint: `/api/v1/test-environments/${updated.id}/credentials`,
          leaseExpiresAt: updated.lease_expires_at,
          snapshotApplied: Boolean(active.snapshot),
          provider: ready.providerName,
          generation: active.generation,
        };
        await client.query(
          `UPDATE test_environment_operations
              SET status = 'succeeded', response_json = $2, completed_at = now(), updated_at = now()
            WHERE id = $1`,
          [operation.id, JSON.stringify(response)],
        );
        return response;
      });
      res.json(result);
    } catch (error) {
      if (provisioned) {
        providerResourceCleared = await provider.destroy(provisioned.resourceId).then(() => true, () => false);
      }
      await failEnvironmentOperation(
        active.operation.id as string,
        active.token,
        {
          operation: 'provision_or_initialize',
          message: error instanceof Error ? error.message.slice(0, 2_000) : String(error),
        },
        { resetToAvailable: providerResourceCleared },
      );
      providerFailure('provision_or_initialize', error);
    }
  }),
);

testEnvRouter.get(
  '/test-environments/:environmentId/credentials',
  h(async (req, res) => {
    const provider = requireTestEnvironmentProvider();
    const result = await withTransaction(async (client) => {
      const environment = (
        await client.query('SELECT * FROM test_environments WHERE id = $1 FOR UPDATE', [pathParam(req, 'environmentId')])
      ).rows[0];
      if (!environment) throw Errors.notFound('测试环境', pathParam(req, 'environmentId'));
      await assertProjectRole(client, req.auth, environment.project_id, 'read');
      assertActiveLease(environment, req.auth);
      if (environment.credentials_issued_at) throw Errors.credentialsAlreadyIssued(environment.id);
      if (!await provider.isHealthy(environment.provider_resource_id)) {
        throw Errors.conflict('TEST_ENVIRONMENT_UNHEALTHY', '真实测试环境健康检查未通过', {
          environmentId: environment.id,
        });
      }
      const credentials = environmentCredentials(environment);
      const issuedAt = new Date().toISOString();
      await client.query(
        `UPDATE test_environments
            SET credentials_issued_at = $2, last_health_check_at = now(), updated_at = now()
          WHERE id = $1`,
        [environment.id, issuedAt],
      );
      await writeTestDataAudit(client, req.auth, {
        projectId: environment.project_id,
        environmentId: environment.id,
        action: 'credentials_issued',
        details: { generation: environment.provider_generation },
      });
      return { database: credentials.database, issuedAt, leaseExpiresAt: environment.lease_expires_at };
    });
    res.json(result);
  }),
);

testEnvRouter.post(
  '/test-environments/:environmentId/apply-snapshot',
  h(async (req, res) => {
    requireScope(req.auth, 'test_environment', 'update');
    const provider = requireTestEnvironmentProvider();
    const body = parseBody(
      z.object({
        snapshotId: z.string().uuid(),
        cleanBeforeApply: z.boolean().default(true),
        validateAfterApply: z.boolean().default(true),
      }),
      req.body,
    );
    const identity = operationIdentity(req, 'apply_snapshot');
    const reservation = await withTransaction(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `${identity.subject}:${identity.operationType}:${identity.key}`,
      ]);
      const existing = (
        await client.query(
          `SELECT * FROM test_environment_operations
            WHERE idempotency_subject = $1 AND idempotency_key = $2 AND operation_type = $3`,
          [identity.subject, identity.key, identity.operationType],
        )
      ).rows[0];
      if (existing) return { replay: replayEnvironmentOperation(existing, identity.requestHash) };
      const environment = (
        await client.query('SELECT * FROM test_environments WHERE id = $1 FOR UPDATE', [pathParam(req, 'environmentId')])
      ).rows[0];
      if (!environment) throw Errors.notFound('测试环境', pathParam(req, 'environmentId'));
      await assertProjectRole(client, req.auth, environment.project_id, 'write');
      assertActiveLease(environment, req.auth);
      const snapshot = (
        await client.query(
          'SELECT * FROM test_data_snapshots WHERE id = $1 AND project_id = $2 AND deleted_at IS NULL',
          [body.snapshotId, environment.project_id],
        )
      ).rows[0];
      if (!snapshot) throw Errors.notFound('测试数据快照', body.snapshotId);
      if (Array.isArray(snapshot.mocks) && snapshot.mocks.length > 0) {
        throw Errors.validation('docker-postgres Provider 不支持外部服务 Mock，不能声称已应用该快照', {
          snapshotId: snapshot.id,
        });
      }
      const activeOperation = (
        await client.query(
          `SELECT id FROM test_environment_operations
            WHERE environment_id = $1 AND status = 'running' FOR UPDATE`,
          [environment.id],
        )
      ).rows[0];
      if (activeOperation) {
        throw Errors.conflict('TEST_ENV_OPERATION_IN_PROGRESS', '测试环境已有外部操作正在执行', {
          environmentId: environment.id,
          operationId: activeOperation.id,
        });
      }
      const token = crypto.randomBytes(32).toString('base64url');
      const operation = (
        await client.query(
          `INSERT INTO test_environment_operations
             (environment_id, project_id, operation_type, generation, snapshot_id,
              lease_token_hash, lease_expires_at, idempotency_subject, idempotency_key,
              request_hash, request_json, provider_resource_id, requested_by_account_id,
              requested_by_api_key_id, requested_by_agent_id)
           VALUES ($1,$2,'apply_snapshot',$3,$4,$5,
                   now() + make_interval(secs => $6),$7,$8,$9,$10,$11,$12,$13,$14)
           RETURNING *`,
          [
            environment.id,
            environment.project_id,
            environment.provider_generation,
            snapshot.id,
            sha256(token),
            ENVIRONMENT_OPERATION_LEASE_SECONDS,
            identity.subject,
            identity.key,
            identity.requestHash,
            JSON.stringify(body),
            environment.provider_resource_id,
            req.auth.accountId,
            req.auth.apiKeyId,
            req.auth.agentId,
          ],
        )
      ).rows[0];
      return {
        replay: null,
        operation,
        token,
        environment,
        snapshot,
        connection: environmentConnection(environment),
        credentials: environmentCredentials(environment).database,
      };
    });
    if (reservation.replay) {
      res.json(await awaitEnvironmentOperation(reservation.replay, identity.requestHash));
      return;
    }
    const active = reservation as {
      replay: null;
      operation: Record<string, unknown>;
      token: string;
      environment: Record<string, unknown>;
      snapshot: Record<string, unknown>;
      connection: PublicDatabaseConnection;
      credentials: DatabaseCredentials;
    };
    try {
      const applied = await provider.applySnapshot(
        active.connection,
        active.credentials,
        active.snapshot.datasets as SnapshotDataset[],
        body,
      );
      const result = await withTransaction(async (client) => {
        const operation = (
          await client.query('SELECT * FROM test_environment_operations WHERE id = $1 FOR UPDATE', [active.operation.id])
        ).rows[0];
        assertOperationToken(operation, active.token);
        const environment = (
          await client.query('SELECT * FROM test_environments WHERE id = $1 FOR UPDATE', [active.environment.id])
        ).rows[0];
        assertActiveLease(environment, req.auth);
        if (
          Number(environment.provider_generation) !== Number(operation.generation)
          || environment.provider_resource_id !== operation.provider_resource_id
        ) {
          throw Errors.conflict('TEST_ENV_OPERATION_STALE', '快照应用结果对应的环境代次已失效', {
            environmentId: environment.id,
          });
        }
      await client.query(
        `UPDATE test_environments
            SET current_snapshot_id = $2, last_health_check_at = now(), updated_at = now()
          WHERE id = $1`,
        [environment.id, active.snapshot.id],
      );
      await writeTestDataAudit(client, req.auth, {
        projectId: environment.project_id,
        environmentId: environment.id,
        snapshotId: active.snapshot.id as string,
        action: 'snapshot_applied',
        details: { ...applied, cleanBeforeApply: body.cleanBeforeApply },
      });
      await writeTimeline(client, req.auth, {
        projectId: environment.project_id,
        eventType: 'test_environment.snapshot_applied',
        targetType: 'test_environment',
        targetId: environment.id,
        summary: `真实测试环境「${environment.name}」已应用快照「${active.snapshot.name}」`,
        payload: { snapshotId: active.snapshot.id, validated: applied.validated, tables: applied.tables },
      });
      const response = {
        environmentId: environment.id,
        snapshotId: active.snapshot.id,
        appliedAt: new Date().toISOString(),
        validated: applied.validated,
        tables: applied.tables,
      };
        await client.query(
          `UPDATE test_environment_operations
              SET status = 'succeeded', response_json = $2, completed_at = now(), updated_at = now()
            WHERE id = $1`,
          [operation.id, JSON.stringify(response)],
        );
        return response;
      });
      res.json(result);
    } catch (error) {
      await failEnvironmentOperation(
        active.operation.id as string,
        active.token,
        {
          operation: 'apply_snapshot',
          message: error instanceof Error ? error.message.slice(0, 2_000) : String(error),
        },
        { resetToAvailable: false },
      );
      providerFailure('apply_snapshot', error);
    }
  }),
);

testEnvRouter.post(
  '/test-environments/:environmentId/release',
  h(async (req, res) => {
    requireScope(req.auth, 'test_environment', 'update');
    const provider = requireTestEnvironmentProvider();
    const body = parseBody(
      z.object({
        cleanupData: z.boolean().default(true),
        testResult: z.object({
          testRunId: z.string().uuid().optional(),
          passed: z.boolean().optional(),
          preserveDataForDebug: z.boolean().default(false),
        }).optional(),
      }),
      req.body ?? {},
    );
    if (body.testResult?.preserveDataForDebug) {
      throw Errors.validation('动态环境释放时不能保留可访问凭证；请先导出新的数据快照用于排障');
    }
    const identity = operationIdentity(req, 'release');
    const reservation = await withTransaction(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `${identity.subject}:${identity.operationType}:${identity.key}`,
      ]);
      const existing = (
        await client.query(
          `SELECT * FROM test_environment_operations
            WHERE idempotency_subject = $1 AND idempotency_key = $2 AND operation_type = $3`,
          [identity.subject, identity.key, identity.operationType],
        )
      ).rows[0];
      if (existing) return { replay: replayEnvironmentOperation(existing, identity.requestHash) };
      const environment = (
        await client.query('SELECT * FROM test_environments WHERE id = $1 FOR UPDATE', [pathParam(req, 'environmentId')])
      ).rows[0];
      if (!environment) throw Errors.notFound('测试环境', pathParam(req, 'environmentId'));
      await assertProjectRole(client, req.auth, environment.project_id, 'write');
      assertActiveLease(environment, req.auth);
      const token = crypto.randomBytes(32).toString('base64url');
      const operation = (
        await client.query(
          `INSERT INTO test_environment_operations
             (environment_id, project_id, operation_type, generation, snapshot_id,
              lease_token_hash, lease_expires_at, idempotency_subject, idempotency_key,
              request_hash, request_json, provider_resource_id, requested_by_account_id,
              requested_by_api_key_id, requested_by_agent_id)
           VALUES ($1,$2,'release',$3,$4,$5,
                   now() + make_interval(secs => $6),$7,$8,$9,$10,$11,$12,$13,$14)
           RETURNING *`,
          [
            environment.id,
            environment.project_id,
            environment.provider_generation,
            environment.current_snapshot_id,
            sha256(token),
            ENVIRONMENT_OPERATION_LEASE_SECONDS,
            identity.subject,
            identity.key,
            identity.requestHash,
            JSON.stringify(body),
            environment.provider_resource_id,
            req.auth.accountId,
            req.auth.apiKeyId,
            req.auth.agentId,
          ],
        )
      ).rows[0];
      await client.query(
        `UPDATE test_environments SET status = 'recycling', updated_at = now() WHERE id = $1`,
        [environment.id],
      );
      return { replay: null, operation, token, environment };
    });
    if (reservation.replay) {
      res.json(await awaitEnvironmentOperation(reservation.replay, identity.requestHash));
      return;
    }
    const active = reservation as {
      replay: null;
      operation: Record<string, unknown>;
      token: string;
      environment: Record<string, unknown>;
    };
    try {
      await provider.destroy(active.environment.provider_resource_id as string);
      const result = await withTransaction(async (client) => {
        const operation = (
          await client.query('SELECT * FROM test_environment_operations WHERE id = $1 FOR UPDATE', [active.operation.id])
        ).rows[0];
        assertOperationToken(operation, active.token);
        const environment = (
          await client.query('SELECT * FROM test_environments WHERE id = $1 FOR UPDATE', [active.environment.id])
        ).rows[0];
        if (
          environment.status !== 'recycling'
          || Number(environment.provider_generation) !== Number(operation.generation)
          || environment.provider_resource_id !== operation.provider_resource_id
        ) {
          throw Errors.conflict('TEST_ENV_OPERATION_STALE', '释放操作对应的环境代次已失效', {
            environmentId: environment.id,
          });
        }
      const updated = (
        await client.query(
          `UPDATE test_environments
              SET status = 'available', connection = '{}'::jsonb, current_snapshot_id = NULL,
                  leased_by_account_id = NULL, leased_by_api_key_id = NULL, leased_by_agent_id = NULL,
                  leased_for_task_id = NULL, leased_for_test_case_id = NULL,
                  lease_expires_at = NULL, lease_heartbeat_at = NULL, lease_duration_seconds = NULL,
                  credentials = NULL, credentials_issued_at = NULL,
                  credential_ciphertext = NULL, credential_iv = NULL, credential_tag = NULL,
                  provider_name = NULL, provider_resource_id = NULL, provider_state = '{}'::jsonb,
                  provisioned_at = NULL, last_health_check_at = now(), updated_at = now()
            WHERE id = $1 RETURNING *`,
          [environment.id],
        )
      ).rows[0];
      await writeTestDataAudit(client, req.auth, {
        projectId: environment.project_id,
        environmentId: environment.id,
        action: 'environment_released',
        details: {
          generation: environment.provider_generation,
          cleanupData: body.cleanupData,
          testResult: body.testResult,
          operationId: operation.id,
        },
      });
      await writeTimeline(client, req.auth, {
        projectId: environment.project_id,
        eventType: 'test_environment.released',
        targetType: 'test_environment',
        targetId: environment.id,
        summary: `释放并销毁真实测试环境「${environment.name}」`,
        payload: { generation: environment.provider_generation, operationId: operation.id },
      });
        const response = toEnvironment(updated);
        await client.query(
          `UPDATE test_environment_operations
              SET status = 'succeeded', response_json = $2, completed_at = now(), updated_at = now()
            WHERE id = $1`,
          [operation.id, JSON.stringify(response)],
        );
        return response;
      });
      res.json(result);
    } catch (error) {
      await failEnvironmentOperation(
        active.operation.id as string,
        active.token,
        {
          operation: 'destroy',
          message: error instanceof Error ? error.message.slice(0, 2_000) : String(error),
        },
        { resetToAvailable: false },
      );
      providerFailure('destroy', error);
    }
  }),
);

testEnvRouter.post(
  '/test-environments/:environmentId/lease/heartbeat',
  h(async (req, res) => {
    requireScope(req.auth, 'test_environment', 'update');
    const provider = requireTestEnvironmentProvider();
    const result = await withTransaction(async (client) => {
      const environment = (
        await client.query('SELECT * FROM test_environments WHERE id = $1 FOR UPDATE', [pathParam(req, 'environmentId')])
      ).rows[0];
      if (!environment) throw Errors.notFound('测试环境', pathParam(req, 'environmentId'));
      await assertProjectRole(client, req.auth, environment.project_id, 'write');
      assertActiveLease(environment, req.auth);
      if (!await provider.isHealthy(environment.provider_resource_id)) {
        throw Errors.conflict('TEST_ENVIRONMENT_UNHEALTHY', '真实测试环境健康检查未通过', {
          environmentId: environment.id,
        });
      }
      const updated = (
        await client.query(
          `UPDATE test_environments
              SET lease_heartbeat_at = now(),
                  lease_expires_at = now() + make_interval(secs => lease_duration_seconds),
                  last_health_check_at = now(), updated_at = now()
            WHERE id = $1 RETURNING *`,
          [environment.id],
        )
      ).rows[0];
      await writeTestDataAudit(client, req.auth, {
        projectId: environment.project_id,
        environmentId: environment.id,
        action: 'environment_lease_heartbeat',
        details: { leaseExpiresAt: updated.lease_expires_at },
      });
      return {
        environmentId: updated.id,
        taskId: updated.leased_for_task_id,
        heartbeatAt: updated.lease_heartbeat_at,
        leaseExpiresAt: updated.lease_expires_at,
      };
    });
    res.json(result);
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
    const { result, replayed } = await withIdempotency(req, 'test-data:repro:create', async (client) => {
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
      },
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

testEnvRouter.post(
  '/test-runs/reproduce',
  h(async (req, _res) => {
    requireScope(req.auth, 'test_data', 'create');
    requireTestEnvironmentProvider();
    throw Errors.capabilityNotConfigured('test_reproduction_runner', {
      reason: 'trusted_reproduction_runner_not_implemented',
    });
  }),
);
