import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createTestApp, destroyTestApp, DEV_AUTH, seedIds } from '../../test/setup.js';
import { getPool } from '../../database/db.js';
import {
  approveTask,
  createRequirement,
  createTask,
  createTestCase,
  prepareFeatureDesignApproved,
  prepareInProgressTask,
  registerMember,
  submitChangeset,
  submitReviewDecision,
  submitWorkflowStageReview,
  type Actor,
} from '../../test/helpers.js';

let app: Express;
let projectId: string;
let ownerAccountId: string;
let ownerApiKeyId: string;
let reviewer: Actor;
let reviewer2: Actor;
let tester: Actor;
let secondDeveloper: Actor;

type QueueItem = {
  workType: string;
  ref: { type: string; id: string; seq: number };
  status: string;
  readiness: 'ready' | 'blocked' | 'held';
  claimableByMe: boolean;
  notClaimableReason?: string;
  assignmentId?: string;
  extra?: Record<string, unknown>;
};

async function queue(auth: Record<string, string> = DEV_AUTH): Promise<{ items: QueueItem[] }> {
  const response = await request(app)
    .get('/api/v1/agent/work-queue')
    .query({ projectId })
    .set(auth);
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  return response.body;
}

function itemOf(items: QueueItem[], workType: string, targetId: string) {
  return items.find((item) => item.workType === workType && item.ref.id === targetId);
}

async function claim(
  actor: Actor | null,
  workType: string,
  targetId: string,
) {
  return request(app)
    .post('/api/v1/agent/work-queue/claim-next')
    .set(actor ? actor.auth : DEV_AUTH)
    .send({ projectId, workTypes: [workType], targetId });
}

async function completeAssignment(actor: Actor | null, assignmentId: string) {
  return request(app)
    .post(`/api/v1/agent/work-queue/assignments/${assignmentId}/complete`)
    .set(actor ? actor.auth : DEV_AUTH)
    .send({});
}

async function expectAssignmentStatus(assignmentId: string, status: string) {
  const assignment = await getPool().query(
    `SELECT status FROM work_assignments WHERE id = $1`,
    [assignmentId],
  );
  expect(assignment.rows[0]?.status).toBe(status);
}

beforeAll(async () => {
  app = await createTestApp();
  const seed = await seedIds();
  projectId = seed.projectId;
  ownerAccountId = seed.accountId;
  ownerApiKeyId = seed.apiKeyId;
  reviewer = await registerMember(app, projectId, 'workflow-queue-reviewer');
  reviewer2 = await registerMember(app, projectId, 'workflow-queue-reviewer-2');
  tester = await registerMember(app, projectId, 'workflow-queue-tester', 'tester');
  secondDeveloper = await registerMember(app, projectId, 'workflow-queue-second-developer', 'developer');
});

afterAll(destroyTestApp);

