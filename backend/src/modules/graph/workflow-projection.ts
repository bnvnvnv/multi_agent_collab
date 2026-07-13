import type { ActiveWorkerClaim, EntityRow } from './aggregate.js';
import type { ColorCategory } from './status-color.js';
import type { GraphProjection, ProjectionEdge, ProjectionNode } from './projection.js';
import type { FeatureReviewStage } from '../review/feature-stage-review.js';

type ReviewSummary = {
  rounds: number;
  latestReviewRoundId?: string | null;
  latestRound: number | null;
  latestStatus: string | null;
  effectiveStatus?: string | null;
  isCurrent?: boolean;
  invalidReason?: { code: string; message: string; details?: Record<string, unknown> } | null;
};
type WorkflowMetric = { key: string; label: string; value: number; total?: number };
type DetailTarget = { entityType: string; entityId: string; taskId?: string };
type IssueSummary = { id: string; seq: unknown; severity: unknown; status: string | null };

type WorkerSummary = {
  agentId: string | null;
  name: string;
  role: 'analyst' | 'design' | 'dev' | 'test' | 'review';
  state: 'idle' | 'busy' | 'error' | 'celebrate';
};

type WorkerRole = WorkerSummary['role'];

type WorkflowData = {
  phase: 'requirement' | 'feature' | 'development' | 'verification' | 'acceptance';
  phaseLabel: string;
  detailTarget: DetailTarget;
  review: ReviewSummary;
  metrics: WorkflowMetric[];
  workers: WorkerSummary[];
  issues?: IssueSummary[];
  designGates?: Array<{
    featureId: string;
    featureSeq: unknown;
    featureTitle: string;
    status: string;
    review: ReviewSummary;
    designs: number;
    contracts: number;
    issues: IssueSummary[];
  }>;
  designReview?: ReviewSummary;
};

const SETTLED_ISSUE_STATUSES = new Set(['closed', 'wont_fix', 'duplicate', 'invalid', 'verified']);
const FAILURE_STATUSES = new Set([
  'test_failed', 'review_failed', 'changes_requested', 'rejected', 'problem', 'blocked', 'context_stale', 'ci_failed',
]);
const BUSY_STATUSES = new Set([
  'submitted_for_review', 'reviewing', 'ready', 'ready_for_design', 'ready_for_dev',
  'designing', 'task_splitting', 'claimed', 'in_progress', 'changeset_submitted',
  'ci_running', 'code_reviewing', 'testing', 'verifying', 'developing',
]);
const DONE_STATUSES = new Set(['approved', 'frozen', 'passed', 'done', 'design_approved']);
const COLOR_WEIGHT: Record<ColorCategory, number> = { red: 5, orange: 4, yellow: 3, gray: 2, green: 1 };

function nodeKey(type: string, id: string): string {
  return `${type}:${id}`;
}

function compareFeatureNodes(left: ProjectionNode, right: ProjectionNode): number {
  const leftSeq = Number(left.data.seq);
  const rightSeq = Number(right.data.seq);
  if (Number.isSafeInteger(leftSeq) && Number.isSafeInteger(rightSeq) && leftSeq !== rightSeq) {
    return leftSeq - rightSeq;
  }
  return left.sortKey.localeCompare(right.sortKey) || left.id.localeCompare(right.id);
}

