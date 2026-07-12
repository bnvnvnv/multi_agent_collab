import { describe, expect, it } from 'vitest';
import type { ActiveWorkerClaim } from './aggregate.js';
import type { GraphProjection, ProjectionNode } from './projection.js';
import { workflowCanvasProjection } from './workflow-projection.js';

const projectId = 'project-workers';
const requirementId = 'requirement-workers';
const featureId = 'feature-workers';

function node(type: string, id: string, status = 'draft', data: Record<string, unknown> = {}): ProjectionNode {
  return {
    id,
    type,
    label: `${type}-${id}`,
    status,
    aggregatedStatus: 'gray',
    taskId: type === 'task' ? id : null,
    context: {
      projectId,
      entityType: type,
      entityId: id,
      ...(type === 'task' ? { taskId: id, taskIds: [id] } : {}),
    },
    sortKey: `${type}:${id}`,
    data: { id, status, ...data },
  };
}

function claim(
  sourceId: string,
  workType: string,
  targetType: string,
  targetId: string,
  agentId: string | null,
  displayName: string,
  review?: { targetType: string; targetId: string; targetStage: string | null },
): ActiveWorkerClaim {
  return {
    sourceId,
    workType,
    targetType,
    targetId,
    reviewTargetType: review?.targetType ?? null,
    reviewTargetId: review?.targetId ?? null,
    reviewTargetStage: review?.targetStage ?? null,
    agentId,
    displayName,
    agentRole: null,
    claimedAt: '2026-07-12T00:00:00.000Z',
  };
}

function workers(projection: GraphProjection, type: string) {
  const phase = projection.nodes.find((candidate) => candidate.type === type && candidate.id === featureId);
  return ((phase?.data.workflow as { workers: Array<Record<string, unknown>> }).workers);
}

describe('workflow canvas active workers', () => {
  it('maps real claims to stages, follows feature review target_stage and caps stable unique workers at three', () => {
    const taskIds = ['task-z', 'task-a', 'task-c', 'task-b'];
    const canonical: GraphProjection = {
      projectId,
      nodes: [
        node('requirement', requirementId, 'done'),
        node('feature', featureId, 'done'),
        ...taskIds.map((taskId) => node('task', taskId)),
      ],
      edges: [
        {
          id: 'requirement-feature', sourceType: 'requirement', source: requirementId,
          targetType: 'feature', target: featureId, relationType: 'requirement_has_feature',
        },
        ...taskIds.map((taskId) => ({
          id: `feature-${taskId}`, sourceType: 'feature', source: featureId,
          targetType: 'task', target: taskId, relationType: 'feature_has_task',
        })),
      ],
      activeWorkerClaims: [
        claim('analysis', 'analysis', 'requirement', requirementId, 'agent-analysis', '需求分析'),
        claim('design', 'design', 'feature', featureId, 'agent-design', '方案设计'),
        claim('design-review', 'review', 'feature', featureId, 'agent-design', '方案设计', {
          targetType: 'feature', targetId: featureId, targetStage: 'design',
        }),
        claim('split', 'split', 'feature', featureId, 'agent-z', '拆分 Z'),
        claim('dev-a', 'dev', 'task', 'task-a', 'agent-a', '开发 A'),
        claim('dev-b', 'dev', 'task', 'task-b', 'agent-b', '开发 B'),
        claim('dev-c', 'dev', 'task', 'task-c', 'agent-c', '开发 C'),
        claim('dev-a-duplicate', 'dev', 'task', 'task-z', 'agent-a', '开发 A'),
        claim('test', 'test', 'task', 'task-a', 'agent-test', '测试'),
        claim('verification-review', 'review', 'feature', featureId, 'agent-review', '验证评审', {
          targetType: 'feature', targetId: featureId, targetStage: 'verification',
        }),
        claim('acceptance', 'acceptance', 'task', 'task-a', 'agent-acceptance', '验收'),
      ],
    };

    const workflow = workflowCanvasProjection(canonical);
    const requirementWorkers = ((workflow.nodes.find(
      (candidate) => candidate.type === 'requirement' && candidate.id === requirementId,
    )?.data.workflow as { workers: Array<Record<string, unknown>> }).workers);
    expect(requirementWorkers).toEqual([
      { agentId: 'agent-analysis', name: '需求分析', role: 'analyst', state: 'busy' },
    ]);
    expect(workers(workflow, 'design_phase')).toEqual([
      { agentId: 'agent-design', name: '方案设计', role: 'design', state: 'busy' },
    ]);
    expect(workers(workflow, 'development_phase')).toEqual([
      { agentId: 'agent-a', name: '开发 A', role: 'dev', state: 'busy' },
      { agentId: 'agent-b', name: '开发 B', role: 'dev', state: 'busy' },
      { agentId: 'agent-c', name: '开发 C', role: 'dev', state: 'busy' },
    ]);
    expect(workers(workflow, 'verification_phase')).toEqual([
      { agentId: 'agent-review', name: '验证评审', role: 'review', state: 'busy' },
      { agentId: 'agent-test', name: '测试', role: 'test', state: 'busy' },
    ]);
    expect(workers(workflow, 'acceptance_phase')).toEqual([
      { agentId: 'agent-acceptance', name: '验收', role: 'review', state: 'busy' },
    ]);

    for (const worker of [
      ...requirementWorkers,
      ...workers(workflow, 'design_phase'),
      ...workers(workflow, 'development_phase'),
      ...workers(workflow, 'verification_phase'),
      ...workers(workflow, 'acceptance_phase'),
    ]) {
      expect(Object.keys(worker).sort()).toEqual(['agentId', 'name', 'role', 'state']);
    }
  });

  it('keeps settled unclaimed stages visibly complete and leaves future stages claimable', () => {
    const workflow = workflowCanvasProjection({
      projectId,
      nodes: [node('requirement', requirementId, 'done'), node('feature', featureId, 'done')],
      edges: [{
        id: 'requirement-feature', sourceType: 'requirement', source: requirementId,
        targetType: 'feature', target: featureId, relationType: 'requirement_has_feature',
      }],
      activeWorkerClaims: [],
    });

    expect(workers(workflow, 'feature')).toEqual([
      { agentId: null, name: '已完成', role: 'analyst', state: 'celebrate' },
    ]);

    for (const type of ['design_phase', 'development_phase', 'verification_phase', 'acceptance_phase']) {
      const stageWorkers = workers(workflow, type);
      expect(stageWorkers).toHaveLength(1);
      expect(stageWorkers[0]).toMatchObject({ agentId: null, name: '待领取', state: 'idle' });
    }

    const requirement = workflow.nodes.find(
      (candidate) => candidate.type === 'requirement' && candidate.id === requirementId,
    );
    expect((requirement?.data.workflow as { workers: Array<Record<string, unknown>> }).workers).toEqual([
      { agentId: null, name: '已完成', role: 'analyst', state: 'celebrate' },
    ]);
  });
});
