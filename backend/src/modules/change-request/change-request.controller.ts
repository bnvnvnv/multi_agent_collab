import { Router } from 'express';
import { z } from 'zod';
import type pg from 'pg';
import { getPool, withTransaction } from '../../database/db.js';
import { requireScope, assertProjectRole, type AuthContext } from '../../common/auth.js';
import { Errors } from '../../common/errors.js';
import { h, parseBody, parsePagination, listResponse, pathParam } from '../../common/http.js';
import { withIdempotency, writeTimeline } from '../../common/infra.js';
import { assertTransition, allowedCommands, type StateObjectType } from '../../common/state-machine.js';
import { recomputeUpstreamStatus } from '../../common/upstream-status.js';

export const changeRequestRouter = Router();

const targetTypeEnum = z.enum(['requirement', 'feature', 'design_doc', 'contract', 'task']);

/** 变更目标 → 表名（校验目标存在于同项目）。 */
const TARGET_TABLES: Record<string, string> = {
  requirement: 'requirements',
  feature: 'features',
  design_doc: 'design_docs',
  contract: 'contracts',
  task: 'tasks',
};

/** 接受变更后需要标记 context_stale 的任务状态（开发进行中，07 §12）。 */
const STALE_ELIGIBLE_TASK_STATUSES = [
  'claimed', 'in_progress', 'changeset_submitted', 'ci_running',
  'code_reviewing', 'testing', 'test_failed', 'review_failed',
];

async function loadChangeRequest(db: pg.Pool | pg.PoolClient, id: string, forUpdate = false) {
  const row = (
    await db.query(`SELECT * FROM change_requests WHERE id = $1${forUpdate ? ' FOR UPDATE' : ''}`, [id])
  ).rows[0];
  if (!row) throw Errors.notFound('变更请求', id);
  return row;
}

async function loadLinks(db: pg.Pool | pg.PoolClient, changeRequestId: string) {
  return (
    await db.query(
      `SELECT target_type, target_id, relation_type FROM change_request_links
       WHERE change_request_id = $1 AND deleted_at IS NULL`,
      [changeRequestId],
    )
  ).rows;
}

function toChangeRequest(r: Record<string, unknown>, links?: Array<Record<string, unknown>>) {
  return {
    id: r.id, projectId: r.project_id, title: r.title, description: r.description,
    reason: r.reason ?? null, impactAnalysis: r.impact_analysis ?? {}, status: r.status,
    createdAt: r.created_at, updatedAt: r.updated_at,
    ...(links
      ? { targets: links.map((l) => ({ targetType: l.target_type, targetId: l.target_id, relationType: l.relation_type })) }
      : {}),
  };
}

/**
 * 影响分析（07 §12）：从变更目标出发找到下游任务与设计文档。
 * contract → 关联任务 + 所属设计；design_doc → 关联任务；requirement/feature → 关联任务。
 */
async function collectAffected(client: pg.PoolClient, changeRequestId: string) {
  const links = await loadLinks(client, changeRequestId);
  const taskIds = new Set<string>();
  const designDocIds = new Set<string>();
  const contractIds = new Set<string>();
  const addTasks = async (sql: string, params: unknown[]) => {
    for (const r of (await client.query(sql, params)).rows) taskIds.add(r.task_id);
  };
  for (const link of links) {
    switch (link.target_type) {
      case 'task':
        taskIds.add(link.target_id);
        break;
      case 'contract': {
        contractIds.add(link.target_id);
        await addTasks(
          `SELECT task_id FROM task_contract_links WHERE contract_id = $1 AND deleted_at IS NULL`,
          [link.target_id],
        );
        const c = (await client.query(`SELECT design_doc_id FROM contracts WHERE id = $1`, [link.target_id])).rows[0];
        if (c?.design_doc_id) designDocIds.add(c.design_doc_id);
        break;
      }
      case 'design_doc':
        designDocIds.add(link.target_id);
        await addTasks(
          `SELECT task_id FROM task_design_docs WHERE design_doc_id = $1 AND deleted_at IS NULL`,
          [link.target_id],
        );
        break;
      case 'feature':
        await addTasks(`SELECT task_id FROM feature_tasks WHERE feature_id = $1 AND deleted_at IS NULL`, [
          link.target_id,
        ]);
        break;
      case 'requirement':
        await addTasks(
          `SELECT task_id FROM task_requirements WHERE requirement_id = $1 AND deleted_at IS NULL`,
          [link.target_id],
        );
        await addTasks(
          `SELECT ft.task_id FROM feature_tasks ft
           JOIN requirement_features rf ON rf.feature_id = ft.feature_id AND rf.deleted_at IS NULL
           WHERE rf.requirement_id = $1 AND ft.deleted_at IS NULL`,
          [link.target_id],
        );
        break;
    }
  }
  return { links, taskIds: [...taskIds], designDocIds: [...designDocIds], contractIds: [...contractIds] };
}

