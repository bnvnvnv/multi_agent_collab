import type { ActiveWorkerClaim, EntityRow } from './aggregate.js';
import type { ColorCategory } from './status-color.js';
import type { GraphProjection, ProjectionEdge, ProjectionNode } from './projection.js';

type ReviewSummary = {
  rounds: number;
  hasApprovedRound?: boolean;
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
  phase: 'analysis' | 'design' | 'split' | 'development' | 'verification' | 'acceptance';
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
  contractReview?: ReviewSummary;
  predecessorReview?: ReviewSummary;
};

const SETTLED_ISSUE_STATUSES = new Set(['closed', 'wont_fix', 'duplicate', 'invalid', 'verified']);
const FAILURE_STATUSES = new Set([
  'test_failed', 'review_failed', 'changes_requested', 'rejected', 'problem', 'blocked', 'context_stale', 'ci_failed',
]);
const BUSY_STATUSES = new Set([
  'submitted_for_review', 'reviewing', 'ready', 'ready_for_design', 'ready_for_dev',
  'designing', 'task_splitting', 'claimed', 'in_progress', 'changeset_submitted',
  'ci_running', 'code_reviewing', 'testing', 'verifying', 'developing', 'passed',
]);
const DONE_STATUSES = new Set(['approved', 'frozen', 'done', 'design_approved']);
const COLOR_WEIGHT: Record<ColorCategory, number> = { red: 5, orange: 4, yellow: 3, gray: 2, green: 1 };

function nodeKey(type: string, id: string): string {
  return `${type}:${id}`;
}

function append(map: Map<string, Set<string>>, key: string, value: string): void {
  const values = map.get(key) ?? new Set<string>();
  values.add(value);
  map.set(key, values);
}

