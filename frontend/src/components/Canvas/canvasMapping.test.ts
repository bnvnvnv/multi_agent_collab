import { describe, expect, it } from 'vitest';
import type { CanvasNodeDto, CanvasWorkflowData } from '../../api/types';
import { detailTargetFor, drawerTargetFor, entityLabel, nodeSize, toFlowNodes } from './canvasMapping';

const workflow: CanvasWorkflowData = {
  phase: 'verification',
  phaseLabel: '测试',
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
    entityId: 'task-a',
    label: 'TASK-7 结算校验',
    status: 'testing',
    position: { x: 10, y: 20 },
    workflow,
    ...overrides,
  };
}

describe('six-stage workflow canvas mapping', () => {
  it('keeps the synthetic visual identity while trusting the server task detail target', () => {
    const [node] = toFlowNodes([syntheticNode()]);

    expect(node.data.entityType).toBe('verification_phase');
    expect(node.data.entityId).toBe('task-a');
    expect(node.data.phaseLabel).toBe('测试');
    expect(node.data.review).toEqual(workflow.review);
    expect(node.data.metrics).toEqual(workflow.metrics);
    expect(node.data.workers).toEqual(workflow.workers);
    expect(detailTargetFor(node.data)).toEqual({
      entityType: 'task',
      entityId: 'task-a',
      taskId: 'task-a',
    });
    expect(drawerTargetFor(node.data)).toEqual({
      entityType: 'task',
      entityId: 'task-a',
      taskId: 'task-a',
      workflowStage: 'verification',
      label: 'TASK-7 结算校验',
      status: 'testing',
    });
  });

  it.each([
    ['development', 'task'],
    ['development', 'development_phase'],
    ['verification', 'verification_phase'],
    ['acceptance', 'acceptance_phase'],
  ] as const)('opens the explicit Task for %s nodes rendered as %s', (phase, entityType) => {
    const taskId = `task-${entityType}`;
    const [node] = toFlowNodes([syntheticNode({
      entityType,
      entityId: taskId,
      workflow: {
        ...workflow,
        phase,
        phaseLabel: phase,
        detailTarget: { entityType: 'task', entityId: taskId },
      },
    })]);

    expect(drawerTargetFor(node.data)).toEqual({
      entityType: 'task',
      entityId: taskId,
      taskId,
      workflowStage: phase,
      label: 'TASK-7 结算校验',
      status: 'testing',
    });
  });

  it.each([
    ['requirement_analysis_phase', 'analysis', '需求分析'],
    ['requirement_design_phase', 'design', '需求设计'],
    ['task_split_phase', 'split', '任务拆分'],
  ] as const)('maps %s to the Requirement fact for the %s phase', (entityType, phase, label) => {
    const designGates = phase === 'design' ? [{
      featureId: 'feature-a',
      featureSeq: 3,
      featureTitle: '支付确认',
      status: 'ready',
      review: { rounds: 0, latestRound: null, latestStatus: null },
      designs: 1,
      contracts: 1,
    }] : undefined;
    const [node] = toFlowNodes([syntheticNode({
      entityType,
      entityId: 'requirement-a',
      workflow: {
        ...workflow,
        phase,
        phaseLabel: label,
        detailTarget: { entityType: 'requirement', entityId: 'requirement-a' },
        designGates,
      },
    })]);

    expect(entityLabel(entityType)).toBe(label);
    expect(drawerTargetFor(node.data)).toMatchObject({
      entityType: 'requirement',
      entityId: 'requirement-a',
      workflowStage: phase,
      ...(designGates ? { designArtifacts: designGates } : {}),
    });
  });

  it('opens a Feature artifact projection without a stage review context', () => {
    const [node] = toFlowNodes([syntheticNode({
      entityType: 'feature',
      entityId: 'feature-a',
      workflow: {
        ...workflow,
        phase: 'verification',
        detailTarget: { entityType: 'feature', entityId: 'feature-a' },
      },
    })]);

    expect(drawerTargetFor(node.data)).toEqual({
      entityType: 'feature',
      entityId: 'feature-a',
      label: node.data.label,
      status: node.data.status,
    });
  });

  it('supports flattened wire fields and never requests a synthetic detail API', () => {
    const [node] = toFlowNodes([syntheticNode({
      workflow: undefined,
      phase: workflow.phase,
      phaseLabel: workflow.phaseLabel,
      detailTarget: workflow.detailTarget,
      review: workflow.review,
      metrics: workflow.metrics,
      workers: workflow.workers,
    })]);

    expect(detailTargetFor(node.data)).toEqual({ entityType: 'task', entityId: 'task-a', taskId: 'task-a' });
    expect(node.data.phase).toBe('verification');
  });

  it('allocates stable office dimensions to real Task and synthetic phase nodes', () => {
    expect(nodeSize('task')).toEqual({ width: 304, height: 272 });
    expect(nodeSize('requirement_analysis_phase')).toEqual({ width: 240, height: 272 });
    expect(nodeSize('requirement_design_phase')).toEqual({ width: 240, height: 272 });
    expect(nodeSize('task_split_phase')).toEqual({ width: 240, height: 272 });
    expect(nodeSize('verification_phase')).toEqual({ width: 304, height: 272 });
    expect(entityLabel('acceptance_phase')).toBe('验收');
  });
});
