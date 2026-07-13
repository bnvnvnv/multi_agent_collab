import type {
  CanvasReviewSummary,
  WorkflowReviewStage,
} from '../api/types';

export type StageReviewValidity = 'none' | 'current' | 'stale' | 'unknown';

/**
 * Product-facing state of one six-stage node. Execution, evidence and blockers are
 * orthogonal qualifiers and must never introduce another value here.
 */
export type WorkflowStageReviewState =
  | 'available'
  | 'pending_review'
  | 'approved'
  | 'changes_requested';

export interface WorkflowStageReviewFacts {
  latestStatus?: string | null;
  effectiveStatus?: string | null;
  isCurrent?: boolean;
}

export interface StageReviewPresentation {
  status: string | null;
  validity: StageReviewValidity;
  title: string;
}

export type StageReviewActionMode = 'submit' | 'review' | 'none';

const WORKFLOW_STAGE_LABELS: Record<WorkflowReviewStage, string> = {
  analysis: '需求分析',
  design: '需求设计',
  split: '任务拆分',
  development: '代码编写',
  verification: '测试',
  acceptance: '验收',
};

const WORKFLOW_REVIEW_STATE_LABELS: Record<WorkflowStageReviewState, string> = {
  available: '待领取',
  pending_review: '待审核',
  approved: '审核通过',
  changes_requested: '审核不通过',
};

const PENDING_REVIEW_STATUSES = new Set(['open', 'pending_review', 'submitted_for_review']);
const REJECTED_REVIEW_STATUSES = new Set(['changes_requested', 'rejected']);
const INVALID_APPROVAL_STATUSES = new Set([
  'stale',
  'stale_review',
  'context_stale',
  'approval_unknown',
]);

function normalizedStatus(status: string | null | undefined): string {
  return (status ?? '').trim().toLowerCase();
}

/**
 * Resolves the strict four-state review lifecycle. In particular, an historical
 * approval is fail-closed unless the server explicitly returns both
 * effectiveStatus=approved and isCurrent=true.
 */
export function workflowStageReviewState(
  facts: WorkflowStageReviewFacts | null | undefined,
  fallbackStatus?: string | null,
): WorkflowStageReviewState {
  const effectiveStatus = normalizedStatus(facts?.effectiveStatus);
  const latestStatus = normalizedStatus(facts?.latestStatus);

  if (INVALID_APPROVAL_STATUSES.has(effectiveStatus)) return 'available';
  if (effectiveStatus === 'approved') {
    return facts?.isCurrent === true ? 'approved' : 'available';
  }
  if (REJECTED_REVIEW_STATUSES.has(effectiveStatus)) return 'changes_requested';
  if (PENDING_REVIEW_STATUSES.has(effectiveStatus)) return 'pending_review';

  // latestStatus remains useful for open/rejected rounds, but is never sufficient
  // to prove an approval current.
  if (latestStatus === 'approved' || INVALID_APPROVAL_STATUSES.has(latestStatus)) return 'available';
  if (REJECTED_REVIEW_STATUSES.has(latestStatus)) return 'changes_requested';
  if (PENDING_REVIEW_STATUSES.has(latestStatus)) return 'pending_review';

  const fallback = normalizedStatus(fallbackStatus);
  if (REJECTED_REVIEW_STATUSES.has(fallback)) return 'changes_requested';
  if (PENDING_REVIEW_STATUSES.has(fallback)) return 'pending_review';
  return 'available';
}

export function workflowStageReviewStateLabel(
  state: WorkflowStageReviewState,
): string {
  return WORKFLOW_REVIEW_STATE_LABELS[state];
}

export function isWorkflowReviewStage(stage: string | null | undefined): stage is WorkflowReviewStage {
  return Boolean(stage && stage in WORKFLOW_STAGE_LABELS);
}

export function workflowReviewStageForScope(
  scopeType: string | null | undefined,
  stage: string | null | undefined,
): WorkflowReviewStage | undefined {
  if (!isWorkflowReviewStage(stage)) return undefined;
  const type = (scopeType ?? '').toLowerCase();
  if (type === 'requirement' && (stage === 'analysis' || stage === 'design' || stage === 'split')) return stage;
  if (type === 'task' && (stage === 'development' || stage === 'verification' || stage === 'acceptance')) return stage;
  return undefined;
}

export function workflowReviewStageLabel(stage: string | null | undefined): string | null {
  return isWorkflowReviewStage(stage) ? WORKFLOW_STAGE_LABELS[stage] : null;
}

/**
 * Human actions follow the server-computed stage truth. An open round can only be decided;
 * a current approval is terminal; explicit rejection/staleness states can create a new round.
 */
export function stageReviewActionMode(
  review: CanvasReviewSummary | null | undefined,
): StageReviewActionMode {
  if (!review || review.rounds <= 0 || !review.latestStatus) return 'submit';
  const status = review.effectiveStatus ?? review.latestStatus;
  if (status === 'open') return 'review';
  if (status === 'approved' && review.isCurrent === true) return 'none';
  if (
    status === 'stale'
    || status === 'changes_requested'
    || status === 'rejected'
    || status === 'superseded'
    || (review.latestStatus === 'approved' && review.isCurrent !== true)
  ) {
    return 'submit';
  }
  return 'none';
}

/**
 * latestStatus is an audit fact, not an approval gate. Only the server-computed
 * effectiveStatus + isCurrent pair may be presented as a current approval.
 */
export function stageReviewPresentation(
  review: CanvasReviewSummary | null | undefined,
): StageReviewPresentation {
  if (!review || review.rounds <= 0 || !review.latestStatus) {
    return { status: null, validity: 'none', title: '尚未发起阶段评审' };
  }

  if (review.effectiveStatus === 'stale') {
    return {
      status: 'stale_review',
      validity: 'stale',
      title: review.invalidReason?.message ?? '评审依据已变化，需要基于当前证据重新评审',
    };
  }

  if (review.latestStatus === 'approved') {
    if (review.isCurrent === true && review.effectiveStatus === 'approved') {
      return { status: 'approved', validity: 'current', title: '当前证据与前序批准链仍然有效' };
    }
    return {
      status: 'approval_unknown',
      validity: 'unknown',
      title: '服务端未返回当前证据有效性，历史批准不能作为当前门禁结论',
    };
  }

  return {
    status: review.effectiveStatus ?? review.latestStatus,
    validity: 'current',
    title: '当前评审轮结论',
  };
}
