import { describe, expect, it } from 'vitest';
import type { CanvasReviewSummary } from '../api/types';
import {
  stageReviewActionMode,
  stageReviewPresentation,
  workflowStageReviewState,
  workflowStageReviewStateLabel,
  workflowReviewStageForScope,
  workflowReviewStageLabel,
} from './stageReview';

function review(overrides: Partial<CanvasReviewSummary> = {}): CanvasReviewSummary {
  return {
    rounds: 2,
    latestRound: 2,
    latestStatus: 'approved',
    ...overrides,
  };
}

describe('workflow stage review presentation', () => {
  it('shows approved only when the server says the current evidence chain is valid', () => {
    expect(stageReviewPresentation(review({ isCurrent: true, effectiveStatus: 'approved' }))).toMatchObject({
      status: 'approved',
      validity: 'current',
    });
  });

  it('maps stage truth to exactly four product-facing review states', () => {
    expect(workflowStageReviewState(undefined, 'testing')).toBe('available');
    expect(workflowStageReviewState(undefined, 'test_failed')).toBe('available');
    expect(workflowStageReviewState(undefined, 'blocked')).toBe('available');
    expect(workflowStageReviewState(undefined, 'pending_review')).toBe('pending_review');
    expect(workflowStageReviewState({ latestStatus: 'open' }, 'passed')).toBe('pending_review');
    expect(workflowStageReviewState({ latestStatus: 'changes_requested' }, 'test_failed'))
      .toBe('changes_requested');
    expect(workflowStageReviewState({
      latestStatus: 'approved', effectiveStatus: 'approved', isCurrent: true,
    }, 'passed')).toBe('approved');
    expect(workflowStageReviewState({
      latestStatus: 'approved', effectiveStatus: 'approved', isCurrent: false,
    }, 'passed')).toBe('available');
    expect(workflowStageReviewState({
      latestStatus: 'approved', effectiveStatus: 'stale', isCurrent: false,
    }, 'context_stale')).toBe('available');

    expect(workflowStageReviewStateLabel('available')).toBe('待领取');
    expect(workflowStageReviewStateLabel('pending_review')).toBe('待审核');
    expect(workflowStageReviewStateLabel('approved')).toBe('审核通过');
    expect(workflowStageReviewStateLabel('changes_requested')).toBe('审核不通过');
  });

  it('validates Requirement and Task workflow stages and uses the canonical terms', () => {
    expect(workflowReviewStageForScope('requirement', 'analysis')).toBe('analysis');
    expect(workflowReviewStageForScope('requirement', 'split')).toBe('split');
    expect(workflowReviewStageForScope('requirement', 'development')).toBeUndefined();
    expect(workflowReviewStageForScope('task', 'verification')).toBe('verification');
    expect(workflowReviewStageForScope('task', 'design')).toBeUndefined();
    expect(workflowReviewStageLabel('split')).toBe('任务拆分');
    expect(workflowReviewStageLabel('design')).toBe('需求设计');
    expect(workflowReviewStageLabel('development')).toBe('代码编写');
    expect(workflowReviewStageLabel('verification')).toBe('测试');
    expect(workflowReviewStageLabel('acceptance')).toBe('验收');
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

  it('keeps non-approved current conclusions', () => {
    expect(stageReviewPresentation(review({ latestStatus: 'changes_requested' }))).toMatchObject({
      status: 'changes_requested',
      validity: 'current',
    });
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
