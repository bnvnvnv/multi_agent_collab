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
import { parseRepositoryPathScope } from '../../common/path-scope.js';
import { assertTransition, RESTORE_PREVIOUS } from '../../common/state-machine.js';
import { recomputeUpstreamStatus } from '../../common/upstream-status.js';
import { detectConflicts } from '../conflict/conflict.controller.js';
import { openReviewRound, toReviewRound } from '../review/review-rounds.js';
import { assertFeaturesStageEntryAllowed } from '../review/feature-stage-review.js';
import { evaluateTaskClaimGate, evaluateTaskCompletionGate, evaluateTaskReviewGate } from './task-gates.js';

export const taskRouter = Router();

/** 任务契约内容可编辑的状态（ready 之后契约即定稿）。 */
const EDITABLE_STATUSES = ['draft', 'changes_requested'];
const priorityEnum = z.enum(['low', 'medium', 'high', 'critical']);
const boundarySchema = z
  .object({ inScope: z.array(z.string()).min(1), outOfScope: z.array(z.string()).default([]) })
  .passthrough();
const impactAreaSchema = z
  .object({
    areaType: z.enum(['api', 'class', 'table', 'page', 'job', 'config', 'path']),
    areaKey: z.string().min(1),
    changeType: z.enum(['create', 'modify', 'delete', 'read']).default('modify'),
    description: z.string().optional(),
  })
  .superRefine((area, context) => {
    if (area.areaType === 'path' && !parseRepositoryPathScope(area.areaKey)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['areaKey'],
        message: 'path ImpactArea 必须是安全的仓库相对路径，且只能使用末尾 /*、/** 或 * 通配',
      });
    }
  });
const dependencyTypeEnum = z.enum(['blocks', 'prefers', 'shares_resource', 'data_flow']);

async function loadTask(db: pg.Pool | pg.PoolClient, id: string, forUpdate = false) {
  const row = (
    await db.query(`SELECT * FROM tasks WHERE id = $1 AND deleted_at IS NULL${forUpdate ? ' FOR UPDATE' : ''}`, [id])
  ).rows[0];
  if (!row) throw Errors.notFound('任务', id);
  return row;
}

async function taskFeatureIds(db: pg.Pool | pg.PoolClient, taskId: string): Promise<string[]> {
  return (
    await db.query(
      `SELECT feature_id FROM feature_tasks
        WHERE task_id = $1 AND deleted_at IS NULL ORDER BY feature_id`,
      [taskId],
    )
  ).rows.map((row) => row.feature_id as string);
}

