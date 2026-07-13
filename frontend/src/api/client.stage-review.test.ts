import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  decideReview,
  getCurrentFeatureStageReviewRound,
  getFeatureStageReviewSummary,
  submitFeatureStageReview,
} from './client';
import type {
  FeatureStageReviewSubmission,
  FeatureStageReviewSummaryResponse,
  ReviewRound,
} from './types';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('getFeatureStageReviewSummary', () => {
  it('uses the real Feature stage subresource and preserves server-computed validity', async () => {
    const payload: FeatureStageReviewSummaryResponse = {
      featureId: 'feature-a',
      stage: 'verification',
      review: {
        rounds: 3,
        latestReviewRoundId: 'round-3',
        latestRound: 3,
        latestStatus: 'approved',
        effectiveStatus: 'stale',
        isCurrent: false,
        invalidReason: { code: 'STAGE_REVIEW_STALE', message: '测试证据已变化' },
        revisionId: 'revision-a',
        revisionNumber: 3,
        evidenceHash: 'sha256:a',
        contentHash: 'sha256:b',
        basisReviewRoundId: 'round-2',
        submittedAt: '2026-07-12T00:00:00.000Z',
        closedAt: '2026-07-12T00:01:00.000Z',
      },
      entryGate: {
        featureId: 'feature-a',
        stage: 'verification',
        predecessorStage: 'development',
        allowed: true,
        approvedReviewRoundId: 'round-2',
        blockers: [],
      },
      evidenceGate: {
        featureId: 'feature-a',
        stage: 'verification',
        allowed: true,
        checks: [
          { code: 'required_test_cases_present', passed: true },
          { code: 'latest_test_runs_passed', passed: true },
        ],
        blockers: [],
      },
    };
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => payload,
    } as Response);
    vi.stubGlobal('fetch', fetchMock);

    await expect(getFeatureStageReviewSummary('feature/a', 'verification')).resolves.toEqual(payload);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      '/api/v1/features/feature%2Fa/stages/verification/review-summary',
    );
  });

  it('submits immutable stage evidence and addresses the open round by Feature plus stage', async () => {
    const round: ReviewRound = {
      id: 'round-a',
      projectId: 'project-a',
      targetType: 'feature',
      targetId: 'feature/a',
      targetStage: 'verification',
      revisionId: 'revision-a',
      revisionNumber: 1,
      roundNumber: 1,
      status: 'open',
      submittedAt: '2026-07-12T00:00:00.000Z',
      closedAt: null,
    };
    const submission = {
      featureId: 'feature/a',
      stage: 'verification',
      revision: {},
      reviewRound: round,
    } as FeatureStageReviewSubmission;
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: true, status: 201, json: async () => submission } as Response)
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => round } as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 201,
        json: async () => ({
          id: 'review-a',
          reviewRoundId: round.id,
          projectId: round.projectId,
          targetType: 'feature',
          targetId: round.targetId,
          status: 'changes_requested',
          comments: '必须补充测试证据',
        }),
      } as Response);
    vi.stubGlobal('fetch', fetchMock);

    await expect(submitFeatureStageReview('feature/a', 'verification')).resolves.toEqual(submission);
    await expect(getCurrentFeatureStageReviewRound('feature/a', 'verification')).resolves.toEqual(round);
    await expect(decideReview(round.id, 'changes_requested', '必须补充测试证据')).resolves.toMatchObject({
      reviewRoundId: round.id,
      status: 'changes_requested',
      comments: '必须补充测试证据',
    });

    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      '/api/v1/features/feature%2Fa/stages/verification/submit-review',
    );
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ method: 'POST', body: '{}' });
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      '/api/v1/review-rounds/current?targetType=feature&targetId=feature%2Fa&targetStage=verification',
    );
    expect(fetchMock.mock.calls[2]?.[0]).toBe('/api/v1/reviews');
    expect(fetchMock.mock.calls[2]?.[1]).toMatchObject({
      method: 'POST',
      body: JSON.stringify({
        reviewRoundId: round.id,
        status: 'changes_requested',
        comments: '必须补充测试证据',
      }),
    });
  });
});
