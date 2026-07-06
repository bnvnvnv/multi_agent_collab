import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createTestApp, destroyTestApp, DEV_AUTH, seedIds } from '../../test/setup.js';
import {
  registerMember,
  prepareInProgressTask,
  submitChangeset,
  createTestCase,
  type Actor,
} from '../../test/helpers.js';

let app: Express;
let projectId: string;
let reviewer: Actor;
let tester: Actor;

beforeAll(async () => {
  app = await createTestApp();
  projectId = (await seedIds()).projectId;
  reviewer = await registerMember(app, projectId, 'test-reviewer');
  tester = await registerMember(app, projectId, 'test-tester', 'tester');
});
afterAll(destroyTestApp);

describe('测试用例与测试执行', () => {
  it('创建测试用例 → 201（默认 required），GET 列表可见', async () => {
    const { task } = await prepareInProgressTask(app, projectId, reviewer, 'tc-crud');
    const tc = await createTestCase(app, tester, task.id, { title: '优惠券失效用例', priority: 'high' });
    expect(tc.isRequired).toBe(true);
    expect(tc.priority).toBe('high');
    expect(tc.steps).toEqual(['创建订单', '发起支付']);

    const list = await request(app).get(`/api/v1/tasks/${task.id}/test-cases`).set(DEV_AUTH);
    expect(list.status).toBe(200);
    expect(list.body.total).toBe(1);
  });

  it('提交人自测自己的 ChangeSet → 403 SELF_REVIEW_FORBIDDEN', async () => {
    const { task, contextSnapshotId } = await prepareInProgressTask(app, projectId, reviewer, 'tr-self');
    const cs = await submitChangeset(app, task.id, contextSnapshotId);
    const tc = await createTestCase(app, tester, task.id);
    const res = await request(app)
      .post(`/api/v1/tasks/${task.id}/test-runs`)
      .set(DEV_AUTH)
      .send({ testCaseId: tc.id, changesetId: cs.id, status: 'passed' });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('SELF_REVIEW_FORBIDDEN');
  });

  it('failed → 自动建 Issue（source=test_run）且任务 → test_failed；GET ?status=failed 可过滤', async () => {
    const { task, contextSnapshotId } = await prepareInProgressTask(app, projectId, reviewer, 'tr-fail');
    const cs = await submitChangeset(app, task.id, contextSnapshotId);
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

    // 07 §9.1：test_failed 后租约持有者可直接重提 ChangeSet，旧的置 superseded
    const second = await submitChangeset(app, task.id, contextSnapshotId);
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
    const { task, contextSnapshotId } = await prepareInProgressTask(app, projectId, reviewer, 'tr-pass');
    const cs = await submitChangeset(app, task.id, contextSnapshotId);
    const tc = await createTestCase(app, tester, task.id);
    await request(app)
      .post('/api/v1/reviews')
      .set(reviewer.auth)
      .send({ targetType: 'changeset', targetId: cs.id, targetVersion: 1, status: 'approved' });
    // 评审通过但 required 测试未跑 → testing
    const before = await request(app).get(`/api/v1/tasks/${task.id}`).set(DEV_AUTH);
    expect(before.body.status).toBe('testing');

    const run = await request(app)
      .post(`/api/v1/tasks/${task.id}/test-runs`)
      .set(tester.auth)
      .send({ testCaseId: tc.id, changesetId: cs.id, status: 'passed' });
    expect(run.status).toBe(201);
    expect(run.body.taskStatus).toBe('passed');
  });

  it('测试证据：POST /test-runs/{id}/evidences → 201', async () => {
    const { task, contextSnapshotId } = await prepareInProgressTask(app, projectId, reviewer, 'tr-evi');
    const cs = await submitChangeset(app, task.id, contextSnapshotId);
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
});
