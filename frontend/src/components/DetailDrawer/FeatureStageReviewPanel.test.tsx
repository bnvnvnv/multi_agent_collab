import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { FeatureStageReviewSummaryResponse, ReviewRound } from '../../api/types';
import { FeatureStageReviewPanel } from './DetailDrawer';

function response(): FeatureStageReviewSummaryResponse {
  return {
    featureId: 'feature-a',
    stage: 'development',
    review: {
      rounds: 4,
      latestReviewRoundId: 'round-4',
      latestRound: 4,
      latestStatus: 'approved',
      effectiveStatus: 'stale',
      isCurrent: false,
      invalidReason: { code: 'STAGE_REVIEW_BASIS_STALE', message: '前序批准轮次已变化' },
      revisionId: 'revision-a',
      revisionNumber: 4,
      evidenceHash: 'sha256:a',
      contentHash: 'sha256:b',
      basisReviewRoundId: 'round-old',
      submittedAt: '2026-07-12T00:00:00.000Z',
      closedAt: '2026-07-12T00:01:00.000Z',
    },
    entryGate: {
      featureId: 'feature-a',
      stage: 'development',
      predecessorStage: 'design',
      allowed: false,
      approvedReviewRoundId: null,
      blockers: [{ code: 'STAGE_REVIEW_BASIS_STALE', message: '方案设计批准已失效' }],
    },
    evidenceGate: {
      featureId: 'feature-a',
      stage: 'development',
      allowed: false,
      checks: [{ code: 'current_changesets_present', passed: false }],
      blockers: [{
        code: 'current_changesets_present',
        message: '每个工作项必须提交当前变更集',
        details: {
          tasks: [{ taskId: 'task-a', taskSeq: 41, missingConditions: ['has_valid_changeset'] }],
          issues: [{
            issueId: 'issue-a', issueSeq: 9, status: 'open', severity: 'medium', maxSeverity: 'critical',
          }],
          conflicts: [{ conflictId: 'conflict-a', areaType: 'api', areaIdentifier: 'POST:/payments' }],
        },
      }],
    },
  };
}

describe('FeatureStageReviewPanel', () => {
  it('separates a historical approval from the current invalid gate conclusion', () => {
    const markup = renderToStaticMarkup(
      <FeatureStageReviewPanel stage="development" data={response()} />,
    );

    expect(markup).toContain('data-review-validity="stale"');
    expect(markup).toContain('批准已失效');
    expect(markup).toContain('历史结论：已批准，不作为当前阶段门禁依据');
    expect(markup).toContain('前序批准轮次已变化');
    expect(markup).toContain('前序门禁未满足');
    expect(markup).toContain('当前事实证据未满足');
    expect(markup).toContain('每个工作项必须提交当前变更集');
    expect(markup).toContain('TASK-41：has_valid_changeset');
    expect(markup).toContain('ISS-9：open，严重度 medium，历史最高 critical');
    expect(markup).toContain('冲突 conflict：api:POST:/payments');
    expect(markup).not.toContain('当前证据与前序批准链仍然有效');
  });

  it('offers the first submission only when the predecessor gate is open', () => {
    const data = response();
    data.review = {
      ...data.review,
      rounds: 0,
      latestRound: null,
      latestStatus: null,
      effectiveStatus: null,
      isCurrent: false,
      invalidReason: null,
      revisionId: null,
      revisionNumber: null,
      evidenceHash: null,
      contentHash: null,
      basisReviewRoundId: null,
      submittedAt: null,
      closedAt: null,
    };
    data.entryGate = { ...data.entryGate, allowed: true, blockers: [] };
    data.evidenceGate = { ...data.evidenceGate, allowed: true, blockers: [] };

    const markup = renderToStaticMarkup(
      <FeatureStageReviewPanel stage="development" data={data} onSubmitReview={() => undefined} />,
    );

    expect(markup).toContain('data-testid="feature-stage-review-submit"');
    expect(markup).toContain('aria-label="提交阶段评审"');
    expect(markup).not.toContain('disabled=""');
  });

  it('renders one open round with independent review decisions and a required rejection comment', () => {
    const data = response();
    data.review = {
      ...data.review,
      rounds: 2,
      latestRound: 2,
      latestStatus: 'open',
      effectiveStatus: 'open',
      isCurrent: true,
      invalidReason: null,
      revisionNumber: 2,
      closedAt: null,
    };
    data.entryGate = { ...data.entryGate, allowed: true, blockers: [] };
    data.evidenceGate = { ...data.evidenceGate, allowed: true, blockers: [] };
    const openRound: ReviewRound = {
      id: 'round-open',
      projectId: 'project-a',
      targetType: 'feature',
      targetId: 'feature-a',
      targetStage: 'development',
      revisionId: 'revision-a',
      revisionNumber: 2,
      roundNumber: 2,
      status: 'open',
      submittedAt: '2026-07-12T00:00:00.000Z',
      closedAt: null,
    };

    const markup = renderToStaticMarkup(
      <FeatureStageReviewPanel
        stage="development"
        data={data}
        openRound={openRound}
        onApprove={() => undefined}
        onRequestChanges={() => undefined}
      />,
    );

    expect(markup).toContain('data-testid="feature-stage-review-approve"');
    expect(markup).toContain('data-testid="feature-stage-review-reject"');
    expect(markup).toContain('aria-label="评审打回意见"');
    expect(markup).toContain('data-testid="feature-stage-review-confirm-reject"');
    expect(markup).toContain('评审轮次 #2');
    expect(markup).not.toContain('feature-stage-review-submit');
  });

  it('starts a new round for stale evidence but never for a current approval', () => {
    const stale = response();
    stale.entryGate = { ...stale.entryGate, allowed: true, blockers: [] };
    stale.evidenceGate = { ...stale.evidenceGate, allowed: true, blockers: [] };
    const staleMarkup = renderToStaticMarkup(
      <FeatureStageReviewPanel stage="development" data={stale} onSubmitReview={() => undefined} />,
    );
    expect(staleMarkup).toContain('提交下一轮评审');

    const approved = response();
    approved.review = {
      ...approved.review,
      effectiveStatus: 'approved',
      isCurrent: true,
      invalidReason: null,
    };
    approved.entryGate = { ...approved.entryGate, allowed: true, blockers: [] };
    approved.evidenceGate = { ...approved.evidenceGate, allowed: true, blockers: [] };
    const approvedMarkup = renderToStaticMarkup(
      <FeatureStageReviewPanel stage="development" data={approved} onSubmitReview={() => undefined} />,
    );
    expect(approvedMarkup).toContain('当前阶段评审已生效');
    expect(approvedMarkup).not.toContain('feature-stage-review-submit');
    expect(approvedMarkup).not.toContain('feature-stage-review-approve');
  });

  it('blocks submission and explains the current evidence gate independently of the predecessor gate', () => {
    const data = response();
    data.review = {
      ...data.review,
      rounds: 0,
      latestRound: null,
      latestStatus: null,
      effectiveStatus: null,
      isCurrent: false,
      invalidReason: null,
    };
    data.entryGate = { ...data.entryGate, allowed: true, blockers: [] };

    const markup = renderToStaticMarkup(
      <FeatureStageReviewPanel stage="development" data={data} onSubmitReview={() => undefined} />,
    );

    expect(markup).toContain('当前事实证据未满足');
    expect(markup).toContain('current_changesets_present');
    expect(markup).toContain('data-testid="feature-stage-review-submit"');
    expect(markup).toContain('disabled=""');
    expect(markup).toContain('title="当前事实证据未满足"');
  });
});
