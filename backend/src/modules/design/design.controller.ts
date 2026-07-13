import { Router } from 'express';
import { z } from 'zod';
import type pg from 'pg';
import { getPool, withTransaction } from '../../database/db.js';
import { requireScope, assertProjectRole, assertProjectCapability, type AuthContext } from '../../common/auth.js';
import { Errors } from '../../common/errors.js';
import { h, parseBody, parsePagination, listResponse, pathParam } from '../../common/http.js';
import { withIdempotency, writeTimeline } from '../../common/infra.js';
import { assertTransition } from '../../common/state-machine.js';
import { markTasksContextStale } from '../../common/context-stale.js';
import { recomputeUpstreamStatus } from '../../common/upstream-status.js';
import { openReviewRound, toReviewRound } from '../review/review-rounds.js';
import { latestApprovedWorkflowStage } from '../review/workflow-stage-review.js';

export const designRouter = Router();

/** 内容可直接编辑的状态；frozen 必须走 Change Request（07 §4），评审中不允许改。 */
const EDITABLE_STATUSES = ['draft', 'changes_requested', 'change_pending'];

async function loadDesignDoc(db: pg.Pool | pg.PoolClient, id: string, forUpdate = false) {
  const row = (
    await db.query(`SELECT * FROM design_docs WHERE id = $1 AND deleted_at IS NULL${forUpdate ? ' FOR UPDATE' : ''}`, [id])
  ).rows[0];
  if (!row) throw Errors.notFound('设计文档', id);
  return row;
}

export async function designFeatureIds(db: pg.Pool | pg.PoolClient, designDocId: string): Promise<string[]> {
  return (
    await db.query(
      `SELECT feature_id FROM feature_design_docs
        WHERE design_doc_id = $1 AND deleted_at IS NULL ORDER BY feature_id`,
      [designDocId],
    )
  ).rows.map((row) => row.feature_id as string);
}

export async function assertFeatureRequirementsAnalysisApproved(
  db: pg.Pool | pg.PoolClient,
  featureIds: string[],
): Promise<void> {
  const requirementIds = (
    await db.query(
      `SELECT DISTINCT requirement_id FROM requirement_features
        WHERE feature_id = ANY($1::uuid[]) AND deleted_at IS NULL ORDER BY requirement_id`,
      [featureIds],
    )
  ).rows.map((row) => row.requirement_id as string);
  const approvals: Array<{ requirementId: string; approval: unknown }> = [];
  for (const requirementId of requirementIds) {
    approvals.push({
      requirementId,
      approval: await latestApprovedWorkflowStage(db, 'requirement', requirementId, 'analysis'),
    });
  }
  const blockedRequirementIds = approvals.filter(({ approval }) => !approval).map(({ requirementId }) => requirementId);
  if (requirementIds.length === 0 || blockedRequirementIds.length > 0) {
    throw Errors.conflict('WORKFLOW_STAGE_GATE_BLOCKED', '需求分析阶段尚未通过当前有效评审', {
      featureIds,
      requirementIds,
      blockedRequirementIds,
    });
  }
}

export async function assertDesignRequirementsAnalysisApproved(
  db: pg.Pool | pg.PoolClient,
  designDocId: string,
): Promise<void> {
  await assertFeatureRequirementsAnalysisApproved(db, await designFeatureIds(db, designDocId));
}

