import type { ActiveWorkerClaim, EntityRow } from './aggregate.js';
import type { ColorCategory } from './status-color.js';
import type { GraphProjection, ProjectionEdge, ProjectionNode } from './projection.js';
import type { FeatureReviewStage } from '../review/feature-stage-review.js';

type ReviewSummary = {
  rounds: number;
  latestRound: number | null;
  latestStatus: string | null;
  effectiveStatus?: string | null;
  isCurrent?: boolean;
  invalidReason?: { code: string; message: string; details?: Record<string, unknown> } | null;
};
type WorkflowMetric = { key: string; label: string; value: number; total?: number };
type DetailTarget = { entityType: string; entityId: string; taskId?: string };

type WorkerSummary = {
  agentId: string | null;
  name: string;
  role: 'analyst' | 'design' | 'dev' | 'test' | 'review';
  state: 'idle' | 'busy' | 'error' | 'celebrate';
};

type WorkerRole = WorkerSummary['role'];

type WorkflowData = {
  phase: 'requirement' | 'feature' | 'design' | 'development' | 'verification' | 'acceptance';
  phaseLabel: string;
  detailTarget: DetailTarget;
  review: ReviewSummary;
  metrics: WorkflowMetric[];
  workers: WorkerSummary[];
  issues?: Array<{ id: string; seq: unknown; severity: unknown; status: string | null }>;
};

const SETTLED_ISSUE_STATUSES = new Set(['closed', 'wont_fix', 'duplicate', 'invalid', 'verified']);
const FAILURE_STATUSES = new Set([
  'test_failed', 'review_failed', 'changes_requested', 'rejected', 'problem', 'blocked', 'context_stale', 'ci_failed',
]);
const BUSY_STATUSES = new Set([
  'submitted_for_review', 'reviewing', 'designing', 'task_splitting', 'claimed', 'in_progress', 'changeset_submitted',
  'ci_running', 'code_reviewing', 'testing', 'verifying', 'developing',
]);
const DONE_STATUSES = new Set(['approved', 'frozen', 'ready', 'passed', 'done', 'design_approved']);
const COLOR_WEIGHT: Record<ColorCategory, number> = { red: 5, orange: 4, yellow: 3, gray: 2, green: 1 };

function nodeKey(type: string, id: string): string {
  return `${type}:${id}`;
}

function stageColor(status: string): ColorCategory {
  if (FAILURE_STATUSES.has(status)) return status === 'context_stale' ? 'orange' : 'red';
  if (BUSY_STATUSES.has(status)) return 'yellow';
  if (DONE_STATUSES.has(status)) return 'green';
  return 'gray';
}

function worstColor(colors: Iterable<ColorCategory>, fallback: ColorCategory = 'gray'): ColorCategory {
  let result = fallback;
  for (const color of colors) if (COLOR_WEIGHT[color] > COLOR_WEIGHT[result]) result = color;
  return result;
}

function unclaimedWorker(status: string, role: WorkerRole): WorkerSummary {
  if (DONE_STATUSES.has(status)) {
    return { agentId: null, name: '已完成', role, state: 'celebrate' };
  }
  return {
    agentId: null,
    name: '待领取',
    role,
    state: FAILURE_STATUSES.has(status) ? 'error' : 'idle',
  };
}

function roleForClaim(claim: ActiveWorkerClaim): WorkerRole {
  if (claim.workType === 'analysis' || claim.workType === 'split') return 'analyst';
  if (claim.workType === 'design') return 'design';
  if (claim.workType === 'dev') return 'dev';
  if (claim.workType === 'test') return 'test';
  if (claim.workType === 'review' || claim.workType === 'acceptance') return 'review';
  if (claim.agentRole === 'architect') return 'design';
  if (claim.agentRole === 'tester') return 'test';
  if (claim.agentRole === 'reviewer' || claim.agentRole === 'acceptor') return 'review';
  if (claim.agentRole === 'analyst' || claim.agentRole === 'coordinator') return 'analyst';
  return 'dev';
}