export async function writeTaskVersionSnapshot(
  client: pg.PoolClient,
  row: Record<string, unknown>,
  auth: AuthContext,
  changeSummary: string | null,
) {
  const features = await client.query(
    'SELECT feature_id FROM feature_tasks WHERE task_id = $1 AND deleted_at IS NULL ORDER BY feature_id',
    [row.id],
  );
  const requirements = await client.query(
    'SELECT requirement_id FROM task_requirements WHERE task_id = $1 AND deleted_at IS NULL ORDER BY requirement_id',
    [row.id],
  );
  const designs = await client.query(
    'SELECT design_doc_id FROM task_design_docs WHERE task_id = $1 AND deleted_at IS NULL ORDER BY design_doc_id',
    [row.id],
  );
  const baselines = await client.query(
    'SELECT baseline_id FROM task_contract_links WHERE task_id = $1 AND deleted_at IS NULL ORDER BY baseline_id',
    [row.id],
  );
  const impactAreas = await client.query(
    `SELECT area_type, area_key, change_type, description FROM impact_areas
      WHERE task_id = $1 ORDER BY area_type, area_key, change_type`,
    [row.id],
  );
  const dependencies = await client.query(
    `SELECT target_task_id, relation_type, description FROM task_dependencies
      WHERE source_task_id = $1 ORDER BY target_task_id, relation_type`,
    [row.id],
  );
  await client.query(
    `INSERT INTO task_versions (task_id, version, markdown_snapshot, structured_json_snapshot,
       change_summary, created_by_account_id, created_by_api_key_id, created_by_agent_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [
      row.id, row.version, row.markdown,
      // 契约字段一并入快照，便于回溯任务契约演变
      JSON.stringify({
        title: row.title,
        summary: row.summary ?? null,
        priority: row.priority,
        structuredJson: row.structured_json ?? {},
        goal: row.goal,
        boundary: row.boundary_json ?? {},
        completionCriteria: row.completion_criteria ?? [],
        testRequirements: row.test_requirements_json ?? [],
        deliverables: row.deliverables_json ?? [],
        featureIds: features.rows.map((item) => item.feature_id),
        requirementIds: requirements.rows.map((item) => item.requirement_id),
        designDocIds: designs.rows.map((item) => item.design_doc_id),
        contractBaselineIds: baselines.rows.map((item) => item.baseline_id),
        impactAreas: impactAreas.rows.map((item) => ({
          areaType: item.area_type,
          areaKey: item.area_key,
          changeType: item.change_type,
          description: item.description ?? null,
        })),
        dependencies: dependencies.rows.map((item) => ({
          targetTaskId: item.target_task_id,
          relationType: item.relation_type,
          description: item.description ?? null,
        })),
      }),
      changeSummary, auth.accountId, auth.apiKeyId, auth.agentId,
    ],
  );
}


/**
 * 生成 Context Snapshot 内容：除任务版本外落全部上游版本
 * requirementVersions/featureVersions/designVersions/contractBaselines（答得出"基于哪版开发"；
 * 提交 ChangeSet 时校验版本一致性，不一致 → CONTEXT_STALE）。
 */
export async function buildContextSnapshotJson(
  client: pg.PoolClient,
  task: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const collect = async (sql: string): Promise<Record<string, number>> => {
    const out: Record<string, number> = {};
    for (const r of (await client.query(sql, [task.id])).rows) out[r.id] = r.version;
    return out;
  };
  return {
    taskId: task.id,
    taskVersion: task.version,
    requirementVersions: await collect(
      `SELECT DISTINCT requirement.id, requirement.version FROM requirements requirement
        WHERE requirement.deleted_at IS NULL AND (
          EXISTS (
            SELECT 1 FROM task_requirements direct_link
             WHERE direct_link.task_id = $1 AND direct_link.requirement_id = requirement.id
               AND direct_link.deleted_at IS NULL
          ) OR EXISTS (
            SELECT 1 FROM feature_tasks feature_task
            JOIN requirement_features requirement_feature
              ON requirement_feature.feature_id = feature_task.feature_id
             AND requirement_feature.requirement_id = requirement.id
             AND requirement_feature.deleted_at IS NULL
             WHERE feature_task.task_id = $1 AND feature_task.deleted_at IS NULL
          )
        )`,
    ),
    featureVersions: await collect(
      `SELECT feature.id, feature.version FROM features feature
       JOIN feature_tasks link ON link.feature_id = feature.id AND link.deleted_at IS NULL
       WHERE link.task_id = $1 AND feature.deleted_at IS NULL`,
    ),
    designVersions: await collect(
      `SELECT d.id, d.version FROM design_docs d
       JOIN task_design_docs td ON td.design_doc_id = d.id AND td.deleted_at IS NULL
       WHERE td.task_id = $1 AND d.deleted_at IS NULL`,
    ),
    contractBaselines: Object.fromEntries(
      (
        await client.query(
          `SELECT tcl.contract_id, cb.id AS baseline_id, cb.contract_version_id AS revision_id,
                  cv.version AS revision_number, cb.content_hash
             FROM task_contract_links tcl
             JOIN contract_baselines cb ON cb.id = tcl.baseline_id
             JOIN contract_versions cv ON cv.id = cb.contract_version_id
            WHERE tcl.task_id = $1 AND tcl.deleted_at IS NULL`,
          [task.id],
        )
      ).rows.map((row) => [
        row.contract_id,
        {
          baselineId: row.baseline_id,
          revisionId: row.revision_id,
          revisionNumber: row.revision_number,
          contentHash: row.content_hash,
        },
      ]),
    ),
  };
}

/** 取任务当前活跃租约（先把过期租约置为 expired）。 */
async function getActiveLease(client: pg.PoolClient, taskId: string) {
  await client.query(
    `UPDATE task_leases SET status = 'expired' WHERE task_id = $1 AND status = 'active' AND expires_at <= now()`,
    [taskId],
  );
  return (
    await client.query(`SELECT * FROM task_leases WHERE task_id = $1 AND status = 'active' FOR UPDATE`, [taskId])
  ).rows[0];
}

/**
 * 惰性回收过期租约（03_E2E_SCENARIOS 场景 8）：租约到期 → lease 置 expired；
 * 任务处于"推进必须持有活跃租约"的状态时自动回到 ready、清空 assignee，并写
 * task.lease_expired 时间线事件，使任务可被其他 Agent 重新领取。返回是否发生了回收。
 *
 * 可回收状态含 test_failed/review_failed（R2 P0-2）：这两态的返工路径（resume→submit）
 * 同样要求活跃租约，原持有者死亡后若不回收即成永久孤儿（claim 只认 ready、release/提交
 * 都要活跃租约、reopen 只认 done）。活跃 ChangeSet 不在此处 supersede——下次提交会自然
 * 替代，且避免虚增打回计数误触发升级。
 */
const LEASE_RECOVERABLE_STATUSES = ['claimed', 'in_progress', 'test_failed', 'review_failed'];

export async function sweepExpiredLease(client: pg.PoolClient, auth: AuthContext, taskId: string): Promise<boolean> {
  const expired = (
    await client.query(
      `UPDATE task_leases SET status = 'expired'
       WHERE task_id = $1 AND status = 'active' AND expires_at <= now() RETURNING *`,
      [taskId],
    )
  ).rows[0];
  if (!expired) return false;
  const task = (
    await client.query(`SELECT * FROM tasks WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`, [taskId])
  ).rows[0];
  if (!task || !LEASE_RECOVERABLE_STATUSES.includes(task.status)) return true;
  await client.query(
    `UPDATE tasks SET status = 'ready', previous_status = $2, assignee_account_id = NULL,
       assignee_api_key_id = NULL, assignee_agent_id = NULL, updated_at = now() WHERE id = $1`,
    [taskId, task.status],
  );
  await writeTimeline(client, auth, {
    projectId: task.project_id,
    eventType: 'task.lease_expired',
    targetType: 'task',
    targetId: taskId,
    summary: `任务「${task.title}」租约过期，自动回收并回到 ready`,
    payload: { leaseId: expired.id, fromStatus: task.status, toStatus: 'ready', actorDisplayName: 'system' },
  });
  await recomputeUpstreamStatus(client, auth, { taskId });
  return true;
}

/** 租约持有者校验：同账户且同 Agent 身份（11_AGENT_IDENTITY：身份与凭证分离）。 */
function assertLeaseHolder(lease: Record<string, unknown>, auth: AuthContext) {
  if (lease.account_id !== auth.accountId || (lease.agent_id ?? null) !== (auth.agentId ?? null)) {
    throw Errors.forbidden('只有租约持有者可以执行该操作', { leaseId: lease.id as string });
  }
}

function toTask(r: Record<string, unknown>) {
  return {
    id: r.id, seq: r.seq, projectId: r.project_id, title: r.title, summary: r.summary,
    markdown: r.markdown, structuredJson: r.structured_json,
    goal: r.goal, boundary: r.boundary_json, completionCriteria: r.completion_criteria,
    testRequirements: r.test_requirements_json, deliverables: r.deliverables_json,
    status: r.status, previousStatus: r.previous_status ?? null, priority: r.priority,
    assigneeAccountId: r.assignee_account_id ?? null,
    assigneeApiKeyId: r.assignee_api_key_id ?? null,
    assigneeAgentId: r.assignee_agent_id ?? null,
    version: r.version, createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

async function loadTaskDetailRelations(db: pg.Pool | pg.PoolClient, taskId: string) {
  const queries = [
    () => db.query(
      `SELECT feature_id FROM feature_tasks
        WHERE task_id = $1 AND deleted_at IS NULL
        ORDER BY feature_id`,
      [taskId],
    ),
    () => db.query(
      `SELECT requirement_id FROM task_requirements
        WHERE task_id = $1 AND deleted_at IS NULL
        ORDER BY requirement_id`,
      [taskId],
    ),
    () => db.query(
      `SELECT design_doc_id FROM task_design_docs
        WHERE task_id = $1 AND deleted_at IS NULL
        ORDER BY design_doc_id`,
      [taskId],
    ),
    () => db.query(
      `SELECT link.contract_id, link.baseline_id, link.relation_type,
              contract.status AS contract_status,
              revision.id AS contract_version_id, revision.version AS revision_number,
              revision.name_snapshot, revision.contract_type_snapshot,
              baseline.baseline_number, baseline.content_hash, baseline.status AS baseline_status,
              baseline.frozen_at
         FROM task_contract_links link
         JOIN contracts contract ON contract.id = link.contract_id
         JOIN contract_baselines baseline
           ON baseline.id = link.baseline_id AND baseline.contract_id = link.contract_id
         JOIN contract_versions revision
           ON revision.id = baseline.contract_version_id AND revision.contract_id = link.contract_id
        WHERE link.task_id = $1 AND link.deleted_at IS NULL
        ORDER BY link.contract_id, baseline.baseline_number`,
      [taskId],
    ),
    () => db.query(
      `SELECT id, area_type, area_key, change_type, description FROM impact_areas
        WHERE task_id = $1
        ORDER BY area_type, area_key, change_type, id`,
      [taskId],
    ),
    () => db.query(
      `SELECT id, target_task_id, relation_type, description FROM task_dependencies
        WHERE source_task_id = $1
        ORDER BY target_task_id, relation_type, id`,
      [taskId],
    ),
  ];
  const results: pg.QueryResult[] = [];
  if ('release' in db) {
    for (const query of queries) results.push(await query());
  } else {
    results.push(...(await Promise.all(queries.map((query) => query()))));
  }
  const [features, requirements, designDocs, contractLinks, impactAreas, dependencies] = results;

  return {
    featureIds: features.rows.map((item) => item.feature_id),
    requirementIds: requirements.rows.map((item) => item.requirement_id),
    designDocIds: designDocs.rows.map((item) => item.design_doc_id),
    contractLinks: contractLinks.rows.map((link) => ({
      contractId: link.contract_id,
      contractBaselineId: link.baseline_id,
      contractVersionId: link.contract_version_id,
      revisionNumber: link.revision_number,
      baselineNumber: link.baseline_number,
      relationType: link.relation_type,
      name: link.name_snapshot,
      contractType: link.contract_type_snapshot,
      contractStatus: link.contract_status,
      contentHash: link.content_hash,
      status: link.baseline_status,
      frozenAt: link.frozen_at,
    })),
    impactAreas: impactAreas.rows.map((area) => ({
      id: area.id,
      areaType: area.area_type,
      areaKey: area.area_key,
      changeType: area.change_type,
      description: area.description,
    })),
    dependencies: dependencies.rows.map((dependency) => ({
      id: dependency.id,
      dependsOnTaskId: dependency.target_task_id,
      dependencyType: dependency.relation_type,
      description: dependency.description,
    })),
  };
}

function toLease(l: Record<string, unknown>) {
  return { leaseId: l.id, taskId: l.task_id, heartbeatAt: l.heartbeat_at, expiresAt: l.expires_at };
}

taskRouter.post(
  '/tasks',
  h(async (req, res) => {
    requireScope(req.auth, 'task', 'create');
    const body = parseBody(
      z.object({
        projectId: z.string().uuid(),
        title: z.string().min(1).max(300),
        summary: z.string().optional(),
        markdown: z.string().default(''),
        structuredJson: z.record(z.unknown()).default({}),
        goal: z.string().min(1),
        boundary: boundarySchema,
        completionCriteria: z.array(z.string()).min(1),
        impactAreas: z.array(impactAreaSchema).min(1),
        featureIds: z.array(z.string().uuid()).min(1),
        requirementIds: z.array(z.string().uuid()).default([]),
        designDocIds: z.array(z.string().uuid()).default([]),
        contractLinks: z
          .array(
            z.object({
              contractBaselineId: z.string().uuid(),
              relationType: z.string().default('implements'),
            }),
          )
          .default([]),
        dependencies: z
          .array(
            z.object({
              dependsOnTaskId: z.string().uuid(),
              dependencyType: dependencyTypeEnum,
              description: z.string().optional(),
            }),
          )
          .default([]),
        testRequirements: z.array(z.string()).default([]),
        deliverables: z.array(z.string()).default([]),
        priority: priorityEnum.default('medium'),
      }),
      req.body,
    );
    await assertProjectRole(getPool(), req.auth, body.projectId, 'write');
    await assertProjectCapability(getPool(), req.auth, body.projectId, 'task:create');
    const { result } = await withIdempotency(req, 'task:create', async (client) => {
        // 校验各关联对象都在同一项目且未删除
        const checkIds = async (table: string, ids: string[], label: string) => {
          if (!ids.length) return;
          const rows = await client.query(
            `SELECT id FROM ${table} WHERE project_id = $1 AND deleted_at IS NULL AND id = ANY($2::uuid[])`,
            [body.projectId, ids],
          );
          if (rows.rows.length !== new Set(ids).size) throw Errors.notFound(`${label}（部分 id 不属于该项目）`);
        };
        await checkIds('features', body.featureIds, '功能点');
        await checkIds('requirements', body.requirementIds, '需求');
        await checkIds('design_docs', body.designDocIds, '设计文档');
        await checkIds('tasks', body.dependencies.map((d) => d.dependsOnTaskId), '依赖任务');
        await assertFeaturesStageEntryAllowed(client, body.featureIds, 'development');

        const row = (
          await client.query(
            `INSERT INTO tasks (project_id, title, summary, markdown, structured_json, goal, boundary_json,
               completion_criteria, test_requirements_json, deliverables_json, priority,
               created_by_account_id, created_by_api_key_id, created_by_agent_id)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *`,
            [
              body.projectId, body.title, body.summary ?? null, body.markdown,
              JSON.stringify(body.structuredJson), body.goal, JSON.stringify(body.boundary),
              JSON.stringify(body.completionCriteria), JSON.stringify(body.testRequirements),
              JSON.stringify(body.deliverables), body.priority,
              req.auth.accountId, req.auth.apiKeyId, req.auth.agentId,
            ],
          )
        ).rows[0];
        for (const featureId of new Set(body.featureIds)) {
          await client.query(`INSERT INTO feature_tasks (feature_id, task_id) VALUES ($1,$2)`, [featureId, row.id]);
        }
        for (const requirementId of new Set(body.requirementIds)) {
          await client.query(`INSERT INTO task_requirements (task_id, requirement_id) VALUES ($1,$2)`, [
            row.id,
            requirementId,
          ]);
        }
        for (const designDocId of new Set(body.designDocIds)) {
          await client.query(`INSERT INTO task_design_docs (task_id, design_doc_id) VALUES ($1,$2)`, [
            row.id,
            designDocId,
          ]);
        }
        for (const link of body.contractLinks) {
          const baseline = (
            await client.query(
              `SELECT cb.id, cb.contract_id
                 FROM contract_baselines cb
                 JOIN contracts c ON c.id = cb.contract_id AND c.deleted_at IS NULL
                WHERE cb.id = $1 AND c.project_id = $2 AND cb.status = 'active'
                  AND c.status = 'frozen' AND c.active_baseline_id = cb.id`,
              [link.contractBaselineId, body.projectId],
            )
          ).rows[0];
          if (!baseline) {
            throw Errors.validation('任务只能绑定同项目 Contract 的当前冻结 Baseline', {
              contractBaselineId: link.contractBaselineId,
            });
          }
          await client.query(
            `INSERT INTO task_contract_links (task_id, contract_id, baseline_id, relation_type) VALUES ($1,$2,$3,$4)`,
            [row.id, baseline.contract_id, baseline.id, link.relationType],
          );
        }
        for (const area of body.impactAreas) {
          await client.query(
            `INSERT INTO impact_areas (project_id, task_id, area_type, area_key, change_type, description)
             VALUES ($1,$2,$3,$4,$5,$6)`,
            [body.projectId, row.id, area.areaType, area.areaKey, area.changeType, area.description ?? null],
          );
        }
        for (const dep of body.dependencies) {
          if (dep.dependsOnTaskId === row.id) throw Errors.validation('任务不能依赖自身');
          await client.query(
            `INSERT INTO task_dependencies (project_id, source_task_id, target_task_id, relation_type, description)
             VALUES ($1,$2,$3,$4,$5)`,
            [body.projectId, row.id, dep.dependsOnTaskId, dep.dependencyType, dep.description ?? null],
          );
        }
        await writeTaskVersionSnapshot(client, row, req.auth, '创建任务契约');
        await writeTimeline(client, req.auth, {
          projectId: body.projectId,
          eventType: 'task.created',
          targetType: 'task',
          targetId: row.id,
          summary: `创建任务「${row.title}」`,
        });
        // 功能点 design_approved → task_splitting
        await recomputeUpstreamStatus(client, req.auth, { taskId: row.id });
        // 影响范围冲突检测（08_CONFLICT_DETECTION §5：创建任务时机）
        await detectConflicts(client, req.auth, row.id);
        const relations = await loadTaskDetailRelations(client, row.id);
        return {
          ...toTask(row),
          ...relations,
        };
      },
    );
    res.status(201).json(result);
  }),
);

taskRouter.get(
  '/tasks',
  h(async (req, res) => {
    const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : null;
    if (!projectId) throw Errors.validation('缺少 projectId 查询参数');
    await assertProjectRole(getPool(), req.auth, projectId, 'read');
    const p = parsePagination(req);
    const params: unknown[] = [projectId];
    let where = `t.project_id = $1 AND t.deleted_at IS NULL`;
    const status = typeof req.query.status === 'string' ? req.query.status : null;
    if (status) {
      params.push(status);
      where += ` AND t.status = $${params.length}`;
    }
    const featureId = typeof req.query.featureId === 'string' ? req.query.featureId : null;
    if (featureId) {
      params.push(featureId);
      where += ` AND EXISTS (SELECT 1 FROM feature_tasks ft
                   WHERE ft.task_id = t.id AND ft.feature_id = $${params.length} AND ft.deleted_at IS NULL)`;
    }
    const requirementId = typeof req.query.requirementId === 'string' ? req.query.requirementId : null;
    if (requirementId) {
      params.push(requirementId);
      where += ` AND EXISTS (SELECT 1 FROM task_requirements tr
                   WHERE tr.task_id = t.id AND tr.requirement_id = $${params.length} AND tr.deleted_at IS NULL)`;
    }
    const total = (await getPool().query(`SELECT count(*)::int AS n FROM tasks t WHERE ${where}`, params)).rows[0].n;
    const rows = await getPool().query(
      `SELECT t.* FROM tasks t WHERE ${where}
       ORDER BY t.created_at DESC, t.id DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, p.pageSize, p.offset],
    );
    res.json(listResponse(rows.rows.map(toTask), total, p));
  }),
);

