import { Router } from 'express';
import { getPool, withTransaction, type Queryable } from '../../database/db.js';
import { assertProjectRole, type AuthContext } from '../../common/auth.js';
import { Errors } from '../../common/errors.js';
import { h, parsePagination, listResponse, pathParam } from '../../common/http.js';
import { getActiveChangeset, requiredCaseLatestRuns } from '../changeset/delivery-status.js';

export const agentContextRouter = Router();

/**
 * Agent Context API（06_AGENT_CONTEXT_API v0.3）：
 * Context Package 是系统给 Agent 的"事实快照"，GET 时保存/更新 ContextSnapshot
 * 属于文档明确记录的副作用（06 §5）；需求级上下文（§9）为只读聚合，不产生快照。
 */

/** 领取前必须完成的硬依赖类型（07 §6，与 task 模块一致）。 */
const HARD_DEPENDENCY_TYPES = ['blocks', 'depends_on'];
/** Issue 已了结的状态（07 §11）。 */
const ISSUE_SETTLED_STATUSES = ['closed', 'wont_fix', 'duplicate', 'invalid'];
/** 完成裁决的必过检查（07 §10/§11）。 */
const MUST_PASS_CHECKS = ['required_tests_passed', 'code_review_approved', 'critical_high_issues_closed'];

/**
 * 状态 → 下一步动作表（06 §7 / 08 §5.3）。第一项为 recommendedAction。
 * 动作与接口映射：get_failed_tests → GET /tasks/{id}/test-runs?status=failed；
 * submit_changeset → POST /tasks/{id}/changesets；get_open_issues → GET /agent/issues/open。
 */
const NEXT_ACTIONS: Record<string, { actions: string[]; reasons: string[] }> = {
  draft: { actions: ['submit_review'], reasons: ['任务契约尚未提交评审'] },
  submitted_for_review: { actions: ['wait_review'], reasons: ['任务契约评审中，等待评审结论'] },
  changes_requested: { actions: ['revise_task', 'submit_review'], reasons: ['契约评审被打回，需修改后重新提交'] },
  ready: { actions: ['claim_task'], reasons: ['任务已就绪，可领取'] },
  claimed: { actions: ['get_context_package', 'start_task', 'release_task'], reasons: ['已领取任务，开发前必须先获取完整上下文包'] },
  in_progress: { actions: ['get_context_package', 'submit_changeset', 'release_task'], reasons: ['开发中，完成后提交 ChangeSet'] },
  changeset_submitted: { actions: ['wait_review', 'get_test_runs'], reasons: ['ChangeSet 已提交，等待评审与测试结果'] },
  ci_running: { actions: ['wait_ci', 'get_test_runs'], reasons: ['CI 执行中'] },
  code_reviewing: { actions: ['wait_review', 'get_test_runs'], reasons: ['代码评审中，可同时关注测试进展'] },
  testing: { actions: ['get_test_runs', 'wait_tests'], reasons: ['测试执行中'] },
  test_failed: {
    actions: ['get_failed_tests', 'get_open_issues', 'submit_changeset', 'create_change_request'],
    reasons: ['存在失败的 required test', '任务不能完成，需先修复或解释失败原因'],
  },
  review_failed: {
    actions: ['get_review_comments', 'get_open_issues', 'submit_changeset'],
    reasons: ['代码评审被打回，需按评审意见修复后重新提交 ChangeSet'],
  },
  passed: { actions: ['complete_task'], reasons: ['评审与测试均已通过，可完成任务'] },
  done: { actions: [], reasons: ['任务已完成'] },
  blocked: { actions: ['get_blockers', 'wait_unblock'], reasons: ['任务被阻塞，需先解除阻塞'] },
  context_stale: {
    actions: ['review_context_changes', 'confirm_context'],
    reasons: ['上下文已过期，必须重新获取 Context Package 并确认后才能继续'],
  },
};

// ---------- 行映射（camelCase，对齐 05_OPENAPI 各 schema） ----------