function workersForStage(
  claims: ActiveWorkerClaim[],
  fallbackRole: WorkerRole,
  status: string,
): WorkerSummary[] {
  const sorted = [...claims].sort((left, right) => {
    const leftIdentity = left.agentId ?? `name:${left.displayName}`;
    const rightIdentity = right.agentId ?? `name:${right.displayName}`;
    return leftIdentity.localeCompare(rightIdentity)
      || left.workType.localeCompare(right.workType)
      || left.sourceId.localeCompare(right.sourceId);
  });
  const seen = new Set<string>();
  const workers: WorkerSummary[] = [];
  for (const claim of sorted) {
    const key = claim.agentId ?? `name:${claim.displayName}`;
    if (seen.has(key)) continue;
    seen.add(key);
    workers.push({
      agentId: claim.agentId,
      name: claim.displayName,
      role: roleForClaim(claim),
      state: 'busy',
    });
    if (workers.length === 3) break;
  }
  return workers.length > 0
    ? workers
    : [unclaimedWorker(status, fallbackRole)];
}

function reviewsFor(
  reviews: ProjectionNode[],
  targets: Array<{ type: string; id: string }>,
): ReviewSummary {
  const targetKeys = new Set(targets.map((target) => nodeKey(target.type, target.id)));
  const matching = reviews
    .filter((review) => targetKeys.has(nodeKey(String(review.data.target_type), String(review.data.target_id))))
    .sort((left, right) => left.sortKey.localeCompare(right.sortKey));
  const rounds = new Set(matching.map((review) => String(review.data.review_round_id ?? review.id)));
  const latest = matching.at(-1);
  const round = Number(latest?.data.round_number ?? 0);
  return { rounds: rounds.size, latestRound: round > 0 ? round : null, latestStatus: latest?.status ?? null };
}

function stageReviewFor(feature: ProjectionNode, stage: FeatureReviewStage): ReviewSummary {
  const summaries = feature.data.stage_review_summaries;
  if (!summaries || typeof summaries !== 'object' || Array.isArray(summaries)) {
    return { rounds: 0, latestRound: null, latestStatus: null };
  }
  const summary = (summaries as Record<string, unknown>)[stage];
  if (!summary || typeof summary !== 'object' || Array.isArray(summary)) {
    return { rounds: 0, latestRound: null, latestStatus: null };
  }
  const value = summary as Record<string, unknown>;
  const rounds = Number(value.rounds ?? 0);
  const latestRound = Number(value.latestRound ?? 0);
  return {
    rounds: Number.isSafeInteger(rounds) && rounds > 0 ? rounds : 0,
    latestRound: Number.isSafeInteger(latestRound) && latestRound > 0 ? latestRound : null,
    latestStatus: typeof value.latestStatus === 'string' ? value.latestStatus : null,
    effectiveStatus: typeof value.effectiveStatus === 'string' ? value.effectiveStatus : null,
    isCurrent: value.isCurrent === true,
    invalidReason: value.invalidReason && typeof value.invalidReason === 'object' && !Array.isArray(value.invalidReason)
      ? value.invalidReason as ReviewSummary['invalidReason']
      : null,
  };
}

function reviewAwareStatus(status: string, review: ReviewSummary): string {
  if (review.effectiveStatus === 'stale') return 'context_stale';
  if (review.effectiveStatus === 'changes_requested' || review.effectiveStatus === 'rejected') {
    return review.effectiveStatus;
  }
  return status;
}

function phaseStatus(statuses: Array<string | null>, empty = 'draft'): string {
  const values = statuses.filter((status): status is string => Boolean(status));
  if (values.length === 0) return empty;
  const failure = values.find((status) => FAILURE_STATUSES.has(status));
  if (failure) return failure;
  if (values.every((status) => DONE_STATUSES.has(status))) return 'done';
  const busy = values.find((status) => BUSY_STATUSES.has(status));
  return busy ?? values.at(-1) ?? empty;
}

