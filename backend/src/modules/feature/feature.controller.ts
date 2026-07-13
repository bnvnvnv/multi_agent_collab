import { Router } from 'express';
import { z } from 'zod';
import type pg from 'pg';
import { getPool, withTransaction } from '../../database/db.js';
import { requireScope, assertProjectRole, assertProjectCapability, type AuthContext } from '../../common/auth.js';
import { Errors } from '../../common/errors.js';
import { h, parseBody, parsePagination, listResponse, pathParam } from '../../common/http.js';
import { withIdempotency, writeTimeline } from '../../common/infra.js';
import { assertTransition } from '../../common/state-machine.js';
import { recomputeUpstreamStatus } from '../../common/upstream-status.js';
import { markTasksContextStale } from '../../common/context-stale.js';
import { latestApprovedWorkflowStage } from '../review/workflow-stage-review.js';

export const featureRouter = Router();

/** 功能点内容不可再编辑的状态（状态本身主要由服务端推导）。 */
const NON_EDITABLE_STATUSES = ['done', 'deprecated'];

/** 功能点是需求设计的输出，只有需求分析当前版本批准后才能创建。 */
const REQUIREMENT_DESIGN_PHASE = ['ready_for_design', 'designing', 'ready_for_dev', 'developing', 'verifying'];

async function loadFeature(db: pg.Pool | pg.PoolClient, id: string, forUpdate = false) {
  const row = (
    await db.query(`SELECT * FROM features WHERE id = $1 AND deleted_at IS NULL${forUpdate ? ' FOR UPDATE' : ''}`, [id])
  ).rows[0];
  if (!row) throw Errors.notFound('功能点', id);
  return row;
}

async function assertFeatureAnalysisApproved(
  db: pg.Pool | pg.PoolClient,
  featureId: string,
): Promise<void> {
  const requirementIds = (
    await db.query(
      `SELECT requirement_id FROM requirement_features
        WHERE feature_id = $1 AND deleted_at IS NULL ORDER BY requirement_id`,
      [featureId],
    )
  ).rows.map((row) => String(row.requirement_id));
  const blockedRequirementIds: string[] = [];
  for (const requirementId of requirementIds) {
    if (!(await latestApprovedWorkflowStage(db, 'requirement', requirementId, 'analysis'))) {
      blockedRequirementIds.push(requirementId);
    }
  }
  if (requirementIds.length === 0 || blockedRequirementIds.length > 0) {
    throw Errors.conflict('WORKFLOW_STAGE_GATE_BLOCKED', '需求分析阶段尚未通过当前有效评审', {
      featureId,
      requirementIds,
      blockedRequirementIds,
    });
  }
}

async function writeVersionSnapshot(
  client: pg.PoolClient,
  row: Record<string, unknown>,
  auth: AuthContext,
  changeSummary: string | null,
) {
  await client.query(
    `INSERT INTO feature_versions (feature_id, version, title, summary, markdown_snapshot,
       structured_json_snapshot, change_summary, created_by_account_id, created_by_api_key_id, created_by_agent_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [
      row.id, row.version, row.title, row.summary, row.markdown,
      JSON.stringify(row.structured_json ?? {}), changeSummary,
      auth.accountId, auth.apiKeyId, auth.agentId,
    ],
  );
}

function toFeature(r: Record<string, unknown>) {
  return {
    id: r.id, seq: r.seq, projectId: r.project_id, title: r.title, summary: r.summary,
    markdown: r.markdown, structuredJson: r.structured_json, status: r.status,
    version: r.version, createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

featureRouter.post(
  '/features',
  h(async (req, res) => {
    requireScope(req.auth, 'feature', 'create');
    const body = parseBody(
      z.object({
        projectId: z.string().uuid(),
        title: z.string().min(1).max(300),
        summary: z.string().optional(),
        markdown: z.string().default(''),
        structuredJson: z.record(z.unknown()).default({}),
        requirementIds: z.array(z.string().uuid()).min(1),
        acceptanceCriteriaIds: z.array(z.string()).default([]),
      }),
      req.body,
    );
    await assertProjectRole(getPool(), req.auth, body.projectId, 'write');
    await assertProjectCapability(getPool(), req.auth, body.projectId, 'feature:create');
    const { result } = await withIdempotency(req, 'feature:create', async (client) => {
        const requirements = await client.query(
          `SELECT requirement.id, requirement.status
             FROM requirements requirement
            WHERE requirement.project_id = $1 AND requirement.deleted_at IS NULL
              AND requirement.id = ANY($2::uuid[])`,
          [body.projectId, body.requirementIds],
        );
        if (requirements.rows.length !== new Set(body.requirementIds).size) {
          throw Errors.notFound('需求（部分 requirementIds 不属于该项目）');
        }
        const blockedRequirements: Array<{ id: string; status: string }> = [];
        for (const requirement of requirements.rows) {
          const approved = REQUIREMENT_DESIGN_PHASE.includes(requirement.status)
            && Boolean(await latestApprovedWorkflowStage(client, 'requirement', requirement.id, 'analysis'));
          if (!approved) blockedRequirements.push({ id: requirement.id, status: requirement.status });
        }
        if (blockedRequirements.length > 0) {
          throw Errors.conflict(
            'REQUIREMENT_ANALYSIS_NOT_APPROVED',
            '需求分析通过前不能派生功能点',
            { requirements: blockedRequirements },
          );
        }
        const row = (
          await client.query(
            `INSERT INTO features (project_id, title, summary, markdown, structured_json, status,
               created_by_account_id, created_by_api_key_id, created_by_agent_id)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
            [
              body.projectId, body.title, body.summary ?? null, body.markdown,
              JSON.stringify(body.structuredJson), 'ready_for_design',
              req.auth.accountId, req.auth.apiKeyId, req.auth.agentId,
            ],
          )
        ).rows[0];
        await writeVersionSnapshot(client, row, req.auth, '创建功能点');
        for (const requirementId of new Set(body.requirementIds)) {
          await client.query(
            `INSERT INTO requirement_features (requirement_id, feature_id, acceptance_criteria_ids) VALUES ($1,$2,$3)`,
            [requirementId, row.id, body.acceptanceCriteriaIds],
          );
        }
        await writeTimeline(client, req.auth, {
          projectId: body.projectId,
          eventType: 'feature.created',
          targetType: 'feature',
          targetId: row.id,
          summary: `创建功能点「${row.title}」`,
        });
        return { ...toFeature(row), requirementIds: body.requirementIds };
      },
    );
    res.status(201).json(result);
  }),
);

