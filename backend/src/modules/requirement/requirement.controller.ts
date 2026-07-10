import { Router } from 'express';
import { z } from 'zod';
import type pg from 'pg';
import { getPool, withTransaction } from '../../database/db.js';
import { requireScope, assertProjectRole, assertNotSameActor, type AuthContext } from '../../common/auth.js';
import { Errors } from '../../common/errors.js';
import { h, parseBody, parsePagination, listResponse, pathParam } from '../../common/http.js';
import { withIdempotency, writeTimeline } from '../../common/infra.js';
import { assertTransition } from '../../common/state-machine.js';
import { markTasksContextStale } from '../../common/context-stale.js';

export const requirementRouter = Router();

/** 内容可编辑的状态（评审中/已定稿的需求内容不允许直接改，走 submit-review / Change Request）。 */
const EDITABLE_STATUSES = ['draft', 'clarifying', 'changes_requested'];

const priorityEnum = z.enum(['low', 'medium', 'high', 'critical']);

async function loadRequirement(db: pg.Pool | pg.PoolClient, id: string, forUpdate = false) {
  const row = (
    await db.query(`SELECT * FROM requirements WHERE id = $1 AND deleted_at IS NULL${forUpdate ? ' FOR UPDATE' : ''}`, [id])
  ).rows[0];
  if (!row) throw Errors.notFound('需求', id);
  return row;
}

/** 版本表快照写入（requirement_versions，UNIQUE(requirement_id, version)）。 */
async function writeVersionSnapshot(
  client: pg.PoolClient,
  row: Record<string, unknown>,
  auth: AuthContext,
  changeSummary: string | null,
) {
  await client.query(
    `INSERT INTO requirement_versions (requirement_id, version, title, summary, markdown_snapshot,
       structured_json_snapshot, change_summary, created_by_account_id, created_by_api_key_id, created_by_agent_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [
      row.id, row.version, row.title, row.summary, row.markdown,
      JSON.stringify(row.structured_json ?? {}), changeSummary,
      auth.accountId, auth.apiKeyId, auth.agentId,
    ],
  );
}

/** 校验仓库属于同一项目。 */
async function assertRepositoriesInProject(db: pg.Pool | pg.PoolClient, projectId: string, repositoryIds: string[]) {
  if (!repositoryIds.length) return;
  const found = await db.query(`SELECT id FROM repositories WHERE project_id = $1 AND id = ANY($2::uuid[])`, [
    projectId,
    repositoryIds,
  ]);
  if (found.rows.length !== new Set(repositoryIds).size) {
    throw Errors.notFound('仓库（部分 repositoryIds 不属于该项目）');
  }
}

async function getRepositoryIds(db: pg.Pool | pg.PoolClient, requirementId: string): Promise<string[]> {
  const rows = await db.query(
    `SELECT repository_id FROM requirement_repositories WHERE requirement_id = $1 AND deleted_at IS NULL`,
    [requirementId],
  );
  return rows.rows.map((r) => r.repository_id);
}

function toRequirement(r: Record<string, unknown>) {
  return {
    id: r.id, seq: r.seq, projectId: r.project_id, title: r.title, summary: r.summary,
    markdown: r.markdown, structuredJson: r.structured_json, status: r.status,
    priority: r.priority, version: r.version, createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

requirementRouter.post(
  '/requirements',
  h(async (req, res) => {
    requireScope(req.auth, 'requirement', 'create');
    const body = parseBody(
      z.object({
        projectId: z.string().uuid(),
        title: z.string().min(1).max(300),
        summary: z.string().optional(),
        markdown: z.string().min(1),
        structuredJson: z.record(z.unknown()).default({}),
        priority: priorityEnum.default('medium'),
        repositoryIds: z.array(z.string().uuid()).default([]),
      }),
      req.body,
    );
    await assertProjectRole(getPool(), req.auth, body.projectId, 'write');
    const { result } = await withIdempotency(req, 'requirement:create', async (client) => {
        await assertRepositoriesInProject(client, body.projectId, body.repositoryIds);
        const row = (
          await client.query(
            `INSERT INTO requirements (project_id, title, summary, markdown, structured_json, priority,
               created_by_account_id, created_by_api_key_id, created_by_agent_id)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
            [
              body.projectId, body.title, body.summary ?? null, body.markdown,
              JSON.stringify(body.structuredJson), body.priority,
              req.auth.accountId, req.auth.apiKeyId, req.auth.agentId,
            ],
          )
        ).rows[0];
        await writeVersionSnapshot(client, row, req.auth, '创建需求');
        for (const repositoryId of new Set(body.repositoryIds)) {
          await client.query(`INSERT INTO requirement_repositories (requirement_id, repository_id) VALUES ($1,$2)`, [
            row.id,
            repositoryId,
          ]);
        }
        await writeTimeline(client, req.auth, {
          projectId: body.projectId,
          eventType: 'requirement.created',
          targetType: 'requirement',
          targetId: row.id,
          summary: `创建需求「${row.title}」`,
        });
        return { ...toRequirement(row), repositoryIds: body.repositoryIds };
      },
    );
    res.status(201).json(result);
  }),
);

