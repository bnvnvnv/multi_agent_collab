import { createHash } from 'node:crypto';
import type { Queryable } from '../../database/db.js';
import {
  loadProjectEntities,
  type ActiveWorkerClaim,
  type EntityRow,
  type ProjectEntities,
} from './aggregate.js';
import { statusColor, type ColorCategory } from './status-color.js';
import {
  loadProjectFeatureAcceptanceEvidenceReadiness,
  loadProjectFeatureStageReviewSummaries,
} from '../review/feature-stage-review.js';
import { canonicalJson } from '../runner/runner-jobs.js';

type WorkflowScopeType = 'requirement' | 'task';

interface WorkflowStageReviewSummary {
  rounds: number;
  hasApprovedRound: boolean;
  latestReviewRoundId: string | null;
  latestRound: number | null;
  latestStatus: string | null;
  revisionId: string;
  revisionNumber: number;
  evidenceHash: string;
  contentHash: string;
  basisReviewRoundIds: string[];
  submittedAt: string | Date | null;
  closedAt: string | Date | null;
  isCurrent: boolean;
  effectiveStatus: string | null;
  invalidReason: { code: string; message: string; details?: Record<string, unknown> } | null;
}

function workflowSnapshotHash(value: unknown): string {
  return `sha256:${createHash('sha256').update(canonicalJson(value)).digest('hex')}`;
}

export interface ProjectionContext extends Record<string, unknown> {
  projectId: string;
  entityType: string;
  entityId: string;
  taskId?: string;
  taskIds?: string[];
  requirementId?: string;
  featureId?: string;
  designDocId?: string;
  changesetId?: string;
  testCaseId?: string;
  targetType?: string;
  targetId?: string;
}

export interface ProjectionNode {
  id: string;
  type: string;
  label: string;
  status: string | null;
  aggregatedStatus: ColorCategory;
  taskId: string | null;
  context: ProjectionContext;
  sortKey: string;
  data: EntityRow;
}

export interface ProjectionEdge {
  id: string;
  source: string;
  sourceType: string;
  target: string;
  targetType: string;
  relationType: string;
  dependencyType?: string;
  severity?: string;
  conflictId?: string;
  label?: string | null;
}

export interface GraphProjection {
  projectId: string;
  nodes: ProjectionNode[];
  edges: ProjectionEdge[];
  /** Internal execution facts consumed by the compact workflow projection, never serialized directly. */
  activeWorkerClaims?: ActiveWorkerClaim[];
}

interface RelationRow {
  [key: string]: unknown;
}

const typeAliases: Record<string, string> = {
  design: 'design_doc',
  designdoc: 'design_doc',
  change_set: 'changeset',
  testcase: 'test_case',
  testrun: 'test_run',
  changerequest: 'change_request',
  api_contract: 'contract',
  data_contract: 'contract',
  page_contract: 'contract',
  job_contract: 'contract',
  integration_contract: 'contract',
};

function canonicalType(value: unknown): string {
  const raw = String(value ?? '').toLowerCase();
  return typeAliases[raw] ?? raw;
}

function nodeKey(type: string, id: string): string {
  return `${type}:${id}`;
}

function edgeKey(edge: Pick<ProjectionEdge, 'sourceType' | 'source' | 'targetType' | 'target' | 'relationType'>): string {
  return `${edge.sourceType}:${edge.source}|${edge.relationType}|${edge.targetType}:${edge.target}`;
}

function toMap(rows: EntityRow[]): Map<string, EntityRow> {
  return new Map(rows.map((row) => [row.id, row]));
}

function createdSortKey(row: EntityRow): string {
  const created = row.created_at ?? row.submitted_at ?? row.executed_at ?? row.committed_at ?? '';
  return `${String(created)}:${row.id}`;
}

function rowLabel(type: string, row: EntityRow): string {
  if (type === 'commit') {
    const sha = String(row.commit_sha ?? 'commit').slice(0, 12);
    return row.commit_message ? `${sha} ${String(row.commit_message)}` : sha;
  }
  if (type === 'impact_area') return `${String(row.area_type)}:${String(row.area_key)}`;
  if (type === 'test_run') return `test_run:${String(row.status)}`;
  if (type === 'review') return `review:${String(row.status)}`;
  return String(row.title ?? row.name ?? row.diff_summary ?? row.id);
}

function ownColor(entities: ProjectEntities, type: string, row: EntityRow): ColorCategory {
  if (['requirement', 'feature', 'design_doc', 'contract', 'task', 'changeset', 'issue'].includes(type)) {
    return entities.aggOf(type, row.id);
  }
  return row.status ? statusColor(type, String(row.status)) : 'gray';
}

function contextFor(
  projectId: string,
  type: string,
  row: EntityRow,
  taskIds: string[] = [],
): ProjectionContext {
  const sortedTaskIds = [...new Set(taskIds)].sort();
  const context: ProjectionContext = {
    projectId,
    entityType: type,
    entityId: row.id,
  };
  if (sortedTaskIds.length) {
    context.taskIds = sortedTaskIds;
    if (sortedTaskIds.length === 1) context.taskId = sortedTaskIds[0];
  }
  if (type === 'requirement') context.requirementId = row.id;
  if (type === 'feature') context.featureId = row.id;
  if (type === 'design_doc') context.designDocId = row.id;
  if (type === 'task') context.taskId = row.id;
  if (type === 'changeset') context.changesetId = row.id;
  if (type === 'test_case') context.testCaseId = row.id;
  if (type === 'test_run') {
    context.testCaseId = String(row.test_case_id);
    if (row.changeset_id) context.changesetId = String(row.changeset_id);
  }
  if (type === 'review' || type === 'issue' || type === 'change_request') {
    if (row.target_type) context.targetType = canonicalType(row.target_type);
    if (row.target_id) context.targetId = String(row.target_id);
  }
  return context;
}

function reviewTargetKey(type: unknown, id: unknown, stage: unknown): string {
  return `${String(type)}:${String(id)}:${stage == null ? '' : String(stage)}`;
}

function workflowStageKey(scopeType: unknown, scopeId: unknown, stage: unknown): string {
  return `${String(scopeType)}:${String(scopeId)}:${String(stage)}`;
}

function appendRow<T>(map: Map<string, T[]>, key: string, value: T): void {
  const values = map.get(key) ?? [];
  values.push(value);
  map.set(key, values);
}

async function sequentialQueries(
  queries: Array<() => Promise<{ rows: any[] }>>,
): Promise<Array<{ rows: any[] }>> {
  const results: Array<{ rows: any[] }> = [];
  for (const query of queries) results.push(await query());
  return results;
}

