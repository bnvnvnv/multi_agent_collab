import { describe, expect, it } from 'vitest';
import type { WorkItem } from '../api/types';
import {
  assignmentActionsOf,
  drawerTargetOf,
  workflowStageOfWorkItem,
  workItemDisplayStatus,
  workItemExecutionState,
  workItemQualifier,
} from './WorkPoolPage';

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

  it('opens an unsupported Feature review queue item as artifact details only', () => {
    const item = workItem({
      ref: { type: 'feature', id: 'feature-a', seq: 5 },
      extra: {
        targetType: 'feature',
        targetStage: 'verification',
        reviewRoundId: 'round-a',
        revisionNumber: 3,
      },
    });

    expect(drawerTargetOf(item)).toEqual({
      entityType: 'feature',
      entityId: 'feature-a',
      taskId: undefined,
      label: item.title,
      status: item.status,
    });
  });

  it.each([
    ['analysis', 'requirement', 'requirement_analysis', 'analysis'],
    ['design', 'requirement', 'requirement_design', 'design'],
    ['split', 'requirement', 'requirement_split', 'split'],
    ['dev', 'task', 'task_development', 'development'],
    ['test', 'task', 'task_verification', 'verification'],
    ['acceptance', 'task', 'task_acceptance', 'acceptance'],
  ] as const)(
    'opens %s assignment kind %s on its %s workflow panel',
    (workType, entityType, assignmentKind, workflowStage) => {
      const item = workItem({
        workType,
        ref: { type: entityType, id: `${entityType}-stage`, seq: 8 },
        extra: { assignmentKind, targetStage: workflowStage },
      });

      expect(workflowStageOfWorkItem(item)).toBe(workflowStage);
      expect(drawerTargetOf(item)).toMatchObject({
        entityType,
        entityId: `${entityType}-stage`,
        workflowStage,
      });
    },
  );

  it.each([
    ['requirement', null, 'analysis'],
    ['requirement', 'design', 'design'],
    ['requirement', 'split', 'split'],
    ['task', 'development', 'development'],
    ['task', 'verification', 'verification'],
    ['task', 'acceptance', 'acceptance'],
  ] as const)('opens a %s review with targetStage %s on the workflow panel', (entityType, targetStage, stage) => {
    const item = workItem({
      ref: { type: entityType, id: `${entityType}-review`, seq: 9 },
      extra: { targetType: entityType, targetStage, reviewRoundId: 'round-stage' },
    });

    expect(drawerTargetOf(item)).toMatchObject({
      entityType,
      entityId: `${entityType}-review`,
      workflowStage: stage,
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

  it('does not present an underlying entity status as a held workflow-stage approval', () => {
    const heldReview = workItem({
      status: 'design_approved',
      readiness: 'held',
      claimableByMe: false,
      assignmentId: 'assignment-a',
      holder: { displayName: 'me', agentName: null, isMe: true },
    });

    expect(workItemDisplayStatus(heldReview)).toBe('pending_review');
    const staleReview = {
      ...heldReview,
      extra: {
        targetStage: 'design',
        reviewStatus: 'approved',
        effectiveStatus: 'stale',
        isCurrent: false,
        invalidReason: { code: 'STAGE_REVIEW_STALE', message: '设计证据已变化' },
      },
    } satisfies WorkItem;
    expect(workItemDisplayStatus(staleReview)).toBe('available');
    expect(workItemQualifier(staleReview)).toMatchObject({
      status: 'context_stale',
      label: '批准已失效',
      title: '设计证据已变化',
    });
    expect(workItemDisplayStatus({
      ...heldReview,
      extra: { targetStage: 'design', reviewStatus: 'approved', effectiveStatus: 'approved', isCurrent: true },
    })).toBe('approved');
    expect(workItemDisplayStatus({ ...heldReview, workType: 'design' })).toBe('available');
  });

  it('keeps execution occupancy and evidence qualifiers orthogonal to review state', () => {
    const heldRework = workItem({
      workType: 'test',
      ref: { type: 'task', id: 'task-rework', seq: 11 },
      status: 'test_failed',
      readiness: 'held',
      claimableByMe: false,
      holder: { displayName: 'tester', agentName: 'test-agent', isMe: false },
      extra: {
        assignmentKind: 'task_verification',
        targetStage: 'verification',
        reviewStatus: 'changes_requested',
        effectiveStatus: 'changes_requested',
      },
    });

    expect(workItemDisplayStatus(heldRework)).toBe('changes_requested');
    expect(workItemExecutionState(heldRework)).toBe('busy');
    expect(workItemQualifier(heldRework)).toMatchObject({
      status: 'test_failed',
      label: '测试证据失败',
    });

    const blocked = workItem({
      workType: 'dev',
      ref: { type: 'task', id: 'task-blocked', seq: 12 },
      status: 'blocked',
      readiness: 'blocked',
      claimableByMe: false,
      blockedBy: [{ code: 'PREDECESSOR_STALE', message: '任务拆分批准已失效' }],
      extra: { assignmentKind: 'task_development', targetStage: 'development' },
    });
    expect(workItemDisplayStatus(blocked)).toBe('available');
    expect(workItemExecutionState(blocked)).toBe('idle');
    expect(workItemQualifier(blocked)).toMatchObject({ status: 'blocked', label: '阻塞 1 项' });

    const issueTriage = workItem({
      workType: 'triage',
      ref: { type: 'issue', id: 'issue-open', seq: 13 },
      status: 'open',
    });
    expect(workItemDisplayStatus(issueTriage)).toBe('available');
  });
});