function phaseNode(input: {
  id: string;
  type: string;
  label: string;
  status: string;
  color?: ColorCategory;
  sortKey: string;
  projectId: string;
  sourceData?: EntityRow;
  workflow: WorkflowData;
}): ProjectionNode {
  const taskId = input.workflow.detailTarget.taskId ?? null;
  return {
    id: input.id,
    type: input.type,
    label: input.label,
    status: input.status,
    aggregatedStatus: input.color ?? stageColor(input.status),
    taskId,
    context: {
      projectId: input.projectId,
      entityType: input.type,
      entityId: input.id,
      ...(taskId ? { taskId, taskIds: [taskId] } : {}),
    },
    sortKey: input.sortKey,
    data: { ...(input.sourceData ?? {}), id: input.id, workflow: input.workflow },
  };
}

function workflowEdge(sourceType: string, source: string, targetType: string, target: string): ProjectionEdge {
  const relationType = 'workflow_next';
  return {
    id: `${sourceType}:${source}|${relationType}|${targetType}:${target}`,
    sourceType,
    source,
    targetType,
    target,
    relationType,
  };
}

/**
 * Product canvas projection. Features are the business work items shown on the board. Agent claim
 * tasks, test cases, reviews, issues, and changesets remain facts but are folded into each feature's
 * office-like workflow stages instead of becoming independent visual nodes.
 */