export async function loadProjectCurrentWorkflowSnapshots(
  db: Queryable,
  projectId: string,
): Promise<Map<string, Record<string, unknown>>> {
  const [
    nativeResult,
    designFeatureResult,
    designDocResult,
    designContractResult,
    requirementTaskResult,
    splitTaskResult,
    featureCoverageResult,
    impactResult,
    dependencyResult,
    contractLinkResult,
    deliveryResult,
    testResult,
    passedRunResult,
    issueResult,
    conflictResult,
    invalidBaselineResult,
  ] = await sequentialQueries([
    () => db.query(
      `SELECT 'requirement'::text AS scope_type, target.id AS scope_id, target.version,
              revision.id AS revision_id, revision.content_hash
         FROM requirements target
         JOIN requirement_versions revision
           ON revision.requirement_id = target.id AND revision.version = target.version
        WHERE target.project_id = $1 AND target.deleted_at IS NULL
       UNION ALL
       SELECT 'task'::text, target.id, target.version, revision.id, revision.content_hash
         FROM tasks target
         JOIN task_versions revision ON revision.task_id = target.id AND revision.version = target.version
        WHERE target.project_id = $1 AND target.deleted_at IS NULL
       ORDER BY scope_type, scope_id`,
      [projectId],
    ),
    () => db.query(
      `SELECT link.requirement_id, feature.id AS feature_id, feature.version AS feature_version,
              revision.id AS revision_id, revision.content_hash, link.acceptance_criteria_ids
         FROM requirement_features link
         JOIN requirements requirement ON requirement.id = link.requirement_id AND requirement.project_id = $1
         JOIN features feature ON feature.id = link.feature_id AND feature.deleted_at IS NULL
         JOIN feature_versions revision ON revision.feature_id = feature.id AND revision.version = feature.version
        WHERE link.deleted_at IS NULL ORDER BY link.requirement_id, feature.id`,
      [projectId],
    ),
    () => db.query(
      `SELECT DISTINCT requirement_feature.requirement_id, design.id AS design_doc_id,
              design.version AS design_version, revision.id AS revision_id, revision.content_hash
         FROM requirement_features requirement_feature
         JOIN requirements requirement
           ON requirement.id = requirement_feature.requirement_id AND requirement.project_id = $1
         JOIN feature_design_docs feature_design
           ON feature_design.feature_id = requirement_feature.feature_id AND feature_design.deleted_at IS NULL
         JOIN design_docs design ON design.id = feature_design.design_doc_id AND design.deleted_at IS NULL
         JOIN design_versions revision ON revision.design_doc_id = design.id AND revision.version = design.version
        WHERE requirement_feature.deleted_at IS NULL
        ORDER BY requirement_feature.requirement_id, design.id`,
      [projectId],
    ),
    () => db.query(
      `SELECT DISTINCT requirement_feature.requirement_id, contract.id AS contract_id,
              contract.version AS contract_version, revision.id AS revision_id, revision.content_hash,
              baseline.id AS baseline_id, baseline.content_hash AS baseline_hash
         FROM requirement_features requirement_feature
         JOIN requirements requirement
           ON requirement.id = requirement_feature.requirement_id AND requirement.project_id = $1
         JOIN feature_design_docs feature_design
           ON feature_design.feature_id = requirement_feature.feature_id AND feature_design.deleted_at IS NULL
         JOIN contracts contract ON contract.design_doc_id = feature_design.design_doc_id AND contract.deleted_at IS NULL
         JOIN contract_versions revision ON revision.contract_id = contract.id AND revision.version = contract.version
         LEFT JOIN contract_baselines baseline ON baseline.id = contract.active_baseline_id
        WHERE requirement_feature.deleted_at IS NULL
        ORDER BY requirement_feature.requirement_id, contract.id`,
      [projectId],
    ),
    () => db.query(
      `SELECT relation.requirement_id, relation.task_id
         FROM (
           SELECT direct.requirement_id, direct.task_id
             FROM task_requirements direct
             JOIN requirements requirement ON requirement.id = direct.requirement_id AND requirement.project_id = $1
            WHERE direct.deleted_at IS NULL
           UNION
           SELECT requirement_feature.requirement_id, feature_task.task_id
             FROM requirement_features requirement_feature
             JOIN requirements requirement
               ON requirement.id = requirement_feature.requirement_id AND requirement.project_id = $1
             JOIN feature_tasks feature_task
               ON feature_task.feature_id = requirement_feature.feature_id AND feature_task.deleted_at IS NULL
            WHERE requirement_feature.deleted_at IS NULL
         ) relation
        ORDER BY relation.requirement_id, relation.task_id`,
      [projectId],
    ),
    () => db.query(
      `SELECT task.id AS task_id, task.version, task.goal, task.boundary_json,
              task.completion_criteria, task.test_requirements_json, task.deliverables_json,
              revision.id AS revision_id, revision.content_hash
         FROM tasks task
         JOIN task_versions revision ON revision.task_id = task.id AND revision.version = task.version
        WHERE task.project_id = $1 AND task.deleted_at IS NULL ORDER BY task.id`,
      [projectId],
    ),
    () => db.query(
      `SELECT requirement_feature.requirement_id, feature.id AS feature_id,
              requirement_feature.acceptance_criteria_ids,
              COALESCE(array_agg(feature_task.task_id ORDER BY feature_task.task_id)
                FILTER (WHERE feature_task.task_id IS NOT NULL), ARRAY[]::uuid[]) AS task_ids
         FROM requirement_features requirement_feature
         JOIN requirements requirement
           ON requirement.id = requirement_feature.requirement_id AND requirement.project_id = $1
         JOIN features feature ON feature.id = requirement_feature.feature_id AND feature.deleted_at IS NULL
         LEFT JOIN feature_tasks feature_task
           ON feature_task.feature_id = feature.id AND feature_task.deleted_at IS NULL
        WHERE requirement_feature.deleted_at IS NULL
        GROUP BY requirement_feature.requirement_id, feature.id, requirement_feature.acceptance_criteria_ids
        ORDER BY requirement_feature.requirement_id, feature.id`,
      [projectId],
    ),
    () => db.query(
      `SELECT area.task_id, area.area_type, area.area_key, area.change_type, area.description
         FROM impact_areas area JOIN tasks task ON task.id = area.task_id
        WHERE task.project_id = $1 AND task.deleted_at IS NULL
        ORDER BY area.task_id, area.area_type, area.area_key, area.change_type`,
      [projectId],
    ),
    () => db.query(
      `SELECT dependency.source_task_id, dependency.target_task_id,
              dependency.relation_type, dependency.description, target.status AS target_status
         FROM task_dependencies dependency
         JOIN tasks source ON source.id = dependency.source_task_id AND source.project_id = $1
         JOIN tasks target ON target.id = dependency.target_task_id AND target.deleted_at IS NULL
        WHERE source.deleted_at IS NULL
        ORDER BY dependency.source_task_id, dependency.target_task_id, dependency.relation_type`,
      [projectId],
    ),
    () => db.query(
      `SELECT link.task_id, link.contract_id, link.baseline_id, link.relation_type
         FROM task_contract_links link JOIN tasks task ON task.id = link.task_id
        WHERE task.project_id = $1 AND task.deleted_at IS NULL AND link.deleted_at IS NULL
        ORDER BY link.task_id, link.contract_id, link.relation_type`,
      [projectId],
    ),
    () => db.query(
      `SELECT task.id AS task_id, project.ci_required, project.machine_acceptance_required,
              changeset.id AS changeset_id, changeset.review_status, changeset.context_snapshot_id,
              verification.id AS git_verification_id, verification.status AS git_status,
              verification.head_commit_sha, verification.tree_sha, verification.diff_hash,
              development_review.id AS development_review_round_id,
              development_review.status AS development_review_status,
              latest_ci.id AS ci_run_id, latest_ci.status AS ci_status,
              latest_ci.trust_status AS ci_trust_status,
              trusted_ci.id AS trusted_ci_run_id, trusted_ci.status AS trusted_ci_status,
              context.id AS current_context_snapshot_id, context.is_stale AS context_snapshot_stale
         FROM tasks task
         JOIN projects project ON project.id = task.project_id
         LEFT JOIN LATERAL (
           SELECT candidate.* FROM changesets candidate
            WHERE candidate.task_id = task.id AND candidate.status <> 'superseded'
            ORDER BY candidate.submitted_at DESC, candidate.id DESC LIMIT 1
         ) changeset ON true
         LEFT JOIN git_verifications verification ON verification.id = changeset.git_verification_id
         LEFT JOIN LATERAL (
           SELECT candidate.id, candidate.status
             FROM review_rounds candidate
            WHERE candidate.target_type = 'task' AND candidate.target_id = task.id
              AND candidate.target_stage = 'development'
            ORDER BY candidate.round_number DESC LIMIT 1
         ) development_review ON true
         LEFT JOIN LATERAL (
           SELECT candidate.id, candidate.status, candidate.trust_status
             FROM ci_runs candidate WHERE candidate.changeset_id = changeset.id
            ORDER BY candidate.created_at DESC, candidate.id DESC LIMIT 1
         ) latest_ci ON true
         LEFT JOIN LATERAL (
           SELECT candidate.id, candidate.status
             FROM ci_runs candidate
             JOIN runner_attestations attestation
               ON attestation.id = candidate.attestation_id AND attestation.status = 'verified'
            WHERE candidate.changeset_id = changeset.id AND candidate.trust_status = 'verified'
              AND NOT EXISTS (
                SELECT 1 FROM runner_attestation_trust_revocations revocation
                 WHERE revocation.attestation_id = attestation.id
              )
            ORDER BY candidate.created_at DESC LIMIT 1
         ) trusted_ci ON true
         LEFT JOIN context_snapshots context
           ON context.id = changeset.context_snapshot_id AND context.task_id = task.id
        WHERE task.project_id = $1 AND task.deleted_at IS NULL ORDER BY task.id`,
      [projectId],
    ),
    () => db.query(
      `WITH active_changeset AS (
         SELECT DISTINCT ON (candidate.task_id) candidate.task_id, candidate.id
           FROM changesets candidate
           JOIN tasks task ON task.id = candidate.task_id AND task.project_id = $1
          WHERE candidate.status <> 'superseded'
          ORDER BY candidate.task_id, candidate.submitted_at DESC, candidate.id DESC
       )
       SELECT test_case.task_id, test_case.id AS test_case_id, test_case.title,
              test_case.status AS test_case_status, test_case.priority,
              test_case.acceptance_criteria_id, test_case.execution_spec,
              latest.id AS latest_run_id, latest.status AS latest_status,
              latest.executed_commit_sha, latest.trust_status, latest.attestation_id,
              (test_case.execution_spec IS NOT NULL) AS machine_verifiable,
              latest.machine_verified AS latest_machine
         FROM test_cases test_case
         JOIN tasks task ON task.id = test_case.task_id AND task.project_id = $1
         LEFT JOIN active_changeset ON active_changeset.task_id = test_case.task_id
         LEFT JOIN LATERAL (
           SELECT run.id, run.status, run.executed_commit_sha, run.trust_status, run.attestation_id,
                  (run.status = 'passed' AND run.trust_status = 'verified'
                   AND run.executed_commit_sha IS NOT NULL AND attestation.status = 'verified'
                   AND NOT EXISTS (
                     SELECT 1 FROM runner_attestation_trust_revocations revocation
                      WHERE revocation.attestation_id = attestation.id
                   )) AS machine_verified
             FROM test_runs run
             LEFT JOIN runner_attestations attestation ON attestation.id = run.attestation_id
            WHERE run.test_case_id = test_case.id
              AND run.changeset_id IS NOT DISTINCT FROM active_changeset.id
            ORDER BY run.executed_at DESC, run.id DESC LIMIT 1
         ) latest ON true
        WHERE test_case.is_required AND test_case.status = 'active'
        ORDER BY test_case.task_id, test_case.id`,
      [projectId],
    ),
    () => db.query(
      `WITH active_changeset AS (
         SELECT DISTINCT ON (candidate.task_id) candidate.task_id, candidate.id
           FROM changesets candidate
           JOIN tasks task ON task.id = candidate.task_id AND task.project_id = $1
          WHERE candidate.status <> 'superseded'
          ORDER BY candidate.task_id, candidate.submitted_at DESC, candidate.id DESC
       )
       SELECT active_changeset.task_id,
              count(run.id) FILTER (WHERE run.status = 'passed')::int AS passed_runs
         FROM active_changeset LEFT JOIN test_runs run ON run.changeset_id = active_changeset.id
        GROUP BY active_changeset.task_id`,
      [projectId],
    ),
    () => db.query(
      `SELECT link.target_id AS task_id, issue.id, issue.title, issue.severity,
              issue.max_severity, issue.status,
              EXISTS (
                SELECT 1 FROM reviews source_review
                 WHERE issue.source_type = 'review' AND source_review.id = issue.source_id
                   AND issue.status IN ('open','fixing')
                   AND source_review.target_type = 'task' AND source_review.target_id = link.target_id
                   AND source_review.target_stage = 'acceptance'
                   AND source_review.status IN ('changes_requested','rejected')
              ) AS own_acceptance_rejection
         FROM issues issue
         JOIN issue_links link ON link.issue_id = issue.id AND link.deleted_at IS NULL
         JOIN tasks task
           ON link.target_type = 'task' AND link.target_id = task.id AND task.project_id = $1
        WHERE issue.project_id = task.project_id
          AND issue.max_severity = ANY(ARRAY['critical','high']::text[])
          AND NOT (
            (issue.status = 'closed' AND issue.current_resolution_id IS NOT NULL AND EXISTS (
              SELECT 1 FROM issue_verifications verification
               WHERE verification.issue_id = issue.id
                 AND verification.resolution_id = issue.current_resolution_id
                 AND verification.verdict = 'passed' AND verification.trust_status = 'trusted'
                 AND NOT EXISTS (
                   SELECT 1 FROM issue_verification_evidences evidence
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
            OR (issue.status IN ('wont_fix','duplicate','invalid') AND EXISTS (
              SELECT 1 FROM issue_risk_acceptances acceptance
               WHERE acceptance.issue_id = issue.id AND acceptance.verdict = issue.status
            ))
          )
        ORDER BY link.target_id, issue.id`,
      [projectId],
    ),
    () => db.query(
      `SELECT conflict.id, conflict.conflict_type, conflict.area_type,
              conflict.area_identifier, conflict.task_ids
         FROM conflicts conflict
        WHERE conflict.project_id = $1 AND conflict.status = 'open' AND conflict.severity = 'critical'
        ORDER BY conflict.id`,
      [projectId],
    ),
    () => db.query(
      `SELECT link.task_id, link.contract_id, link.baseline_id,
              baseline.status AS baseline_status, contract.status AS contract_status,
              contract.active_baseline_id
         FROM task_contract_links link
         JOIN tasks task ON task.id = link.task_id AND task.project_id = $1
         LEFT JOIN contract_baselines baseline ON baseline.id = link.baseline_id
         LEFT JOIN contracts contract ON contract.id = link.contract_id AND contract.deleted_at IS NULL
        WHERE link.deleted_at IS NULL
          AND (baseline.id IS NULL OR baseline.status <> 'active' OR contract.status <> 'frozen'
               OR contract.active_baseline_id IS DISTINCT FROM baseline.id)
        ORDER BY link.task_id, link.contract_id, link.baseline_id`,
      [projectId],
    ),
  ]);

  const native = new Map<string, Record<string, unknown>>();
  for (const row of nativeResult.rows as Array<Record<string, unknown>>) {
    native.set(`${row.scope_type}:${row.scope_id}`, {
      id: row.revision_id,
      version: row.version,
      contentHash: row.content_hash,
    });
  }
  const designFeatures = new Map<string, Array<Record<string, unknown>>>();
  for (const row of designFeatureResult.rows as Array<Record<string, unknown>>) {
    appendRow(designFeatures, String(row.requirement_id), {
      featureId: row.feature_id, version: row.feature_version,
      revisionId: row.revision_id, contentHash: row.content_hash,
      acceptanceCriteriaIds: row.acceptance_criteria_ids ?? [],
    });
  }
  const designDocs = new Map<string, Array<Record<string, unknown>>>();
  for (const row of designDocResult.rows as Array<Record<string, unknown>>) {
    appendRow(designDocs, String(row.requirement_id), {
      designDocId: row.design_doc_id, version: row.design_version,
      revisionId: row.revision_id, contentHash: row.content_hash,
    });
  }
  const designContracts = new Map<string, Array<Record<string, unknown>>>();
  for (const row of designContractResult.rows as Array<Record<string, unknown>>) {
    appendRow(designContracts, String(row.requirement_id), {
      contractId: row.contract_id, version: row.contract_version,
      revisionId: row.revision_id, contentHash: row.content_hash,
      baselineId: row.baseline_id ?? null, baselineHash: row.baseline_hash ?? null,
    });
  }

  const taskIdsByRequirement = new Map<string, string[]>();
  for (const row of requirementTaskResult.rows as Array<Record<string, unknown>>) {
    appendRow(taskIdsByRequirement, String(row.requirement_id), String(row.task_id));
  }
  const splitTasks = new Map<string, Record<string, unknown>>();
  for (const row of splitTaskResult.rows as Array<Record<string, unknown>>) {
    splitTasks.set(String(row.task_id), {
      taskId: row.task_id, version: row.version, revisionId: row.revision_id,
      contentHash: row.content_hash, goal: row.goal, boundary: row.boundary_json,
      completionCriteria: row.completion_criteria, testRequirements: row.test_requirements_json,
      deliverables: row.deliverables_json,
    });
  }
  const featureCoverage = new Map<string, Array<Record<string, unknown>>>();
  for (const row of featureCoverageResult.rows as Array<Record<string, unknown>>) {
    appendRow(featureCoverage, String(row.requirement_id), {
      featureId: row.feature_id,
      acceptanceCriteriaIds: row.acceptance_criteria_ids ?? [],
      taskIds: row.task_ids ?? [],
    });
  }
  const impactByTask = new Map<string, Array<Record<string, unknown>>>();
  for (const row of impactResult.rows as Array<Record<string, unknown>>) {
    appendRow(impactByTask, String(row.task_id), {
      task_id: row.task_id, area_type: row.area_type, area_key: row.area_key,
      change_type: row.change_type, description: row.description,
    });
  }
  const dependenciesByTask = new Map<string, Array<Record<string, unknown>>>();
  const blockingByTask = new Map<string, Array<Record<string, unknown>>>();
  for (const row of dependencyResult.rows as Array<Record<string, unknown>>) {
    appendRow(dependenciesByTask, String(row.source_task_id), {
      source_task_id: row.source_task_id, target_task_id: row.target_task_id,
      relation_type: row.relation_type, description: row.description,
    });
    if (['blocks', 'depends_on'].includes(String(row.relation_type)) && row.target_status !== 'done') {
      appendRow(blockingByTask, String(row.source_task_id), {
        taskId: row.target_task_id, status: row.target_status,
      });
    }
  }
  const contractLinksByTask = new Map<string, Array<Record<string, unknown>>>();
  for (const row of contractLinkResult.rows as Array<Record<string, unknown>>) {
    appendRow(contractLinksByTask, String(row.task_id), {
      task_id: row.task_id, contract_id: row.contract_id,
      baseline_id: row.baseline_id, relation_type: row.relation_type,
    });
  }

  const deliveryRows = new Map(
    (deliveryResult.rows as Array<Record<string, unknown>>).map((row) => [String(row.task_id), row]),
  );
  const currentChangesets = new Map<string, Record<string, unknown> | null>();
  for (const [taskId, row] of deliveryRows) {
    currentChangesets.set(taskId, row.changeset_id ? {
      changesetId: row.changeset_id,
      contextSnapshotId: row.context_snapshot_id,
      gitVerification: {
        id: row.git_verification_id ?? null, status: row.git_status ?? null,
        headCommitSha: row.head_commit_sha ?? null, treeSha: row.tree_sha ?? null,
        diffHash: row.diff_hash ?? null,
      },
      ci: {
        required: row.ci_required === true, runId: row.ci_run_id ?? null,
        status: row.ci_status ?? null, trustStatus: row.ci_trust_status ?? null,
      },
    } : null);
  }

  const verificationTests = new Map<string, Array<Record<string, unknown>>>();
  const completionTests = new Map<string, Array<Record<string, unknown>>>();
  for (const row of testResult.rows as Array<Record<string, unknown>>) {
    const taskId = String(row.task_id);
    appendRow(verificationTests, taskId, {
      testCaseId: row.test_case_id, title: row.title, status: row.test_case_status,
      priority: row.priority, acceptanceCriteriaId: row.acceptance_criteria_id ?? null,
      executionSpec: row.execution_spec ?? null,
      latestRun: row.latest_run_id ? {
        id: row.latest_run_id, status: row.latest_status,
        executedCommitSha: row.executed_commit_sha ?? null,
        trustStatus: row.trust_status, attestationId: row.attestation_id ?? null,
      } : null,
    });
    appendRow(completionTests, taskId, {
      id: row.test_case_id, title: row.title,
      latest_status: row.latest_status ?? null,
      machine_verifiable: row.machine_verifiable === true,
      latest_machine: row.latest_machine ?? null,
    });
  }
  const passedRuns = new Map(
    (passedRunResult.rows as Array<Record<string, unknown>>)
      .map((row) => [String(row.task_id), Number(row.passed_runs)]),
  );
  const issuesByTask = new Map<string, Array<Record<string, unknown>>>();
  for (const row of issueResult.rows as Array<Record<string, unknown>>) {
    if (row.own_acceptance_rejection === true) continue;
    appendRow(issuesByTask, String(row.task_id), {
      issueId: row.id, title: row.title, severity: row.severity,
      maxSeverity: row.max_severity, status: row.status,
    });
  }
  const conflictsByTask = new Map<string, Array<Record<string, unknown>>>();
  for (const row of conflictResult.rows as Array<Record<string, unknown>>) {
    for (const taskId of (row.task_ids as unknown[] | null) ?? []) {
      appendRow(conflictsByTask, String(taskId), {
        conflictId: row.id, conflictType: row.conflict_type,
        areaType: row.area_type, areaIdentifier: row.area_identifier,
      });
    }
  }
  const invalidBaselinesByTask = new Map<string, Array<Record<string, unknown>>>();
  for (const row of invalidBaselineResult.rows as Array<Record<string, unknown>>) {
    appendRow(invalidBaselinesByTask, String(row.task_id), {
      contractId: row.contract_id, baselineId: row.baseline_id,
      baselineStatus: row.baseline_status ?? null, contractStatus: row.contract_status ?? null,
      activeBaselineId: row.active_baseline_id ?? null,
    });
  }

  const completionGate = (taskId: string) => {
    const checks: Array<Record<string, unknown>> = [];
    const row = deliveryRows.get(taskId);
    const changeset = currentChangesets.get(taskId) ?? null;
    checks.push({
      code: 'has_valid_changeset', passed: Boolean(changeset),
      details: { changesetId: changeset?.changesetId ?? null },
    });
    if (changeset && row) {
      const gitPassed = row.git_status === 'verified'
        && Boolean(row.head_commit_sha && row.tree_sha && row.diff_hash);
      checks.push({
        code: 'git_verification_verified', passed: gitPassed,
        details: {
          gitVerificationId: row.git_verification_id ?? null,
          status: row.git_status ?? null,
          headCommitSha: row.head_commit_sha ?? null,
        },
      });
      checks.push({
        code: 'code_review_approved',
        passed: row.review_status === 'approved' && row.development_review_status === 'approved',
        details: {
          reviewRoundId: row.development_review_round_id ?? null,
          reviewRoundStatus: row.development_review_status ?? null,
          targetStage: 'development',
        },
      });
      const cases = completionTests.get(taskId) ?? [];
      const failedCases = cases
        .filter((testCase) => testCase.latest_status !== 'passed')
        .map((testCase) => ({
          testCaseId: testCase.id, title: testCase.title, status: testCase.latest_status,
        }));
      checks.push({
        code: 'required_tests_passed',
        passed: (passedRuns.get(taskId) ?? 0) > 0 && failedCases.length === 0,
        details: { passedRuns: passedRuns.get(taskId) ?? 0, failedCases },
      });
      if (row.machine_acceptance_required === true) {
        const pending = cases
          .filter((testCase) => testCase.machine_verifiable
            && !(testCase.latest_status === 'passed' && testCase.latest_machine))
          .map((testCase) => ({ testCaseId: testCase.id, title: testCase.title }));
        checks.push({ code: 'machine_acceptance_passed', passed: pending.length === 0, details: { pending } });
      }
      if (row.ci_required === true) {
        checks.push({
          code: 'ci_passed', passed: row.trusted_ci_status === 'passed',
          details: { ciRunId: row.trusted_ci_run_id ?? null, status: row.trusted_ci_status ?? null },
        });
      }
      checks.push({
        code: 'context_snapshot_current',
        passed: Boolean(row.current_context_snapshot_id) && row.context_snapshot_stale !== true,
        details: { snapshotId: row.current_context_snapshot_id ?? row.context_snapshot_id ?? null },
      });
    }
    const blockingTasks = blockingByTask.get(taskId) ?? [];
    checks.push({
      code: 'hard_dependencies_done', passed: blockingTasks.length === 0,
      ...(blockingTasks.length ? { details: { blockingTasks } } : {}),
    });
    const issues = issuesByTask.get(taskId) ?? [];
    checks.push({
      code: 'critical_high_issues_closed', passed: issues.length === 0,
      details: { issues },
    });
    const conflicts = conflictsByTask.get(taskId) ?? [];
    checks.push({
      code: 'critical_conflicts_resolved', passed: conflicts.length === 0,
      ...(conflicts.length ? { details: { conflicts } } : {}),
    });
    const invalidBaselines = invalidBaselinesByTask.get(taskId) ?? [];
    checks.push({
      code: 'contract_baselines_active', passed: invalidBaselines.length === 0,
      ...(invalidBaselines.length ? { details: { invalidBaselines } } : {}),
    });
    const missingConditions = checks.filter((check) => check.passed !== true).map((check) => check.code);
    return { passed: missingConditions.length === 0, checks, missingConditions };
  };

  const snapshots = new Map<string, Record<string, unknown>>();
  for (const [scopeKey, nativeRevision] of native) {
    const [scopeType, scopeId] = scopeKey.split(':') as [WorkflowScopeType, string];
    if (scopeType === 'requirement') {
      snapshots.set(workflowStageKey(scopeType, scopeId, 'analysis'), {
        scopeType, scopeId, stage: 'analysis', nativeRevision,
      });
      snapshots.set(workflowStageKey(scopeType, scopeId, 'design'), {
        scopeType, scopeId, stage: 'design', nativeRevision,
        features: designFeatures.get(scopeId) ?? [],
        designs: designDocs.get(scopeId) ?? [],
        contracts: designContracts.get(scopeId) ?? [],
      });
      const taskIds = taskIdsByRequirement.get(scopeId) ?? [];
      snapshots.set(workflowStageKey(scopeType, scopeId, 'split'), {
        scopeType, scopeId, stage: 'split', nativeRevision,
        featureCoverage: featureCoverage.get(scopeId) ?? [],
        tasks: taskIds.map((taskId) => splitTasks.get(taskId)).filter(Boolean),
        impactAreas: taskIds.flatMap((taskId) => impactByTask.get(taskId) ?? []),
        dependencies: taskIds.flatMap((taskId) => dependenciesByTask.get(taskId) ?? []),
        contractLinks: taskIds.flatMap((taskId) => contractLinksByTask.get(taskId) ?? []),
      });
      continue;
    }
    const currentChangeset = currentChangesets.get(scopeId) ?? null;
    const requiredTests = verificationTests.get(scopeId) ?? [];
    snapshots.set(workflowStageKey(scopeType, scopeId, 'development'), {
      scopeType, scopeId, stage: 'development', nativeRevision, currentChangeset,
    });
    snapshots.set(workflowStageKey(scopeType, scopeId, 'verification'), {
      scopeType, scopeId, stage: 'verification', nativeRevision, currentChangeset, requiredTests,
    });
    snapshots.set(workflowStageKey(scopeType, scopeId, 'acceptance'), {
      scopeType, scopeId, stage: 'acceptance', nativeRevision,
      currentChangeset, requiredTests, completionGate: completionGate(scopeId),
    });
  }
  return snapshots;
}

