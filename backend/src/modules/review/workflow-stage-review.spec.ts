import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { getPool } from '../../database/db.js';
import { createTestApp, destroyTestApp, DEV_AUTH, seedIds } from '../../test/setup.js';
import { buildGraphProjection, loadProjectCurrentWorkflowSnapshots } from '../graph/projection.js';
import { workflowCanvasProjection } from '../graph/workflow-projection.js';
import { WORKFLOW_STAGE_LABELS, buildWorkflowStageSnapshot } from './workflow-stage-review.js';
import {
  changesetPayload,
  createRequirement,
  createTask,
  createTestCase,
  prepareFeatureDesignApproved,
  prepareInProgressTask,
  registerMember,
  submitChangeset,
  submitReviewDecision,
  taskPayload,
  type Actor,
} from '../../test/helpers.js';

let app: Express;
let projectId: string;
let evidenceReviewer: Actor;
let stageReviewer: Actor;
let tester: Actor;
let secondDeveloper: Actor;

beforeAll(async () => {
  app = await createTestApp();
  projectId = (await seedIds()).projectId;
  evidenceReviewer = await registerMember(app, projectId, 'workflow-evidence-reviewer');
  stageReviewer = await registerMember(app, projectId, 'workflow-stage-reviewer');
  tester = await registerMember(app, projectId, 'workflow-stage-tester', 'tester');
  secondDeveloper = await registerMember(app, projectId, 'workflow-second-developer', 'developer');
});

afterAll(destroyTestApp);

async function submit(
  scope: 'requirements' | 'tasks',
  id: string,
  stage: string,
  actor: Actor | null = null,
  body: Record<string, unknown> = {},
) {
  return request(app)
    .post(`/api/v1/${scope}/${id}/stages/${stage}/submit-review`)
    .set(actor ? actor.auth : DEV_AUTH)
    .send(body);
}

async function summary(scope: 'requirements' | 'tasks', id: string, stage: string) {
  return request(app)
    .get(`/api/v1/${scope}/${id}/stages/${stage}/review-summary`)
    .set(DEV_AUTH);
}

interface BoundAgent {
  accountId: string;
  apiKeyId: string;
  agentId: string;
  auth: { Authorization: string };
}

async function createBoundAgent(
  name: string,
  role: 'reviewer' | 'developer' | 'coordinator',
  scopes: string[] = ['requirement:create', 'review:create'],
): Promise<BoundAgent> {
  const identity = await request(app)
    .post('/api/v1/agent-identities')
    .set(DEV_AUTH)
    .send({ name, role });
  expect(identity.status, JSON.stringify(identity.body)).toBe(201);
  const assignment = await request(app)
    .post(`/api/v1/projects/${projectId}/agent-roles`)
    .set(DEV_AUTH)
    .send({ agentId: identity.body.id, role });
  expect(assignment.status, JSON.stringify(assignment.body)).toBe(201);
  const key = await request(app)
    .post(`/api/v1/agent-identities/${identity.body.id}/api-keys`)
    .set(DEV_AUTH)
    .send({
      name: `${name}-key`,
      scopes,
      projectIds: [projectId],
      expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    });
  expect(key.status, JSON.stringify(key.body)).toBe(201);
  return {
    accountId: identity.body.accountId,
    apiKeyId: key.body.id,
    agentId: identity.body.id,
    auth: { Authorization: `Bearer ${key.body.rawKey}` },
  };
}

async function assignReview(agent: BoundAgent, targetId: string, reviewRoundId: string) {
  return (
    await getPool().query(
      `INSERT INTO work_assignments
         (project_id, work_type, work_key, target_type, target_id,
          account_id, api_key_id, agent_id, expires_at)
       VALUES ($1,'review',$2,'requirement',$3,$4,$5,$6,now() + interval '1 hour')
       RETURNING id`,
      [
        projectId,
        `review:${targetId}:${reviewRoundId}`,
        targetId,
        agent.accountId,
        agent.apiKeyId,
        agent.agentId,
      ],
    )
  ).rows[0];
}

