import { describe, expect, it } from 'vitest';
import type { ActiveWorkerClaim } from './aggregate.js';
import type { GraphProjection, ProjectionNode } from './projection.js';
import { workflowCanvasProjection } from './workflow-projection.js';

const projectId = 'project-workers';
const requirementId = 'requirement-workers';
const featureId = 'feature-workers';
const taskId = 'task-workers';

function approved(stage: string) {
  return {
    rounds: 1,
    latestReviewRoundId: `round-${stage}`,
    latestRound: 1,
    latestStatus: 'approved',
    effectiveStatus: 'approved',
    isCurrent: true,
  };
}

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
  agentId: string,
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
    claimedAt: '2026-07-13T00:00:00.000Z',
  };
}

function fullCanonical(activeWorkerClaims: ActiveWorkerClaim[]): GraphProjection {
  return {
    projectId,
    nodes: [
      node('requirement', requirementId, 'ready', {
        workflow_stage_summaries: {
          analysis: approved('analysis'),
          design: approved('design'),
          split: approved('split'),
        },
      }),
      node('feature', featureId, 'ready'),
      node('task', taskId, 'done', {
        seq: 17,
        workflow_stage_summaries: {
          development: approved('development'),
          verification: approved('verification'),
          acceptance: approved('acceptance'),
        },
      }),
      node('test_case', 'case-workers', 'active', { task_id: taskId, is_required: true }),
      node('test_run', 'run-workers', 'passed', {
        test_case_id: 'case-workers', task_id: taskId, executed_at: '2026-07-13T01:00:00.000Z',
      }),
    ],
    edges: [
      {
        id: 'requirement-feature', sourceType: 'requirement', source: requirementId,
        targetType: 'feature', target: featureId, relationType: 'requirement_has_feature',
      },
      {
        id: 'feature-task', sourceType: 'feature', source: featureId,
        targetType: 'task', target: taskId, relationType: 'feature_has_task',
      },
    ],
    activeWorkerClaims,
  };
}

function workers(projection: GraphProjection, type: string, id: string) {
  const phase = projection.nodes.find((candidate) => candidate.type === type && candidate.id === id);
  expect(phase, `${type}:${id}`).toBeTruthy();
  return (phase!.data.workflow as { workers: Array<Record<string, unknown>> }).workers;
}

describe('workflow canvas v4 active workers', () => {
  it('maps execution and adversarial review claims to their exact visible stage', () => {
    const projection = workflowCanvasProjection(fullCanonical([
      claim('analysis', 'analysis', 'requirement', requirementId, 'agent-analysis', '需求分析'),
      claim('design', 'design', 'requirement', requirementId, 'agent-design', '方案设计'),
      claim('split', 'split', 'requirement', requirementId, 'agent-split', '任务拆分'),
      claim('design-review', 'review', 'requirement', requirementId, 'agent-design-review', '设计评审', {
        targetType: 'requirement', targetId: requirementId, targetStage: 'design',
      }),
      claim('dev-a', 'dev', 'task', taskId, 'agent-a', '开发 A'),
      claim('dev-b', 'dev', 'task', taskId, 'agent-b', '开发 B'),
      claim('dev-c', 'dev', 'task', taskId, 'agent-c', '开发 C'),
      claim('dev-d', 'dev', 'task', taskId, 'agent-d', '开发 D'),
      claim('dev-a-duplicate', 'dev', 'task', taskId, 'agent-a', '开发 A 重复占用'),
      claim('test', 'test', 'task', taskId, 'agent-test', '测试'),
      claim('verification-review', 'review', 'task', taskId, 'agent-verifier', '测试评审', {
        targetType: 'task', targetId: taskId, targetStage: 'verification',
      }),
      claim('acceptance', 'acceptance', 'task', taskId, 'agent-acceptance', '验收'),
    ]));

    expect(workers(projection, 'requirement_analysis_phase', requirementId)).toEqual([
      { agentId: 'agent-analysis', name: '需求分析', role: 'analyst', state: 'busy' },
    ]);
    expect(workers(projection, 'requirement_design_phase', requirementId)).toEqual([
      { agentId: 'agent-design', name: '方案设计', role: 'design', state: 'busy' },
      { agentId: 'agent-design-review', name: '设计评审', role: 'review', state: 'busy' },
    ]);
    expect(workers(projection, 'task_split_phase', requirementId)).toEqual([
      { agentId: 'agent-split', name: '任务拆分', role: 'analyst', state: 'busy' },
    ]);
    expect(workers(projection, 'task', taskId)).toEqual([
      { agentId: 'agent-a', name: '开发 A', role: 'dev', state: 'busy' },
      { agentId: 'agent-b', name: '开发 B', role: 'dev', state: 'busy' },
      { agentId: 'agent-c', name: '开发 C', role: 'dev', state: 'busy' },
      { agentId: 'agent-d', name: '开发 D', role: 'dev', state: 'busy' },
    ]);
    expect(workers(projection, 'verification_phase', taskId)).toEqual([
      { agentId: 'agent-test', name: '测试', role: 'test', state: 'busy' },
      { agentId: 'agent-verifier', name: '测试评审', role: 'review', state: 'busy' },
    ]);
    expect(workers(projection, 'acceptance_phase', taskId)).toEqual([
      { agentId: 'agent-acceptance', name: '验收', role: 'review', state: 'busy' },
    ]);
    for (const type of ['task', 'verification_phase', 'acceptance_phase']) {
      const phase = projection.nodes.find((candidate) => candidate.type === type && candidate.id === taskId);
      expect(phase?.data.seq, `${type} should expose TASK-17`).toBe(17);
    }
  });

  it('exposes an idle worker only on stages that have actually been derived', () => {
    const beforeApproval = workflowCanvasProjection({
      projectId,
      nodes: [node('requirement', requirementId, 'draft')],
      edges: [],
      activeWorkerClaims: [],
    });
    expect(beforeApproval.nodes.map((candidate) => candidate.type)).toEqual(['requirement_analysis_phase']);
    expect(workers(beforeApproval, 'requirement_analysis_phase', requirementId)).toEqual([
      { agentId: null, name: '待领取', role: 'analyst', state: 'idle' },
    ]);

    const afterApproval = workflowCanvasProjection({
      projectId,
      nodes: [node('requirement', requirementId, 'ready', {
        workflow_stage_summaries: { analysis: approved('analysis') },
      })],
      edges: [],
      activeWorkerClaims: [],
    });
    expect(afterApproval.nodes.map((candidate) => candidate.type).sort()).toEqual([
      'requirement_analysis_phase', 'requirement_design_phase',
    ]);
    expect(workers(afterApproval, 'requirement_design_phase', requirementId)).toEqual([
      { agentId: null, name: '待领取', role: 'design', state: 'idle' },
    ]);
  });
});