/**
 * Load Requirement/Task stage review truth with a fixed number of project-wide queries. Currentness
 * includes immutable predecessor bases and the same stage evidence snapshot used by the command
 * service; the query count does not grow with Requirement or Task count.
 */
export async function loadProjectWorkflowStageReviewSummaries(
  db: Queryable,
  projectId: string,
  entities: ProjectEntities,
): Promise<Map<string, Record<string, WorkflowStageReviewSummary>>> {
  const [revisionResult, roundResult] = await sequentialQueries([
    () => db.query(
      `SELECT revision.id, revision.scope_type, revision.scope_id, revision.stage,
              revision.revision_number, revision.snapshot_json, revision.evidence_hash, revision.content_hash,
              revision.created_at, basis.basis_review_round_id, basis.ordinal
         FROM workflow_stage_revisions revision
         LEFT JOIN workflow_stage_revision_bases basis ON basis.revision_id = revision.id
        WHERE revision.project_id = $1
        ORDER BY revision.scope_type, revision.scope_id, revision.stage,
                 revision.revision_number DESC, basis.ordinal`,
      [projectId],
    ),
    () => db.query(
      `SELECT id, target_type, target_id, target_stage, revision_id, revision_number,
              round_number, status, submitted_at, closed_at
         FROM review_rounds
        WHERE project_id = $1
        ORDER BY target_type, target_id, target_stage NULLS FIRST, round_number`,
      [projectId],
    ),
  ]);

  type Revision = {
    id: string;
    scopeType: WorkflowScopeType;
    scopeId: string;
    stage: string;
    revisionNumber: number;
    evidenceHash: string;
    contentHash: string;
    snapshotJson?: Record<string, unknown>;
    createdAt: string | Date;
    basisReviewRoundIds: string[];
  };
  type Round = {
    id: string;
    targetType: string;
    targetId: string;
    targetStage: string | null;
    revisionId: string;
    revisionNumber: number;
    roundNumber: number;
    status: string;
    submittedAt: string | Date;
    closedAt: string | Date | null;
  };

  const revisionsById = new Map<string, Revision>();
  const latestRevisionByStage = new Map<string, Revision>();
  for (const row of revisionResult.rows as Array<Record<string, unknown>>) {
    const id = String(row.id);
    let revision = revisionsById.get(id);
    if (!revision) {
      revision = {
        id,
        scopeType: String(row.scope_type) as WorkflowScopeType,
        scopeId: String(row.scope_id),
        stage: String(row.stage),
        revisionNumber: Number(row.revision_number),
        ...(row.snapshot_json && typeof row.snapshot_json === 'object'
          ? { snapshotJson: row.snapshot_json as Record<string, unknown> }
          : {}),
        evidenceHash: String(row.evidence_hash),
        contentHash: String(row.content_hash),
        createdAt: row.created_at as string | Date,
        basisReviewRoundIds: [],
      };
      revisionsById.set(id, revision);
      const key = workflowStageKey(revision.scopeType, revision.scopeId, revision.stage);
      const latest = latestRevisionByStage.get(key);
      if (!latest || latest.revisionNumber < revision.revisionNumber) latestRevisionByStage.set(key, revision);
    }
    if (row.basis_review_round_id) revision.basisReviewRoundIds.push(String(row.basis_review_round_id));
  }

  const roundsById = new Map<string, Round>();
  const roundsByTarget = new Map<string, Round[]>();
  const latestRoundByTarget = new Map<string, Round>();
  for (const row of roundResult.rows as Array<Record<string, unknown>>) {
    const round: Round = {
      id: String(row.id),
      targetType: String(row.target_type),
      targetId: String(row.target_id),
      targetStage: row.target_stage == null ? null : String(row.target_stage),
      revisionId: String(row.revision_id),
      revisionNumber: Number(row.revision_number),
      roundNumber: Number(row.round_number),
      status: String(row.status),
      submittedAt: row.submitted_at as string | Date,
      closedAt: (row.closed_at as string | Date | null) ?? null,
    };
    roundsById.set(round.id, round);
    const key = reviewTargetKey(round.targetType, round.targetId, round.targetStage);
    const targetRounds = roundsByTarget.get(key) ?? [];
    targetRounds.push(round);
    roundsByTarget.set(key, targetRounds);
    const latest = latestRoundByTarget.get(key);
    if (!latest || latest.roundNumber < round.roundNumber) latestRoundByTarget.set(key, round);
  }

  const designEvidenceByRequirement = new Map<string, boolean>();
  const materializedDesignApprovals = [...latestRevisionByStage.values()].some(
    (revision) => revision.scopeType === 'requirement'
      && revision.stage === 'design'
      && Boolean(revision.snapshotJson),
  );
  if (materializedDesignApprovals) {
    const designEvidenceResult = await db.query(
      `SELECT requirement_feature.requirement_id, feature.id AS feature_id,
              requirement_feature.acceptance_criteria_ids,
              COALESCE(bool_or(design.status = 'frozen'), false) AS has_frozen_design,
              COALESCE(bool_or(
                design.status = 'frozen' AND contract.status = 'frozen'
                AND baseline.status = 'active'
              ), false) AS has_frozen_contract
         FROM requirement_features requirement_feature
         JOIN requirements requirement
           ON requirement.id = requirement_feature.requirement_id AND requirement.project_id = $1
         JOIN features feature
           ON feature.id = requirement_feature.feature_id AND feature.deleted_at IS NULL
         LEFT JOIN feature_design_docs feature_design
           ON feature_design.feature_id = feature.id AND feature_design.deleted_at IS NULL
         LEFT JOIN design_docs design
           ON design.id = feature_design.design_doc_id AND design.deleted_at IS NULL
         LEFT JOIN contracts contract
           ON contract.design_doc_id = design.id AND contract.deleted_at IS NULL
         LEFT JOIN contract_baselines baseline ON baseline.id = contract.active_baseline_id
        WHERE requirement_feature.deleted_at IS NULL
        GROUP BY requirement_feature.requirement_id, feature.id,
                 requirement_feature.acceptance_criteria_ids
        ORDER BY requirement_feature.requirement_id, feature.id`,
      [projectId],
    );
    const evidenceRows = new Map<string, Array<Record<string, unknown>>>();
    for (const row of designEvidenceResult.rows as Array<Record<string, unknown>>) {
      appendRow(evidenceRows, String(row.requirement_id), row);
    }
    for (const [requirementId, rows] of evidenceRows) {
      designEvidenceByRequirement.set(requirementId, rows.length > 0 && rows.every((row) => (
        Array.isArray(row.acceptance_criteria_ids)
        && row.acceptance_criteria_ids.some(
          (criterion) => typeof criterion === 'string' && criterion.trim().length > 0,
        )
        && row.has_frozen_design === true
        && row.has_frozen_contract === true
      )));
    }
  }

  const currentSnapshots = [...latestRevisionByStage.values()].some((revision) => revision.snapshotJson)
    ? await loadProjectCurrentWorkflowSnapshots(db, projectId)
    : new Map<string, Record<string, unknown>>();
  const evidenceIsCurrent = (revision: Revision): boolean => {
    if (!revision.snapshotJson) return true;
    const current = currentSnapshots.get(workflowStageKey(revision.scopeType, revision.scopeId, revision.stage));
    if (!current) return false;
    const stageSubmission = revision.snapshotJson.stageSubmission;
    const comparable = stageSubmission && typeof stageSubmission === 'object' && !Array.isArray(stageSubmission)
      ? { ...current, stageSubmission }
      : current;
    return workflowSnapshotHash(comparable) === revision.evidenceHash;
  };
  const evidenceGateAllows = (revision: Revision): boolean => {
    if (!revision.snapshotJson || revision.scopeType !== 'requirement' || revision.stage !== 'design') return true;
    return designEvidenceByRequirement.get(revision.scopeId) === true;
  };

  const currentMemo = new Map<string, boolean>();
  const currentApproval = (roundId: string, evaluating = new Set<string>()): boolean => {
    const memoized = currentMemo.get(roundId);
    if (memoized !== undefined) return memoized;
    const round = roundsById.get(roundId);
    if (!round || round.status !== 'approved' || evaluating.has(roundId)) return false;
    const targetKey = reviewTargetKey(round.targetType, round.targetId, round.targetStage);
    if (latestRoundByTarget.get(targetKey)?.id !== round.id) {
      currentMemo.set(roundId, false);
      return false;
    }

    if ((round.targetType === 'requirement' || round.targetType === 'task') && round.targetStage) {
      const latestRevision = latestRevisionByStage.get(
        workflowStageKey(round.targetType, round.targetId, round.targetStage),
      );
      if (!latestRevision || latestRevision.id !== round.revisionId) {
        currentMemo.set(roundId, false);
        return false;
      }
      if (!evidenceIsCurrent(latestRevision)) {
        currentMemo.set(roundId, false);
        return false;
      }
      if (!evidenceGateAllows(latestRevision)) {
        currentMemo.set(roundId, false);
        return false;
      }
      const requiresBasis = !(round.targetType === 'requirement' && round.targetStage === 'analysis');
      if (requiresBasis && latestRevision.basisReviewRoundIds.length === 0) {
        currentMemo.set(roundId, false);
        return false;
      }
      const nextEvaluating = new Set(evaluating).add(roundId);
      const result = latestRevision.basisReviewRoundIds.every((basisId) => currentApproval(basisId, nextEvaluating));
      currentMemo.set(roundId, result);
      return result;
    }

    if (round.targetStage == null && (round.targetType === 'requirement' || round.targetType === 'task')) {
      const target = round.targetType === 'requirement'
        ? entities.requirements.get(round.targetId)
        : entities.tasks.get(round.targetId);
      const currentVersion = Number(target?.version);
      const result = !Number.isSafeInteger(currentVersion) || currentVersion === round.revisionNumber;
      currentMemo.set(roundId, result);
      return result;
    }

    currentMemo.set(roundId, true);
    return true;
  };

  const summaries = new Map<string, Record<string, WorkflowStageReviewSummary>>();
  for (const [key, revision] of latestRevisionByStage) {
    const targetKey = reviewTargetKey(revision.scopeType, revision.scopeId, revision.stage);
    const targetRounds = roundsByTarget.get(targetKey) ?? [];
    const latestRound = latestRoundByTarget.get(targetKey) ?? null;
    const reviewTargetsLatestRevision = latestRound?.revisionId === revision.id;
    const isCurrent = Boolean(latestRound && reviewTargetsLatestRevision && (
      latestRound.status !== 'approved' || currentApproval(latestRound.id)
    ));
    let effectiveStatus: string | null = latestRound?.status ?? null;
    let invalidReason: WorkflowStageReviewSummary['invalidReason'] = null;
    if (latestRound && !reviewTargetsLatestRevision) {
      effectiveStatus = null;
      invalidReason = {
        code: 'WORKFLOW_STAGE_REVISION_UNREVIEWED',
        message: '最新阶段 Revision 尚未完成评审',
        details: { latestRevisionNumber: revision.revisionNumber, reviewedRevisionNumber: latestRound.revisionNumber },
      };
    } else if (latestRound?.status === 'approved'
      && (!evidenceIsCurrent(revision) || !evidenceGateAllows(revision))) {
      effectiveStatus = 'stale';
      invalidReason = {
        code: 'STAGE_EVIDENCE_STALE',
        message: '该阶段批准绑定的事实证据已发生变化或不再满足门禁',
        details: { revisionId: revision.id, revisionNumber: revision.revisionNumber },
      };
    } else if (latestRound?.status === 'approved' && !isCurrent) {
      effectiveStatus = 'stale';
      invalidReason = {
        code: 'PREDECESSOR_REVIEW_STALE',
        message: '该阶段所依据的前序批准已失效',
        details: { basisReviewRoundIds: revision.basisReviewRoundIds },
      };
    }
    const value: WorkflowStageReviewSummary = {
      rounds: targetRounds.length,
      hasApprovedRound: targetRounds.some((round) => round.status === 'approved'),
      latestReviewRoundId: latestRound?.id ?? null,
      latestRound: latestRound?.roundNumber ?? null,
      latestStatus: latestRound?.status ?? null,
      revisionId: revision.id,
      revisionNumber: revision.revisionNumber,
      evidenceHash: revision.evidenceHash,
      contentHash: revision.contentHash,
      basisReviewRoundIds: revision.basisReviewRoundIds,
      submittedAt: latestRound?.submittedAt ?? null,
      closedAt: latestRound?.closedAt ?? null,
      isCurrent,
      effectiveStatus,
      invalidReason,
    };
    const scopeKey = `${revision.scopeType}:${revision.scopeId}`;
    const byStage = summaries.get(scopeKey) ?? {};
    byStage[revision.stage] = value;
    summaries.set(scopeKey, byStage);
  }
  return summaries;
}

