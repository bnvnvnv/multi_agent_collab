import { createHash } from 'node:crypto';
import type pg from 'pg';
import { assertNotSameActor, type AuthContext } from '../../common/auth.js';
import { Errors } from '../../common/errors.js';
import { writeTimeline } from '../../common/infra.js';
import type { Queryable } from '../../database/db.js';
import { insertIssue } from '../issue/issue.controller.js';
import { evaluateTaskCompletionGate } from '../task/task-gates.js';
import { openReviewRound, toReviewRound } from './review-rounds.js';

export const FEATURE_REVIEW_STAGES = [
  'feature',
  'design',
  'development',
  'verification',
  'acceptance',
] as const;

export type FeatureReviewStage = (typeof FEATURE_REVIEW_STAGES)[number];

export const FEATURE_STAGE_PREDECESSOR: Readonly<Record<FeatureReviewStage, FeatureReviewStage | null>> = {
  feature: null,
  design: 'feature',
  development: 'design',
  verification: 'development',
  acceptance: 'verification',
};

export const FEATURE_STAGE_LABELS: Readonly<Record<FeatureReviewStage, string>> = {
  feature: '功能点',
  design: '方案设计',
  development: '编码实现',
  verification: '测试用例',
  acceptance: '完整验收',
};

interface StageRevisionRow extends Record<string, unknown> {
  id: string;
  feature_id: string;
  stage: FeatureReviewStage;
  revision_number: number;
  basis_review_round_id: string | null;
  snapshot_json: Record<string, unknown>;
  evidence_hash: string;
  content_hash: string;
  contributor_principals_json: StageContributor[];
}

interface LatestStageRoundRow extends StageRevisionRow {
  review_round_id: string;
  review_round_number: number;
  review_status: string;
  submitted_at: string | Date;
  closed_at: string | Date | null;
  submitted_by_account_id: string;
  submitted_by_api_key_id: string;
  submitted_by_agent_id: string | null;
}

export interface FeatureStageReviewSummary {
  rounds: number;
  latestReviewRoundId: string | null;
  latestRound: number | null;
  latestStatus: string | null;
  revisionId: string | null;
  revisionNumber: number | null;
  evidenceHash: string | null;
  contentHash: string | null;
  basisReviewRoundId: string | null;
  submittedAt: string | Date | null;
  closedAt: string | Date | null;
  isCurrent: boolean;
  effectiveStatus: string | null;
  invalidReason: { code: string; message: string; details?: Record<string, unknown> } | null;
}

export interface FeatureStageGate {
  featureId: string;
  stage: FeatureReviewStage;
  predecessorStage: FeatureReviewStage | null;
  allowed: boolean;
  approvedReviewRoundId: string | null;
  blockers: Array<{ code: string; message: string; details?: Record<string, unknown> }>;
}

export interface FeatureStageEvidenceCheck {
  code: string;
  passed: boolean;
  details?: Record<string, unknown>;
}

export interface FeatureStageEvidenceGate {
  featureId: string;
  stage: FeatureReviewStage;
  allowed: boolean;
  checks: FeatureStageEvidenceCheck[];
  blockers: Array<{ code: string; message: string; details?: Record<string, unknown> }>;
}

export interface StageContributor {
  accountId: string | null;
  apiKeyId: string | null;
  agentId: string | null;
  sourceType: string;
  sourceId: string;
}

export interface ApprovedFeatureStage {
  featureId: string;
  stage: FeatureReviewStage;
  reviewRoundId: string;
  roundNumber: number;
  revisionId: string;
  revisionNumber: number;
  evidenceHash: string;
  currentEvidenceHash: string;
}

