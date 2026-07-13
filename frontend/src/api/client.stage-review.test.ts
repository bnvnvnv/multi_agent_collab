import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  decideReview,
  getCurrentReviewRound,
  getCurrentRequirementStageReviewRound,
  getCurrentTaskStageReviewRound,
  getRequirementStageReviewSummary,
  getTaskStageReviewSummary,
  listReviews,
  reviewEntity,
  submitEntityReview,
  submitRequirementStageReview,
  submitTaskStageReview,
} from './client';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Requirement/Task workflow stage review client', () => {
  it('rejects generic Requirement and Task submission before issuing a request', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(submitEntityReview('requirement', 'requirement-a')).rejects.toMatchObject({
      code: 'REQUIREMENT_STAGE_REVIEW_REQUIRED',
      message: expect.stringContaining('阶段 API'),
    });
    await expect(submitEntityReview('task', 'task-a')).rejects.toMatchObject({
      code: 'TASK_STAGE_REVIEW_REQUIRED',
      message: expect.stringContaining('阶段 API'),
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects all new ChangeSet review commands before issuing a request', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(submitEntityReview('changeset', 'changeset-a')).rejects.toMatchObject({
      code: 'CHANGESET_REVIEW_READ_ONLY',
    });
    await expect(getCurrentReviewRound('changeset', 'changeset-a')).rejects.toMatchObject({
      code: 'CHANGESET_REVIEW_READ_ONLY',
    });
    await expect(reviewEntity('changeset', 'changeset-a', 'approved')).rejects.toMatchObject({
      code: 'CHANGESET_REVIEW_READ_ONLY',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps ChangeSet review history available as a read-only query', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ items: [], total: 0, page: 1, pageSize: 20 }),
    } as Response);
    vi.stubGlobal('fetch', fetchMock);

    await listReviews('changeset', 'changeset/a');

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      '/api/v1/reviews?targetType=changeset&targetId=changeset%2Fa&pageSize=20',
    );
  });

  it('uses Requirement stage subresources and omits targetStage only for analysis current-round lookup', async () => {
    const payload = { scopeType: 'requirement', scopeId: 'requirement/a', stage: 'analysis' };
    const round = {
      id: 'round-analysis',
      targetType: 'requirement',
      targetId: 'requirement/a',
      targetStage: null,
    };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => payload } as Response)
      .mockResolvedValueOnce({ ok: true, status: 201, json: async () => ({ ...payload, reviewRound: round }) } as Response)
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => round } as Response)
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ ...round, targetStage: 'design' }) } as Response);
    vi.stubGlobal('fetch', fetchMock);

    await getRequirementStageReviewSummary('requirement/a', 'analysis');
    await submitRequirementStageReview('requirement/a', 'analysis');
    await getCurrentRequirementStageReviewRound('requirement/a', 'analysis');
    await getCurrentRequirementStageReviewRound('requirement/a', 'design');

    expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
      '/api/v1/requirements/requirement%2Fa/stages/analysis/review-summary',
      '/api/v1/requirements/requirement%2Fa/stages/analysis/submit-review',
      '/api/v1/review-rounds/current?targetType=requirement&targetId=requirement%2Fa',
      '/api/v1/review-rounds/current?targetType=requirement&targetId=requirement%2Fa&targetStage=design',
    ]);
  });

  it('uses Task stage subresources and includes targetStage in the current-round lookup', async () => {
    const payload = { scopeType: 'task', scopeId: 'task/a', stage: 'verification' };
    const round = {
      id: 'round-verification',
      targetType: 'task',
      targetId: 'task/a',
      targetStage: 'verification',
    };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => payload } as Response)
      .mockResolvedValueOnce({ ok: true, status: 201, json: async () => ({ ...payload, reviewRound: round }) } as Response)
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => round } as Response);
    vi.stubGlobal('fetch', fetchMock);

    await getTaskStageReviewSummary('task/a', 'verification');
    await submitTaskStageReview('task/a', 'verification', {
      completionSummary: '已补充回归测试证据',
      checklist: ['必测用例已通过'],
      evidenceRefs: [{ type: 'test_run', id: 'run-a', note: '最新执行' }],
      structuredEvidence: { regressionPassed: true },
    });
    await getCurrentTaskStageReviewRound('task/a', 'verification');

    expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
      '/api/v1/tasks/task%2Fa/stages/verification/review-summary',
      '/api/v1/tasks/task%2Fa/stages/verification/submit-review',
      '/api/v1/review-rounds/current?targetType=task&targetId=task%2Fa&targetStage=verification',
    ]);
    expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({
      method: 'POST',
      body: JSON.stringify({
        completionSummary: '已补充回归测试证据',
        checklist: ['必测用例已通过'],
        evidenceRefs: [{ type: 'test_run', id: 'run-a', note: '最新执行' }],
        structuredEvidence: { regressionPassed: true },
      }),
    });
  });
});