/**
 * Build the canonical business graph once. Graph endpoints and canvas materialization must slice
 * this result instead of maintaining separate relationship lists.
 */
export async function buildGraphProjection(db: Queryable, projectId: string): Promise<GraphProjection> {
  const entities = await loadProjectEntities(db, projectId);
  const featureStageReviews = await loadProjectFeatureStageReviewSummaries(db, projectId);
  const featureAcceptanceReadiness = await loadProjectFeatureAcceptanceEvidenceReadiness(db, projectId);
  const workflowStageReviews = await loadProjectWorkflowStageReviewSummaries(db, projectId, entities);
  for (const [featureId, summaries] of featureStageReviews) {
    const feature = entities.features.get(featureId);
    if (feature) feature.stage_review_summaries = summaries;
  }
  for (const [featureId, readiness] of featureAcceptanceReadiness) {
    const feature = entities.features.get(featureId);
    if (!feature) continue;
    feature.acceptance_evidence_ready = readiness.allowed;
    feature.acceptance_evidence_passed_tasks = readiness.passedTasks;
    feature.acceptance_evidence_total_tasks = readiness.totalTasks;
  }
  for (const [scopeKey, summaries] of workflowStageReviews) {
    const separator = scopeKey.indexOf(':');
    const scopeType = scopeKey.slice(0, separator);
    const scopeId = scopeKey.slice(separator + 1);
    const target = scopeType === 'requirement'
      ? entities.requirements.get(scopeId)
      : scopeType === 'task'
        ? entities.tasks.get(scopeId)
        : undefined;
    if (target) target.workflow_stage_summaries = summaries;
  }
  const repositories = toMap(
    (
      await db.query(
        `SELECT id, name, status, created_at FROM repositories WHERE project_id = $1`,
        [projectId],
      )
    ).rows,
  );
  const commits = toMap(
    (
      await db.query(
        `SELECT cr.id, cr.changeset_id, cr.commit_sha, cr.commit_message,
                cr.committed_at, cr.created_at
         FROM commit_records cr
         JOIN changesets cs ON cs.id = cr.changeset_id AND cs.project_id = $1`,
        [projectId],
      )
    ).rows,
  );
  const testCases = toMap(
    (
      await db.query(
        `SELECT id, task_id, requirement_id, feature_id, title, status, priority, is_required, created_at
         FROM test_cases WHERE project_id = $1`,
        [projectId],
      )
    ).rows,
  );
  const testRuns = toMap(
    (
      await db.query(
        `SELECT id, test_case_id, task_id, changeset_id, status, executed_at
         FROM test_runs WHERE project_id = $1`,
        [projectId],
      )
    ).rows,
  );
  const reviews = toMap(
    (
      await db.query(
        `SELECT review.id, review.target_type, review.target_id, review.target_stage,
                review.target_version, review.status, review.created_at, review.review_round_id,
                round.round_number, round.revision_number
         FROM reviews review
         LEFT JOIN review_rounds round ON round.id = review.review_round_id
         WHERE review.project_id = $1`,
        [projectId],
      )
    ).rows,
  );
  const changeRequests = toMap(
    (
      await db.query(
        `SELECT id, title, status, seq, created_at
         FROM change_requests WHERE project_id = $1`,
        [projectId],
      )
    ).rows,
  );
  const decisions = toMap(
    (
      await db.query(
        `SELECT id, title, status, created_at FROM decision_records WHERE project_id = $1`,
        [projectId],
      )
    ).rows,
  );
  const impactAreas = toMap(
    (
      await db.query(
        `SELECT id, task_id, area_type, area_key, created_at
         FROM impact_areas WHERE project_id = $1`,
        [projectId],
      )
    ).rows,
  );

  const requirementRepositories = (
    await db.query(
      `SELECT rr.requirement_id, rr.repository_id FROM requirement_repositories rr
       JOIN requirements requirement ON requirement.id = rr.requirement_id AND requirement.project_id = $1
       WHERE rr.deleted_at IS NULL`,
      [projectId],
    )
  ).rows as RelationRow[];
  const taskDesignDocs = (
    await db.query(
      `SELECT td.task_id, td.design_doc_id FROM task_design_docs td
       JOIN tasks task ON task.id = td.task_id AND task.project_id = $1
       WHERE td.deleted_at IS NULL`,
      [projectId],
    )
  ).rows as RelationRow[];
  const taskContracts = (
    await db.query(
      `SELECT tc.task_id, tc.contract_id, tc.relation_type FROM task_contract_links tc
       JOIN tasks task ON task.id = tc.task_id AND task.project_id = $1
       WHERE tc.deleted_at IS NULL`,
      [projectId],
    )
  ).rows as RelationRow[];
  const changeRequestLinks = (
    await db.query(
      `SELECT link.change_request_id, link.target_type, link.target_id, link.relation_type
       FROM change_request_links link
       JOIN change_requests request ON request.id = link.change_request_id AND request.project_id = $1
       WHERE link.deleted_at IS NULL`,
      [projectId],
    )
  ).rows as RelationRow[];

  const changesetTask = new Map<string, string>();
  for (const row of entities.changesets.values()) changesetTask.set(row.id, String(row.task_id));
  const commitTask = new Map<string, string>();
  for (const row of commits.values()) {
    const taskId = changesetTask.get(String(row.changeset_id));
    if (taskId) commitTask.set(row.id, taskId);
  }
  const testCaseTask = new Map<string, string>();
  for (const row of testCases.values()) if (row.task_id) testCaseTask.set(row.id, String(row.task_id));
  const testRunTask = new Map<string, string>();
  for (const row of testRuns.values()) {
    const taskId = row.task_id ? String(row.task_id) : testCaseTask.get(String(row.test_case_id));
    if (taskId) testRunTask.set(row.id, taskId);
  }
  const taskIdsByFeature = new Map<string, Set<string>>();
  for (const relation of entities.featureTasks) {
    const set = taskIdsByFeature.get(relation.featureId) ?? new Set<string>();
    set.add(relation.taskId);
    taskIdsByFeature.set(relation.featureId, set);
  }
  const taskIdsByRequirement = new Map<string, Set<string>>();
  for (const relation of entities.taskRequirements) {
    const set = taskIdsByRequirement.get(relation.requirementId) ?? new Set<string>();
    set.add(relation.taskId);
    taskIdsByRequirement.set(relation.requirementId, set);
  }
  for (const relation of entities.requirementFeatures) {
    const set = taskIdsByRequirement.get(relation.requirementId) ?? new Set<string>();
    for (const taskId of taskIdsByFeature.get(relation.featureId) ?? []) set.add(taskId);
    taskIdsByRequirement.set(relation.requirementId, set);
  }
  const taskIdsByDesign = new Map<string, Set<string>>();
  for (const relation of taskDesignDocs) {
    const designId = String(relation.design_doc_id);
    const set = taskIdsByDesign.get(designId) ?? new Set<string>();
    set.add(String(relation.task_id));
    taskIdsByDesign.set(designId, set);
  }
  const taskIdsByContract = new Map<string, Set<string>>();
  for (const relation of taskContracts) {
    const contractId = String(relation.contract_id);
    const set = taskIdsByContract.get(contractId) ?? new Set<string>();
    set.add(String(relation.task_id));
    taskIdsByContract.set(contractId, set);
    const designId = entities.contracts.get(contractId)?.design_doc_id;
    if (designId) {
      const designTasks = taskIdsByDesign.get(String(designId)) ?? new Set<string>();
      designTasks.add(String(relation.task_id));
      taskIdsByDesign.set(String(designId), designTasks);
    }
  }
  const taskIdsByRepository = new Map<string, Set<string>>();
  for (const relation of requirementRepositories) {
    const repositoryId = String(relation.repository_id);
    const set = taskIdsByRepository.get(repositoryId) ?? new Set<string>();
    for (const taskId of taskIdsByRequirement.get(String(relation.requirement_id)) ?? []) set.add(taskId);
    taskIdsByRepository.set(repositoryId, set);
  }

  const taskIdsForTarget = (targetTypeValue: unknown, targetIdValue: unknown): string[] => {
    const targetType = canonicalType(targetTypeValue);
    const targetId = String(targetIdValue ?? '');
    if (!targetId) return [];
    if (targetType === 'task' && entities.tasks.has(targetId)) return [targetId];
    if (targetType === 'feature') return [...(taskIdsByFeature.get(targetId) ?? [])];
    if (targetType === 'requirement') return [...(taskIdsByRequirement.get(targetId) ?? [])];
    if (targetType === 'design_doc') return [...(taskIdsByDesign.get(targetId) ?? [])];
    if (targetType === 'contract') return [...(taskIdsByContract.get(targetId) ?? [])];
    if (targetType === 'repository') return [...(taskIdsByRepository.get(targetId) ?? [])];
    if (targetType === 'changeset') return changesetTask.has(targetId) ? [changesetTask.get(targetId)!] : [];
    if (targetType === 'commit') return commitTask.has(targetId) ? [commitTask.get(targetId)!] : [];
    if (targetType === 'test_case') return testCaseTask.has(targetId) ? [testCaseTask.get(targetId)!] : [];
    if (targetType === 'test_run') return testRunTask.has(targetId) ? [testRunTask.get(targetId)!] : [];
    if (targetType === 'impact_area') {
      const taskId = impactAreas.get(targetId)?.task_id;
      return taskId ? [String(taskId)] : [];
    }
    if (targetType === 'review') {
      const review = reviews.get(targetId);
      return review ? taskIdsForTarget(review.target_type, review.target_id) : [];
    }
    return [];
  };

  const issueTaskIds = new Map<string, Set<string>>();
  for (const link of entities.issueLinks) {
    const ids = taskIdsForTarget(link.targetType, link.targetId);
    const set = issueTaskIds.get(link.issueId) ?? new Set<string>();
    for (const id of ids) set.add(id);
    issueTaskIds.set(link.issueId, set);
  }
  for (const issue of entities.issues.values()) {
    if (!issue.source_type || !issue.source_id) continue;
    const set = issueTaskIds.get(issue.id) ?? new Set<string>();
    for (const id of taskIdsForTarget(issue.source_type, issue.source_id)) set.add(id);
    issueTaskIds.set(issue.id, set);
  }
  const changeRequestTaskIds = new Map<string, Set<string>>();
  for (const link of changeRequestLinks) {
    const requestId = String(link.change_request_id);
    const set = changeRequestTaskIds.get(requestId) ?? new Set<string>();
    for (const id of taskIdsForTarget(link.target_type, link.target_id)) set.add(id);
    changeRequestTaskIds.set(requestId, set);
  }

  const nodes = new Map<string, ProjectionNode>();
  const addRows = (type: string, rows: Map<string, EntityRow>, taskIdsOf?: (row: EntityRow) => string[]) => {
    for (const row of rows.values()) {
      const taskIds = taskIdsOf?.(row) ?? [];
      const context = contextFor(projectId, type, row, taskIds);
      nodes.set(nodeKey(type, row.id), {
        id: row.id,
        type,
        label: rowLabel(type, row),
        status: row.status ? String(row.status) : null,
        aggregatedStatus: ownColor(entities, type, row),
        taskId: context.taskId ?? null,
        context,
        sortKey: createdSortKey(row),
        data: row,
      });
    }
  };

  addRows('requirement', entities.requirements);
  addRows('feature', entities.features);
  addRows('design_doc', entities.designs);
  addRows('contract', entities.contracts);
  addRows('task', entities.tasks, (row) => [row.id]);
  addRows('changeset', entities.changesets, (row) => [String(row.task_id)]);
  addRows('commit', commits, (row) => (commitTask.has(row.id) ? [commitTask.get(row.id)!] : []));
  addRows('test_case', testCases, (row) => (testCaseTask.has(row.id) ? [testCaseTask.get(row.id)!] : []));
  addRows('test_run', testRuns, (row) => (testRunTask.has(row.id) ? [testRunTask.get(row.id)!] : []));
  addRows('review', reviews, (row) => taskIdsForTarget(row.target_type, row.target_id));
  addRows('issue', entities.issues, (row) => [...(issueTaskIds.get(row.id) ?? [])]);
  addRows('change_request', changeRequests, (row) => [...(changeRequestTaskIds.get(row.id) ?? [])]);
  addRows('decision', decisions);
  addRows('repository', repositories);
  addRows('impact_area', impactAreas, (row) => [String(row.task_id)]);

  const edges = new Map<string, ProjectionEdge>();
  const addEdge = (edge: Omit<ProjectionEdge, 'id'> & { id?: string }) => {
    if (!nodes.has(nodeKey(edge.sourceType, edge.source)) || !nodes.has(nodeKey(edge.targetType, edge.target))) return;
    const key = edgeKey(edge);
    if (edges.has(key)) return;
    edges.set(key, { ...edge, id: edge.id ?? key });
  };

  for (const relation of requirementRepositories) {
    addEdge({
      sourceType: 'requirement', source: String(relation.requirement_id),
      targetType: 'repository', target: String(relation.repository_id),
      relationType: 'requirement_relates_repository',
    });
  }
  for (const relation of entities.requirementFeatures) {
    addEdge({
      sourceType: 'requirement', source: relation.requirementId,
      targetType: 'feature', target: relation.featureId,
      relationType: 'requirement_has_feature',
    });
  }
  for (const relation of entities.featureDesigns) {
    addEdge({
      sourceType: 'feature', source: relation.featureId,
      targetType: 'design_doc', target: relation.designDocId,
      relationType: 'feature_has_design',
    });
  }
  for (const contract of entities.contracts.values()) {
    if (!contract.design_doc_id) continue;
    addEdge({
      sourceType: 'design_doc', source: String(contract.design_doc_id),
      targetType: 'contract', target: contract.id,
      relationType: 'design_defines_contract',
    });
  }
  for (const relation of entities.featureTasks) {
    addEdge({
      sourceType: 'feature', source: relation.featureId,
      targetType: 'task', target: relation.taskId,
      relationType: 'feature_has_task',
    });
  }
  for (const relation of entities.taskRequirements) {
    addEdge({
      sourceType: 'requirement', source: relation.requirementId,
      targetType: 'task', target: relation.taskId,
      relationType: 'requirement_has_task',
    });
  }
  for (const relation of taskDesignDocs) {
    addEdge({
      sourceType: 'task', source: String(relation.task_id),
      targetType: 'design_doc', target: String(relation.design_doc_id),
      relationType: 'task_implements_design',
    });
  }
  for (const relation of taskContracts) {
    addEdge({
      sourceType: 'task', source: String(relation.task_id),
      targetType: 'contract', target: String(relation.contract_id),
      relationType: 'task_implements_contract',
      label: relation.relation_type ? String(relation.relation_type) : null,
    });
  }
  for (const area of impactAreas.values()) {
    addEdge({
      sourceType: 'task', source: String(area.task_id),
      targetType: 'impact_area', target: area.id,
      relationType: 'task_declares_impact',
    });
  }
  for (const dependency of entities.taskDependencies) {
    addEdge({
      id: dependency.id,
      sourceType: 'task', source: dependency.sourceTaskId,
      targetType: 'task', target: dependency.targetTaskId,
      relationType: 'task_depends_on_task',
      dependencyType: dependency.relationType,
      label: dependency.description,
    });
  }
  for (const conflict of entities.conflicts) {
    const taskIds = [...new Set(conflict.taskIds)].sort();
    for (let left = 0; left < taskIds.length; left += 1) {
      for (let right = left + 1; right < taskIds.length; right += 1) {
        addEdge({
          id: `${conflict.id}:${left}:${right}`,
          sourceType: 'task', source: taskIds[left],
          targetType: 'task', target: taskIds[right],
          relationType: 'task_conflicts_with_task',
          severity: conflict.severity,
          conflictId: conflict.id,
          label: `${conflict.conflictType}${conflict.areaIdentifier ? `:${conflict.areaIdentifier}` : ''}`,
        });
      }
    }
  }
  for (const changeset of entities.changesets.values()) {
    addEdge({
      sourceType: 'task', source: String(changeset.task_id),
      targetType: 'changeset', target: changeset.id,
      relationType: 'task_has_changeset',
    });
    if (changeset.repository_id) {
      addEdge({
        sourceType: 'changeset', source: changeset.id,
        targetType: 'repository', target: String(changeset.repository_id),
        relationType: 'changeset_targets_repository',
      });
    }
  }
  for (const commit of commits.values()) {
    addEdge({
      sourceType: 'changeset', source: String(commit.changeset_id),
      targetType: 'commit', target: commit.id,
      relationType: 'changeset_has_commit',
    });
  }
  for (const testCase of testCases.values()) {
    if (testCase.task_id) {
      addEdge({
        sourceType: 'task', source: String(testCase.task_id),
        targetType: 'test_case', target: testCase.id,
        relationType: 'task_has_test_case',
      });
    } else if (testCase.requirement_id) {
      addEdge({
        sourceType: 'requirement', source: String(testCase.requirement_id),
        targetType: 'test_case', target: testCase.id,
        relationType: 'requirement_has_test_case',
      });
    } else if (testCase.feature_id) {
      addEdge({
        sourceType: 'feature', source: String(testCase.feature_id),
        targetType: 'test_case', target: testCase.id,
        relationType: 'feature_has_test_case',
      });
    }
  }
  for (const run of testRuns.values()) {
    addEdge({
      sourceType: 'test_case', source: String(run.test_case_id),
      targetType: 'test_run', target: run.id,
      relationType: 'test_case_has_run',
    });
  }
  for (const review of reviews.values()) {
    const targetType = canonicalType(review.target_type);
    addEdge({
      sourceType: 'review', source: review.id,
      targetType, target: String(review.target_id),
      relationType: 'review_targets',
    });
  }
  for (const link of entities.issueLinks) {
    addEdge({
      sourceType: 'issue', source: link.issueId,
      targetType: canonicalType(link.targetType), target: link.targetId,
      relationType: 'issue_relates_to',
      label: link.relationType,
    });
  }
  for (const link of changeRequestLinks) {
    addEdge({
      sourceType: 'change_request', source: String(link.change_request_id),
      targetType: canonicalType(link.target_type), target: String(link.target_id),
      relationType: 'change_request_affects',
      label: link.relation_type ? String(link.relation_type) : null,
    });
  }
  // decision_records currently has no business link table. Keep project-level nodes disconnected
  // instead of inventing relationships from text or timestamps.

  return {
    projectId,
    nodes: [...nodes.values()].sort((a, b) => a.sortKey.localeCompare(b.sortKey) || a.id.localeCompare(b.id)),
    edges: [...edges.values()].sort((a, b) => a.id.localeCompare(b.id)),
    activeWorkerClaims: entities.activeWorkerClaims,
  };
}

