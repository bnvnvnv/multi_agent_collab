import { Router } from 'express';
import { getPool, withTransaction, type Queryable } from '../../database/db.js';
import { assertProjectRole, type AuthContext } from '../../common/auth.js';
import { Errors } from '../../common/errors.js';
import { h, parsePagination, listResponse, pathParam } from '../../common/http.js';
import { buildContextSnapshotJson } from '../task/task.controller.js';
import { evaluateTaskClaimGate, evaluateTaskCompletionGate } from '../task/task-gates.js';
import { latestApprovedWorkflowStage } from '../review/workflow-stage-review.js';

export const agentContextRouter = Router();

/**
 * Agent Context API（06_AGENT_CONTEXT_API v0.3）：
 * Context Package 是系统给 Agent 的"事实快照"，GET 时保存/更新 ContextSnapshot
 * 属于文档明确记录的副作用（06 §5）；需求级上下文（§9）为只读聚合，不产生快照。
 */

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
  draft: {
    actions: ['get_requirement_split_status', 'revise_task'],
    reasons: ['任务属于 Requirement 任务拆分产物；完善拆分内容并等待所属 split 当前批准'],
  },
  submitted_for_review: {
    actions: ['wait_historical_review'],
    reasons: ['历史 Task ReviewRound 仍须通过通用评审决策闭合；新流程不会进入此状态'],
  },
  changes_requested: {
    actions: ['get_requirement_split_status', 'revise_task'],
    reasons: ['在原 Requirement split 节点按意见整改 TaskContract，并重新提交 split 评审'],
  },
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
  passed: {
    actions: ['get_stage_review_summary'],
    reasons: ['工程证据已通过；Task 仍须按当前阶段批准状态进入测试或验收节点'],
  },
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