taskRouter.get(
  '/tasks/:taskId',
  h(async (req, res) => {
    let row = await loadTask(getPool(), pathParam(req, 'taskId'));
    await assertProjectRole(getPool(), req.auth, row.project_id, 'read');
    // 惰性回收：读到过期租约时同样回收（场景 8：到期后任务状态应回到 ready）
    const staleLease = (
      await getPool().query(
        `SELECT 1 FROM task_leases WHERE task_id = $1 AND status = 'active' AND expires_at <= now()`,
        [row.id],
      )
    ).rows[0];
    if (staleLease) {
      await withTransaction((client) => sweepExpiredLease(client, req.auth, row.id as string));
      row = await loadTask(getPool(), row.id as string);
    }
    const relations = await loadTaskDetailRelations(getPool(), row.id as string);
    res.json({
      ...toTask(row),
      ...relations,
    });
  }),
);

/**
 * 任务关联 Issue（UI 设计系统 §9.2）：按 issue_links 查询——评审打回/CI 失败自动建的
 * Issue 其 source_id 分别是 review/ci_run，此前抽屉按 source_id 过滤导致这两条主要
 * 失败路径的 Issue 在任务详情里不可见（"人被拦但看不到拦他的东西"）。
 */
taskRouter.get(
  '/tasks/:taskId/issues',
  h(async (req, res) => {
    const row = await loadTask(getPool(), pathParam(req, 'taskId'));
    await assertProjectRole(getPool(), req.auth, row.project_id, 'read');
    const rows = await getPool().query(
      `SELECT i.*, il.relation_type FROM issues i
       JOIN issue_links il ON il.issue_id = i.id AND il.deleted_at IS NULL
       WHERE il.target_type = 'task' AND il.target_id = $1
       ORDER BY i.created_at DESC`,
      [row.id],
    );
    res.json({
      taskId: row.id,
      items: rows.rows.map((i) => ({
        id: i.id, seq: i.seq, title: i.title, description: i.description,
        sourceType: i.source_type, sourceId: i.source_id ?? null,
        severity: i.severity, status: i.status, relationType: i.relation_type,
        createdAt: i.created_at, updatedAt: i.updated_at,
      })),
    });
  }),
);