describe('generic Requirement/Task workflow stage review truth (PostgreSQL)', () => {
  it('uses the canonical analysis endpoint while preserving native Requirement revision review truth', async () => {
    const requirement = await createRequirement(app, projectId, 'workflow-analysis-alias');
    const submitted = await submit('requirements', requirement.id, 'analysis');
    expect(submitted.status, JSON.stringify(submitted.body)).toBe(201);
    expect(submitted.body.reviewRound).toMatchObject({
      targetType: 'requirement',
      targetId: requirement.id,
      targetStage: null,
      revisionNumber: 1,
    });
    const context = await request(app)
      .get(`/api/v1/review-rounds/${submitted.body.reviewRound.id}/workflow-stage-context`)
      .set(stageReviewer.auth);
    expect(context.status).toBe(200);
    expect(context.body).toMatchObject({
      scopeType: 'requirement',
      scopeId: requirement.id,
      stage: 'analysis',
      revision: {
        id: submitted.body.reviewRound.revisionId,
        revisionNumber: 1,
        snapshot: { title: 'workflow-analysis-alias' },
        basisReviewRoundIds: [],
      },
    });
    await submitReviewDecision(app, stageReviewer, submitted.body.reviewRound.id);
    const result = await summary('requirements', requirement.id, 'analysis');
    expect(result.body.review).toMatchObject({
      rounds: 1,
      latestReviewRoundId: submitted.body.reviewRound.id,
      latestStatus: 'approved',
      effectiveStatus: 'approved',
      isCurrent: true,
    });
    const duplicateTruth = await getPool().query(
      `SELECT count(*)::int AS n FROM workflow_stage_revisions
        WHERE scope_type = 'requirement' AND scope_id = $1 AND stage = 'analysis'`,
      [requirement.id],
    );
    expect(duplicateTruth.rows[0].n).toBe(0);
  });

  it('binds Requirement analysis independence to the immutable Requirement revision author', async () => {
    const author = await createBoundAgent('workflow-analysis-author', 'coordinator');
    const requirement = await request(app)
      .post('/api/v1/requirements')
      .set(author.auth)
      .send({ projectId, title: 'analysis-author-isolation', markdown: '# analysis author isolation' });
    expect(requirement.status, JSON.stringify(requirement.body)).toBe(201);

    const submittedByAnotherPrincipal = await submit('requirements', requirement.body.id, 'analysis');
    expect(submittedByAnotherPrincipal.status, JSON.stringify(submittedByAnotherPrincipal.body)).toBe(201);
    await assignReview(author, requirement.body.id, submittedByAnotherPrincipal.body.reviewRound.id);

    const decision = await request(app)
      .post('/api/v1/reviews')
      .set(author.auth)
      .send({ reviewRoundId: submittedByAnotherPrincipal.body.reviewRound.id, status: 'approved' });
    expect(decision.status).toBe(403);
    expect(decision.body.code).toBe('SELF_REVIEW_FORBIDDEN');
  });

  it('requires a bound Agent to hold the exact active stage assignment before submission', async () => {
    const holder = await createBoundAgent(
      'workflow-analysis-holder',
      'coordinator',
      ['requirement:read', 'requirement:submit'],
    );
    const otherAgent = await createBoundAgent(
      'workflow-analysis-other-holder',
      'coordinator',
      ['requirement:read', 'requirement:submit'],
    );
    const requirement = await createRequirement(app, projectId, 'workflow-analysis-assignment');

    const unclaimed = await submit('requirements', requirement.id, 'analysis', holder);
    expect(unclaimed.status).toBe(403);

    const assignment = (
      await getPool().query(
        `INSERT INTO work_assignments
           (project_id, work_type, work_key, target_type, target_id,
            account_id, api_key_id, agent_id, expires_at)
         VALUES ($1,'analysis',$2,'requirement',$3,$4,$5,$6,now() + interval '1 hour')
         RETURNING id`,
        [
          projectId,
          `analysis:${requirement.id}`,
          requirement.id,
          otherAgent.accountId,
          otherAgent.apiKeyId,
          otherAgent.agentId,
        ],
      )
    ).rows[0];
    const wrongPrincipal = await submit('requirements', requirement.id, 'analysis', holder);
    expect(wrongPrincipal.status).toBe(403);

    await getPool().query(
      `UPDATE work_assignments
          SET account_id = $2, api_key_id = $3, agent_id = $4,
              expires_at = now() - interval '1 minute'
        WHERE id = $1`,
      [assignment.id, holder.accountId, holder.apiKeyId, holder.agentId],
    );
    const expired = await submit('requirements', requirement.id, 'analysis', holder);
    expect(expired.status).toBe(403);

    await getPool().query(
      `UPDATE work_assignments SET expires_at = now() + interval '1 hour' WHERE id = $1`,
      [assignment.id],
    );
    const submitted = await submit('requirements', requirement.id, 'analysis', holder);
    expect(submitted.status, JSON.stringify(submitted.body)).toBe(201);
    const completed = await getPool().query(
      `SELECT status FROM work_assignments WHERE id = $1`,
      [assignment.id],
    );
    expect(completed.rows[0].status).toBe('completed');

    const rejected = await submitReviewDecision(
      app,
      stageReviewer,
      submitted.body.reviewRound.id,
      'changes_requested',
      '补充需求边界与异常路径',
    );
    expect(rejected.status).toBe('changes_requested');
    const reclaimed = await request(app)
      .post('/api/v1/agent/work-queue/claim-next')
      .set(otherAgent.auth)
      .send({ projectId, workTypes: ['analysis'], targetId: requirement.id });
    expect(reclaimed.status, JSON.stringify(reclaimed.body)).toBe(200);
    expect(reclaimed.body.claim.kind).toBe('assignment');
    expect(reclaimed.body.claim.assignmentId).not.toBe(assignment.id);
    expect(reclaimed.body.item).toMatchObject({
      ref: { type: 'requirement', id: requirement.id },
      status: 'changes_requested',
    });
  });

  it('prevents a Human from bypassing an Agent stage assignment but keeps the no-occupancy fallback', async () => {
    const holder = await createBoundAgent(
      'workflow-human-bypass-stage-holder',
      'coordinator',
      ['requirement:read', 'requirement:submit'],
    );
    const requirement = await createRequirement(app, projectId, 'workflow-human-bypass-stage');
    const assignment = (
      await getPool().query(
        `INSERT INTO work_assignments
           (project_id, work_type, work_key, target_type, target_id,
            account_id, api_key_id, agent_id, expires_at)
         VALUES ($1,'analysis',$2,'requirement',$3,$4,$5,$6,now() + interval '1 hour')
         RETURNING id`,
        [
          projectId,
          `analysis:${requirement.id}`,
          requirement.id,
          holder.accountId,
          holder.apiKeyId,
          holder.agentId,
        ],
      )
    ).rows[0];

    const bypass = await submit('requirements', requirement.id, 'analysis');
    expect(bypass.status).toBe(403);
    expect(bypass.body).toMatchObject({ code: 'FORBIDDEN' });
    expect((await getPool().query(
      `SELECT status FROM work_assignments WHERE id = $1`,
      [assignment.id],
    )).rows[0].status).toBe('active');

    await getPool().query(
      `UPDATE work_assignments SET status = 'released', updated_at = now() WHERE id = $1`,
      [assignment.id],
    );
    const fallback = await submit('requirements', requirement.id, 'analysis');
    expect(fallback.status, JSON.stringify(fallback.body)).toBe(201);
  });

  it('requires a bound development Agent to hold the exact active Task lease', async () => {
    const developer = await createBoundAgent(
      'workflow-development-holder',
      'developer',
      ['task:submit'],
    );
    const prepared = await prepareInProgressTask(
      app,
      projectId,
      evidenceReviewer,
      'workflow-development-assignment',
    );
    const changeset = await submitChangeset(app, prepared.task.id, prepared.contextSnapshotId);

    const wrongPrincipal = await submit('tasks', prepared.task.id, 'development', developer);
    expect(wrongPrincipal.status).toBe(403);

    await getPool().query(
      `UPDATE task_leases
          SET account_id = $2, api_key_id = $3, agent_id = $4, expires_at = now() + interval '1 hour'
        WHERE id = $1 AND status = 'active'`,
      [prepared.leaseId, developer.accountId, developer.apiKeyId, developer.agentId],
    );
    const humanBypass = await submit('tasks', prepared.task.id, 'development');
    expect(humanBypass.status).toBe(403);
    expect(humanBypass.body).toMatchObject({ code: 'FORBIDDEN' });
    const submitted = await submit('tasks', prepared.task.id, 'development', developer);
    expect(submitted.status, JSON.stringify(submitted.body)).toBe(201);
    const released = await getPool().query(`SELECT status FROM task_leases WHERE id = $1`, [prepared.leaseId]);
    expect(released.rows[0].status).toBe('released');
  });

  it('allows the Human development fallback only after every effective lease is gone', async () => {
    const prepared = await prepareInProgressTask(
      app,
      projectId,
      evidenceReviewer,
      'workflow-human-development-fallback',
    );
    await submitChangeset(app, prepared.task.id, prepared.contextSnapshotId);
    await getPool().query(
      `UPDATE task_leases SET status = 'released' WHERE id = $1`,
      [prepared.leaseId],
    );

    const submitted = await submit('tasks', prepared.task.id, 'development');
    expect(submitted.status, JSON.stringify(submitted.body)).toBe(201);
  });

  it('requires complete design evidence for every Feature instead of accepting global totals', async () => {
    const prepared = await prepareFeatureDesignApproved(app, projectId, evidenceReviewer, 'workflow-per-feature-design');
    const incompleteFeature = (
      await getPool().query(
        `INSERT INTO features (project_id, title, status)
         VALUES ($1,'workflow-incomplete-feature','ready_for_design') RETURNING id, version`,
        [projectId],
      )
    ).rows[0];
    await getPool().query(
      `INSERT INTO feature_versions (feature_id, version, title, markdown_snapshot)
       VALUES ($1,$2,'workflow-incomplete-feature','## incomplete')`,
      [incompleteFeature.id, incompleteFeature.version],
    );
    await getPool().query(
      `INSERT INTO requirement_features (requirement_id, feature_id, acceptance_criteria_ids)
       VALUES ($1,$2,ARRAY[]::text[])`,
      [prepared.requirement.id, incompleteFeature.id],
    );

    const resubmitted = await submit('requirements', prepared.requirement.id, 'design');
    expect(resubmitted.status).toBe(409);
    expect(resubmitted.body.code).toBe('WORKFLOW_STAGE_EVIDENCE_INCOMPLETE');
    const blockers = new Map<string, { details?: { missingFeatureIds?: string[] } }>(
      resubmitted.body.details.blockers.map((blocker: { code: string }) => [blocker.code, blocker]),
    );
    for (const code of [
      'feature_acceptance_criteria_present',
      'designs_frozen',
      'contracts_frozen_with_active_baseline',
    ]) {
      expect(blockers.get(code)?.details?.missingFeatureIds, code).toContain(incompleteFeature.id);
    }
  });

  it('invalidates design and split approvals as soon as a frozen Contract enters change_pending', async () => {
    const prepared = await prepareFeatureDesignApproved(
      app,
      projectId,
      evidenceReviewer,
      'workflow-contract-change',
    );
    const task = await createTask(app, projectId, [prepared.feature.id], {
      title: 'workflow-contract-change-task',
      requirementIds: [prepared.requirement.id],
      designDocIds: [prepared.design.id],
      contractLinks: [{
        contractBaselineId: prepared.frozenContract.baseline.id,
        relationType: 'implements',
      }],
    });
    const split = await submit('requirements', prepared.requirement.id, 'split');
    expect(split.status, JSON.stringify(split.body)).toBe(201);
    await submitReviewDecision(app, stageReviewer, split.body.reviewRound.id);

    for (const stage of ['design', 'split']) {
      const before = await summary('requirements', prepared.requirement.id, stage);
      expect(before.body.review, stage).toMatchObject({
        latestStatus: 'approved',
        effectiveStatus: 'approved',
        isCurrent: true,
      });
    }

    const claim = await request(app).post(`/api/v1/tasks/${task.id}/claim`).set(DEV_AUTH).send({});
    expect(claim.status, JSON.stringify(claim.body)).toBe(200);
    expect((await request(app).post(`/api/v1/tasks/${task.id}/start`).set(DEV_AUTH)).status).toBe(200);

    const changeRequest = await request(app)
      .post('/api/v1/change-requests')
      .set(DEV_AUTH)
      .send({
        projectId,
        title: 'workflow Contract change_pending invalidation',
        description: 'invalidate the current design evidence gate',
        targets: [{ targetType: 'contract', targetId: prepared.contract.id }],
      });
    expect(changeRequest.status, JSON.stringify(changeRequest.body)).toBe(201);
    expect((await request(app)
      .post(`/api/v1/change-requests/${changeRequest.body.id}/analyze`)
      .set(DEV_AUTH)).status).toBe(200);
    expect((await request(app)
      .post(`/api/v1/change-requests/${changeRequest.body.id}/accept`)
      .set(DEV_AUTH)).status).toBe(200);

    const design = await summary('requirements', prepared.requirement.id, 'design');
    expect(design.body.review).toMatchObject({
      latestStatus: 'approved', effectiveStatus: 'stale', isCurrent: false,
    });
    const staleSplit = await summary('requirements', prepared.requirement.id, 'split');
    expect(staleSplit.body.review).toMatchObject({
      latestStatus: 'approved', effectiveStatus: 'stale', isCurrent: false,
    });

    const workflow = workflowCanvasProjection(await buildGraphProjection(getPool(), projectId));
    for (const type of ['requirement_design_phase', 'task_split_phase', 'task']) {
      expect(
        workflow.nodes.find((node) => node.type === type && node.id === (
          type === 'task' ? task.id : prepared.requirement.id
        ))?.status,
        type,
      ).toBe('context_stale');
    }

    const staleSubmit = await request(app)
      .post(`/api/v1/tasks/${task.id}/changesets`)
      .set(DEV_AUTH)
      .send(changesetPayload(claim.body.contextSnapshotId));
    expect(staleSubmit.status).toBe(409);
    expect(staleSubmit.body.code).toBe('WORKFLOW_STAGE_GATE_BLOCKED');
  });

  it('keeps a shared Task draft until every parent Requirement split is currently approved', async () => {
    const first = await prepareFeatureDesignApproved(app, projectId, evidenceReviewer, 'workflow-shared-first');
    const second = await prepareFeatureDesignApproved(app, projectId, evidenceReviewer, 'workflow-shared-second');
    const task = await createTask(app, projectId, [first.feature.id, second.feature.id], {
      title: 'workflow-shared-task',
      requirementIds: [first.requirement.id, second.requirement.id],
      designDocIds: [first.design.id, second.design.id],
      contractLinks: [
        { contractBaselineId: first.frozenContract.baseline.id, relationType: 'implements' },
        { contractBaselineId: second.frozenContract.baseline.id, relationType: 'implements' },
      ],
    });
    expect(task.status).toBe('draft');

    const firstSplit = await submit('requirements', first.requirement.id, 'split');
    const secondSplit = await submit('requirements', second.requirement.id, 'split');
    expect(firstSplit.status, JSON.stringify(firstSplit.body)).toBe(201);
    expect(secondSplit.status, JSON.stringify(secondSplit.body)).toBe(201);

    await submitReviewDecision(app, stageReviewer, firstSplit.body.reviewRound.id);
    const afterFirst = await request(app).get(`/api/v1/tasks/${task.id}`).set(DEV_AUTH);
    expect(afterFirst.body.status).toBe('draft');
    const eventsAfterFirst = await getPool().query(
      `SELECT count(*)::int AS n FROM timeline_events
        WHERE target_type = 'task' AND target_id = $1 AND event_type = 'task.approved'`,
      [task.id],
    );
    expect(eventsAfterFirst.rows[0].n).toBe(0);

    await submitReviewDecision(app, stageReviewer, secondSplit.body.reviewRound.id);
    const afterSecond = await request(app).get(`/api/v1/tasks/${task.id}`).set(DEV_AUTH);
    expect(afterSecond.body.status).toBe('ready');
    const eventsAfterSecond = await getPool().query(
      `SELECT count(*)::int AS n FROM timeline_events
        WHERE target_type = 'task' AND target_id = $1 AND event_type = 'task.approved'`,
      [task.id],
    );
    expect(eventsAfterSecond.rows[0].n).toBe(1);
  });

  it('rejects the single split review when an embedded TaskContract lacks a writable path scope', async () => {
    const prepared = await prepareFeatureDesignApproved(
      app,
      projectId,
      evidenceReviewer,
      'workflow-split-contract-gate',
    );
    const taskResponse = await request(app)
      .post('/api/v1/tasks')
      .set(DEV_AUTH)
      .send({
        ...taskPayload(projectId, [prepared.feature.id], {
          title: 'workflow-split-contract-gate-task',
          requirementIds: [prepared.requirement.id],
          designDocIds: [prepared.design.id],
          contractLinks: [{
            contractBaselineId: prepared.frozenContract.baseline.id,
            relationType: 'implements',
          }],
        }),
        impactAreas: [{ areaType: 'api', areaKey: 'GET:/api/no-path', changeType: 'create' }],
      });
    expect(taskResponse.status, JSON.stringify(taskResponse.body)).toBe(201);
    const task = taskResponse.body;

    const split = await submit('requirements', prepared.requirement.id, 'split');
    expect(split.status).toBe(409);
    expect(split.body).toMatchObject({ code: 'WORKFLOW_STAGE_EVIDENCE_INCOMPLETE' });
    expect(
      split.body.details.blockers.find((blocker: { code: string }) => blocker.code === 'task_contracts_complete')
        .details.incompleteTaskIds,
    ).toContain(task.id);
    expect((await request(app).get(`/api/v1/tasks/${task.id}`).set(DEV_AUTH)).body.status).toBe('draft');
  });

  it('enforces the six-stage evidence chain, immutable bindings, rework reclaim, and final completion', async () => {
    expect(WORKFLOW_STAGE_LABELS).toMatchObject({
      development: '代码编写', verification: '测试', acceptance: '验收',
    });
    const prepared = await prepareFeatureDesignApproved(app, projectId, evidenceReviewer, 'workflow-six-stage');
    const { requirement, feature, design, frozenContract } = prepared;

    const analysis = await summary('requirements', requirement.id, 'analysis');
    expect(analysis.status).toBe(200);
    expect(analysis.body.review).toMatchObject({
      latestStatus: 'approved',
      isCurrent: true,
      effectiveStatus: 'approved',
    });

    const designSubmitted = prepared.requirementDesignReview;
    expect(designSubmitted.revision.snapshot).toMatchObject({
      scopeType: 'requirement',
      stage: 'design',
      features: [expect.objectContaining({ featureId: feature.id })],
      designs: [expect.objectContaining({ designDocId: design.id })],
    });
    expect(designSubmitted.revision.basisReviewRoundIds).toHaveLength(1);
    const designContext = await request(app)
      .get(`/api/v1/review-rounds/${designSubmitted.reviewRound.id}/workflow-stage-context`)
      .set(stageReviewer.auth);
    expect(designContext.status).toBe(200);
    expect(designContext.body.revision).toMatchObject({
      id: designSubmitted.revision.id,
      evidenceHash: designSubmitted.revision.evidenceHash,
      basisReviewRoundIds: designSubmitted.revision.basisReviewRoundIds,
    });
    expect(designContext.body.revision.snapshot).toEqual(designSubmitted.revision.snapshot);
    await expect(getPool().query(
      `UPDATE workflow_stage_revision_bases SET ordinal = 99 WHERE revision_id = $1`,
      [designSubmitted.revision.id],
    )).rejects.toThrow(/append-only/);

    const duplicateDesign = await submit('requirements', requirement.id, 'design');
    expect(duplicateDesign.status).toBe(409);
    expect(duplicateDesign.body).toMatchObject({
      code: 'WORKFLOW_STAGE_ALREADY_APPROVED',
      details: {
        scopeType: 'requirement',
        scopeId: requirement.id,
        stage: 'design',
        reviewRoundId: designSubmitted.reviewRound.id,
      },
    });

    const prematureSplit = await submit('requirements', requirement.id, 'split');
    expect(prematureSplit.status).toBe(409);
    expect(prematureSplit.body.code).toBe('WORKFLOW_STAGE_EVIDENCE_INCOMPLETE');
    expect(prematureSplit.body.details.blockers.map((item: { code: string }) => item.code)).toContain('tasks_present');

    const task = await createTask(app, projectId, [feature.id], {
      title: 'workflow-six-stage-task',
      requirementIds: [requirement.id],
      designDocIds: [design.id],
      contractLinks: [{ contractBaselineId: frozenContract.baseline.id, relationType: 'implements' }],
      testRequirements: [],
    });
    expect(task.status).toBe('draft');

    const missingTaskTests = await submit('requirements', requirement.id, 'split');
    expect(missingTaskTests.status).toBe(409);
    expect(missingTaskTests.body.code).toBe('WORKFLOW_STAGE_EVIDENCE_INCOMPLETE');
    expect(missingTaskTests.body.details.blockers).toContainEqual(expect.objectContaining({
      code: 'task_contracts_complete',
      details: { incompleteTaskIds: [task.id] },
    }));
    const completedTaskContract = await request(app)
      .patch(`/api/v1/tasks/${task.id}`)
      .set(DEV_AUTH)
      .send({
        expectedVersion: task.version,
        testRequirements: ['覆盖正常路径、边界条件与失败路径'],
        changeSummary: '补齐任务测试要求',
      });
    expect(completedTaskContract.status, JSON.stringify(completedTaskContract.body)).toBe(200);

    const splitSubmitted = await submit('requirements', requirement.id, 'split');
    expect(splitSubmitted.status, JSON.stringify(splitSubmitted.body)).toBe(201);
    const openSplit = await summary('requirements', requirement.id, 'split');
    expect(openSplit.body.review).toMatchObject({ latestStatus: 'open', effectiveStatus: 'open', isCurrent: false });
    await submitReviewDecision(app, stageReviewer, splitSubmitted.body.reviewRound.id);
    const taskReady = await request(app).get(`/api/v1/tasks/${task.id}`).set(DEV_AUTH);
    expect(taskReady.body.status).toBe('ready');
    const splitApproved = await summary('requirements', requirement.id, 'split');
    expect(splitApproved.body.review).toMatchObject({ latestStatus: 'approved', effectiveStatus: 'approved', isCurrent: true });

    const prematureDevelopment = await submit('tasks', task.id, 'development');
    expect(prematureDevelopment.status).toBe(409);
    expect(prematureDevelopment.body.code).toBe('WORKFLOW_STAGE_EVIDENCE_INCOMPLETE');
    expect(prematureDevelopment.body.details.blockers.map((item: { code: string }) => item.code)).toContain('current_changeset_present');

    const firstClaim = await request(app).post(`/api/v1/tasks/${task.id}/claim`).set(DEV_AUTH).send({});
    expect(firstClaim.status, JSON.stringify(firstClaim.body)).toBe(200);
    expect((await request(app).post(`/api/v1/tasks/${task.id}/start`).set(DEV_AUTH)).status).toBe(200);
    const firstChangeset = await submitChangeset(app, task.id, firstClaim.body.contextSnapshotId);

    const firstDevelopment = await submit('tasks', task.id, 'development');
    expect(firstDevelopment.status, JSON.stringify(firstDevelopment.body)).toBe(201);
    const rejected = await submitReviewDecision(
      app,
      stageReviewer,
      firstDevelopment.body.reviewRound.id,
      'changes_requested',
      '需要补充并发保护',
    );
    expect(rejected.status).toBe('changes_requested');
    const reworkTask = await request(app).get(`/api/v1/tasks/${task.id}`).set(DEV_AUTH);
    expect(reworkTask.body).toMatchObject({
      status: 'ready',
      assigneeAccountId: null,
      assigneeAgentId: null,
    });
    const rejectedSummary = await summary('tasks', task.id, 'development');
    expect(rejectedSummary.body.review).toMatchObject({
      latestStatus: 'changes_requested', effectiveStatus: 'changes_requested', isCurrent: false,
    });
    const unchangedRetry = await submit('tasks', task.id, 'development');
    expect(unchangedRetry.status).toBe(409);
    expect(unchangedRetry.body.code).toBe('WORKFLOW_STAGE_REMEDIATION_EVIDENCE_REQUIRED');

    const secondClaim = await request(app).post(`/api/v1/tasks/${task.id}/claim`).set(secondDeveloper.auth).send({});
    expect(secondClaim.status, JSON.stringify(secondClaim.body)).toBe(200);
    expect((await request(app).post(`/api/v1/tasks/${task.id}/start`).set(secondDeveloper.auth)).status).toBe(200);
    const secondChangesetResponse = await request(app)
      .post(`/api/v1/tasks/${task.id}/changesets`)
      .set(secondDeveloper.auth)
      .send(changesetPayload(secondClaim.body.contextSnapshotId, { diffSummary: '补充并发保护' }));
    expect(secondChangesetResponse.status, JSON.stringify(secondChangesetResponse.body)).toBe(201);
    const secondChangeset = secondChangesetResponse.body;

    const secondDevelopment = await submit('tasks', task.id, 'development', secondDeveloper);
    expect(secondDevelopment.status, JSON.stringify(secondDevelopment.body)).toBe(201);
    await expect(getPool().query(
      `UPDATE workflow_stage_revisions SET snapshot_json = '{}'::jsonb WHERE id = $1`,
      [secondDevelopment.body.revision.id],
    )).rejects.toThrow(/append-only/);
    await submitReviewDecision(app, stageReviewer, secondDevelopment.body.reviewRound.id);

    const duplicateDevelopment = await submit('tasks', task.id, 'development');
    expect(duplicateDevelopment.status).toBe(409);
    expect(duplicateDevelopment.body).toMatchObject({
      code: 'WORKFLOW_STAGE_ALREADY_APPROVED',
      details: {
        scopeType: 'task',
        scopeId: task.id,
        stage: 'development',
        reviewRoundId: secondDevelopment.body.reviewRound.id,
      },
    });
    const issue = (await getPool().query(
      `SELECT issue.id, issue.status FROM issues issue
        JOIN issue_links link ON link.issue_id = issue.id AND link.deleted_at IS NULL
       WHERE link.target_type = 'task' AND link.target_id = $1 AND link.relation_type = 'stage:development'
       ORDER BY issue.created_at DESC LIMIT 1`,
      [task.id],
    )).rows[0];
    expect(issue.status).toBe('closed');
    const issueTimeline = await getPool().query(
      `SELECT event_type FROM timeline_events WHERE target_type = 'issue' AND target_id = $1`,
      [issue.id],
    );
    expect(issueTimeline.rows.map((row) => row.event_type)).toEqual(expect.arrayContaining([
      'issue.created', 'issue.resolved', 'issue.verified', 'issue.closed',
    ]));

    const testCase = await createTestCase(app, tester, task.id, { title: 'workflow-required-test' });
    const developmentAfterTest = await summary('tasks', task.id, 'development');
    expect(developmentAfterTest.body.review).toMatchObject({ effectiveStatus: 'approved', isCurrent: true });

    const testRun = await request(app)
      .post(`/api/v1/tasks/${task.id}/test-runs`)
      .set(tester.auth)
      .send({ testCaseId: testCase.id, changesetId: secondChangeset.id, status: 'passed', actualResult: '通过' });
    expect(testRun.status, JSON.stringify(testRun.body)).toBe(201);

    const verificationSubmitted = await submit('tasks', task.id, 'verification');
    expect(verificationSubmitted.status, JSON.stringify(verificationSubmitted.body)).toBe(201);
    await submitReviewDecision(app, stageReviewer, verificationSubmitted.body.reviewRound.id);
    const verificationSummary = await summary('tasks', task.id, 'verification');
    expect(verificationSummary.body.review).toMatchObject({ effectiveStatus: 'approved', isCurrent: true });

    const firstAcceptance = await submit('tasks', task.id, 'acceptance');
    expect(firstAcceptance.status, JSON.stringify(firstAcceptance.body)).toBe(201);
    expect(firstAcceptance.body.revision.snapshot.completionGate.passed).toBe(true);
    const acceptanceRejection = await submitReviewDecision(
      app,
      stageReviewer,
      firstAcceptance.body.reviewRound.id,
      'changes_requested',
      '需要补充验收证据',
    );
    const rejectedAcceptance = await summary('tasks', task.id, 'acceptance');
    expect(rejectedAcceptance.body).toMatchObject({
      review: { effectiveStatus: 'changes_requested', isCurrent: false },
      evidenceGate: { allowed: true },
    });
    const unchangedAcceptance = await submit('tasks', task.id, 'acceptance');
    expect(unchangedAcceptance.status).toBe(409);
    expect(unchangedAcceptance.body.code).toBe('WORKFLOW_STAGE_REMEDIATION_EVIDENCE_REQUIRED');

    const acceptanceSubmitted = await submit('tasks', task.id, 'acceptance', null, {
      completionSummary: '已补充人工验收记录并逐项核对业务验收标准',
      checklist: ['业务验收标准逐项通过', '失败回归路径已复核'],
      evidenceRefs: [{ type: 'review', id: acceptanceRejection.id, note: '已响应本轮打回意见' }],
      structuredEvidence: { acceptanceOwnerConfirmed: true },
    });
    expect(acceptanceSubmitted.status, JSON.stringify(acceptanceSubmitted.body)).toBe(201);
    expect(acceptanceSubmitted.body.revision.snapshot.completionGate.passed).toBe(true);
    expect(acceptanceSubmitted.body.revision.snapshot.stageSubmission).toMatchObject({
      completionSummary: '已补充人工验收记录并逐项核对业务验收标准',
      checklist: ['业务验收标准逐项通过', '失败回归路径已复核'],
    });
    const verificationStillCurrent = await summary('tasks', task.id, 'verification');
    expect(verificationStillCurrent.body.review).toMatchObject({
      latestReviewRoundId: verificationSubmitted.body.reviewRound.id,
      effectiveStatus: 'approved',
      isCurrent: true,
    });
    const conflict = (await getPool().query(
      `INSERT INTO conflicts
         (project_id, conflict_type, area_type, area_identifier, task_ids, severity, detail)
       VALUES ($1,'same_api_modify','api','POST:/workflow/high',ARRAY[$2::uuid],'high','{}'::jsonb)
       RETURNING id`,
      [projectId, task.id],
    )).rows[0];
    await submitReviewDecision(app, stageReviewer, acceptanceSubmitted.body.reviewRound.id);

    const [taskDone, featureDone, requirementDone] = await Promise.all([
      request(app).get(`/api/v1/tasks/${task.id}`).set(DEV_AUTH),
      request(app).get(`/api/v1/features/${feature.id}`).set(DEV_AUTH),
      request(app).get(`/api/v1/requirements/${requirement.id}`).set(DEV_AUTH),
    ]);
    expect(taskDone.body.status).toBe('done');
    expect(featureDone.body.status).toBe('done');
    expect(requirementDone.body.status).toBe('done');
    const [resolvedConflict, activeLeases, completionEvent] = await Promise.all([
      getPool().query(`SELECT status FROM conflicts WHERE id = $1`, [conflict.id]),
      getPool().query(`SELECT count(*)::int AS n FROM task_leases WHERE task_id = $1 AND status = 'active'`, [task.id]),
      getPool().query(
        `SELECT payload FROM timeline_events
          WHERE target_type = 'task' AND target_id = $1 AND event_type = 'task.completed'
          ORDER BY created_at DESC LIMIT 1`,
        [task.id],
      ),
    ]);
    expect(resolvedConflict.rows[0].status).toBe('resolved');
    expect(activeLeases.rows[0].n).toBe(0);
    expect(completionEvent.rows[0].payload).toMatchObject({
      changesetId: secondChangeset.id,
      reviewId: expect.any(String),
      reviewRoundId: acceptanceSubmitted.body.reviewRound.id,
      revisionId: acceptanceSubmitted.body.revision.id,
    });

    for (const terminalResubmit of [
      await submit('requirements', requirement.id, 'design'),
      await submit('tasks', task.id, 'acceptance'),
    ]) {
      expect(terminalResubmit.status).toBe(409);
      expect(terminalResubmit.body).toMatchObject({
        code: 'INVALID_STATE',
        details: { currentStatus: 'done' },
      });
    }

    const acceptanceSnapshot = (await getPool().query(
      `SELECT snapshot_json FROM workflow_stage_revisions WHERE id = $1`,
      [acceptanceSubmitted.body.revision.id],
    )).rows[0].snapshot_json;
    const currentSnapshots = await loadProjectCurrentWorkflowSnapshots(getPool(), projectId);
    const serviceCurrentSnapshot = await buildWorkflowStageSnapshot(getPool(), 'task', task.id, 'acceptance');
    expect({
      ...serviceCurrentSnapshot,
      stageSubmission: acceptanceSnapshot.stageSubmission,
    }).toEqual(acceptanceSnapshot);
    expect(currentSnapshots.get(`task:${task.id}:acceptance`)).toEqual(serviceCurrentSnapshot);
    const completedWorkflow = workflowCanvasProjection(await buildGraphProjection(getPool(), projectId));
    for (const [type, id] of [
      ['requirement_analysis_phase', requirement.id],
      ['requirement_design_phase', requirement.id],
      ['task_split_phase', requirement.id],
      ['task', task.id],
      ['verification_phase', task.id],
      ['acceptance_phase', task.id],
    ]) {
      expect(
        completedWorkflow.nodes.find((node) => node.type === type && node.id === id)?.status,
        `${type}:${id}`,
      ).toBe('done');
    }

    const lateFeature = (await getPool().query(
      `INSERT INTO features (project_id, title, status) VALUES ($1,'workflow-late-feature','ready_for_design')
       RETURNING id, version`,
      [projectId],
    )).rows[0];
    await getPool().query(
      `INSERT INTO feature_versions (feature_id, version, title, markdown_snapshot)
       VALUES ($1,$2,'workflow-late-feature','## workflow-late-feature')`,
      [lateFeature.id, lateFeature.version],
    );
    await getPool().query(
      `INSERT INTO requirement_features (requirement_id, feature_id) VALUES ($1,$2)`,
      [requirement.id, lateFeature.id],
    );
    const staleDesign = await summary('requirements', requirement.id, 'design');
    expect(staleDesign.body.review).toMatchObject({ latestStatus: 'approved', effectiveStatus: 'stale', isCurrent: false });
    const staleWorkflow = workflowCanvasProjection(await buildGraphProjection(getPool(), projectId));
    for (const [type, id] of [
      ['requirement_design_phase', requirement.id],
      ['task_split_phase', requirement.id],
      ['task', task.id],
      ['verification_phase', task.id],
      ['acceptance_phase', task.id],
    ]) {
      const projected = staleWorkflow.nodes.find((node) => node.type === type && node.id === id);
      expect(projected, `${type}:${id}`).toBeTruthy();
      expect(projected?.status, `${type}:${id}`).toBe('context_stale');
    }

    const stageTimeline = await getPool().query(
      `SELECT event_type, summary FROM timeline_events
        WHERE (target_type = 'task' AND target_id = $1)
           OR (target_type = 'requirement' AND target_id = $2)`,
      [task.id, requirement.id],
    );
    expect(stageTimeline.rows.map((row) => row.event_type)).toEqual(expect.arrayContaining([
      'requirement.stage_review_submitted',
      'task.stage_review_submitted',
      'task.completed',
      'requirement.status_changed',
    ]));
    expect(stageTimeline.rows.map((event) => event.summary)).toEqual(expect.arrayContaining([
      expect.stringContaining('代码编写提交评审'),
      expect.stringContaining('测试提交评审'),
      expect.stringContaining('验收通过'),
    ]));
  });
});