function sha256Json(value: unknown): string {
  return `sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;
}

async function loadFeature(db: Queryable, featureId: string, forUpdate = false) {
  const row = (
    await db.query(
      `SELECT * FROM features
        WHERE id = $1 AND deleted_at IS NULL${forUpdate ? ' FOR UPDATE' : ''}`,
      [featureId],
    )
  ).rows[0];
  if (!row) throw Errors.notFound('功能点', featureId);
  return row;
}

async function featureRevision(db: Queryable, featureId: string) {
  const row = (
    await db.query(
      `SELECT revision.id, revision.version, revision.content_hash
         FROM feature_versions revision
         JOIN features feature
           ON feature.id = revision.feature_id AND feature.version = revision.version
        WHERE feature.id = $1 AND feature.deleted_at IS NULL`,
      [featureId],
    )
  ).rows[0];
  if (!row) {
    throw Errors.conflict('FEATURE_REVISION_MISSING', '功能点当前不可变版本不存在', { featureId });
  }
  return {
    id: row.id as string,
    version: row.version as number,
    contentHash: row.content_hash as string,
  };
}

async function featureRequirementEvidence(db: Queryable, featureId: string) {
  const rows = await db.query(
    `SELECT requirement.id,
            requirement.version,
            revision.id AS revision_id,
            revision.content_hash,
            round.id AS review_round_id,
            round.round_number,
            round.status AS review_status,
            round.revision_number AS review_revision_number
       FROM requirement_features link
       JOIN requirements requirement
         ON requirement.id = link.requirement_id AND requirement.deleted_at IS NULL
       JOIN requirement_versions revision
         ON revision.requirement_id = requirement.id AND revision.version = requirement.version
       LEFT JOIN LATERAL (
         SELECT candidate.id, candidate.round_number, candidate.status, candidate.revision_number
           FROM review_rounds candidate
          WHERE candidate.target_type = 'requirement'
            AND candidate.target_id = requirement.id
          ORDER BY candidate.round_number DESC
          LIMIT 1
       ) round ON true
      WHERE link.feature_id = $1 AND link.deleted_at IS NULL
      ORDER BY requirement.id`,
    [featureId],
  );
  return rows.rows.map((row) => ({
    requirementId: row.id as string,
    version: row.version as number,
    revisionId: row.revision_id as string,
    contentHash: row.content_hash as string,
    reviewRoundId: (row.review_round_id as string | null) ?? null,
    reviewRound: (row.round_number as number | null) ?? null,
    reviewStatus: (row.review_status as string | null) ?? null,
    reviewRevisionNumber: (row.review_revision_number as number | null) ?? null,
  }));
}

async function designEvidence(db: Queryable, featureId: string) {
  const designs = await db.query(
    `SELECT design.id, design.status, design.version,
            revision.id AS revision_id, revision.content_hash
       FROM feature_design_docs link
       JOIN design_docs design ON design.id = link.design_doc_id AND design.deleted_at IS NULL
       JOIN design_versions revision
         ON revision.design_doc_id = design.id AND revision.version = design.version
      WHERE link.feature_id = $1 AND link.deleted_at IS NULL
      ORDER BY design.id`,
    [featureId],
  );
  const contracts = await db.query(
    `SELECT DISTINCT contract.id, contract.status, contract.version,
            revision.id AS revision_id, revision.content_hash,
            baseline.id AS baseline_id, baseline.content_hash AS baseline_hash
       FROM feature_design_docs feature_design
       JOIN contracts contract
         ON contract.design_doc_id = feature_design.design_doc_id AND contract.deleted_at IS NULL
       JOIN contract_versions revision
         ON revision.contract_id = contract.id AND revision.version = contract.version
       LEFT JOIN contract_baselines baseline ON baseline.id = contract.active_baseline_id
      WHERE feature_design.feature_id = $1 AND feature_design.deleted_at IS NULL
      ORDER BY contract.id`,
    [featureId],
  );
  return {
    designs: designs.rows.map((row) => ({
      designDocId: row.id,
      status: row.status,
      version: row.version,
      revisionId: row.revision_id,
      contentHash: row.content_hash,
    })),
    contracts: contracts.rows.map((row) => ({
      contractId: row.id,
      status: row.status,
      version: row.version,
      revisionId: row.revision_id,
      contentHash: row.content_hash,
      baselineId: row.baseline_id ?? null,
      baselineHash: row.baseline_hash ?? null,
    })),
  };
}

async function developmentEvidence(db: Queryable, featureId: string) {
  const tasks = await db.query(
    `SELECT task.id, task.seq, task.version,
            revision.id AS revision_id, revision.content_hash
       FROM feature_tasks link
       JOIN tasks task ON task.id = link.task_id AND task.deleted_at IS NULL
       JOIN task_versions revision ON revision.task_id = task.id AND revision.version = task.version
      WHERE link.feature_id = $1 AND link.deleted_at IS NULL
      ORDER BY task.id`,
    [featureId],
  );
  const changesets = await db.query(
    `SELECT task.id AS task_id, changeset.id, changeset.review_status,
            verification.id AS git_verification_id, verification.status AS git_status,
            verification.head_commit_sha, verification.tree_sha, verification.diff_hash,
            review_round.id AS code_review_round_id,
            review_round.status AS code_review_status
       FROM feature_tasks link
       JOIN tasks task ON task.id = link.task_id AND task.deleted_at IS NULL
       LEFT JOIN LATERAL (
         SELECT candidate.* FROM changesets candidate
          WHERE candidate.task_id = task.id AND candidate.status <> 'superseded'
          ORDER BY candidate.submitted_at DESC, candidate.id DESC LIMIT 1
       ) changeset ON true
       LEFT JOIN git_verifications verification ON verification.id = changeset.git_verification_id
       LEFT JOIN LATERAL (
         SELECT candidate.id, candidate.status
           FROM review_rounds candidate
          WHERE candidate.target_type = 'changeset' AND candidate.target_id = changeset.id
          ORDER BY candidate.round_number DESC LIMIT 1
       ) review_round ON true
      WHERE link.feature_id = $1 AND link.deleted_at IS NULL
      ORDER BY task.id`,
    [featureId],
  );
  const commits = await db.query(
    `SELECT commit.id, commit.changeset_id, commit.commit_order, commit.commit_sha
       FROM feature_tasks link
       JOIN LATERAL (
         SELECT candidate.id FROM changesets candidate
          WHERE candidate.task_id = link.task_id AND candidate.status <> 'superseded'
          ORDER BY candidate.submitted_at DESC, candidate.id DESC LIMIT 1
       ) changeset ON true
       JOIN commit_records commit ON commit.changeset_id = changeset.id
      WHERE link.feature_id = $1 AND link.deleted_at IS NULL
      ORDER BY commit.changeset_id, commit.commit_order, commit.id`,
    [featureId],
  );
  return {
    tasks: tasks.rows.map((row) => ({
      taskId: row.id,
      version: row.version,
      revisionId: row.revision_id,
      contentHash: row.content_hash,
    })),
    changesets: changesets.rows.map((row) => ({
      taskId: row.task_id,
      changesetId: row.id ?? null,
      reviewStatus: row.review_status ?? null,
      gitVerificationId: row.git_verification_id ?? null,
      gitStatus: row.git_status ?? null,
      headCommitSha: row.head_commit_sha ?? null,
      treeSha: row.tree_sha ?? null,
      diffHash: row.diff_hash ?? null,
      codeReviewRoundId: row.code_review_round_id ?? null,
      codeReviewStatus: row.code_review_status ?? null,
    })),
    commits: commits.rows.map((row) => ({
      commitId: row.id,
      changesetId: row.changeset_id,
      order: row.commit_order,
      sha: row.commit_sha,
    })),
  };
}

async function verificationEvidence(db: Queryable, featureId: string) {
  const testCases = await db.query(
    `SELECT task.id AS task_id, changeset.id AS changeset_id,
            test_case.id, test_case.updated_at,
            latest.id AS latest_run_id, latest.status AS latest_run_status,
            latest.executed_commit_sha, latest.attestation_id, latest.trust_status
       FROM feature_tasks link
       JOIN tasks task ON task.id = link.task_id AND task.deleted_at IS NULL
       LEFT JOIN LATERAL (
         SELECT candidate.id FROM changesets candidate
          WHERE candidate.task_id = task.id AND candidate.status <> 'superseded'
          ORDER BY candidate.submitted_at DESC, candidate.id DESC LIMIT 1
       ) changeset ON true
       LEFT JOIN test_cases test_case
         ON test_case.task_id = task.id AND test_case.is_required AND test_case.status = 'active'
       LEFT JOIN LATERAL (
         SELECT run.id, run.status, run.executed_commit_sha, run.attestation_id, run.trust_status
           FROM test_runs run
          WHERE run.test_case_id = test_case.id AND run.changeset_id = changeset.id
          ORDER BY run.executed_at DESC, run.id DESC LIMIT 1
       ) latest ON true
      WHERE link.feature_id = $1 AND link.deleted_at IS NULL
      ORDER BY task.id, test_case.id`,
    [featureId],
  );
  const evidences = await db.query(
    `SELECT DISTINCT evidence.id, evidence.test_run_id, evidence.evidence_type,
            evidence.uri, evidence.content_text, evidence.metadata, evidence.created_at
       FROM test_evidences evidence
       JOIN test_runs run ON run.id = evidence.test_run_id
       JOIN test_cases test_case ON test_case.id = run.test_case_id AND test_case.is_required AND test_case.status = 'active'
       JOIN feature_tasks link ON link.task_id = test_case.task_id AND link.feature_id = $1 AND link.deleted_at IS NULL
       JOIN LATERAL (
         SELECT candidate.id FROM changesets candidate
          WHERE candidate.task_id = link.task_id AND candidate.status <> 'superseded'
          ORDER BY candidate.submitted_at DESC, candidate.id DESC LIMIT 1
       ) changeset ON changeset.id = run.changeset_id
       JOIN LATERAL (
         SELECT candidate.id FROM test_runs candidate
          WHERE candidate.test_case_id = test_case.id AND candidate.changeset_id = changeset.id
          ORDER BY candidate.executed_at DESC, candidate.id DESC LIMIT 1
       ) latest ON latest.id = run.id
      ORDER BY evidence.test_run_id, evidence.created_at, evidence.id`,
    [featureId],
  );
  return {
    testCases: testCases.rows.map((row) => ({
      taskId: row.task_id,
      changesetId: row.changeset_id ?? null,
      testCaseId: row.id ?? null,
      updatedAt: row.updated_at ?? null,
      latestRun: row.latest_run_id
        ? {
            testRunId: row.latest_run_id,
            status: row.latest_run_status,
            executedCommitSha: row.executed_commit_sha ?? null,
            attestationId: row.attestation_id ?? null,
            trustStatus: row.trust_status,
          }
        : null,
    })),
    evidences: evidences.rows.map((row) => ({
      evidenceId: row.id,
      testRunId: row.test_run_id,
      type: row.evidence_type,
      uri: row.uri ?? null,
      contentText: row.content_text ?? null,
      metadata: row.metadata ?? {},
    })),
  };
}

async function acceptanceEvidence(db: Queryable, featureId: string) {
  const tasks = await db.query(
    `SELECT task.id, task.seq, task.version,
            revision.id AS revision_id, revision.content_hash
       FROM feature_tasks link
       JOIN tasks task ON task.id = link.task_id AND task.deleted_at IS NULL
       JOIN task_versions revision ON revision.task_id = task.id AND revision.version = task.version
      WHERE link.feature_id = $1 AND link.deleted_at IS NULL
      ORDER BY task.id`,
    [featureId],
  );
  const completionGates = await Promise.all(
    tasks.rows.map(async (row) => ({
      taskId: row.id,
      taskSeq: row.seq,
      gate: await evaluateTaskCompletionGate(db, row.id as string),
    })),
  );
  const issues = await db.query(
    `SELECT DISTINCT issue.id, issue.seq, issue.status, issue.severity, issue.max_severity,
            issue.current_resolution_id, issue.updated_at
       FROM issues issue
       JOIN issue_links link ON link.issue_id = issue.id AND link.deleted_at IS NULL
      WHERE (link.target_type = 'feature' AND link.target_id = $1)
         OR (link.target_type = 'task' AND EXISTS (
              SELECT 1 FROM feature_tasks feature_task
               WHERE feature_task.feature_id = $1
                 AND feature_task.task_id = link.target_id
                 AND feature_task.deleted_at IS NULL
            ))
      ORDER BY issue.id`,
    [featureId],
  );
  const conflicts = await db.query(
    `SELECT conflict.id, conflict.severity, conflict.conflict_type,
            conflict.area_type, conflict.area_identifier
       FROM conflicts conflict
      WHERE conflict.status = 'open'
        AND EXISTS (
          SELECT 1 FROM feature_tasks feature_task
           WHERE feature_task.feature_id = $1 AND feature_task.deleted_at IS NULL
             AND conflict.task_ids @> ARRAY[feature_task.task_id]
        )
      ORDER BY conflict.id`,
    [featureId],
  );
  return {
    tasks: tasks.rows.map((row) => ({
      taskId: row.id,
      version: row.version,
      revisionId: row.revision_id,
      contentHash: row.content_hash,
    })),
    completionGates,
    issues: issues.rows.map((row) => ({
      issueId: row.id,
      issueSeq: row.seq,
      status: row.status,
      severity: row.severity,
      maxSeverity: row.max_severity,
      currentResolutionId: row.current_resolution_id ?? null,
      updatedAt: row.updated_at,
    })),
    conflicts: conflicts.rows.map((row) => ({
      conflictId: row.id,
      severity: row.severity,
      type: row.conflict_type,
      areaType: row.area_type,
      areaIdentifier: row.area_identifier,
    })),
  };
}

export interface FeatureAcceptanceEvidenceReadiness {
  allowed: boolean;
  passedTasks: number;
  totalTasks: number;
}

/**
 * Recompute acceptance evidence for every Feature in one project without per-Feature/per-Task queries.
 * The Task predicates intentionally mirror evaluateTaskCompletionGate; Feature predicates mirror the
 * acceptance branch in evaluateFeatureStageEvidenceGate.
 */
export async function loadProjectFeatureAcceptanceEvidenceReadiness(
  db: Queryable,
  projectId: string,
): Promise<Map<string, FeatureAcceptanceEvidenceReadiness>> {
  const rows = (
    await db.query(
      `WITH project_tasks AS (
         SELECT task.id AS task_id, task.project_id,
                project.ci_required, project.machine_acceptance_required
           FROM tasks task
           JOIN projects project ON project.id = task.project_id
          WHERE task.project_id = $1 AND task.deleted_at IS NULL
       ),
       active_changesets AS (
         SELECT DISTINCT ON (changeset.task_id)
                changeset.id, changeset.task_id, changeset.git_verification_id,
                changeset.review_status, changeset.context_snapshot_id
           FROM changesets changeset
           JOIN project_tasks task ON task.task_id = changeset.task_id
          WHERE changeset.status <> 'superseded'
          ORDER BY changeset.task_id, changeset.submitted_at DESC
       ),
       latest_code_reviews AS (
         SELECT changeset.id AS changeset_id, latest.status, latest.revision_id
           FROM active_changesets changeset
           LEFT JOIN LATERAL (
             SELECT round.status, round.revision_id
               FROM review_rounds round
              WHERE round.target_type = 'changeset' AND round.target_id = changeset.id
              ORDER BY round.round_number DESC
              LIMIT 1
           ) latest ON true
       ),
       required_case_state AS (
         SELECT changeset.task_id,
                COALESCE(
                  bool_and((latest.status = 'passed') IS TRUE) FILTER (WHERE test_case.id IS NOT NULL),
                  true
                ) AS all_required_passed,
                COALESCE(
                  bool_and(
                    CASE WHEN test_case.execution_spec IS NOT NULL
                      THEN latest.machine_verified IS TRUE
                      ELSE true
                    END
                  ) FILTER (WHERE test_case.id IS NOT NULL),
                  true
                ) AS machine_required_passed
           FROM active_changesets changeset
           LEFT JOIN test_cases test_case
             ON test_case.task_id = changeset.task_id
            AND test_case.is_required AND test_case.status = 'active'
           LEFT JOIN LATERAL (
             SELECT run.status,
                    (run.status = 'passed'
                     AND run.trust_status = 'verified'
                     AND run.executed_commit_sha IS NOT NULL
                     AND attestation.status = 'verified'
                     AND NOT EXISTS (
                       SELECT 1 FROM runner_attestation_trust_revocations revocation
                        WHERE revocation.attestation_id = attestation.id
                     )) AS machine_verified
               FROM test_runs run
               LEFT JOIN runner_attestations attestation ON attestation.id = run.attestation_id
              WHERE run.test_case_id = test_case.id AND run.changeset_id = changeset.id
              ORDER BY run.executed_at DESC, run.id DESC
              LIMIT 1
           ) latest ON true
          GROUP BY changeset.task_id
       ),
       passed_run_counts AS (
         SELECT changeset.task_id, count(run.id)::int AS passed_runs
           FROM active_changesets changeset
           LEFT JOIN test_runs run
             ON run.changeset_id = changeset.id AND run.status = 'passed'
          GROUP BY changeset.task_id
       ),
       task_gates AS (
         SELECT task.task_id,
                (
                  changeset.id IS NOT NULL
                  AND verification.status = 'verified'
                  AND verification.head_commit_sha IS NOT NULL
                  AND verification.tree_sha IS NOT NULL
                  AND verification.diff_hash IS NOT NULL
                  AND changeset.review_status = 'approved'
                  AND code_review.status = 'approved'
                  AND code_review.revision_id = changeset.id
                  AND COALESCE(run_count.passed_runs, 0) > 0
                  AND COALESCE(case_state.all_required_passed, true)
                  AND (
                    NOT task.machine_acceptance_required
                    OR COALESCE(case_state.machine_required_passed, true)
                  )
                  AND (
                    NOT task.ci_required
                    OR latest_ci.status = 'passed'
                  )
                  AND snapshot.id IS NOT NULL
                  AND snapshot.is_stale IS NOT TRUE
                  AND NOT EXISTS (
                    SELECT 1
                      FROM task_dependencies dependency
                      JOIN tasks target
                        ON target.id = dependency.target_task_id AND target.deleted_at IS NULL
                     WHERE dependency.source_task_id = task.task_id
                       AND dependency.relation_type = ANY(ARRAY['blocks','depends_on'])
                       AND target.status <> 'done'
                  )
                  AND NOT EXISTS (
                    SELECT 1
                      FROM issues issue
                      JOIN issue_links link
                        ON link.issue_id = issue.id AND link.deleted_at IS NULL
                     WHERE link.target_type = 'task' AND link.target_id = task.task_id
                       AND issue.project_id = task.project_id
                       AND issue.max_severity = ANY(ARRAY['critical','high'])
                       AND NOT (
                         (issue.status = 'closed'
                          AND issue.current_resolution_id IS NOT NULL
                          AND EXISTS (
                            SELECT 1 FROM issue_verifications issue_verification
                             WHERE issue_verification.issue_id = issue.id
                               AND issue_verification.resolution_id = issue.current_resolution_id
                               AND issue_verification.verdict = 'passed'
                               AND issue_verification.trust_status = 'trusted'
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
                                  WHERE evidence.verification_id = issue_verification.id
                               )
                          ))
                         OR
                         (issue.status IN ('wont_fix', 'duplicate', 'invalid')
                          AND EXISTS (
                            SELECT 1 FROM issue_risk_acceptances acceptance
                             WHERE acceptance.issue_id = issue.id
                               AND acceptance.verdict = issue.status
                          ))
                       )
                  )
                  AND NOT EXISTS (
                    SELECT 1 FROM conflicts conflict
                     WHERE conflict.status = 'open' AND conflict.severity = 'critical'
                       AND conflict.task_ids @> ARRAY[task.task_id]
                  )
                  AND NOT EXISTS (
                    SELECT 1
                      FROM task_contract_links link
                      LEFT JOIN contract_baselines baseline ON baseline.id = link.baseline_id
                      LEFT JOIN contracts contract
                        ON contract.id = link.contract_id AND contract.deleted_at IS NULL
                     WHERE link.task_id = task.task_id AND link.deleted_at IS NULL
                       AND (baseline.id IS NULL OR baseline.status <> 'active'
                            OR contract.status <> 'frozen'
                            OR contract.active_baseline_id IS DISTINCT FROM baseline.id)
                  )
                ) AS passed
           FROM project_tasks task
           LEFT JOIN active_changesets changeset ON changeset.task_id = task.task_id
           LEFT JOIN git_verifications verification ON verification.id = changeset.git_verification_id
           LEFT JOIN latest_code_reviews code_review ON code_review.changeset_id = changeset.id
           LEFT JOIN required_case_state case_state ON case_state.task_id = task.task_id
           LEFT JOIN passed_run_counts run_count ON run_count.task_id = task.task_id
           LEFT JOIN context_snapshots snapshot
             ON snapshot.id = changeset.context_snapshot_id AND snapshot.task_id = task.task_id
           LEFT JOIN LATERAL (
             SELECT run.status
               FROM ci_runs run
               JOIN runner_attestations attestation
                 ON attestation.id = run.attestation_id AND attestation.status = 'verified'
              WHERE run.changeset_id = changeset.id AND run.trust_status = 'verified'
                AND NOT EXISTS (
                  SELECT 1 FROM runner_attestation_trust_revocations revocation
                   WHERE revocation.attestation_id = attestation.id
                )
              ORDER BY run.created_at DESC
              LIMIT 1
           ) latest_ci ON true
       ),
       feature_task_gates AS (
         SELECT feature.id AS feature_id,
                count(revision.id)::int AS total_tasks,
                count(revision.id) FILTER (WHERE task_gate.passed)::int AS passed_tasks,
                COALESCE(bool_and(task_gate.passed) FILTER (WHERE revision.id IS NOT NULL), false)
                  AS completion_evidence_passed
           FROM features feature
           LEFT JOIN feature_tasks link
             ON link.feature_id = feature.id AND link.deleted_at IS NULL
           LEFT JOIN tasks task
             ON task.id = link.task_id AND task.deleted_at IS NULL
           LEFT JOIN task_versions revision
             ON revision.task_id = task.id AND revision.version = task.version
           LEFT JOIN task_gates task_gate
             ON task_gate.task_id = task.id AND revision.id IS NOT NULL
          WHERE feature.project_id = $1 AND feature.deleted_at IS NULL
          GROUP BY feature.id
       )
       SELECT gate.feature_id, gate.total_tasks, gate.passed_tasks,
              (
                gate.total_tasks > 0
                AND gate.completion_evidence_passed
                AND NOT EXISTS (
                  SELECT 1
                    FROM issues issue
                    JOIN issue_links link
                      ON link.issue_id = issue.id AND link.deleted_at IS NULL
                   WHERE issue.max_severity = ANY(ARRAY['high','critical'])
                     AND issue.status NOT IN ('verified','closed','wont_fix','duplicate','invalid')
                     AND (
                       (link.target_type = 'feature' AND link.target_id = gate.feature_id)
                       OR
                       (link.target_type = 'task' AND EXISTS (
                         SELECT 1 FROM feature_tasks feature_task
                          WHERE feature_task.feature_id = gate.feature_id
                            AND feature_task.task_id = link.target_id
                            AND feature_task.deleted_at IS NULL
                       ))
                     )
                )
                AND NOT EXISTS (
                  SELECT 1
                    FROM issues issue
                    JOIN issue_links link
                      ON link.issue_id = issue.id AND link.deleted_at IS NULL
                   WHERE link.target_type = 'feature' AND link.target_id = gate.feature_id
                     AND link.relation_type = 'stage:acceptance'
                     AND issue.status NOT IN ('verified','closed','wont_fix','duplicate','invalid')
                )
                AND NOT EXISTS (
                  SELECT 1 FROM conflicts conflict
                   WHERE conflict.status = 'open'
                     AND EXISTS (
                       SELECT 1 FROM feature_tasks feature_task
                        WHERE feature_task.feature_id = gate.feature_id
                          AND feature_task.deleted_at IS NULL
                          AND conflict.task_ids @> ARRAY[feature_task.task_id]
                     )
                )
              ) AS allowed
         FROM feature_task_gates gate
        ORDER BY gate.feature_id`,
      [projectId],
    )
  ).rows;
  return new Map(rows.map((row) => [
    String(row.feature_id),
    {
      allowed: row.allowed === true,
      passedTasks: Number(row.passed_tasks),
      totalTasks: Number(row.total_tasks),
    },
  ]));
}

/** Build the immutable, server-observed evidence payload for one visible workflow stage. */
export async function buildFeatureStageSnapshot(
  db: Queryable,
  featureId: string,
  stage: FeatureReviewStage,
): Promise<Record<string, unknown>> {
  const currentFeatureRevision = await featureRevision(db, featureId);
  if (stage === 'feature') {
    return {
      stage,
      featureRevision: currentFeatureRevision,
      requirements: await featureRequirementEvidence(db, featureId),
    };
  }
  if (stage === 'design') {
    return { stage, featureRevision: currentFeatureRevision, ...(await designEvidence(db, featureId)) };
  }
  if (stage === 'development') {
    return { stage, featureRevision: currentFeatureRevision, ...(await developmentEvidence(db, featureId)) };
  }
  if (stage === 'verification') {
    return { stage, featureRevision: currentFeatureRevision, ...(await verificationEvidence(db, featureId)) };
  }
  return { stage, featureRevision: currentFeatureRevision, ...(await acceptanceEvidence(db, featureId)) };
}

function objectArray(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value)
    ? value.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object' && !Array.isArray(item))
    : [];
}

async function contributorRows(
  db: Queryable,
  featureId: string,
  stage: FeatureReviewStage,
): Promise<Array<Record<string, unknown>>> {
  const rows: Array<Record<string, unknown>> = [];
  const append = async (sql: string) => rows.push(...(await db.query(sql, [featureId])).rows);
  await append(
    `SELECT revision.created_by_account_id AS account_id, revision.created_by_api_key_id AS api_key_id,
            revision.created_by_agent_id AS agent_id, 'feature_revision' AS source_type, revision.id AS source_id
       FROM features feature
       JOIN feature_versions revision ON revision.feature_id = feature.id AND revision.version = feature.version
      WHERE feature.id = $1 AND feature.deleted_at IS NULL`,
  );
  if (stage === 'feature') {
    await append(
      `SELECT revision.created_by_account_id AS account_id, revision.created_by_api_key_id AS api_key_id,
              revision.created_by_agent_id AS agent_id, 'requirement_revision' AS source_type, revision.id AS source_id
         FROM requirement_features link
         JOIN requirements requirement ON requirement.id = link.requirement_id AND requirement.deleted_at IS NULL
         JOIN requirement_versions revision
           ON revision.requirement_id = requirement.id AND revision.version = requirement.version
        WHERE link.feature_id = $1 AND link.deleted_at IS NULL`,
    );
  }
  if (stage === 'design') {
    await append(
      `SELECT revision.created_by_account_id AS account_id, revision.created_by_api_key_id AS api_key_id,
              revision.created_by_agent_id AS agent_id, 'design_revision' AS source_type, revision.id AS source_id
         FROM feature_design_docs link
         JOIN design_docs design ON design.id = link.design_doc_id AND design.deleted_at IS NULL
         JOIN design_versions revision ON revision.design_doc_id = design.id AND revision.version = design.version
        WHERE link.feature_id = $1 AND link.deleted_at IS NULL
       UNION ALL
       SELECT revision.created_by_account_id, revision.created_by_api_key_id, revision.created_by_agent_id,
              'contract_revision', revision.id
         FROM feature_design_docs link
         JOIN contracts contract ON contract.design_doc_id = link.design_doc_id AND contract.deleted_at IS NULL
         JOIN contract_versions revision ON revision.contract_id = contract.id AND revision.version = contract.version
        WHERE link.feature_id = $1 AND link.deleted_at IS NULL
       UNION ALL
       SELECT baseline.frozen_by_account_id, baseline.frozen_by_api_key_id, baseline.frozen_by_agent_id,
              'contract_baseline', baseline.id
         FROM feature_design_docs link
         JOIN contracts contract ON contract.design_doc_id = link.design_doc_id AND contract.deleted_at IS NULL
         JOIN contract_baselines baseline ON baseline.id = contract.active_baseline_id
        WHERE link.feature_id = $1 AND link.deleted_at IS NULL`,
    );
  }
  if (stage === 'development' || stage === 'acceptance') {
    await append(
      `SELECT revision.created_by_account_id AS account_id, revision.created_by_api_key_id AS api_key_id,
              revision.created_by_agent_id AS agent_id, 'task_revision' AS source_type, revision.id AS source_id
         FROM feature_tasks link
         JOIN tasks task ON task.id = link.task_id AND task.deleted_at IS NULL
         JOIN task_versions revision ON revision.task_id = task.id AND revision.version = task.version
        WHERE link.feature_id = $1 AND link.deleted_at IS NULL
       UNION ALL
       SELECT changeset.submitted_by_account_id, changeset.submitted_by_api_key_id, changeset.submitted_by_agent_id,
              'changeset', changeset.id
         FROM feature_tasks link
         JOIN LATERAL (
           SELECT candidate.* FROM changesets candidate
            WHERE candidate.task_id = link.task_id AND candidate.status <> 'superseded'
            ORDER BY candidate.submitted_at DESC, candidate.id DESC LIMIT 1
         ) changeset ON true
        WHERE link.feature_id = $1 AND link.deleted_at IS NULL`,
    );
  }
  if (stage === 'verification' || stage === 'acceptance') {
    await append(
      `SELECT test_case.created_by_account_id AS account_id, test_case.created_by_api_key_id AS api_key_id,
              test_case.created_by_agent_id AS agent_id, 'test_case' AS source_type, test_case.id AS source_id
         FROM feature_tasks link
         JOIN test_cases test_case
           ON test_case.task_id = link.task_id AND test_case.is_required AND test_case.status = 'active'
        WHERE link.feature_id = $1 AND link.deleted_at IS NULL
       UNION ALL
       SELECT latest.executed_by_account_id, latest.executed_by_api_key_id, latest.executed_by_agent_id,
              'test_run', latest.id
         FROM feature_tasks link
         JOIN LATERAL (
           SELECT candidate.id FROM changesets candidate
            WHERE candidate.task_id = link.task_id AND candidate.status <> 'superseded'
            ORDER BY candidate.submitted_at DESC, candidate.id DESC LIMIT 1
         ) changeset ON true
         JOIN test_cases test_case
           ON test_case.task_id = link.task_id AND test_case.is_required AND test_case.status = 'active'
         JOIN LATERAL (
           SELECT run.* FROM test_runs run
            WHERE run.test_case_id = test_case.id AND run.changeset_id = changeset.id
            ORDER BY run.executed_at DESC, run.id DESC LIMIT 1
         ) latest ON true
        WHERE link.feature_id = $1 AND link.deleted_at IS NULL`,
    );
  }
  return rows;
}

export async function buildFeatureStageContributors(
  db: Queryable,
  featureId: string,
  stage: FeatureReviewStage,
): Promise<StageContributor[]> {
  const values = (await contributorRows(db, featureId, stage))
    .filter((row) => row.account_id != null || row.api_key_id != null || row.agent_id != null)
    .map((row) => ({
      accountId: (row.account_id as string | null) ?? null,
      apiKeyId: (row.api_key_id as string | null) ?? null,
      agentId: (row.agent_id as string | null) ?? null,
      sourceType: String(row.source_type),
      sourceId: String(row.source_id),
    }));
  const unique = new Map(values.map((value) => [
    `${value.accountId ?? ''}:${value.apiKeyId ?? ''}:${value.agentId ?? ''}:${value.sourceType}:${value.sourceId}`,
    value,
  ]));
  return [...unique.values()].sort((left, right) => (
    left.sourceType.localeCompare(right.sourceType)
      || left.sourceId.localeCompare(right.sourceId)
      || String(left.apiKeyId).localeCompare(String(right.apiKeyId))
  ));
}

async function unresolvedStageIssues(db: Queryable, featureId: string, stage: FeatureReviewStage) {
  return (
    await db.query(
      `SELECT issue.id, issue.status, issue.severity
         FROM issues issue
         JOIN issue_links link ON link.issue_id = issue.id AND link.deleted_at IS NULL
        WHERE link.target_type = 'feature' AND link.target_id = $1
          AND link.relation_type = $2
          AND issue.status NOT IN ('verified','closed','wont_fix','duplicate','invalid')
        ORDER BY issue.id`,
      [featureId, `stage:${stage}`],
    )
  ).rows;
}

const EVIDENCE_MESSAGES: Readonly<Record<string, string>> = {
  stage_issues_settled: '本阶段仍有未验证关闭的评审 Issue',
  requirements_present: '功能点必须关联至少一个需求',
  requirements_approved: '关联需求当前版本必须全部评审通过',
  designs_present: '方案设计阶段至少需要一个 DesignDoc',
  designs_frozen: '所有 DesignDoc 必须先评审通过并冻结',
  contracts_present: '方案设计阶段至少需要一个 Contract',
  contracts_frozen_with_active_baseline: '所有 Contract 必须冻结且绑定当前 active Baseline',
  tasks_present: '编码实现阶段至少需要一个开发工作项',
  current_changesets_present: '每个开发工作项必须有当前非 superseded ChangeSet',
  git_verifications_trusted: '每个当前 ChangeSet 必须具备可信 Git Verification',
  commits_present: '每个当前 ChangeSet 必须至少包含一个可信提交',
  code_reviews_approved: '每个当前 ChangeSet 的最新代码评审必须通过',
  required_test_cases_present: '每个开发工作项必须至少有一个 required TestCase',
  latest_test_runs_passed: '每个 required TestCase 在当前 ChangeSet 上的最新执行必须通过',
  completion_evidence_passed: '每个开发工作项必须满足现有完成证据门',
  high_critical_issues_settled: '完整验收前必须处理所有 high/critical Issue',
  conflicts_resolved: '完整验收前必须解决所有开放冲突',
};

export async function evaluateFeatureStageEvidenceGate(
  db: Queryable,
  featureId: string,
  stage: FeatureReviewStage,
  suppliedSnapshot?: Record<string, unknown>,
): Promise<FeatureStageEvidenceGate> {
  await loadFeature(db, featureId);
  const snapshot = suppliedSnapshot ?? await buildFeatureStageSnapshot(db, featureId, stage);
  const checks: FeatureStageEvidenceCheck[] = [];
  const stageIssues = await unresolvedStageIssues(db, featureId, stage);
  checks.push({
    code: 'stage_issues_settled',
    passed: stageIssues.length === 0,
    details: { issues: stageIssues.map((issue) => ({ issueId: issue.id, status: issue.status, severity: issue.severity })) },
  });

  if (stage === 'feature') {
    const requirements = objectArray(snapshot.requirements);
    checks.push(
      { code: 'requirements_present', passed: requirements.length > 0, details: { count: requirements.length } },
      {
        code: 'requirements_approved',
        passed: requirements.length > 0 && requirements.every((item) => (
          item.reviewStatus === 'approved' && item.reviewRevisionNumber === item.version
        )),
      },
    );
  } else if (stage === 'design') {
    const designs = objectArray(snapshot.designs);
    const contracts = objectArray(snapshot.contracts);
    checks.push(
      { code: 'designs_present', passed: designs.length > 0, details: { count: designs.length } },
      { code: 'designs_frozen', passed: designs.length > 0 && designs.every((item) => item.status === 'frozen') },
      { code: 'contracts_present', passed: contracts.length > 0, details: { count: contracts.length } },
      {
        code: 'contracts_frozen_with_active_baseline',
        passed: contracts.length > 0 && contracts.every((item) => (
          item.status === 'frozen' && typeof item.baselineId === 'string' && typeof item.baselineHash === 'string'
        )),
      },
    );
  } else if (stage === 'development') {
    const tasks = objectArray(snapshot.tasks);
    const changesets = objectArray(snapshot.changesets);
    const commits = objectArray(snapshot.commits);
    checks.push(
      { code: 'tasks_present', passed: tasks.length > 0, details: { count: tasks.length } },
      {
        code: 'current_changesets_present',
        passed: tasks.length > 0 && tasks.every((task) => changesets.some((item) => (
          item.taskId === task.taskId && typeof item.changesetId === 'string'
        ))),
      },
      {
        code: 'git_verifications_trusted',
        passed: tasks.length > 0 && changesets.length === tasks.length && changesets.every((item) => (
          item.gitStatus === 'verified'
          && typeof item.headCommitSha === 'string'
          && typeof item.treeSha === 'string'
          && typeof item.diffHash === 'string'
        )),
      },
      {
        code: 'commits_present',
        passed: tasks.length > 0 && changesets.every((item) => (
          typeof item.changesetId === 'string' && commits.some((commit) => commit.changesetId === item.changesetId)
        )),
      },
      {
        code: 'code_reviews_approved',
        passed: tasks.length > 0 && changesets.length === tasks.length && changesets.every((item) => (
          item.reviewStatus === 'approved'
          && item.codeReviewStatus === 'approved'
          && typeof item.codeReviewRoundId === 'string'
        )),
      },
    );
  } else if (stage === 'verification') {
    const cases = objectArray(snapshot.testCases);
    const taskIds = [...new Set(cases.map((item) => String(item.taskId)))];
    checks.push(
      {
        code: 'required_test_cases_present',
        passed: taskIds.length > 0 && taskIds.every((taskId) => cases.some((item) => (
          item.taskId === taskId && typeof item.testCaseId === 'string'
        ))),
        details: { taskIds },
      },
      {
        code: 'latest_test_runs_passed',
        passed: cases.length > 0
          && cases.filter((item) => typeof item.testCaseId === 'string').length > 0
          && cases.filter((item) => typeof item.testCaseId === 'string').every((item) => {
            const run = item.latestRun;
            return Boolean(run && typeof run === 'object' && !Array.isArray(run)
              && (run as Record<string, unknown>).status === 'passed');
          }),
      },
    );
  } else {
    const tasks = objectArray(snapshot.tasks);
    const completionGates = objectArray(snapshot.completionGates);
    const issues = objectArray(snapshot.issues);
    const conflicts = objectArray(snapshot.conflicts);
    const blockingHighCriticalIssues = issues.filter((item) => (
      ['high', 'critical'].includes(String(item.maxSeverity ?? item.severity))
      && !['verified', 'closed', 'wont_fix', 'duplicate', 'invalid'].includes(String(item.status))
    ));
    const blockedCompletionGates = completionGates.filter((item) => {
      const gate = item.gate;
      return !(gate && typeof gate === 'object' && !Array.isArray(gate)
        && (gate as Record<string, unknown>).passed === true);
    });
    checks.push(
      { code: 'tasks_present', passed: tasks.length > 0, details: { count: tasks.length } },
      {
        code: 'completion_evidence_passed',
        passed: tasks.length > 0 && completionGates.length === tasks.length && blockedCompletionGates.length === 0,
        details: {
          tasks: blockedCompletionGates.map((item) => {
            const gate = item.gate as Record<string, unknown> | undefined;
            return {
              taskId: item.taskId,
              taskSeq: item.taskSeq,
              missingConditions: Array.isArray(gate?.missingConditions) ? gate.missingConditions : [],
            };
          }),
        },
      },
      {
        code: 'high_critical_issues_settled',
        passed: blockingHighCriticalIssues.length === 0,
        details: {
          issues: blockingHighCriticalIssues.map((item) => ({
            issueId: item.issueId,
            issueSeq: item.issueSeq,
            status: item.status,
            severity: item.severity,
            maxSeverity: item.maxSeverity ?? item.severity,
          })),
        },
      },
      { code: 'conflicts_resolved', passed: conflicts.length === 0, details: { conflicts } },
    );
  }
  const blockers = checks.filter((check) => !check.passed).map((check) => ({
    code: check.code,
    message: EVIDENCE_MESSAGES[check.code] ?? '阶段证据不完整',
    ...(check.details ? { details: check.details } : {}),
  }));
  return { featureId, stage, allowed: blockers.length === 0, checks, blockers };
}

export async function assertFeaturesStageEntryAllowed(
  db: Queryable,
  featureIds: readonly string[],
  stage: FeatureReviewStage,
): Promise<void> {
  const ids = [...new Set(featureIds)].sort();
  if (ids.length === 0) {
    throw Errors.validation('阶段命令必须关联至少一个功能点', { stage });
  }
  const locked = await db.query(
    `SELECT id FROM features
      WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL
      ORDER BY id FOR UPDATE`,
    [ids],
  );
  if (locked.rows.length !== ids.length) throw Errors.notFound('功能点（部分 id 不存在或已删除）');
  for (const featureId of ids) await assertFeatureStageEntryAllowed(db, featureId, stage);
}

function evidenceGateConflict(gate: FeatureStageEvidenceGate): never {
  throw Errors.conflict('FEATURE_STAGE_EVIDENCE_INCOMPLETE', '本阶段事实证据尚不满足评审条件', {
    featureId: gate.featureId,
    stage: gate.stage,
    checks: gate.checks,
    blockers: gate.blockers,
  });
}

export async function assertFeatureStageEvidenceAllowed(
  db: Queryable,
  featureId: string,
  stage: FeatureReviewStage,
  snapshot?: Record<string, unknown>,
): Promise<FeatureStageEvidenceGate> {
  const gate = await evaluateFeatureStageEvidenceGate(db, featureId, stage, snapshot);
  if (!gate.allowed) evidenceGateConflict(gate);
  return gate;
}

async function stageRevisionForRound(db: Queryable, reviewRoundId: string): Promise<StageRevisionRow & {
  project_id: string;
  target_id: string;
  target_stage: FeatureReviewStage;
  round_status: string;
}> {
  const row = (
    await db.query(
      `SELECT revision.*, round.project_id, round.target_id, round.target_stage, round.status AS round_status
         FROM review_rounds round
         JOIN feature_stage_revisions revision ON revision.id = round.revision_id
        WHERE round.id = $1 AND round.target_type = 'feature'`,
      [reviewRoundId],
    )
  ).rows[0];
  if (!row) throw Errors.notFound('功能点阶段评审 Revision', reviewRoundId);
  return row as StageRevisionRow & {
    project_id: string;
    target_id: string;
    target_stage: FeatureReviewStage;
    round_status: string;
  };
}

export async function getFeatureStageReviewContext(db: Queryable, reviewRoundId: string) {
  const revision = await stageRevisionForRound(db, reviewRoundId);
  return {
    reviewRoundId,
    projectId: revision.project_id,
    featureId: revision.feature_id,
    stage: revision.stage,
    revision: {
      id: revision.id,
      revisionNumber: revision.revision_number,
      basisReviewRoundId: revision.basis_review_round_id,
      evidenceHash: revision.evidence_hash,
      contentHash: revision.content_hash,
      snapshot: revision.snapshot_json,
      contributors: revision.contributor_principals_json ?? [],
    },
  };
}

export async function assertFeatureStageReviewerIndependent(
  db: Queryable,
  auth: AuthContext,
  reviewRound: Record<string, unknown>,
): Promise<void> {
  const revision = await stageRevisionForRound(db, reviewRound.id as string);
  for (const contributor of revision.contributor_principals_json ?? []) {
    await assertNotSameActor(db, revision.project_id, {
      accountId: contributor.accountId,
      apiKeyId: contributor.apiKeyId,
      agentId: contributor.agentId,
    }, auth);
  }
}

export async function assertFeatureStageReviewDecisionCurrent(
  db: Queryable,
  reviewRound: Record<string, unknown>,
): Promise<void> {
  const revision = await stageRevisionForRound(db, reviewRound.id as string);
  const stage = revision.stage;
  const entry = await evaluateFeatureStageEntryGate(db, revision.feature_id, stage);
  if (!entry.allowed || revision.basis_review_round_id !== entry.approvedReviewRoundId) {
    throw Errors.conflict('FEATURE_STAGE_REVIEW_BASIS_STALE', '阶段评审绑定的前序批准已失效', {
      featureId: revision.feature_id,
      stage,
      boundReviewRoundId: revision.basis_review_round_id,
      currentReviewRoundId: entry.approvedReviewRoundId,
      blockers: entry.blockers,
    });
  }
  const currentSnapshot = await buildFeatureStageSnapshot(db, revision.feature_id, stage);
  const currentHash = sha256Json(currentSnapshot);
  if (currentHash !== revision.evidence_hash) {
    throw Errors.conflict('FEATURE_STAGE_REVIEW_STALE', '开放评审轮次期间阶段事实证据已变化', {
      featureId: revision.feature_id,
      stage,
      reviewedEvidenceHash: revision.evidence_hash,
      currentEvidenceHash: currentHash,
    });
  }
  await assertFeatureStageEvidenceAllowed(db, revision.feature_id, stage, currentSnapshot);
}

async function latestStageRound(
  db: Queryable,
  featureId: string,
  stage: FeatureReviewStage,
): Promise<LatestStageRoundRow | null> {
  const row = (
    await db.query(
      `SELECT revision.*,
              round.id AS review_round_id,
              round.round_number AS review_round_number,
              round.status AS review_status,
              round.submitted_at,
              round.closed_at,
              round.submitted_by_account_id,
              round.submitted_by_api_key_id,
              round.submitted_by_agent_id
         FROM review_rounds round
         JOIN feature_stage_revisions revision ON revision.id = round.revision_id
        WHERE round.target_type = 'feature'
          AND round.target_id = $1
          AND round.target_stage = $2
        ORDER BY round.round_number DESC
        LIMIT 1`,
      [featureId, stage],
    )
  ).rows[0];
  return (row as LatestStageRoundRow | undefined) ?? null;
}

async function evaluateApprovedStage(
  db: Queryable,
  featureId: string,
  stage: FeatureReviewStage,
): Promise<{ approval: ApprovedFeatureStage | null; blocker?: FeatureStageGate['blockers'][number] }> {
  const latest = await latestStageRound(db, featureId, stage);
  if (!latest) {
    return { approval: null, blocker: { code: 'STAGE_REVIEW_MISSING', message: `${FEATURE_STAGE_LABELS[stage]}尚未评审` } };
  }
  if (latest.review_status !== 'approved') {
    return {
      approval: null,
      blocker: {
        code: 'STAGE_REVIEW_NOT_APPROVED',
        message: `${FEATURE_STAGE_LABELS[stage]}最新评审未通过`,
        details: { reviewRoundId: latest.review_round_id, status: latest.review_status },
      },
    };
  }
  const currentSnapshot = await buildFeatureStageSnapshot(db, featureId, stage);
  const currentEvidenceHash = sha256Json(currentSnapshot);
  if (currentEvidenceHash !== latest.evidence_hash) {
    return {
      approval: null,
      blocker: {
        code: 'STAGE_REVIEW_STALE',
        message: `${FEATURE_STAGE_LABELS[stage]}评审后事实证据已变化`,
        details: {
          reviewRoundId: latest.review_round_id,
          reviewedEvidenceHash: latest.evidence_hash,
          currentEvidenceHash,
        },
      },
    };
  }
  const evidenceGate = await evaluateFeatureStageEvidenceGate(db, featureId, stage, currentSnapshot);
  if (!evidenceGate.allowed) {
    return {
      approval: null,
      blocker: {
        code: 'STAGE_EVIDENCE_INVALID',
        message: `${FEATURE_STAGE_LABELS[stage]}批准后的事实门禁已失效`,
        details: { blockers: evidenceGate.blockers },
      },
    };
  }
  const predecessor = FEATURE_STAGE_PREDECESSOR[stage];
  if (predecessor) {
    const prior = await evaluateApprovedStage(db, featureId, predecessor);
    if (!prior.approval) return prior;
    if (latest.basis_review_round_id !== prior.approval.reviewRoundId) {
      return {
        approval: null,
        blocker: {
          code: 'STAGE_REVIEW_BASIS_STALE',
          message: `${FEATURE_STAGE_LABELS[stage]}未绑定当前前序批准轮次`,
          details: {
            boundReviewRoundId: latest.basis_review_round_id,
            currentReviewRoundId: prior.approval.reviewRoundId,
          },
        },
      };
    }
  }
  return {
    approval: {
      featureId,
      stage,
      reviewRoundId: latest.review_round_id,
      roundNumber: latest.review_round_number,
      revisionId: latest.id,
      revisionNumber: latest.revision_number,
      evidenceHash: latest.evidence_hash,
      currentEvidenceHash,
    },
  };
}

/** Latest approved round only when its evidence and complete predecessor chain are still current. */
export async function latestApprovedFeatureStage(
  db: Queryable,
  featureId: string,
  stage: FeatureReviewStage,
): Promise<ApprovedFeatureStage | null> {
  return (await evaluateApprovedStage(db, featureId, stage)).approval;
}

export async function evaluateFeatureStageEntryGate(
  db: Queryable,
  featureId: string,
  stage: FeatureReviewStage,
): Promise<FeatureStageGate> {
  await loadFeature(db, featureId);
  const predecessorStage = FEATURE_STAGE_PREDECESSOR[stage];
  if (!predecessorStage) {
    const requirements = await featureRequirementEvidence(db, featureId);
    const invalid = requirements.filter(
      (requirement) => requirement.reviewStatus !== 'approved'
        || requirement.reviewRevisionNumber !== requirement.version,
    );
    const blockers: FeatureStageGate['blockers'] = [];
    if (requirements.length === 0) {
      blockers.push({ code: 'FEATURE_REQUIREMENT_MISSING', message: '功能点没有关联需求' });
    }
    if (invalid.length > 0) {
      blockers.push({
        code: 'REQUIREMENT_REVIEW_REQUIRED',
        message: '关联需求的当前版本必须先通过评审',
        details: { requirementIds: invalid.map((item) => item.requirementId) },
      });
    }
    return {
      featureId,
      stage,
      predecessorStage,
      allowed: blockers.length === 0,
      approvedReviewRoundId: null,
      blockers,
    };
  }
  const evaluated = await evaluateApprovedStage(db, featureId, predecessorStage);
  return {
    featureId,
    stage,
    predecessorStage,
    allowed: Boolean(evaluated.approval),
    approvedReviewRoundId: evaluated.approval?.reviewRoundId ?? null,
    blockers: evaluated.blocker ? [evaluated.blocker] : [],
  };
}

/** Server-side command guard intended for design/dev/test/acceptance entry points. */
export async function assertFeatureStageEntryAllowed(
  db: Queryable,
  featureId: string,
  stage: FeatureReviewStage,
): Promise<FeatureStageGate> {
  const gate = await evaluateFeatureStageEntryGate(db, featureId, stage);
  if (!gate.allowed) {
    throw Errors.conflict('FEATURE_STAGE_GATE_BLOCKED', '前序阶段尚未通过有效评审', gate as unknown as Record<string, unknown>);
  }
  return gate;
}

export async function submitFeatureStageReview(
  client: pg.PoolClient,
  auth: AuthContext,
  featureId: string,
  stage: FeatureReviewStage,
) {
  const feature = await loadFeature(client, featureId, true);
  const gate = await assertFeatureStageEntryAllowed(client, featureId, stage);
  const open = (
    await client.query(
      `SELECT id FROM review_rounds
        WHERE target_type = 'feature' AND target_id = $1 AND target_stage = $2 AND status = 'open'`,
      [featureId, stage],
    )
  ).rows[0];
  if (open) {
    throw Errors.conflict('REVIEW_ROUND_OPEN', '该阶段已有进行中的评审轮次', {
      featureId,
      stage,
      reviewRoundId: open.id,
    });
  }

  const snapshot = await buildFeatureStageSnapshot(client, featureId, stage);
  await assertFeatureStageEvidenceAllowed(client, featureId, stage, snapshot);
  const contributors = await buildFeatureStageContributors(client, featureId, stage);
  const evidenceHash = sha256Json(snapshot);
  const revisionNumber = (
    await client.query(
      `SELECT COALESCE(max(revision_number), 0)::int + 1 AS next
         FROM feature_stage_revisions WHERE feature_id = $1 AND stage = $2`,
      [featureId, stage],
    )
  ).rows[0].next as number;
  const revision = (
    await client.query(
      `INSERT INTO feature_stage_revisions
         (project_id, feature_id, stage, revision_number, basis_review_round_id,
          snapshot_json, evidence_hash, contributor_principals_json,
          created_by_account_id, created_by_api_key_id, created_by_agent_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       RETURNING *`,
      [
        feature.project_id,
        feature.id,
        stage,
        revisionNumber,
        gate.approvedReviewRoundId,
        JSON.stringify(snapshot),
        evidenceHash,
        JSON.stringify(contributors),
        auth.accountId,
        auth.apiKeyId,
        auth.agentId,
      ],
    )
  ).rows[0] as StageRevisionRow;
  const reviewRound = await openReviewRound(client, auth, {
    projectId: feature.project_id as string,
    targetType: 'feature',
    targetId: feature.id as string,
    targetStage: stage,
    revisionNumber,
  });
  await writeTimeline(client, auth, {
    projectId: feature.project_id as string,
    eventType: 'feature.stage_review_submitted',
    targetType: 'feature',
    targetId: feature.id as string,
    summary: `功能点「${String(feature.title)}」${FEATURE_STAGE_LABELS[stage]}提交第 ${reviewRound.round_number} 轮评审`,
    payload: {
      stage,
      revisionId: revision.id,
      revisionNumber,
      evidenceHash,
      reviewRoundId: reviewRound.id,
      basisReviewRoundId: gate.approvedReviewRoundId,
    },
  });
  return {
    featureId: feature.id,
    stage,
    revision: {
      id: revision.id,
      revisionNumber: revision.revision_number,
      basisReviewRoundId: revision.basis_review_round_id,
      evidenceHash: revision.evidence_hash,
      contentHash: revision.content_hash,
      snapshot: revision.snapshot_json,
      contributors: revision.contributor_principals_json ?? [],
      submittedBy: {
        accountId: auth.accountId,
        apiKeyId: auth.apiKeyId,
        agentId: auth.agentId,
      },
      createdAt: revision.created_at,
    },
    reviewRound: toReviewRound(reviewRound),
  };
}

export async function applyFeatureStageReviewDecision(
  client: pg.PoolClient,
  auth: AuthContext,
  input: {
    feature: Record<string, unknown>;
    review: Record<string, unknown>;
    reviewRound: Record<string, unknown>;
    status: 'approved' | 'changes_requested' | 'rejected';
    comments?: string;
  },
): Promise<void> {
  const stage = input.reviewRound.target_stage as FeatureReviewStage;
  if (!FEATURE_REVIEW_STAGES.includes(stage)) {
    throw Errors.conflict('INVALID_REVIEW_TARGET', '功能点阶段评审缺少有效 targetStage');
  }
  if (input.status === 'changes_requested' || input.status === 'rejected') {
    await insertIssue(client, auth, {
      projectId: input.reviewRound.project_id as string,
      title: `${FEATURE_STAGE_LABELS[stage]}评审打回：功能点「${String(input.feature.title)}」`,
      description: input.comments ?? null,
      sourceType: 'review',
      sourceId: input.review.id as string,
      severity: 'high',
      ownerAccountId: (input.feature.updated_by_account_id as string | null)
        ?? (input.feature.created_by_account_id as string | null),
      ownerAgentId: (input.feature.updated_by_agent_id as string | null)
        ?? (input.feature.created_by_agent_id as string | null),
      links: [
        { targetType: 'feature', targetId: input.feature.id as string, relationType: `stage:${stage}` },
        { targetType: 'review', targetId: input.review.id as string },
      ],
    });
  }
}

async function loadFeatureStageIssue(
  client: pg.PoolClient,
  featureId: string,
  stage: FeatureReviewStage,
  issueId: string,
) {
  const issue = (
    await client.query(
      `SELECT issue.* FROM issues issue
        WHERE issue.id = $1
          AND EXISTS (
            SELECT 1 FROM issue_links link
             WHERE link.issue_id = issue.id AND link.deleted_at IS NULL
               AND link.target_type = 'feature' AND link.target_id = $2 AND link.relation_type = $3
          )
        FOR UPDATE`,
      [issueId, featureId, `stage:${stage}`],
    )
  ).rows[0];
  if (!issue) throw Errors.notFound('功能点阶段 Issue', issueId);
  return issue;
}

export async function declareFeatureStageIssueRemediation(
  client: pg.PoolClient,
  auth: AuthContext,
  featureId: string,
  stage: FeatureReviewStage,
  issueId: string,
  note: string,
) {
  const feature = await loadFeature(client, featureId, true);
  const issue = await loadFeatureStageIssue(client, featureId, stage, issueId);
  if (!['open', 'fixing'].includes(issue.status as string)) {
    throw Errors.invalidState('只有 open/fixing 的阶段 Issue 可以声明修复', { issueId, status: issue.status });
  }
  const currentRevision = await featureRevision(client, featureId);
  await client.query(`UPDATE issues SET status = 'fixing', updated_at = now() WHERE id = $1`, [issueId]);
  const evidenceHash = sha256Json(await buildFeatureStageSnapshot(client, featureId, stage));
  const remediationNumber = (
    await client.query(
      `SELECT COALESCE(max(remediation_number), 0)::int + 1 AS next
         FROM feature_stage_issue_remediations WHERE issue_id = $1`,
      [issueId],
    )
  ).rows[0].next as number;
  const remediation = (
    await client.query(
      `INSERT INTO feature_stage_issue_remediations
         (issue_id, project_id, feature_id, stage, remediation_number, feature_revision_id,
          evidence_hash, note, declared_by_account_id, declared_by_api_key_id, declared_by_agent_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [
        issueId,
        feature.project_id,
        featureId,
        stage,
        remediationNumber,
        currentRevision.id,
        evidenceHash,
        note,
        auth.accountId,
        auth.apiKeyId,
        auth.agentId,
      ],
    )
  ).rows[0];
  await writeTimeline(client, auth, {
    projectId: feature.project_id as string,
    eventType: 'issue.resolved',
    targetType: 'issue',
    targetId: issueId,
    summary: `${FEATURE_STAGE_LABELS[stage]}阶段 Issue 已声明修复，等待独立验证`,
    payload: {
      featureId,
      stage,
      remediationId: remediation.id,
      remediationNumber,
      evidenceHash,
      fromStatus: issue.status,
      toStatus: 'fixing',
    },
  });
  return {
    id: remediation.id,
    issueId,
    featureId,
    stage,
    remediationNumber,
    featureRevisionId: remediation.feature_revision_id,
    evidenceHash,
    note,
    status: 'fixing',
    createdAt: remediation.created_at,
  };
}