/** 可解释 Gate：界面、Agent next-actions 与命令端点共享同一裁决实现。 */
taskRouter.get(
  '/tasks/:taskId/gates',
  h(async (req, res) => {
    const row = await loadTask(getPool(), pathParam(req, 'taskId'));
    await assertProjectRole(getPool(), req.auth, row.project_id, 'read');
    const [review, claim, completion] = await Promise.all([
      evaluateTaskReviewGate(getPool(), row.id),
      evaluateTaskClaimGate(getPool(), row.id),
      evaluateTaskCompletionGate(getPool(), row.id),
    ]);
    res.json({ taskId: row.id, taskStatus: row.status, review, claim, completion });
  }),
);

taskRouter.patch(
  '/tasks/:taskId',
  h(async (req, res) => {
    requireScope(req.auth, 'task', 'update');
    const body = parseBody(
      z
        .object({
          expectedVersion: z.number().int().positive().optional(),
          version: z.number().int().positive().optional(),
          title: z.string().min(1).max(300).optional(),
          summary: z.string().optional(),
          markdown: z.string().optional(),
          structuredJson: z.record(z.unknown()).optional(),
          goal: z.string().min(1).optional(),
          boundary: boundarySchema.optional(),
          completionCriteria: z.array(z.string()).min(1).optional(),
          impactAreas: z.array(impactAreaSchema).min(1).optional(),
          testRequirements: z.array(z.string()).optional(),
          deliverables: z.array(z.string()).optional(),
          priority: priorityEnum.optional(),
          changeSummary: z.string().optional(),
        })
        .refine((b) => b.expectedVersion !== undefined || b.version !== undefined, {
          message: '缺少乐观锁版本号 expectedVersion',
        }),
      req.body,
    );
    const result = await withTransaction(async (client) => {
      const row = await loadTask(client, pathParam(req, 'taskId'), true);
      await assertProjectRole(client, req.auth, row.project_id, 'write');
      await assertProjectCapability(client, req.auth, row.project_id, 'task:update');
      await assertFeaturesStageEntryAllowed(client, await taskFeatureIds(client, row.id), 'development');
      if (!EDITABLE_STATUSES.includes(row.status)) {
        throw Errors.invalidState(`任务当前状态为 ${row.status}，不允许编辑任务契约`, { currentStatus: row.status });
      }
      const expected = body.expectedVersion ?? body.version!;
      if (expected !== row.version) throw Errors.versionConflict(expected, row.version);
      // 评审打回后修改 → 回到 draft
      const nextStatus = row.status === 'changes_requested' ? assertTransition('task', row.status, 'revise') : row.status;
      const updated = (
        await client.query(
          `UPDATE tasks SET title = $2, summary = $3, markdown = $4, structured_json = $5, goal = $6,
             boundary_json = $7, completion_criteria = $8, test_requirements_json = $9, deliverables_json = $10,
             priority = $11, status = $12, version = version + 1, updated_by_account_id = $13,
             updated_by_api_key_id = $14, updated_by_agent_id = $15, updated_at = now()
           WHERE id = $1 RETURNING *`,
          [
            row.id,
            body.title ?? row.title,
            body.summary ?? row.summary,
            body.markdown ?? row.markdown,
            JSON.stringify(body.structuredJson ?? row.structured_json ?? {}),
            body.goal ?? row.goal,
            JSON.stringify(body.boundary ?? row.boundary_json ?? {}),
            JSON.stringify(body.completionCriteria ?? row.completion_criteria ?? []),
            JSON.stringify(body.testRequirements ?? row.test_requirements_json ?? []),
            JSON.stringify(body.deliverables ?? row.deliverables_json ?? []),
            body.priority ?? row.priority,
            nextStatus,
            req.auth.accountId,
            req.auth.apiKeyId,
            req.auth.agentId,
          ],
        )
      ).rows[0];
      if (body.impactAreas) {
        await client.query(`DELETE FROM impact_areas WHERE task_id = $1`, [row.id]);
        for (const area of body.impactAreas) {
          await client.query(
            `INSERT INTO impact_areas (project_id, task_id, area_type, area_key, change_type, description)
             VALUES ($1,$2,$3,$4,$5,$6)`,
            [row.project_id, row.id, area.areaType, area.areaKey, area.changeType, area.description ?? null],
          );
        }
      }
      await writeTaskVersionSnapshot(client, updated, req.auth, body.changeSummary ?? '更新任务契约');
      await writeTimeline(client, req.auth, {
        projectId: row.project_id,
        eventType: 'task.updated',
        targetType: 'task',
        targetId: row.id,
        summary: `更新任务「${updated.title}」至 v${updated.version}`,
        payload: { version: updated.version },
      });
      // 影响范围冲突检测（08_CONFLICT_DETECTION §5：修改任务时机）
      await detectConflicts(client, req.auth, row.id);
      return toTask(updated);
    });
    res.json(result);
  }),
);

