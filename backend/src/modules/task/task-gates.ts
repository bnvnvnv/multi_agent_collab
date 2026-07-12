import type pg from 'pg';
import { Errors } from '../../common/errors.js';
import { parseRepositoryPathScope } from '../../common/path-scope.js';
import { getActiveChangeset, requiredCaseLatestRuns } from '../changeset/delivery-status.js';
import { latestApprovedFeatureStage } from '../review/feature-stage-review.js';

export interface GateCheck {
  code: string;
  passed: boolean;
  details?: Record<string, unknown>;
}

export interface GateResult {
  passed: boolean;
  checks: GateCheck[];
  missingConditions: string[];
}

type Db = pg.Pool | pg.PoolClient;

const HARD_DEPENDENCY_TYPES = ['blocks', 'depends_on'];

function result(checks: GateCheck[]): GateResult {
  const missingConditions = checks.filter((check) => !check.passed).map((check) => check.code);
  return { passed: missingConditions.length === 0, checks, missingConditions };
}

async function loadTask(db: Db, taskId: string): Promise<Record<string, unknown>> {
  const task = (
    await db.query('SELECT * FROM tasks WHERE id = $1 AND deleted_at IS NULL', [taskId])
  ).rows[0];
  if (!task) throw Errors.notFound('任务', taskId);
  return task;
}

async function contractBaselineCheck(db: Db, taskId: string): Promise<GateCheck> {
  const invalid = (
    await db.query(
      `SELECT tcl.contract_id, tcl.baseline_id, cb.status AS baseline_status,
              c.status AS contract_status, c.active_baseline_id
         FROM task_contract_links tcl
         LEFT JOIN contract_baselines cb ON cb.id = tcl.baseline_id
         LEFT JOIN contracts c ON c.id = tcl.contract_id AND c.deleted_at IS NULL
        WHERE tcl.task_id = $1 AND tcl.deleted_at IS NULL
          AND (cb.id IS NULL OR cb.status <> 'active' OR c.status <> 'frozen'
               OR c.active_baseline_id IS DISTINCT FROM cb.id)`,
      [taskId],
    )
  ).rows;
  return {
    code: 'contract_baselines_active',
    passed: invalid.length === 0,
    ...(invalid.length
      ? {
          details: {
            invalidBaselines: invalid.map((row) => ({
              contractId: row.contract_id,
              baselineId: row.baseline_id,
              baselineStatus: row.baseline_status ?? null,
              contractStatus: row.contract_status ?? null,
              activeBaselineId: row.active_baseline_id ?? null,
            })),
          },
        }
      : {}),
  };
}

async function hardDependencyCheck(db: Db, taskId: string): Promise<GateCheck> {
  const blocking = (
    await db.query(
      `SELECT d.target_task_id, t.status
         FROM task_dependencies d
         JOIN tasks t ON t.id = d.target_task_id AND t.deleted_at IS NULL
        WHERE d.source_task_id = $1 AND d.relation_type = ANY($2) AND t.status <> 'done'`,
      [taskId, HARD_DEPENDENCY_TYPES],
    )
  ).rows;
  return {
    code: 'hard_dependencies_done',
    passed: blocking.length === 0,
    ...(blocking.length
      ? { details: { blockingTasks: blocking.map((row) => ({ taskId: row.target_task_id, status: row.status })) } }
      : {}),
  };
}

async function issueCheck(db: Db, taskId: string, severities: string[], code: string): Promise<GateCheck> {
  const issues = (
    await db.query(
      `SELECT i.id, i.title, i.severity, i.max_severity, i.status
         FROM issues i
         JOIN issue_links l ON l.issue_id = i.id AND l.deleted_at IS NULL
         JOIN tasks gate_task ON gate_task.id = $1 AND gate_task.deleted_at IS NULL
        WHERE l.target_type = 'task' AND l.target_id = gate_task.id
          AND i.project_id = gate_task.project_id
          AND i.max_severity = ANY($2)
          AND NOT (
            (i.status = 'closed' AND i.current_resolution_id IS NOT NULL AND EXISTS (
              SELECT 1 FROM issue_verifications verification
               WHERE verification.issue_id = i.id
                 AND verification.resolution_id = i.current_resolution_id
                 AND verification.verdict = 'passed'
                 AND verification.trust_status = 'trusted'
                 AND NOT EXISTS (
                   SELECT 1
                     FROM issue_verification_evidences evidence
                     LEFT JOIN ci_runs evidence_ci
                       ON evidence.evidence_type = 'ci_run' AND evidence_ci.id = evidence.evidence_id
                     LEFT JOIN test_runs evidence_test
                       ON evidence.evidence_type = 'test_run' AND evidence_test.id = evidence.evidence_id
                     JOIN runner_attestation_trust_revocations revocation
                       ON revocation.attestation_id = CASE evidence.evidence_type
                         WHEN 'runner_attestation' THEN evidence.evidence_id
                         WHEN 'ci_run' THEN evidence_ci.attestation_id
                         WHEN 'test_run' THEN evidence_test.attestation_id
                         ELSE NULL::uuid
                       END
                    WHERE evidence.verification_id = verification.id
                 )
            ))
            OR
            (i.status IN ('wont_fix', 'duplicate', 'invalid') AND EXISTS (
              SELECT 1 FROM issue_risk_acceptances acceptance
               WHERE acceptance.issue_id = i.id AND acceptance.verdict = i.status
            ))
          )`,
      [taskId, severities],
    )
  ).rows;
  return {
    code,
    passed: issues.length === 0,
    ...(issues.length
      ? {
          details: {
            issues: issues.map((row) => ({
              issueId: row.id,
              title: row.title,
              severity: row.severity,
              maxSeverity: row.max_severity,
              status: row.status,
            })),
          },
        }
      : {}),
  };
}