async function writeVersionSnapshot(
  client: pg.PoolClient,
  row: Record<string, unknown>,
  auth: AuthContext,
  changeSummary: string | null,
  sourceVersions: unknown[] = [],
) {
  await client.query(
    `INSERT INTO design_versions
       (design_doc_id, version, title_snapshot, summary_snapshot, markdown_snapshot,
        structured_json_snapshot, source_versions, change_summary, created_by_account_id,
        created_by_api_key_id, created_by_agent_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [
      row.id,
      row.version,
      row.title,
      row.summary ?? null,
      row.markdown,
      JSON.stringify(row.structured_json ?? {}),
      JSON.stringify(sourceVersions),
      changeSummary,
      auth.accountId,
      auth.apiKeyId,
      auth.agentId,
    ],
  );
}

function toDesignDoc(r: Record<string, unknown>) {
  return {
    id: r.id, projectId: r.project_id, title: r.title, summary: r.summary,
    markdown: r.markdown, structuredJson: r.structured_json, status: r.status,
    version: r.version, createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

designRouter.post(
  '/design-docs',
  h(async (req, res) => {
    requireScope(req.auth, 'design', 'create');
    const body = parseBody(
      z.object({
        projectId: z.string().uuid(),
        title: z.string().min(1).max(300),
        summary: z.string().optional(),
        markdown: z.string().min(1),
        structuredJson: z.record(z.unknown()).default({}),
        featureIds: z.array(z.string().uuid()).min(1),
      }),
      req.body,
    );
    await assertProjectRole(getPool(), req.auth, body.projectId, 'write');
    await assertProjectCapability(getPool(), req.auth, body.projectId, 'design:create');
    const { result } = await withIdempotency(req, 'design:create', async (client) => {
        const features = await client.query(
          `SELECT id, version FROM features WHERE project_id = $1 AND deleted_at IS NULL AND id = ANY($2::uuid[])`,
          [body.projectId, body.featureIds],
        );
        if (features.rows.length !== new Set(body.featureIds).size) {
          throw Errors.notFound('功能点（部分 featureIds 不属于该项目）');
        }
        await assertFeatureRequirementsAnalysisApproved(client, body.featureIds);
        const row = (
          await client.query(
            `INSERT INTO design_docs (project_id, title, summary, markdown, structured_json,
               created_by_account_id, created_by_api_key_id, created_by_agent_id)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
            [
              body.projectId, body.title, body.summary ?? null, body.markdown,
              JSON.stringify(body.structuredJson),
              req.auth.accountId, req.auth.apiKeyId, req.auth.agentId,
            ],
          )
        ).rows[0];
        await writeVersionSnapshot(
          client, row, req.auth, '创建设计文档',
          features.rows.map((f) => ({ featureId: f.id, version: f.version })),
        );
        for (const featureId of new Set(body.featureIds)) {
          await client.query(`INSERT INTO feature_design_docs (feature_id, design_doc_id) VALUES ($1,$2)`, [
            featureId,
            row.id,
          ]);
        }
        await writeTimeline(client, req.auth, {
          projectId: body.projectId,
          eventType: 'design.created',
          targetType: 'design_doc',
          targetId: row.id,
          summary: `创建设计文档「${row.title}」`,
        });
        // 设计创建 → 功能点 ready_for_design → designing，需求 → designing
        await recomputeUpstreamStatus(client, req.auth, { designDocId: row.id });
        return { ...toDesignDoc(row), featureIds: body.featureIds };
      },
    );
    res.status(201).json(result);
  }),
);