function sliceProjection(projection: GraphProjection, keys: Set<string>): GraphProjection {
  return {
    projectId: projection.projectId,
    nodes: projection.nodes.filter((node) => keys.has(nodeKey(node.type, node.id))),
    edges: projection.edges.filter(
      (edge) => keys.has(nodeKey(edge.sourceType, edge.source)) && keys.has(nodeKey(edge.targetType, edge.target)),
    ),
    activeWorkerClaims: projection.activeWorkerClaims,
  };
}

function includeAttachments(projection: GraphProjection, keys: Set<string>): void {
  const reverseAttachmentTypes = new Set(['review_targets', 'issue_relates_to', 'change_request_affects']);
  let changed = true;
  while (changed) {
    changed = false;
    for (const edge of projection.edges) {
      const sourceKey = nodeKey(edge.sourceType, edge.source);
      const targetKey = nodeKey(edge.targetType, edge.target);
      if (reverseAttachmentTypes.has(edge.relationType) && keys.has(targetKey) && !keys.has(sourceKey)) {
        keys.add(sourceKey);
        changed = true;
      }
    }
  }
}

export function requirementProjection(projection: GraphProjection, requirementId: string): GraphProjection {
  const keys = new Set<string>([nodeKey('requirement', requirementId)]);
  const forward = new Set([
    'requirement_relates_repository',
    'requirement_has_feature',
    'requirement_has_task',
    'requirement_has_test_case',
    'feature_has_design',
    'feature_has_task',
    'feature_has_test_case',
    'design_defines_contract',
    'task_implements_design',
    'task_implements_contract',
    'task_declares_impact',
    'task_has_changeset',
    'changeset_has_commit',
    'changeset_targets_repository',
    'task_has_test_case',
    'test_case_has_run',
  ]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const edge of projection.edges) {
      if (!forward.has(edge.relationType)) continue;
      const sourceKey = nodeKey(edge.sourceType, edge.source);
      const targetKey = nodeKey(edge.targetType, edge.target);
      if (keys.has(sourceKey) && !keys.has(targetKey)) {
        keys.add(targetKey);
        changed = true;
      }
    }
  }
  includeAttachments(projection, keys);
  return sliceProjection(projection, keys);
}