async function conflictCheck(db: Db, taskId: string): Promise<GateCheck> {
  const conflicts = (
    await db.query(
      `SELECT id, conflict_type, area_type, area_identifier
         FROM conflicts
        WHERE status = 'open' AND severity = 'critical' AND task_ids @> ARRAY[$1::uuid]`,
      [taskId],
    )
  ).rows;
  return {
    code: 'critical_conflicts_resolved',
    passed: conflicts.length === 0,
    ...(conflicts.length
      ? {
          details: {
            conflicts: conflicts.map((row) => ({
              conflictId: row.id,
              conflictType: row.conflict_type,
              areaType: row.area_type,
              areaIdentifier: row.area_identifier,
            })),
          },
        }
      : {}),
  };
}

async function featureDesignStageCheck(db: Db, taskId: string): Promise<GateCheck> {
  const featureIds = (
    await db.query(
      `SELECT feature_id FROM feature_tasks
        WHERE task_id = $1 AND deleted_at IS NULL ORDER BY feature_id`,
      [taskId],
    )
  ).rows.map((row) => row.feature_id as string);
  const approvals = await Promise.all(
    featureIds.map(async (featureId) => ({
      featureId,
      approval: await latestApprovedFeatureStage(db, featureId, 'design'),
    })),
  );
  const blockedFeatureIds = approvals.filter((item) => !item.approval).map((item) => item.featureId);
  return {
    code: 'feature_design_stage_approved',
    passed: featureIds.length > 0 && blockedFeatureIds.length === 0,
    details: { featureIds, blockedFeatureIds },
  };
}

/** Task Contract 是否具备进入评审的结构化要素。 */
export async function evaluateTaskReviewGate(db: Db, taskId: string): Promise<GateResult> {
  const task = await loadTask(db, taskId);
  const boundary = (task.boundary_json ?? {}) as { inScope?: unknown[] };
  const impactCount = (
    await db.query('SELECT count(*)::int AS n FROM impact_areas WHERE task_id = $1', [taskId])
  ).rows[0].n as number;
  const pathAreas = (
    await db.query(
      `SELECT area_key, change_type FROM impact_areas WHERE task_id = $1 AND area_type = 'path'`,
      [taskId],
    )
  ).rows;
  const writablePathScopes = pathAreas.filter(
    (area) => area.change_type !== 'read' && parseRepositoryPathScope(area.area_key as string),
  );
  const featureCount = (
    await db.query(
      'SELECT count(*)::int AS n FROM feature_tasks WHERE task_id = $1 AND deleted_at IS NULL',
      [taskId],
    )
  ).rows[0].n as number;
  const revision = (
    await db.query('SELECT id FROM task_versions WHERE task_id = $1 AND version = $2', [taskId, task.version])
  ).rows[0];

  return result([
    { code: 'goal_present', passed: typeof task.goal === 'string' && task.goal.trim().length > 0 },
    { code: 'boundary_in_scope_present', passed: Array.isArray(boundary.inScope) && boundary.inScope.length > 0 },
    {
      code: 'completion_criteria_present',
      passed: Array.isArray(task.completion_criteria) && task.completion_criteria.length > 0,
    },
    { code: 'impact_areas_present', passed: impactCount > 0, details: { count: impactCount } },
    {
      code: 'writable_path_scope_present',
      passed: writablePathScopes.length > 0,
      details: { count: writablePathScopes.length },
    },
    { code: 'feature_links_present', passed: featureCount > 0, details: { count: featureCount } },
    { code: 'immutable_revision_present', passed: Boolean(revision), details: { revisionId: revision?.id ?? null } },
    await contractBaselineCheck(db, taskId),
  ]);
}

