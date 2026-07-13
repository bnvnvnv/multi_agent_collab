import { describe, expect, it } from 'vitest';
import type { GraphProjection, ProjectionEdge, ProjectionNode } from './projection.js';
import { workflowCanvasProjection } from './workflow-projection.js';

const projectId = 'project-hierarchy';
const requirementId = 'requirement-hierarchy';

type ReviewState = 'none' | 'open' | 'approved' | 'stale' | 'changes_requested';
type WorkflowView = {
  review: {
    latestStatus: string | null;
    effectiveStatus?: string | null;
    isCurrent?: boolean;
  };
  issues?: Array<{ id: string }>;
  designGates?: Array<{
    featureId: string;
    status: string;
    review: { latestStatus: string | null };
    issues: Array<{ id: string }>;
  }>;
  metrics?: Array<{ key: string; value: number; total?: number }>;
};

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
    aggregatedStatus: ['done', 'ready', 'passed', 'frozen'].includes(status) ? 'green' : 'gray',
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
  label?: string,
): ProjectionEdge {
  return {
    id: `${sourceType}:${source}|${relationType}|${targetType}:${target}`,
    sourceType,
    source,
    targetType,
    target,
    relationType,
    ...(label ? { label } : {}),
  };
}

function stageReview(state: ReviewState, stage: string): Record<string, unknown> | undefined {
  if (state === 'none') return undefined;
  const effectiveStatus = state === 'open' ? null : state;
  return {
    rounds: 1,
    latestReviewRoundId: `round-${stage}-${state}`,
    latestRound: 1,
    latestStatus: state === 'stale' ? 'approved' : state,
    effectiveStatus,
    isCurrent: state === 'approved' || state === 'changes_requested',
    invalidReason: state === 'stale'
      ? { code: 'STAGE_REVIEW_BASIS_STALE', message: '证据已变更' }
      : null,
  };
}

function featureFacts(featureId: string, reviewState: ReviewState = 'none') {
  const taskId = `task-${featureId}`;
  const designId = `design-${featureId}`;
  const contractId = `contract-${featureId}`;
  const changesetId = `changeset-${featureId}`;
  const testCaseId = `case-${featureId}`;
  const summaries = Object.fromEntries(
    ['feature', 'design', 'development', 'verification', 'acceptance']
      .map((stage) => [stage, stageReview(reviewState, stage)])
      .filter((entry) => entry[1] !== undefined),
  );
  return {
    nodes: [
      node('feature', featureId, 'ready', { stage_review_summaries: summaries }),
      node('design_doc', designId, 'frozen'),
      node('contract', contractId, 'frozen'),
      node('task', taskId, 'done'),
      node('changeset', changesetId, 'approved', {
        task_id: taskId,
        submitted_at: '2026-07-12T10:00:00.000Z',
      }, { taskId, taskIds: [taskId] }),
      node('commit', `commit-${featureId}`, 'recorded', { changeset_id: changesetId }),
      node('test_case', testCaseId, 'active', {
        task_id: taskId,
        is_required: true,
      }, { taskId, taskIds: [taskId] }),
      node('test_run', `run-${featureId}`, 'passed', {
        test_case_id: testCaseId,
        task_id: taskId,
        changeset_id: changesetId,
        executed_at: '2026-07-12T11:00:00.000Z',
      }, { taskId, taskIds: [taskId] }),
    ],
    edges: [
      edge('requirement', requirementId, 'feature', featureId, 'requirement_has_feature'),
      edge('feature', featureId, 'design_doc', designId, 'feature_has_design'),
      edge('design_doc', designId, 'contract', contractId, 'design_defines_contract'),
      edge('feature', featureId, 'task', taskId, 'feature_has_task'),
    ],
  };
}

function canonicalFor(featureIds: string[], reviewState: ReviewState = 'none'): GraphProjection {
  const facts = featureIds.map((featureId) => featureFacts(featureId, reviewState));
  return {
    projectId,
    nodes: [node('requirement', requirementId, 'ready'), ...facts.flatMap((item) => item.nodes)],
    edges: facts.flatMap((item) => item.edges),
  };
}

function workflowOf(projection: GraphProjection, type: string, id: string): WorkflowView {
  const projected = projection.nodes.find((candidate) => candidate.type === type && candidate.id === id);
  expect(projected, `${type}:${id}`).toBeTruthy();
  return projected!.data.workflow as WorkflowView;
}

