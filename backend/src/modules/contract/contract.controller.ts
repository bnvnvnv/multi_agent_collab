import { Router } from 'express';
import { z } from 'zod';
import type pg from 'pg';
import { getPool, withTransaction } from '../../database/db.js';
import { requireScope, assertProjectRole, assertNotSameActor, type AuthContext } from '../../common/auth.js';
import { Errors } from '../../common/errors.js';
import { h, parseBody, parsePagination, listResponse, pathParam } from '../../common/http.js';
import { withIdempotency, writeTimeline } from '../../common/infra.js';
import { assertTransition } from '../../common/state-machine.js';

export const contractRouter = Router();

async function loadContract(db: pg.Pool | pg.PoolClient, id: string, forUpdate = false) {
  const row = (
    await db.query(`SELECT * FROM contracts WHERE id = $1 AND deleted_at IS NULL${forUpdate ? ' FOR UPDATE' : ''}`, [id])
  ).rows[0];
  if (!row) throw Errors.notFound('契约', id);
  return row;
}

async function writeVersionSnapshot(
  client: pg.PoolClient,
  row: Record<string, unknown>,
  auth: AuthContext,
  changeSummary: string | null,
) {
  await client.query(
    `INSERT INTO contract_versions (contract_id, version, status, markdown_snapshot, schema_json_snapshot,
       change_summary, created_by_account_id, created_by_api_key_id, created_by_agent_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [
      row.id, row.version, row.status, row.markdown, JSON.stringify(row.schema_json ?? {}),
      changeSummary, auth.accountId, auth.apiKeyId, auth.agentId,
    ],
  );
}

function toContract(r: Record<string, unknown>) {
  return {
    id: r.id, projectId: r.project_id, designDocId: r.design_doc_id, contractType: r.contract_type,
    name: r.name, status: r.status, version: r.version, markdown: r.markdown, schemaJson: r.schema_json,
    createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

contractRouter.post(
  '/contracts',
  h(async (req, res) => {
    requireScope(req.auth, 'contract', 'create');
    const body = parseBody(
      z.object({
        projectId: z.string().uuid(),
        designDocId: z.string().uuid().optional(),
        contractType: z.enum(['api', 'data', 'page', 'job', 'integration']),
        name: z.string().min(1).max(300),
        markdown: z.string().default(''),
        schemaJson: z.record(z.unknown()),
      }),
      req.body,
    );
    await assertProjectRole(getPool(), req.auth, body.projectId, 'write');
    const { result } = await withIdempotency(req, 'contract:create', async (client) => {
        if (body.designDocId) {
          const design = (
            await client.query(
              `SELECT id FROM design_docs WHERE id = $1 AND project_id = $2 AND deleted_at IS NULL`,
              [body.designDocId, body.projectId],
            )
          ).rows[0];
          if (!design) throw Errors.notFound('设计文档', body.designDocId);
        }
        const row = (
          await client.query(
            `INSERT INTO contracts (project_id, design_doc_id, contract_type, name, markdown, schema_json,
               created_by_account_id, created_by_api_key_id, created_by_agent_id)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
            [
              body.projectId, body.designDocId ?? null, body.contractType, body.name, body.markdown,
              JSON.stringify(body.schemaJson),
              req.auth.accountId, req.auth.apiKeyId, req.auth.agentId,
            ],
          )
        ).rows[0];
        await writeVersionSnapshot(client, row, req.auth, '创建契约');
        await writeTimeline(client, req.auth, {
          projectId: body.projectId,
          eventType: 'contract.created',
          targetType: 'contract',
          targetId: row.id,
          summary: `创建${body.contractType}契约「${row.name}」`,
        });
        return toContract(row);
      },
    );
    res.status(201).json(result);
  }),
);

