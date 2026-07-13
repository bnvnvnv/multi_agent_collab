import { createHash } from 'node:crypto';
import type pg from 'pg';
import { assertNotSameActor, type AuthContext } from '../../common/auth.js';
import { Errors } from '../../common/errors.js';
import { writeTimeline } from '../../common/infra.js';
import { parseRepositoryPathScope } from '../../common/path-scope.js';
import { assertTransition } from '../../common/state-machine.js';
import type { Queryable } from '../../database/db.js';
import { insertIssue } from '../issue/issue.controller.js';
import { resolveConflictsForTask } from '../conflict/conflict.controller.js';
import { canonicalJson } from '../runner/runner-jobs.js';
import { evaluateTaskCompletionGate } from '../task/task-gates.js';
import { recomputeDeliveryStatus } from '../changeset/delivery-status.js';
import { openReviewRound, toReviewRound } from './review-rounds.js';

export const REQUIREMENT_WORKFLOW_STAGES = ['analysis', 'design', 'split'] as const;
export const TASK_WORKFLOW_STAGES = ['development', 'verification', 'acceptance'] as const;
export const WORKFLOW_REVIEW_STAGES = [...REQUIREMENT_WORKFLOW_STAGES, ...TASK_WORKFLOW_STAGES] as const;

export type WorkflowScopeType = 'requirement' | 'task';
export type WorkflowReviewStage = (typeof WORKFLOW_REVIEW_STAGES)[number];

export const WORKFLOW_STAGE_LABELS: Readonly<Record<WorkflowReviewStage, string>> = {
  analysis: '需求分析',
  design: '需求设计',
  split: '任务拆分',
  development: '代码编写',
  verification: '测试',
  acceptance: '验收',
};

interface Contributor {
  accountId: string | null;
  apiKeyId: string | null;
  agentId: string | null;
  sourceType: string;
  sourceId: string;
}

interface WorkflowRevisionRow extends Record<string, unknown> {
  id: string;
  project_id: string;
  scope_type: WorkflowScopeType;
  scope_id: string;
  stage: WorkflowReviewStage;
  revision_number: number;
  snapshot_json: Record<string, unknown>;
  evidence_hash: string;
  content_hash: string;
  contributor_principals_json: Contributor[];
}

interface LatestRoundRow extends WorkflowRevisionRow {
  review_round_id: string;
  review_round_number: number;
  review_status: string;
  submitted_at: string | Date;
  closed_at: string | Date | null;
}

export interface ApprovedWorkflowStage {
  scopeType: WorkflowScopeType;
  scopeId: string;
  stage: WorkflowReviewStage;
  reviewRoundId: string;
  roundNumber: number;
  revisionId: string;
  revisionNumber: number;
  evidenceHash: string;
  currentEvidenceHash: string;
  basisReviewRoundIds: string[];
}

export interface WorkflowStageGate {
  scopeType: WorkflowScopeType;
  scopeId: string;
  stage: WorkflowReviewStage;
  allowed: boolean;
  approvedReviewRoundIds: string[];
  blockers: Array<{ code: string; message: string; details?: Record<string, unknown> }>;
}

export interface WorkflowStageEvidenceGate {
  scopeType: WorkflowScopeType;
  scopeId: string;
  stage: WorkflowReviewStage;
  allowed: boolean;
  checks: Array<{ code: string; passed: boolean; details?: Record<string, unknown> }>;
  blockers: Array<{ code: string; message: string; details?: Record<string, unknown> }>;
}

export interface WorkflowStageSubmissionEvidence {
  completionSummary?: string;
  checklist?: string[];
  evidenceRefs?: Array<{ type: string; id: string; note?: string }>;
  structuredEvidence?: Record<string, unknown>;
}

const EXECUTION_WORK_TYPES: Readonly<Record<Exclude<WorkflowReviewStage, 'development'>, string>> = {
  analysis: 'analysis',
  design: 'design',
  split: 'split',
  verification: 'test',
  acceptance: 'acceptance',
};

function sha256Json(value: unknown): string {
  return `sha256:${createHash('sha256').update(canonicalJson(value)).digest('hex')}`;
}

function withStoredStageSubmission(
  currentFacts: Record<string, unknown>,
  storedSnapshot: Record<string, unknown>,
): Record<string, unknown> {
  const stageSubmission = storedSnapshot.stageSubmission;
  return stageSubmission && typeof stageSubmission === 'object' && !Array.isArray(stageSubmission)
    ? { ...currentFacts, stageSubmission }
    : currentFacts;
}

function stageAllowed(scopeType: WorkflowScopeType, stage: WorkflowReviewStage): boolean {
  return scopeType === 'requirement'
    ? (REQUIREMENT_WORKFLOW_STAGES as readonly string[]).includes(stage)
    : (TASK_WORKFLOW_STAGES as readonly string[]).includes(stage);
}

function assertScopeStage(scopeType: WorkflowScopeType, stage: WorkflowReviewStage): void {
  if (!stageAllowed(scopeType, stage)) {
    throw Errors.validation('阶段与工作流作用域不匹配', { scopeType, stage });
  }
}

async function assertWorkflowStageExecutionClaim(
  client: pg.PoolClient,
  auth: AuthContext,
  projectId: string,
  scopeType: WorkflowScopeType,
  scopeId: string,
  stage: WorkflowReviewStage,
): Promise<string | null> {
  if (stage === 'development') {
    const lease = (
      await client.query(
        `SELECT id, account_id, api_key_id, agent_id FROM task_leases
          WHERE task_id = $1 AND status = 'active' AND expires_at > now()
          FOR UPDATE`,
        [scopeId],
      )
    ).rows[0];
    if (lease && (
      lease.account_id !== auth.accountId
      || lease.api_key_id !== auth.apiKeyId
      || (lease.agent_id ?? null) !== (auth.agentId ?? null)
    )) {
      throw Errors.forbidden('当前任务的有效开发租约由其他 Principal 持有，不能代替持有人提交代码编写评审', {
        projectId, taskId: scopeId, stage, leaseId: lease.id,
      });
    }
    if (!lease && auth.agentId) {
      throw Errors.forbidden('Agent 必须持有当前任务有效且 Principal 精确匹配的开发租约后才能提交代码编写评审', {
        projectId, taskId: scopeId, stage,
      });
    }
    return null;
  }

  const workType = EXECUTION_WORK_TYPES[stage];
  const assignment = (
    await client.query(
      `SELECT id, account_id, api_key_id, agent_id FROM work_assignments
        WHERE project_id = $1 AND work_type = $2 AND work_key = $3
          AND target_type = $4 AND target_id = $5
          AND status = 'active' AND expires_at > now()
        FOR UPDATE`,
      [
        projectId,
        workType,
        `${workType}:${scopeId}`,
        scopeType,
        scopeId,
      ],
    )
  ).rows[0];
  if (assignment && (
    assignment.account_id !== auth.accountId
    || assignment.api_key_id !== auth.apiKeyId
    || (assignment.agent_id ?? null) !== (auth.agentId ?? null)
  )) {
    throw Errors.forbidden('当前阶段工作由其他 Principal 持有，不能代替持有人提交评审', {
      projectId,
      scopeType,
      scopeId,
      stage,
      workType,
      workKey: `${workType}:${scopeId}`,
      assignmentId: assignment.id,
    });
  }
  if (!assignment && auth.agentId) {
    throw Errors.forbidden('Agent 必须先领取当前阶段，且工作占用 Principal 必须精确匹配', {
      projectId, scopeType, scopeId, stage, workType, workKey: `${workType}:${scopeId}`,
    });
  }
  return assignment ? String(assignment.id) : null;
}

async function completeWorkflowStageExecutionAssignment(
  client: pg.PoolClient,
  auth: AuthContext,
  input: {
    assignmentId: string | null;
    projectId: string;
    scopeType: WorkflowScopeType;
    scopeId: string;
    scopeTitle: string;
    stage: WorkflowReviewStage;
    reviewRoundId: string;
  },
): Promise<void> {
  if (!input.assignmentId) return;
  const completed = (
    await client.query(
      `UPDATE work_assignments SET status = 'completed', updated_at = now()
        WHERE id = $1 AND status = 'active' RETURNING id, work_type`,
      [input.assignmentId],
    )
  ).rows[0];
  if (!completed) {
    throw Errors.conflict(
      'WORK_ASSIGNMENT_NOT_ACTIVE',
      '阶段工作占用已失效，不能提交评审',
      { assignmentId: input.assignmentId, stage: input.stage },
    );
  }
  await writeTimeline(client, auth, {
    projectId: input.projectId,
    eventType: 'work.completed',
    targetType: input.scopeType,
    targetId: input.scopeId,
    summary: `完成「${input.scopeTitle}」${WORKFLOW_STAGE_LABELS[input.stage]}工作并提交评审`,
    payload: {
      workType: completed.work_type,
      assignmentId: input.assignmentId,
      stage: input.stage,
      reviewRoundId: input.reviewRoundId,
      completionReason: 'workflow_stage_review_submitted',
    },
  });
}

async function loadScope(db: Queryable, scopeType: WorkflowScopeType, scopeId: string, forUpdate = false) {
  const table = scopeType === 'requirement' ? 'requirements' : 'tasks';
  const row = (
    await db.query(
      `SELECT * FROM ${table} WHERE id = $1 AND deleted_at IS NULL${forUpdate ? ' FOR UPDATE' : ''}`,
      [scopeId],
    )
  ).rows[0];
  if (!row) throw Errors.notFound(scopeType === 'requirement' ? '需求' : '任务', scopeId);
  return row;
}

async function currentNativeRevision(db: Queryable, scopeType: WorkflowScopeType, scopeId: string) {
  const mapping = scopeType === 'requirement'
    ? { target: 'requirements', revisions: 'requirement_versions', parent: 'requirement_id' }
    : { target: 'tasks', revisions: 'task_versions', parent: 'task_id' };
  const row = (
    await db.query(
      `SELECT target.id, target.version, revision.id AS revision_id,
              revision.content_hash, revision.created_by_account_id,
              revision.created_by_api_key_id, revision.created_by_agent_id
         FROM ${mapping.target} target
         JOIN ${mapping.revisions} revision
           ON revision.${mapping.parent} = target.id AND revision.version = target.version
        WHERE target.id = $1 AND target.deleted_at IS NULL`,
      [scopeId],
    )
  ).rows[0];
  if (!row) throw Errors.conflict('REVISION_NOT_FOUND', '当前不可变版本不存在', { scopeType, scopeId });
  return {
    id: row.revision_id as string,
    version: Number(row.version),
    contentHash: String(row.content_hash),
  };
}