describe('Agent work queue six-stage derivation', () => {
  it('exposes only analysis before approval, then derives design without future split or Task nodes', async () => {
    const requirement = await createRequirement(app, projectId, 'queue-progressive-requirement');
    const initial = await queue();
    expect(itemOf(initial.items, 'analysis', requirement.id)).toMatchObject({
      ref: { type: 'requirement' },
      readiness: 'ready',
    });
    expect(itemOf(initial.items, 'design', requirement.id)).toBeUndefined();
    expect(itemOf(initial.items, 'split', requirement.id)).toBeUndefined();
    expect(initial.items.some((item) => item.ref.type === 'feature' && item.workType === 'analysis')).toBe(false);

    const analysisClaim = await claim(null, 'analysis', requirement.id);
    expect(analysisClaim.status, JSON.stringify(analysisClaim.body)).toBe(200);
    expect(analysisClaim.body.item.extra).toMatchObject({
      assignmentKind: 'requirement_analysis',
      targetStage: 'analysis',
    });
    expect(analysisClaim.body.prompt).toContain(`/requirements/${requirement.id}/stages/analysis/submit-review`);

    const submitted = await submitWorkflowStageReview(app, 'requirement', requirement.id, 'analysis');
    await expectAssignmentStatus(analysisClaim.body.claim.assignmentId, 'completed');

    const reviewClaim = await claim(reviewer, 'review', requirement.id);
    expect(reviewClaim.status, JSON.stringify(reviewClaim.body)).toBe(200);
    expect(reviewClaim.body.contextRef).toBe(
      `/api/v1/review-rounds/${submitted.reviewRound.id}/workflow-stage-context`,
    );
    await submitReviewDecision(app, reviewer, submitted.reviewRound.id, 'approved');
    expect((await completeAssignment(reviewer, reviewClaim.body.claim.assignmentId)).status).toBe(200);

    const afterApproval = await queue();
    expect(itemOf(afterApproval.items, 'analysis', requirement.id)).toBeUndefined();
    expect(itemOf(afterApproval.items, 'design', requirement.id)).toMatchObject({
      ref: { type: 'requirement' },
      readiness: 'ready',
      extra: { assignmentKind: 'requirement_design', targetStage: 'design' },
    });
    expect(itemOf(afterApproval.items, 'split', requirement.id)).toBeUndefined();
  });

  it('does not let another Human steal a claimed review and lets the holder close its receipt', async () => {
    const requirement = await createRequirement(app, projectId, 'queue-review-receipt-isolation');
    const analysisClaim = await claim(null, 'analysis', requirement.id);
    expect(analysisClaim.status, JSON.stringify(analysisClaim.body)).toBe(200);
    const submitted = await submitWorkflowStageReview(app, 'requirement', requirement.id, 'analysis');
    await expectAssignmentStatus(analysisClaim.body.claim.assignmentId, 'completed');

    const reviewClaim = await claim(reviewer, 'review', requirement.id);
    expect(reviewClaim.status, JSON.stringify(reviewClaim.body)).toBe(200);
    const stolen = await request(app)
      .post('/api/v1/reviews')
      .set(reviewer2.auth)
      .send({ reviewRoundId: submitted.reviewRound.id, status: 'approved' });
    expect(stolen.status).toBe(403);
    expect(stolen.body).toMatchObject({ code: 'FORBIDDEN' });

    await submitReviewDecision(app, reviewer, submitted.reviewRound.id, 'approved');
    const receipt = await completeAssignment(reviewer, reviewClaim.body.claim.assignmentId);
    expect(receipt.status, JSON.stringify(receipt.body)).toBe(200);
    expect(receipt.body.status).toBe('completed');
  });

  it('does not let the immutable Requirement revision author claim its analysis review', async () => {
    const author = await registerMember(app, projectId, 'queue-analysis-revision-author', 'maintainer');
    const created = await request(app)
      .post('/api/v1/requirements')
      .set(author.auth)
      .send({ projectId, title: 'queue-analysis-author-isolation', markdown: '# author isolation' });
    expect(created.status, JSON.stringify(created.body)).toBe(201);

    const submitted = await submitWorkflowStageReview(
      app,
      'requirement',
      created.body.id,
      'analysis',
    );
    const reviewItem = itemOf((await queue(author.auth)).items, 'review', created.body.id);
    expect(reviewItem).toMatchObject({
      readiness: 'ready',
      claimableByMe: false,
      notClaimableReason: 'self',
      extra: { reviewRoundId: submitted.reviewRound.id },
    });

    const attemptedClaim = await claim(author, 'review', created.body.id);
    expect(attemptedClaim.status).toBe(404);
  });

  it('keeps closed Feature-stage history and released legacy assignments out of the main work queue', async () => {
    const prepared = await prepareFeatureDesignApproved(app, projectId, reviewer, 'queue-legacy-feature-review');
    const revision = (
      await getPool().query(
        `INSERT INTO feature_stage_revisions
           (project_id, feature_id, stage, revision_number, snapshot_json, evidence_hash,
            contributor_principals_json, created_by_account_id, created_by_api_key_id)
         VALUES ($1,$2,'feature',1,'{}'::jsonb,$3,'[]'::jsonb,$4,$5)
         RETURNING id`,
        [projectId, prepared.feature.id, `sha256:${'2'.repeat(64)}`, ownerAccountId, ownerApiKeyId],
      )
    ).rows[0];
    const client = await getPool().connect();
    let reviewRound: { id: string };
    try {
      await client.query('BEGIN');
      await client.query(
        `ALTER TABLE review_rounds
           DROP CONSTRAINT review_rounds_no_feature_stage_review_check`,
      );
      reviewRound = (
        await client.query(
          `INSERT INTO review_rounds
             (project_id, target_type, target_id, target_stage, revision_id, revision_number,
              round_number, status, submitted_by_account_id, submitted_by_api_key_id, closed_at)
           VALUES ($1,'feature',$2,'feature',$3,1,1,'superseded',$4,$5,now())
           RETURNING id`,
          [projectId, prepared.feature.id, revision.id, ownerAccountId, ownerApiKeyId],
        )
      ).rows[0];
      await client.query(
        `ALTER TABLE review_rounds
           ADD CONSTRAINT review_rounds_no_feature_stage_review_check
           CHECK (target_type <> 'feature') NOT VALID`,
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }

    await getPool().query(
      `INSERT INTO work_assignments
         (project_id, work_type, work_key, target_type, target_id,
          account_id, api_key_id, status, expires_at)
       VALUES ($1,'review',$2,'feature',$3,$4,$5,'released',now() + interval '1 hour')`,
      [
        projectId,
        `review:${prepared.feature.id}:${reviewRound.id}`,
        prepared.feature.id,
        ownerAccountId,
        ownerApiKeyId,
      ],
    );

    const available = await queue();
    expect(available.items.some((item) => item.ref.type === 'feature')).toBe(false);
    expect(itemOf(available.items, 'review', prepared.feature.id)).toBeUndefined();
  });

  it('uses one Requirement split assignment after design and never creates Feature split work', async () => {
    const prepared = await prepareFeatureDesignApproved(app, projectId, reviewer, 'queue-split');
    const available = await queue();
    expect(itemOf(available.items, 'split', prepared.requirement.id)).toMatchObject({
      ref: { type: 'requirement' },
      readiness: 'ready',
      extra: { assignmentKind: 'requirement_split', targetStage: 'split' },
    });
    expect(itemOf(available.items, 'split', prepared.feature.id)).toBeUndefined();

    const claimed = await claim(null, 'split', prepared.requirement.id);
    expect(claimed.status, JSON.stringify(claimed.body)).toBe(200);
    expect(claimed.body.prompt).toContain(`/requirements/${prepared.requirement.id}/stages/split/submit-review`);
    expect(claimed.body.prompt).toContain(`requirementIds=["${prepared.requirement.id}"]`);

    const heartbeat = await request(app)
      .post(`/api/v1/agent/work-queue/assignments/${claimed.body.claim.assignmentId}/heartbeat`)
      .set(DEV_AUTH)
      .send({ leaseMinutes: 15 });
    expect(heartbeat.status).toBe(200);
    const released = await request(app)
      .post(`/api/v1/agent/work-queue/assignments/${claimed.body.claim.assignmentId}/release`)
      .set(DEV_AUTH)
      .send({});
    expect(released.status).toBe(200);
  });

  it('derives exactly one development node per approved split Task and claims it with a Task lease', async () => {
    const prepared = await prepareFeatureDesignApproved(app, projectId, reviewer, 'queue-development');
    const task = await createTask(app, projectId, [prepared.feature.id], {
      title: 'queue-development-task',
      requirementIds: [prepared.requirement.id],
      designDocIds: [prepared.design.id],
      contractLinks: [{
        contractBaselineId: prepared.frozenContract.baseline.id,
        relationType: 'implements',
      }],
    });
    await approveTask(app, reviewer, task.id);

    const available = await queue();
    expect(itemOf(available.items, 'dev', task.id)).toMatchObject({
      ref: { type: 'task' },
      readiness: 'ready',
      extra: { assignmentKind: 'task_development', targetStage: 'development' },
    });
    expect(itemOf(available.items, 'test', task.id)).toBeUndefined();
    expect(itemOf(available.items, 'acceptance', task.id)).toBeUndefined();

    const claimed = await claim(null, 'dev', task.id);
    expect(claimed.status, JSON.stringify(claimed.body)).toBe(200);
    expect(claimed.body.claim).toMatchObject({ kind: 'lease' });
    expect(claimed.body.claim.contextSnapshotId).toBeTruthy();
    expect(claimed.body.prompt).toContain(`/tasks/${task.id}/stages/development/submit-review`);
    expect(claimed.body.prompt).toContain('提交该任务唯一的“代码编写”节点评审');
    expect(claimed.body.prompt).toContain('ChangeSet 只作为此审核的代码证据');
    expect(claimed.body.prompt).not.toContain('ChangeSet 独立代码评审');

    const held = itemOf((await queue()).items, 'dev', task.id);
    expect(held).toMatchObject({ readiness: 'held' });
    const released = await request(app).post(`/api/v1/tasks/${task.id}/release`).set(DEV_AUTH).send({});
    expect(released.status).toBe(200);
  });

  it('keeps development review rejection on the original reclaimable node', async () => {
    const prepared = await prepareInProgressTask(app, projectId, reviewer, 'queue-development-rework');
    const changeset = await submitChangeset(app, prepared.task.id, prepared.contextSnapshotId);
    const development = await submitWorkflowStageReview(
      app,
      'task',
      prepared.task.id,
      'development',
    );
    await submitReviewDecision(
      app,
      reviewer2,
      development.reviewRound.id,
      'changes_requested',
      '需要补充并发保护',
    );

    const rework = itemOf((await queue(secondDeveloper.auth)).items, 'dev', prepared.task.id);
    expect(rework).toMatchObject({
      ref: { type: 'task', id: prepared.task.id },
      status: 'changes_requested',
      readiness: 'ready',
      claimableByMe: true,
      extra: {
        assignmentKind: 'task_development',
        targetStage: 'development',
        effectiveStatus: 'changes_requested',
        isCurrent: false,
        rounds: 1,
      },
    });
    const reclaimed = await claim(secondDeveloper, 'dev', prepared.task.id);
    expect(reclaimed.status, JSON.stringify(reclaimed.body)).toBe(200);
    expect(reclaimed.body.item).toMatchObject({
      status: 'changes_requested',
      readiness: 'ready',
    });
  });

  it('keeps a failed test node visible and reopens the same Task for code rework', async () => {
    const prepared = await prepareInProgressTask(app, projectId, reviewer, 'queue-test-failure-rework');
    const changeset = await submitChangeset(app, prepared.task.id, prepared.contextSnapshotId);
    const development = await submitWorkflowStageReview(
      app,
      'task',
      prepared.task.id,
      'development',
    );
    await submitReviewDecision(app, reviewer2, development.reviewRound.id, 'approved');

    const testCase = await createTestCase(app, tester, prepared.task.id, { title: 'queue-failed-path' });
    const failedRun = await request(app)
      .post(`/api/v1/tasks/${prepared.task.id}/test-runs`)
      .set(tester.auth)
      .send({
        testCaseId: testCase.id,
        changesetId: changeset.id,
        status: 'failed',
        failureReason: '回归失败，需要代码返工',
      });
    expect(failedRun.status, JSON.stringify(failedRun.body)).toBe(201);
    expect(failedRun.body.taskStatus).toBe('test_failed');

    expect(itemOf((await queue(tester.auth)).items, 'test', prepared.task.id)).toMatchObject({
      status: 'test_failed',
      readiness: 'ready',
    });
    expect(itemOf((await queue(secondDeveloper.auth)).items, 'dev', prepared.task.id)).toMatchObject({
      status: 'test_failed',
      readiness: 'ready',
      claimableByMe: true,
    });

    const reclaimed = await claim(secondDeveloper, 'dev', prepared.task.id);
    expect(reclaimed.status, JSON.stringify(reclaimed.body)).toBe(200);
    expect(reclaimed.body.claim).toMatchObject({
      kind: 'lease',
      contextSnapshotId: expect.any(String),
    });
    expect(reclaimed.body.claim.contextSnapshotId).not.toBe(prepared.contextSnapshotId);
  });

  it('recovers an expired development lease after ChangeSet submission on the original Task node', async () => {
    const prepared = await prepareInProgressTask(app, projectId, reviewer, 'queue-expired-post-changeset');
    await submitChangeset(app, prepared.task.id, prepared.contextSnapshotId);
    await getPool().query(
      `UPDATE task_leases SET expires_at = now() - interval '1 minute'
        WHERE task_id = $1 AND status = 'active'`,
      [prepared.task.id],
    );

    const recoveredItem = itemOf((await queue(secondDeveloper.auth)).items, 'dev', prepared.task.id);
    expect(recoveredItem).toMatchObject({ readiness: 'ready', claimableByMe: true });
    const reclaimed = await claim(secondDeveloper, 'dev', prepared.task.id);
    expect(reclaimed.status, JSON.stringify(reclaimed.body)).toBe(200);

    const submitted = await submitWorkflowStageReview(
      app,
      'task',
      prepared.task.id,
      'development',
      secondDeveloper,
    );
    expect(submitted.reviewRound.status).toBe('open');
    const [task, activeLeases] = await Promise.all([
      request(app).get(`/api/v1/tasks/${prepared.task.id}`).set(DEV_AUTH),
      getPool().query(
        `SELECT count(*)::int AS n FROM task_leases WHERE task_id = $1 AND status = 'active'`,
        [prepared.task.id],
      ),
    ]);
    expect(task.body.status).toBe('code_reviewing');
    expect(activeLeases.rows[0].n).toBe(0);
  });

  it('aggregates many TestCases in one Task test node, then derives one Task acceptance node', async () => {
    const prepared = await prepareInProgressTask(app, projectId, reviewer, 'queue-delivery');
    const changeset = await submitChangeset(app, prepared.task.id, prepared.contextSnapshotId);
    const development = await submitWorkflowStageReview(
      app,
      'task',
      prepared.task.id,
      'development',
    );
    await submitReviewDecision(app, reviewer2, development.reviewRound.id, 'approved');

    const testItem = itemOf((await queue(tester.auth)).items, 'test', prepared.task.id);
    expect(testItem).toMatchObject({
      ref: { type: 'task' },
      readiness: 'ready',
      extra: {
        assignmentKind: 'task_verification',
        targetStage: 'verification',
        requiredCaseCount: 0,
      },
    });
    const testClaim = await claim(tester, 'test', prepared.task.id);
    expect(testClaim.status, JSON.stringify(testClaim.body)).toBe(200);
    expect(testClaim.body.prompt).toContain('/test-cases');
    expect(testClaim.body.prompt).toContain(`/tasks/${prepared.task.id}/stages/verification/submit-review`);

    const cases = await Promise.all([
      createTestCase(app, tester, prepared.task.id, { title: 'queue-happy-path' }),
      createTestCase(app, tester, prepared.task.id, { title: 'queue-boundary-path' }),
    ]);
    for (const testCase of cases) {
      const run = await request(app)
        .post(`/api/v1/tasks/${prepared.task.id}/test-runs`)
        .set(tester.auth)
        .send({
          testCaseId: testCase.id,
          changesetId: changeset.id,
          status: 'passed',
          actualResult: `${testCase.title} passed`,
        });
      expect(run.status, JSON.stringify(run.body)).toBe(201);
    }
    const verification = await submitWorkflowStageReview(
      app,
      'task',
      prepared.task.id,
      'verification',
      tester,
    );
    await expectAssignmentStatus(testClaim.body.claim.assignmentId, 'completed');
    await submitReviewDecision(app, reviewer2, verification.reviewRound.id, 'approved');

    const acceptanceItem = itemOf((await queue(reviewer.auth)).items, 'acceptance', prepared.task.id);
    expect(acceptanceItem).toMatchObject({
      ref: { type: 'task' },
      readiness: 'ready',
      extra: { assignmentKind: 'task_acceptance', targetStage: 'acceptance' },
    });
    expect(itemOf((await queue(reviewer.auth)).items, 'test', prepared.task.id)).toBeUndefined();

    const acceptanceClaim = await claim(reviewer, 'acceptance', prepared.task.id);
    expect(acceptanceClaim.status, JSON.stringify(acceptanceClaim.body)).toBe(200);
    expect(acceptanceClaim.body.prompt).toContain(`/tasks/${prepared.task.id}/stages/acceptance/submit-review`);
    expect(acceptanceClaim.body.prompt).not.toContain(`/tasks/${prepared.task.id}/complete`);
    const acceptance = await submitWorkflowStageReview(
      app,
      'task',
      prepared.task.id,
      'acceptance',
      reviewer,
    );
    await expectAssignmentStatus(acceptanceClaim.body.claim.assignmentId, 'completed');

    const beforeApprovalActions = await request(app)
      .get(`/api/v1/agent/tasks/${prepared.task.id}/next-actions`)
      .set(DEV_AUTH);
    expect(beforeApprovalActions.status).toBe(200);
    expect(beforeApprovalActions.body.allowedActions).toContain('claim_acceptance_work');
    expect(beforeApprovalActions.body.allowedActions).not.toContain('complete_task');

    await submitReviewDecision(app, reviewer2, acceptance.reviewRound.id, 'approved');

    const done = await request(app).get(`/api/v1/tasks/${prepared.task.id}`).set(DEV_AUTH);
    expect(done.body.status).toBe('done');
    const afterApprovalActions = await request(app)
      .get(`/api/v1/agent/tasks/${prepared.task.id}/next-actions`)
      .set(DEV_AUTH);
    expect(afterApprovalActions.body).toMatchObject({
      currentStatus: 'done',
      allowedActions: [],
      recommendedAction: null,
    });
    expect(afterApprovalActions.body.allowedActions).not.toContain('complete_task');
    const finalQueue = await queue();
    expect(itemOf(finalQueue.items, 'acceptance', prepared.task.id)).toBeUndefined();
    expect(finalQueue.items.some((item) => item.ref.id === prepared.requirement.id)).toBe(false);
  });
});