contractRouter.get(
  '/contracts',
  h(async (req, res) => {
    const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : null;
    if (!projectId) throw Errors.validation('缺少 projectId 查询参数');
    await assertProjectRole(getPool(), req.auth, projectId, 'read');
    const p = parsePagination(req);
    const params: unknown[] = [projectId];
    let where = `project_id = $1 AND deleted_at IS NULL`;
    for (const [column, key] of [
      ['status', 'status'],
      ['contract_type', 'contractType'],
      ['design_doc_id', 'designDocId'],
    ] as const) {
      const value = req.query[key];
      if (typeof value === 'string' && value) {
        params.push(value);
        where += ` AND ${column} = $${params.length}`;
      }
    }
    const total = (await getPool().query(`SELECT count(*)::int AS n FROM contracts WHERE ${where}`, params)).rows[0].n;
    const rows = await getPool().query(
      `SELECT * FROM contracts WHERE ${where} ORDER BY created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, p.pageSize, p.offset],
    );
    res.json(listResponse(rows.rows.map(toContract), total, p));
  }),
);

contractRouter.get(
  '/contracts/:contractId',
  h(async (req, res) => {
    const row = await loadContract(getPool(), pathParam(req, 'contractId'));
    await assertProjectRole(getPool(), req.auth, row.project_id, 'read');
    res.json(toContract(row));
  }),
);

contractRouter.post(
  '/contracts/:contractId/freeze',
  h(async (req, res) => {
    requireScope(req.auth, 'contract', 'freeze');
    const result = await withTransaction(async (client) => {
      const row = await loadContract(client, pathParam(req, 'contractId'), true);
      await assertProjectRole(client, req.auth, row.project_id, 'write');
      // 仅 approved 可冻结（04_STATUS_MACHINES §4）
      const target = assertTransition('contract', row.status, 'freeze');
      const updated = (
        await client.query(
          `UPDATE contracts SET status = $2, version = version + 1, updated_by_account_id = $3,
             updated_by_api_key_id = $4, updated_by_agent_id = $5, updated_at = now()
           WHERE id = $1 RETURNING *`,
          [row.id, target, req.auth.accountId, req.auth.apiKeyId, req.auth.agentId],
        )
      ).rows[0];
      // freeze 时生成 contract version snapshot（07 §4）
      await writeVersionSnapshot(client, updated, req.auth, '冻结契约');
      // 机器可验收标记（10_MACHINE_ACCEPTANCE §2）：api 契约且规格含 method/path/request/responseSchema
      // 四要素才可被 Acceptance Runner 执行；只标记不阻断（存量契约不卡死）
      const sj = (updated.schema_json ?? {}) as Record<string, unknown>;
      const machineVerifiable =
        updated.contract_type === 'api' && !!sj.method && !!sj.path && !!sj.requestSchema && !!sj.responseSchema;
      await client.query(`UPDATE contracts SET machine_verifiable = $2 WHERE id = $1`, [row.id, machineVerifiable]);
      await writeTimeline(client, req.auth, {
        projectId: row.project_id,
        eventType: 'contract.frozen',
        targetType: 'contract',
        targetId: row.id,
        summary: `冻结契约「${row.name}」v${updated.version}`,
        payload: { fromStatus: row.status, toStatus: target, version: updated.version },
      });
      return toContract(updated);
    });
    res.json(result);
  }),
);

/** 契约内容可直接编辑的状态；frozen 必须走 Change Request（07 §4）。 */
const EDITABLE_STATUSES = ['draft', 'changes_requested', 'change_pending'];

/**
 * 修改契约（对抗审核 P0 C2：change_pending/changes_requested 此前无修改端点，
 * CR implement 后契约无法落地修改）。乐观锁 + contract_versions 版本表快照。
 */
contractRouter.patch(
  '/contracts/:contractId',
  h(async (req, res) => {
    requireScope(req.auth, 'contract', 'update');
    const body = parseBody(
      z
        .object({
          expectedVersion: z.number().int().positive().optional(),
          version: z.number().int().positive().optional(),
          name: z.string().min(1).max(300).optional(),
          markdown: z.string().optional(),
          schemaJson: z.record(z.unknown()).optional(),
          changeSummary: z.string().optional(),
        })
        .refine((b) => b.expectedVersion !== undefined || b.version !== undefined, {
          message: '缺少乐观锁版本号 expectedVersion',
        }),
      req.body,
    );
    const result = await withTransaction(async (client) => {
      const row = await loadContract(client, pathParam(req, 'contractId'), true);
      await assertProjectRole(client, req.auth, row.project_id, 'write');
      if (!EDITABLE_STATUSES.includes(row.status)) {
        throw Errors.invalidState(
          `契约当前状态为 ${row.status}，不允许直接编辑（frozen 需走 Change Request）`,
          { currentStatus: row.status },
        );
      }
      const expected = body.expectedVersion ?? body.version!;
      if (expected !== row.version) throw Errors.versionConflict(expected, row.version);
      // 评审打回后修改 → 回到 draft（04_STATUS_MACHINES §4）；change_pending 修改后停留原状态等待 submit-review
      const nextStatus =
        row.status === 'changes_requested' ? assertTransition('contract', row.status, 'revise') : row.status;
      const updated = (
        await client.query(
          `UPDATE contracts SET name = $2, markdown = $3, schema_json = $4, status = $5,
             version = version + 1, updated_by_account_id = $6, updated_by_api_key_id = $7,
             updated_by_agent_id = $8, updated_at = now()
           WHERE id = $1 RETURNING *`,
          [
            row.id,
            body.name ?? row.name,
            body.markdown ?? row.markdown,
            JSON.stringify(body.schemaJson ?? row.schema_json ?? {}),
            nextStatus,
            req.auth.accountId,
            req.auth.apiKeyId,
            req.auth.agentId,
          ],
        )
      ).rows[0];
      await writeVersionSnapshot(client, updated, req.auth, body.changeSummary ?? '更新契约');
      await writeTimeline(client, req.auth, {
        projectId: row.project_id,
        eventType: 'contract.updated',
        targetType: 'contract',
        targetId: row.id,
        summary: `更新契约「${updated.name}」至 v${updated.version}`,
        payload: { version: updated.version, fromStatus: row.status, toStatus: nextStatus },
      });
      return toContract(updated);
    });
    res.json(result);
  }),
);

/**
 * 契约提交评审（04_STATUS_MACHINES §4：draft/changes_requested/change_pending → reviewing；
 * 对抗审核 P0 C1：此前 reviewing 不可达，CR 回环断链）。
 */
contractRouter.post(
  '/contracts/:contractId/submit-review',
  h(async (req, res) => {
    requireScope(req.auth, 'contract', 'submit');
    const result = await withTransaction(async (client) => {
      const row = await loadContract(client, pathParam(req, 'contractId'), true);
      await assertProjectRole(client, req.auth, row.project_id, 'write');
      const target = assertTransition('contract', row.status, 'submit_review');
      // updated_by_* 三元组记录提交人，approve 时按项目隔离粒度做自评审校验（D1）
      const updated = (
        await client.query(
          `UPDATE contracts SET status = $2, updated_by_account_id = $3, updated_by_api_key_id = $4,
             updated_by_agent_id = $5, updated_at = now() WHERE id = $1 RETURNING *`,
          [row.id, target, req.auth.accountId, req.auth.apiKeyId, req.auth.agentId],
        )
      ).rows[0];
      await writeTimeline(client, req.auth, {
        projectId: row.project_id,
        eventType: 'contract.submitted_for_review',
        targetType: 'contract',
        targetId: row.id,
        summary: `契约「${row.title ?? row.name}」提交评审`,
        payload: { fromStatus: row.status, toStatus: target },
      });
      return toContract(updated);
    });
    res.json(result);
  }),
);

/** 契约评审通过（reviewing → approved，禁止自审）；通过后方可 freeze。 */
contractRouter.post(
  '/contracts/:contractId/approve',
  h(async (req, res) => {
    requireScope(req.auth, 'contract', 'approve');
    const note = typeof req.body?.note === 'string' ? req.body.note : undefined;
    const result = await withTransaction(async (client) => {
      const row = await loadContract(client, pathParam(req, 'contractId'), true);
      await assertProjectRole(client, req.auth, row.project_id, 'write');
      // 评审人不能是提交人（SELF_REVIEW_FORBIDDEN），粒度按项目 review_isolation（D1）
      await assertNotSameActor(client, row.project_id, {
        accountId: row.updated_by_account_id, apiKeyId: row.updated_by_api_key_id, agentId: row.updated_by_agent_id,
      }, req.auth);
      const target = assertTransition('contract', row.status, 'approve');
      const updated = (
        await client.query(
          `UPDATE contracts SET status = $2, updated_by_account_id = $3, updated_by_api_key_id = $4,
             updated_by_agent_id = $5, updated_at = now() WHERE id = $1 RETURNING *`,
          [row.id, target, req.auth.accountId, req.auth.apiKeyId, req.auth.agentId],
        )
      ).rows[0];
      await writeTimeline(client, req.auth, {
        projectId: row.project_id,
        eventType: 'contract.approved',
        targetType: 'contract',
        targetId: row.id,
        summary: `契约「${row.name}」评审通过`,
        payload: { fromStatus: row.status, toStatus: target, note },
      });
      return toContract(updated);
    });
    res.json(result);
  }),
);