function toTaskSummary(r: Record<string, unknown>) {
  return {
    id: r.id, projectId: r.project_id, title: r.title, summary: r.summary ?? null,
    status: r.status, priority: r.priority, version: r.version,
    goal: r.goal ?? null, boundary: r.boundary_json ?? {},
    completionCriteria: r.completion_criteria ?? [],
    testRequirements: r.test_requirements_json ?? [],
    deliverables: r.deliverables_json ?? [],
    assigneeAccountId: r.assignee_account_id ?? null,
    createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

function toRequirement(r: Record<string, unknown>) {
  return {
    id: r.id, projectId: r.project_id, title: r.title, summary: r.summary,
    markdown: r.markdown, structuredJson: r.structured_json, status: r.status,
    priority: r.priority, version: r.version, createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

function toFeature(r: Record<string, unknown>) {
  return {
    id: r.id, projectId: r.project_id, title: r.title, summary: r.summary,
    markdown: r.markdown, structuredJson: r.structured_json, status: r.status,
    version: r.version, createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

function toDesignDoc(r: Record<string, unknown>) {
  return {
    id: r.id, projectId: r.project_id, title: r.title, summary: r.summary,
    markdown: r.markdown, structuredJson: r.structured_json, status: r.status,
    frozen: r.status === 'frozen',
    version: r.version, createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

function toContract(r: Record<string, unknown>, linkedVersion?: number) {
  return {
    id: r.id, projectId: r.project_id, designDocId: r.design_doc_id, contractType: r.contract_type,
    name: r.name, status: r.status, version: r.version,
    ...(linkedVersion !== undefined ? { linkedVersion } : {}),
    markdown: r.markdown, schemaJson: r.schema_json,
    createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

function toRepository(r: Record<string, unknown>) {
  return { id: r.id, name: r.name, gitUrl: r.git_url, branch: r.default_branch, description: r.description ?? null };
}

function toIssue(r: Record<string, unknown>) {
  return {
    id: r.id, projectId: r.project_id, title: r.title, description: r.description ?? null,
    sourceType: r.source_type, sourceId: r.source_id ?? null, severity: r.severity, status: r.status,
    ownerAccountId: r.owner_account_id ?? null, ownerAgentId: r.owner_agent_id ?? null,
    createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

function toChangeRequest(r: Record<string, unknown>) {
  return {
    id: r.id, projectId: r.project_id, title: r.title, description: r.description,
    reason: r.reason ?? null, impactAnalysis: r.impact_analysis ?? {}, status: r.status,
    createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

function toDecision(r: Record<string, unknown>) {
  return {
    id: r.id, projectId: r.project_id, title: r.title, context: r.context ?? null,
    options: r.options_json ?? [], decision: r.decision, consequences: r.consequences ?? null,
    status: r.status, createdAt: r.created_at,
  };
}

function toTimelineItem(r: Record<string, unknown>) {
  return {
    id: r.id, eventType: r.event_type, targetType: r.target_type, targetId: r.target_id,
    actor: { accountId: r.actor_account_id, agentId: r.actor_agent_id ?? null, displayName: r.actor_display_name },
    summary: r.summary, createdAt: r.created_at,
  };
}

function toChangeSet(r: Record<string, unknown>, commits: Array<Record<string, unknown>>) {
  return {
    id: r.id, projectId: r.project_id, taskId: r.task_id,
    repositoryId: r.repository_id ?? null, contextSnapshotId: r.context_snapshot_id,
    branch: r.branch, diffSummary: r.diff_summary,
    changedFiles: r.changed_files ?? [], changedAreas: r.changed_areas ?? [],
    status: r.status, ciStatus: r.ci_status ?? null, reviewStatus: r.review_status,
    submittedAt: r.submitted_at,
    commits: commits.map((c) => ({
      sha: c.commit_sha, message: c.commit_message, authorName: c.author_name, committedAt: c.committed_at,
    })),
  };
}

// ---------- 可领取过滤（06 §8） ----------

/**
 * 可领取条件 SQL 片段：status=ready、无有效租约、硬依赖全 done、
 * 无 critical/high open Issue、无 open critical 冲突。
 */
function claimableWhere(alias: string, hardTypesParam: string): string {
  return `
    ${alias}.status = 'ready' AND ${alias}.deleted_at IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM task_leases l
      WHERE l.task_id = ${alias}.id AND l.status = 'active' AND l.expires_at > now())
    AND NOT EXISTS (
      SELECT 1 FROM task_dependencies d
      JOIN tasks dt ON dt.id = d.target_task_id AND dt.deleted_at IS NULL
      WHERE d.source_task_id = ${alias}.id AND d.relation_type = ANY(${hardTypesParam}) AND dt.status <> 'done')
    AND NOT EXISTS (
      SELECT 1 FROM issues i
      JOIN issue_links il ON il.issue_id = i.id AND il.deleted_at IS NULL
      WHERE il.target_type = 'task' AND il.target_id = ${alias}.id
        AND i.severity IN ('critical','high')
        AND i.status NOT IN ('closed','wont_fix','duplicate','invalid'))
    AND NOT EXISTS (
      SELECT 1 FROM conflicts c
      WHERE c.status = 'open' AND c.severity = 'critical' AND c.task_ids @> ARRAY[${alias}.id])`;
}

agentContextRouter.get(
  '/agent/tasks/claimable',
  h(async (req, res) => {
    const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : null;
    if (!projectId) throw Errors.validation('缺少 projectId 查询参数');
    await assertProjectRole(getPool(), req.auth, projectId, 'read');
    const p = parsePagination(req);
    const where = `t.project_id = $1 AND ${claimableWhere('t', '$2')}`;
    const params = [projectId, HARD_DEPENDENCY_TYPES];
    const total = (
      await getPool().query(`SELECT count(*)::int AS n FROM tasks t WHERE ${where}`, params)
    ).rows[0].n;
    const rows = (
      await getPool().query(
        `SELECT t.* FROM tasks t WHERE ${where} ORDER BY t.created_at LIMIT $3 OFFSET $4`,
        [...params, p.pageSize, p.offset],
      )
    ).rows;
    res.json(listResponse(rows.map(toTaskSummary), total, p));
  }),
);

/** 推荐任务（09 §7）：可领取任务按 priority_score 降序（无得分回退优先级枚举权重）。 */
agentContextRouter.get(
  '/agent/recommended-tasks',
  h(async (req, res) => {
    const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : null;
    if (!projectId) throw Errors.validation('缺少 projectId 查询参数');
    await assertProjectRole(getPool(), req.auth, projectId, 'read');
    const p = parsePagination(req);
    const where = `t.project_id = $1 AND ${claimableWhere('t', '$2')}`;
    const params = [projectId, HARD_DEPENDENCY_TYPES];
    const total = (
      await getPool().query(`SELECT count(*)::int AS n FROM tasks t WHERE ${where}`, params)
    ).rows[0].n;
    const rows = (
      await getPool().query(
        `SELECT t.* FROM tasks t WHERE ${where}
         ORDER BY t.priority_score DESC NULLS LAST,
                  CASE t.priority WHEN 'critical' THEN 4 WHEN 'high' THEN 3 WHEN 'medium' THEN 2 ELSE 1 END DESC,
                  t.created_at
         LIMIT $3 OFFSET $4`,
        [...params, p.pageSize, p.offset],
      )
    ).rows;
    const items = rows.map((r) => {
      const priorityScore = r.priority_score !== null ? Number(r.priority_score) : null;
      const matchReasons = [`优先级 ${r.priority}`, '硬依赖已全部完成，可立即领取'];
      if (priorityScore !== null) matchReasons.push(`优先级得分 ${priorityScore}`);
      return {
        taskId: r.id,
        title: r.title,
        status: r.status,
        matchScore: priorityScore ?? { critical: 90, high: 70, medium: 50, low: 30 }[r.priority as string] ?? 50,
        matchReasons,
        estimatedTime: r.estimated_hours !== null ? `${Number(r.estimated_hours)}小时` : null,
        priority: r.priority,
        priorityScore,
      };
    });
    res.json(listResponse(items, total, p));
  }),
);

/** 完成裁决缺失项（07 §10/§11 与 complete 端点同一规则，只读不改状态）。 */
async function computeMissingConditions(db: Queryable, taskId: string): Promise<string[]> {
  const missing: string[] = [];
  const cs = await getActiveChangeset(db, taskId);
  if (!cs) {
    missing.push('has_valid_changeset');
  } else {
    if (cs.review_status !== 'approved') missing.push('code_review_approved');
    const cases = await requiredCaseLatestRuns(db, taskId, cs.id);
    if (!cases.every((c) => c.latest_status === 'passed')) missing.push('required_tests_passed');
  }
  const openIssues = (
    await db.query(
      `SELECT count(*)::int AS n FROM issues i
       JOIN issue_links l ON l.issue_id = i.id AND l.deleted_at IS NULL
       WHERE l.target_type = 'task' AND l.target_id = $1
         AND i.severity IN ('critical','high') AND i.status <> ALL($2)`,
      [taskId, ISSUE_SETTLED_STATUSES],
    )
  ).rows[0].n;
  if (openIssues > 0) missing.push('critical_high_issues_closed');
  return missing;
}

agentContextRouter.get(
  '/agent/tasks/:taskId/next-actions',
  h(async (req, res) => {
    const task = (
      await getPool().query(`SELECT * FROM tasks WHERE id = $1 AND deleted_at IS NULL`, [pathParam(req, 'taskId')])
    ).rows[0];
    if (!task) throw Errors.notFound('任务', pathParam(req, 'taskId'));
    await assertProjectRole(getPool(), req.auth, task.project_id, 'read');

    const table = NEXT_ACTIONS[task.status] ?? { actions: [], reasons: [] };
    const missingConditions = await computeMissingConditions(getPool(), task.id);
    const reasons = [...table.reasons];
    if (missingConditions.length && task.status !== 'done') {
      reasons.push(`任务尚不满足完成条件：${missingConditions.join(', ')}`);
    }
    res.json({
      taskId: task.id,
      currentStatus: task.status,
      allowedActions: table.actions,
      recommendedAction: table.actions[0] ?? null,
      reasons,
      missingConditions,
    });
  }),
);

/** 领取者/负责人判定：与租约持有者规则一致（同账户 + 同 Agent 身份）。 */
function isAssignee(task: Record<string, unknown>, auth: AuthContext): boolean {
  return (
    task.assignee_account_id === auth.accountId &&
    ((task.assignee_agent_id as string | null) ?? null) === (auth.agentId ?? null)
  );
}

agentContextRouter.get(
  '/agent/tasks/:taskId/context-package',
  h(async (req, res) => {
    const pool = getPool();
    const task = (
      await pool.query(`SELECT * FROM tasks WHERE id = $1 AND deleted_at IS NULL`, [pathParam(req, 'taskId')])
    ).rows[0];
    if (!task) throw Errors.notFound('任务', pathParam(req, 'taskId'));
    await assertProjectRole(pool, req.auth, task.project_id, 'read');

    // ---- 关联对象装配 ----
    const features = (
      await pool.query(
        `SELECT f.* FROM features f
         JOIN feature_tasks ft ON ft.feature_id = f.id AND ft.deleted_at IS NULL
         WHERE ft.task_id = $1 AND f.deleted_at IS NULL`,
        [task.id],
      )
    ).rows;
    const featureIds = features.map((f) => f.id);
    const requirements = (
      await pool.query(
        `SELECT DISTINCT r.* FROM requirements r
         WHERE r.deleted_at IS NULL AND r.id IN (
           SELECT requirement_id FROM task_requirements WHERE task_id = $1 AND deleted_at IS NULL
           UNION
           SELECT rf.requirement_id FROM requirement_features rf
           WHERE rf.feature_id = ANY($2::uuid[]) AND rf.deleted_at IS NULL
         )`,
        [task.id, featureIds],
      )
    ).rows;
    const designDocs = (
      await pool.query(
        `SELECT DISTINCT d.* FROM design_docs d
         WHERE d.deleted_at IS NULL AND d.id IN (
           SELECT design_doc_id FROM task_design_docs WHERE task_id = $1 AND deleted_at IS NULL
           UNION
           SELECT fd.design_doc_id FROM feature_design_docs fd
           WHERE fd.feature_id = ANY($2::uuid[]) AND fd.deleted_at IS NULL
         )`,
        [task.id, featureIds],
      )
    ).rows;
    // 契约：任务显式关联（含锁定版本）∪ 设计文档下的契约
    const contractLinks = (
      await pool.query(
        `SELECT c.*, l.contract_version AS linked_version FROM task_contract_links l
         JOIN contracts c ON c.id = l.contract_id AND c.deleted_at IS NULL
         WHERE l.task_id = $1 AND l.deleted_at IS NULL`,
        [task.id],
      )
    ).rows;
    const designContracts = designDocs.length
      ? (
          await pool.query(
            `SELECT * FROM contracts WHERE design_doc_id = ANY($1::uuid[]) AND deleted_at IS NULL`,
            [designDocs.map((d) => d.id)],
          )
        ).rows
      : [];
    const contractMap = new Map<string, { row: Record<string, unknown>; linkedVersion?: number }>();
    for (const c of designContracts) contractMap.set(c.id, { row: c });
    for (const c of contractLinks) contractMap.set(c.id, { row: c, linkedVersion: c.linked_version });

    // 仓库：需求关联仓库；无则回退项目全部仓库
    let repositories = requirements.length
      ? (
          await pool.query(
            `SELECT DISTINCT r.* FROM repositories r
             JOIN requirement_repositories rr ON rr.repository_id = r.id AND rr.deleted_at IS NULL
             WHERE rr.requirement_id = ANY($1::uuid[])`,
            [requirements.map((r) => r.id)],
          )
        ).rows
      : [];
    if (!repositories.length) {
      repositories = (
        await pool.query(`SELECT * FROM repositories WHERE project_id = $1 ORDER BY created_at`, [task.project_id])
      ).rows;
    }

    const impactAreas = (
      await pool.query(
        `SELECT area_type, area_key, change_type, description FROM impact_areas WHERE task_id = $1`,
        [task.id],
      )
    ).rows.map((a) => ({
      areaType: a.area_type, areaKey: a.area_key, changeType: a.change_type, description: a.description ?? null,
    }));

    const dependencies = (
      await pool.query(
        `SELECT d.id, d.target_task_id, d.relation_type, d.description, t.title, t.status
         FROM task_dependencies d
         JOIN tasks t ON t.id = d.target_task_id AND t.deleted_at IS NULL
         WHERE d.source_task_id = $1`,
        [task.id],
      )
    ).rows.map((d) => ({
      taskId: d.target_task_id, title: d.title, status: d.status,
      dependencyType: d.relation_type, description: d.description ?? null,
    }));

    // blockedBy：未完成的硬依赖 + open 冲突 + 未了结的 critical/high Issue
    const blockedBy: Array<Record<string, unknown>> = dependencies
      .filter((d) => HARD_DEPENDENCY_TYPES.includes(d.dependencyType as string) && d.status !== 'done')
      .map((d) => ({ type: 'task', id: d.taskId, title: d.title, status: d.status, reason: '硬依赖未完成' }));
    const openConflicts = (
      await pool.query(
        `SELECT * FROM conflicts WHERE status = 'open' AND task_ids @> ARRAY[$1::uuid]`,
        [task.id],
      )
    ).rows;
    for (const c of openConflicts) {
      blockedBy.push({
        type: 'conflict', id: c.id, conflictType: c.conflict_type, severity: c.severity,
        areaType: c.area_type, areaIdentifier: c.area_identifier, reason: '存在未解决冲突',
      });
    }
    const linkedIssues = (
      await pool.query(
        `SELECT i.* FROM issues i
         JOIN issue_links il ON il.issue_id = i.id AND il.deleted_at IS NULL
         WHERE il.target_type = 'task' AND il.target_id = $1
         ORDER BY i.created_at DESC`,
        [task.id],
      )
    ).rows;
    const openIssues = linkedIssues.filter((i) => !ISSUE_SETTLED_STATUSES.includes(i.status));
    for (const i of openIssues.filter((x) => ['critical', 'high'].includes(x.severity))) {
      blockedBy.push({ type: 'issue', id: i.id, title: i.title, severity: i.severity, status: i.status, reason: 'critical/high Issue 未关闭' });
    }

    // 相关任务：同功能点的其他任务
    const relatedTasks = featureIds.length
      ? (
          await pool.query(
            `SELECT DISTINCT t.* FROM tasks t
             JOIN feature_tasks ft ON ft.task_id = t.id AND ft.deleted_at IS NULL
             WHERE ft.feature_id = ANY($1::uuid[]) AND t.id <> $2 AND t.deleted_at IS NULL`,
            [featureIds, task.id],
          )
        ).rows
      : [];

    const changesetRows = (
      await pool.query(`SELECT * FROM changesets WHERE task_id = $1 ORDER BY submitted_at DESC`, [task.id])
    ).rows;
    const commitRows = changesetRows.length
      ? (
          await pool.query(
            `SELECT * FROM commit_records WHERE changeset_id = ANY($1::uuid[]) ORDER BY created_at`,
            [changesetRows.map((c) => c.id)],
          )
        ).rows
      : [];
    const changesets = changesetRows.map((c) =>
      toChangeSet(c, commitRows.filter((cm) => cm.changeset_id === c.id)),
    );

    const testCases = (
      await pool.query(`SELECT * FROM test_cases WHERE task_id = $1 ORDER BY created_at`, [task.id])
    ).rows.map((tc) => ({
      id: tc.id, title: tc.title, description: tc.description ?? null, priority: tc.priority,
      isRequired: tc.is_required, status: tc.status,
      steps: tc.steps_json ?? [], expectedResult: tc.expected_result ?? null,
    }));
    const testRuns = (
      await pool.query(`SELECT * FROM test_runs WHERE task_id = $1 ORDER BY executed_at DESC LIMIT 50`, [task.id])
    ).rows.map((r) => ({
      id: r.id, testCaseId: r.test_case_id, changesetId: r.changeset_id ?? null,
      status: r.status, failureReason: r.failure_reason ?? null, executedAt: r.executed_at,
    }));
    const reviews = changesetRows.length
      ? (
          await pool.query(
            `SELECT * FROM reviews WHERE (target_type = 'changeset' AND target_id = ANY($1::uuid[]))
                OR (target_type = 'task' AND target_id = $2)
             ORDER BY created_at DESC`,
            [changesetRows.map((c) => c.id), task.id],
          )
        ).rows
      : (
          await pool.query(
            `SELECT * FROM reviews WHERE target_type = 'task' AND target_id = $1 ORDER BY created_at DESC`,
            [task.id],
          )
        ).rows;

    const relatedTargetIds = [task.id, ...featureIds, ...requirements.map((r) => r.id)];
    const changeRequests = (
      await pool.query(
        `SELECT DISTINCT cr.* FROM change_requests cr
         JOIN change_request_links l ON l.change_request_id = cr.id AND l.deleted_at IS NULL
         WHERE cr.project_id = $1 AND l.target_id = ANY($2::uuid[])
         ORDER BY cr.created_at DESC`,
        [task.project_id, relatedTargetIds],
      )
    ).rows;
    // 决策记录（Phase 5 F：无独立端点，仅在上下文包中查询）
    const decisions = (
      await pool.query(
        `SELECT * FROM decision_records WHERE project_id = $1 ORDER BY created_at DESC LIMIT 20`,
        [task.project_id],
      )
    ).rows;
    const timeline = (
      await pool.query(
        `SELECT * FROM timeline_events WHERE target_type = 'task' AND target_id = $1
         ORDER BY created_at DESC LIMIT 20`,
        [task.id],
      )
    ).rows;

    // ---- 约束（06 §4.7，字段名 canonical） ----
    const boundary = (task.boundary_json ?? {}) as { outOfScope?: string[] };
    const contextVersions = [
      ...requirements.map((r) => ({ entityType: 'requirement', entityId: r.id, version: r.version })),
      ...features.map((f) => ({ entityType: 'feature', entityId: f.id, version: f.version })),
      ...designDocs.map((d) => ({ entityType: 'design_doc', entityId: d.id, version: d.version })),
      ...[...contractMap.values()].map(({ row, linkedVersion }) => ({
        entityType: 'contract', entityId: row.id as string, version: linkedVersion ?? (row.version as number),
      })),
      { entityType: 'task', entityId: task.id, version: task.version },
    ];
    const constraints = {
      allowedImpactAreas: impactAreas.map((a) => `${a.areaType}:${a.areaKey}`),
      forbiddenChanges: Array.isArray(boundary.outOfScope) ? boundary.outOfScope : [],
      mustPassChecks: MUST_PASS_CHECKS,
      contextVersions,
    };
    const nextActionHints = (NEXT_ACTIONS[task.status] ?? { actions: [] }).actions;

    // ---- Context Snapshot（06 §5）：GET 时保存/更新 ----
    // 非领取人读取他人已领取的任务时不落新快照（避免使租约持有者的最新快照失效），
    // 返回现存最新快照 id 供只读参考。
    const snapshotJson = {
      taskVersion: task.version,
      requirementVersions: requirements.map((r) => ({ id: r.id, version: r.version })),
      featureVersions: features.map((f) => ({ id: f.id, version: f.version })),
      designVersions: designDocs.map((d) => ({ id: d.id, version: d.version })),
      contractVersions: [...contractMap.values()].map(({ row, linkedVersion }) => ({
        id: row.id, version: linkedVersion ?? row.version,
      })),
      generatedAt: new Date().toISOString(),
    };
    let contextSnapshotId: string | null = null;
    const canWriteSnapshot = !task.assignee_account_id || isAssignee(task, req.auth);
    if (canWriteSnapshot) {
      contextSnapshotId = await withTransaction(async (client) => {
        const latest = (
          await client.query(
            `SELECT * FROM context_snapshots WHERE task_id = $1 ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
            [task.id],
          )
        ).rows[0];
        // 最新快照属于同一 actor 且未过期 → 原位刷新（保持 changeset 校验的"最新快照"不变）
        if (
          latest && !latest.is_stale &&
          latest.created_by_account_id === req.auth.accountId &&
          ((latest.created_by_agent_id as string | null) ?? null) === (req.auth.agentId ?? null)
        ) {
          await client.query(`UPDATE context_snapshots SET snapshot_json = $2 WHERE id = $1`, [
            latest.id, JSON.stringify(snapshotJson),
          ]);
          return latest.id as string;
        }
        const inserted = (
          await client.query(
            `INSERT INTO context_snapshots (project_id, task_id, snapshot_json,
               created_by_account_id, created_by_api_key_id, created_by_agent_id)
             VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
            [task.project_id, task.id, JSON.stringify(snapshotJson), req.auth.accountId, req.auth.apiKeyId, req.auth.agentId],
          )
        ).rows[0];
        return inserted.id as string;
      });
    } else {
      const latest = (
        await pool.query(
          `SELECT id FROM context_snapshots WHERE task_id = $1 ORDER BY created_at DESC LIMIT 1`,
          [task.id],
        )
      ).rows[0];
      contextSnapshotId = latest?.id ?? null;
    }

    res.json({
      contextSnapshotId,
      task: { ...toTaskSummary(task), impactAreas },
      requirements: requirements.map(toRequirement),
      features: features.map(toFeature),
      designDocs: designDocs.map(toDesignDoc),
      contracts: [...contractMap.values()].map(({ row, linkedVersion }) => toContract(row, linkedVersion)),
      repositories: repositories.map(toRepository),
      dependencies,
      blockedBy,
      impactAreas,
      relatedTasks: relatedTasks.map(toTaskSummary),
      changesets,
      testCases,
      testRuns,
      reviews: reviews.map((r) => ({
        id: r.id, targetType: r.target_type, targetId: r.target_id, status: r.status,
        comments: r.comments ?? null, createdAt: r.created_at,
      })),
      issues: linkedIssues.map(toIssue),
      openIssues: openIssues.map(toIssue),
      changeRequests: changeRequests.map(toChangeRequest),
      decisions: decisions.map(toDecision),
      timeline: timeline.map(toTimelineItem),
      constraints,
      nextActionHints,
    });
  }),
);

/** 需求级上下文包（06 §9）：只读聚合，不产生 ContextSnapshot。 */
agentContextRouter.get(
  '/agent/requirements/:requirementId/context',
  h(async (req, res) => {
    const pool = getPool();
    const requirement = (
      await pool.query(`SELECT * FROM requirements WHERE id = $1 AND deleted_at IS NULL`, [
        pathParam(req, 'requirementId'),
      ])
    ).rows[0];
    if (!requirement) throw Errors.notFound('需求', pathParam(req, 'requirementId'));
    await assertProjectRole(pool, req.auth, requirement.project_id, 'read');

    const repositories = (
      await pool.query(
        `SELECT r.* FROM requirement_repositories rr
         JOIN repositories r ON r.id = rr.repository_id
         WHERE rr.requirement_id = $1 AND rr.deleted_at IS NULL`,
        [requirement.id],
      )
    ).rows;
    const features = (
      await pool.query(
        `SELECT f.* FROM features f
         JOIN requirement_features rf ON rf.feature_id = f.id AND rf.deleted_at IS NULL
         WHERE rf.requirement_id = $1 AND f.deleted_at IS NULL`,
        [requirement.id],
      )
    ).rows;
    const featureIds = features.map((f) => f.id);
    const designDocs = featureIds.length
      ? (
          await pool.query(
            `SELECT DISTINCT d.* FROM design_docs d
             JOIN feature_design_docs fd ON fd.design_doc_id = d.id AND fd.deleted_at IS NULL
             WHERE fd.feature_id = ANY($1::uuid[]) AND d.deleted_at IS NULL`,
            [featureIds],
          )
        ).rows
      : [];
    const contracts = designDocs.length
      ? (
          await pool.query(
            `SELECT * FROM contracts WHERE design_doc_id = ANY($1::uuid[]) AND deleted_at IS NULL`,
            [designDocs.map((d) => d.id)],
          )
        ).rows
      : [];
    const tasks = (
      await pool.query(
        `SELECT DISTINCT t.* FROM tasks t
         WHERE t.deleted_at IS NULL AND t.id IN (
           SELECT task_id FROM task_requirements WHERE requirement_id = $1 AND deleted_at IS NULL
           UNION
           SELECT ft.task_id FROM feature_tasks ft
           WHERE ft.feature_id = ANY($2::uuid[]) AND ft.deleted_at IS NULL
         )`,
        [requirement.id, featureIds],
      )
    ).rows;
    const relatedIds = [requirement.id, ...featureIds, ...tasks.map((t) => t.id)];
    const openIssues = (
      await pool.query(
        `SELECT DISTINCT i.* FROM issues i
         JOIN issue_links il ON il.issue_id = i.id AND il.deleted_at IS NULL
         WHERE i.project_id = $1 AND il.target_id = ANY($2::uuid[])
           AND i.status NOT IN ('closed','wont_fix','duplicate','invalid')`,
        [requirement.project_id, relatedIds],
      )
    ).rows;
    const changeRequests = (
      await pool.query(
        `SELECT DISTINCT cr.* FROM change_requests cr
         JOIN change_request_links l ON l.change_request_id = cr.id AND l.deleted_at IS NULL
         WHERE cr.project_id = $1 AND l.target_id = ANY($2::uuid[])`,
        [requirement.project_id, relatedIds],
      )
    ).rows;
    const decisions = (
      await pool.query(
        `SELECT * FROM decision_records WHERE project_id = $1 ORDER BY created_at DESC LIMIT 20`,
        [requirement.project_id],
      )
    ).rows;
    const timeline = (
      await pool.query(
        `SELECT * FROM timeline_events WHERE target_type = 'requirement' AND target_id = $1
         ORDER BY created_at DESC LIMIT 20`,
        [requirement.id],
      )
    ).rows;

    res.json({
      requirement: toRequirement(requirement),
      repositories: repositories.map((r) => ({ ...toRepository(r), codeMap: r.code_map ?? {} })),
      features: features.map(toFeature),
      designDocs: designDocs.map(toDesignDoc),
      contracts: contracts.map((c) => toContract(c)),
      tasks: tasks.map(toTaskSummary),
      openIssues: openIssues.map(toIssue),
      changeRequests: changeRequests.map(toChangeRequest),
      decisions: decisions.map(toDecision),
      timeline: timeline.map(toTimelineItem),
    });
  }),
);

/** 待处理 Issue 列表（供修复 Agent 认领）；assignee=me 按鉴权头解析的身份过滤。 */
agentContextRouter.get(
  '/agent/issues/open',
  h(async (req, res) => {
    const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : null;
    if (!projectId) throw Errors.validation('缺少 projectId 查询参数');
    await assertProjectRole(getPool(), req.auth, projectId, 'read');
    const p = parsePagination(req);
    const params: unknown[] = [projectId];
    let where = `project_id = $1 AND status IN ('open','fixing')`;
    const severity = typeof req.query.severity === 'string' ? req.query.severity : null;
    if (severity) {
      params.push(severity);
      where += ` AND severity = $${params.length}`;
    }
    if (req.query.assignee === 'me') {
      params.push(req.auth.accountId);
      where += ` AND (owner_account_id = $${params.length}`;
      if (req.auth.agentId) {
        params.push(req.auth.agentId);
        where += ` OR owner_agent_id = $${params.length}`;
      }
      where += `)`;
    }
    const total = (await getPool().query(`SELECT count(*)::int AS n FROM issues WHERE ${where}`, params)).rows[0].n;
    const rows = (
      await getPool().query(
        `SELECT * FROM issues WHERE ${where}
         ORDER BY CASE severity WHEN 'critical' THEN 4 WHEN 'high' THEN 3 WHEN 'medium' THEN 2 ELSE 1 END DESC,
                  created_at
         LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, p.pageSize, p.offset],
      )
    ).rows;
    res.json(listResponse(rows.map(toIssue), total, p));
  }),
);