/** 任务领取前置条件，供直连 claim、claim-next 和可解释 Gate API 共用。 */
export async function evaluateTaskClaimGate(db: Db, taskId: string): Promise<GateResult> {
  return result([
    await featureDesignStageCheck(db, taskId),
    await hardDependencyCheck(db, taskId),
    await issueCheck(db, taskId, ['critical'], 'critical_issues_closed'),
    await conflictCheck(db, taskId),
    await contractBaselineCheck(db, taskId),
  ]);
}

/** 证据驱动的完成裁决。调用方可在执行前重算任务展示状态。 */
export async function evaluateTaskCompletionGate(db: Db, taskId: string): Promise<GateResult> {
  const task = await loadTask(db, taskId);
  const checks: GateCheck[] = [];
  const changeset = await getActiveChangeset(db, taskId);
  checks.push({
    code: 'has_valid_changeset',
    passed: Boolean(changeset),
    details: { changesetId: changeset?.id ?? null },
  });

  if (changeset) {
    const gitVerification = (
      await db.query(
        `SELECT id, status, head_commit_sha, tree_sha, diff_hash
           FROM git_verifications WHERE id = $1`,
        [changeset.git_verification_id],
      )
    ).rows[0];
    checks.push({
      code: 'git_verification_verified',
      passed: gitVerification?.status === 'verified'
        && Boolean(gitVerification.head_commit_sha && gitVerification.tree_sha && gitVerification.diff_hash),
      details: {
        gitVerificationId: gitVerification?.id ?? null,
        status: gitVerification?.status ?? null,
        headCommitSha: gitVerification?.head_commit_sha ?? null,
      },
    });
    const reviewRound = (
      await db.query(
        `SELECT id, status, revision_id
           FROM review_rounds
          WHERE target_type = 'changeset' AND target_id = $1
          ORDER BY round_number DESC LIMIT 1`,
        [changeset.id],
      )
    ).rows[0];
    checks.push({
      code: 'code_review_approved',
      passed: changeset.review_status === 'approved' && reviewRound?.status === 'approved'
        && reviewRound.revision_id === changeset.id,
      details: {
        reviewRoundId: reviewRound?.id ?? null,
        reviewRoundStatus: reviewRound?.status ?? null,
      },
    });
    const cases = await requiredCaseLatestRuns(db, taskId, changeset.id);
    const passedRuns = (
      await db.query("SELECT count(*)::int AS n FROM test_runs WHERE changeset_id = $1 AND status = 'passed'", [
        changeset.id,
      ])
    ).rows[0].n as number;
    const failedCases = cases
      .filter((testCase) => testCase.latest_status !== 'passed')
      .map((testCase) => ({ testCaseId: testCase.id, title: testCase.title, status: testCase.latest_status }));
    checks.push({
      code: 'required_tests_passed',
      passed: passedRuns > 0 && failedCases.length === 0,
      details: { passedRuns, failedCases },
    });

    const project = (
      await db.query('SELECT ci_required, machine_acceptance_required FROM projects WHERE id = $1', [task.project_id])
    ).rows[0];
    if (project?.machine_acceptance_required) {
      const pending = cases
        .filter((testCase) => testCase.machine_verifiable && !(testCase.latest_status === 'passed' && testCase.latest_machine))
        .map((testCase) => ({ testCaseId: testCase.id, title: testCase.title }));
      checks.push({ code: 'machine_acceptance_passed', passed: pending.length === 0, details: { pending } });
    }
    if (project?.ci_required) {
      const latestCi = (
        await db.query(
          `SELECT cr.id, cr.status FROM ci_runs cr
           JOIN runner_attestations ra ON ra.id = cr.attestation_id AND ra.status = 'verified'
           WHERE cr.changeset_id = $1 AND cr.trust_status = 'verified'
             AND NOT EXISTS (
               SELECT 1 FROM runner_attestation_trust_revocations revocation
                WHERE revocation.attestation_id = ra.id
             )
           ORDER BY cr.created_at DESC LIMIT 1`,
          [changeset.id],
        )
      ).rows[0];
      checks.push({
        code: 'ci_passed',
        passed: latestCi?.status === 'passed',
        details: { ciRunId: latestCi?.id ?? null, status: latestCi?.status ?? null },
      });
    }
    const snapshot = (
      await db.query('SELECT id, is_stale FROM context_snapshots WHERE id = $1 AND task_id = $2', [
        changeset.context_snapshot_id,
        taskId,
      ])
    ).rows[0];
    checks.push({
      code: 'context_snapshot_current',
      passed: Boolean(snapshot) && snapshot.is_stale !== true,
      details: { snapshotId: snapshot?.id ?? changeset.context_snapshot_id ?? null },
    });
  }

  checks.push(
    await hardDependencyCheck(db, taskId),
    await issueCheck(db, taskId, ['critical', 'high'], 'critical_high_issues_closed'),
    await conflictCheck(db, taskId),
    await contractBaselineCheck(db, taskId),
  );
  return result(checks);
}