function compareNodes(left: ProjectionNode, right: ProjectionNode): number {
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
  if (Number.isFinite(leftTime) && Number.isFinite(rightTime) && leftTime !== rightTime) return leftTime - rightTime;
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

function phaseStatus(statuses: Array<string | null>, empty = 'ready'): string {
  const values = statuses.filter((status): status is string => Boolean(status));
  if (values.length === 0) return empty;
  const failure = values.find((status) => FAILURE_STATUSES.has(status));
  if (failure) return failure;
  if (values.every((status) => DONE_STATUSES.has(status))) return 'done';
  const busy = values.find((status) => BUSY_STATUSES.has(status));
  return busy ?? values.at(-1) ?? empty;
}

function isCurrentApproval(review: ReviewSummary): boolean {
  return review.effectiveStatus === 'approved' && review.isCurrent === true;
}

function reviewGatedStatus(evidenceStatus: string, review: ReviewSummary): string {
  if (isCurrentApproval(review)) return DONE_STATUSES.has(evidenceStatus) || evidenceStatus === 'passed' ? 'done' : 'context_stale';
  if (review.effectiveStatus === 'stale') return 'context_stale';
  if (review.effectiveStatus === 'changes_requested' || review.effectiveStatus === 'rejected') {
    return review.effectiveStatus;
  }
  if (review.latestStatus === 'open') return 'reviewing';
  return DONE_STATUSES.has(evidenceStatus) || evidenceStatus === 'passed' ? 'ready' : evidenceStatus;
}

function emptyReview(): ReviewSummary {
  return { rounds: 0, latestReviewRoundId: null, latestRound: null, latestStatus: null, effectiveStatus: null, isCurrent: false };
}

function reviewsFor(
  reviews: ProjectionNode[],
  targets: Array<{ type: string; id: string; version?: number; stage?: string | null }>,
): ReviewSummary {
  const matching = reviews
    .filter((review) => targets.some((target) => (
      target.type === String(review.data.target_type)
      && target.id === String(review.data.target_id)
      && (target.stage === undefined || (target.stage ?? null) === (review.data.target_stage ?? null))
    )))
    .sort((left, right) => (
      Number(left.data.round_number ?? 0) - Number(right.data.round_number ?? 0)
      || left.sortKey.localeCompare(right.sortKey)
    ));
  if (matching.length === 0) return emptyReview();
  const rounds = new Set(matching.map((review) => String(review.data.review_round_id ?? review.id)));
  const latest = matching.at(-1)!;
  const round = Number(latest.data.round_number ?? 0);
  const target = targets.find((candidate) => (
    candidate.type === String(latest.data.target_type)
    && candidate.id === String(latest.data.target_id)
    && (candidate.stage === undefined || (candidate.stage ?? null) === (latest.data.target_stage ?? null))
  ));
  const reviewedVersion = Number(latest.data.target_version ?? latest.data.revision_number ?? 0);
  const versionCurrent = target?.version === undefined
    || !Number.isSafeInteger(target.version)
    || (Number.isSafeInteger(reviewedVersion) && reviewedVersion === target.version);
  const latestStatus = latest.status ?? null;
  const effectiveStatus = latestStatus === 'approved' && !versionCurrent ? 'stale' : latestStatus;
  return {
    rounds: rounds.size,
    hasApprovedRound: matching.some((review) => review.status === 'approved'),
    latestReviewRoundId: String(latest.data.review_round_id ?? latest.id),
    latestRound: round > 0 ? round : null,
    latestStatus,
    effectiveStatus,
    isCurrent: versionCurrent,
    invalidReason: effectiveStatus === 'stale'
      ? { code: 'REVIEW_REVISION_STALE', message: '评审绑定版本已不是目标当前版本' }
      : null,
  };
}

function stageReviewFromData(node: ProjectionNode, field: string, stage: string): ReviewSummary {
  const summaries = node.data[field];
  if (!summaries || typeof summaries !== 'object' || Array.isArray(summaries)) return emptyReview();
  const summary = (summaries as Record<string, unknown>)[stage];
  if (!summary || typeof summary !== 'object' || Array.isArray(summary)) return emptyReview();
  const value = summary as Record<string, unknown>;
  const rounds = Number(value.rounds ?? 0);
  const latestRound = Number(value.latestRound ?? 0);
  return {
    rounds: Number.isSafeInteger(rounds) && rounds > 0 ? rounds : 0,
    hasApprovedRound: value.hasApprovedRound === true || value.latestStatus === 'approved',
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

function workflowStageReviewFor(node: ProjectionNode, stage: string): ReviewSummary {
  return stageReviewFromData(node, 'workflow_stage_summaries', stage);
}

function hasWorkflowStageFact(node: ProjectionNode, stage: string): boolean {
  const summaries = node.data.workflow_stage_summaries;
  return Boolean(
    summaries
    && typeof summaries === 'object'
    && !Array.isArray(summaries)
    && (summaries as Record<string, unknown>)[stage],
  );
}

function blockedByPredecessor(review: ReviewSummary): 'context_stale' | 'blocked' {
  return review.effectiveStatus === 'stale' || (
    review.latestStatus === 'approved' && review.isCurrent !== true
  ) ? 'context_stale' : 'blocked';
}

function aggregateReviews(reviews: ReviewSummary[]): ReviewSummary {
  if (reviews.length === 0) return emptyReview();
  const latestRound = Math.max(0, ...reviews.map((review) => review.latestRound ?? 0));
  const allApproved = reviews.every(isCurrentApproval);
  const rejected = reviews.find((review) => (
    review.effectiveStatus === 'changes_requested' || review.effectiveStatus === 'rejected'
  ));
  const stale = reviews.find((review) => review.effectiveStatus === 'stale' || (
    review.latestStatus === 'approved' && review.isCurrent !== true
  ));
  const open = reviews.find((review) => review.latestStatus === 'open');
  const effectiveStatus = allApproved
    ? 'approved'
    : rejected?.effectiveStatus ?? (stale ? 'stale' : open ? null : null);
  const latestStatus = allApproved
    ? 'approved'
    : rejected?.latestStatus ?? (stale?.latestStatus ?? open?.latestStatus ?? null);
  return {
    rounds: reviews.reduce((total, review) => total + review.rounds, 0),
    hasApprovedRound: reviews.some((review) => review.hasApprovedRound === true),
    latestReviewRoundId: reviews.length === 1 ? reviews[0].latestReviewRoundId ?? null : null,
    latestRound: latestRound > 0 ? latestRound : null,
    latestStatus,
    effectiveStatus,
    isCurrent: allApproved || Boolean(rejected?.isCurrent),
    invalidReason: stale?.invalidReason ?? null,
  };
}

function mergeIssues(...groups: IssueSummary[][]): IssueSummary[] {
  return [...new Map(groups.flat().map((issue) => [issue.id, issue])).values()];
}

function appendIssue(index: Map<string, IssueSummary[]>, key: string, issue: IssueSummary): void {
  index.set(key, mergeIssues(index.get(key) ?? [], [issue]));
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

function unclaimedWorker(status: string, role: WorkerRole): WorkerSummary {
  if (status === 'done') return { agentId: null, name: '已完成', role, state: 'celebrate' };
  return { agentId: null, name: '待领取', role, state: FAILURE_STATUSES.has(status) ? 'error' : 'idle' };
}

function workersForStage(claims: ActiveWorkerClaim[], fallbackRole: WorkerRole, status: string): WorkerSummary[] {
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
    workers.push({ agentId: claim.agentId, name: claim.displayName, role: roleForClaim(claim), state: 'busy' });
  }
  return workers.length > 0 ? workers : [unclaimedWorker(status, fallbackRole)];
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
 * Product workflow projection v5. Feature is structured design data, never a visible workflow
 * node. Requirement stages are one-to-one; only an approved split releases real Task branches.
 */
export function workflowCanvasProjection(canonical: GraphProjection): GraphProjection {
  const nodesByType = new Map<string, ProjectionNode[]>();
  for (const node of canonical.nodes) {
    const values = nodesByType.get(node.type) ?? [];
    values.push(node);
    nodesByType.set(node.type, values);
  }
  const requirements = new Map((nodesByType.get('requirement') ?? []).map((node) => [node.id, node]));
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
  const directTaskIdsByRequirement = new Map<string, Set<string>>();
  const directRequirementIdsByTask = new Map<string, Set<string>>();
  for (const relation of canonical.edges) {
    if (relation.relationType === 'requirement_has_feature') {
      append(featureIdsByRequirement, relation.source, relation.target);
      append(requirementIdsByFeature, relation.target, relation.source);
    } else if (relation.relationType === 'feature_has_design') {
      append(designIdsByFeature, relation.source, relation.target);
      append(featureIdsByDesign, relation.target, relation.source);
    } else if (relation.relationType === 'design_defines_contract') {
      append(contractIdsByDesign, relation.source, relation.target);
      designIdByContract.set(relation.target, relation.source);
    } else if (relation.relationType === 'feature_has_task') {
      append(taskIdsByFeature, relation.source, relation.target);
      append(featureIdsByTask, relation.target, relation.source);
    } else if (relation.relationType === 'requirement_has_task') {
      append(directTaskIdsByRequirement, relation.source, relation.target);
      append(directRequirementIdsByTask, relation.target, relation.source);
    }
  }

  const taskIdsByRequirement = new Map<string, Set<string>>();
  const requirementIdsByTask = new Map<string, Set<string>>();
  for (const requirementId of requirements.keys()) {
    const taskIds = new Set(directTaskIdsByRequirement.get(requirementId) ?? []);
    for (const featureId of featureIdsByRequirement.get(requirementId) ?? []) {
      for (const taskId of taskIdsByFeature.get(featureId) ?? []) taskIds.add(taskId);
    }
    taskIdsByRequirement.set(requirementId, taskIds);
    for (const taskId of taskIds) append(requirementIdsByTask, taskId, requirementId);
  }
  for (const [taskId, requirementIds] of directRequirementIdsByTask) {
    for (const requirementId of requirementIds) append(requirementIdsByTask, taskId, requirementId);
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
    const taskId = testCase.context.taskId ?? String(testCase.data.task_id ?? '');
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

  const claimsByStage = new Map<string, ActiveWorkerClaim[]>();
  const addClaim = (type: string, id: string, claim: ActiveWorkerClaim) => {
    const key = nodeKey(type, id);
    const values = claimsByStage.get(key) ?? [];
    values.push(claim);
    claimsByStage.set(key, values);
  };
  const requirementsForTarget = (type: string, id: string): Set<string> => {
    if (type === 'requirement') return requirements.has(id) ? new Set([id]) : new Set();
    if (type === 'feature') return new Set(requirementIdsByFeature.get(id) ?? []);
    if (type === 'design_doc') {
      const result = new Set<string>();
      for (const featureId of featureIdsByDesign.get(id) ?? []) {
        for (const requirementId of requirementIdsByFeature.get(featureId) ?? []) result.add(requirementId);
      }
      return result;
    }
    if (type === 'contract') {
      const designId = designIdByContract.get(id);
      return designId ? requirementsForTarget('design_doc', designId) : new Set();
    }
    const taskId = type === 'task' ? id : type === 'changeset' ? taskIdByChangeset.get(id) : undefined;
    return taskId ? new Set(requirementIdsByTask.get(taskId) ?? []) : new Set();
  };
  const tasksForTarget = (type: string, id: string): Set<string> => {
    if (type === 'task') return tasks.has(id) ? new Set([id]) : new Set();
    if (type === 'changeset') {
      const taskId = taskIdByChangeset.get(id);
      return taskId ? new Set([taskId]) : new Set();
    }
    if (type === 'feature') return new Set(taskIdsByFeature.get(id) ?? []);
    if (type === 'requirement') return new Set(taskIdsByRequirement.get(id) ?? []);
    return new Set();
  };

  for (const claim of canonical.activeWorkerClaims ?? []) {
    const targetType = claim.reviewTargetType ?? claim.targetType;
    const targetId = claim.reviewTargetId ?? claim.targetId;
    if (claim.workType === 'analysis') {
      if (claim.targetType === 'requirement') addClaim('requirement_analysis_phase', claim.targetId, claim);
      else for (const id of requirementsForTarget(claim.targetType, claim.targetId)) addClaim('requirement_design_phase', id, claim);
    } else if (claim.workType === 'design') {
      for (const id of requirementsForTarget(claim.targetType, claim.targetId)) addClaim('requirement_design_phase', id, claim);
    } else if (claim.workType === 'split') {
      for (const id of requirementsForTarget(claim.targetType, claim.targetId)) addClaim('task_split_phase', id, claim);
    } else if (claim.workType === 'dev') {
      for (const id of tasksForTarget(claim.targetType, claim.targetId)) addClaim('task', id, claim);
    } else if (claim.workType === 'test') {
      for (const id of tasksForTarget(claim.targetType, claim.targetId)) addClaim('verification_phase', id, claim);
    } else if (claim.workType === 'acceptance') {
      for (const id of tasksForTarget(claim.targetType, claim.targetId)) addClaim('acceptance_phase', id, claim);
      } else if (claim.workType === 'review') {
      if (targetType === 'requirement') {
        const type = claim.reviewTargetStage === 'design'
          ? 'requirement_design_phase'
          : claim.reviewTargetStage === 'split'
            ? 'task_split_phase'
            : 'requirement_analysis_phase';
        addClaim(type, targetId, claim);
      } else if (targetType === 'design_doc' || targetType === 'contract') {
        for (const id of requirementsForTarget(targetType, targetId)) addClaim('requirement_design_phase', id, claim);
      } else if (targetType === 'task') {
        if (claim.reviewTargetStage === 'verification') addClaim('verification_phase', targetId, claim);
        else if (claim.reviewTargetStage === 'acceptance') addClaim('acceptance_phase', targetId, claim);
        else if (claim.reviewTargetStage === 'development') addClaim('task', targetId, claim);
        else for (const id of requirementsForTarget('task', targetId)) addClaim('task_split_phase', id, claim);
      } else if (targetType === 'changeset') {
        for (const id of tasksForTarget(targetType, targetId)) addClaim('task', id, claim);
      } else if (targetType === 'feature') {
        const stage = claim.reviewTargetStage;
        if (stage === 'development' || stage === 'verification' || stage === 'acceptance') {
          const type = stage === 'development' ? 'task' : `${stage}_phase`;
          for (const id of tasksForTarget(targetType, targetId)) addClaim(type, id, claim);
        } else {
          for (const id of requirementsForTarget(targetType, targetId)) addClaim('requirement_design_phase', id, claim);
        }
      }
    }
  }

  const issuesByStage = new Map<string, IssueSummary[]>();
  const issueById = new Map(issues.map((issue) => [issue.id, issue]));
  const issueSummary = (issue: ProjectionNode): IssueSummary => ({
    id: issue.id,
    seq: issue.data.seq ?? null,
    severity: issue.data.severity,
    status: issue.status,
  });
  const placeTaskIssue = (issue: ProjectionNode, taskId: string, stage?: string) => {
    const type = stage === 'verification' || issue.data.source_type === 'test_run'
      ? 'verification_phase'
      : stage === 'acceptance' || issue.data.source_type === 'escalation'
        ? 'acceptance_phase'
        : 'task';
    appendIssue(issuesByStage, nodeKey(type, taskId), issueSummary(issue));
  };
  const placeForTarget = (issue: ProjectionNode, targetType: string, targetId: string, stage?: string): boolean => {
    if (targetType === 'requirement') {
      const type = stage === 'design' ? 'requirement_design_phase'
        : stage === 'split' ? 'task_split_phase' : 'requirement_analysis_phase';
      appendIssue(issuesByStage, nodeKey(type, targetId), issueSummary(issue));
      return true;
    }
    if (targetType === 'task' || targetType === 'changeset') {
      for (const taskId of tasksForTarget(targetType, targetId)) placeTaskIssue(issue, taskId, stage);
      return tasksForTarget(targetType, targetId).size > 0;
    }
    if (targetType === 'feature') {
      if (stage === 'development' || stage === 'verification' || stage === 'acceptance') {
        for (const taskId of tasksForTarget(targetType, targetId)) placeTaskIssue(issue, taskId, stage);
      } else {
        for (const requirementId of requirementsForTarget(targetType, targetId)) {
          appendIssue(issuesByStage, nodeKey('requirement_design_phase', requirementId), issueSummary(issue));
        }
      }
      return true;
    }
    if (targetType === 'design_doc' || targetType === 'contract') {
      for (const requirementId of requirementsForTarget(targetType, targetId)) {
        appendIssue(issuesByStage, nodeKey('requirement_design_phase', requirementId), issueSummary(issue));
      }
      return true;
    }
    if (targetType === 'review') {
      const review = reviewsById.get(targetId);
      if (!review) return false;
      return placeForTarget(
        issue,
        String(review.data.target_type),
        String(review.data.target_id),
        String(review.data.target_stage ?? '') || undefined,
      );
    }
    return false;
  };
  for (const issue of issues) {
    if (SETTLED_ISSUE_STATUSES.has(issue.status ?? '')) continue;
    let placed = false;
    for (const relation of canonical.edges) {
      if (relation.relationType !== 'issue_relates_to' || relation.sourceType !== 'issue' || relation.source !== issue.id) continue;
      const stage = relation.label?.startsWith('stage:') ? relation.label.slice('stage:'.length) : undefined;
      placed = placeForTarget(issue, relation.targetType, relation.target, stage) || placed;
    }
    if (!placed && issue.data.source_type === 'review') {
      const review = reviewsById.get(String(issue.data.source_id ?? ''));
      if (review) {
        placed = placeForTarget(
          issue,
          String(review.data.target_type),
          String(review.data.target_id),
          String(review.data.target_stage ?? '') || undefined,
        );
      }
    }
    if (!placed) {
      for (const taskId of issue.context.taskIds ?? []) placeTaskIssue(issue, taskId);
    }
  }

  const projectedNodes = new Map<string, ProjectionNode>();
  const projectedEdges = new Map<string, ProjectionEdge>();
  const addNode = (node: ProjectionNode) => projectedNodes.set(nodeKey(node.type, node.id), node);
  const addEdge = (edge: ProjectionEdge) => projectedEdges.set(edge.id, edge);

  const addTaskBranch = (
    task: ProjectionNode,
    predecessorApproved: boolean,
    predecessorReview: ReviewSummary,
  ) => {
    if (projectedNodes.has(nodeKey('task', task.id))) return;
    const currentChangeset = currentChangesetByTask.get(task.id);
    const commitCount = currentChangeset ? (commitsByChangeset.get(currentChangeset.id)?.length ?? 0) : 0;
    const developmentReview = workflowStageReviewFor(task, 'development');
    const legacyTerminalDevelopment = task.status === 'done'
      && !hasWorkflowStageFact(task, 'development');
    const ownDevelopmentApproved = isCurrentApproval(developmentReview) || legacyTerminalDevelopment;
    const developmentEvidence = ownDevelopmentApproved
      ? 'approved'
      : phaseStatus([task.status, currentChangeset?.status ?? null]);
    const ownDevelopmentStatus = ownDevelopmentApproved
      ? 'done'
      : reviewGatedStatus(developmentEvidence, developmentReview);
    const developmentStatus = predecessorApproved
      ? ownDevelopmentStatus
      : blockedByPredecessor(predecessorReview);
    const developmentApproved = predecessorApproved && ownDevelopmentApproved;
    addNode(phaseNode({
      id: task.id,
      type: 'task',
      label: task.label,
      status: developmentStatus,
      sortKey: `04:${task.sortKey}`,
      projectId: canonical.projectId,
      sourceData: task.data,
      workflow: {
        phase: 'development',
        phaseLabel: '代码编写',
        detailTarget: { entityType: 'task', entityId: task.id, taskId: task.id },
        review: developmentReview,
        predecessorReview,
        metrics: [
          { key: 'changesets', label: '变更集', value: currentChangeset ? 1 : 0 },
          { key: 'commits', label: '提交', value: commitCount },
        ],
        workers: workersForStage(claimsByStage.get(nodeKey('task', task.id)) ?? [], 'dev', developmentStatus),
        issues: issuesByStage.get(nodeKey('task', task.id)) ?? [],
      },
    }));

    const requiredCases = (casesByTask.get(task.id) ?? [])
      .filter((testCase) => testCase.data.is_required === true && testCase.status === 'active');
    let passedCases = 0;
    let failedCases = 0;
    let runCount = 0;
    for (const testCase of requiredCases) {
      const latest = [...(runsByCase.get(testCase.id) ?? [])]
        .filter((run) => !currentChangeset || String(run.data.changeset_id ?? '') === currentChangeset.id)
        .sort((left, right) => compareFactTime(left, right, 'executed_at'))
        .at(-1);
      if (latest) runCount += 1;
      if (latest?.status === 'passed') passedCases += 1;
      if (latest?.status === 'failed' || latest?.status === 'blocked') failedCases += 1;
    }
    const testsPassed = requiredCases.length > 0 && passedCases === requiredCases.length;
    // A dirty/legacy downstream fact is not proof that this stage was legally released.
    // Preserve descendants only when the predecessor itself has an approved round.
    if (!developmentApproved && developmentReview.hasApprovedRound !== true) return;

    const verificationReview = workflowStageReviewFor(task, 'verification');
    const verificationEvidence = failedCases > 0 ? 'test_failed'
      : testsPassed ? 'passed'
        : runCount > 0 ? 'testing' : 'ready';
    const legacyTerminalVerification = task.status === 'done'
      && !hasWorkflowStageFact(task, 'verification');
    const ownVerificationStatus = legacyTerminalVerification
      ? 'done'
      : reviewGatedStatus(verificationEvidence, verificationReview);
    const verificationStatus = developmentApproved
      ? ownVerificationStatus
      : blockedByPredecessor(developmentReview);
    addNode(phaseNode({
      id: task.id,
      type: 'verification_phase',
      label: task.label,
      status: verificationStatus,
      sortKey: `05:${task.sortKey}`,
      projectId: canonical.projectId,
      sourceData: task.data,
      workflow: {
        phase: 'verification',
        phaseLabel: '测试',
        detailTarget: { entityType: 'task', entityId: task.id, taskId: task.id },
        review: verificationReview,
        predecessorReview: developmentReview,
        metrics: [
          { key: 'testCases', label: '用例', value: requiredCases.length },
          { key: 'passed', label: '通过', value: passedCases, total: requiredCases.length },
          { key: 'testRuns', label: '执行', value: runCount },
        ],
        workers: workersForStage(
          claimsByStage.get(nodeKey('verification_phase', task.id)) ?? [],
          'test',
          verificationStatus,
        ),
        issues: issuesByStage.get(nodeKey('verification_phase', task.id)) ?? [],
      },
    }));
    addEdge(workflowEdge('task', task.id, 'verification_phase', task.id));

    const ownVerificationApproved = legacyTerminalVerification
      || (testsPassed && isCurrentApproval(verificationReview));
    const verificationApproved = developmentApproved && ownVerificationApproved;
    if (!verificationApproved && verificationReview.hasApprovedRound !== true) return;
    const acceptanceReview = workflowStageReviewFor(task, 'acceptance');
    const legacyTerminalAcceptance = task.status === 'done'
      && !hasWorkflowStageFact(task, 'acceptance');
    const ownAcceptanceStatus = task.status === 'done'
      && (isCurrentApproval(acceptanceReview) || legacyTerminalAcceptance)
      ? 'done'
      : reviewGatedStatus(task.status === 'passed' || task.status === 'done' ? 'passed' : 'ready', acceptanceReview);
    const acceptanceStatus = verificationApproved
      ? ownAcceptanceStatus
      : blockedByPredecessor(verificationReview);
    addNode(phaseNode({
      id: task.id,
      type: 'acceptance_phase',
      label: task.label,
      status: acceptanceStatus,
      sortKey: `06:${task.sortKey}`,
      projectId: canonical.projectId,
      sourceData: task.data,
      workflow: {
        phase: 'acceptance',
        phaseLabel: '验收',
        detailTarget: { entityType: 'task', entityId: task.id, taskId: task.id },
        review: acceptanceReview,
        predecessorReview: verificationReview,
        metrics: [{ key: 'completion', label: '任务完成', value: task.status === 'done' ? 1 : 0, total: 1 }],
        workers: workersForStage(
          claimsByStage.get(nodeKey('acceptance_phase', task.id)) ?? [],
          'review',
          acceptanceStatus,
        ),
        issues: issuesByStage.get(nodeKey('acceptance_phase', task.id)) ?? [],
      },
    }));
    addEdge(workflowEdge('verification_phase', task.id, 'acceptance_phase', task.id));
  };

  const taskEntries = new Map<string, {
    task: ProjectionNode;
    requirementIds: Set<string>;
    approvedPredecessors: ReviewSummary[];
    blockedPredecessors: ReviewSummary[];
  }>();
  for (const requirement of [...requirements.values()].sort(compareNodes)) {
    const requirementVersion = Number(requirement.data.version);
    const hasAnalysisStage = hasWorkflowStageFact(requirement, 'analysis');
    const legacyAnalysisReview = reviewsFor(reviews, [{
      type: 'requirement',
      id: requirement.id,
      stage: null,
      ...(Number.isSafeInteger(requirementVersion) ? { version: requirementVersion } : {}),
    }]);
    const analysisReview = hasAnalysisStage
      ? workflowStageReviewFor(requirement, 'analysis')
      : legacyAnalysisReview;
    const analysisApproved = isCurrentApproval(analysisReview);
    const analysisStatus = analysisApproved
      ? 'done'
      : reviewGatedStatus(hasAnalysisStage ? 'approved' : requirement.status ?? 'ready', analysisReview);
    addNode(phaseNode({
      id: requirement.id,
      type: 'requirement_analysis_phase',
      label: requirement.label,
      status: analysisStatus,
      sortKey: `01:${requirement.sortKey}`,
      projectId: canonical.projectId,
      sourceData: requirement.data,
      workflow: {
        phase: 'analysis',
        phaseLabel: '需求分析',
        detailTarget: { entityType: 'requirement', entityId: requirement.id },
        review: analysisReview,
        metrics: [],
        workers: workersForStage(
          claimsByStage.get(nodeKey('requirement_analysis_phase', requirement.id)) ?? [],
          'analyst',
          analysisStatus,
        ),
        issues: issuesByStage.get(nodeKey('requirement_analysis_phase', requirement.id)) ?? [],
      },
    }));

    const featureIds = featureIdsByRequirement.get(requirement.id) ?? new Set<string>();
    const requirementFeatures = [...featureIds]
      .map((id) => features.get(id))
      .filter((feature): feature is ProjectionNode => Boolean(feature))
      .sort(compareNodes);
    const designIds = new Set<string>();
    const contractIds = new Set<string>();
    for (const featureId of featureIds) {
      for (const designId of designIdsByFeature.get(featureId) ?? []) {
        designIds.add(designId);
        for (const contractId of contractIdsByDesign.get(designId) ?? []) contractIds.add(contractId);
      }
    }
    const designItems = [
      ...[...designIds].map((id) => designs.get(id)).filter((node): node is ProjectionNode => Boolean(node)),
      ...[...contractIds].map((id) => contracts.get(id)).filter((node): node is ProjectionNode => Boolean(node)),
    ];
    const requirementTaskIds = taskIdsByRequirement.get(requirement.id) ?? new Set<string>();
    const requirementTasks = [...requirementTaskIds]
      .map((id) => tasks.get(id))
      .filter((task): task is ProjectionNode => Boolean(task))
      .sort(compareNodes);
    const hasDesignStage = hasWorkflowStageFact(requirement, 'design');
    const hasSplitStage = hasWorkflowStageFact(requirement, 'split');
    const hasDesignFacts = featureIds.size > 0
      || designItems.length > 0
      || hasDesignStage
      || hasSplitStage
      || requirementTasks.length > 0;
    const designWasReleased = analysisApproved
      || (analysisReview.hasApprovedRound === true && hasDesignFacts);
    if (!designWasReleased) continue;

    const designReview = workflowStageReviewFor(requirement, 'design');
    const legacyTerminalDesign = requirement.status === 'done'
      && !hasWorkflowStageFact(requirement, 'design');
    const ownDesignApproved = isCurrentApproval(designReview) || legacyTerminalDesign;
    const designApproved = analysisApproved && ownDesignApproved;
    const ownDesignStatus = ownDesignApproved
      ? 'done'
      : reviewGatedStatus(phaseStatus(designItems.map((item) => item.status)), designReview);
    const designStatus = analysisApproved
      ? ownDesignStatus
      : blockedByPredecessor(analysisReview);
    const designGates = requirementFeatures.map((feature) => {
      const featureDesignIds = designIdsByFeature.get(feature.id) ?? new Set<string>();
      const featureContracts = new Set<string>();
      for (const designId of featureDesignIds) {
        for (const contractId of contractIdsByDesign.get(designId) ?? []) featureContracts.add(contractId);
      }
      return {
        featureId: feature.id,
        featureSeq: feature.data.seq ?? null,
        featureTitle: feature.label,
        status: featureDesignIds.size > 0 && featureContracts.size > 0 ? 'ready' : 'draft',
        review: emptyReview(),
        designs: featureDesignIds.size,
        contracts: featureContracts.size,
        issues: [],
      };
    });
    addNode(phaseNode({
      id: requirement.id,
      type: 'requirement_design_phase',
      label: requirement.label,
      status: designStatus,
      color: worstColor(designItems.map((item) => item.aggregatedStatus), stageColor(designStatus)),
      sortKey: `02:${requirement.sortKey}`,
      projectId: canonical.projectId,
      sourceData: requirement.data,
      workflow: {
        phase: 'design',
        phaseLabel: '需求设计',
        detailTarget: { entityType: 'requirement', entityId: requirement.id },
        review: designReview,
        predecessorReview: analysisReview,
        metrics: [
          { key: 'features', label: '功能点', value: featureIds.size },
          { key: 'designs', label: '设计', value: designIds.size },
          { key: 'contracts', label: '契约', value: contractIds.size },
        ],
        designGates,
        workers: workersForStage(
          claimsByStage.get(nodeKey('requirement_design_phase', requirement.id)) ?? [],
          'design',
          designStatus,
        ),
        issues: issuesByStage.get(nodeKey('requirement_design_phase', requirement.id)) ?? [],
      },
    }));
    addEdge(workflowEdge('requirement_analysis_phase', requirement.id, 'requirement_design_phase', requirement.id));
    const hasSplitFacts = hasSplitStage || requirementTasks.length > 0;
    const splitWasReleased = designApproved
      || (designReview.hasApprovedRound === true && hasSplitFacts);
    if (!splitWasReleased) continue;
    const splitReview = workflowStageReviewFor(requirement, 'split');
    const legacyTerminalSplit = requirement.status === 'done'
      && !hasWorkflowStageFact(requirement, 'split');
    const ownSplitApproved = isCurrentApproval(splitReview) || legacyTerminalSplit;
    const splitApproved = designApproved && ownSplitApproved;
    const ownSplitStatus = ownSplitApproved
      ? 'done'
      : reviewGatedStatus(
        hasSplitStage ? 'approved' : phaseStatus(requirementTasks.map((task) => task.status), 'ready'),
        splitReview,
      );
    const splitStatus = designApproved
      ? ownSplitStatus
      : blockedByPredecessor(designReview);
    addNode(phaseNode({
      id: requirement.id,
      type: 'task_split_phase',
      label: requirement.label,
      status: splitStatus,
      sortKey: `03:${requirement.sortKey}`,
      projectId: canonical.projectId,
      sourceData: requirement.data,
      workflow: {
        phase: 'split',
        phaseLabel: '任务拆分',
        detailTarget: { entityType: 'requirement', entityId: requirement.id },
        review: splitReview,
        predecessorReview: designReview,
        metrics: [
          { key: 'features', label: '功能点', value: featureIds.size },
          { key: 'tasks', label: '任务', value: requirementTasks.length },
        ],
        workers: workersForStage(
          claimsByStage.get(nodeKey('task_split_phase', requirement.id)) ?? [],
          'analyst',
          splitStatus,
        ),
        issues: issuesByStage.get(nodeKey('task_split_phase', requirement.id)) ?? [],
      },
    }));
    addEdge(workflowEdge('requirement_design_phase', requirement.id, 'task_split_phase', requirement.id));

    for (const task of requirementTasks) {
      const entry = taskEntries.get(task.id) ?? {
        task,
        requirementIds: new Set<string>(),
        approvedPredecessors: [],
        blockedPredecessors: [],
      };
      entry.requirementIds.add(requirement.id);
      (splitApproved ? entry.approvedPredecessors : entry.blockedPredecessors).push(splitReview);
      taskEntries.set(task.id, entry);
    }
  }

  for (const entry of [...taskEntries.values()].sort((left, right) => compareNodes(left.task, right.task))) {
    const predecessorApproved = entry.approvedPredecessors.length > 0 && entry.blockedPredecessors.length === 0;
    const predecessorReviews = [...entry.approvedPredecessors, ...entry.blockedPredecessors];
    const wasPreviouslyReleased = entry.task.status !== 'draft'
      && predecessorReviews.length > 0
      && predecessorReviews.every((review) => review.hasApprovedRound === true);
    if (!predecessorApproved && !wasPreviouslyReleased) continue;
    const predecessorReview = predecessorApproved
      ? entry.approvedPredecessors[0]
      : aggregateReviews(entry.blockedPredecessors);
    addTaskBranch(entry.task, predecessorApproved, predecessorReview);
    for (const requirementId of entry.requirementIds) {
      addEdge(workflowEdge('task_split_phase', requirementId, 'task', entry.task.id));
    }
  }

  // Preserve conflicts and dependencies between visible real Task nodes.
  for (const relation of canonical.edges) {
    if (!['task_depends_on_task', 'task_conflicts_with_task'].includes(relation.relationType)) continue;
    if (!projectedNodes.has(nodeKey('task', relation.source)) || !projectedNodes.has(nodeKey('task', relation.target))) continue;
    projectedEdges.set(relation.id, relation);
  }

  return {
    projectId: canonical.projectId,
    nodes: [...projectedNodes.values()].sort((left, right) => left.sortKey.localeCompare(right.sortKey) || left.id.localeCompare(right.id)),
    edges: [...projectedEdges.values()].sort((left, right) => left.id.localeCompare(right.id)),
  };
}
