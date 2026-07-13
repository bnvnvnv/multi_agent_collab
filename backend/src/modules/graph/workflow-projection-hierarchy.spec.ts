import { describe, expect, it } from 'vitest';
import type { GraphProjection, ProjectionEdge, ProjectionNode } from './projection.js';
import { workflowCanvasProjection } from './workflow-projection.js';

const projectId = 'project-v5';
const requirementId = 'requirement-v5';

type ReviewState = 'open' | 'approved' | 'stale' | 'changes_requested';

function review(state: ReviewState, stage: string) {
  return {
    rounds: 1,
    hasApprovedRound: state === 'approved' || state === 'stale',
    latestReviewRoundId: `round-${stage}-${state}`,
    latestRound: 1,
    latestStatus: state === 'stale' ? 'approved' : state,
    effectiveStatus: state,
    isCurrent: state === 'approved' || state === 'changes_requested' || state === 'open',
    invalidReason: state === 'stale'
      ? { code: 'PREDECESSOR_REVIEW_STALE', message: '前序批准已失效' }
      : null,
  };
}

function summaries(values: Partial<Record<string, ReviewState>>) {
  return Object.fromEntries(Object.entries(values).map(([stage, state]) => [stage, review(state!, stage)]));
}

function node(
  type: string,
  id: string,
  status = 'draft',
  data: Record<string, unknown> = {},
  context: Record<string, unknown> = {},
): ProjectionNode {
  return {
    id,
    type,
    label: `${type}-${id}`,
    status,
    aggregatedStatus: status === 'done' || status === 'approved' || status === 'passed' ? 'green' : 'gray',
    taskId: type === 'task' ? id : null,
    context: {
      projectId,
      entityType: type,
      entityId: id,
      ...(type === 'task' ? { taskId: id, taskIds: [id] } : {}),
      ...context,
    },
    sortKey: `${type}:${id}`,
    data: { id, status, ...data },
  };
}

function edge(
  sourceType: string,
  source: string,
  targetType: string,
  target: string,
  relationType: string,
): ProjectionEdge {
  return {
    id: `${sourceType}:${source}|${relationType}|${targetType}:${target}`,
    sourceType,
    source,
    targetType,
    target,
    relationType,
  };
}

function requirement(stages: Partial<Record<string, ReviewState>> = {}): ProjectionNode {
  return node('requirement', requirementId, 'ready', {
    version: 1,
    ...(Object.keys(stages).length > 0 ? { workflow_stage_summaries: summaries(stages) } : {}),
  });
}

function task(
  id: string,
  stages: Partial<Record<string, ReviewState>> = {},
  status = 'ready',
): ProjectionNode {
  return node('task', id, status, {
    version: 1,
    ...(Object.keys(stages).length > 0 ? { workflow_stage_summaries: summaries(stages) } : {}),
  });
}

function canonical(input: {
  requirementStages?: Partial<Record<string, ReviewState>>;
  tasks?: Array<{ id: string; stages?: Partial<Record<string, ReviewState>>; status?: string; tested?: boolean }>;
  includeFeature?: boolean;
} = {}): GraphProjection {
  const featureId = 'feature-structured-only';
  const taskFacts = input.tasks ?? [];
  const includeFeature = input.includeFeature === true || taskFacts.length > 0;
  const nodes: ProjectionNode[] = [requirement(input.requirementStages)];
  const edges: ProjectionEdge[] = [];
  if (includeFeature) {
    nodes.push(node('feature', featureId, 'ready'));
    edges.push(edge('requirement', requirementId, 'feature', featureId, 'requirement_has_feature'));
  }
  for (const [index, value] of taskFacts.entries()) {
    nodes.push(task(value.id, value.stages, value.status));
    edges.push(edge('feature', featureId, 'task', value.id, 'feature_has_task'));
    if (value.tested) {
      const testCaseId = `case-${value.id}`;
      nodes.push(
        node('test_case', testCaseId, 'active', {
          task_id: value.id,
          is_required: true,
        }, { taskId: value.id, taskIds: [value.id] }),
        node('test_run', `run-${value.id}`, 'passed', {
          test_case_id: testCaseId,
          task_id: value.id,
          executed_at: `2026-07-13T00:00:0${index}.000Z`,
        }, { taskId: value.id, taskIds: [value.id] }),
      );
    }
  }
  return { projectId, nodes, edges };
}

function keys(projection: GraphProjection): string[] {
  return projection.nodes.map((candidate) => `${candidate.type}:${candidate.id}`).sort();
}

