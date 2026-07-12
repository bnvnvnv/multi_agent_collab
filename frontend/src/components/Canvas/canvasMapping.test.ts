import { describe, expect, it } from 'vitest';
import type { CanvasNodeDto, CanvasWorkflowData } from '../../api/types';
import { detailTargetFor, entityLabel, nodeSize, toFlowNodes } from './canvasMapping';

const workflow: CanvasWorkflowData = {
  phase: 'verification',
  phaseLabel: '测试用例',
  detailTarget: { entityType: 'task', entityId: 'task-a', taskId: 'task-a' },
  review: {
    rounds: 4,
    latestRound: 4,
    latestStatus: 'approved',
    effectiveStatus: 'stale',
    isCurrent: false,
    invalidReason: { code: 'STAGE_REVIEW_STALE', message: '测试证据已变化' },
  },
  metrics: [
    { key: 'testCases', label: '用例', value: 12 },
    { key: 'passed', label: '通过', value: 9, total: 12 },
  ],
  workers: [{ agentId: 'agent-a', name: '测试 Agent', role: 'test', state: 'busy' }],
};

function syntheticNode(overrides: Partial<CanvasNodeDto> = {}): CanvasNodeDto {
  return {
    id: 'node-verification-a',
    entityType: 'verification_phase',
    entityId: 'feature-a',
    label: '优惠券支付功能点',
    status: 'testing',
    position: { x: 10, y: 20 },
    workflow,
    ...overrides,
  };
}

describe('workflow canvas mapping', () => {
  it('keeps the synthetic visual identity while resolving its real detail target', () => {
    const [node] = toFlowNodes([syntheticNode()]);

    expect(node.data.entityType).toBe('verification_phase');
    expect(node.data.entityId).toBe('feature-a');
    expect(node.data.phaseLabel).toBe('测试用例');
    expect(node.data.review).toEqual(workflow.review);
    expect(node.data.review?.effectiveStatus).toBe('stale');
    expect(node.data.review?.isCurrent).toBe(false);
    expect(node.data.metrics).toEqual(workflow.metrics);
    expect(node.data.workers).toEqual(workflow.workers);
    expect(detailTargetFor(node.data)).toEqual({
      entityType: 'task',
      entityId: 'task-a',
      taskId: 'task-a',
    });
  });

  it('supports the flattened wire fields and never requests a synthetic detail API', () => {
    const [node] = toFlowNodes([syntheticNode({
      workflow: undefined,
      phase: workflow.phase,
      phaseLabel: workflow.phaseLabel,
      detailTarget: workflow.detailTarget,
      review: workflow.review,
      metrics: workflow.metrics,
      workers: workflow.workers,
    })]);

    expect(detailTargetFor(node.data).entityType).toBe('task');
    expect(node.data.phase).toBe('verification');
  });

  it('falls back to ordinary entity details and allocates stable workflow dimensions', () => {
    const [node] = toFlowNodes([syntheticNode({
      entityType: 'feature',
      entityId: 'feature-a',
      workflow: undefined,
    })]);
    expect(detailTargetFor(node.data)).toEqual({ entityType: 'feature', entityId: 'feature-a' });
    expect(nodeSize('design_phase')).toEqual({ width: 240, height: 272 });
    expect(nodeSize('development_phase')).toEqual({ width: 304, height: 272 });
    expect(nodeSize('verification_phase')).toEqual({ width: 304, height: 272 });
    expect(nodeSize('requirement')).toEqual({ width: 240, height: 272 });
    expect(entityLabel('acceptance_phase')).toBe('完整验收');
  });
});