function toContract(
  r: Record<string, unknown>,
  baseline?: { id: string; revisionId: string; revisionNumber: number; contentHash: string; status: string },
) {
  return {
    id: r.id, projectId: r.project_id, designDocId: r.design_doc_id, contractType: r.contract_type,
    name: r.name, status: r.status, version: r.version,
    ...(baseline ? { baseline } : {}),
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
    id: r.id, seq: r.seq, projectId: r.project_id, taskId: r.task_id,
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

/** 先取状态/租约候选，再调用唯一 Claim Gate，避免列表和命令对 blocker 的定义漂移。 */
async function gateClaimableTasks(db: Queryable, projectId: string): Promise<Array<Record<string, unknown>>> {
  const candidates = (
    await db.query(
      `SELECT t.* FROM tasks t
        WHERE t.project_id = $1 AND t.status = 'ready' AND t.deleted_at IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM task_leases l
             WHERE l.task_id = t.id AND l.status = 'active' AND l.expires_at > now())`,
      [projectId],
    )
  ).rows;
  const claimable: Array<Record<string, unknown>> = [];
  for (const task of candidates) {
    if ((await evaluateTaskClaimGate(db, task.id)).passed) claimable.push(task);
  }
  return claimable;
}

agentContextRouter.get(
  '/agent/tasks/claimable',
  h(async (req, res) => {
    const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : null;
    if (!projectId) throw Errors.validation('缺少 projectId 查询参数');
    await assertProjectRole(getPool(), req.auth, projectId, 'read');
    const p = parsePagination(req);
    const all = await gateClaimableTasks(getPool(), projectId);
    all.sort((a, b) => new Date(a.created_at as string).getTime() - new Date(b.created_at as string).getTime());
    const rows = all.slice(p.offset, p.offset + p.pageSize);
    res.json(listResponse(rows.map(toTaskSummary), all.length, p));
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
    const all = await gateClaimableTasks(getPool(), projectId);
    const priorityWeight: Record<string, number> = { critical: 4, high: 3, medium: 2, low: 1 };
    all.sort((a, b) =>
      Number(b.priority_score ?? -1) - Number(a.priority_score ?? -1)
      || (priorityWeight[b.priority as string] ?? 0) - (priorityWeight[a.priority as string] ?? 0)
      || new Date(a.created_at as string).getTime() - new Date(b.created_at as string).getTime());
    const rows = all.slice(p.offset, p.offset + p.pageSize);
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
    res.json(listResponse(items, all.length, p));
  }),
);

agentContextRouter.get(
  '/agent/tasks/:taskId/next-actions',
  h(async (req, res) => {
    const task = (
      await getPool().query(`SELECT * FROM tasks WHERE id = $1 AND deleted_at IS NULL`, [pathParam(req, 'taskId')])
    ).rows[0];
    if (!task) throw Errors.notFound('任务', pathParam(req, 'taskId'));
    await assertProjectRole(getPool(), req.auth, task.project_id, 'read');

    const table = NEXT_ACTIONS[task.status] ?? { actions: [], reasons: [] };
    const [claimGate, completionGate] = await Promise.all([
      evaluateTaskClaimGate(getPool(), task.id),
      evaluateTaskCompletionGate(getPool(), task.id),
    ]);
    const [developmentApproval, verificationApproval, acceptanceApproval] = await Promise.all([
      latestApprovedWorkflowStage(getPool(), 'task', task.id as string, 'development'),
      latestApprovedWorkflowStage(getPool(), 'task', task.id as string, 'verification'),
      latestApprovedWorkflowStage(getPool(), 'task', task.id as string, 'acceptance'),
    ]);
    const acceptanceGate = {
      passed: Boolean(acceptanceApproval),
      taskId: task.id,
      reviewRoundId: acceptanceApproval?.reviewRoundId ?? null,
    };
    const finalAcceptanceDue = task.status === 'passed' || completionGate.passed;
    const missingConditions = [
      ...completionGate.missingConditions,
      ...(finalAcceptanceDue && !acceptanceGate.passed ? ['task_acceptance_stage_approved'] : []),
    ];
    const reasons = [...table.reasons];
    if (missingConditions.length && task.status !== 'done') {
      reasons.push(`任务尚不满足完成条件：${missingConditions.join(', ')}`);
    }
    const taskNeedsRecovery = ['test_failed', 'review_failed', 'blocked', 'context_stale'].includes(task.status as string);
    const allowedActions = taskNeedsRecovery
      ? table.actions
      : developmentApproval && !verificationApproval
      ? ['claim_test_work', 'get_stage_review_summary']
      : verificationApproval && !acceptanceApproval
        ? ['claim_acceptance_work', 'get_stage_review_summary']
        : table.actions;
    if (!taskNeedsRecovery && developmentApproval && !verificationApproval) {
      reasons.unshift('代码编写已通过，下一步是领取该 Task 的测试节点');
    } else if (!taskNeedsRecovery && verificationApproval && !acceptanceApproval) {
      reasons.unshift('测试已通过，下一步是领取该 Task 的验收节点');
    }
    res.json({
      taskId: task.id,
      currentStatus: task.status,
      allowedActions,
      recommendedAction: allowedActions[0] ?? null,
      reasons,
      missingConditions,
      gates: {
        claim: claimGate,
        completion: completionGate,
        workflow: {
          developmentApproved: Boolean(developmentApproval),
          verificationApproved: Boolean(verificationApproval),
          acceptanceApproved: Boolean(acceptanceApproval),
        },
        acceptance: acceptanceGate,
      },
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
    // 契约：任务显式关联只引用不可变 Baseline；设计文档下未绑定的契约仅作背景信息。
    const contractLinks = (
      await pool.query(
        `SELECT c.*, cb.id AS baseline_id, cb.contract_version_id AS baseline_revision_id,
                cb.content_hash AS baseline_content_hash, cb.status AS baseline_status,
                cv.version AS baseline_revision_number
           FROM task_contract_links l
           JOIN contracts c ON c.id = l.contract_id AND c.deleted_at IS NULL
           JOIN contract_baselines cb ON cb.id = l.baseline_id
           JOIN contract_versions cv ON cv.id = cb.contract_version_id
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
    const contractMap = new Map<
      string,
      {
        row: Record<string, unknown>;
        baseline?: { id: string; revisionId: string; revisionNumber: number; contentHash: string; status: string };
      }
    >();
    for (const c of designContracts) contractMap.set(c.id, { row: c });
    for (const c of contractLinks) {
      contractMap.set(c.id, {
        row: c,
        baseline: {
          id: c.baseline_id,
          revisionId: c.baseline_revision_id,
          revisionNumber: c.baseline_revision_number,
          contentHash: c.baseline_content_hash,
          status: c.baseline_status,
        },
      });
    }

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
      executedCommitSha: r.executed_commit_sha ?? null,
      attestationId: r.attestation_id ?? null,
      trustStatus: r.trust_status ?? 'legacy_untrusted',
    }));
    const runnerAttestations = (
      await pool.query(
        `SELECT attestation.id, attestation.job_id, attestation.runner_id,
                attestation.payload_hash, attestation.status, attestation.verified_at,
                job.job_type, job.changeset_id, job.test_case_id, job.commit_sha,
                runner.name AS runner_name, runner.status AS runner_status,
                signing_key.key_id, signing_key.fingerprint,
                ci_run.id AS ci_run_id, test_run.id AS test_run_id,
                revocation.reason AS revocation_reason, revocation.revoked_at
           FROM runner_jobs job
           JOIN runner_attestations attestation
             ON attestation.id = job.attestation_id AND attestation.job_id = job.id
           JOIN trusted_runners runner ON runner.id = attestation.runner_id
           JOIN runner_signing_keys signing_key ON signing_key.id = attestation.signing_key_id
           LEFT JOIN ci_runs ci_run ON ci_run.attestation_id = attestation.id
           LEFT JOIN test_runs test_run ON test_run.attestation_id = attestation.id
           LEFT JOIN runner_attestation_trust_revocations revocation
             ON revocation.attestation_id = attestation.id
          WHERE job.task_id = $1
          ORDER BY attestation.verified_at DESC, attestation.id`,
        [task.id],
      )
    ).rows.map((row) => ({
      id: row.id,
      jobId: row.job_id,
      jobType: row.job_type,
      status: row.status,
      trustStatus: row.revoked_at ? 'revoked' : 'verified',
      payloadHash: row.payload_hash,
      verifiedAt: row.verified_at,
      runner: { id: row.runner_id, name: row.runner_name, status: row.runner_status },
      signingKey: { keyId: row.key_id, fingerprint: row.fingerprint },
      subject: {
        taskId: task.id,
        changesetId: row.changeset_id,
        testCaseId: row.test_case_id ?? null,
        commitSha: row.commit_sha,
      },
      projections: { ciRunId: row.ci_run_id ?? null, testRunId: row.test_run_id ?? null },
      revocation: row.revoked_at
        ? { reason: row.revocation_reason, revokedAt: row.revoked_at }
        : null,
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
      ...[...contractMap.values()].map(({ row, baseline }) => ({
        entityType: 'contract', entityId: row.id as string,
        version: baseline?.revisionNumber ?? (row.version as number),
        baselineId: baseline?.id ?? null,
        contentHash: baseline?.contentHash ?? null,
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
    // 快照内容必须与 claim/refresh 同源（buildContextSnapshotJson，对象映射格式）：
    // changeset 提交校验按 {id: version} 映射读取，两种 schema 并存曾导致提交 500（R2 P0-1）。
    let contextSnapshotId: string | null = null;
    const canWriteSnapshot = !task.assignee_account_id || isAssignee(task, req.auth);
    if (canWriteSnapshot) {
      contextSnapshotId = await withTransaction(async (client) => {
        const snapshotJson = await buildContextSnapshotJson(client, task);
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
      contracts: [...contractMap.values()].map(({ row, baseline }) => toContract(row, baseline)),
      repositories: repositories.map(toRepository),
      dependencies,
      blockedBy,
      impactAreas,
      relatedTasks: relatedTasks.map(toTaskSummary),
      changesets,
      testCases,
      testRuns,
      runnerAttestations,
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
