import type {
  CanvasReviewSummary,
  CanvasWorkflowPhase,
  FeatureReviewStage,
} from '../api/types';

export type StageReviewValidity = 'none' | 'current' | 'stale' | 'unknown';

export interface StageReviewPresentation {
  status: string | null;
  validity: StageReviewValidity;
  title: string;
}

export type StageReviewActionMode = 'submit' | 'review' | 'none';

const STAGE_LABELS: Record<FeatureReviewStage, string> = {
  feature: '功能点',
  design: '方案设计',
  development: '编码实现',
  verification: '测试用例',
  acceptance: '完整验收',
};

export function isFeatureReviewStage(stage: string | null | undefined): stage is FeatureReviewStage {
  return Boolean(stage && stage in STAGE_LABELS);
}

export function featureReviewStageForPhase(
  phase: CanvasWorkflowPhase | undefined,
): FeatureReviewStage | undefined {
  return phase && phase !== 'requirement' ? phase : undefined;
}

export function featureReviewStageLabel(stage: FeatureReviewStage | string | null | undefined): string | null {
  return isFeatureReviewStage(stage) ? STAGE_LABELS[stage] : null;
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