export function taskProjection(projection: GraphProjection, taskId: string): GraphProjection {
  const root = nodeKey('task', taskId);
  const keys = new Set<string>([root]);
  for (const edge of projection.edges) {
    if (edge.relationType !== 'task_depends_on_task' && edge.relationType !== 'task_conflicts_with_task') continue;
    if (edge.sourceType === 'task' && edge.source === taskId) keys.add(nodeKey('task', edge.target));
    if (edge.targetType === 'task' && edge.target === taskId) keys.add(nodeKey('task', edge.source));
  }
  const rootRelations = new Set([
    'feature_has_task',
    'requirement_has_task',
    'task_implements_design',
    'task_implements_contract',
    'task_declares_impact',
    'task_has_changeset',
    'task_has_test_case',
  ]);
  for (const edge of projection.edges) {
    if (!rootRelations.has(edge.relationType)) continue;
    const sourceKey = nodeKey(edge.sourceType, edge.source);
    const targetKey = nodeKey(edge.targetType, edge.target);
    if (sourceKey === root) keys.add(targetKey);
    if (targetKey === root) keys.add(sourceKey);
  }
  const descendantRelations = new Set([
    'requirement_relates_repository',
    'feature_has_design',
    'design_defines_contract',
    'changeset_has_commit',
    'changeset_targets_repository',
    'test_case_has_run',
  ]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const edge of projection.edges) {
      if (!descendantRelations.has(edge.relationType)) continue;
      const sourceKey = nodeKey(edge.sourceType, edge.source);
      const targetKey = nodeKey(edge.targetType, edge.target);
      if (keys.has(sourceKey) && !keys.has(targetKey)) {
        keys.add(targetKey);
        changed = true;
      }
    }
  }
  includeAttachments(projection, keys);
  return sliceProjection(projection, keys);
}