describe('workflow canvas hierarchy projection', () => {
  it('projects one root and one exact four-node branch per feature without cross-branch edges', () => {
    const featureIds = ['feature-a', 'feature-b', 'feature-c'];
    const workflow = workflowCanvasProjection(canonicalFor(featureIds));

    expect(workflow.nodes.map((candidate) => `${candidate.type}:${candidate.id}`).sort()).toEqual([
      `requirement:${requirementId}`,
      ...featureIds.flatMap((featureId) => [
        `feature:${featureId}`,
        `development_phase:${featureId}`,
        `verification_phase:${featureId}`,
        `acceptance_phase:${featureId}`,
      ]),
    ].sort());
    expect(workflow.nodes).toHaveLength(1 + 4 * featureIds.length);

    const workflowTuples = workflow.edges
      .filter((candidate) => candidate.relationType === 'workflow_next')
      .map((candidate) => `${candidate.sourceType}:${candidate.source}->${candidate.targetType}:${candidate.target}`)
      .sort();
    expect(workflowTuples).toEqual(featureIds.flatMap((featureId) => [
      `requirement:${requirementId}->feature:${featureId}`,
      `feature:${featureId}->development_phase:${featureId}`,
      `development_phase:${featureId}->verification_phase:${featureId}`,
      `verification_phase:${featureId}->acceptance_phase:${featureId}`,
    ]).sort());
    expect(workflowTuples).toHaveLength(4 * featureIds.length);
  });

  it.each([
    { reviewState: 'none', expected: 'ready', expectedColor: 'yellow' },
    { reviewState: 'open', expected: 'reviewing', expectedColor: 'yellow' },
    { reviewState: 'approved', expected: 'done', expectedColor: 'green' },
    { reviewState: 'stale', expected: 'context_stale', expectedColor: 'orange' },
    { reviewState: 'changes_requested', expected: 'changes_requested', expectedColor: 'red' },
  ] as const)(
    'keeps every gate on its original node for $reviewState -> $expected',
    ({ reviewState, expected, expectedColor }) => {
      const featureId = `feature-gate-${reviewState}`;
      const workflow = workflowCanvasProjection(canonicalFor([featureId], reviewState));

      for (const type of ['feature', 'development_phase', 'verification_phase', 'acceptance_phase']) {
        const stage = workflow.nodes.find((candidate) => candidate.type === type && candidate.id === featureId);
        expect(stage?.status, type).toBe(expected);
        expect(stage?.aggregatedStatus, `${type} color`).toBe(expectedColor);
      }
      const requirementWorkflow = workflowOf(workflow, 'requirement', requirementId);
      expect(requirementWorkflow.designGates).toEqual([
        expect.objectContaining({ featureId, status: expected }),
      ]);
      expect(requirementWorkflow.review.latestStatus).toBeNull();
      expect(workflow.nodes.find((candidate) => (
        candidate.type === 'requirement' && candidate.id === requirementId
      ))?.status).toBe(
        reviewState === 'stale' || reviewState === 'changes_requested' ? expected : 'ready',
      );
      expect(workflow.nodes).toHaveLength(5);
      expect(workflow.nodes.some((candidate) => candidate.type === 'review' || candidate.type === 'issue')).toBe(false);
      expect(workflowOf(workflow, 'development_phase', featureId).review).toMatchObject({
        latestStatus: reviewState === 'none' ? null : reviewState === 'stale' ? 'approved' : reviewState,
      });
    },
  );

  it('deduplicates one development Issue linked to multiple Agent work items without spreading it', () => {
    const featureId = 'feature-shared-issue';
    const taskA = 'task-shared-a';
    const taskB = 'task-shared-b';
    const canonical = canonicalFor([featureId]);
    canonical.nodes = canonical.nodes.filter((candidate) => candidate.type !== 'task');
    canonical.nodes.push(
      node('task', taskA, 'in_progress'),
      node('task', taskB, 'in_progress'),
      node(
        'issue',
        'issue-shared',
        'open',
        { seq: 42, severity: 'high', source_type: 'review' },
        { taskIds: [taskA, taskB], targetType: 'feature', targetId: featureId },
      ),
    );
    canonical.edges = canonical.edges.filter((candidate) => candidate.relationType !== 'feature_has_task');
    canonical.edges.push(
      edge('feature', featureId, 'task', taskA, 'feature_has_task'),
      edge('feature', featureId, 'task', taskB, 'feature_has_task'),
    );

    const workflow = workflowCanvasProjection(canonical);
    expect(workflowOf(workflow, 'development_phase', featureId).issues).toEqual([
      { id: 'issue-shared', seq: 42, severity: 'high', status: 'open' },
    ]);
    for (const type of ['feature', 'verification_phase', 'acceptance_phase']) {
      expect(workflowOf(workflow, type, featureId).issues).toEqual([]);
    }
  });

  it('routes test and review Issues to verification and development without cross-stage leakage', () => {
    const featureId = 'feature-source-routed-issues';
    const taskId = `task-${featureId}`;
    const canonical = canonicalFor([featureId]);
    canonical.nodes.push(
      node(
        'issue',
        'issue-test-run',
        'open',
        { seq: 43, severity: 'high', source_type: 'test_run' },
        { taskIds: [taskId] },
      ),
      node(
        'issue',
        'issue-review',
        'open',
        { seq: 44, severity: 'high', source_type: 'review' },
        { taskIds: [taskId] },
      ),
      node(
        'issue',
        'issue-ci',
        'open',
        { seq: 45, severity: 'high', source_type: 'ci_run' },
        { taskIds: [taskId] },
      ),
    );

    const workflow = workflowCanvasProjection(canonical);
    expect(workflowOf(workflow, 'development_phase', featureId).issues).toEqual([
      { id: 'issue-review', seq: 44, severity: 'high', status: 'open' },
      { id: 'issue-ci', seq: 45, severity: 'high', status: 'open' },
    ]);
    expect(workflowOf(workflow, 'verification_phase', featureId).issues).toEqual([
      { id: 'issue-test-run', seq: 43, severity: 'high', status: 'open' },
    ]);
    expect(workflowOf(workflow, 'feature', featureId).issues).toEqual([]);
    expect(workflowOf(workflow, 'acceptance_phase', featureId).issues).toEqual([]);
    expect(workflowOf(workflow, 'requirement', requirementId).issues).toEqual([]);
  });

  it('keeps a Requirement Review Issue on the root instead of broadcasting through aggregate task context', () => {
    const featureIds = ['feature-requirement-review-a', 'feature-requirement-review-b'];
    const canonical = canonicalFor(featureIds);
    const reviewId = 'review-requirement-rejected';
    const issueId = 'issue-requirement-rejected';
    canonical.nodes.push(
      node('review', reviewId, 'changes_requested', {
        target_type: 'requirement',
        target_id: requirementId,
      }),
      node('issue', issueId, 'open', {
        seq: 46,
        severity: 'medium',
        source_type: 'review',
        source_id: reviewId,
      }, {
        taskIds: featureIds.map((featureId) => `task-${featureId}`),
      }),
    );
    canonical.edges.push(
      edge('review', reviewId, 'requirement', requirementId, 'review_targets'),
      edge('issue', issueId, 'requirement', requirementId, 'issue_relates_to'),
      edge('issue', issueId, 'review', reviewId, 'issue_relates_to'),
    );

    const workflow = workflowCanvasProjection(canonical);
    expect(workflowOf(workflow, 'requirement', requirementId).issues).toEqual([
      { id: issueId, seq: 46, severity: 'medium', status: 'open' },
    ]);
    for (const featureId of featureIds) {
      for (const type of ['feature', 'development_phase', 'verification_phase', 'acceptance_phase']) {
        expect(workflowOf(workflow, type, featureId).issues, `${type}:${featureId}`).toEqual([]);
      }
    }
  });

  it('routes shared DesignDoc and Contract Review Issues to every real design Gate and deduplicates the root', () => {
    const featureIds = ['feature-shared-design-a', 'feature-shared-design-b'];
    const canonical = canonicalFor(featureIds);
    const sharedDesignId = 'design-shared';
    const sharedContractId = 'contract-shared';
    canonical.nodes = canonical.nodes.filter((candidate) => !['design_doc', 'contract'].includes(candidate.type));
    canonical.nodes.push(
      node('design_doc', sharedDesignId, 'changes_requested'),
      node('contract', sharedContractId, 'changes_requested'),
      node('review', 'review-shared-design', 'changes_requested', {
        target_type: 'design_doc', target_id: sharedDesignId,
      }),
      node('review', 'review-shared-contract', 'rejected', {
        target_type: 'contract', target_id: sharedContractId,
      }),
      node('issue', 'issue-shared-design', 'open', {
        seq: 47, severity: 'medium', source_type: 'review', source_id: 'review-shared-design',
      }, { taskIds: featureIds.map((featureId) => `task-${featureId}`) }),
      node('issue', 'issue-shared-contract', 'open', {
        seq: 48, severity: 'medium', source_type: 'review', source_id: 'review-shared-contract',
      }, { taskIds: featureIds.map((featureId) => `task-${featureId}`) }),
    );
    canonical.edges = canonical.edges.filter((candidate) => ![
      'feature_has_design', 'design_defines_contract',
    ].includes(candidate.relationType));
    canonical.edges.push(
      ...featureIds.map((featureId) => edge('feature', featureId, 'design_doc', sharedDesignId, 'feature_has_design')),
      edge('design_doc', sharedDesignId, 'contract', sharedContractId, 'design_defines_contract'),
      edge('review', 'review-shared-design', 'design_doc', sharedDesignId, 'review_targets'),
      edge('review', 'review-shared-contract', 'contract', sharedContractId, 'review_targets'),
      edge('issue', 'issue-shared-design', 'design_doc', sharedDesignId, 'issue_relates_to'),
      edge('issue', 'issue-shared-design', 'review', 'review-shared-design', 'issue_relates_to'),
      edge('issue', 'issue-shared-contract', 'contract', sharedContractId, 'issue_relates_to'),
      edge('issue', 'issue-shared-contract', 'review', 'review-shared-contract', 'issue_relates_to'),
    );

    const workflow = workflowCanvasProjection(canonical);
    const expected = [
      { id: 'issue-shared-design', seq: 47, severity: 'medium', status: 'open' },
      { id: 'issue-shared-contract', seq: 48, severity: 'medium', status: 'open' },
    ];
    for (const featureId of featureIds) {
      expect(workflowOf(workflow, 'requirement', requirementId).designGates
        ?.find((gate) => gate.featureId === featureId)?.issues).toEqual(expected);
      for (const type of ['feature', 'development_phase', 'verification_phase', 'acceptance_phase']) {
        expect(workflowOf(workflow, type, featureId).issues, `${type}:${featureId}`).toEqual([]);
      }
    }
    expect(workflowOf(workflow, 'requirement', requirementId).issues).toEqual(expected);
  });

  it('keeps feature and design rejection Issues visible on their original stages without Tasks', () => {
    const featureId = 'feature-stage-issues-without-tasks';
    const canonical = canonicalFor([featureId]);
    canonical.nodes = canonical.nodes.filter((candidate) => ![
      'task', 'changeset', 'commit', 'test_case', 'test_run',
    ].includes(candidate.type));
    canonical.edges = canonical.edges.filter((candidate) => candidate.relationType !== 'feature_has_task');
    canonical.nodes.push(
      node('review', 'review-feature-stage', 'rejected', {
        target_type: 'feature', target_id: featureId, target_stage: 'feature',
      }),
      node('review', 'review-design-stage', 'rejected', {
        target_type: 'feature', target_id: featureId, target_stage: 'design',
      }),
      node('issue', 'issue-feature-stage', 'open', {
        seq: 51, severity: 'high', source_type: 'review', source_id: 'review-feature-stage',
      }, { taskIds: [] }),
      node('issue', 'issue-design-stage', 'open', {
        seq: 52, severity: 'high', source_type: 'review', source_id: 'review-design-stage',
      }, { taskIds: [] }),
    );
    canonical.edges.push(
      edge('review', 'review-feature-stage', 'feature', featureId, 'review_targets'),
      edge('review', 'review-design-stage', 'feature', featureId, 'review_targets'),
      edge('issue', 'issue-feature-stage', 'feature', featureId, 'issue_relates_to', 'stage:feature'),
      edge('issue', 'issue-design-stage', 'feature', featureId, 'issue_relates_to', 'stage:design'),
    );

    const workflow = workflowCanvasProjection(canonical);
    expect(workflowOf(workflow, 'feature', featureId).issues).toEqual([
      { id: 'issue-feature-stage', seq: 51, severity: 'high', status: 'open' },
    ]);
    for (const type of ['development_phase', 'verification_phase', 'acceptance_phase']) {
      expect(workflowOf(workflow, type, featureId).issues).toEqual([]);
    }
    const requirement = workflowOf(workflow, 'requirement', requirementId);
    expect(requirement.issues).toEqual([
      { id: 'issue-design-stage', seq: 52, severity: 'high', status: 'open' },
    ]);
    expect(requirement.designGates?.[0]?.issues).toEqual([
      { id: 'issue-design-stage', seq: 52, severity: 'high', status: 'open' },
    ]);
  });

  it('does not spread a stage Issue across sibling stages when Agent work items already exist', () => {
    const featureId = 'feature-stage-issue-with-task';
    const taskId = `task-${featureId}`;
    const canonical = canonicalFor([featureId]);
    canonical.nodes.push(node(
      'issue',
      'issue-development-stage',
      'open',
      { seq: 53, severity: 'high' },
      { taskIds: [taskId], targetType: 'feature', targetId: featureId },
    ));
    canonical.edges.push(edge(
      'issue',
      'issue-development-stage',
      'feature',
      featureId,
      'issue_relates_to',
      'stage:development',
    ));

    const workflow = workflowCanvasProjection(canonical);
    expect(workflowOf(workflow, 'development_phase', featureId).issues).toEqual([
      { id: 'issue-development-stage', seq: 53, severity: 'high', status: 'open' },
    ]);
    for (const type of ['feature', 'verification_phase', 'acceptance_phase']) {
      expect(workflowOf(workflow, type, featureId).issues).toEqual([]);
    }
    expect(workflowOf(workflow, 'requirement', requirementId).issues).toEqual([]);
  });

  it('ignores superseded ChangeSets in development readiness and metrics', () => {
    const featureId = 'feature-superseded';
    const taskId = `task-${featureId}`;
    const canonical = canonicalFor([featureId]);
    canonical.nodes.push(
      node('changeset', 'changeset-old', 'superseded', {
        task_id: taskId,
        submitted_at: '2026-07-11T10:00:00.000Z',
      }, { taskId, taskIds: [taskId] }),
      node('commit', 'commit-old', 'recorded', { changeset_id: 'changeset-old' }),
    );

    const workflow = workflowCanvasProjection(canonical);
    const development = workflow.nodes.find((candidate) => (
      candidate.type === 'development_phase' && candidate.id === featureId
    ));
    expect(development?.status).toBe('ready');
    expect((development?.data.workflow as WorkflowView).metrics).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'changesets', value: 1 }),
      expect.objectContaining({ key: 'commits', value: 1 }),
    ]));
  });

  it('ignores inactive and optional TestCases when projecting verification truth', () => {
    const featureId = 'feature-non-required-cases';
    const taskId = `task-${featureId}`;
    const changesetId = `changeset-${featureId}`;
    const canonical = canonicalFor([featureId]);
    for (const [caseId, isRequired, status] of [
      ['case-optional', false, 'active'],
      ['case-inactive', true, 'inactive'],
    ] as const) {
      canonical.nodes.push(
        node('test_case', caseId, status, { task_id: taskId, is_required: isRequired }, { taskId, taskIds: [taskId] }),
        node('test_run', `run-${caseId}`, 'failed', {
          test_case_id: caseId,
          task_id: taskId,
          changeset_id: changesetId,
          executed_at: '2026-07-12T12:00:00.000Z',
        }, { taskId, taskIds: [taskId] }),
      );
    }

    const workflow = workflowCanvasProjection(canonical);
    const verification = workflow.nodes.find((candidate) => (
      candidate.type === 'verification_phase' && candidate.id === featureId
    ));
    expect(verification?.status).toBe('ready');
    expect((verification?.data.workflow as WorkflowView).metrics).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'testCases', value: 1 }),
      expect.objectContaining({ key: 'passed', value: 1, total: 1 }),
      expect.objectContaining({ key: 'testRuns', value: 1 }),
    ]));
  });

  it('does not let a Run from a superseded ChangeSet recolor the current verification stage', () => {
    const featureId = 'feature-old-run';
    const taskId = `task-${featureId}`;
    const canonical = canonicalFor([featureId]);
    canonical.nodes = canonical.nodes.filter((candidate) => candidate.id !== `run-${featureId}`);
    canonical.nodes.push(
      node('changeset', 'changeset-old-run', 'superseded', {
        task_id: taskId,
        submitted_at: '2026-07-11T10:00:00.000Z',
      }, { taskId, taskIds: [taskId] }),
      node('test_run', 'run-old-failed', 'failed', {
        test_case_id: `case-${featureId}`,
        task_id: taskId,
        changeset_id: 'changeset-old-run',
        executed_at: '2026-07-11T11:00:00.000Z',
      }, { taskId, taskIds: [taskId] }),
    );

    const workflow = workflowCanvasProjection(canonical);
    const verification = workflow.nodes.find((candidate) => (
      candidate.type === 'verification_phase' && candidate.id === featureId
    ));
    expect(verification?.status).toBe('draft');
    expect(verification?.aggregatedStatus).toBe('gray');
    expect((verification?.data.workflow as WorkflowView).metrics).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'passed', value: 0, total: 1 }),
      expect.objectContaining({ key: 'testRuns', value: 0 }),
    ]));
  });
});
