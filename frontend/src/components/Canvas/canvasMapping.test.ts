import { describe, expect, it } from 'vitest';
import type { CanvasNodeDto, CanvasWorkflowData } from '../../api/types';
import { detailTargetFor, drawerTargetFor, entityLabel, nodeSize, toFlowNodes } from './canvasMapping';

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
  it('keeps the synthetic visual identity while resolving its feature aggregate detail target', () => {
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
      entityType: 'feature',
      entityId: 'feature-a',
    });
    expect(drawerTargetFor(node.data)).toMatchObject({
      entityType: 'feature',
      entityId: 'feature-a',
      featureId: 'feature-a',
      reviewStage: 'verification',
    });
    expect(drawerTargetFor(node.data).taskId).toBeUndefined();
  });

  it.each([
    ['development', 'development_phase'],
    ['verification', 'verification_phase'],
    ['acceptance', 'acceptance_phase'],
  ] as const)('uses one Feature + %s target for both pointer and keyboard paths', (phase, entityType) => {
    const [node] = toFlowNodes([syntheticNode({
      entityType,
      workflow: {
        ...workflow,
        phase,
        phaseLabel: phase,
        detailTarget: { entityType: 'task', entityId: `first-${phase}-task`, taskId: `first-${phase}-task` },
      },
    })]);

    expect(drawerTargetFor(node.data)).toEqual({
      entityType: 'feature',
      entityId: 'feature-a',
      featureId: 'feature-a',
      reviewStage: phase,
      label: '优惠券支付功能点',
      status: 'testing',
    });
  });

  it('carries every folded design gate from the requirement node into its Drawer target', () => {
    const designGates = [{
      featureId: 'feature-a',
      featureSeq: 7,
      featureTitle: '优惠券支付功能点',
      status: 'design_approved',
      review: {
        rounds: 1,
        latestRound: 1,
        latestStatus: 'approved',
        effectiveStatus: 'approved',
        isCurrent: true,
      },
      designs: 2,
      contracts: 3,
    }];
    const [node] = toFlowNodes([syntheticNode({
      id: 'requirement-a',
      entityType: 'requirement',
      entityId: 'requirement-a',
      label: '优惠券需求',
      workflow: {
        ...workflow,
        phase: 'requirement',
        phaseLabel: '需求与方案设计',
        detailTarget: { entityType: 'requirement', entityId: 'requirement-a' },
        designGates,
      },
    })]);

    expect(drawerTargetFor(node.data)).toEqual({
      entityType: 'requirement',
      entityId: 'requirement-a',
      label: '优惠券需求',
      status: 'testing',
      designGates,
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

    expect(detailTargetFor(node.data)).toEqual({ entityType: 'feature', entityId: 'feature-a' });
    expect(node.data.phase).toBe('verification');
  });

  it('falls back to ordinary entity details and allocates stable workflow dimensions', () => {
    const [node] = toFlowNodes([syntheticNode({
      entityType: 'feature',
      entityId: 'feature-a',
      workflow: undefined,
    })]);
    expect(detailTargetFor(node.data)).toEqual({ entityType: 'feature', entityId: 'feature-a' });
    expect(nodeSize('feature')).toEqual({ width: 240, height: 272 });
    expect(nodeSize('development_phase')).toEqual({ width: 304, height: 272 });
    expect(nodeSize('verification_phase')).toEqual({ width: 304, height: 272 });
    expect(nodeSize('requirement')).toEqual({ width: 240, height: 272 });
    expect(entityLabel('acceptance_phase')).toBe('完整验收');
  });
});
