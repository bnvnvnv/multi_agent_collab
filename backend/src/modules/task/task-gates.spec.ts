import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { getPool } from '../../database/db.js';
import { createTestApp, destroyTestApp, DEV_AUTH, seedIds } from '../../test/setup.js';
import {
  approveTask,
  createTask,
  createTestCase,
  approveFeatureStage,
  prepareFeatureDesignApproved,
  prepareInProgressTask,
  registerMember,
  submitChangeset,
  submitReviewDecision,
  type Actor,
} from '../../test/helpers.js';

let app: Express;
let projectId: string;
let reviewer: Actor;
let tester: Actor;

beforeAll(async () => {
  app = await createTestApp();
  projectId = (await seedIds()).projectId;
  reviewer = await registerMember(app, projectId, 'gate-reviewer', 'reviewer');
  tester = await registerMember(app, projectId, 'gate-tester', 'tester');
});

afterAll(destroyTestApp);

async function readyTask(title: string) {
  const prepared = await prepareFeatureDesignApproved(app, projectId, reviewer, title);
  const task = await createTask(app, projectId, [prepared.feature.id], {
    title: `${title}-任务`,
    requirementIds: [prepared.requirement.id],
    designDocIds: [prepared.design.id],
    contractLinks: [{ contractBaselineId: prepared.frozenContract.baseline.id, relationType: 'implements' }],
  });
  await approveTask(app, reviewer, task.id);
  return task;
}

async function resolveTaskConflicts(taskId: string) {
  const conflicts = await getPool().query(
    `SELECT id FROM conflicts WHERE status = 'open' AND task_ids @> ARRAY[$1::uuid] ORDER BY id`,
    [taskId],
  );
  for (const conflict of conflicts.rows) {
    const resolved = await request(app)
      .post(`/api/v1/conflicts/${conflict.id}/resolve`)
      .set(reviewer.auth)
      .send({ note: '验收前已完成影响范围协调' });
    expect(resolved.status).toBe(200);
  }
}

describe('集中 Task Gate', () => {
  it('Gate API、claimable、work queue 与直连 claim 对 critical Issue 给出一致裁决', async () => {
    const task = await readyTask('claim-gate');
    const issue = await request(app)
      .post('/api/v1/issues')
      .set(DEV_AUTH)
      .send({
        projectId,
        title: '阻断领取的 critical Issue',
        severity: 'critical',
        links: [{ targetType: 'task', targetId: task.id }],
      });
    expect(issue.status).toBe(201);

    const gates = await request(app).get(`/api/v1/tasks/${task.id}/gates`).set(DEV_AUTH);
    expect(gates.status).toBe(200);
    expect(gates.body.claim.passed).toBe(false);
    expect(gates.body.claim.missingConditions).toContain('critical_issues_closed');

    const claimable = await request(app)
      .get('/api/v1/agent/tasks/claimable')
      .query({ projectId })
      .set(DEV_AUTH);
    expect(claimable.status).toBe(200);
    expect(claimable.body.items.map((item: { id: string }) => item.id)).not.toContain(task.id);

    const queue = await request(app)
      .get('/api/v1/agent/work-queue')
      .query({ projectId })
      .set(DEV_AUTH);
    const queueItem = queue.body.items.find(
      (item: { workType: string; ref: { id: string } }) => item.workType === 'dev' && item.ref.id === task.id,
    );
    expect(queueItem).toEqual(expect.objectContaining({ readiness: 'blocked', claimableByMe: false }));
    expect(queueItem.blockedBy.map((item: { code: string }) => item.code)).toContain('critical_issues_closed');

    const claim = await request(app).post(`/api/v1/tasks/${task.id}/claim`).set(DEV_AUTH).send({});
    expect(claim.status).toBe(409);
    expect(claim.body.details.missingConditions).toEqual(gates.body.claim.missingConditions);
  });

  it('next-actions 与 complete 共用评审轮次、测试和上下文证据 Gate', async () => {
    const prepared = await prepareInProgressTask(app, projectId, reviewer, 'completion-gate');
    const changeset = await submitChangeset(app, prepared.task.id, prepared.contextSnapshotId);

    const before = await request(app)
      .get(`/api/v1/agent/tasks/${prepared.task.id}/next-actions`)
      .set(DEV_AUTH);
    expect(before.status).toBe(200);
    expect(before.body.gates.completion.missingConditions).toEqual(
      expect.arrayContaining(['code_review_approved', 'required_tests_passed']),
    );

    await submitReviewDecision(app, reviewer, changeset.reviewRound.id, 'approved', '交付评审通过');
    await approveFeatureStage(app, reviewer, prepared.feature.id, 'development');
    const testCase = await createTestCase(app, tester, prepared.task.id);
    const testRun = await request(app)
      .post(`/api/v1/tasks/${prepared.task.id}/test-runs`)
      .set(tester.auth)
      .send({ testCaseId: testCase.id, changesetId: changeset.id, status: 'passed', actualResult: '通过' });
    expect(testRun.status).toBe(201);
    await approveFeatureStage(app, reviewer, prepared.feature.id, 'verification');
    await resolveTaskConflicts(prepared.task.id);
    await approveFeatureStage(app, reviewer, prepared.feature.id, 'acceptance');

    const after = await request(app)
      .get(`/api/v1/agent/tasks/${prepared.task.id}/next-actions`)
      .set(DEV_AUTH);
    expect(after.status).toBe(200);
    expect(after.body.gates.completion).toEqual(expect.objectContaining({ passed: true, missingConditions: [] }));

    const completed = await request(app)
      .post(`/api/v1/tasks/${prepared.task.id}/complete`)
      .set(DEV_AUTH)
      .send({});
    expect(completed.status).toBe(200);
    expect(completed.body.status).toBe('done');
  });

  it('legacy_untrusted Git 记录不能通过完成 Gate', async () => {
    const prepared = await prepareInProgressTask(app, projectId, reviewer, 'legacy-git-gate');
    const changeset = await submitChangeset(app, prepared.task.id, prepared.contextSnapshotId);
    const pool = getPool();
    await pool.query('ALTER TABLE git_verifications DISABLE TRIGGER git_verifications_protect_update_delete');
    try {
      await pool.query(
        `UPDATE git_verifications
            SET status = 'legacy_untrusted', baseline_policy = 'legacy_untrusted',
                target_ref_name = 'legacy/unknown', target_ref_commit_sha = NULL,
                error_code = 'UNTRUSTED_CLIENT_BASELINE',
                error_message = 'test fixture predates server-derived target baseline'
          WHERE id = $1`,
        [changeset.gitVerificationId],
      );
    } finally {
      await pool.query('ALTER TABLE git_verifications ENABLE TRIGGER git_verifications_protect_update_delete');
    }

    const actions = await request(app)
      .get(`/api/v1/agent/tasks/${prepared.task.id}/next-actions`)
      .set(DEV_AUTH);
    expect(actions.status).toBe(200);
    expect(actions.body.gates.completion.missingConditions).toContain('git_verification_verified');
    const check = actions.body.gates.completion.checks.find(
      (item: { code: string }) => item.code === 'git_verification_verified',
    );
    expect(check).toMatchObject({ passed: false, details: { status: 'legacy_untrusted' } });
  });
});