taskRouter.post(
  '/tasks/:taskId/submit-review',
  h(async (req, res) => {
    requireScope(req.auth, 'task', 'submit');
    const result = await withTransaction(async (client) => {
      const row = await loadTask(client, pathParam(req, 'taskId'), true);
      await assertProjectRole(client, req.auth, row.project_id, 'write');
      await assertProjectCapability(client, req.auth, row.project_id, 'task:submit');
      await assertFeaturesStageEntryAllowed(client, await taskFeatureIds(client, row.id), 'development');
      const gate = await evaluateTaskReviewGate(client, row.id);
      if (!gate.passed) {
        throw Errors.validation('任务契约不完整，无法提交评审', {
          missing: gate.missingConditions,
          checks: gate.checks,
        });
      }

      const target = assertTransition('task', row.status, 'submit_review');
      const reviewRound = await openReviewRound(client, req.auth, {
        projectId: row.project_id,
        targetType: 'task',
        targetId: row.id,
        revisionNumber: row.version,
      });
      const updated = (
        await client.query(
          `UPDATE tasks SET status = $2, updated_by_account_id = $3, updated_by_api_key_id = $4,
             updated_by_agent_id = $5, updated_at = now() WHERE id = $1 RETURNING *`,
          [row.id, target, req.auth.accountId, req.auth.apiKeyId, req.auth.agentId],
        )
      ).rows[0];
      await writeTimeline(client, req.auth, {
        projectId: row.project_id,
        eventType: 'task.submitted_for_review',
        targetType: 'task',
        targetId: row.id,
        summary: `任务「${row.title}」提交契约评审`,
        payload: {
          fromStatus: row.status,
          toStatus: target,
          reviewRoundId: reviewRound.id,
          revisionId: reviewRound.revision_id,
          revisionNumber: reviewRound.revision_number,
        },
      });
      return { ...toTask(updated), reviewRound: toReviewRound(reviewRound) };
    });
    res.json(result);
  }),
);