changeRequestRouter.post(
  '/change-requests',
  h(async (req, res) => {
    requireScope(req.auth, 'change_request', 'create');
    const body = parseBody(
      z.object({
        projectId: z.string().uuid(),
        title: z.string().min(1).max(300),
        description: z.string().min(1),
        reason: z.string().optional(),
        targets: z
          .array(z.object({ targetType: targetTypeEnum, targetId: z.string().uuid() }))
          .default([]),
      }),
      req.body,
    );
    await assertProjectRole(getPool(), req.auth, body.projectId, 'write');
    const { result } = await withIdempotency(req, 'change-request:create', () =>
      withTransaction(async (client) => {
        for (const t of body.targets) {
          const exists = (
            await client.query(
              `SELECT id FROM ${TARGET_TABLES[t.targetType]} WHERE id = $1 AND project_id = $2`,
              [t.targetId, body.projectId],
            )
          ).rows[0];
          if (!exists) throw Errors.notFound(`变更目标（${t.targetType}）`, t.targetId);
        }
        const row = (
          await client.query(
            `INSERT INTO change_requests (project_id, title, description, reason,
               created_by_account_id, created_by_api_key_id, created_by_agent_id)
             VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
            [
              body.projectId, body.title, body.description, body.reason ?? null,
              req.auth.accountId, req.auth.apiKeyId, req.auth.agentId,
            ],
          )
        ).rows[0];
        for (const t of body.targets) {
          await client.query(
            `INSERT INTO change_request_links (change_request_id, target_type, target_id) VALUES ($1,$2,$3)
             ON CONFLICT DO NOTHING`,
            [row.id, t.targetType, t.targetId],
          );
        }
        await writeTimeline(client, req.auth, {
          projectId: body.projectId,
          eventType: 'change_request.created',
          targetType: 'change_request',
          targetId: row.id,
          summary: `创建变更请求「${body.title}」`,
          payload: { targets: body.targets },
        });
        return toChangeRequest(row, body.targets.map((t) => ({ target_type: t.targetType, target_id: t.targetId, relation_type: 'affects' })));
      }),
    );
    res.status(201).json(result);
  }),
);

changeRequestRouter.get(
  '/change-requests',
  h(async (req, res) => {
    const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : null;
    if (!projectId) throw Errors.validation('缺少 projectId 查询参数');
    await assertProjectRole(getPool(), req.auth, projectId, 'read');
    const p = parsePagination(req);
    const params: unknown[] = [projectId];
    let where = `project_id = $1`;
    const status = typeof req.query.status === 'string' ? req.query.status : null;
    if (status) {
      params.push(status);
      where += ` AND status = $${params.length}`;
    }
    const total = (
      await getPool().query(`SELECT count(*)::int AS n FROM change_requests WHERE ${where}`, params)
    ).rows[0].n;
    const rows = await getPool().query(
      `SELECT * FROM change_requests WHERE ${where} ORDER BY created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, p.pageSize, p.offset],
    );
    res.json(listResponse(rows.rows.map((r) => toChangeRequest(r)), total, p));
  }),
);

changeRequestRouter.get(
  '/change-requests/:changeRequestId',
  h(async (req, res) => {
    const row = await loadChangeRequest(getPool(), pathParam(req, 'changeRequestId'));
    await assertProjectRole(getPool(), req.auth, row.project_id, 'read');
    const links = await loadLinks(getPool(), row.id);
    res.json(toChangeRequest(row, links));
  }),
);

/** 通用的状态转移 + timeline 帮助函数。 */
async function transitionChangeRequest(
  client: pg.PoolClient,
  auth: AuthContext,
  row: Record<string, unknown>,
  command: string,
  eventType: string,
  summary: string,
  extra: { impactAnalysis?: Record<string, unknown>; payload?: Record<string, unknown> } = {},
) {
  const target = assertTransition('change_request', row.status as string, command);
  const updated = (
    await client.query(
      `UPDATE change_requests SET status = $2${extra.impactAnalysis ? ', impact_analysis = $3' : ''}, updated_at = now()
       WHERE id = $1 RETURNING *`,
      extra.impactAnalysis ? [row.id, target, JSON.stringify(extra.impactAnalysis)] : [row.id, target],
    )
  ).rows[0];
  await writeTimeline(client, auth, {
    projectId: row.project_id as string,
    eventType,
    targetType: 'change_request',
    targetId: row.id as string,
    summary,
    payload: { fromStatus: row.status, toStatus: target, ...(extra.payload ?? {}) },
  });
  return updated;
}

changeRequestRouter.post(
  '/change-requests/:changeRequestId/analyze',
  h(async (req, res) => {
    requireScope(req.auth, 'change_request', 'update');
    const result = await withTransaction(async (client) => {
      const row = await loadChangeRequest(client, pathParam(req, 'changeRequestId'), true);
      await assertProjectRole(client, req.auth, row.project_id, 'write');
      const affected = await collectAffected(client, row.id);
      const affectedTasks = affected.taskIds.length
        ? (
            await client.query(
              `SELECT id, title, status FROM tasks WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL`,
              [affected.taskIds],
            )
          ).rows
        : [];
      const affectedDesignDocs = affected.designDocIds.length
        ? (
            await client.query(
              `SELECT id, title, status FROM design_docs WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL`,
              [affected.designDocIds],
            )
          ).rows
        : [];
      const impactAnalysis = {
        analyzedAt: new Date().toISOString(),
        affectedTasks,
        affectedDesignDocs,
        affectedContractIds: affected.contractIds,
      };
      const updated = await transitionChangeRequest(
        client, req.auth, row, 'analyze', 'change_request.updated',
        `变更请求「${row.title}」完成影响分析（${affectedTasks.length} 任务 / ${affectedDesignDocs.length} 设计）`,
        { impactAnalysis, payload: { affectedTaskIds: affected.taskIds } },
      );
      return toChangeRequest(updated);
    });
    res.json(result);
  }),
);

changeRequestRouter.post(
  '/change-requests/:changeRequestId/accept',
  h(async (req, res) => {
    requireScope(req.auth, 'change_request', 'update');
    const note = typeof req.body?.note === 'string' ? req.body.note : undefined;
    const result = await withTransaction(async (client) => {
      const row = await loadChangeRequest(client, pathParam(req, 'changeRequestId'), true);
      await assertProjectRole(client, req.auth, row.project_id, 'write');
      const updated = await transitionChangeRequest(
        client, req.auth, row, 'accept', 'change_request.accepted',
        `变更请求「${row.title}」被接受`, { payload: { note } },
      );
      const affected = await collectAffected(client, row.id);
      // 直接受影响的冻结对象 → change_pending（07 §12）
      const links = affected.links.filter((l) => l.target_type === 'contract' || l.target_type === 'design_doc');
      for (const link of links) {
        const table = TARGET_TABLES[link.target_type];
        const obj = (
          await client.query(`SELECT * FROM ${table} WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`, [
            link.target_id,
          ])
        ).rows[0];
        if (!obj || !allowedCommands(link.target_type as StateObjectType, obj.status).includes('request_change')) continue;
        const next = assertTransition(link.target_type as StateObjectType, obj.status, 'request_change');
        await client.query(`UPDATE ${table} SET status = $2, updated_at = now() WHERE id = $1`, [obj.id, next]);
        await writeTimeline(client, req.auth, {
          projectId: row.project_id,
          eventType: link.target_type === 'contract' ? 'contract.change_pending' : 'design.updated',
          targetType: link.target_type,
          targetId: obj.id,
          summary: `变更请求接受：${link.target_type}「${obj.name ?? obj.title}」进入 change_pending`,
          payload: { fromStatus: obj.status, toStatus: next, changeRequestId: row.id },
        });
      }
      // 受影响的开发中任务 → context_stale（存 previous_status），上下文快照标记 stale
      const staleTasks: string[] = [];
      for (const taskId of affected.taskIds) {
        const task = (
          await client.query(`SELECT * FROM tasks WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`, [taskId])
        ).rows[0];
        if (!task || !STALE_ELIGIBLE_TASK_STATUSES.includes(task.status)) continue;
        const next = assertTransition('task', task.status, 'mark_context_stale');
        await client.query(
          `UPDATE tasks SET status = $2, previous_status = $3, updated_at = now() WHERE id = $1`,
          [task.id, next, task.status],
        );
        await client.query(`UPDATE context_snapshots SET is_stale = true WHERE task_id = $1`, [task.id]);
        await writeTimeline(client, req.auth, {
          projectId: row.project_id,
          eventType: 'task.context_stale',
          targetType: 'task',
          targetId: task.id,
          summary: `变更请求接受：任务「${task.title}」上下文过期`,
          payload: { fromStatus: task.status, toStatus: next, changeRequestId: row.id },
        });
        await recomputeUpstreamStatus(client, req.auth, { taskId: task.id });
        staleTasks.push(task.id);
      }
      return { ...toChangeRequest(updated), staleTaskIds: staleTasks };
    });
    res.json(result);
  }),
);

changeRequestRouter.post(
  '/change-requests/:changeRequestId/reject',
  h(async (req, res) => {
    requireScope(req.auth, 'change_request', 'update');
    const reason = typeof req.body?.reason === 'string' ? req.body.reason : undefined;
    const result = await withTransaction(async (client) => {
      const row = await loadChangeRequest(client, pathParam(req, 'changeRequestId'), true);
      await assertProjectRole(client, req.auth, row.project_id, 'write');
      const updated = await transitionChangeRequest(
        client, req.auth, row, 'reject', 'change_request.rejected',
        `变更请求「${row.title}」被拒绝`, { payload: { reason } },
      );
      return toChangeRequest(updated);
    });
    res.json(result);
  }),
);

changeRequestRouter.post(
  '/change-requests/:changeRequestId/implement',
  h(async (req, res) => {
    requireScope(req.auth, 'change_request', 'update');
    const result = await withTransaction(async (client) => {
      const row = await loadChangeRequest(client, pathParam(req, 'changeRequestId'), true);
      await assertProjectRole(client, req.auth, row.project_id, 'write');
      const updated = await transitionChangeRequest(
        client, req.auth, row, 'implement', 'change_request.updated',
        `变更请求「${row.title}」实施完成，相关对象进入重新评审`,
      );
      // change_pending 的契约/设计 → 重新提交评审（禁止绕过评审直接回 approved）
      const links = (await loadLinks(client, row.id)).filter(
        (l) => l.target_type === 'contract' || l.target_type === 'design_doc',
      );
      for (const link of links) {
        const table = TARGET_TABLES[link.target_type];
        const obj = (
          await client.query(`SELECT * FROM ${table} WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`, [
            link.target_id,
          ])
        ).rows[0];
        if (!obj || obj.status !== 'change_pending') continue;
        const next = assertTransition(link.target_type as StateObjectType, obj.status, 'submit_review');
        await client.query(`UPDATE ${table} SET status = $2, updated_at = now() WHERE id = $1`, [obj.id, next]);
        await writeTimeline(client, req.auth, {
          projectId: row.project_id,
          eventType: link.target_type === 'contract' ? 'contract.updated' : 'design.submitted_for_review',
          targetType: link.target_type,
          targetId: obj.id,
          summary: `变更实施完成：${link.target_type}「${obj.name ?? obj.title}」重新提交评审`,
          payload: { fromStatus: obj.status, toStatus: next, changeRequestId: row.id },
        });
      }
      return toChangeRequest(updated);
    });
    res.json(result);
  }),
);

changeRequestRouter.post(
  '/change-requests/:changeRequestId/close',
  h(async (req, res) => {
    requireScope(req.auth, 'change_request', 'update');
    const result = await withTransaction(async (client) => {
      const row = await loadChangeRequest(client, pathParam(req, 'changeRequestId'), true);
      await assertProjectRole(client, req.auth, row.project_id, 'write');
      const updated = await transitionChangeRequest(
        client, req.auth, row, 'close', 'change_request.updated',
        `变更请求「${row.title}」关闭`,
      );
      return toChangeRequest(updated);
    });
    res.json(result);
  }),
);
