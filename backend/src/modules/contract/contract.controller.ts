import { Router } from 'express';
import { z } from 'zod';
import type pg from 'pg';
import { getPool, withTransaction } from '../../database/db.js';
import {
  requireScope, assertProjectRole, assertProjectCapability, type AuthContext,
} from '../../common/auth.js';
import { Errors } from '../../common/errors.js';
import { h, parseBody, parsePagination, listResponse, pathParam } from '../../common/http.js';
import { withIdempotency, writeTimeline } from '../../common/infra.js';
import { assertTransition } from '../../common/state-machine.js';
import { assertDesignRequirementsAnalysisApproved } from '../design/design.controller.js';
import { openReviewRound, toReviewRound } from '../review/review-rounds.js';

export const contractRouter = Router();

async function loadContract(db: pg.Pool | pg.PoolClient, id: string, forUpdate = false) {
  const row = (
    await db.query(`SELECT * FROM contracts WHERE id = $1 AND deleted_at IS NULL${forUpdate ? ' FOR UPDATE' : ''}`, [id])
  ).rows[0];
  if (!row) throw Errors.notFound('契约', id);
  return row;
}

async function loadContractBaseline(db: pg.Pool | pg.PoolClient, id: string) {
  const row = (
    await db.query(
      `SELECT baseline.*, contract.project_id
         FROM contract_baselines baseline
         JOIN contracts contract ON contract.id = baseline.contract_id
        WHERE baseline.id = $1 AND contract.deleted_at IS NULL`,
      [id],
    )
  ).rows[0];
  if (!row) throw Errors.notFound('契约 Baseline', id);
  return row;
}

async function writeVersionSnapshot(
  client: pg.PoolClient,
  row: Record<string, unknown>,
  auth: AuthContext,
  changeSummary: string | null,
) {
  await client.query(
    `INSERT INTO contract_versions
       (contract_id, version, status, name_snapshot, contract_type_snapshot, design_doc_id_snapshot,
        markdown_snapshot, schema_json_snapshot, change_summary, created_by_account_id,
        created_by_api_key_id, created_by_agent_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [
      row.id,
      row.version,
      row.status,
      row.name,
      row.contract_type,
      row.design_doc_id ?? null,
      row.markdown,
      JSON.stringify(row.schema_json ?? {}),
      changeSummary,
      auth.accountId,
      auth.apiKeyId,
      auth.agentId,
    ],
  );
}

function toContract(r: Record<string, unknown>) {
  return {
    id: r.id, projectId: r.project_id, designDocId: r.design_doc_id, contractType: r.contract_type,
    name: r.name, status: r.status, version: r.version, markdown: r.markdown, schemaJson: r.schema_json,
    activeBaselineId: r.active_baseline_id ?? null,
    createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

function toContractBaseline(r: Record<string, unknown>) {
  return {
    id: r.id,
    contractId: r.contract_id,
    contractVersionId: r.contract_version_id,
    baselineNumber: r.baseline_number,
    contentHash: r.content_hash,
    status: r.status,
    frozenAt: r.frozen_at,
    createdAt: r.created_at,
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
    await assertProjectCapability(getPool(), req.auth, body.projectId, 'contract:create');
    const { result } = await withIdempotency(req, 'contract:create', async (client) => {
        if (body.designDocId) {
          const design = (
            await client.query(
              `SELECT id FROM design_docs WHERE id = $1 AND project_id = $2 AND deleted_at IS NULL`,
              [body.designDocId, body.projectId],
            )
          ).rows[0];
          if (!design) throw Errors.notFound('设计文档', body.designDocId);
          await assertDesignRequirementsAnalysisApproved(client, body.designDocId);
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

contractRouter.get(
  '/contract-baselines/:baselineId',
  h(async (req, res) => {
    const row = await loadContractBaseline(getPool(), pathParam(req, 'baselineId'));
    await assertProjectRole(getPool(), req.auth, row.project_id, 'read');
    res.json(toContractBaseline(row));
  }),
);

contractRouter.post(
  '/contracts/:contractId/freeze',
  h(async (req, res) => {
    requireScope(req.auth, 'contract', 'freeze');
    const result = await withTransaction(async (client) => {
      const row = await loadContract(client, pathParam(req, 'contractId'), true);
      await assertProjectRole(client, req.auth, row.project_id, 'write');
      await assertProjectCapability(client, req.auth, row.project_id, 'contract:freeze');
      if (row.design_doc_id) {
        await assertDesignRequirementsAnalysisApproved(client, row.design_doc_id as string);
      }
      // 仅 approved 可冻结（04_STATUS_MACHINES §4）
      const target = assertTransition('contract', row.status, 'freeze');
      const revision = (
        await client.query(
          `SELECT id, content_hash FROM contract_versions
            WHERE contract_id = $1 AND version = $2`,
          [row.id, row.version],
        )
      ).rows[0];
      if (!revision) {
        throw Errors.conflict('REVISION_NOT_FOUND', '契约当前不可变 Revision 不存在', {
          contractId: row.id,
          version: row.version,
        });
      }
      await client.query(
        `UPDATE contract_baselines SET status = 'superseded'
          WHERE contract_id = $1 AND status = 'active'`,
        [row.id],
      );
      const baselineNumber = (
        await client.query(
          `SELECT COALESCE(max(baseline_number), 0)::int + 1 AS next
             FROM contract_baselines WHERE contract_id = $1`,
          [row.id],
        )
      ).rows[0].next as number;
      const baseline = (
        await client.query(
          `INSERT INTO contract_baselines
             (contract_id, contract_version_id, baseline_number, content_hash,
              frozen_by_account_id, frozen_by_api_key_id, frozen_by_agent_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7)
           RETURNING *`,
          [
            row.id,
            revision.id,
            baselineNumber,
            revision.content_hash,
            req.auth.accountId,
            req.auth.apiKeyId,
            req.auth.agentId,
          ],
        )
      ).rows[0];
      const sj = (row.schema_json ?? {}) as Record<string, unknown>;
      const machineVerifiable =
        row.contract_type === 'api' && !!sj.method && !!sj.path && !!sj.requestSchema && !!sj.responseSchema;
      const updated = (
        await client.query(
          `UPDATE contracts SET status = $2, active_baseline_id = $3, machine_verifiable = $4,
             updated_by_account_id = $5, updated_by_api_key_id = $6, updated_by_agent_id = $7,
             updated_at = now()
           WHERE id = $1 RETURNING *`,
          [
            row.id,
            target,
            baseline.id,
            machineVerifiable,
            req.auth.accountId,
            req.auth.apiKeyId,
            req.auth.agentId,
          ],
        )
      ).rows[0];
      await writeTimeline(client, req.auth, {
        projectId: row.project_id,
        eventType: 'contract.frozen',
        targetType: 'contract',
        targetId: row.id,
        summary: `冻结契约「${row.name}」Baseline #${baseline.baseline_number}`,
        payload: {
          fromStatus: row.status,
          toStatus: target,
          version: updated.version,
          revisionId: revision.id,
          baselineId: baseline.id,
          baselineNumber: baseline.baseline_number,
          contentHash: baseline.content_hash,
        },
      });
      return { ...toContract(updated), baseline: toContractBaseline(baseline) };
    });
    res.json(result);
  }),
);