function compareFactTime(left: ProjectionNode, right: ProjectionNode, field: string): number {
  const leftTime = new Date(String(left.data[field] ?? '')).getTime();
  const rightTime = new Date(String(right.data[field] ?? '')).getTime();
  if (Number.isFinite(leftTime) && Number.isFinite(rightTime) && leftTime !== rightTime) {
    return leftTime - rightTime;
  }
  return left.id.localeCompare(right.id);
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

function mergeIssues(...groups: IssueSummary[][]): IssueSummary[] {
  return [...new Map(groups.flat().map((issue) => [issue.id, issue])).values()];
}

function appendIssue(
  index: Map<string, IssueSummary[]>,
  key: string,
  issue: IssueSummary,
): void {
  index.set(key, mergeIssues(index.get(key) ?? [], [issue]));
}

function defaultIssueStage(issue: ProjectionNode): Exclude<FeatureReviewStage, 'feature' | 'design'> {
  if (issue.data.source_type === 'test_run') return 'verification';
  if (issue.data.source_type === 'escalation') return 'acceptance';
  return 'development';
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
  return {
    rounds: rounds.size,
    latestReviewRoundId: latest ? String(latest.data.review_round_id ?? latest.id) : null,
    latestRound: round > 0 ? round : null,
    latestStatus: latest?.status ?? null,
  };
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
    latestReviewRoundId: typeof value.latestReviewRoundId === 'string' ? value.latestReviewRoundId : null,
    latestRound: Number.isSafeInteger(latestRound) && latestRound > 0 ? latestRound : null,
    latestStatus: typeof value.latestStatus === 'string' ? value.latestStatus : null,
    effectiveStatus: typeof value.effectiveStatus === 'string' ? value.effectiveStatus : null,
    isCurrent: value.isCurrent === true,
    invalidReason: value.invalidReason && typeof value.invalidReason === 'object' && !Array.isArray(value.invalidReason)
      ? value.invalidReason as ReviewSummary['invalidReason']
      : null,
  };
}

const REQUIREMENT_POST_REVIEW_STATUSES = new Set([
  'ready_for_design', 'designing', 'ready_for_dev', 'developing', 'verifying', 'done',
]);

function requirementPlanningStatus(status: string, review: ReviewSummary): string {
  if (review.latestStatus === 'open') return 'reviewing';
  if (review.latestStatus === 'changes_requested' || review.latestStatus === 'rejected') return review.latestStatus;
  return REQUIREMENT_POST_REVIEW_STATUSES.has(status) ? 'done' : status;
}

