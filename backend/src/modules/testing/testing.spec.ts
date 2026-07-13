import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { getPool } from '../../database/db.js';
import { createTestApp, destroyTestApp, DEV_AUTH, seedIds } from '../../test/setup.js';
import {
  registerMember,
  prepareInProgressTask,
  changesetPayload,
  submitChangeset,
  createTestCase,
  approveWorkflowStage,
  type Actor,
} from '../../test/helpers.js';

let app: Express;
let projectId: string;
let reviewer: Actor;
let tester: Actor;
let stageReviewer: Actor;

async function prepareDevelopmentApproved(title: string) {
  const prepared = await prepareInProgressTask(app, projectId, reviewer, title);
  const changeset = await submitChangeset(app, prepared.task.id, prepared.contextSnapshotId);
  await approveWorkflowStage(app, stageReviewer, 'task', prepared.task.id, 'development');
  return { ...prepared, changeset };
}

beforeAll(async () => {
  app = await createTestApp();
  projectId = (await seedIds()).projectId;
  reviewer = await registerMember(app, projectId, 'test-reviewer');
  tester = await registerMember(app, projectId, 'test-tester', 'tester');
  stageReviewer = await registerMember(app, projectId, 'test-stage-reviewer');
});
afterAll(destroyTestApp);