export function workflowCanvasProjection(canonical: GraphProjection): GraphProjection {
  const nodesByType = new Map<string, ProjectionNode[]>();
  for (const node of canonical.nodes) {
    const values = nodesByType.get(node.type) ?? [];
    values.push(node);
    nodesByType.set(node.type, values);
  }
  const requirements = nodesByType.get('requirement') ?? [];
  const features = new Map((nodesByType.get('feature') ?? []).map((node) => [node.id, node]));
  const designs = new Map((nodesByType.get('design_doc') ?? []).map((node) => [node.id, node]));
  const contracts = new Map((nodesByType.get('contract') ?? []).map((node) => [node.id, node]));
  const tasks = new Map((nodesByType.get('task') ?? []).map((node) => [node.id, node]));
  const changesets = nodesByType.get('changeset') ?? [];
  const commits = nodesByType.get('commit') ?? [];
  const testCases = nodesByType.get('test_case') ?? [];
  const testRuns = nodesByType.get('test_run') ?? [];
  const reviews = nodesByType.get('review') ?? [];
  const issues = nodesByType.get('issue') ?? [];

  const featureIdsByRequirement = new Map<string, Set<string>>();
  const designIdsByFeature = new Map<string, Set<string>>();
  const featureIdsByDesign = new Map<string, Set<string>>();
  const contractIdsByDesign = new Map<string, Set<string>>();
  const designIdByContract = new Map<string, string>();
  const taskIdsByFeature = new Map<string, Set<string>>();
  const featureIdsByTask = new Map<string, Set<string>>();
  for (const relation of canonical.edges) {
    const add = (map: Map<string, Set<string>>, source: string, target: string) => {
      const set = map.get(source) ?? new Set<string>();
      set.add(target);
      map.set(source, set);
    };
    if (relation.relationType === 'requirement_has_feature') add(featureIdsByRequirement, relation.source, relation.target);
    if (relation.relationType === 'feature_has_design') {
      add(designIdsByFeature, relation.source, relation.target);
      add(featureIdsByDesign, relation.target, relation.source);
    }
    if (relation.relationType === 'design_defines_contract') {
      add(contractIdsByDesign, relation.source, relation.target);
      designIdByContract.set(relation.target, relation.source);
    }
    if (relation.relationType === 'feature_has_task') {
      add(taskIdsByFeature, relation.source, relation.target);
      add(featureIdsByTask, relation.target, relation.source);
    }
  }

  const changesetsByTask = new Map<string, ProjectionNode[]>();
  const taskIdByChangeset = new Map<string, string>();
  for (const changeset of changesets) {
    const taskId = String(changeset.data.task_id);
    taskIdByChangeset.set(changeset.id, taskId);
    const values = changesetsByTask.get(taskId) ?? [];
    values.push(changeset);
    changesetsByTask.set(taskId, values);
  }
  const commitsByChangeset = new Map<string, ProjectionNode[]>();
  for (const commit of commits) {
    const changesetId = String(commit.data.changeset_id);
    const values = commitsByChangeset.get(changesetId) ?? [];
    values.push(commit);
    commitsByChangeset.set(changesetId, values);
  }
  const casesByTask = new Map<string, ProjectionNode[]>();
  for (const testCase of testCases) {
    const taskId = testCase.context.taskId;
    if (!taskId) continue;
    const values = casesByTask.get(taskId) ?? [];
    values.push(testCase);
    casesByTask.set(taskId, values);
  }
  const runsByCase = new Map<string, ProjectionNode[]>();
  for (const run of testRuns) {
    const caseId = String(run.data.test_case_id);
    const values = runsByCase.get(caseId) ?? [];
    values.push(run);
    runsByCase.set(caseId, values);
  }
  const issuesByTask = new Map<string, Array<{ id: string; seq: unknown; severity: unknown; status: string | null }>>();
  for (const issue of issues) {
    if (SETTLED_ISSUE_STATUSES.has(issue.status ?? '')) continue;
    for (const taskId of issue.context.taskIds ?? []) {
      const values = issuesByTask.get(taskId) ?? [];
      values.push({ id: issue.id, seq: issue.data.seq ?? null, severity: issue.data.severity, status: issue.status });
      issuesByTask.set(taskId, values);
    }
  }

  const claimsByStage = new Map<string, ActiveWorkerClaim[]>();
  const addClaim = (type: string, id: string, claim: ActiveWorkerClaim) => {
    const key = nodeKey(type, id);
    const values = claimsByStage.get(key) ?? [];
    values.push(claim);
    claimsByStage.set(key, values);
  };
  const featureIdsForTarget = (type: string, id: string): Set<string> => {
    if (type === 'feature') return features.has(id) ? new Set([id]) : new Set();
    if (type === 'design_doc') return new Set(featureIdsByDesign.get(id) ?? []);
    if (type === 'contract') {
      const designId = designIdByContract.get(id);
      return designId ? new Set(featureIdsByDesign.get(designId) ?? []) : new Set();
    }
    const taskId = type === 'task' ? id : type === 'changeset' ? taskIdByChangeset.get(id) : undefined;
    return taskId ? new Set(featureIdsByTask.get(taskId) ?? []) : new Set();
  };
  const addFeatureClaim = (stageType: string, targetType: string, targetId: string, claim: ActiveWorkerClaim) => {
    for (const featureId of featureIdsForTarget(targetType, targetId)) addClaim(stageType, featureId, claim);
  };

  for (const claim of canonical.activeWorkerClaims ?? []) {
    if (claim.workType === 'analysis' && claim.targetType === 'requirement') {
      addClaim('requirement', claim.targetId, claim);
      continue;
    }
    if (claim.workType === 'design') {
      addFeatureClaim('design_phase', claim.targetType, claim.targetId, claim);
      continue;
    }
    if (claim.workType === 'split' || claim.workType === 'dev') {
      addFeatureClaim('development_phase', claim.targetType, claim.targetId, claim);
      continue;
    }
    if (claim.workType === 'test') {
      addFeatureClaim('verification_phase', claim.targetType, claim.targetId, claim);
      continue;
    }
    if (claim.workType === 'acceptance') {
      addFeatureClaim('acceptance_phase', claim.targetType, claim.targetId, claim);
      continue;
    }
    if (claim.workType !== 'review') continue;

    const targetType = claim.reviewTargetType ?? claim.targetType;
    const targetId = claim.reviewTargetId ?? claim.targetId;
    if (targetType === 'requirement') {
      addClaim('requirement', targetId, claim);
      continue;
    }
    if (targetType === 'feature') {
      const reviewStageType = claim.reviewTargetStage === 'design'
        ? 'design_phase'
        : claim.reviewTargetStage === 'development'
          ? 'development_phase'
          : claim.reviewTargetStage === 'verification'
            ? 'verification_phase'
            : claim.reviewTargetStage === 'acceptance'
              ? 'acceptance_phase'
              : 'feature';
      addClaim(reviewStageType, targetId, claim);
      continue;
    }
    addFeatureClaim(
      targetType === 'design_doc' || targetType === 'contract' ? 'design_phase' : 'development_phase',
      targetType,
      targetId,
      claim,
    );
  }

  const projectedNodes = new Map<string, ProjectionNode>();
  const projectedEdges = new Map<string, ProjectionEdge>();
  const addNode = (node: ProjectionNode) => projectedNodes.set(nodeKey(node.type, node.id), node);
  const addEdge = (edge: ProjectionEdge) => projectedEdges.set(edge.id, edge);

  const featureAcceptance = new Map<string, string>();
  for (const feature of features.values()) {
    const featureTaskIds = taskIdsByFeature.get(feature.id) ?? new Set<string>();
    const featureTasks = [...featureTaskIds].map((id) => tasks.get(id)).filter((item): item is ProjectionNode => Boolean(item));
    const featureDesignIds = designIdsByFeature.get(feature.id) ?? new Set<string>();
    const featureDesigns = [...featureDesignIds].map((id) => designs.get(id)).filter((item): item is ProjectionNode => Boolean(item));
    const featureContractIds = new Set<string>();
    for (const designId of featureDesignIds) {
      for (const contractId of contractIdsByDesign.get(designId) ?? []) featureContractIds.add(contractId);
    }
    const featureContracts = [...featureContractIds].map((id) => contracts.get(id)).filter((item): item is ProjectionNode => Boolean(item));
    const featureChangesets = featureTasks.flatMap((task) => changesetsByTask.get(task.id) ?? []);
    const featureCases = featureTasks.flatMap((task) => casesByTask.get(task.id) ?? []);
    const featureIssues = featureTasks.flatMap((task) => issuesByTask.get(task.id) ?? []);

    const featureReview = stageReviewFor(feature, 'feature');
    const featureStatus = reviewAwareStatus(feature.status ?? 'draft', featureReview);
    addNode(phaseNode({
      id: feature.id,
      type: 'feature',
      label: feature.label,
      status: featureStatus,
      color: feature.aggregatedStatus,
      sortKey: `02:${feature.sortKey}`,
      projectId: canonical.projectId,
      sourceData: feature.data,
      workflow: {
        phase: 'feature',
        phaseLabel: '功能点',
        detailTarget: { entityType: 'feature', entityId: feature.id },
        review: featureReview,
        metrics: [{ key: 'agentTasks', label: 'Agent 工作项', value: featureTasks.length }],
        workers: workersForStage(claimsByStage.get(nodeKey('feature', feature.id)) ?? [], 'analyst', featureStatus),
        issues: featureIssues,
      },
    }));

    const designItems = [...featureDesigns, ...featureContracts];
    const designReview = stageReviewFor(feature, 'design');
    const designStatus = reviewAwareStatus(phaseStatus(designItems.map((item) => item.status)), designReview);
    addNode(phaseNode({
      id: feature.id,
      type: 'design_phase',
      label: feature.label,
      status: designStatus,
      color: designItems.length ? worstColor(designItems.map((item) => item.aggregatedStatus)) : stageColor(designStatus),
      sortKey: `03:${feature.sortKey}`,
      projectId: canonical.projectId,
      workflow: {
        phase: 'design',
        phaseLabel: '方案设计',
        detailTarget: featureDesigns[0]
          ? { entityType: 'design_doc', entityId: featureDesigns[0].id }
          : { entityType: 'feature', entityId: feature.id },
        review: designReview,
        metrics: [
          { key: 'designs', label: '设计', value: featureDesigns.length },
          { key: 'contracts', label: '契约', value: featureContracts.length },
        ],
        workers: workersForStage(claimsByStage.get(nodeKey('design_phase', feature.id)) ?? [], 'design', designStatus),
      },
    }));

    const developmentReview = stageReviewFor(feature, 'development');
    const developmentStatus = reviewAwareStatus(phaseStatus([
      ...featureTasks.map((task) => task.status),
      ...featureChangesets.map((changeset) => changeset.status),
    ]), developmentReview);
    const commitCount = featureChangesets.reduce((sum, changeset) => sum + (commitsByChangeset.get(changeset.id)?.length ?? 0), 0);
    const detailTask = featureTasks[0];
    addNode(phaseNode({
      id: feature.id,
      type: 'development_phase',
      label: feature.label,
      status: developmentStatus,
      color: worstColor(featureTasks.map((task) => task.aggregatedStatus), stageColor(developmentStatus)),
      sortKey: `04:${feature.sortKey}`,
      projectId: canonical.projectId,
      workflow: {
        phase: 'development',
        phaseLabel: '编码实现',
        detailTarget: detailTask
          ? { entityType: 'task', entityId: detailTask.id, taskId: detailTask.id }
          : { entityType: 'feature', entityId: feature.id },
        review: developmentReview,
        metrics: [
          { key: 'agentTasks', label: '开发工作项', value: featureTasks.length },
          { key: 'changesets', label: '变更集', value: featureChangesets.length },
          { key: 'commits', label: '提交', value: commitCount },
        ],
        workers: workersForStage(claimsByStage.get(nodeKey('development_phase', feature.id)) ?? [], 'dev', developmentStatus),
        issues: featureIssues,
      },
    }));

    let passedCases = 0;
    let failedCases = 0;
    let runCount = 0;
    for (const testCase of featureCases) {
      const runs = [...(runsByCase.get(testCase.id) ?? [])].sort((left, right) => left.sortKey.localeCompare(right.sortKey));
      runCount += runs.length;
      const latest = runs.at(-1);
      if (latest?.status === 'passed') passedCases += 1;
      if (latest?.status === 'failed' || latest?.status === 'blocked') failedCases += 1;
    }
    const verificationReview = stageReviewFor(feature, 'verification');
    const verificationEvidenceStatus = failedCases > 0
      ? 'test_failed'
      : featureCases.length > 0 && passedCases === featureCases.length
        ? 'passed'
        : runCount > 0
          ? 'testing'
          : 'draft';
    const verificationStatus = reviewAwareStatus(verificationEvidenceStatus, verificationReview);
    addNode(phaseNode({
      id: feature.id,
      type: 'verification_phase',
      label: feature.label,
      status: verificationStatus,
      sortKey: `05:${feature.sortKey}`,
      projectId: canonical.projectId,
      workflow: {
        phase: 'verification',
        phaseLabel: '测试用例',
        detailTarget: detailTask
          ? { entityType: 'task', entityId: detailTask.id, taskId: detailTask.id }
          : { entityType: 'feature', entityId: feature.id },
        review: verificationReview,
        metrics: [
          { key: 'testCases', label: '用例', value: featureCases.length },
          { key: 'passed', label: '通过', value: passedCases, total: featureCases.length },
          { key: 'testRuns', label: '执行', value: runCount },
        ],
        workers: workersForStage(claimsByStage.get(nodeKey('verification_phase', feature.id)) ?? [], 'test', verificationStatus),
        issues: featureIssues,
      },
    }));

    const completedTasks = featureTasks.filter((task) => task.status === 'done').length;
    const acceptanceReview = stageReviewFor(feature, 'acceptance');
    const acceptanceStatus = acceptanceReview.effectiveStatus === 'stale'
      ? 'context_stale'
      : acceptanceReview.effectiveStatus === 'approved'
      && featureTasks.length > 0 && completedTasks === featureTasks.length
      ? 'done'
      : acceptanceReview.effectiveStatus === 'changes_requested' || acceptanceReview.effectiveStatus === 'rejected'
        ? acceptanceReview.effectiveStatus
      : featureTasks.some((task) => FAILURE_STATUSES.has(task.status ?? ''))
        ? 'problem'
        : featureTasks.some((task) => BUSY_STATUSES.has(task.status ?? ''))
          ? 'verifying'
          : 'draft';
    featureAcceptance.set(feature.id, acceptanceStatus);
    addNode(phaseNode({
      id: feature.id,
      type: 'acceptance_phase',
      label: feature.label,
      status: acceptanceStatus,
      sortKey: `06:${feature.sortKey}`,
      projectId: canonical.projectId,
      workflow: {
        phase: 'acceptance',
        phaseLabel: '完整验收',
        detailTarget: detailTask
          ? { entityType: 'task', entityId: detailTask.id, taskId: detailTask.id }
          : { entityType: 'feature', entityId: feature.id },
        review: acceptanceReview,
        metrics: [{ key: 'tasks', label: '工作项通过', value: completedTasks, total: featureTasks.length }],
        workers: workersForStage(claimsByStage.get(nodeKey('acceptance_phase', feature.id)) ?? [], 'review', acceptanceStatus),
        issues: featureIssues,
      },
    }));

    addEdge(workflowEdge('feature', feature.id, 'design_phase', feature.id));
    addEdge(workflowEdge('design_phase', feature.id, 'development_phase', feature.id));
    addEdge(workflowEdge('development_phase', feature.id, 'verification_phase', feature.id));
    addEdge(workflowEdge('verification_phase', feature.id, 'acceptance_phase', feature.id));
  }

  for (const requirement of requirements) {
    const featureIds = [...(featureIdsByRequirement.get(requirement.id) ?? [])].filter((id) => features.has(id));
    const accepted = featureIds.filter((id) => featureAcceptance.get(id) === 'done').length;
    addNode(phaseNode({
      id: requirement.id,
      type: 'requirement',
      label: requirement.label,
      status: requirement.status ?? 'draft',
      color: requirement.aggregatedStatus,
      sortKey: `01:${requirement.sortKey}`,
      projectId: canonical.projectId,
      sourceData: requirement.data,
      workflow: {
        phase: 'requirement',
        phaseLabel: '需求提出',
        detailTarget: { entityType: 'requirement', entityId: requirement.id },
        review: reviewsFor(reviews, [{ type: 'requirement', id: requirement.id }]),
        metrics: [{ key: 'features', label: '功能点通过', value: accepted, total: featureIds.length }],
        workers: workersForStage(
          claimsByStage.get(nodeKey('requirement', requirement.id)) ?? [],
          'analyst',
          requirement.status ?? 'draft',
        ),
      },
    }));
    for (const featureId of featureIds) addEdge(workflowEdge('requirement', requirement.id, 'feature', featureId));
  }

  // Preserve task conflicts/dependencies at the visible feature level.
  for (const relation of canonical.edges) {
    if (!['task_depends_on_task', 'task_conflicts_with_task'].includes(relation.relationType)) continue;
    for (const sourceFeature of featureIdsByTask.get(relation.source) ?? []) {
      for (const targetFeature of featureIdsByTask.get(relation.target) ?? []) {
        if (sourceFeature === targetFeature) continue;
        const projected = {
          ...relation,
          id: `${relation.id}:${sourceFeature}:${targetFeature}`,
          sourceType: 'feature',
          source: sourceFeature,
          targetType: 'feature',
          target: targetFeature,
          relationType: relation.relationType === 'task_conflicts_with_task'
            ? 'feature_conflicts_with_feature'
            : 'feature_depends_on_feature',
        };
        addEdge(projected);
      }
    }
  }

  return {
    projectId: canonical.projectId,
    nodes: [...projectedNodes.values()].sort((left, right) => left.sortKey.localeCompare(right.sortKey) || left.id.localeCompare(right.id)),
    edges: [...projectedEdges.values()].sort((left, right) => left.id.localeCompare(right.id)),
  };
}