export function rootProjection(projection: GraphProjection, rootType: string | null, rootId: string | null): GraphProjection {
  const type = canonicalType(rootType);
  if (!type || !rootId) return projection;
  if (type === 'requirement') return requirementProjection(projection, rootId);
  if (type === 'task') return taskProjection(projection, rootId);
  const keys = new Set<string>([nodeKey(type, rootId)]);
  includeAttachments(projection, keys);
  return sliceProjection(projection, keys);
}

const LANE: Record<string, number> = {
  repository: 0,
  decision: 0,
  requirement: 1,
  feature: 2,
  design_doc: 3,
  contract: 4,
  task: 4,
  impact_area: 5,
  changeset: 5,
  test_case: 5,
  commit: 6,
  test_run: 6,
  review: 6,
  issue: 7,
  change_request: 7,
  requirement_analysis_phase: 1,
  requirement_design_phase: 2,
  task_split_phase: 3,
  development_phase: 4,
  verification_phase: 5,
  acceptance_phase: 6,
};

function initialPositions(projection: GraphProjection): Map<string, { x: number; y: number }> {
  const positions = new Map<string, { x: number; y: number }>();
  const branchTypes = new Set(['task', 'development_phase', 'verification_phase', 'acceptance_phase']);
  const requirementPhaseTypes = new Set([
    'requirement_analysis_phase', 'requirement_design_phase', 'task_split_phase',
  ]);
  const workflowTasks = projection.nodes
    .filter((node) => node.type === 'task')
    .sort((left, right) => {
      const leftSeq = Number(left.data.seq);
      const rightSeq = Number(right.data.seq);
      if (Number.isSafeInteger(leftSeq) && Number.isSafeInteger(rightSeq) && leftSeq !== rightSeq) {
        return leftSeq - rightSeq;
      }
      return left.sortKey.localeCompare(right.sortKey) || left.id.localeCompare(right.id);
    });
  const workflowRequirements = projection.nodes
    .filter((node) => node.type === 'requirement_analysis_phase')
    .sort((left, right) => left.sortKey.localeCompare(right.sortKey) || left.id.localeCompare(right.id));
  const isWorkflow = workflowRequirements.length > 0
    && projection.edges.some((edge) => edge.relationType === 'workflow_next');
  if (isWorkflow) {
    const branchY = new Map(workflowTasks.map((task, index) => [task.id, 100 + index * 296]));
    const tasksByRequirement = new Map<string, string[]>();
    for (const edge of projection.edges) {
      if (
        edge.relationType !== 'workflow_next'
        || edge.sourceType !== 'task_split_phase'
        || edge.targetType !== 'task'
      ) continue;
      const ids = tasksByRequirement.get(edge.source) ?? [];
      ids.push(edge.target);
      tasksByRequirement.set(edge.source, ids);
    }
    let orphanRequirementIndex = workflowTasks.length;
    const requirements = workflowRequirements
      .map((node) => {
        const rows = (tasksByRequirement.get(node.id) ?? [])
          .map((taskId) => branchY.get(taskId))
          .filter((y): y is number => y !== undefined)
          .sort((left, right) => left - right);
        return {
          node,
          desiredY: rows.length > 0
            ? (rows[0] + rows[rows.length - 1]) / 2
            : 100 + orphanRequirementIndex++ * 296,
        };
      })
      .sort((left, right) => (
        left.desiredY - right.desiredY
        || left.node.sortKey.localeCompare(right.node.sortKey)
        || left.node.id.localeCompare(right.node.id)
      ));
    const blocks: Array<{ start: number; end: number; sum: number; count: number }> = [];
    // Isotonic projection keeps roots closest to their ideal branch centers while enforcing one lane pitch.
    for (const [index, requirement] of requirements.entries()) {
      blocks.push({ start: index, end: index, sum: requirement.desiredY - index * 296, count: 1 });
      while (blocks.length > 1) {
        const right = blocks.at(-1)!;
        const left = blocks.at(-2)!;
        if (left.sum / left.count <= right.sum / right.count) break;
        blocks.splice(-2, 2, {
          start: left.start,
          end: right.end,
          sum: left.sum + right.sum,
          count: left.count + right.count,
        });
      }
    }
    const requirementY = new Map<string, number>();
    for (const block of blocks) {
      const offset = Math.max(100, block.sum / block.count);
      for (let index = block.start; index <= block.end; index += 1) {
        requirementY.set(requirements[index].node.id, offset + index * 296);
      }
    }
    for (const node of projection.nodes) {
      const lane = LANE[node.type] ?? 8;
      if (branchTypes.has(node.type)) {
        positions.set(nodeKey(node.type, node.id), { x: 120 + lane * 330, y: branchY.get(node.id) ?? 100 });
        continue;
      }
      if (requirementPhaseTypes.has(node.type)) {
        positions.set(nodeKey(node.type, node.id), {
          x: 120 + lane * 330,
          y: requirementY.get(node.id) ?? 100,
        });
        continue;
      }
      positions.set(nodeKey(node.type, node.id), { x: 120 + lane * 330, y: 100 });
    }
    return positions;
  }
  const perLane = new Map<number, number>();
  for (const node of projection.nodes) {
    const lane = LANE[node.type] ?? 8;
    const index = perLane.get(lane) ?? 0;
    perLane.set(lane, index + 1);
    positions.set(nodeKey(node.type, node.id), { x: 120 + lane * 330, y: 100 + index * 210 });
  }
  return positions;
}

