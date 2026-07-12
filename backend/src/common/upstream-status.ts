import type pg from 'pg';
import type { AuthContext } from './auth.js';
import { writeTimeline } from './infra.js';

/**
 * 上游状态推导（07_STATE_TRANSITION_RULES §2 需求状态计算 / §3 功能点状态计算）。
 * 任务/设计状态变化后，在同一事务内重算所属 feature 与 requirement 的展示状态，
 * 变化时写 feature.status_changed / requirement.status_changed 时间线事件。
 */

/** 任务处于开发链路中（→ developing）。 */
const TASK_DEV_STATES = ['claimed', 'in_progress', 'changeset_submitted', 'ci_running', 'testing', 'code_reviewing'];
/** 任务失败/阻塞（→ problem）。 */
const TASK_PROBLEM_STATES = ['test_failed', 'review_failed', 'blocked'];
/** 设计尚未定稿（→ designing）。 */
const DESIGN_UNSETTLED_STATES = ['draft', 'changes_requested', 'change_pending'];

/** 只在这些"服务端计算"阶段重算功能点状态；draft/blocked/deprecated 由命令/人工控制。 */
const FEATURE_RECOMPUTE_ELIGIBLE = [
  'ready_for_design', 'designing', 'design_reviewing', 'design_approved',
  'task_splitting', 'developing', 'verifying', 'problem', 'done',
];

/** 只在这些"服务端计算"阶段重算需求状态；评审链路（draft→…→ready_for_design）由命令驱动。 */
const REQUIREMENT_RECOMPUTE_ELIGIBLE = [
  'ready_for_design', 'designing', 'ready_for_dev', 'developing', 'verifying', 'problem', 'done',
];

export interface UpstreamRef {
  taskId?: string;
  designDocId?: string;
  featureId?: string;
  requirementId?: string;
}

/**
 * 重算上游对象状态：从 task/design/feature 出发找到受影响的 feature 与 requirement，
 * 逐个按 07 号规则重算并落库。必须在写事务内调用。
 */
export async function recomputeUpstreamStatus(
  client: pg.PoolClient,
  auth: AuthContext,
  ref: UpstreamRef,
): Promise<void> {
  const featureIds = new Set<string>();
  const requirementIds = new Set<string>();

  if (ref.taskId) {
    const fts = await client.query(
      `SELECT feature_id FROM feature_tasks WHERE task_id = $1 AND deleted_at IS NULL`,
      [ref.taskId],
    );
    for (const r of fts.rows) featureIds.add(r.feature_id);
    const trs = await client.query(
      `SELECT requirement_id FROM task_requirements WHERE task_id = $1 AND deleted_at IS NULL`,
      [ref.taskId],
    );
    for (const r of trs.rows) requirementIds.add(r.requirement_id);
  }
  if (ref.designDocId) {
    const fds = await client.query(
      `SELECT feature_id FROM feature_design_docs WHERE design_doc_id = $1 AND deleted_at IS NULL`,
      [ref.designDocId],
    );
    for (const r of fds.rows) featureIds.add(r.feature_id);
  }
  if (ref.featureId) featureIds.add(ref.featureId);

  for (const featureId of featureIds) {
    await recomputeFeatureStatus(client, auth, featureId);
    const rfs = await client.query(
      `SELECT requirement_id FROM requirement_features WHERE feature_id = $1 AND deleted_at IS NULL`,
      [featureId],
    );
    for (const r of rfs.rows) requirementIds.add(r.requirement_id);
  }
  if (ref.requirementId) requirementIds.add(ref.requirementId);

  for (const requirementId of requirementIds) {
    await recomputeRequirementStatus(client, auth, requirementId);
  }
}