featureRouter.get(
  '/features',
  h(async (req, res) => {
    const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : null;
    if (!projectId) throw Errors.validation('缺少 projectId 查询参数');
    await assertProjectRole(getPool(), req.auth, projectId, 'read');
    const status = typeof req.query.status === 'string' ? req.query.status : null;
    const requirementId = typeof req.query.requirementId === 'string' ? req.query.requirementId : null;
    const p = parsePagination(req);
    const params: unknown[] = [projectId];
    let where = `f.project_id = $1 AND f.deleted_at IS NULL`;
    if (status) {
      params.push(status);
      where += ` AND f.status = $${params.length}`;
    }
    if (requirementId) {
      params.push(requirementId);
      where += ` AND EXISTS (SELECT 1 FROM requirement_features rf
                   WHERE rf.feature_id = f.id AND rf.requirement_id = $${params.length} AND rf.deleted_at IS NULL)`;
    }
    const total = (await getPool().query(`SELECT count(*)::int AS n FROM features f WHERE ${where}`, params)).rows[0].n;
    const rows = await getPool().query(
      `SELECT f.* FROM features f WHERE ${where} ORDER BY f.created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, p.pageSize, p.offset],
    );
    res.json(listResponse(rows.rows.map(toFeature), total, p));
  }),
);

featureRouter.get(
  '/features/:featureId',
  h(async (req, res) => {
    const row = await loadFeature(getPool(), pathParam(req, 'featureId'));
    await assertProjectRole(getPool(), req.auth, row.project_id, 'read');
    const requirements = await getPool().query(
      `SELECT requirement_id FROM requirement_features WHERE feature_id = $1 AND deleted_at IS NULL`,
      [row.id],
    );
    res.json({ ...toFeature(row), requirementIds: requirements.rows.map((r) => r.requirement_id) });
  }),
);

featureRouter.patch(
  '/features/:featureId',
  h(async (req, res) => {
    requireScope(req.auth, 'feature', 'update');
    const body = parseBody(
      z
        .object({
          expectedVersion: z.number().int().positive().optional(),
          version: z.number().int().positive().optional(),
          title: z.string().min(1).max(300).optional(),
          summary: z.string().optional(),
          markdown: z.string().optional(),
          structuredJson: z.record(z.unknown()).optional(),
          acceptanceCriteriaIds: z.array(z.string()).optional(),
          changeSummary: z.string().optional(),
        })
        .refine((b) => b.expectedVersion !== undefined || b.version !== undefined, {
          message: '缺少乐观锁版本号 expectedVersion',
        }),
      req.body,
    );
    const result = await withTransaction(async (client) => {
      const row = await loadFeature(client, pathParam(req, 'featureId'), true);
      await assertProjectRole(client, req.auth, row.project_id, 'write');
      await assertProjectCapability(client, req.auth, row.project_id, 'feature:update');
      await assertFeatureAnalysisApproved(client, row.id as string);
      if (NON_EDITABLE_STATUSES.includes(row.status)) {
        throw Errors.invalidState(`功能点当前状态为 ${row.status}，不允许编辑内容`, { currentStatus: row.status });
      }
      const expected = body.expectedVersion ?? body.version!;
      if (expected !== row.version) throw Errors.versionConflict(expected, row.version);
      const updated = (
        await client.query(
          `UPDATE features SET title = $2, summary = $3, markdown = $4, structured_json = $5,
             version = version + 1, updated_by_account_id = $6, updated_by_api_key_id = $7,
             updated_by_agent_id = $8, updated_at = now()
           WHERE id = $1 RETURNING *`,
          [
            row.id,
            body.title ?? row.title,
            body.summary ?? row.summary,
            body.markdown ?? row.markdown,
            JSON.stringify(body.structuredJson ?? row.structured_json ?? {}),
            req.auth.accountId,
            req.auth.apiKeyId,
            req.auth.agentId,
          ],
        )
      ).rows[0];
      await writeVersionSnapshot(client, updated, req.auth, body.changeSummary ?? '更新功能点');
      if (body.acceptanceCriteriaIds) {
        await client.query(
          `UPDATE requirement_features SET acceptance_criteria_ids = $2 WHERE feature_id = $1 AND deleted_at IS NULL`,
          [row.id, body.acceptanceCriteriaIds],
        );
      }
      await writeTimeline(client, req.auth, {
        projectId: row.project_id,
        eventType: 'feature.updated',
        targetType: 'feature',
        targetId: row.id,
        summary: `更新功能点「${updated.title}」至 v${updated.version}`,
        payload: { version: updated.version },
      });
      const downstream = await client.query(
        `SELECT task_id FROM feature_tasks WHERE feature_id = $1 AND deleted_at IS NULL`,
        [row.id],
      );
      const staleTaskIds = await markTasksContextStale(
        client,
        req.auth,
        row.project_id,
        downstream.rows.map((item) => item.task_id as string),
        {
          summary: (title) => `功能点「${updated.title}」更新至 v${updated.version}：工作项「${title}」上下文过期`,
          payload: { featureId: row.id, featureVersion: updated.version },
        },
      );
      return { ...toFeature(updated), staleTaskIds };
    });
    res.json(result);
  }),
);

/** 废弃功能点（04_STATUS_MACHINES §2：deprecate 可从活跃/done/problem/blocked 触发）。 */
featureRouter.post(
  '/features/:featureId/deprecate',
  h(async (req, res) => {
    requireScope(req.auth, 'feature', 'update');
    const reason = typeof req.body?.reason === 'string' ? req.body.reason : undefined;
    const result = await withTransaction(async (client) => {
      const row = await loadFeature(client, pathParam(req, 'featureId'), true);
      await assertProjectRole(client, req.auth, row.project_id, 'write');
      await assertProjectCapability(client, req.auth, row.project_id, 'feature:update');
      const target = assertTransition('feature', row.status, 'deprecate');
      const updated = (
        await client.query(
          `UPDATE features SET status = $2, updated_by_account_id = $3, updated_by_api_key_id = $4,
             updated_by_agent_id = $5, updated_at = now() WHERE id = $1 RETURNING *`,
          [row.id, target, req.auth.accountId, req.auth.apiKeyId, req.auth.agentId],
        )
      ).rows[0];
      await writeTimeline(client, req.auth, {
        projectId: row.project_id,
        eventType: 'feature.deprecated',
        targetType: 'feature',
        targetId: row.id,
        summary: `废弃功能点「${row.title}」`,
        payload: { fromStatus: row.status, toStatus: target, reason },
      });
      // 上游需求状态重算（功能点废弃后需求可能回到 ready_for_design 等）
      await recomputeUpstreamStatus(client, req.auth, { featureId: row.id });
      return toFeature(updated);
    });
    res.json(result);
  }),
);

/**
 * 重新打开功能点（UI 设计系统 §9.5，D2 可重做）：done → task_splitting，
 * 等待补拆新任务或重开既有任务；无非 done 任务时会重新出现在任务池"拆分"工种。
 */
featureRouter.post(
  '/features/:featureId/reopen',
  h(async (req, res) => {
    requireScope(req.auth, 'feature', 'update');
    const reason = typeof req.body?.reason === 'string' ? req.body.reason : undefined;
    const result = await withTransaction(async (client) => {
      const row = await loadFeature(client, pathParam(req, 'featureId'), true);
      await assertProjectRole(client, req.auth, row.project_id, 'write');
      await assertProjectCapability(client, req.auth, row.project_id, 'feature:update');
      const target = assertTransition('feature', row.status, 'reopen');
      const updated = (
        await client.query(
          `UPDATE features SET status = $2, updated_by_account_id = $3, updated_by_api_key_id = $4,
             updated_by_agent_id = $5, updated_at = now() WHERE id = $1 RETURNING *`,
          [row.id, target, req.auth.accountId, req.auth.apiKeyId, req.auth.agentId],
        )
      ).rows[0];
      await writeTimeline(client, req.auth, {
        projectId: row.project_id,
        eventType: 'feature.reopened',
        targetType: 'feature',
        targetId: row.id,
        summary: `重新打开功能点「${row.title}」`,
        payload: { fromStatus: row.status, toStatus: target, reason },
      });
      return toFeature(updated);
    });
    res.json(result);
  }),
);
