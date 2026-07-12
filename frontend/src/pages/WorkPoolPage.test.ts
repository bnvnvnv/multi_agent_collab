import { describe, expect, it } from 'vitest';
import type { WorkItem } from '../api/types';
import { assignmentActionsOf, drawerTargetOf, workItemDisplayStatus } from './WorkPoolPage';

function workItem(overrides: Partial<WorkItem>): WorkItem {
  return {
    workType: 'review',
    ref: { type: 'requirement', id: 'requirement-a', seq: 1 },
    title: '支付需求',
    status: 'open',
    readiness: 'ready',
    claimableByMe: true,
    since: '2026-07-12T00:00:00.000Z',
    ...overrides,
  };
}

describe('Agent work item drawer target', () => {
  it.each([
    ['requirement', 'requirement-a'],
    ['design_doc', 'design-a'],
    ['contract', 'contract-a'],
    ['task', 'task-a'],
    ['changeset', 'changeset-a'],
  ] as const)('opens a %s review on its real versioned target', (entityType, entityId) => {
    const item = workItem({
      ref: { type: entityType, id: entityId, seq: 2 },
      task: entityType === 'changeset' ? { id: 'task-a', seq: 3, title: '开发工作项' } : null,
    });

    expect(drawerTargetOf(item)).toMatchObject({
      entityType,
      entityId,
      ...(entityType === 'changeset' ? { taskId: 'task-a' } : {}),
    });
  });

  it('opens test evidence on the owning task and design work on its feature', () => {
    const testItem = workItem({
      workType: 'test',
      ref: { type: 'task', id: 'task-test', seq: 4 },
      task: { id: 'task-test', seq: 4, title: '测试工作项' },
    });
    const designItem = workItem({
      workType: 'design',
      ref: { type: 'feature', id: 'feature-a', seq: 5 },
      task: null,
    });

    expect(drawerTargetOf(testItem)).toMatchObject({ entityType: 'task', entityId: 'task-test' });
    expect(drawerTargetOf(designItem)).toMatchObject({ entityType: 'feature', entityId: 'feature-a' });
  });

  it('keeps a Feature stage review attached to its original stage instead of creating a review node', () => {
    const item = workItem({
      ref: { type: 'feature', id: 'feature-a', seq: 5 },
      extra: {
        targetType: 'feature',
        targetStage: 'verification',
        reviewRoundId: 'round-a',
        revisionNumber: 3,
      },
    });

    expect(drawerTargetOf(item)).toMatchObject({
      entityType: 'feature',
      entityId: 'feature-a',
      featureId: 'feature-a',
      reviewStage: 'verification',
    });
  });

  it.each([
    ['test', 'verification_stage_close', 'verification'],
    ['acceptance', 'acceptance_stage_close', 'acceptance'],
  ] as const)('opens %s Feature stage-close work on the stage panel', (workType, assignmentKind, targetStage) => {
    const item = workItem({
      workType,
      ref: { type: 'feature', id: 'feature-stage-close', seq: 6 },
      extra: { assignmentKind, targetStage },
    });

    expect(drawerTargetOf(item)).toMatchObject({
      entityType: 'feature',
      entityId: 'feature-stage-close',
      featureId: 'feature-stage-close',
      reviewStage: targetStage,
    });
  });

  it('only exposes assignment completion/release for my exact held non-dev work', () => {
    const mine = workItem({
      readiness: 'held',
      claimableByMe: false,
      assignmentId: 'assignment-a',
      holder: { displayName: 'me', agentName: null, isMe: true },
    });
    const other = workItem({
      readiness: 'held',
      claimableByMe: false,
      holder: { displayName: 'other', agentName: null, isMe: false },
    });

    expect(assignmentActionsOf(mine)).toEqual({ canComplete: true, canRelease: true });
    expect(assignmentActionsOf(other)).toEqual({ canComplete: false, canRelease: false });
    expect(assignmentActionsOf({ ...mine, workType: 'dev' })).toEqual({ canComplete: false, canRelease: false });
  });

  it('does not present an underlying Feature approved status as a held stage-review approval', () => {
    const heldReview = workItem({
      status: 'design_approved',
      readiness: 'held',
      claimableByMe: false,
      assignmentId: 'assignment-a',
      holder: { displayName: 'me', agentName: null, isMe: true },
    });

    expect(workItemDisplayStatus(heldReview)).toBe('reviewing');
    expect(workItemDisplayStatus({
      ...heldReview,
      extra: {
        targetStage: 'design',
        reviewStatus: 'approved',
        effectiveStatus: 'stale',
        isCurrent: false,
        invalidReason: { code: 'STAGE_REVIEW_STALE', message: '设计证据已变化' },
      },
    })).toBe('stale_review');
    expect(workItemDisplayStatus({
      ...heldReview,
      extra: { targetStage: 'design', reviewStatus: 'approved', effectiveStatus: 'approved', isCurrent: true },
    })).toBe('approved');
    expect(workItemDisplayStatus({ ...heldReview, workType: 'design' })).toBe('design_approved');
  });
});