taskRouter.post(
  '/tasks/:taskId/claim',
  h(async (req, res) => {
    requireScope(req.auth, 'task', 'claim');
    const body = parseBody(
      z.object({ leaseMinutes: z.number().int().min(1).max(1440).default(120), note: z.string().optional() }),
      req.body ?? {},
    );
    const { result } = await withIdempotency(req, 'task:claim', async (client) => {
        let row = await loadTask(client, pathParam(req, 'taskId'), true);
        await assertProjectRole(client, req.auth, row.project_id, 'write');
        // 惰性回收：过期租约 → 任务回 ready（场景 8：租约到期后可被重新领取）
        if (await sweepExpiredLease(client, req.auth, row.id)) {
          row = await loadTask(client, row.id, true);
        }
        // 已有活跃租约或已被领取 → 409 TASK_ALREADY_CLAIMED（07 §6）
        const activeLease = await getActiveLease(client, row.id);
        if (activeLease || row.status === 'claimed' || row.status === 'in_progress') {
          throw Errors.taskAlreadyClaimed(row.id);
        }
        assertTransition('task', row.status, 'claim'); // 提前校验，保持"先状态后前置"的报错顺序
        const gate = await evaluateTaskClaimGate(client, row.id);
        if (!gate.passed) {
          throw Errors.invalidState('任务未满足领取条件', {
            missingConditions: gate.missingConditions,
            checks: gate.checks,
          });
        }
        return performClaim(client, req.auth, row, body.leaseMinutes, body.note);
      },
    );
    res.json(result);
  }),
);

/**
 * 领取事务内核（/tasks/:id/claim 与 /agent/work-queue/claim-next 共用）：
 * 前置校验由调用方完成（claim 端点的守卫 / 任务池的 claimable 过滤 + SKIP LOCKED），
 * 这里执行 状态转移 + 租约 + Context Snapshot + assignee + timeline + 上游重算。
 * row 必须已被 FOR UPDATE 锁定。
 */
