import { describe, expect, it } from 'vitest';
import type { CanvasReviewSummary } from '../api/types';
import {
  featureReviewStageForPhase,
  featureReviewStageLabel,
  stageReviewActionMode,
  stageReviewPresentation,
} from './stageReview';

function review(overrides: Partial<CanvasReviewSummary> = {}): CanvasReviewSummary {
  return {
    rounds: 2,
    latestRound: 2,
    latestStatus: 'approved',
    ...overrides,
  };
}

describe('feature stage review presentation', () => {
  it('shows approved only when the server says the current evidence chain is valid', () => {
    expect(stageReviewPresentation(review({ isCurrent: true, effectiveStatus: 'approved' }))).toMatchObject({
      status: 'approved',
      validity: 'current',
    });
  });

  it('never presents a stale approved round as an effective approval', () => {
    expect(stageReviewPresentation(review({
      isCurrent: false,
      effectiveStatus: 'stale',
      invalidReason: { code: 'STAGE_REVIEW_STALE', message: '证据已变化' },
    }))).toEqual({
      status: 'stale_review',
      validity: 'stale',
      title: '证据已变化',
    });
  });

  it('treats legacy approved summaries without validity fields as unknown', () => {
    expect(stageReviewPresentation(review())).toMatchObject({
      status: 'approval_unknown',
      validity: 'unknown',
    });
  });

  it('keeps non-approved current conclusions and maps only feature workflow stages', () => {
    expect(stageReviewPresentation(review({ latestStatus: 'changes_requested' }))).toMatchObject({
      status: 'changes_requested',
      validity: 'current',
    });
    expect(featureReviewStageForPhase('requirement')).toBeUndefined();
    expect(featureReviewStageForPhase('verification')).toBe('verification');
    expect(featureReviewStageLabel('verification')).toBe('测试用例');
  });

  it('does not label an empty summary stale merely because isCurrent is false', () => {
    expect(stageReviewPresentation({
      rounds: 0,
      latestRound: null,
      latestStatus: null,
      effectiveStatus: null,
      isCurrent: false,
      invalidReason: null,
    })).toEqual({
      status: null,
      validity: 'none',
      title: '尚未发起阶段评审',
    });
  });

  it('derives human actions only from the effective stage review state', () => {
    expect(stageReviewActionMode(undefined)).toBe('submit');
    expect(stageReviewActionMode(review({ latestStatus: 'open', effectiveStatus: 'open', isCurrent: true })))
      .toBe('review');
    expect(stageReviewActionMode(review({ latestStatus: 'approved', effectiveStatus: 'approved', isCurrent: true })))
      .toBe('none');
    expect(stageReviewActionMode(review({ latestStatus: 'approved', effectiveStatus: 'stale', isCurrent: false })))
      .toBe('submit');
    expect(stageReviewActionMode(review({ latestStatus: 'changes_requested', effectiveStatus: 'changes_requested' })))
      .toBe('submit');
  });
});