requirementRouter.get(
  '/requirements',
  h(async (req, res) => {
    const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : null;
    if (!projectId) throw Errors.validation('缺少 projectId 查询参数');
    await assertProjectRole(getPool(), req.auth, projectId, 'read');
    const status = typeof req.query.status === 'string' ? req.query.status : null;
    const p = parsePagination(req);
    const where = `project_id = $1 AND deleted_at IS NULL${status ? ' AND status = $2' : ''}`;
    const params: unknown[] = status ? [projectId, status] : [projectId];
    const total = (
      await getPool().query(`SELECT count(*)::int AS n FROM requirements WHERE ${where}`, params)
    ).rows[0].n;
    const rows = await getPool().query(
      `SELECT * FROM requirements WHERE ${where} ORDER BY created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, p.pageSize, p.offset],
    );
    res.json(listResponse(rows.rows.map(toRequirement), total, p));
  }),
);

requirementRouter.get(
  '/requirements/:requirementId',
  h(async (req, res) => {
    const row = await loadRequirement(getPool(), pathParam(req, 'requirementId'));
    await assertProjectRole(getPool(), req.auth, row.project_id, 'read');
    res.json({ ...toRequirement(row), repositoryIds: await getRepositoryIds(getPool(), row.id) });
  }),
);

requirementRouter.patch(
  '/requirements/:requirementId',
  h(async (req, res) => {
    requireScope(req.auth, 'requirement', 'update');
    const body = parseBody(
      z
        .object({
          // 乐观锁：expectedVersion（编码约定）与 version（OpenAPI 字段）二者取一
          expectedVersion: z.number().int().positive().optional(),
          version: z.number().int().positive().optional(),
          title: z.string().min(1).max(300).optional(),
          summary: z.string().optional(),
          markdown: z.string().optional(),
          structuredJson: z.record(z.unknown()).optional(),
          priority: priorityEnum.optional(),
          repositoryIds: z.array(z.string().uuid()).optional(),
          changeSummary: z.string().optional(),
        })
        .refine((b) => b.expectedVersion !== undefined || b.version !== undefined, {
          message: '缺少乐观锁版本号 expectedVersion',
        }),
      req.body,
    );
    const result = await withTransaction(async (client) => {
      const row = await loadRequirement(client, pathParam(req, 'requirementId'), true);
      await assertProjectRole(client, req.auth, row.project_id, 'write');
      if (!EDITABLE_STATUSES.includes(row.status)) {
        throw Errors.invalidState(`需求当前状态为 ${row.status}，不允许直接编辑内容`, { currentStatus: row.status });
      }
      const expected = body.expectedVersion ?? body.version!;
      if (expected !== row.version) throw Errors.versionConflict(expected, row.version);
      // 评审打回后修改 → 回到 draft（04_STATUS_MACHINES §1 转移表）
      const nextStatus =
        row.status === 'changes_requested' ? assertTransition('requirement', row.status, 'revise') : row.status;
      const updated = (
        await client.query(
          `UPDATE requirements SET title = $2, summary = $3, markdown = $4, structured_json = $5,
             priority = $6, status = $7, version = version + 1, updated_by_account_id = $8,
             updated_by_api_key_id = $9, updated_by_agent_id = $10, updated_at = now()
           WHERE id = $1 RETURNING *`,
          [
            row.id,
            body.title ?? row.title,
            body.summary ?? row.summary,
            body.markdown ?? row.markdown,
            JSON.stringify(body.structuredJson ?? row.structured_json ?? {}),
            body.priority ?? row.priority,
            nextStatus,
            req.auth.accountId,
            req.auth.apiKeyId,
            req.auth.agentId,
          ],
        )
      ).rows[0];
      await writeVersionSnapshot(client, updated, req.auth, body.changeSummary ?? '更新需求');
      if (body.repositoryIds) {
        await assertRepositoriesInProject(client, row.project_id, body.repositoryIds);
        await client.query(
          `UPDATE requirement_repositories SET deleted_at = now()
           WHERE requirement_id = $1 AND deleted_at IS NULL AND repository_id <> ALL($2::uuid[])`,
          [row.id, body.repositoryIds],
        );
        for (const repositoryId of new Set(body.repositoryIds)) {
          await client.query(
            `INSERT INTO requirement_repositories (requirement_id, repository_id) VALUES ($1,$2)
             ON CONFLICT (requirement_id, repository_id) DO UPDATE SET deleted_at = NULL`,
            [row.id, repositoryId],
          );
        }
      }
      await writeTimeline(client, req.auth, {
        projectId: row.project_id,
        eventType: 'requirement.updated',
        targetType: 'requirement',
        targetId: row.id,
        summary: `更新需求「${updated.title}」至 v${updated.version}`,
        payload: { version: updated.version },
      });
      // 直接 PATCH 需求同样传播 context_stale（对抗审核 P1：不只 Change Request 流程触发）
      const downstream = await client.query(
        `SELECT task_id FROM task_requirements WHERE requirement_id = $1 AND deleted_at IS NULL
         UNION
         SELECT ft.task_id FROM feature_tasks ft
         JOIN requirement_features rf ON rf.feature_id = ft.feature_id AND rf.deleted_at IS NULL
         WHERE rf.requirement_id = $1 AND ft.deleted_at IS NULL`,
        [row.id],
      );
      const staleTaskIds = await markTasksContextStale(
        client, req.auth, row.project_id,
        downstream.rows.map((r) => r.task_id),
        {
          summary: (title) => `需求「${updated.title}」更新至 v${updated.version}：任务「${title}」上下文过期`,
          payload: { requirementId: row.id, requirementVersion: updated.version },
        },
      );
      return { ...toRequirement(updated), repositoryIds: await getRepositoryIds(client, row.id), staleTaskIds };
    });
    res.json(result);
  }),
);

requirementRouter.delete(
  '/requirements/:requirementId',
  h(async (req, res) => {
    requireScope(req.auth, 'requirement', 'delete');
    const result = await withTransaction(async (client) => {
      const row = await loadRequirement(client, pathParam(req, 'requirementId'), true);
      await assertProjectRole(client, req.auth, row.project_id, 'write');
      // 软删主表 + 关联表跟随（001_base_schema 删除策略）
      await client.query(`UPDATE requirements SET deleted_at = now(), updated_at = now() WHERE id = $1`, [row.id]);
      await client.query(
        `UPDATE requirement_repositories SET deleted_at = now() WHERE requirement_id = $1 AND deleted_at IS NULL`,
        [row.id],
      );
      await client.query(
        `UPDATE requirement_features SET deleted_at = now() WHERE requirement_id = $1 AND deleted_at IS NULL`,
        [row.id],
      );
      await writeTimeline(client, req.auth, {
        projectId: row.project_id,
        eventType: 'requirement.updated',
        targetType: 'requirement',
        targetId: row.id,
        summary: `软删除需求「${row.title}」`,
        payload: { deleted: true },
      });
      return { id: row.id, deleted: true };
    });
    res.json(result);
  }),
);

requirementRouter.post(
  '/requirements/:requirementId/submit-review',
  h(async (req, res) => {
    requireScope(req.auth, 'requirement', 'submit');
    const result = await withTransaction(async (client) => {
      const row = await loadRequirement(client, pathParam(req, 'requirementId'), true);
      await assertProjectRole(client, req.auth, row.project_id, 'write');
      const target = assertTransition('requirement', row.status, 'submit_review');
      // updated_by_* 三元组记录提交人，approve 时按项目隔离粒度做自评审校验（D1）
      const updated = (
        await client.query(
          `UPDATE requirements SET status = $2, updated_by_account_id = $3, updated_by_api_key_id = $4,
             updated_by_agent_id = $5, updated_at = now() WHERE id = $1 RETURNING *`,
          [row.id, target, req.auth.accountId, req.auth.apiKeyId, req.auth.agentId],
        )
      ).rows[0];
      await writeTimeline(client, req.auth, {
        projectId: row.project_id,
        eventType: 'requirement.submitted_for_review',
        targetType: 'requirement',
        targetId: row.id,
        summary: `需求「${row.title}」提交评审`,
        payload: { fromStatus: row.status, toStatus: target },
      });
      return toRequirement(updated);
    });
    res.json(result);
  }),
);

requirementRouter.post(
  '/requirements/:requirementId/approve',
  h(async (req, res) => {
    requireScope(req.auth, 'requirement', 'approve');
    const note = typeof req.body?.note === 'string' ? req.body.note : undefined;
    const result = await withTransaction(async (client) => {
      const row = await loadRequirement(client, pathParam(req, 'requirementId'), true);
      // 需求 approve 权限 = 项目 write 及以上
      await assertProjectRole(client, req.auth, row.project_id, 'write');
      // 评审人不能是提交人（06_SECURITY：SELF_REVIEW_FORBIDDEN），粒度按项目 review_isolation（D1）
      await assertNotSameActor(client, row.project_id, {
        accountId: row.updated_by_account_id, apiKeyId: row.updated_by_api_key_id, agentId: row.updated_by_agent_id,
      }, req.auth);
      const target = assertTransition('requirement', row.status, 'approve');
      const updated = (
        await client.query(
          `UPDATE requirements SET status = $2, updated_by_account_id = $3, updated_by_api_key_id = $4,
             updated_by_agent_id = $5, updated_at = now() WHERE id = $1 RETURNING *`,
          [row.id, target, req.auth.accountId, req.auth.apiKeyId, req.auth.agentId],
        )
      ).rows[0];
      await writeTimeline(client, req.auth, {
        projectId: row.project_id,
        eventType: 'requirement.approved',
        targetType: 'requirement',
        targetId: row.id,
        summary: `需求「${row.title}」评审通过`,
        payload: { fromStatus: row.status, toStatus: target, note },
      });
      // 级联：需求进入 ready_for_design 后，draft 功能点确认为 ready_for_design（07 §14.2）
      const features = await client.query(
        `UPDATE features f SET status = 'ready_for_design', updated_at = now()
         FROM requirement_features rf
         WHERE rf.feature_id = f.id AND rf.requirement_id = $1 AND rf.deleted_at IS NULL
           AND f.deleted_at IS NULL AND f.status = 'draft'
         RETURNING f.id, f.title`,
        [row.id],
      );
      for (const f of features.rows) {
        await writeTimeline(client, req.auth, {
          projectId: row.project_id,
          eventType: 'feature.status_changed',
          targetType: 'feature',
          targetId: f.id,
          summary: `功能点「${f.title}」状态：draft → ready_for_design`,
          payload: { fromStatus: 'draft', toStatus: 'ready_for_design', reason: 'requirement_approved' },
        });
      }
      return toRequirement(updated);
    });
    res.json(result);
  }),
);

/** 归档需求（04_STATUS_MACHINES §1：draft/done → archived；对抗审核 P1 补端点）。 */
requirementRouter.post(
  '/requirements/:requirementId/archive',
  h(async (req, res) => {
    requireScope(req.auth, 'requirement', 'update');
    const reason = typeof req.body?.reason === 'string' ? req.body.reason : undefined;
    const result = await withTransaction(async (client) => {
      const row = await loadRequirement(client, pathParam(req, 'requirementId'), true);
      await assertProjectRole(client, req.auth, row.project_id, 'write');
      const target = assertTransition('requirement', row.status, 'archive');
      const updated = (
        await client.query(
          `UPDATE requirements SET status = $2, updated_by_account_id = $3, updated_by_api_key_id = $4,
             updated_by_agent_id = $5, updated_at = now() WHERE id = $1 RETURNING *`,
          [row.id, target, req.auth.accountId, req.auth.apiKeyId, req.auth.agentId],
        )
      ).rows[0];
      await writeTimeline(client, req.auth, {
        projectId: row.project_id,
        eventType: 'requirement.archived',
        targetType: 'requirement',
        targetId: row.id,
        summary: `归档需求「${row.title}」`,
        payload: { fromStatus: row.status, toStatus: target, reason },
      });
      return toRequirement(updated);
    });
    res.json(result);
  }),
);

/**
 * 重新打开需求（UI 重设计 §9.5，D2 可重做）：done → ready_for_dev。
 * 不级联子对象——重做的具体范围由后续动作表达（重开某任务 / 新增功能点或任务），
 * 上游状态推导（done 在 recompute 白名单内）只会在任务事件后重算，落点稳定。
 */
requirementRouter.post(
  '/requirements/:requirementId/reopen',
  h(async (req, res) => {
    requireScope(req.auth, 'requirement', 'update');
    const reason = typeof req.body?.reason === 'string' ? req.body.reason : undefined;
    const result = await withTransaction(async (client) => {
      const row = await loadRequirement(client, pathParam(req, 'requirementId'), true);
      await assertProjectRole(client, req.auth, row.project_id, 'write');
      const target = assertTransition('requirement', row.status, 'reopen');
      const updated = (
        await client.query(
          `UPDATE requirements SET status = $2, updated_by_account_id = $3, updated_by_api_key_id = $4,
             updated_by_agent_id = $5, updated_at = now() WHERE id = $1 RETURNING *`,
          [row.id, target, req.auth.accountId, req.auth.apiKeyId, req.auth.agentId],
        )
      ).rows[0];
      await writeTimeline(client, req.auth, {
        projectId: row.project_id,
        eventType: 'requirement.reopened',
        targetType: 'requirement',
        targetId: row.id,
        summary: `重新打开需求「${row.title}」`,
        payload: { fromStatus: row.status, toStatus: target, reason },
      });
      return toRequirement(updated);
    });
    res.json(result);
  }),
);