/** 契约内容可直接编辑的状态；frozen 必须走 Change Request（07 §4）。 */
const EDITABLE_STATUSES = ['draft', 'changes_requested', 'change_pending'];

/**
 * 修改契约：change_pending/changes_requested 必须具有明确修改入口，否则
 * Change Request implement 后无法落地契约修改。使用乐观锁和 contract_versions 版本快照。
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
      await assertProjectCapability(client, req.auth, row.project_id, 'contract:update');
      if (row.design_doc_id) {
        await assertDesignRequirementsAnalysisApproved(client, row.design_doc_id as string);
      }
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
 * 使 reviewing 可达并闭合 Change Request 回环）。
 */
contractRouter.post(
  '/contracts/:contractId/submit-review',
  h(async (req, res) => {
    requireScope(req.auth, 'contract', 'submit');
    const result = await withTransaction(async (client) => {
      const row = await loadContract(client, pathParam(req, 'contractId'), true);
      await assertProjectRole(client, req.auth, row.project_id, 'write');
      await assertProjectCapability(client, req.auth, row.project_id, 'contract:submit');
      if (row.design_doc_id) {
        await assertDesignRequirementsAnalysisApproved(client, row.design_doc_id as string);
      }
      const target = assertTransition('contract', row.status, 'submit_review');
      const reviewRound = await openReviewRound(client, req.auth, {
        projectId: row.project_id,
        targetType: 'contract',
        targetId: row.id,
        revisionNumber: row.version,
      });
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
        payload: {
          fromStatus: row.status,
          toStatus: target,
          reviewRoundId: reviewRound.id,
          revisionId: reviewRound.revision_id,
          revisionNumber: reviewRound.revision_number,
        },
      });
      return { ...toContract(updated), reviewRound: toReviewRound(reviewRound) };
    });
    res.json(result);
  }),
);