async function requirementDesignSnapshot(db: Queryable, requirementId: string) {
  const features = (
    await db.query(
      `SELECT feature.id, feature.version, revision.id AS revision_id,
              revision.content_hash, link.acceptance_criteria_ids
         FROM requirement_features link
         JOIN features feature ON feature.id = link.feature_id AND feature.deleted_at IS NULL
         JOIN feature_versions revision ON revision.feature_id = feature.id AND revision.version = feature.version
        WHERE link.requirement_id = $1 AND link.deleted_at IS NULL ORDER BY feature.id`,
      [requirementId],
    )
  ).rows.map((row) => ({
    featureId: row.id, version: row.version,
    revisionId: row.revision_id, contentHash: row.content_hash,
    acceptanceCriteriaIds: row.acceptance_criteria_ids ?? [],
  }));
  const designs = (
    await db.query(
      `SELECT DISTINCT design.id, design.version, revision.id AS revision_id, revision.content_hash
         FROM requirement_features requirement_feature
         JOIN feature_design_docs feature_design
           ON feature_design.feature_id = requirement_feature.feature_id AND feature_design.deleted_at IS NULL
         JOIN design_docs design ON design.id = feature_design.design_doc_id AND design.deleted_at IS NULL
         JOIN design_versions revision ON revision.design_doc_id = design.id AND revision.version = design.version
        WHERE requirement_feature.requirement_id = $1 AND requirement_feature.deleted_at IS NULL
        ORDER BY design.id`,
      [requirementId],
    )
  ).rows.map((row) => ({
    designDocId: row.id, version: row.version,
    revisionId: row.revision_id, contentHash: row.content_hash,
  }));
  const contracts = (
    await db.query(
      `SELECT DISTINCT contract.id, contract.version,
              revision.id AS revision_id, revision.content_hash,
              baseline.id AS baseline_id, baseline.content_hash AS baseline_hash
         FROM requirement_features requirement_feature
         JOIN feature_design_docs feature_design
           ON feature_design.feature_id = requirement_feature.feature_id AND feature_design.deleted_at IS NULL
         JOIN contracts contract ON contract.design_doc_id = feature_design.design_doc_id AND contract.deleted_at IS NULL
         JOIN contract_versions revision ON revision.contract_id = contract.id AND revision.version = contract.version
         LEFT JOIN contract_baselines baseline ON baseline.id = contract.active_baseline_id
        WHERE requirement_feature.requirement_id = $1 AND requirement_feature.deleted_at IS NULL
        ORDER BY contract.id`,
      [requirementId],
    )
  ).rows.map((row) => ({
    contractId: row.id, version: row.version,
    revisionId: row.revision_id, contentHash: row.content_hash,
    baselineId: row.baseline_id ?? null, baselineHash: row.baseline_hash ?? null,
  }));
  return { features, designs, contracts };
}

async function requirementTaskIds(db: Queryable, requirementId: string): Promise<string[]> {
  const rows = await db.query(
    `SELECT task_id FROM task_requirements
      WHERE requirement_id = $1 AND deleted_at IS NULL
     UNION
     SELECT feature_task.task_id
       FROM requirement_features requirement_feature
       JOIN feature_tasks feature_task
         ON feature_task.feature_id = requirement_feature.feature_id AND feature_task.deleted_at IS NULL
      WHERE requirement_feature.requirement_id = $1 AND requirement_feature.deleted_at IS NULL
     ORDER BY task_id`,
    [requirementId],
  );
  return rows.rows.map((row) => String(row.task_id));
}

async function taskRequirementIds(db: Queryable, taskId: string): Promise<string[]> {
  const rows = await db.query(
    `SELECT requirement_id FROM task_requirements
      WHERE task_id = $1 AND deleted_at IS NULL
     UNION
     SELECT requirement_feature.requirement_id
       FROM feature_tasks feature_task
       JOIN requirement_features requirement_feature
         ON requirement_feature.feature_id = feature_task.feature_id
        AND requirement_feature.deleted_at IS NULL
      WHERE feature_task.task_id = $1 AND feature_task.deleted_at IS NULL
     ORDER BY requirement_id`,
    [taskId],
  );
  return rows.rows.map((row) => String(row.requirement_id));
}

async function requirementSplitSnapshot(db: Queryable, requirementId: string) {
  const taskIds = await requirementTaskIds(db, requirementId);
  const tasks = taskIds.length === 0 ? [] : (
    await db.query(
      `SELECT task.id, task.version, task.goal, task.boundary_json,
              task.completion_criteria, task.test_requirements_json, task.deliverables_json,
              revision.id AS revision_id, revision.content_hash
         FROM tasks task
         JOIN task_versions revision ON revision.task_id = task.id AND revision.version = task.version
        WHERE task.id = ANY($1::uuid[]) AND task.deleted_at IS NULL ORDER BY task.id`,
      [taskIds],
    )
  ).rows.map((row) => ({
    taskId: row.id, version: row.version, revisionId: row.revision_id,
    contentHash: row.content_hash, goal: row.goal, boundary: row.boundary_json,
    completionCriteria: row.completion_criteria, testRequirements: row.test_requirements_json,
    deliverables: row.deliverables_json,
  }));
  const featureCoverage = (
    await db.query(
      `SELECT feature.id AS feature_id, requirement_feature.acceptance_criteria_ids,
              COALESCE(array_agg(feature_task.task_id ORDER BY feature_task.task_id)
                FILTER (WHERE feature_task.task_id IS NOT NULL), ARRAY[]::uuid[]) AS task_ids
         FROM requirement_features requirement_feature
         JOIN features feature ON feature.id = requirement_feature.feature_id AND feature.deleted_at IS NULL
         LEFT JOIN feature_tasks feature_task
           ON feature_task.feature_id = feature.id AND feature_task.deleted_at IS NULL
        WHERE requirement_feature.requirement_id = $1 AND requirement_feature.deleted_at IS NULL
        GROUP BY feature.id, requirement_feature.acceptance_criteria_ids ORDER BY feature.id`,
      [requirementId],
    )
  ).rows.map((row) => ({
    featureId: row.feature_id,
    acceptanceCriteriaIds: row.acceptance_criteria_ids ?? [],
    taskIds: row.task_ids ?? [],
  }));
  const impactAreas = taskIds.length === 0 ? [] : (
    await db.query(
      `SELECT task_id, area_type, area_key, change_type, description
         FROM impact_areas WHERE task_id = ANY($1::uuid[])
        ORDER BY task_id, area_type, area_key, change_type`,
      [taskIds],
    )
  ).rows;
  const dependencies = taskIds.length === 0 ? [] : (
    await db.query(
      `SELECT source_task_id, target_task_id, relation_type, description
         FROM task_dependencies WHERE source_task_id = ANY($1::uuid[])
        ORDER BY source_task_id, target_task_id, relation_type`,
      [taskIds],
    )
  ).rows;
  const contractLinks = taskIds.length === 0 ? [] : (
    await db.query(
      `SELECT task_id, contract_id, baseline_id, relation_type
         FROM task_contract_links WHERE task_id = ANY($1::uuid[]) AND deleted_at IS NULL
        ORDER BY task_id, contract_id, relation_type`,
      [taskIds],
    )
  ).rows;
  return { featureCoverage, tasks, impactAreas, dependencies, contractLinks };
}

async function activeChangesetEvidence(db: Queryable, taskId: string) {
  const row = (
    await db.query(
      `SELECT changeset.id, changeset.context_snapshot_id,
              verification.id AS git_verification_id, verification.status AS git_status,
              verification.head_commit_sha, verification.tree_sha, verification.diff_hash,
              project.ci_required, ci.id AS ci_run_id, ci.status AS ci_status, ci.trust_status AS ci_trust_status
         FROM changesets changeset
         JOIN tasks task ON task.id = changeset.task_id
         JOIN projects project ON project.id = task.project_id
         LEFT JOIN git_verifications verification ON verification.id = changeset.git_verification_id
         LEFT JOIN LATERAL (
           SELECT candidate.id, candidate.status, candidate.trust_status
             FROM ci_runs candidate WHERE candidate.changeset_id = changeset.id
            ORDER BY candidate.created_at DESC, candidate.id DESC LIMIT 1
         ) ci ON true
        WHERE changeset.task_id = $1 AND changeset.status <> 'superseded'
        ORDER BY changeset.submitted_at DESC, changeset.id DESC LIMIT 1`,
      [taskId],
    )
  ).rows[0];
  return row ? {
    changesetId: row.id,
    contextSnapshotId: row.context_snapshot_id,
    gitVerification: {
      id: row.git_verification_id ?? null, status: row.git_status ?? null,
      headCommitSha: row.head_commit_sha ?? null, treeSha: row.tree_sha ?? null, diffHash: row.diff_hash ?? null,
    },
    ci: {
      required: row.ci_required === true, runId: row.ci_run_id ?? null,
      status: row.ci_status ?? null, trustStatus: row.ci_trust_status ?? null,
    },
  } : null;
}

