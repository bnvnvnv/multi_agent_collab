import { Router } from 'express';
import { z } from 'zod';
import type pg from 'pg';
import { getPool, withTransaction } from '../../database/db.js';
import { requireScope, assertProjectRole, type AuthContext } from '../../common/auth.js';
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
    const { result } = await withIdempotency(req, 'contract:create', () =>
      withTransaction(async (client) => {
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
      }),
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
          `UPDATE contracts SET status = $2, version = version + 1, updated_by_account_id = $3, updated_at = now()
           WHERE id = $1 RETURNING *`,
          [row.id, target, req.auth.accountId],
        )
      ).rows[0];
      // freeze 时生成 contract version snapshot（07 §4）
      await writeVersionSnapshot(client, updated, req.auth, '冻结契约');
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