describe('测试用例与测试执行', () => {
  it('创建测试用例 → 201（默认 required），GET 列表可见', async () => {
    const { task } = await prepareDevelopmentApproved('tc-crud');
    const tc = await createTestCase(app, tester, task.id, { title: '优惠券失效用例', priority: 'high' });
    expect(tc.isRequired).toBe(true);
    expect(tc.priority).toBe('high');
    expect(tc.steps).toEqual(['创建订单', '发起支付']);

    const list = await request(app).get(`/api/v1/tasks/${task.id}/test-cases`).set(DEV_AUTH);
    expect(list.status).toBe(200);
    expect(list.body.total).toBe(1);
  });

  it('提交人自测自己的 ChangeSet → 403 SELF_REVIEW_FORBIDDEN', async () => {
    const { task, changeset: cs } = await prepareDevelopmentApproved('tr-self');
    const tc = await createTestCase(app, tester, task.id);
    const res = await request(app)
      .post(`/api/v1/tasks/${task.id}/test-runs`)
      .set(DEV_AUTH)
      .send({ testCaseId: tc.id, changesetId: cs.id, status: 'passed' });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('SELF_REVIEW_FORBIDDEN');
  });

  it('failed → 自动建 Issue（source=test_run）且任务 → test_failed；GET ?status=failed 可过滤', async () => {
    const { task, contextSnapshotId, changeset: cs } = await prepareDevelopmentApproved('tr-fail');
    const tc = await createTestCase(app, tester, task.id);
    const run = await request(app)
      .post(`/api/v1/tasks/${task.id}/test-runs`)
      .set(tester.auth)
      .send({
        testCaseId: tc.id,
        changesetId: cs.id,
        status: 'failed',
        failureReason: '返回 500',
        reproduceCommand: 'npm run test:pay',
      });
    expect(run.status).toBe(201);
    expect(run.body.taskStatus).toBe('test_failed');
    expect(run.body.issueId).toBeTruthy();

    const issue = await request(app).get(`/api/v1/issues/${run.body.issueId}`).set(DEV_AUTH);
    expect(issue.status).toBe(200);
    expect(issue.body.sourceType).toBe('test_run');
    expect(issue.body.severity).toBe('high');
    expect(issue.body.status).toBe('open');
    expect(issue.body.links).toEqual(
      expect.arrayContaining([expect.objectContaining({ targetType: 'task', targetId: task.id })]),
    );

    const failed = await request(app)
      .get(`/api/v1/tasks/${task.id}/test-runs`)
      .query({ status: 'failed' })
      .set(DEV_AUTH);
    expect(failed.body.total).toBe(1);

    // 代码编写阶段提交时租约已经释放；失败后必须重新领取并生成新上下文，不能复用旧租约。
    const staleRetry = await request(app)
      .post(`/api/v1/tasks/${task.id}/changesets`)
      .set(DEV_AUTH)
      .send(changesetPayload(contextSnapshotId));
    expect(staleRetry.status).toBe(409);
    expect(staleRetry.body.code).toBe('LEASE_EXPIRED');

    const reclaimed = await request(app).post(`/api/v1/tasks/${task.id}/claim`).set(DEV_AUTH).send({});
    expect(reclaimed.status, JSON.stringify(reclaimed.body)).toBe(200);
    expect(reclaimed.body.contextSnapshotId).not.toBe(contextSnapshotId);
    expect((await request(app).post(`/api/v1/tasks/${task.id}/start`).set(DEV_AUTH)).status).toBe(200);
    const second = await submitChangeset(app, task.id, reclaimed.body.contextSnapshotId);
    expect(second.taskStatus).toBe('code_reviewing');
    const list = await request(app).get(`/api/v1/tasks/${task.id}/changesets`).set(DEV_AUTH);
    expect(list.body.total).toBe(2);
    const statuses = list.body.items.map((c: { id: string; status: string }) => [c.id, c.status]);
    expect(statuses).toEqual(
      expect.arrayContaining([
        [cs.id, 'superseded'],
        [second.id, 'submitted'],
      ]),
    );
  });

  it('passed 且评审已 approved → 任务推导为 passed', async () => {
    const { task, changeset: cs } = await prepareDevelopmentApproved('tr-pass');
    const tc = await createTestCase(app, tester, task.id);
    // 评审通过但 required 测试未跑 → testing
    const before = await request(app).get(`/api/v1/tasks/${task.id}`).set(DEV_AUTH);
    expect(before.body.status).toBe('testing');

    const run = await request(app)
      .post(`/api/v1/tasks/${task.id}/test-runs`)
      .set(tester.auth)
      .send({ testCaseId: tc.id, changesetId: cs.id, status: 'passed' });
    expect(run.status).toBe(201);
    expect(run.body.taskStatus).toBe('passed');

    await createTestCase(app, tester, task.id, { title: '后补边界用例' });
    const afterRequiredCaseAdded = await request(app).get(`/api/v1/tasks/${task.id}`).set(DEV_AUTH);
    expect(afterRequiredCaseAdded.body.status).toBe('testing');
  });

  it('测试证据：POST /test-runs/{id}/evidences → 201', async () => {
    const { task, changeset: cs } = await prepareDevelopmentApproved('tr-evi');
    const tc = await createTestCase(app, tester, task.id);
    const run = await request(app)
      .post(`/api/v1/tasks/${task.id}/test-runs`)
      .set(tester.auth)
      .send({ testCaseId: tc.id, changesetId: cs.id, status: 'passed' });
    const evidence = await request(app)
      .post(`/api/v1/test-runs/${run.body.id}/evidences`)
      .set(tester.auth)
      .send({ evidenceType: 'log', contentText: 'all green', metadata: { lines: 3 } });
    expect(evidence.status).toBe(201);
    expect(evidence.body.evidenceType).toBe('log');
    expect(evidence.body.testRunId).toBe(run.body.id);
  });

  it('done Task 禁止追加 TestCase/TestRun，必须先显式 reopen', async () => {
    const { task, changeset: cs } = await prepareDevelopmentApproved('tr-terminal');
    const tc = await createTestCase(app, tester, task.id);
    const existingRun = await request(app)
      .post(`/api/v1/tasks/${task.id}/test-runs`)
      .set(tester.auth)
      .send({ testCaseId: tc.id, changesetId: cs.id, status: 'passed' });
    expect(existingRun.status).toBe(201);
    await getPool().query(`UPDATE tasks SET status = 'done', updated_at = now() WHERE id = $1`, [task.id]);

    const lateCase = await request(app)
      .post(`/api/v1/tasks/${task.id}/test-cases`)
      .set(tester.auth)
      .send({ title: '终态后补用例', steps: ['执行'], expectedResult: '拒绝' });
    expect(lateCase.status).toBe(409);
    expect(lateCase.body.code).toBe('INVALID_STATE');

    const lateRun = await request(app)
      .post(`/api/v1/tasks/${task.id}/test-runs`)
      .set(tester.auth)
      .send({ testCaseId: tc.id, changesetId: cs.id, status: 'passed' });
    expect(lateRun.status).toBe(409);
    expect(lateRun.body.code).toBe('INVALID_STATE');

    const lateEvidence = await request(app)
      .post(`/api/v1/test-runs/${existingRun.body.id}/evidences`)
      .set(tester.auth)
      .send({ evidenceType: 'log', contentText: '迟到日志' });
    expect(lateEvidence.status).toBe(409);
    expect(lateEvidence.body.code).toBe('INVALID_STATE');
  });
});