export async function performClaim(
  client: pg.PoolClient,
  auth: AuthContext,
  row: Record<string, unknown>,
  leaseMinutes: number,
  note?: string,
) {
  await assertFeaturesStageEntryAllowed(client, await taskFeatureIds(client, row.id as string), 'development');
  await assertProjectCapability(client, auth, row.project_id as string, 'task:claim');
  const target = assertTransition('task', row.status as string, 'claim');
  const lease = (
    await client.query(
      `INSERT INTO task_leases (task_id, account_id, api_key_id, agent_id, expires_at)
       VALUES ($1,$2,$3,$4, now() + make_interval(mins => $5)) RETURNING *`,
      [row.id, auth.accountId, auth.apiKeyId, auth.agentId, leaseMinutes],
    )
  ).rows[0];
  // 领取成功即生成 Context Snapshot（07 §6）
  const snapshot = (
    await client.query(
      `INSERT INTO context_snapshots (project_id, task_id, snapshot_json,
         created_by_account_id, created_by_api_key_id, created_by_agent_id)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
      [
        row.project_id, row.id,
        JSON.stringify({ ...(await buildContextSnapshotJson(client, row)), claimedAt: new Date().toISOString() }),
        auth.accountId, auth.apiKeyId, auth.agentId,
      ],
    )
  ).rows[0];
  const updated = (
    await client.query(
      `UPDATE tasks SET status = $2, assignee_account_id = $3, assignee_api_key_id = $4,
         assignee_agent_id = $5, updated_at = now() WHERE id = $1 RETURNING *`,
      [row.id, target, auth.accountId, auth.apiKeyId, auth.agentId],
    )
  ).rows[0];
  await writeTimeline(client, auth, {
    projectId: row.project_id as string,
    eventType: 'task.claimed',
    targetType: 'task',
    targetId: row.id as string,
    summary: `领取任务「${row.title}」`,
    payload: { leaseId: lease.id, expiresAt: lease.expires_at, note },
  });
  await recomputeUpstreamStatus(client, auth, { taskId: row.id as string });
  return { task: toTask(updated), leaseId: lease.id, contextSnapshotId: snapshot.id, expiresAt: lease.expires_at };
}

taskRouter.post(
  '/tasks/:taskId/start',
  h(async (req, res) => {
    requireScope(req.auth, 'task', 'update');
    const result = await withTransaction(async (client) => {
      const row = await loadTask(client, pathParam(req, 'taskId'), true);
      await assertProjectRole(client, req.auth, row.project_id, 'write');
      await assertProjectCapability(client, req.auth, row.project_id, 'task:update');
      await assertFeaturesStageEntryAllowed(client, await taskFeatureIds(client, row.id), 'development');
      const lease = await getActiveLease(client, row.id);
      if (!lease) throw Errors.leaseExpired(row.id);
      assertLeaseHolder(lease, req.auth);
      const target = assertTransition('task', row.status, 'start');
      const updated = (
        await client.query(`UPDATE tasks SET status = $2, updated_at = now() WHERE id = $1 RETURNING *`, [
          row.id,
          target,
        ])
      ).rows[0];
      await writeTimeline(client, req.auth, {
        projectId: row.project_id,
        eventType: 'task.started',
        targetType: 'task',
        targetId: row.id,
        summary: `开始开发任务「${row.title}」`,
        payload: { fromStatus: row.status, toStatus: target },
      });
      await recomputeUpstreamStatus(client, req.auth, { taskId: row.id });
      return toTask(updated);
    });
    res.json(result);
  }),
);

taskRouter.post(
  '/tasks/:taskId/release',
  h(async (req, res) => {
    requireScope(req.auth, 'task', 'update');
    const reason = typeof req.body?.reason === 'string' ? req.body.reason : undefined;
    const result = await withTransaction(async (client) => {
      const row = await loadTask(client, pathParam(req, 'taskId'), true);
      await assertProjectRole(client, req.auth, row.project_id, 'write');
      const lease = await getActiveLease(client, row.id);
      if (!lease) throw Errors.invalidState('任务没有活跃租约，无需释放', { taskId: row.id });
      assertLeaseHolder(lease, req.auth);
      const target = assertTransition('task', row.status, 'release');
      await client.query(`UPDATE task_leases SET status = 'released' WHERE id = $1`, [lease.id]);
      const updated = (
        await client.query(
          `UPDATE tasks SET status = $2, assignee_account_id = NULL, assignee_api_key_id = NULL,
             assignee_agent_id = NULL, updated_at = now() WHERE id = $1 RETURNING *`,
          [row.id, target],
        )
      ).rows[0];
      await writeTimeline(client, req.auth, {
        projectId: row.project_id,
        eventType: 'task.released',
        targetType: 'task',
        targetId: row.id,
        summary: `释放任务「${row.title}」`,
        payload: { fromStatus: row.status, toStatus: target, reason },
      });
      await recomputeUpstreamStatus(client, req.auth, { taskId: row.id });
      return toTask(updated);
    });
    res.json(result);
  }),
);

taskRouter.post(
  '/tasks/:taskId/reopen',
  h(async (req, res) => {
    requireScope(req.auth, 'task', 'update');
    const reason = typeof req.body?.reason === 'string' ? req.body.reason : undefined;
    const result = await withTransaction(async (client) => {
      const row = await loadTask(client, pathParam(req, 'taskId'), true);
      await assertProjectRole(client, req.auth, row.project_id, 'write');
      const target = assertTransition('task', row.status, 'reopen');
      // 重新打开时作废旧证据链并 supersede 活跃 ChangeSet，避免读路径误导协调者。
      const superseded = await client.query(
        `UPDATE changesets SET status = 'superseded', updated_at = now()
         WHERE task_id = $1 AND status <> 'superseded' RETURNING id`,
        [row.id],
      );
      // 重新打开：清空 assignee 与 previous_status，必须重新 claim（07 §9.1）
      const updated = (
        await client.query(
          `UPDATE tasks SET status = $2, previous_status = NULL, assignee_account_id = NULL,
             assignee_api_key_id = NULL, assignee_agent_id = NULL, updated_at = now() WHERE id = $1 RETURNING *`,
          [row.id, target],
        )
      ).rows[0];
      await writeTimeline(client, req.auth, {
        projectId: row.project_id,
        eventType: 'task.reopened',
        targetType: 'task',
        targetId: row.id,
        summary: `重新打开任务「${row.title}」`,
        payload: { fromStatus: row.status, toStatus: target, reason, supersededChangesetIds: superseded.rows.map((r) => r.id) },
      });
      await recomputeUpstreamStatus(client, req.auth, { taskId: row.id });
      return toTask(updated);
    });
    res.json(result);
  }),
);

/**
 * 人工暂停任务（UI 设计系统 §9.6）：活跃状态 → blocked，记录 previous_status 供 unblock 恢复。
 * 治理动作不要求持有租约（协调者可暂停他人任务）；租约保持不动，unblock 后原持有者继续。
 */
taskRouter.post(
  '/tasks/:taskId/block',
  h(async (req, res) => {
    requireScope(req.auth, 'task', 'update');
    const reason = typeof req.body?.reason === 'string' ? req.body.reason : undefined;
    const result = await withTransaction(async (client) => {
      const row = await loadTask(client, pathParam(req, 'taskId'), true);
      await assertProjectRole(client, req.auth, row.project_id, 'write');
      const target = assertTransition('task', row.status, 'block');
      const updated = (
        await client.query(
          `UPDATE tasks SET status = $2, previous_status = $3, updated_at = now() WHERE id = $1 RETURNING *`,
          [row.id, target, row.status],
        )
      ).rows[0];
      await writeTimeline(client, req.auth, {
        projectId: row.project_id,
        eventType: 'task.blocked',
        targetType: 'task',
        targetId: row.id,
        summary: `暂停任务「${row.title}」${reason ? `：${reason}` : ''}`,
        payload: { fromStatus: row.status, toStatus: target, reason },
      });
      await recomputeUpstreamStatus(client, req.auth, { taskId: row.id });
      return toTask(updated);
    });
    res.json(result);
  }),
);

/** blocked → 恢复 previous_status（04_STATUS_MACHINES：unblock = RESTORE_PREVIOUS）。 */
taskRouter.post(
  '/tasks/:taskId/unblock',
  h(async (req, res) => {
    requireScope(req.auth, 'task', 'update');
    const note = typeof req.body?.note === 'string' ? req.body.note : undefined;
    const result = await withTransaction(async (client) => {
      const row = await loadTask(client, pathParam(req, 'taskId'), true);
      await assertProjectRole(client, req.auth, row.project_id, 'write');
      const target = assertTransition('task', row.status, 'unblock');
      const next = target === RESTORE_PREVIOUS ? ((row.previous_status as string) ?? 'ready') : target;
      const updated = (
        await client.query(
          `UPDATE tasks SET status = $2, previous_status = NULL, updated_at = now() WHERE id = $1 RETURNING *`,
          [row.id, next],
        )
      ).rows[0];
      await writeTimeline(client, req.auth, {
        projectId: row.project_id,
        eventType: 'task.unblocked',
        targetType: 'task',
        targetId: row.id,
        summary: `任务「${row.title}」解除阻塞：${row.status} → ${next}`,
        payload: { fromStatus: row.status, toStatus: next, note },
      });
      await recomputeUpstreamStatus(client, req.auth, { taskId: row.id });
      return toTask(updated);
    });
    res.json(result);
  }),
);

/**
 * context_stale → 恢复 previous_status（07 §12 refresh_context）：
 * Agent 重新确认上下文后恢复开发；同时生成新的 ContextSnapshot 供后续提交 ChangeSet 绑定。
 */
taskRouter.post(
  '/tasks/:taskId/context/refresh',
  h(async (req, res) => {
    requireScope(req.auth, 'task', 'update');
    const note = typeof req.body?.note === 'string' ? req.body.note : undefined;
    const result = await withTransaction(async (client) => {
      const row = await loadTask(client, pathParam(req, 'taskId'), true);
      await assertProjectRole(client, req.auth, row.project_id, 'write');
      // 有活跃租约时仅持有者可刷新
      const lease = await getActiveLease(client, row.id);
      if (lease) assertLeaseHolder(lease, req.auth);
      const target = assertTransition('task', row.status, 'refresh_context');
      const next = target === RESTORE_PREVIOUS ? ((row.previous_status as string) ?? 'ready') : target;
      const snapshot = (
        await client.query(
          `INSERT INTO context_snapshots (project_id, task_id, snapshot_json,
             created_by_account_id, created_by_api_key_id, created_by_agent_id)
           VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
          [
            row.project_id, row.id,
            JSON.stringify({ ...(await buildContextSnapshotJson(client, row)), refreshedAt: new Date().toISOString() }),
            req.auth.accountId, req.auth.apiKeyId, req.auth.agentId,
          ],
        )
      ).rows[0];
      const updated = (
        await client.query(
          `UPDATE tasks SET status = $2, previous_status = NULL, updated_at = now() WHERE id = $1 RETURNING *`,
          [row.id, next],
        )
      ).rows[0];
      await writeTimeline(client, req.auth, {
        projectId: row.project_id,
        eventType: 'task.context_refreshed',
        targetType: 'task',
        targetId: row.id,
        summary: `任务「${row.title}」上下文已刷新确认：${row.status} → ${next}`,
        payload: { fromStatus: row.status, toStatus: next, contextSnapshotId: snapshot.id, note },
      });
      await recomputeUpstreamStatus(client, req.auth, { taskId: row.id });
      return { ...toTask(updated), contextSnapshotId: snapshot.id };
    });
    res.json(result);
  }),
);