async function taskVerificationSnapshot(db: Queryable, taskId: string, changeset: Awaited<ReturnType<typeof activeChangesetEvidence>>) {
  const cases = (
    await db.query(
      `SELECT test_case.id, test_case.title, test_case.status, test_case.priority,
              test_case.acceptance_criteria_id, test_case.execution_spec,
              latest.id AS latest_run_id, latest.status AS latest_status,
              latest.executed_commit_sha, latest.trust_status, latest.attestation_id
         FROM test_cases test_case
         LEFT JOIN LATERAL (
           SELECT run.* FROM test_runs run
            WHERE run.test_case_id = test_case.id
              AND run.changeset_id IS NOT DISTINCT FROM $2::uuid
            ORDER BY run.executed_at DESC, run.id DESC LIMIT 1
         ) latest ON true
        WHERE test_case.task_id = $1 AND test_case.is_required AND test_case.status = 'active'
        ORDER BY test_case.id`,
      [taskId, changeset?.changesetId ?? null],
    )
  ).rows.map((row) => ({
    testCaseId: row.id, title: row.title, status: row.status, priority: row.priority,
    acceptanceCriteriaId: row.acceptance_criteria_id ?? null,
    executionSpec: row.execution_spec ?? null,
    latestRun: row.latest_run_id ? {
      id: row.latest_run_id, status: row.latest_status,
      executedCommitSha: row.executed_commit_sha ?? null,
      trustStatus: row.trust_status, attestationId: row.attestation_id ?? null,
    } : null,
  }));
  return { requiredTests: cases };
}

async function normalizedAcceptanceCompletionGate(db: Queryable, taskId: string) {
  const gate = await evaluateTaskCompletionGate(db as pg.Pool | pg.PoolClient, taskId);
  const ownRejectionIssueIds = new Set((await db.query(
    `SELECT issue.id
       FROM issues issue
       JOIN reviews source_review
         ON issue.source_type = 'review' AND source_review.id = issue.source_id
      WHERE issue.status IN ('open','fixing')
        AND source_review.target_type = 'task' AND source_review.target_id = $1
        AND source_review.target_stage = 'acceptance'
        AND source_review.status IN ('changes_requested','rejected')`,
    [taskId],
  )).rows.map((row) => String(row.id)));
  const checks = gate.checks.map((check) => {
    if (check.code !== 'critical_high_issues_closed') return check;
    const details = check.details ?? {};
    const issues = Array.isArray(details.issues)
      ? (details.issues as Array<Record<string, unknown>>)
      : [];
    const remainingIssues = issues.filter((issue) => !ownRejectionIssueIds.has(String(issue.issueId)));
    return {
      ...check,
      passed: remainingIssues.length === 0,
      details: { issues: remainingIssues },
    };
  });
  const missingConditions = checks.filter((check) => !check.passed).map((check) => check.code);
  return { passed: missingConditions.length === 0, checks, missingConditions };
}

export async function buildWorkflowStageSnapshot(
  db: Queryable,
  scopeType: WorkflowScopeType,
  scopeId: string,
  stage: WorkflowReviewStage,
): Promise<Record<string, unknown>> {
  assertScopeStage(scopeType, stage);
  const nativeRevision = await currentNativeRevision(db, scopeType, scopeId);
  const common = { scopeType, scopeId, stage, nativeRevision };
  if (scopeType === 'requirement') {
    if (stage === 'analysis') return common;
    if (stage === 'design') return { ...common, ...(await requirementDesignSnapshot(db, scopeId)) };
    return { ...common, ...(await requirementSplitSnapshot(db, scopeId)) };
  }
  const currentChangeset = await activeChangesetEvidence(db, scopeId);
  if (stage === 'development') return { ...common, currentChangeset };
  const verification = await taskVerificationSnapshot(db, scopeId, currentChangeset);
  if (stage === 'verification') return { ...common, currentChangeset, ...verification };
  return {
    ...common,
    currentChangeset,
    ...verification,
    completionGate: await normalizedAcceptanceCompletionGate(db, scopeId),
  };
}

function objectArray(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value)
    ? value.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object' && !Array.isArray(item))
    : [];
}