export async function verifyFeatureStageIssueRemediation(
  client: pg.PoolClient,
  auth: AuthContext,
  featureId: string,
  stage: FeatureReviewStage,
  issueId: string,
  input: { remediationId: string; passed: boolean; note?: string },
) {
  const feature = await loadFeature(client, featureId, true);
  const issue = await loadFeatureStageIssue(client, featureId, stage, issueId);
  if (issue.status !== 'fixing') {
    throw Errors.invalidState('阶段 Issue 必须处于 fixing 才能验证修复', { issueId, status: issue.status });
  }
  const remediation = (
    await client.query(
      `SELECT * FROM feature_stage_issue_remediations
        WHERE id = $1 AND issue_id = $2 AND feature_id = $3 AND stage = $4 FOR UPDATE`,
      [input.remediationId, issueId, featureId, stage],
    )
  ).rows[0];
  if (!remediation) throw Errors.notFound('阶段 Issue 修复声明', input.remediationId);
  await assertNotSameActor(client, feature.project_id as string, {
    accountId: remediation.declared_by_account_id,
    apiKeyId: remediation.declared_by_api_key_id,
    agentId: remediation.declared_by_agent_id,
  }, auth);
  const currentHash = sha256Json(await buildFeatureStageSnapshot(client, featureId, stage));
  if (currentHash !== remediation.evidence_hash) {
    throw Errors.conflict('FEATURE_STAGE_REMEDIATION_STALE', '修复声明后的阶段事实已变化，必须重新声明修复', {
      issueId,
      remediationId: remediation.id,
      declaredEvidenceHash: remediation.evidence_hash,
      currentEvidenceHash: currentHash,
    });
  }
  const verification = (
    await client.query(
      `INSERT INTO feature_stage_issue_verifications
         (remediation_id, verdict, note, evidence_hash,
          verified_by_account_id, verified_by_api_key_id, verified_by_agent_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [
        remediation.id,
        input.passed ? 'passed' : 'failed',
        input.note ?? null,
        currentHash,
        auth.accountId,
        auth.apiKeyId,
        auth.agentId,
      ],
    )
  ).rows[0];
  const nextStatus = input.passed ? 'verified' : 'open';
  await client.query(`UPDATE issues SET status = $2, updated_at = now() WHERE id = $1`, [issueId, nextStatus]);
  await writeTimeline(client, auth, {
    projectId: feature.project_id as string,
    eventType: input.passed ? 'issue.verified' : 'issue.reopened',
    targetType: 'issue',
    targetId: issueId,
    summary: `${FEATURE_STAGE_LABELS[stage]}阶段 Issue 修复验证${input.passed ? '通过' : '失败'}`,
    payload: {
      featureId,
      stage,
      remediationId: remediation.id,
      verificationId: verification.id,
      passed: input.passed,
      evidenceHash: currentHash,
      fromStatus: issue.status,
      toStatus: nextStatus,
    },
  });
  return {
    id: verification.id,
    issueId,
    featureId,
    stage,
    remediationId: remediation.id,
    passed: input.passed,
    evidenceHash: currentHash,
    note: input.note ?? null,
    status: nextStatus,
    createdAt: verification.created_at,
  };
}

export async function getFeatureStageReviewSummary(
  db: Queryable,
  featureId: string,
  stage: FeatureReviewStage,
): Promise<FeatureStageReviewSummary> {
  const rows = await db.query(
    `SELECT round.id AS review_round_id, round.round_number, round.status, round.submitted_at, round.closed_at,
            revision.id AS revision_id, revision.revision_number, revision.evidence_hash,
            revision.content_hash, revision.basis_review_round_id
       FROM review_rounds round
       JOIN feature_stage_revisions revision ON revision.id = round.revision_id
      WHERE round.target_type = 'feature' AND round.target_id = $1 AND round.target_stage = $2
      ORDER BY round.round_number DESC`,
    [featureId, stage],
  );
  const latest = rows.rows[0];
  let isCurrent = Boolean(latest);
  let effectiveStatus = (latest?.status as string | undefined) ?? null;
  let invalidReason: FeatureStageReviewSummary['invalidReason'] = null;
  if (latest?.status === 'approved') {
    const evaluated = await evaluateApprovedStage(db, featureId, stage);
    isCurrent = Boolean(evaluated.approval);
    if (!isCurrent) {
      effectiveStatus = 'stale';
      invalidReason = evaluated.blocker ?? {
        code: 'STAGE_REVIEW_STALE',
        message: `${FEATURE_STAGE_LABELS[stage]}批准已失效`,
      };
    }
  }
  return {
    rounds: rows.rows.length,
    latestReviewRoundId: (latest?.review_round_id as string | undefined) ?? null,
    latestRound: (latest?.round_number as number | undefined) ?? null,
    latestStatus: (latest?.status as string | undefined) ?? null,
    revisionId: (latest?.revision_id as string | undefined) ?? null,
    revisionNumber: (latest?.revision_number as number | undefined) ?? null,
    evidenceHash: (latest?.evidence_hash as string | undefined) ?? null,
    contentHash: (latest?.content_hash as string | undefined) ?? null,
    basisReviewRoundId: (latest?.basis_review_round_id as string | undefined) ?? null,
    submittedAt: (latest?.submitted_at as string | Date | undefined) ?? null,
    closedAt: (latest?.closed_at as string | Date | undefined) ?? null,
    isCurrent,
    effectiveStatus,
    invalidReason,
  };
}

export async function loadProjectFeatureStageReviewSummaries(
  db: Queryable,
  projectId: string,
): Promise<Map<string, Partial<Record<FeatureReviewStage, FeatureStageReviewSummary>>>> {
  const rows = await db.query(
    `SELECT round.target_id AS feature_id, round.target_stage, round.id AS review_round_id, round.round_number,
            round.status, round.submitted_at, round.closed_at,
            revision.id AS revision_id, revision.revision_number, revision.evidence_hash,
            revision.content_hash, revision.basis_review_round_id
       FROM review_rounds round
       JOIN feature_stage_revisions revision ON revision.id = round.revision_id
      WHERE round.project_id = $1 AND round.target_type = 'feature'
      ORDER BY round.target_id, round.target_stage, round.round_number DESC`,
    [projectId],
  );
  const grouped = new Map<string, Map<FeatureReviewStage, typeof rows.rows>>();
  for (const row of rows.rows) {
    const featureId = row.feature_id as string;
    const stage = row.target_stage as FeatureReviewStage;
    const byStage = grouped.get(featureId) ?? new Map<FeatureReviewStage, typeof rows.rows>();
    const stageRows = byStage.get(stage) ?? [];
    stageRows.push(row);
    byStage.set(stage, stageRows);
    grouped.set(featureId, byStage);
  }
  const summaries = new Map<string, Partial<Record<FeatureReviewStage, FeatureStageReviewSummary>>>();
  for (const [featureId, byStage] of grouped) {
    const value: Partial<Record<FeatureReviewStage, FeatureStageReviewSummary>> = {};
    for (const [stage, stageRows] of byStage) {
      const latest = stageRows[0];
      let isCurrent = true;
      let effectiveStatus = latest.status as string;
      let invalidReason: FeatureStageReviewSummary['invalidReason'] = null;
      if (latest.status === 'approved') {
        const evaluated = await evaluateApprovedStage(db, featureId, stage);
        isCurrent = Boolean(evaluated.approval);
        if (!isCurrent) {
          effectiveStatus = 'stale';
          invalidReason = evaluated.blocker ?? {
            code: 'STAGE_REVIEW_STALE',
            message: `${FEATURE_STAGE_LABELS[stage]}批准已失效`,
          };
        }
      }
      value[stage] = {
        rounds: stageRows.length,
        latestReviewRoundId: latest.review_round_id,
        latestRound: latest.round_number,
        latestStatus: latest.status,
        revisionId: latest.revision_id,
        revisionNumber: latest.revision_number,
        evidenceHash: latest.evidence_hash,
        contentHash: latest.content_hash,
        basisReviewRoundId: latest.basis_review_round_id ?? null,
        submittedAt: latest.submitted_at,
        closedAt: latest.closed_at ?? null,
        isCurrent,
        effectiveStatus,
        invalidReason,
      };
    }
    summaries.set(featureId, value);
  }
  return summaries;
}