function projectedNode(projection: GraphProjection, type: string, id: string): ProjectionNode {
  const result = projection.nodes.find((candidate) => candidate.type === type && candidate.id === id);
  expect(result, `${type}:${id}`).toBeTruthy();
  return result!;
}

describe('workflow canvas v5 hierarchy', () => {
  it('starts with only Requirement analysis when no predecessor has been approved', () => {
    const projection = workflowCanvasProjection(canonical());

    expect(keys(projection)).toEqual([`requirement_analysis_phase:${requirementId}`]);
    expect(projection.edges).toEqual([]);
  });

  it('does not derive later stages from premature Feature, Task, or test facts alone', () => {
    const projection = workflowCanvasProjection(canonical({
      includeFeature: true,
      tasks: [{ id: 'premature-task', status: 'draft', tested: true }],
    }));

    expect(keys(projection)).toEqual([`requirement_analysis_phase:${requirementId}`]);
    expect(projection.edges).toEqual([]);
  });

  it('derives design only after analysis approval, then split only after design approval', () => {
    const afterAnalysis = workflowCanvasProjection(canonical({
      requirementStages: { analysis: 'approved' },
    }));
    expect(keys(afterAnalysis)).toEqual([
      `requirement_analysis_phase:${requirementId}`,
      `requirement_design_phase:${requirementId}`,
    ]);

    const afterDesign = workflowCanvasProjection(canonical({
      requirementStages: { analysis: 'approved', design: 'approved' },
    }));
    expect(keys(afterDesign)).toEqual([
      `requirement_analysis_phase:${requirementId}`,
      `requirement_design_phase:${requirementId}`,
      `task_split_phase:${requirementId}`,
    ]);
    expect(afterDesign.edges.map((candidate) => `${candidate.sourceType}->${candidate.targetType}`)).toEqual([
      'requirement_analysis_phase->requirement_design_phase',
      'requirement_design_phase->task_split_phase',
    ]);
  });

  it('does not trust premature design or split Stage facts when analysis was never approved', () => {
    const projection = workflowCanvasProjection(canonical({
      requirementStages: { analysis: 'open', design: 'open', split: 'open' },
      tasks: [{
        id: 'dirty-task',
        status: 'done',
        tested: true,
        stages: { development: 'approved', verification: 'approved', acceptance: 'approved' },
      }],
    }));

    expect(keys(projection)).toEqual([`requirement_analysis_phase:${requirementId}`]);
    expect(projection.edges).toEqual([]);
  });

  it('projects Feature as structured data only and branches once per real development Task', () => {
    const taskIds = ['task-a', 'task-b'];
    const projection = workflowCanvasProjection(canonical({
      requirementStages: { analysis: 'approved', design: 'approved', split: 'approved' },
      tasks: taskIds.map((id) => ({
        id,
        status: 'done',
        tested: true,
        stages: { development: 'approved', verification: 'approved', acceptance: 'approved' },
      })),
    }));

    expect(keys(projection)).toEqual([
      `acceptance_phase:${taskIds[0]}`,
      `acceptance_phase:${taskIds[1]}`,
      `requirement_analysis_phase:${requirementId}`,
      `requirement_design_phase:${requirementId}`,
      `task:${taskIds[0]}`,
      `task:${taskIds[1]}`,
      `task_split_phase:${requirementId}`,
      `verification_phase:${taskIds[0]}`,
      `verification_phase:${taskIds[1]}`,
    ]);
    expect(projection.nodes.some((candidate) => candidate.type === 'feature')).toBe(false);

    const tuples = projection.edges
      .filter((candidate) => candidate.relationType === 'workflow_next')
      .map((candidate) => `${candidate.sourceType}:${candidate.source}->${candidate.targetType}:${candidate.target}`)
      .sort();
    expect(tuples).toEqual([
      `requirement_analysis_phase:${requirementId}->requirement_design_phase:${requirementId}`,
      `requirement_design_phase:${requirementId}->task_split_phase:${requirementId}`,
      ...taskIds.flatMap((id) => [
        `task:${id}->verification_phase:${id}`,
        `task_split_phase:${requirementId}->task:${id}`,
        `verification_phase:${id}->acceptance_phase:${id}`,
      ]),
    ].sort());
    expect(tuples.every((tuple) => {
      const taskIdsInEdge = taskIds.filter((id) => tuple.includes(id));
      return taskIdsInEdge.length <= 1;
    })).toBe(true);
  });

  it('preserves pre-v5 terminal delivery as a completed 3 + 3N historical projection', () => {
    const facts = canonical({
      requirementStages: { analysis: 'approved' },
      tasks: [{ id: 'legacy-done-task', status: 'done', tested: true }],
    });
    const legacyRequirement = facts.nodes.find((candidate) => candidate.type === 'requirement')!;
    legacyRequirement.status = 'done';
    legacyRequirement.aggregatedStatus = 'green';
    legacyRequirement.data.status = 'done';

    const projection = workflowCanvasProjection(facts);
    expect(keys(projection)).toEqual([
      'acceptance_phase:legacy-done-task',
      `requirement_analysis_phase:${requirementId}`,
      `requirement_design_phase:${requirementId}`,
      'task:legacy-done-task',
      `task_split_phase:${requirementId}`,
      'verification_phase:legacy-done-task',
    ]);
    expect(projection.edges.filter((candidate) => candidate.relationType === 'workflow_next')).toHaveLength(5);
    expect(projection.nodes.every((candidate) => candidate.status === 'done')).toBe(true);
  });

  it('advances each Task independently through code, test, and acceptance', () => {
    const projection = workflowCanvasProjection(canonical({
      requirementStages: { analysis: 'approved', design: 'approved', split: 'approved' },
      tasks: [
        {
          id: 'task-a',
          status: 'done',
          tested: true,
          stages: { development: 'approved', verification: 'approved', acceptance: 'approved' },
        },
        { id: 'task-b', stages: { development: 'open' } },
      ],
    }));

    expect(keys(projection)).toContain('verification_phase:task-a');
    expect(keys(projection)).toContain('acceptance_phase:task-a');
    expect(keys(projection)).not.toContain('verification_phase:task-b');
    expect(keys(projection)).not.toContain('acceptance_phase:task-b');
    expect(projectedNode(projection, 'task', 'task-b').status).toBe('reviewing');
  });

  it('retains already-derived descendants and marks them stale when predecessor approvals expire', () => {
    const projection = workflowCanvasProjection(canonical({
      requirementStages: { analysis: 'stale', design: 'stale', split: 'stale' },
      tasks: [{
        id: 'task-history',
        status: 'done',
        tested: true,
        stages: { development: 'stale', verification: 'stale', acceptance: 'stale' },
      }],
    }));

    expect(keys(projection)).toEqual([
      'acceptance_phase:task-history',
      `requirement_analysis_phase:${requirementId}`,
      `requirement_design_phase:${requirementId}`,
      'task:task-history',
      `task_split_phase:${requirementId}`,
      'verification_phase:task-history',
    ]);
    for (const [type, id] of [
      ['requirement_analysis_phase', requirementId],
      ['requirement_design_phase', requirementId],
      ['task_split_phase', requirementId],
      ['task', 'task-history'],
      ['verification_phase', 'task-history'],
      ['acceptance_phase', 'task-history'],
    ]) {
      expect(projectedNode(projection, type, id).status, `${type}:${id}`).toBe('context_stale');
    }
  });

  it.each(['open', 'changes_requested'] as const)(
    'does not release draft Tasks while the first split review is %s',
    (splitState) => {
      const projection = workflowCanvasProjection(canonical({
        requirementStages: { analysis: 'approved', design: 'approved', split: splitState },
        tasks: [{ id: 'task-not-released', status: 'draft' }],
      }));

      expect(keys(projection)).toEqual([
        `requirement_analysis_phase:${requirementId}`,
        `requirement_design_phase:${requirementId}`,
        `task_split_phase:${requirementId}`,
      ]);
      expect(projectedNode(projection, 'task_split_phase', requirementId).status).toBe(
        splitState === 'open' ? 'reviewing' : 'changes_requested',
      );
    },
  );

  it('does not trust premature Task development history when split was never approved', () => {
    const projection = workflowCanvasProjection(canonical({
      requirementStages: { analysis: 'approved', design: 'approved', split: 'changes_requested' },
      tasks: [{
        id: 'task-existing',
        status: 'done',
        tested: true,
        stages: { development: 'approved', verification: 'approved', acceptance: 'approved' },
      }],
    }));

    expect(projectedNode(projection, 'task_split_phase', requirementId).status).toBe('changes_requested');
    expect(keys(projection)).not.toContain('task:task-existing');
    expect(keys(projection)).not.toContain('verification_phase:task-existing');
    expect(keys(projection)).not.toContain('acceptance_phase:task-existing');
  });

  it('does not trust premature verification or acceptance facts without predecessor approval', () => {
    const beforeDevelopmentApproval = workflowCanvasProjection(canonical({
      requirementStages: { analysis: 'approved', design: 'approved', split: 'approved' },
      tasks: [{
        id: 'dirty-verification',
        status: 'done',
        tested: true,
        stages: { development: 'changes_requested', verification: 'approved', acceptance: 'approved' },
      }],
    }));
    expect(keys(beforeDevelopmentApproval)).toContain('task:dirty-verification');
    expect(keys(beforeDevelopmentApproval)).not.toContain('verification_phase:dirty-verification');
    expect(keys(beforeDevelopmentApproval)).not.toContain('acceptance_phase:dirty-verification');

    const beforeVerificationApproval = workflowCanvasProjection(canonical({
      requirementStages: { analysis: 'approved', design: 'approved', split: 'approved' },
      tasks: [{
        id: 'dirty-acceptance',
        status: 'done',
        tested: true,
        stages: { development: 'approved', verification: 'changes_requested', acceptance: 'approved' },
      }],
    }));
    expect(keys(beforeVerificationApproval)).toContain('verification_phase:dirty-acceptance');
    expect(keys(beforeVerificationApproval)).not.toContain('acceptance_phase:dirty-acceptance');
  });

  it.each(['stale', 'changes_requested'] as const)(
    'keeps only previously released Tasks when split is %s',
    (splitState) => {
      const fixture = canonical({
        requirementStages: { analysis: 'approved', design: 'approved', split: splitState },
        tasks: [
          { id: 'task-old', status: 'ready', stages: { development: 'open' } },
          { id: 'task-new', status: 'draft' },
        ],
      });

      if (splitState === 'changes_requested') {
        const requirementNode = fixture.nodes.find(
          (candidate) => candidate.type === 'requirement' && candidate.id === requirementId,
        )!;
        const stageSummaries = requirementNode.data.workflow_stage_summaries as Record<string, ReturnType<typeof review>>;
        stageSummaries.split = { ...stageSummaries.split, hasApprovedRound: true };
      }
      const projection = workflowCanvasProjection(fixture);

      expect(keys(projection)).toContain('task:task-old');
      expect(keys(projection)).not.toContain('task:task-new');
      expect(projectedNode(projection, 'task', 'task-old').status).toBe(
        splitState === 'stale' ? 'context_stale' : 'blocked',
      );
    },
  );

  it('does not reveal a shared Task until every related Requirement split is approved', () => {
    const secondRequirementId = 'requirement-v4-second';
    const fixture = canonical({
      requirementStages: { analysis: 'approved', design: 'approved', split: 'approved' },
      tasks: [{ id: 'task-shared' }],
    });
    fixture.nodes.push(node('requirement', secondRequirementId, 'ready', {
      workflow_stage_summaries: summaries({
        analysis: 'approved', design: 'approved', split: 'changes_requested',
      }),
    }));
    fixture.edges.push(edge(
      'requirement',
      secondRequirementId,
      'feature',
      'feature-structured-only',
      'requirement_has_feature',
    ));

    const projection = workflowCanvasProjection(fixture);

    expect(keys(projection)).not.toContain('task:task-shared');
    for (const parentId of [requirementId, secondRequirementId]) {
      expect(projection.edges).not.toContainEqual(expect.objectContaining({
        sourceType: 'task_split_phase', source: parentId, targetType: 'task', target: 'task-shared',
      }));
    }
  });

  it('retains a previously released shared Task when one split approval later becomes stale', () => {
    const secondRequirementId = 'requirement-v4-second-history';
    const fixture = canonical({
      requirementStages: { analysis: 'approved', design: 'approved', split: 'approved' },
      tasks: [{ id: 'task-shared-history', status: 'ready' }],
    });
    fixture.nodes.push(node('requirement', secondRequirementId, 'ready', {
      workflow_stage_summaries: summaries({
        analysis: 'approved', design: 'approved', split: 'stale',
      }),
    }));
    fixture.edges.push(edge(
      'requirement', secondRequirementId, 'feature', 'feature-structured-only', 'requirement_has_feature',
    ));

    const projection = workflowCanvasProjection(fixture);

    expect(projectedNode(projection, 'task', 'task-shared-history').status).toBe('context_stale');
  });

  it('prefers workflow Stage Summary over contradictory legacy Feature approval', () => {
    const fixture = canonical({
      requirementStages: { analysis: 'approved', design: 'changes_requested' },
      includeFeature: true,
    });
    const feature = fixture.nodes.find((candidate) => candidate.type === 'feature')!;
    feature.data.stage_review_summaries = { design: review('approved', 'legacy-design') };

    const projection = workflowCanvasProjection(fixture);

    expect(projectedNode(projection, 'requirement_design_phase', requirementId).status).toBe('changes_requested');
    expect(keys(projection)).not.toContain(`task_split_phase:${requirementId}`);
  });
});