designRouter.get(
  '/design-docs',
  h(async (req, res) => {
    const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : null;
    if (!projectId) throw Errors.validation('缺少 projectId 查询参数');
    await assertProjectRole(getPool(), req.auth, projectId, 'read');
    const status = typeof req.query.status === 'string' ? req.query.status : null;
    const featureId = typeof req.query.featureId === 'string' ? req.query.featureId : null;
    const p = parsePagination(req);
    const params: unknown[] = [projectId];
    let where = `d.project_id = $1 AND d.deleted_at IS NULL`;
    if (status) {
      params.push(status);
      where += ` AND d.status = $${params.length}`;
    }
    if (featureId) {
      params.push(featureId);
      where += ` AND EXISTS (SELECT 1 FROM feature_design_docs fd
                   WHERE fd.design_doc_id = d.id AND fd.feature_id = $${params.length} AND fd.deleted_at IS NULL)`;
    }
    const total = (await getPool().query(`SELECT count(*)::int AS n FROM design_docs d WHERE ${where}`, params)).rows[0].n;
    const rows = await getPool().query(
      `SELECT d.* FROM design_docs d WHERE ${where} ORDER BY d.created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, p.pageSize, p.offset],
    );
    res.json(listResponse(rows.rows.map(toDesignDoc), total, p));
  }),
);

designRouter.get(
  '/design-docs/:designDocId',
  h(async (req, res) => {
    const row = await loadDesignDoc(getPool(), pathParam(req, 'designDocId'));
    await assertProjectRole(getPool(), req.auth, row.project_id, 'read');
    const features = await getPool().query(
      `SELECT feature_id FROM feature_design_docs WHERE design_doc_id = $1 AND deleted_at IS NULL`,
      [row.id],
    );
    res.json({ ...toDesignDoc(row), featureIds: features.rows.map((r) => r.feature_id) });
  }),
);

designRouter.patch(
  '/design-docs/:designDocId',
  h(async (req, res) => {
    requireScope(req.auth, 'design', 'update');
    const body = parseBody(
      z
        .object({
          expectedVersion: z.number().int().positive().optional(),
          version: z.number().int().positive().optional(),
          title: z.string().min(1).max(300).optional(),
          summary: z.string().optional(),
          markdown: z.string().optional(),
          structuredJson: z.record(z.unknown()).optional(),
          changeSummary: z.string().optional(),
        })
        .refine((b) => b.expectedVersion !== undefined || b.version !== undefined, {
          message: '缺少乐观锁版本号 expectedVersion',
        }),
      req.body,
    );
    const result = await withTransaction(async (client) => {
      const row = await loadDesignDoc(client, pathParam(req, 'designDocId'), true);
      await assertProjectRole(client, req.auth, row.project_id, 'write');
      await assertProjectCapability(client, req.auth, row.project_id, 'design:update');
      await assertFeatureRequirementsAnalysisApproved(client, await designFeatureIds(client, row.id));
      if (!EDITABLE_STATUSES.includes(row.status)) {
        throw Errors.invalidState(
          `设计文档当前状态为 ${row.status}，不允许直接编辑（frozen 需走 Change Request）`,
          { currentStatus: row.status },
        );
      }
      const expected = body.expectedVersion ?? body.version!;
      if (expected !== row.version) throw Errors.versionConflict(expected, row.version);
      // 评审打回后修改 → 回到 draft（04_STATUS_MACHINES §3）
      const nextStatus =
        row.status === 'changes_requested' ? assertTransition('design_doc', row.status, 'revise') : row.status;
      const updated = (
        await client.query(
          `UPDATE design_docs SET title = $2, summary = $3, markdown = $4, structured_json = $5,
             status = $6, version = version + 1, updated_by_account_id = $7,
             updated_by_api_key_id = $8, updated_by_agent_id = $9, updated_at = now()
           WHERE id = $1 RETURNING *`,
          [
            row.id,
            body.title ?? row.title,
            body.summary ?? row.summary,
            body.markdown ?? row.markdown,
            JSON.stringify(body.structuredJson ?? row.structured_json ?? {}),
            nextStatus,
            req.auth.accountId,
            req.auth.apiKeyId,
            req.auth.agentId,
          ],
        )
      ).rows[0];
      await writeVersionSnapshot(client, updated, req.auth, body.changeSummary ?? '更新设计文档');
      await writeTimeline(client, req.auth, {
        projectId: row.project_id,
        eventType: 'design.updated',
        targetType: 'design_doc',
        targetId: row.id,
        summary: `更新设计文档「${updated.title}」至 v${updated.version}`,
        payload: { version: updated.version },
      });
      // 直接 PATCH 设计同样传播 context_stale，不能只依赖 Change Request 流程。
      const downstream = await client.query(
        `SELECT task_id FROM task_design_docs WHERE design_doc_id = $1 AND deleted_at IS NULL`,
        [row.id],
      );
      const staleTaskIds = await markTasksContextStale(
        client, req.auth, row.project_id,
        downstream.rows.map((r) => r.task_id),
        {
          summary: (title) => `设计文档「${updated.title}」更新至 v${updated.version}：任务「${title}」上下文过期`,
          payload: { designDocId: row.id, designVersion: updated.version },
        },
      );
      await recomputeUpstreamStatus(client, req.auth, { designDocId: row.id });
      return { ...toDesignDoc(updated), staleTaskIds };
    });
    res.json(result);
  }),
);

designRouter.post(
  '/design-docs/:designDocId/submit-review',
  h(async (req, res) => {
    requireScope(req.auth, 'design', 'submit');
    const result = await withTransaction(async (client) => {
      const row = await loadDesignDoc(client, pathParam(req, 'designDocId'), true);
      await assertProjectRole(client, req.auth, row.project_id, 'write');
      await assertProjectCapability(client, req.auth, row.project_id, 'design:submit');
      await assertFeatureRequirementsAnalysisApproved(client, await designFeatureIds(client, row.id));
      const target = assertTransition('design_doc', row.status, 'submit_review');
      const reviewRound = await openReviewRound(client, req.auth, {
        projectId: row.project_id,
        targetType: 'design_doc',
        targetId: row.id,
        revisionNumber: row.version,
      });
      const updated = (
        await client.query(
          `UPDATE design_docs SET status = $2, updated_by_account_id = $3, updated_by_api_key_id = $4,
             updated_by_agent_id = $5, updated_at = now() WHERE id = $1 RETURNING *`,
          [row.id, target, req.auth.accountId, req.auth.apiKeyId, req.auth.agentId],
        )
      ).rows[0];
      await writeTimeline(client, req.auth, {
        projectId: row.project_id,
        eventType: 'design.submitted_for_review',
        targetType: 'design_doc',
        targetId: row.id,
        summary: `设计文档「${row.title}」提交评审`,
        payload: {
          fromStatus: row.status,
          toStatus: target,
          reviewRoundId: reviewRound.id,
          revisionId: reviewRound.revision_id,
          revisionNumber: reviewRound.revision_number,
        },
      });
      // 功能点 designing → design_reviewing
      await recomputeUpstreamStatus(client, req.auth, { designDocId: row.id });
      return { ...toDesignDoc(updated), reviewRound: toReviewRound(reviewRound) };
    });
    res.json(result);
  }),
);

/** 冻结设计文档（04_STATUS_MACHINES §3：approved → frozen；冻结后修改必须走 Change Request）。 */
designRouter.post(
  '/design-docs/:designDocId/freeze',
  h(async (req, res) => {
    requireScope(req.auth, 'design', 'freeze');
    const result = await withTransaction(async (client) => {
      const row = await loadDesignDoc(client, pathParam(req, 'designDocId'), true);
      await assertProjectRole(client, req.auth, row.project_id, 'write');
      await assertProjectCapability(client, req.auth, row.project_id, 'design:freeze');
      await assertFeatureRequirementsAnalysisApproved(client, await designFeatureIds(client, row.id));
      const target = assertTransition('design_doc', row.status, 'freeze');
      const updated = (
        await client.query(
          `UPDATE design_docs SET status = $2, updated_by_account_id = $3,
             updated_by_api_key_id = $4, updated_by_agent_id = $5, updated_at = now()
           WHERE id = $1 RETURNING *`,
          [row.id, target, req.auth.accountId, req.auth.apiKeyId, req.auth.agentId],
        )
      ).rows[0];
      await writeTimeline(client, req.auth, {
        projectId: row.project_id,
        eventType: 'design.frozen',
        targetType: 'design_doc',
        targetId: row.id,
        summary: `冻结设计文档「${row.title}」Revision v${updated.version}`,
        payload: { fromStatus: row.status, toStatus: target, version: updated.version },
      });
      await recomputeUpstreamStatus(client, req.auth, { designDocId: row.id });
      return toDesignDoc(updated);
    });
    res.json(result);
  }),
);