taskRouter.post(
  '/tasks/:taskId/lease/heartbeat',
  h(async (req, res) => {
    requireScope(req.auth, 'task', 'update');
    const body = parseBody(
      z.object({ leaseMinutes: z.number().int().min(1).max(1440).default(120) }),
      req.body ?? {},
    );
    const result = await withTransaction(async (client) => {
      const row = await loadTask(client, pathParam(req, 'taskId'), true);
      await assertProjectRole(client, req.auth, row.project_id, 'write');
      const lease = (
        await client.query(`SELECT * FROM task_leases WHERE task_id = $1 AND status = 'active' FOR UPDATE`, [row.id])
      ).rows[0];
      if (!lease) throw Errors.invalidState('任务没有活跃租约', { taskId: row.id });
      assertLeaseHolder(lease, req.auth);
      // 已过期的租约不能续期，需重新领取
      if (new Date(lease.expires_at) <= new Date()) {
        await client.query(`UPDATE task_leases SET status = 'expired' WHERE id = $1`, [lease.id]);
        throw Errors.leaseExpired(row.id);
      }
      const renewed = (
        await client.query(
          `UPDATE task_leases SET heartbeat_at = now(), expires_at = now() + make_interval(mins => $2)
           WHERE id = $1 RETURNING *`,
          [lease.id, body.leaseMinutes],
        )
      ).rows[0];
      return toLease(renewed);
    });
    res.json(result);
  }),
);

taskRouter.post(
  '/tasks/:taskId/dependencies',
  h(async (req, res) => {
    requireScope(req.auth, 'task', 'update');
    const body = parseBody(
      z.object({
        dependsOnTaskId: z.string().uuid(),
        dependencyType: dependencyTypeEnum,
        description: z.string().optional(),
      }),
      req.body,
    );
    const { result } = await withIdempotency(req, 'task:add-dependency', async (client) => {
        const row = await loadTask(client, pathParam(req, 'taskId'), true);
        await assertProjectRole(client, req.auth, row.project_id, 'write');
        if (body.dependsOnTaskId === row.id) throw Errors.validation('任务不能依赖自身');
        const target = (
          await client.query(`SELECT id FROM tasks WHERE id = $1 AND project_id = $2 AND deleted_at IS NULL`, [
            body.dependsOnTaskId,
            row.project_id,
          ])
        ).rows[0];
        if (!target) throw Errors.notFound('依赖任务', body.dependsOnTaskId);
        const inserted = (
          await client.query(
            `INSERT INTO task_dependencies (project_id, source_task_id, target_task_id, relation_type, description)
             VALUES ($1,$2,$3,$4,$5)
             ON CONFLICT (source_task_id, target_task_id, relation_type) DO NOTHING RETURNING *`,
            [row.project_id, row.id, body.dependsOnTaskId, body.dependencyType, body.description ?? null],
          )
        ).rows[0];
        if (!inserted) throw Errors.conflict('DEPENDENCY_EXISTS', '相同依赖关系已存在', { taskId: row.id });
        await writeTimeline(client, req.auth, {
          projectId: row.project_id,
          eventType: 'task.updated',
          targetType: 'task',
          targetId: row.id,
          summary: `任务「${row.title}」添加依赖（${body.dependencyType}）`,
          payload: { dependsOnTaskId: body.dependsOnTaskId, dependencyType: body.dependencyType },
        });
        return {
          id: inserted.id,
          taskId: row.id,
          dependsOnTaskId: inserted.target_task_id,
          dependencyType: inserted.relation_type,
          description: inserted.description,
        };
      },
    );
    res.status(201).json(result);
  }),
);