function objectValue(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

const EVIDENCE_MESSAGES: Readonly<Record<string, string>> = {
  immutable_revision_present: '当前不可变版本不存在',
  features_present: '方案必须至少覆盖一个功能点',
  feature_acceptance_criteria_present: '每个功能点必须具备非空验收标准',
  designs_frozen: '每个功能点必须至少关联一个冻结的设计文档',
  contracts_frozen_with_active_baseline: '每个功能点必须至少关联一个冻结且绑定 active baseline 的契约',
  tasks_present: '任务拆分必须至少产生一个开发任务',
  feature_coverage_complete: '每个功能点必须由至少一个开发任务覆盖',
  task_contracts_complete: '每个任务必须具备不可变版本、Feature 覆盖、goal、boundary、完成标准、测试要求、可写 path 影响范围和契约基线',
  current_changeset_present: '任务必须存在当前 ChangeSet',
  git_verification_passed: '当前 ChangeSet 必须通过可信 Git 验证',
  ci_passed: '项目要求 CI 时当前 ChangeSet 必须通过可信 CI',
  required_tests_present: '当前任务必须至少有一个 required TestCase',
  required_tests_passed: '当前 ChangeSet 上所有 required TestCase 必须通过',
  machine_tests_trusted: '机器可执行用例必须具备可信执行证据',
  completion_gate_passed: '任务完整完成门禁尚未通过',
};

export async function evaluateWorkflowStageEvidenceGate(
  db: Queryable,
  scopeType: WorkflowScopeType,
  scopeId: string,
  stage: WorkflowReviewStage,
  suppliedSnapshot?: Record<string, unknown>,
): Promise<WorkflowStageEvidenceGate> {
  assertScopeStage(scopeType, stage);
  const snapshot = suppliedSnapshot ?? await buildWorkflowStageSnapshot(db, scopeType, scopeId, stage);
  const checks: WorkflowStageEvidenceGate['checks'] = [];
  checks.push({ code: 'immutable_revision_present', passed: Boolean(objectValue(snapshot.nativeRevision).id) });
  if (scopeType === 'requirement' && stage === 'design') {
    const featureReadiness = (await db.query(
      `SELECT feature.id AS feature_id, requirement_feature.acceptance_criteria_ids,
              EXISTS (
                SELECT 1 FROM feature_design_docs feature_design
                JOIN design_docs design
                  ON design.id = feature_design.design_doc_id AND design.deleted_at IS NULL
               WHERE feature_design.feature_id = feature.id AND feature_design.deleted_at IS NULL
                 AND design.status = 'frozen'
              ) AS has_frozen_design,
              EXISTS (
                SELECT 1 FROM feature_design_docs feature_design
                JOIN design_docs design
                  ON design.id = feature_design.design_doc_id AND design.deleted_at IS NULL
                JOIN contracts contract
                  ON contract.design_doc_id = design.id AND contract.deleted_at IS NULL
                JOIN contract_baselines baseline ON baseline.id = contract.active_baseline_id
               WHERE feature_design.feature_id = feature.id AND feature_design.deleted_at IS NULL
                 AND design.status = 'frozen' AND contract.status = 'frozen'
                 AND baseline.status = 'active'
              ) AS has_frozen_contract
         FROM requirement_features requirement_feature
         JOIN features feature
           ON feature.id = requirement_feature.feature_id AND feature.deleted_at IS NULL
        WHERE requirement_feature.requirement_id = $1 AND requirement_feature.deleted_at IS NULL
        ORDER BY feature.id`,
      [scopeId],
    )).rows;
    const missingAcceptanceCriteriaFeatureIds = featureReadiness
      .filter((feature) => !Array.isArray(feature.acceptance_criteria_ids)
        || feature.acceptance_criteria_ids.every(
          (criterion: unknown) => typeof criterion !== 'string' || criterion.trim().length === 0,
        ))
      .map((feature) => String(feature.feature_id));
    const missingFrozenDesignFeatureIds = featureReadiness
      .filter((feature) => feature.has_frozen_design !== true)
      .map((feature) => String(feature.feature_id));
    const missingFrozenContractFeatureIds = featureReadiness
      .filter((feature) => feature.has_frozen_contract !== true)
      .map((feature) => String(feature.feature_id));
    checks.push(
      {
        code: 'features_present',
        passed: featureReadiness.length > 0,
        details: { count: featureReadiness.length },
      },
      {
        code: 'feature_acceptance_criteria_present',
        passed: featureReadiness.length > 0 && missingAcceptanceCriteriaFeatureIds.length === 0,
        details: { missingFeatureIds: missingAcceptanceCriteriaFeatureIds },
      },
      {
        code: 'designs_frozen',
        passed: featureReadiness.length > 0 && missingFrozenDesignFeatureIds.length === 0,
        details: { missingFeatureIds: missingFrozenDesignFeatureIds },
      },
      {
        code: 'contracts_frozen_with_active_baseline',
        passed: featureReadiness.length > 0 && missingFrozenContractFeatureIds.length === 0,
        details: { missingFeatureIds: missingFrozenContractFeatureIds },
      },
    );
  } else if (scopeType === 'requirement' && stage === 'split') {
    const tasks = objectArray(snapshot.tasks);
    const coverage = objectArray(snapshot.featureCoverage);
    const impactAreas = objectArray(snapshot.impactAreas);
    const contractLinks = objectArray(snapshot.contractLinks);
    const incompleteTasks = tasks.filter((task) => {
      const boundary = objectValue(task.boundary);
      const taskImpactAreas = impactAreas.filter((area) => area.task_id === task.taskId);
      const hasWritablePath = taskImpactAreas.some((area) => (
        area.area_type === 'path'
        && area.change_type !== 'read'
        && typeof area.area_key === 'string'
        && parseRepositoryPathScope(area.area_key)
      ));
      const hasFeatureCoverage = coverage.some(
        (feature) => Array.isArray(feature.taskIds) && feature.taskIds.includes(task.taskId),
      );
      return typeof task.goal !== 'string' || task.goal.trim().length === 0
        || !Array.isArray(boundary.inScope) || boundary.inScope.length === 0
        || !Array.isArray(task.completionCriteria) || task.completionCriteria.length === 0
        || !Array.isArray(task.testRequirements) || task.testRequirements.length === 0
        || !task.revisionId || !task.contentHash
        || !hasFeatureCoverage
        || taskImpactAreas.length === 0
        || !hasWritablePath
        || !contractLinks.some((link) => link.task_id === task.taskId && link.baseline_id != null);
    }).map((task) => task.taskId);
    const uncovered = coverage.filter((feature) => !Array.isArray(feature.taskIds) || feature.taskIds.length === 0)
      .map((feature) => feature.featureId);
    checks.push(
      { code: 'tasks_present', passed: tasks.length > 0, details: { count: tasks.length } },
      { code: 'feature_coverage_complete', passed: coverage.length > 0 && uncovered.length === 0, details: { uncoveredFeatureIds: uncovered } },
      { code: 'task_contracts_complete', passed: tasks.length > 0 && incompleteTasks.length === 0, details: { incompleteTaskIds: incompleteTasks } },
    );
  } else if (scopeType === 'task' && stage === 'development') {
    const changeset = objectValue(snapshot.currentChangeset);
    const git = objectValue(changeset.gitVerification);
    const ci = objectValue(changeset.ci);
    checks.push(
      { code: 'current_changeset_present', passed: Boolean(changeset.changesetId) },
      {
        code: 'git_verification_passed',
        passed: git.status === 'verified' && Boolean(git.headCommitSha && git.treeSha && git.diffHash),
        details: { gitVerificationId: git.id ?? null, status: git.status ?? null },
      },
      {
        code: 'ci_passed',
        passed: ci.required !== true || (ci.status === 'passed' && ci.trustStatus === 'verified'),
        details: { required: ci.required === true, ciRunId: ci.runId ?? null, status: ci.status ?? null },
      },
    );
  } else if (scopeType === 'task' && stage === 'verification') {
    const changeset = objectValue(snapshot.currentChangeset);
    const cases = objectArray(snapshot.requiredTests);
    const failed = cases.filter((testCase) => objectValue(testCase.latestRun).status !== 'passed')
      .map((testCase) => testCase.testCaseId);
    const untrusted = cases.filter((testCase) => {
      if (!testCase.executionSpec) return false;
      const run = objectValue(testCase.latestRun);
      return run.status !== 'passed' || run.trustStatus !== 'verified' || !run.executedCommitSha || !run.attestationId;
    }).map((testCase) => testCase.testCaseId);
    checks.push(
      { code: 'current_changeset_present', passed: Boolean(changeset.changesetId) },
      { code: 'required_tests_present', passed: cases.length > 0, details: { count: cases.length } },
      { code: 'required_tests_passed', passed: cases.length > 0 && failed.length === 0, details: { failedTestCaseIds: failed } },
      { code: 'machine_tests_trusted', passed: untrusted.length === 0, details: { untrustedTestCaseIds: untrusted } },
    );
  } else if (scopeType === 'task' && stage === 'acceptance') {
    const completion = objectValue(snapshot.completionGate);
    checks.push({
      code: 'completion_gate_passed',
      passed: completion.passed === true,
      details: { missingConditions: Array.isArray(completion.missingConditions) ? completion.missingConditions : [] },
    });
  }
  const blockers = checks.filter((check) => !check.passed).map((check) => ({
    code: check.code,
    message: EVIDENCE_MESSAGES[check.code] ?? check.code,
    ...(check.details ? { details: check.details } : {}),
  }));
  return { scopeType, scopeId, stage, allowed: blockers.length === 0, checks, blockers };
}

async function contributorRows(
  db: Queryable,
  scopeType: WorkflowScopeType,
  scopeId: string,
  stage: WorkflowReviewStage,
): Promise<Array<Record<string, unknown>>> {
  const rows: Array<Record<string, unknown>> = [];
  const append = async (sql: string) => rows.push(...(await db.query(sql, [scopeId])).rows);
  if (scopeType === 'requirement') {
    await append(
      `SELECT revision.created_by_account_id AS account_id, revision.created_by_api_key_id AS api_key_id,
              revision.created_by_agent_id AS agent_id, 'requirement_revision' AS source_type, revision.id AS source_id
         FROM requirements target JOIN requirement_versions revision
           ON revision.requirement_id = target.id AND revision.version = target.version WHERE target.id = $1`,
    );
    if (stage === 'design' || stage === 'split') {
      await append(
        `SELECT revision.created_by_account_id AS account_id, revision.created_by_api_key_id AS api_key_id,
                revision.created_by_agent_id AS agent_id, 'feature_revision' AS source_type, revision.id AS source_id
           FROM requirement_features link JOIN features feature ON feature.id = link.feature_id
           JOIN feature_versions revision ON revision.feature_id = feature.id AND revision.version = feature.version
          WHERE link.requirement_id = $1 AND link.deleted_at IS NULL
         UNION ALL
         SELECT revision.created_by_account_id, revision.created_by_api_key_id, revision.created_by_agent_id,
                'design_revision', revision.id
           FROM requirement_features requirement_feature
           JOIN feature_design_docs feature_design ON feature_design.feature_id = requirement_feature.feature_id
           JOIN design_docs design ON design.id = feature_design.design_doc_id
           JOIN design_versions revision ON revision.design_doc_id = design.id AND revision.version = design.version
          WHERE requirement_feature.requirement_id = $1 AND requirement_feature.deleted_at IS NULL
            AND feature_design.deleted_at IS NULL
         UNION ALL
         SELECT revision.created_by_account_id, revision.created_by_api_key_id, revision.created_by_agent_id,
                'contract_revision', revision.id
           FROM requirement_features requirement_feature
           JOIN feature_design_docs feature_design ON feature_design.feature_id = requirement_feature.feature_id
           JOIN contracts contract ON contract.design_doc_id = feature_design.design_doc_id
           JOIN contract_versions revision ON revision.contract_id = contract.id AND revision.version = contract.version
          WHERE requirement_feature.requirement_id = $1 AND requirement_feature.deleted_at IS NULL
            AND feature_design.deleted_at IS NULL AND contract.deleted_at IS NULL
         UNION ALL
         SELECT baseline.frozen_by_account_id, baseline.frozen_by_api_key_id, baseline.frozen_by_agent_id,
                'contract_baseline', baseline.id
           FROM requirement_features requirement_feature
           JOIN feature_design_docs feature_design ON feature_design.feature_id = requirement_feature.feature_id
           JOIN contracts contract ON contract.design_doc_id = feature_design.design_doc_id
           JOIN contract_baselines baseline ON baseline.id = contract.active_baseline_id
          WHERE requirement_feature.requirement_id = $1 AND requirement_feature.deleted_at IS NULL
            AND feature_design.deleted_at IS NULL AND contract.deleted_at IS NULL`,
      );
    }
    if (stage === 'split') {
      const taskIds = await requirementTaskIds(db, scopeId);
      if (taskIds.length > 0) {
        rows.push(...(
          await db.query(
            `SELECT revision.created_by_account_id AS account_id, revision.created_by_api_key_id AS api_key_id,
                    revision.created_by_agent_id AS agent_id, 'task_revision' AS source_type, revision.id AS source_id
               FROM tasks task JOIN task_versions revision
                 ON revision.task_id = task.id AND revision.version = task.version
              WHERE task.id = ANY($1::uuid[])`,
            [taskIds],
          )
        ).rows);
      }
    }
  } else {
    await append(
      `SELECT revision.created_by_account_id AS account_id, revision.created_by_api_key_id AS api_key_id,
              revision.created_by_agent_id AS agent_id, 'task_revision' AS source_type, revision.id AS source_id
         FROM tasks task JOIN task_versions revision
           ON revision.task_id = task.id AND revision.version = task.version WHERE task.id = $1
       UNION ALL
       SELECT changeset.submitted_by_account_id, changeset.submitted_by_api_key_id,
              changeset.submitted_by_agent_id, 'changeset', changeset.id
         FROM changesets changeset WHERE changeset.id = (
           SELECT candidate.id FROM changesets candidate WHERE candidate.task_id = $1
             AND candidate.status <> 'superseded'
           ORDER BY candidate.submitted_at DESC, candidate.id DESC LIMIT 1
         )
       UNION ALL
       SELECT verification.verified_by_account_id, verification.verified_by_api_key_id,
              verification.verified_by_agent_id, 'git_verification', verification.id
         FROM changesets changeset JOIN git_verifications verification
           ON verification.id = changeset.git_verification_id
        WHERE changeset.id = (
          SELECT candidate.id FROM changesets candidate WHERE candidate.task_id = $1
            AND candidate.status <> 'superseded'
          ORDER BY candidate.submitted_at DESC, candidate.id DESC LIMIT 1
        )
       `,
    );
    if (stage === 'verification' || stage === 'acceptance') {
      await append(
        `SELECT test_case.created_by_account_id AS account_id, test_case.created_by_api_key_id AS api_key_id,
                test_case.created_by_agent_id AS agent_id, 'test_case' AS source_type, test_case.id AS source_id
           FROM test_cases test_case WHERE test_case.task_id = $1
             AND test_case.is_required AND test_case.status = 'active'
         UNION ALL
         SELECT run.executed_by_account_id, run.executed_by_api_key_id, run.executed_by_agent_id,
                'test_run', run.id
           FROM test_cases test_case JOIN LATERAL (
             SELECT candidate.* FROM test_runs candidate
              WHERE candidate.test_case_id = test_case.id
              ORDER BY candidate.executed_at DESC, candidate.id DESC LIMIT 1
           ) run ON true
          WHERE test_case.task_id = $1 AND test_case.is_required AND test_case.status = 'active'`,
      );
    }
  }
  return rows;
}

export async function buildWorkflowStageContributors(
  db: Queryable,
  scopeType: WorkflowScopeType,
  scopeId: string,
  stage: WorkflowReviewStage,
): Promise<Contributor[]> {
  const contributors = (await contributorRows(db, scopeType, scopeId, stage))
    .filter((row) => row.account_id != null || row.api_key_id != null || row.agent_id != null)
    .map((row) => ({
      accountId: (row.account_id as string | null) ?? null,
      apiKeyId: (row.api_key_id as string | null) ?? null,
      agentId: (row.agent_id as string | null) ?? null,
      sourceType: String(row.source_type),
      sourceId: String(row.source_id),
    }));
  return [...new Map(contributors.map((value) => [
    `${value.accountId}:${value.apiKeyId}:${value.agentId}:${value.sourceType}:${value.sourceId}`,
    value,
  ])).values()].sort((left, right) => left.sourceType.localeCompare(right.sourceType) || left.sourceId.localeCompare(right.sourceId));
}

async function latestNativeAnalysisRound(db: Queryable, requirementId: string) {
  return (
    await db.query(
      `SELECT round.*, revision.content_hash
         FROM review_rounds round
         JOIN requirement_versions revision ON revision.id = round.revision_id
        WHERE round.target_type = 'requirement' AND round.target_id = $1 AND round.target_stage IS NULL
        ORDER BY round.round_number DESC LIMIT 1`,
      [requirementId],
    )
  ).rows[0] ?? null;
}

async function latestWorkflowRound(
  db: Queryable,
  scopeType: WorkflowScopeType,
  scopeId: string,
  stage: WorkflowReviewStage,
): Promise<LatestRoundRow | null> {
  const row = (
    await db.query(
      `SELECT revision.*, round.id AS review_round_id, round.round_number AS review_round_number,
              round.status AS review_status, round.submitted_at, round.closed_at
         FROM review_rounds round
         JOIN workflow_stage_revisions revision ON revision.id = round.revision_id
        WHERE round.target_type = $1 AND round.target_id = $2 AND round.target_stage = $3
        ORDER BY round.round_number DESC LIMIT 1`,
      [scopeType, scopeId, stage],
    )
  ).rows[0];
  return (row as LatestRoundRow | undefined) ?? null;
}

async function revisionBases(db: Queryable, revisionId: string): Promise<string[]> {
  return (
    await db.query(
      `SELECT basis_review_round_id FROM workflow_stage_revision_bases
        WHERE revision_id = $1 ORDER BY ordinal`,
      [revisionId],
    )
  ).rows.map((row) => String(row.basis_review_round_id));
}

async function predecessorApprovals(
  db: Queryable,
  scopeType: WorkflowScopeType,
  scopeId: string,
  stage: WorkflowReviewStage,
): Promise<{ approvals: ApprovedWorkflowStage[]; blockers: WorkflowStageGate['blockers'] }> {
  if (scopeType === 'requirement' && stage === 'analysis') return { approvals: [], blockers: [] };
  const targets: Array<{ scopeType: WorkflowScopeType; scopeId: string; stage: WorkflowReviewStage }> = [];
  if (scopeType === 'requirement') {
    targets.push({ scopeType, scopeId, stage: stage === 'design' ? 'analysis' : 'design' });
  } else if (stage === 'development') {
    const requirementIds = await taskRequirementIds(db, scopeId);
    if (requirementIds.length === 0) {
      return { approvals: [], blockers: [{ code: 'TASK_REQUIREMENT_MISSING', message: '任务没有关联需求' }] };
    }
    targets.push(...requirementIds.map((requirementId) => ({
      scopeType: 'requirement' as const, scopeId: requirementId, stage: 'split' as const,
    })));
  } else {
    targets.push({ scopeType, scopeId, stage: stage === 'verification' ? 'development' : 'verification' });
  }
  const approvals: ApprovedWorkflowStage[] = [];
  const blockers: WorkflowStageGate['blockers'] = [];
  for (const target of targets) {
    const approval = await latestApprovedWorkflowStage(db, target.scopeType, target.scopeId, target.stage);
    if (approval) approvals.push(approval);
    else blockers.push({
      code: 'WORKFLOW_PREDECESSOR_NOT_APPROVED',
      message: `${WORKFLOW_STAGE_LABELS[target.stage]}没有当前有效批准`,
      details: target,
    });
  }
  return { approvals, blockers };
}

export async function evaluateWorkflowStageEntryGate(
  db: Queryable,
  scopeType: WorkflowScopeType,
  scopeId: string,
  stage: WorkflowReviewStage,
): Promise<WorkflowStageGate> {
  assertScopeStage(scopeType, stage);
  await loadScope(db, scopeType, scopeId);
  const predecessor = await predecessorApprovals(db, scopeType, scopeId, stage);
  return {
    scopeType,
    scopeId,
    stage,
    allowed: predecessor.blockers.length === 0,
    approvedReviewRoundIds: predecessor.approvals.map((approval) => approval.reviewRoundId).sort(),
    blockers: predecessor.blockers,
  };
}

export async function latestApprovedWorkflowStage(
  db: Queryable,
  scopeType: WorkflowScopeType,
  scopeId: string,
  stage: WorkflowReviewStage,
): Promise<ApprovedWorkflowStage | null> {
  assertScopeStage(scopeType, stage);
  if (scopeType === 'requirement' && stage === 'analysis') {
    // Queryable can be a PoolClient inside a decision transaction; pg clients execute serially.
    const scope = await loadScope(db, scopeType, scopeId);
    const revision = await currentNativeRevision(db, scopeType, scopeId);
    const round = await latestNativeAnalysisRound(db, scopeId);
    if (!round || round.status !== 'approved' || Number(round.revision_number) !== Number(scope.version)
      || String(round.revision_id) !== revision.id) return null;
    return {
      scopeType, scopeId, stage, reviewRoundId: String(round.id), roundNumber: Number(round.round_number),
      revisionId: revision.id, revisionNumber: revision.version,
      evidenceHash: revision.contentHash, currentEvidenceHash: revision.contentHash, basisReviewRoundIds: [],
    };
  }
  const latest = await latestWorkflowRound(db, scopeType, scopeId, stage);
  if (!latest || latest.review_status !== 'approved') return null;
  const gate = await evaluateWorkflowStageEntryGate(db, scopeType, scopeId, stage);
  if (!gate.allowed) return null;
  const bases = (await revisionBases(db, latest.id)).sort();
  if (JSON.stringify(bases) !== JSON.stringify([...gate.approvedReviewRoundIds].sort())) return null;
  const currentSnapshot = await buildWorkflowStageSnapshot(db, scopeType, scopeId, stage);
  const currentEvidenceHash = sha256Json(withStoredStageSubmission(
    currentSnapshot,
    latest.snapshot_json,
  ));
  if (currentEvidenceHash !== latest.evidence_hash) return null;
  const evidenceGate = await evaluateWorkflowStageEvidenceGate(
    db,
    scopeType,
    scopeId,
    stage,
    currentSnapshot,
  );
  if (!evidenceGate.allowed) return null;
  return {
    scopeType, scopeId, stage,
    reviewRoundId: latest.review_round_id,
    roundNumber: Number(latest.review_round_number),
    revisionId: latest.id,
    revisionNumber: Number(latest.revision_number),
    evidenceHash: latest.evidence_hash,
    currentEvidenceHash,
    basisReviewRoundIds: bases,
  };
}

export async function getWorkflowStageReviewSummary(
  db: Queryable,
  scopeType: WorkflowScopeType,
  scopeId: string,
  stage: WorkflowReviewStage,
) {
  assertScopeStage(scopeType, stage);
  const approved = await latestApprovedWorkflowStage(db, scopeType, scopeId, stage);
  if (scopeType === 'requirement' && stage === 'analysis') {
    const latest = await latestNativeAnalysisRound(db, scopeId);
    const count = await db.query(`SELECT count(*)::int AS n FROM review_rounds
      WHERE target_type = 'requirement' AND target_id = $1 AND target_stage IS NULL`, [scopeId]);
    return {
      rounds: Number(count.rows[0].n), latestReviewRoundId: latest?.id ?? null,
      latestRound: latest ? Number(latest.round_number) : null, latestStatus: latest?.status ?? null,
      revisionId: latest?.revision_id ?? null, revisionNumber: latest ? Number(latest.revision_number) : null,
      evidenceHash: latest?.content_hash ?? null, contentHash: latest?.content_hash ?? null,
      basisReviewRoundIds: [], submittedAt: latest?.submitted_at ?? null, closedAt: latest?.closed_at ?? null,
      isCurrent: Boolean(approved), effectiveStatus: latest?.status === 'approved' && !approved ? 'stale' : latest?.status ?? null,
    };
  }
  const latest = await latestWorkflowRound(db, scopeType, scopeId, stage);
  const count = await db.query(`SELECT count(*)::int AS n FROM review_rounds
    WHERE target_type = $1 AND target_id = $2 AND target_stage = $3`, [scopeType, scopeId, stage]);
  const bases = latest ? await revisionBases(db, latest.id) : [];
  return {
    rounds: Number(count.rows[0].n), latestReviewRoundId: latest?.review_round_id ?? null,
    latestRound: latest ? Number(latest.review_round_number) : null, latestStatus: latest?.review_status ?? null,
    revisionId: latest?.id ?? null, revisionNumber: latest ? Number(latest.revision_number) : null,
    evidenceHash: latest?.evidence_hash ?? null, contentHash: latest?.content_hash ?? null,
    basisReviewRoundIds: bases, submittedAt: latest?.submitted_at ?? null, closedAt: latest?.closed_at ?? null,
    isCurrent: Boolean(approved),
    effectiveStatus: latest?.review_status === 'approved' && !approved ? 'stale' : latest?.review_status ?? null,
  };
}

export async function submitWorkflowStageReview(
  client: pg.PoolClient,
  auth: AuthContext,
  scopeType: WorkflowScopeType,
  scopeId: string,
  stage: WorkflowReviewStage,
  stageSubmission: WorkflowStageSubmissionEvidence = {},
) {
  assertScopeStage(scopeType, stage);
  const scope = await loadScope(client, scopeType, scopeId, true);
  if (scope.status === 'done' || scope.status === 'archived') {
    throw Errors.invalidState('已完成或已归档对象不能重新提交阶段评审；必须先显式 reopen', {
      scopeType,
      scopeId,
      stage,
      currentStatus: scope.status,
    });
  }
  const currentApproval = await latestApprovedWorkflowStage(client, scopeType, scopeId, stage);
  if (currentApproval) {
    throw Errors.conflict('WORKFLOW_STAGE_ALREADY_APPROVED', '阶段已经通过当前有效评审，不能重复提交', {
      scopeType,
      scopeId,
      stage,
      reviewRoundId: currentApproval.reviewRoundId,
      revisionId: currentApproval.revisionId,
      revisionNumber: currentApproval.revisionNumber,
    });
  }
  const executionAssignmentId = await assertWorkflowStageExecutionClaim(
    client,
    auth,
    String(scope.project_id),
    scopeType,
    scopeId,
    stage,
  );
  const facts = await buildWorkflowStageSnapshot(client, scopeType, scopeId, stage);
  const evidenceGate = await evaluateWorkflowStageEvidenceGate(client, scopeType, scopeId, stage, facts);
  if (!evidenceGate.allowed) {
    throw Errors.conflict(
      'WORKFLOW_STAGE_EVIDENCE_INCOMPLETE',
      '本阶段事实证据尚不满足评审条件',
      evidenceGate as unknown as Record<string, unknown>,
    );
  }
  if (scopeType === 'requirement' && stage === 'analysis') {
    if (Object.keys(stageSubmission).length > 0) {
      throw Errors.validation('需求分析完成说明必须写入 Requirement 当前版本后再提交评审');
    }
    const next = assertTransition('requirement', String(scope.status), 'submit_review');
    const reviewRound = await openReviewRound(client, auth, {
      projectId: String(scope.project_id), targetType: 'requirement', targetId: scopeId,
      revisionNumber: Number(scope.version),
    });
    await client.query(
      `UPDATE requirements SET status = $2, updated_by_account_id = $3, updated_by_api_key_id = $4,
          updated_by_agent_id = $5, updated_at = now() WHERE id = $1`,
      [scopeId, next, auth.accountId, auth.apiKeyId, auth.agentId],
    );
    await writeTimeline(client, auth, {
      projectId: String(scope.project_id), eventType: 'requirement.submitted_for_review',
      targetType: 'requirement', targetId: scopeId,
      summary: `需求「${String(scope.title)}」提交需求分析评审`,
      payload: { stage, reviewRoundId: reviewRound.id, revisionId: reviewRound.revision_id },
    });
    await completeWorkflowStageExecutionAssignment(client, auth, {
      assignmentId: executionAssignmentId,
      projectId: String(scope.project_id),
      scopeType,
      scopeId,
      scopeTitle: String(scope.title),
      stage,
      reviewRoundId: String(reviewRound.id),
    });
    return { scopeType, scopeId, stage, reviewRound: toReviewRound(reviewRound) };
  }
  const gate = await evaluateWorkflowStageEntryGate(client, scopeType, scopeId, stage);
  if (!gate.allowed) {
    throw Errors.conflict('WORKFLOW_STAGE_GATE_BLOCKED', '前序阶段尚未通过当前有效评审', gate as unknown as Record<string, unknown>);
  }
  const contributors = await buildWorkflowStageContributors(client, scopeType, scopeId, stage);
  const snapshot = Object.keys(stageSubmission).length > 0
    ? { ...facts, stageSubmission }
    : facts;
  const evidenceHash = sha256Json(snapshot);
  const previous = (await client.query(
    `SELECT round.status, revision.evidence_hash
       FROM review_rounds round
       JOIN workflow_stage_revisions revision ON revision.id = round.revision_id
      WHERE round.target_type = $1 AND round.target_id = $2 AND round.target_stage = $3
      ORDER BY round.round_number DESC LIMIT 1`,
    [scopeType, scopeId, stage],
  )).rows[0];
  if (previous && ['changes_requested', 'rejected'].includes(String(previous.status))
    && previous.evidence_hash === evidenceHash) {
    throw Errors.conflict('WORKFLOW_STAGE_REMEDIATION_EVIDENCE_REQUIRED', '评审打回后必须提交变化后的阶段证据', {
      scopeType, scopeId, stage, evidenceHash,
    });
  }
  const revisionNumber = Number((await client.query(
    `SELECT COALESCE(max(revision_number), 0)::int + 1 AS next FROM workflow_stage_revisions
      WHERE scope_type = $1 AND scope_id = $2 AND stage = $3`,
    [scopeType, scopeId, stage],
  )).rows[0].next);
  const revision = (await client.query(
    `INSERT INTO workflow_stage_revisions
       (project_id, scope_type, scope_id, stage, revision_number, snapshot_json, evidence_hash,
        contributor_principals_json, created_by_account_id, created_by_api_key_id, created_by_agent_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
    [scope.project_id, scopeType, scopeId, stage, revisionNumber, JSON.stringify(snapshot), evidenceHash,
      JSON.stringify(contributors), auth.accountId, auth.apiKeyId, auth.agentId],
  )).rows[0] as WorkflowRevisionRow;
  for (const [index, basisReviewRoundId] of gate.approvedReviewRoundIds.entries()) {
    await client.query(
      `INSERT INTO workflow_stage_revision_bases (revision_id, basis_review_round_id, ordinal)
       VALUES ($1,$2,$3)`,
      [revision.id, basisReviewRoundId, index + 1],
    );
  }
  const reviewRound = await openReviewRound(client, auth, {
    projectId: String(scope.project_id), targetType: scopeType, targetId: scopeId,
    targetStage: stage, revisionNumber,
  });
  if (scopeType === 'task' && stage === 'development') {
    await client.query(
      `UPDATE tasks
          SET status = 'code_reviewing', previous_status = NULL,
              assignee_account_id = NULL, assignee_api_key_id = NULL, assignee_agent_id = NULL,
              updated_at = now()
        WHERE id = $1`,
      [scopeId],
    );
    await client.query(`UPDATE task_leases SET status = 'released' WHERE task_id = $1 AND status = 'active'`, [scopeId]);
  }
  await writeTimeline(client, auth, {
    projectId: String(scope.project_id), eventType: `${scopeType}.stage_review_submitted`,
    targetType: scopeType, targetId: scopeId,
    summary: `${scopeType === 'requirement' ? '需求' : '任务'}「${String(scope.title)}」${WORKFLOW_STAGE_LABELS[stage]}提交评审`,
    payload: { stage, revisionId: revision.id, revisionNumber, evidenceHash,
      basisReviewRoundIds: gate.approvedReviewRoundIds, reviewRoundId: reviewRound.id },
  });
  await completeWorkflowStageExecutionAssignment(client, auth, {
    assignmentId: executionAssignmentId,
    projectId: String(scope.project_id),
    scopeType,
    scopeId,
    scopeTitle: String(scope.title),
    stage,
    reviewRoundId: String(reviewRound.id),
  });
  return {
    scopeType, scopeId, stage,
    revision: {
      id: revision.id, revisionNumber, evidenceHash: revision.evidence_hash,
      contentHash: revision.content_hash, snapshot: revision.snapshot_json,
      contributors: revision.contributor_principals_json, basisReviewRoundIds: gate.approvedReviewRoundIds,
    },
    reviewRound: toReviewRound(reviewRound),
  };
}

async function workflowRevisionForRound(db: Queryable, reviewRoundId: string) {
  const row = (await db.query(
    `SELECT revision.*, round.target_type, round.target_id, round.target_stage, round.status AS round_status
       FROM review_rounds round JOIN workflow_stage_revisions revision ON revision.id = round.revision_id
      WHERE round.id = $1 AND round.target_type IN ('requirement','task') AND round.target_stage IS NOT NULL`,
    [reviewRoundId],
  )).rows[0];
  if (!row) throw Errors.notFound('工作流阶段评审 Revision', reviewRoundId);
  return row as WorkflowRevisionRow & { target_type: WorkflowScopeType; target_id: string; target_stage: WorkflowReviewStage };
}

export async function getWorkflowStageReviewContext(db: Queryable, reviewRoundId: string) {
  const analysis = (
    await db.query(
      `SELECT round.id AS review_round_id, round.project_id, round.target_id AS scope_id,
              round.revision_number, revision.id AS revision_id, revision.content_hash,
              revision.title, revision.summary, revision.markdown_snapshot,
              revision.structured_json_snapshot, revision.change_summary,
              revision.created_by_account_id, revision.created_by_api_key_id,
              revision.created_by_agent_id, revision.created_at
         FROM review_rounds round
         JOIN requirement_versions revision ON revision.id = round.revision_id
         JOIN requirements requirement
           ON requirement.id = round.target_id AND requirement.project_id = round.project_id
        WHERE round.id = $1 AND round.target_type = 'requirement'
          AND round.target_stage IS NULL AND revision.requirement_id = round.target_id`,
      [reviewRoundId],
    )
  ).rows[0];
  if (analysis) {
    return {
      reviewRoundId,
      projectId: String(analysis.project_id),
      scopeType: 'requirement' as const,
      scopeId: String(analysis.scope_id),
      stage: 'analysis' as const,
      revision: {
        id: String(analysis.revision_id),
        revisionNumber: Number(analysis.revision_number),
        evidenceHash: String(analysis.content_hash),
        contentHash: String(analysis.content_hash),
        snapshot: {
          title: analysis.title,
          summary: analysis.summary ?? null,
          markdown: analysis.markdown_snapshot,
          structuredJson: analysis.structured_json_snapshot ?? {},
          changeSummary: analysis.change_summary ?? null,
        },
        contributors: [{
          accountId: analysis.created_by_account_id ?? null,
          apiKeyId: analysis.created_by_api_key_id ?? null,
          agentId: analysis.created_by_agent_id ?? null,
          sourceType: 'requirement_revision',
          sourceId: String(analysis.revision_id),
        }],
        basisReviewRoundIds: [],
        createdAt: analysis.created_at,
      },
    };
  }
  const revision = await workflowRevisionForRound(db, reviewRoundId);
  return {
    reviewRoundId,
    projectId: revision.project_id,
    scopeType: revision.scope_type,
    scopeId: revision.scope_id,
    stage: revision.stage,
    revision: {
      id: revision.id,
      revisionNumber: revision.revision_number,
      evidenceHash: revision.evidence_hash,
      contentHash: revision.content_hash,
      snapshot: revision.snapshot_json,
      contributors: revision.contributor_principals_json ?? [],
      basisReviewRoundIds: await revisionBases(db, revision.id),
    },
  };
}

async function closeWorkflowStageIssues(
  client: pg.PoolClient,
  auth: AuthContext,
  reviewRound: Record<string, unknown>,
  review: Record<string, unknown>,
): Promise<void> {
  const revision = await workflowRevisionForRound(client, String(reviewRound.id));
  const issues = (await client.query(
    `SELECT issue.*, source_review.id AS source_review_id,
            source_review.target_version AS source_revision_number
       FROM issues issue
       JOIN reviews source_review ON issue.source_type = 'review' AND source_review.id = issue.source_id
      WHERE issue.project_id = $1 AND issue.status IN ('open','fixing')
        AND source_review.target_type = $2 AND source_review.target_id = $3
        AND source_review.target_stage = $4
        AND source_review.status IN ('changes_requested','rejected')
        AND source_review.target_version < $5
        AND EXISTS (
          SELECT 1 FROM issue_links link
           WHERE link.issue_id = issue.id AND link.deleted_at IS NULL
             AND link.target_type = $2 AND link.target_id = $3 AND link.relation_type = $6
        )
      ORDER BY issue.id FOR UPDATE OF issue`,
    [reviewRound.project_id, revision.scope_type, revision.scope_id, revision.stage,
      revision.revision_number, `stage:${revision.stage}`],
  )).rows;
  for (const issue of issues) {
    const resolved = assertTransition('issue', String(issue.status), 'resolve');
    const verified = assertTransition('issue', resolved, 'verify_pass');
    const closed = assertTransition('issue', verified, 'close');
    const evidenceRefs = [{ type: 'review', id: review.id }];
    const resolutionNumber = Number((await client.query(
      `SELECT COALESCE(max(resolution_number), 0)::int + 1 AS next
         FROM issue_resolutions WHERE issue_id = $1`,
      [issue.id],
    )).rows[0].next);
    const resolution = (await client.query(
      `INSERT INTO issue_resolutions
         (issue_id, resolution_number, resolution, evidence_refs,
          resolved_by_account_id, resolved_by_api_key_id, resolved_by_agent_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [issue.id, resolutionNumber,
        `${WORKFLOW_STAGE_LABELS[revision.stage]} Revision v${revision.revision_number} 已整改`,
        JSON.stringify(evidenceRefs), reviewRound.submitted_by_account_id,
        reviewRound.submitted_by_api_key_id, reviewRound.submitted_by_agent_id],
    )).rows[0];
    const verification = (await client.query(
      `INSERT INTO issue_verifications
         (issue_id, resolution_id, verdict, note, evidence_refs,
          verified_by_account_id, verified_by_api_key_id, verified_by_agent_id)
       VALUES ($1,$2,'passed',$3,$4,$5,$6,$7) RETURNING *`,
      [issue.id, resolution.id, `Review ${String(review.id)} 已批准阶段整改`, JSON.stringify(evidenceRefs),
        review.reviewed_by_account_id, review.reviewed_by_api_key_id, review.reviewed_by_agent_id],
    )).rows[0];
    await client.query(
      `INSERT INTO issue_verification_evidences
         (verification_id, evidence_type, evidence_id, evidence_hash)
       VALUES ($1,'review',$2,$3)`,
      [verification.id, review.id, revision.content_hash],
    );
    await client.query(
      `UPDATE issues SET status = $2, current_resolution_id = $3, closed_at = now(), updated_at = now()
        WHERE id = $1`,
      [issue.id, closed, resolution.id],
    );
    const payload = {
      reviewRoundId: reviewRound.id, reviewId: review.id, revisionId: revision.id,
      revisionNumber: revision.revision_number, contentHash: revision.content_hash,
      resolutionId: resolution.id, verificationId: verification.id,
    };
    for (const [eventType, order, fromStatus, toStatus] of [
      ['issue.resolved', 1, issue.status, resolved],
      ['issue.verified', 2, resolved, verified],
      ['issue.closed', 3, verified, closed],
    ] as const) {
      await writeTimeline(client, auth, {
        projectId: String(reviewRound.project_id), eventType, targetType: 'issue', targetId: String(issue.id),
        summary: `Issue「${String(issue.title)}」阶段整改${eventType === 'issue.closed' ? '已关闭' : '已验证'}`,
        payload: { ...payload, transitionOrder: order, fromStatus, toStatus },
      });
    }
  }
}

async function lockAcceptanceParents(client: pg.PoolClient, taskId: string): Promise<void> {
  // Match recomputeUpstreamStatus's Feature -> Requirement lock order. Sorting makes overlapping
  // multi-Feature/shared-Requirement acceptances acquire every parent in the same order.
  await client.query(
    `SELECT feature.id
       FROM features feature
      WHERE feature.deleted_at IS NULL AND feature.id IN (
        SELECT feature_id FROM feature_tasks WHERE task_id = $1 AND deleted_at IS NULL
      )
      ORDER BY feature.id
      FOR UPDATE`,
    [taskId],
  );
  await client.query(
    `SELECT requirement.id
       FROM requirements requirement
      WHERE requirement.deleted_at IS NULL AND requirement.id IN (
        SELECT requirement_id FROM task_requirements
         WHERE task_id = $1 AND deleted_at IS NULL
        UNION
        SELECT requirement_feature.requirement_id
          FROM feature_tasks feature_task
          JOIN requirement_features requirement_feature
            ON requirement_feature.feature_id = feature_task.feature_id
           AND requirement_feature.deleted_at IS NULL
         WHERE feature_task.task_id = $1 AND feature_task.deleted_at IS NULL
      )
      ORDER BY requirement.id
      FOR UPDATE`,
    [taskId],
  );
}

async function syncDevelopmentChangesetDecision(
  client: pg.PoolClient,
  auth: AuthContext,
  reviewRound: Record<string, unknown>,
  review: Record<string, unknown>,
  decision: 'approved' | 'changes_requested' | 'rejected',
): Promise<string> {
  const revision = await workflowRevisionForRound(client, String(reviewRound.id));
  const changesetId = objectValue(revision.snapshot_json.currentChangeset).changesetId;
  if (typeof changesetId !== 'string' || !changesetId) {
    throw Errors.conflict('WORKFLOW_STAGE_EVIDENCE_INCOMPLETE', '代码编写评审缺少当前 ChangeSet 证据', {
      reviewRoundId: reviewRound.id,
      revisionId: revision.id,
    });
  }
  const changeset = (
    await client.query(
      `UPDATE changesets
          SET review_status = $3,
              status = CASE WHEN $3 = 'approved' THEN 'approved' ELSE 'changes_requested' END,
              updated_at = now()
        WHERE id = $1 AND task_id = $2 AND status <> 'superseded'
        RETURNING id, task_id, status, review_status`,
      [changesetId, reviewRound.target_id, decision],
    )
  ).rows[0];
  if (!changeset) {
    throw Errors.conflict('WORKFLOW_STAGE_REVIEW_STALE', '代码编写评审绑定的 ChangeSet 已失效', {
      taskId: reviewRound.target_id,
      changesetId,
      reviewRoundId: reviewRound.id,
    });
  }
  await writeTimeline(client, auth, {
    projectId: String(reviewRound.project_id),
    eventType: 'changeset.reviewed',
    targetType: 'changeset',
    targetId: changesetId,
    summary: `Task 代码编写阶段评审结论：${decision}`,
    payload: {
      source: 'task_development_stage_review',
      taskId: reviewRound.target_id,
      reviewRoundId: reviewRound.id,
      reviewId: review.id,
      revisionId: revision.id,
      status: decision,
    },
  });
  return changesetId;
}

async function releaseTasksForApprovedRequirementSplit(
  client: pg.PoolClient,
  auth: AuthContext,
  requirementId: string,
  reviewRoundId: string,
  projectId: string,
): Promise<void> {
  const taskIds = await requirementTaskIds(client, requirementId);
  if (taskIds.length === 0) return;

  // A Task can belong to several Requirements. Lock shared Tasks in a stable order so concurrent
  // split approvals serialize, then release each Task only after every parent split is current.
  const tasks = (
    await client.query(
      `SELECT task.id, task.title, task.status
         FROM tasks task
        WHERE task.id = ANY($1::uuid[]) AND task.deleted_at IS NULL
        ORDER BY task.id
        FOR UPDATE`,
      [taskIds],
    )
  ).rows;
  for (const task of tasks) {
    if (!['draft', 'changes_requested'].includes(String(task.status))) continue;
    const parentRequirementIds = await taskRequirementIds(client, String(task.id));
    if (!parentRequirementIds.includes(requirementId)) continue;

    let allSplitsApproved = true;
    for (const parentRequirementId of parentRequirementIds) {
      // closeReviewRound runs after this side effect, so the decision being applied is the
      // current Requirement's virtual approval inside this transaction.
      if (parentRequirementId === requirementId) continue;
      if (!(await latestApprovedWorkflowStage(client, 'requirement', parentRequirementId, 'split'))) {
        allSplitsApproved = false;
        break;
      }
    }
    if (!allSplitsApproved) continue;

    const released = (
      await client.query(
        `UPDATE tasks SET status = 'ready', previous_status = NULL, updated_at = now()
          WHERE id = $1 AND status IN ('draft','changes_requested')
          RETURNING id, title`,
        [task.id],
      )
    ).rows[0];
    if (!released) continue;
    await writeTimeline(client, auth, {
      projectId,
      eventType: 'task.approved',
      targetType: 'task',
      targetId: String(released.id),
      summary: `任务拆分评审通过，任务「${String(released.title)}」进入可领取状态`,
      payload: { reason: 'requirement_split_stage_approved', reviewRoundId },
    });
  }
}

export async function assertWorkflowStageReviewerIndependent(
  db: Queryable,
  auth: AuthContext,
  reviewRound: Record<string, unknown>,
): Promise<void> {
  if (reviewRound.target_type === 'requirement' && reviewRound.target_stage == null) {
    const revision = (
      await db.query(
        `SELECT round.project_id, revision.created_by_account_id,
                revision.created_by_api_key_id, revision.created_by_agent_id
           FROM review_rounds round
           JOIN requirement_versions revision
             ON revision.id = round.revision_id AND revision.requirement_id = round.target_id
          WHERE round.id = $1 AND round.target_type = 'requirement' AND round.target_stage IS NULL`,
        [reviewRound.id],
      )
    ).rows[0];
    if (!revision) throw Errors.notFound('需求分析评审 Revision', String(reviewRound.id));
    await assertNotSameActor(db, String(revision.project_id), {
      accountId: revision.created_by_account_id,
      apiKeyId: revision.created_by_api_key_id,
      agentId: revision.created_by_agent_id,
    }, auth);
    return;
  }
  const revision = await workflowRevisionForRound(db, String(reviewRound.id));
  for (const contributor of revision.contributor_principals_json ?? []) {
    await assertNotSameActor(db, revision.project_id, {
      accountId: contributor.accountId, apiKeyId: contributor.apiKeyId, agentId: contributor.agentId,
    }, auth);
  }
}

export async function assertWorkflowStageReviewDecisionCurrent(
  db: Queryable,
  reviewRound: Record<string, unknown>,
): Promise<void> {
  const revision = await workflowRevisionForRound(db, String(reviewRound.id));
  const gate = await evaluateWorkflowStageEntryGate(db, revision.scope_type, revision.scope_id, revision.stage);
  const bound = (await revisionBases(db, revision.id)).sort();
  if (!gate.allowed || JSON.stringify(bound) !== JSON.stringify([...gate.approvedReviewRoundIds].sort())) {
    throw Errors.conflict('WORKFLOW_STAGE_REVIEW_BASIS_STALE', '阶段评审绑定的前序批准已失效', {
      scopeType: revision.scope_type, scopeId: revision.scope_id, stage: revision.stage,
      boundReviewRoundIds: bound, currentReviewRoundIds: gate.approvedReviewRoundIds, blockers: gate.blockers,
    });
  }
  const currentHash = sha256Json(withStoredStageSubmission(
    await buildWorkflowStageSnapshot(db, revision.scope_type, revision.scope_id, revision.stage),
    revision.snapshot_json,
  ));
  if (currentHash !== revision.evidence_hash) {
    throw Errors.conflict('WORKFLOW_STAGE_REVIEW_STALE', '开放评审期间阶段事实证据已变化', {
      scopeType: revision.scope_type, scopeId: revision.scope_id, stage: revision.stage,
      reviewedEvidenceHash: revision.evidence_hash, currentEvidenceHash: currentHash,
    });
  }
  const evidenceGate = await evaluateWorkflowStageEvidenceGate(
    db,
    revision.scope_type,
    revision.scope_id,
    revision.stage,
  );
  if (!evidenceGate.allowed) {
    throw Errors.conflict('WORKFLOW_STAGE_EVIDENCE_INCOMPLETE', '阶段事实证据在评审期间失效', {
      scopeType: revision.scope_type,
      scopeId: revision.scope_id,
      stage: revision.stage,
      checks: evidenceGate.checks,
      blockers: evidenceGate.blockers,
    });
  }
}

export async function applyWorkflowStageReviewDecision(
  client: pg.PoolClient,
  auth: AuthContext,
  input: {
    scope: Record<string, unknown>;
    review: Record<string, unknown>;
    reviewRound: Record<string, unknown>;
    status: 'approved' | 'changes_requested' | 'rejected';
    comments?: string;
  },
): Promise<void> {
  const scopeType = input.reviewRound.target_type as WorkflowScopeType;
  const stage = input.reviewRound.target_stage as WorkflowReviewStage;
  if (scopeType === 'task' && stage === 'development') {
    await syncDevelopmentChangesetDecision(
      client,
      auth,
      input.reviewRound,
      input.review,
      input.status,
    );
  }
  if (input.status === 'approved') {
    await closeWorkflowStageIssues(client, auth, input.reviewRound, input.review);
    if (scopeType === 'task' && stage === 'development') {
      await recomputeDeliveryStatus(client, auth, String(input.scope.id));
    }
    if (scopeType === 'requirement' && stage === 'split') {
      await releaseTasksForApprovedRequirementSplit(
        client,
        auth,
        String(input.scope.id),
        String(input.reviewRound.id),
        String(input.reviewRound.project_id),
      );
    }
    if (scopeType === 'task' && stage === 'acceptance') {
      const acceptanceRevision = await workflowRevisionForRound(client, String(input.reviewRound.id));
      const changesetId = objectValue(acceptanceRevision.snapshot_json.currentChangeset).changesetId ?? null;
      await lockAcceptanceParents(client, String(input.scope.id));
      await client.query(
        `UPDATE tasks SET status = 'done', previous_status = NULL, updated_at = now() WHERE id = $1`,
        [input.scope.id],
      );
      await client.query(
        `UPDATE task_leases SET status = 'released' WHERE task_id = $1 AND status = 'active'`,
        [input.scope.id],
      );
      await resolveConflictsForTask(
        client,
        auth,
        {
          id: String(input.scope.id),
          project_id: String(input.reviewRound.project_id),
          title: String(input.scope.title),
        },
        '验收评审通过（done）',
      );
      await writeTimeline(client, auth, {
        projectId: String(input.reviewRound.project_id), eventType: 'task.completed',
        targetType: 'task', targetId: String(input.scope.id),
        summary: `任务「${String(input.scope.title)}」验收通过`,
        payload: {
          fromStatus: input.scope.status,
          toStatus: 'done',
          reason: 'task_acceptance_stage_approved',
          changesetId,
          reviewRoundId: input.reviewRound.id,
          reviewId: input.review.id,
          revisionId: acceptanceRevision.id,
          revisionNumber: acceptanceRevision.revision_number,
        },
      });
      const features = await client.query(
        `UPDATE features feature SET status = 'done', updated_at = now()
          WHERE feature.id IN (
            SELECT feature_id FROM feature_tasks WHERE task_id = $1 AND deleted_at IS NULL
          )
            AND feature.deleted_at IS NULL AND feature.status <> 'deprecated'
            AND NOT EXISTS (
              SELECT 1 FROM feature_tasks link
              JOIN tasks task ON task.id = link.task_id AND task.deleted_at IS NULL
               WHERE link.feature_id = feature.id AND link.deleted_at IS NULL AND task.status <> 'done'
            )
          RETURNING feature.id, feature.title`,
        [input.scope.id],
      );
      for (const feature of features.rows) {
        await writeTimeline(client, auth, {
          projectId: String(input.reviewRound.project_id), eventType: 'feature.status_changed',
          targetType: 'feature', targetId: String(feature.id),
          summary: `功能点「${String(feature.title)}」全部任务通过验收`,
          payload: { toStatus: 'done', reason: 'task_acceptance_stage_approved' },
        });
      }
      const requirements = await client.query(
        `UPDATE requirements requirement SET status = 'done', updated_at = now()
          WHERE requirement.id IN (
            SELECT requirement_id FROM task_requirements WHERE task_id = $1 AND deleted_at IS NULL
            UNION
            SELECT requirement_feature.requirement_id
              FROM feature_tasks feature_task
              JOIN requirement_features requirement_feature
                ON requirement_feature.feature_id = feature_task.feature_id
               AND requirement_feature.deleted_at IS NULL
             WHERE feature_task.task_id = $1 AND feature_task.deleted_at IS NULL
          )
            AND requirement.deleted_at IS NULL
            AND NOT EXISTS (
              SELECT 1 FROM requirement_features link
              JOIN features feature ON feature.id = link.feature_id AND feature.deleted_at IS NULL
               WHERE link.requirement_id = requirement.id AND link.deleted_at IS NULL
                 AND feature.status NOT IN ('done','deprecated')
            )
            AND NOT EXISTS (
              SELECT 1 FROM tasks task
               WHERE task.deleted_at IS NULL AND task.status <> 'done' AND task.id IN (
                 SELECT task_id FROM task_requirements direct_link
                  WHERE direct_link.requirement_id = requirement.id AND direct_link.deleted_at IS NULL
                 UNION
                 SELECT feature_task.task_id FROM requirement_features requirement_feature
                 JOIN feature_tasks feature_task
                   ON feature_task.feature_id = requirement_feature.feature_id AND feature_task.deleted_at IS NULL
                  WHERE requirement_feature.requirement_id = requirement.id
                    AND requirement_feature.deleted_at IS NULL
               )
            )
          RETURNING requirement.id, requirement.title`,
        [input.scope.id],
      );
      for (const requirement of requirements.rows) {
        await writeTimeline(client, auth, {
          projectId: String(input.reviewRound.project_id), eventType: 'requirement.status_changed',
          targetType: 'requirement', targetId: String(requirement.id),
          summary: `需求「${String(requirement.title)}」全部功能点完成`,
          payload: { toStatus: 'done', reason: 'task_acceptance_stage_approved' },
        });
      }
    }
    return;
  }
  if (scopeType === 'task' && stage === 'development') {
    await client.query(`UPDATE task_leases SET status = 'released' WHERE task_id = $1 AND status = 'active'`, [input.scope.id]);
    await client.query(
      `UPDATE tasks SET status = 'ready', previous_status = NULL,
          assignee_account_id = NULL, assignee_api_key_id = NULL, assignee_agent_id = NULL,
          updated_at = now() WHERE id = $1`,
      [input.scope.id],
    );
    await writeTimeline(client, auth, {
      projectId: String(input.reviewRound.project_id), eventType: 'task.updated',
      targetType: 'task', targetId: String(input.scope.id),
      summary: `代码编写评审打回，任务「${String(input.scope.title)}」重新开放领取`,
      payload: { reason: 'development_stage_changes_requested', reviewRoundId: input.reviewRound.id },
    });
  }
  await insertIssue(client, auth, {
    projectId: String(input.reviewRound.project_id),
    title: `${WORKFLOW_STAGE_LABELS[stage]}评审打回：${scopeType === 'requirement' ? '需求' : '任务'}「${String(input.scope.title)}」`,
    description: input.comments ?? null,
    sourceType: 'review', sourceId: String(input.review.id), severity: 'high',
    ownerAccountId: (input.scope.assignee_account_id as string | null)
      ?? (input.scope.updated_by_account_id as string | null)
      ?? (input.scope.created_by_account_id as string | null),
    ownerAgentId: (input.scope.assignee_agent_id as string | null)
      ?? (input.scope.updated_by_agent_id as string | null)
      ?? (input.scope.created_by_agent_id as string | null),
    links: [
      { targetType: scopeType, targetId: String(input.scope.id), relationType: `stage:${stage}` },
      { targetType: 'review', targetId: String(input.review.id) },
    ],
  });
}