/** 功能点状态计算（07 §3 伪代码的 Phase 3 子集）。 */
async function recomputeFeatureStatus(client: pg.PoolClient, auth: AuthContext, featureId: string): Promise<void> {
  const feature = (
    await client.query(
      `SELECT id, project_id, title, status FROM features WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
      [featureId],
    )
  ).rows[0];
  if (!feature || !FEATURE_RECOMPUTE_ELIGIBLE.includes(feature.status)) return;

  const taskStatuses = (
    await client.query(
      `SELECT t.status FROM tasks t
       JOIN feature_tasks ft ON ft.task_id = t.id AND ft.deleted_at IS NULL
       WHERE ft.feature_id = $1 AND t.deleted_at IS NULL`,
      [featureId],
    )
  ).rows.map((r) => r.status as string);
  const designStatuses = (
    await client.query(
      `SELECT d.status FROM design_docs d
       JOIN feature_design_docs fd ON fd.design_doc_id = d.id AND fd.deleted_at IS NULL
       WHERE fd.feature_id = $1 AND d.deleted_at IS NULL AND d.status <> 'deprecated'`,
      [featureId],
    )
  ).rows.map((r) => r.status as string);

  let next: string;
  if (taskStatuses.some((s) => TASK_PROBLEM_STATES.includes(s))) next = 'problem';
  else if (taskStatuses.length > 0 && taskStatuses.every((s) => s === 'done')) {
    const { latestApprovedFeatureStage } = await import('../modules/review/feature-stage-review.js');
    next = await latestApprovedFeatureStage(client, featureId, 'acceptance') ? 'done' : 'verifying';
  }
  else if (taskStatuses.length > 0 && taskStatuses.every((s) => s === 'passed' || s === 'done')) next = 'verifying';
  else if (taskStatuses.some((s) => TASK_DEV_STATES.includes(s))) next = 'developing';
  else if (designStatuses.length > 0 && designStatuses.every((s) => s === 'approved' || s === 'frozen')) {
    // 设计全部通过：已开始建任务 → task_splitting，否则停在 design_approved
    next = taskStatuses.length > 0 ? 'task_splitting' : 'design_approved';
  } else if (designStatuses.some((s) => s === 'submitted_for_review')) next = 'design_reviewing';
  else if (designStatuses.length > 0) next = 'designing';
  else next = 'ready_for_design';

  if (next !== feature.status) {
    await client.query(`UPDATE features SET status = $2, updated_at = now() WHERE id = $1`, [featureId, next]);
    await writeTimeline(client, auth, {
      projectId: feature.project_id,
      eventType: 'feature.status_changed',
      targetType: 'feature',
      targetId: featureId,
      summary: `功能点「${feature.title}」状态：${feature.status} → ${next}`,
      payload: { fromStatus: feature.status, toStatus: next, reason: 'server_recompute' },
    });
  }
}

/** 需求状态计算（07 §2 伪代码的 Phase 3 子集）。 */
async function recomputeRequirementStatus(
  client: pg.PoolClient,
  auth: AuthContext,
  requirementId: string,
): Promise<void> {
  const requirement = (
    await client.query(
      `SELECT id, project_id, title, status FROM requirements WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
      [requirementId],
    )
  ).rows[0];
  if (!requirement || !REQUIREMENT_RECOMPUTE_ELIGIBLE.includes(requirement.status)) return;

  // 关联任务：直接关联（task_requirements）∪ 经功能点关联（feature_tasks）
  const taskStatuses = (
    await client.query(
      `SELECT DISTINCT t.id, t.status FROM tasks t
       WHERE t.deleted_at IS NULL AND t.id IN (
         SELECT task_id FROM task_requirements WHERE requirement_id = $1 AND deleted_at IS NULL
         UNION
         SELECT ft.task_id FROM feature_tasks ft
         JOIN requirement_features rf ON rf.feature_id = ft.feature_id AND rf.deleted_at IS NULL
         WHERE rf.requirement_id = $1 AND ft.deleted_at IS NULL
       )`,
      [requirementId],
    )
  ).rows.map((r) => r.status as string);
  const designStatuses = (
    await client.query(
      `SELECT DISTINCT d.id, d.status FROM design_docs d
       JOIN feature_design_docs fd ON fd.design_doc_id = d.id AND fd.deleted_at IS NULL
       JOIN requirement_features rf ON rf.feature_id = fd.feature_id AND rf.deleted_at IS NULL
       WHERE rf.requirement_id = $1 AND d.deleted_at IS NULL AND d.status <> 'deprecated'`,
      [requirementId],
    )
  ).rows.map((r) => r.status as string);
  const featureStatuses = (
    await client.query(
      `SELECT feature.status FROM features feature
       JOIN requirement_features link ON link.feature_id = feature.id AND link.deleted_at IS NULL
       WHERE link.requirement_id = $1 AND feature.deleted_at IS NULL AND feature.status <> 'deprecated'`,
      [requirementId],
    )
  ).rows.map((row) => row.status as string);

  let next: string;
  if (taskStatuses.some((s) => TASK_PROBLEM_STATES.includes(s))) next = 'problem';
  else if (
    featureStatuses.length > 0
    && featureStatuses.every((status) => status === 'done')
    && (taskStatuses.length === 0 || taskStatuses.every((status) => status === 'done'))
  ) next = 'done';
  else if (taskStatuses.length > 0 && taskStatuses.every((s) => s === 'passed' || s === 'done')) next = 'verifying';
  else if (taskStatuses.some((s) => TASK_DEV_STATES.includes(s))) next = 'developing';
  else if (designStatuses.some((s) => DESIGN_UNSETTLED_STATES.includes(s) || s === 'submitted_for_review'))
    next = 'designing';
  else if (designStatuses.length > 0 && taskStatuses.length > 0) next = 'ready_for_dev';
  else next = 'ready_for_design';

  if (next !== requirement.status) {
    await client.query(`UPDATE requirements SET status = $2, updated_at = now() WHERE id = $1`, [requirementId, next]);
    await writeTimeline(client, auth, {
      projectId: requirement.project_id,
      eventType: 'requirement.status_changed',
      targetType: 'requirement',
      targetId: requirementId,
      summary: `需求「${requirement.title}」状态：${requirement.status} → ${next}`,
      payload: { fromStatus: requirement.status, toStatus: next, reason: 'server_recompute' },
    });
  }
}
