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

/**
 * Build the canonical business graph once. Graph endpoints and canvas materialization must slice
 * this result instead of maintaining separate relationship lists.
 */
export async function buildGraphProjection(db: Queryable, projectId: string): Promise<GraphProjection> {
  const entities = await loadProjectEntities(db, projectId);
  const featureStageReviews = await loadProjectFeatureStageReviewSummaries(db, projectId);
  const featureAcceptanceReadiness = await loadProjectFeatureAcceptanceEvidenceReadiness(db, projectId);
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
                review.status, review.created_at, review.review_round_id, round.round_number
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
  development_phase: 3,
  verification_phase: 4,
  acceptance_phase: 5,
};

function initialPositions(projection: GraphProjection): Map<string, { x: number; y: number }> {
  const positions = new Map<string, { x: number; y: number }>();
  const branchTypes = new Set(['feature', 'development_phase', 'verification_phase', 'acceptance_phase']);
  const workflowFeatures = projection.nodes
    .filter((node) => node.type === 'feature')
    .sort((left, right) => {
      const leftSeq = Number(left.data.seq);
      const rightSeq = Number(right.data.seq);
      if (Number.isSafeInteger(leftSeq) && Number.isSafeInteger(rightSeq) && leftSeq !== rightSeq) {
        return leftSeq - rightSeq;
      }
      return left.sortKey.localeCompare(right.sortKey) || left.id.localeCompare(right.id);
    });
  const isWorkflow = workflowFeatures.length > 0 && projection.edges.some((edge) => edge.relationType === 'workflow_next');
  if (isWorkflow) {
    const branchY = new Map(workflowFeatures.map((feature, index) => [feature.id, 100 + index * 296]));
    const featuresByRequirement = new Map<string, string[]>();
    for (const edge of projection.edges) {
      if (edge.relationType !== 'workflow_next' || edge.sourceType !== 'requirement' || edge.targetType !== 'feature') continue;
      const ids = featuresByRequirement.get(edge.source) ?? [];
      ids.push(edge.target);
      featuresByRequirement.set(edge.source, ids);
    }
    let orphanRequirementIndex = workflowFeatures.length;
    const requirements = projection.nodes
      .filter((node) => node.type === 'requirement')
      .map((node) => {
        const rows = (featuresByRequirement.get(node.id) ?? [])
          .map((featureId) => branchY.get(featureId))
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
      if (node.type === 'requirement') {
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
export const CANVAS_PROJECTION_VERSION = 3;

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
