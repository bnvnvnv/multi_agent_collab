import { describe, expect, it } from 'vitest';
import type { EntityNodeData } from './canvasMapping';
import { matchesWorkflowCanvasFilter, SPLIT_PROMPT } from './canvasWorkflow';

function stageNode(overrides: Partial<EntityNodeData> = {}): EntityNodeData {
  return {
    entityType: 'requirement_analysis_phase',
    entityId: 'requirement-1',
    label: '需求分析',
    status: 'ready',
    ...overrides,
  };
}

describe('CanvasWorkspace workflow presentation', () => {
  it('filters workflow nodes by the strict four-state review truth', () => {
    const available = stageNode({ status: 'context_stale' });
    const pendingReview = stageNode({
      status: 'testing',
      review: {
        rounds: 1,
        latestRound: 1,
        latestStatus: 'open',
        effectiveStatus: 'open',
        isCurrent: true,
      },
    });
    const rejected = stageNode({
      status: 'test_failed',
      review: {
        rounds: 1,
        latestRound: 1,
        latestStatus: 'changes_requested',
        effectiveStatus: 'changes_requested',
        isCurrent: true,
      },
    });
    const activelyExecuting = stageNode({
      status: 'draft',
      workers: [{ agentId: 'agent-active', name: '执行 Agent', role: 'analyst', state: 'busy' }],
    });
    const reviewingWithActiveReviewer = stageNode({
      status: 'reviewing',
      review: pendingReview.review,
      workers: [{ agentId: 'agent-review', name: '评审 Agent', role: 'review', state: 'busy' }],
    });

    expect(matchesWorkflowCanvasFilter(available, 'ready')).toBe(true);
    expect(matchesWorkflowCanvasFilter(pendingReview, 'review')).toBe(true);
    expect(matchesWorkflowCanvasFilter(pendingReview, 'active')).toBe(false);
    expect(matchesWorkflowCanvasFilter(stageNode({ status: 'draft' }), 'active')).toBe(false);
    expect(matchesWorkflowCanvasFilter(activelyExecuting, 'active')).toBe(true);
    expect(matchesWorkflowCanvasFilter(reviewingWithActiveReviewer, 'active')).toBe(true);
    expect(matchesWorkflowCanvasFilter(rejected, 'red')).toBe(true);
  });

  it('tells isolated agents that features belong to design, not task splitting', () => {
    expect(SPLIT_PROMPT).toContain('在需求设计阶段产出版本化功能点');
    expect(SPLIT_PROMPT).toContain('任务覆盖的一个或多个功能点');
    expect(SPLIT_PROMPT).not.toContain('任务拆分，产出功能点');
  });
});