function reviewGatedStatus(evidenceStatus: string, review: ReviewSummary): string {
  if (review.effectiveStatus === 'approved' && review.isCurrent === true) return 'done';
  if (review.effectiveStatus === 'stale') return 'context_stale';
  if (review.effectiveStatus === 'changes_requested' || review.effectiveStatus === 'rejected') {
    return review.effectiveStatus;
  }
  if (review.latestStatus === 'open') return 'reviewing';
  return DONE_STATUSES.has(evidenceStatus) ? 'ready' : evidenceStatus;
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
  const reviewsById = new Map(reviews.map((review) => [review.id, review]));
  const issues = nodesByType.get('issue') ?? [];

  const featureIdsByRequirement = new Map<string, Set<string>>();
  const requirementIdsByFeature = new Map<string, Set<string>>();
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
    if (relation.relationType === 'requirement_has_feature') {
      add(featureIdsByRequirement, relation.source, relation.target);
      add(requirementIdsByFeature, relation.target, relation.source);
    }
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
  const currentChangesetByTask = new Map<string, ProjectionNode>();
  for (const [taskId, values] of changesetsByTask) {
    const current = values
      .filter((changeset) => changeset.status !== 'superseded')
      .sort((left, right) => compareFactTime(left, right, 'submitted_at'))
      .at(-1);
    if (current) currentChangesetByTask.set(taskId, current);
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
  const issueById = new Map(issues.map((issue) => [issue.id, issue]));
  const stageIssueIds = new Set<string>();
  const issuesByFeatureStage = new Map<string, IssueSummary[]>();
  const issuesByRequirement = new Map<string, IssueSummary[]>();
  for (const relation of canonical.edges) {
    if (
      relation.relationType !== 'issue_relates_to'
      || relation.sourceType !== 'issue'
      || relation.targetType !== 'feature'
      || !relation.label?.startsWith('stage:')
    ) continue;
    const stage = relation.label.slice('stage:'.length) as FeatureReviewStage;
    if (!['feature', 'design', 'development', 'verification', 'acceptance'].includes(stage)) continue;
    const issue = issueById.get(relation.source);
    if (!issue || SETTLED_ISSUE_STATUSES.has(issue.status ?? '')) continue;
    stageIssueIds.add(issue.id);
    const key = nodeKey(stage, relation.target);
    appendIssue(issuesByFeatureStage, key, {
      id: issue.id,
      seq: issue.data.seq ?? null,
      severity: issue.data.severity,
      status: issue.status,
    });
  }
  const directlyLinkedFeatureIdsByIssue = new Map<string, Set<string>>();
  for (const relation of canonical.edges) {
    if (
      relation.relationType !== 'issue_relates_to'
      || relation.sourceType !== 'issue'
      || relation.targetType !== 'feature'
    ) continue;
    const featureIds = directlyLinkedFeatureIdsByIssue.get(relation.source) ?? new Set<string>();
    featureIds.add(relation.target);
    directlyLinkedFeatureIdsByIssue.set(relation.source, featureIds);
  }
  for (const issue of issues) {
    if (SETTLED_ISSUE_STATUSES.has(issue.status ?? '') || stageIssueIds.has(issue.id)) continue;
    const summary = { id: issue.id, seq: issue.data.seq ?? null, severity: issue.data.severity, status: issue.status };

    // A Review Issue follows the immutable Review target. Task-derived context is intentionally
    // ignored for planning/design targets because it is an aggregate lookup and can span every
    // Feature under a Requirement. Explicit stage:* links were handled above and remain stronger.
    if (issue.data.source_type === 'review') {
      const review = reviewsById.get(String(issue.data.source_id ?? ''));
      const targetType = String(review?.data.target_type ?? '');
      const targetId = String(review?.data.target_id ?? '');
      if (targetType === 'requirement' && targetId) {
        appendIssue(issuesByRequirement, targetId, summary);
        continue;
      }
      if (targetType === 'design_doc' && targetId) {
        for (const featureId of featureIdsByDesign.get(targetId) ?? []) {
          appendIssue(issuesByFeatureStage, nodeKey('design', featureId), summary);
        }
        continue;
      }
      if (targetType === 'contract' && targetId) {
        const designId = designIdByContract.get(targetId);
        for (const featureId of designId ? featureIdsByDesign.get(designId) ?? [] : []) {
          appendIssue(issuesByFeatureStage, nodeKey('design', featureId), summary);
        }
        continue;
      }
    }

    const stage = defaultIssueStage(issue);
    const featureIds = new Set(directlyLinkedFeatureIdsByIssue.get(issue.id) ?? []);
    for (const taskId of issue.context.taskIds ?? []) {
      for (const featureId of featureIdsByTask.get(taskId) ?? []) featureIds.add(featureId);
    }
    for (const featureId of featureIds) {
      const key = nodeKey(stage, featureId);
      appendIssue(issuesByFeatureStage, key, summary);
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
  const addRequirementClaimForTarget = (targetType: string, targetId: string, claim: ActiveWorkerClaim) => {
    for (const featureId of featureIdsForTarget(targetType, targetId)) {
      for (const requirementId of requirementIdsByFeature.get(featureId) ?? []) {
        addClaim('requirement', requirementId, claim);
      }
    }
  };

  for (const claim of canonical.activeWorkerClaims ?? []) {
    if (claim.workType === 'analysis' && claim.targetType === 'requirement') {
      addClaim('requirement', claim.targetId, claim);
      continue;
    }
    if (claim.workType === 'design') {
      addRequirementClaimForTarget(claim.targetType, claim.targetId, claim);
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
      if (claim.reviewTargetStage === 'design') {
        addRequirementClaimForTarget(targetType, targetId, claim);
        continue;
      }
      const reviewStageType = claim.reviewTargetStage === 'development'
        ? 'development_phase'
        : claim.reviewTargetStage === 'verification'
          ? 'verification_phase'
          : claim.reviewTargetStage === 'acceptance'
            ? 'acceptance_phase'
            : 'feature';
      addClaim(reviewStageType, targetId, claim);
      continue;
    }
    if (targetType === 'design_doc' || targetType === 'contract') {
      addRequirementClaimForTarget(targetType, targetId, claim);
    } else {
      addFeatureClaim('development_phase', targetType, targetId, claim);
    }
  }

  const projectedNodes = new Map<string, ProjectionNode>();
  const projectedEdges = new Map<string, ProjectionEdge>();
  const addNode = (node: ProjectionNode) => projectedNodes.set(nodeKey(node.type, node.id), node);
  const addEdge = (edge: ProjectionEdge) => projectedEdges.set(edge.id, edge);

  const featureAcceptance = new Map<string, string>();
  const featureDesignGates = new Map<string, {
    review: ReviewSummary;
    status: string;
    color: ColorCategory;
    designs: number;
    contracts: number;
    issues: IssueSummary[];
  }>();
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
    const featureChangesets = featureTasks.flatMap((task) => {
      const current = currentChangesetByTask.get(task.id);
      return current ? [current] : [];
    });
    const featureCases = featureTasks.flatMap((task) => (
      casesByTask.get(task.id) ?? []
    )).filter((testCase) => testCase.data.is_required === true && testCase.status === 'active');
    const stageIssues = (stage: FeatureReviewStage) => issuesByFeatureStage.get(nodeKey(stage, feature.id)) ?? [];

    const featureReview = stageReviewFor(feature, 'feature');
    const featureStatus = reviewGatedStatus(feature.status ?? 'draft', featureReview);
    addNode(phaseNode({
      id: feature.id,
      type: 'feature',
      label: feature.label,
      status: featureStatus,
      color: stageColor(featureStatus),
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
        issues: stageIssues('feature'),
      },
    }));

    const designItems = [...featureDesigns, ...featureContracts];
    const designReview = stageReviewFor(feature, 'design');
    const designStatus = reviewGatedStatus(phaseStatus(designItems.map((item) => item.status)), designReview);
    featureDesignGates.set(feature.id, {
      review: designReview,
      status: designStatus,
      color: designItems.length
        ? worstColor(designItems.map((item) => item.aggregatedStatus), stageColor(designStatus))
        : stageColor(designStatus),
      designs: featureDesigns.length,
      contracts: featureContracts.length,
      issues: stageIssues('design'),
    });

    const developmentReview = stageReviewFor(feature, 'development');
    const commitCount = featureChangesets.reduce((sum, changeset) => sum + (commitsByChangeset.get(changeset.id)?.length ?? 0), 0);
    const developmentEvidenceStatus = featureTasks.length > 0
      && featureChangesets.length === featureTasks.length
      && featureChangesets.every((changeset) => (
        changeset.status === 'approved' && (commitsByChangeset.get(changeset.id)?.length ?? 0) > 0
      ))
      ? 'passed'
      : phaseStatus([
          ...featureTasks.map((task) => task.status),
          ...featureChangesets.map((changeset) => changeset.status),
        ]);
    const developmentStatus = reviewGatedStatus(developmentEvidenceStatus, developmentReview);
    addNode(phaseNode({
      id: feature.id,
      type: 'development_phase',
      label: feature.label,
      status: developmentStatus,
      color: stageColor(developmentStatus),
      sortKey: `03:${feature.sortKey}`,
      projectId: canonical.projectId,
      workflow: {
        phase: 'development',
        phaseLabel: '编码实现',
        detailTarget: { entityType: 'feature', entityId: feature.id },
        review: developmentReview,
        designReview,
        metrics: [
          { key: 'agentTasks', label: '开发工作项', value: featureTasks.length },
          { key: 'changesets', label: '变更集', value: featureChangesets.length },
          { key: 'commits', label: '提交', value: commitCount },
        ],
        workers: workersForStage(claimsByStage.get(nodeKey('development_phase', feature.id)) ?? [], 'dev', developmentStatus),
        issues: stageIssues('development'),
      },
    }));

    let passedCases = 0;
    let failedCases = 0;
    let runCount = 0;
    const casesByFeatureTask = new Map<string, ProjectionNode[]>();
    for (const testCase of featureCases) {
      const taskId = testCase.context.taskId ?? String(testCase.data.task_id ?? '');
      if (!taskId) continue;
      const taskCases = casesByFeatureTask.get(taskId) ?? [];
      taskCases.push(testCase);
      casesByFeatureTask.set(taskId, taskCases);
      const currentChangeset = currentChangesetByTask.get(taskId);
      const runs = currentChangeset
        ? [...(runsByCase.get(testCase.id) ?? [])]
            .filter((run) => String(run.data.changeset_id ?? '') === currentChangeset.id)
            .sort((left, right) => compareFactTime(left, right, 'executed_at'))
        : [];
      const latest = runs.at(-1);
      if (latest) runCount += 1;
      if (latest?.status === 'passed') passedCases += 1;
      if (latest?.status === 'failed' || latest?.status === 'blocked') failedCases += 1;
    }
    const verificationReview = stageReviewFor(feature, 'verification');
    const everyTaskHasRequiredCase = featureTasks.length > 0
      && featureTasks.every((task) => (casesByFeatureTask.get(task.id)?.length ?? 0) > 0);
    const verificationEvidenceStatus = failedCases > 0
      ? 'test_failed'
      : everyTaskHasRequiredCase && featureCases.length > 0 && passedCases === featureCases.length
        ? 'passed'
        : runCount > 0
          ? 'testing'
          : 'draft';
    const verificationStatus = reviewGatedStatus(verificationEvidenceStatus, verificationReview);
    addNode(phaseNode({
      id: feature.id,
      type: 'verification_phase',
      label: feature.label,
      status: verificationStatus,
      sortKey: `04:${feature.sortKey}`,
      projectId: canonical.projectId,
      workflow: {
        phase: 'verification',
        phaseLabel: '测试用例',
        detailTarget: { entityType: 'feature', entityId: feature.id },
        review: verificationReview,
        metrics: [
          { key: 'testCases', label: '用例', value: featureCases.length },
          { key: 'passed', label: '通过', value: passedCases, total: featureCases.length },
          { key: 'testRuns', label: '执行', value: runCount },
        ],
        workers: workersForStage(claimsByStage.get(nodeKey('verification_phase', feature.id)) ?? [], 'test', verificationStatus),
        issues: stageIssues('verification'),
      },
    }));

    const completedTasks = featureTasks.filter((task) => task.status === 'done').length;
    const acceptanceReview = stageReviewFor(feature, 'acceptance');
    const hasAcceptanceEvidenceTruth = typeof feature.data.acceptance_evidence_ready === 'boolean';
    const acceptanceEvidenceReady = hasAcceptanceEvidenceTruth
      ? feature.data.acceptance_evidence_ready === true
      : featureTasks.length > 0 && completedTasks === featureTasks.length;
    const acceptanceEvidenceStatus = acceptanceEvidenceReady
      ? 'passed'
      : hasAcceptanceEvidenceTruth && featureTasks.length > 0 && completedTasks === featureTasks.length
        ? 'problem'
        : featureTasks.some((task) => FAILURE_STATUSES.has(task.status ?? ''))
          ? 'problem'
          : featureTasks.some((task) => BUSY_STATUSES.has(task.status ?? ''))
            ? 'verifying'
            : 'draft';
    const acceptanceStatus = reviewGatedStatus(acceptanceEvidenceStatus, acceptanceReview);
    featureAcceptance.set(feature.id, acceptanceStatus);
    addNode(phaseNode({
      id: feature.id,
      type: 'acceptance_phase',
      label: feature.label,
      status: acceptanceStatus,
      sortKey: `05:${feature.sortKey}`,
      projectId: canonical.projectId,
      workflow: {
        phase: 'acceptance',
        phaseLabel: '完整验收',
        detailTarget: { entityType: 'feature', entityId: feature.id },
        review: acceptanceReview,
        metrics: [{
          key: 'tasks',
          label: '工作项通过',
          value: hasAcceptanceEvidenceTruth
            ? Number(feature.data.acceptance_evidence_passed_tasks ?? 0)
            : completedTasks,
          total: hasAcceptanceEvidenceTruth
            ? Number(feature.data.acceptance_evidence_total_tasks ?? featureTasks.length)
            : featureTasks.length,
        }],
        workers: workersForStage(claimsByStage.get(nodeKey('acceptance_phase', feature.id)) ?? [], 'review', acceptanceStatus),
        issues: stageIssues('acceptance'),
      },
    }));

    addEdge(workflowEdge('feature', feature.id, 'development_phase', feature.id));
    addEdge(workflowEdge('development_phase', feature.id, 'verification_phase', feature.id));
    addEdge(workflowEdge('verification_phase', feature.id, 'acceptance_phase', feature.id));
  }

  for (const requirement of requirements) {
    const featureIds = [...(featureIdsByRequirement.get(requirement.id) ?? [])]
      .filter((id) => features.has(id))
      .sort((left, right) => compareFeatureNodes(features.get(left)!, features.get(right)!));
    const accepted = featureIds.filter((id) => featureAcceptance.get(id) === 'done').length;
    const designGates = featureIds.flatMap((featureId) => {
      const gate = featureDesignGates.get(featureId);
      const feature = features.get(featureId);
      return gate && feature ? [{
        featureId,
        featureSeq: feature.data.seq ?? null,
        featureTitle: feature.label,
        status: gate.status,
        review: gate.review,
        designs: gate.designs,
        contracts: gate.contracts,
        issues: gate.issues,
      }] : [];
    });
    const requirementReview = reviewsFor(reviews, [{ type: 'requirement', id: requirement.id }]);
    const designStatuses = featureIds.map((featureId) => featureDesignGates.get(featureId)?.status ?? 'draft');
    const combinedStatus = phaseStatus([
      requirementPlanningStatus(requirement.status ?? 'draft', requirementReview),
      ...designStatuses,
    ]);
    const approvedDesigns = designGates.filter((gate) => (
      gate.review.effectiveStatus === 'approved' && gate.review.isCurrent === true
    )).length;
    const designCount = designGates.reduce((total, gate) => total + gate.designs, 0);
    const contractCount = designGates.reduce((total, gate) => total + gate.contracts, 0);
    addNode(phaseNode({
      id: requirement.id,
      type: 'requirement',
      label: requirement.label,
      status: combinedStatus,
      color: worstColor(
        featureIds.map((id) => featureDesignGates.get(id)?.color ?? 'gray'),
        stageColor(combinedStatus),
      ),
      sortKey: `01:${requirement.sortKey}`,
      projectId: canonical.projectId,
      sourceData: requirement.data,
      workflow: {
        phase: 'requirement',
        phaseLabel: '需求与方案设计',
        detailTarget: { entityType: 'requirement', entityId: requirement.id },
        review: requirementReview,
        metrics: [
          { key: 'designGates', label: '方案通过', value: approvedDesigns, total: featureIds.length },
          { key: 'designs', label: '设计', value: designCount },
          { key: 'contracts', label: '契约', value: contractCount },
          { key: 'features', label: '功能点验收', value: accepted, total: featureIds.length },
        ],
        designGates,
        issues: mergeIssues(
          issuesByRequirement.get(requirement.id) ?? [],
          ...designGates.map((gate) => gate.issues),
        ),
        workers: workersForStage(
          claimsByStage.get(nodeKey('requirement', requirement.id)) ?? [],
          'analyst',
          combinedStatus,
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