function canvasProjectionData(projection: GraphProjection): Map<string, Record<string, unknown>> {
  const taskStatus = new Map(
    projection.nodes
      .filter((node) => node.type === 'task')
      .map((node) => [node.id, node.status] as const),
  );
  const taskIdsByFeature = new Map<string, Set<string>>();
  const taskIdsByRequirement = new Map<string, Set<string>>();
  const featureIdsByRequirement = new Map<string, Set<string>>();
  for (const edge of projection.edges) {
    if (edge.relationType === 'feature_has_task') {
      const ids = taskIdsByFeature.get(edge.source) ?? new Set<string>();
      ids.add(edge.target);
      taskIdsByFeature.set(edge.source, ids);
    } else if (edge.relationType === 'requirement_has_task') {
      const ids = taskIdsByRequirement.get(edge.source) ?? new Set<string>();
      ids.add(edge.target);
      taskIdsByRequirement.set(edge.source, ids);
    } else if (edge.relationType === 'requirement_has_feature') {
      const ids = featureIdsByRequirement.get(edge.source) ?? new Set<string>();
      ids.add(edge.target);
      featureIdsByRequirement.set(edge.source, ids);
    }
  }
  for (const [requirementId, featureIds] of featureIdsByRequirement) {
    const taskIds = taskIdsByRequirement.get(requirementId) ?? new Set<string>();
    for (const featureId of featureIds) {
      for (const taskId of taskIdsByFeature.get(featureId) ?? []) taskIds.add(taskId);
    }
    taskIdsByRequirement.set(requirementId, taskIds);
  }

  const closedIssues = new Set(['closed', 'wont_fix', 'duplicate', 'invalid', 'verified']);
  const openIssuesByTask = new Map<string, Array<Record<string, unknown>>>();
  for (const node of projection.nodes) {
    if (node.type !== 'issue' || closedIssues.has(node.status ?? '')) continue;
    const issue = {
      id: node.id,
      seq: node.data.seq ?? null,
      severity: node.data.severity,
      status: node.status,
    };
    for (const taskId of (node.context.taskIds as string[] | undefined) ?? []) {
      const issues = openIssuesByTask.get(taskId) ?? [];
      issues.push(issue);
      openIssuesByTask.set(taskId, issues);
    }
  }

  const progress = (taskIds: Iterable<string>) => {
    const unique = [...new Set(taskIds)];
    return {
      done: unique.filter((taskId) => taskStatus.get(taskId) === 'done').length,
      total: unique.length,
    };
  };
  const result = new Map<string, Record<string, unknown>>();
  for (const node of projection.nodes) {
    const data: Record<string, unknown> = {
      label: node.label,
      status: node.status,
      aggregatedStatus: node.aggregatedStatus,
      seq: node.data.seq ?? null,
      priority: node.data.priority ?? null,
      taskId: node.taskId,
      context: node.context,
    };
    const workflow = node.data.workflow;
    if (workflow && typeof workflow === 'object' && !Array.isArray(workflow)) {
      const summary = workflow as Record<string, unknown>;
      data.workflow = summary;
      data.phase = summary.phase;
      data.phaseLabel = summary.phaseLabel;
      data.detailTarget = summary.detailTarget;
      data.review = summary.review;
      data.metrics = summary.metrics;
      data.workers = summary.workers;
      data.issues = summary.issues ?? [];
    }
    if (node.type === 'task') {
      const agentId = (node.data.assignee_agent_id as string | null) ?? null;
      data.assignee = agentId
        ? { agentId, name: (node.data.assignee_agent_name as string | null) ?? 'Agent' }
        : null;
      data.issues = data.issues ?? openIssuesByTask.get(node.id) ?? [];
    } else if (node.type === 'feature') {
      data.progress = progress(taskIdsByFeature.get(node.id) ?? []);
    } else if (node.type === 'requirement') {
      data.progress = progress(taskIdsByRequirement.get(node.id) ?? []);
    }
    result.set(nodeKey(node.type, node.id), data);
  }
  return result;
}

export interface MaterializationResult {
  insertedNodes: number;
  insertedEdges: number;
  nodeIds: Map<string, string>;
}

/** Increment whenever projection semantics change in a way that must refresh persisted views. */
export const CANVAS_PROJECTION_VERSION = 5;

export interface MaterializationOptions {
  revision: string | number;
  projectionVersion: number;
  projectProjection?: GraphProjection;
}

/** Incrementally materialize one view. Auto positions track topology; explicitly moved nodes stay locked. */
export async function materializeGraphProjection(
  db: Queryable,
  projectId: string,
  canvasViewId: string,
  projection: GraphProjection,
  options: MaterializationOptions,
): Promise<MaterializationResult> {
  const positions = initialPositions(projection);
  const projectionData = canvasProjectionData(options.projectProjection ?? projection);
  const nodeInput = projection.nodes.map((node) => {
    const key = nodeKey(node.type, node.id);
    const position = positions.get(key) ?? { x: 0, y: 0 };
    return {
      entity_type: node.type,
      entity_id: node.id,
      x: position.x,
      y: position.y,
      visual_status: node.aggregatedStatus,
      style_json: { taskId: node.taskId, context: node.context },
      projection_data: projectionData.get(key) ?? {},
      projection_sort_key: node.sortKey,
    };
  });
  const upsertedNodes = (
    await db.query(
      `WITH input AS (
         SELECT * FROM jsonb_to_recordset($3::jsonb) AS item(
           entity_type text, entity_id uuid, x numeric, y numeric, visual_status text,
           style_json jsonb, projection_data jsonb, projection_sort_key text
         )
       )
       INSERT INTO canvas_nodes
         (project_id, canvas_view_id, entity_type, entity_id, x, y, visual_status,
          style_json, projection_data, projection_sort_key)
       SELECT $1, $2, entity_type, entity_id, x, y, visual_status,
              style_json, projection_data, projection_sort_key
       FROM input
       ON CONFLICT (canvas_view_id, entity_type, entity_id)
       DO UPDATE SET x = CASE WHEN NOT canvas_nodes.position_locked THEN EXCLUDED.x ELSE canvas_nodes.x END,
                     y = CASE WHEN NOT canvas_nodes.position_locked THEN EXCLUDED.y ELSE canvas_nodes.y END,
                     visual_status = EXCLUDED.visual_status,
                     style_json = EXCLUDED.style_json,
                     projection_data = EXCLUDED.projection_data,
                     projection_sort_key = EXCLUDED.projection_sort_key
       RETURNING id, entity_type, entity_id, (xmax = 0) AS inserted`,
      [projectId, canvasViewId, JSON.stringify(nodeInput)],
    )
  ).rows as Array<Record<string, unknown>>;
  const nodeIds = new Map<string, string>(
    upsertedNodes.map((row) => [nodeKey(String(row.entity_type), String(row.entity_id)), String(row.id)]),
  );
  const insertedNodes = upsertedNodes.filter((row) => row.inserted === true).length;

  const edgeInput = projection.edges.flatMap((edge) => {
    const sourceNodeId = nodeIds.get(nodeKey(edge.sourceType, edge.source));
    const targetNodeId = nodeIds.get(nodeKey(edge.targetType, edge.target));
    if (!sourceNodeId || !targetNodeId) return [];
    return [{
      source_node_id: sourceNodeId,
      target_node_id: targetNodeId,
      relation_type: edge.relationType,
      label: edge.label ?? null,
      style_json: {
        dependencyType: edge.dependencyType,
        severity: edge.severity,
        conflictId: edge.conflictId,
        projectionEdgeId: edge.id,
      },
    }];
  });
  const upsertedEdges = (
    await db.query(
      `WITH input AS (
         SELECT * FROM jsonb_to_recordset($3::jsonb) AS item(
           source_node_id uuid, target_node_id uuid, relation_type text, label text, style_json jsonb
         )
       )
       INSERT INTO canvas_edges
         (project_id, canvas_view_id, source_node_id, target_node_id, relation_type, label, style_json)
       SELECT $1, $2, source_node_id, target_node_id, relation_type, label, style_json
       FROM input
       ON CONFLICT (canvas_view_id, source_node_id, target_node_id, relation_type)
       DO UPDATE SET label = EXCLUDED.label, style_json = EXCLUDED.style_json
       RETURNING (xmax = 0) AS inserted`,
      [projectId, canvasViewId, JSON.stringify(edgeInput)],
    )
  ).rows as Array<Record<string, unknown>>;
  const insertedEdges = upsertedEdges.filter((row) => row.inserted === true).length;

  await db.query(
    `WITH desired AS (
       SELECT * FROM jsonb_to_recordset($3::jsonb) AS item(
         source_node_id uuid, target_node_id uuid, relation_type text
       )
     )
     DELETE FROM canvas_edges edge
     WHERE edge.project_id = $1 AND edge.canvas_view_id = $2
       AND NOT EXISTS (
         SELECT 1 FROM desired
         WHERE desired.source_node_id = edge.source_node_id
           AND desired.target_node_id = edge.target_node_id
           AND desired.relation_type = edge.relation_type
       )`,
    [projectId, canvasViewId, JSON.stringify(edgeInput)],
  );
  await db.query(
    `WITH desired AS (
       SELECT * FROM jsonb_to_recordset($3::jsonb) AS item(entity_type text, entity_id uuid)
     )
     DELETE FROM canvas_nodes node
     WHERE node.project_id = $1 AND node.canvas_view_id = $2
       AND NOT EXISTS (
         SELECT 1 FROM desired
         WHERE desired.entity_type = node.entity_type AND desired.entity_id = node.entity_id
       )`,
    [projectId, canvasViewId, JSON.stringify(nodeInput)],
  );
  await db.query(
    `UPDATE canvas_views
        SET materialized_revision = $3, projection_version = $4
     WHERE id = $2 AND project_id = $1`,
    [projectId, canvasViewId, options.revision, options.projectionVersion],
  );

  return { insertedNodes, insertedEdges, nodeIds };
}
