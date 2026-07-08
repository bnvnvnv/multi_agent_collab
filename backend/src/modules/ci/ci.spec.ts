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
let ciRunner: Actor;

beforeAll(async () => {
  app = await createTestApp();
  projectId = (await seedIds()).projectId;
  reviewer = await registerMember(app, projectId, 'ci-reviewer');
  ciRunner = await registerMember(app, projectId, 'ci-runner');
});
afterAll(destroyTestApp);

describe('CI 集成（09_CI_INTEGRATION）', () => {
  it('ci-config 需要 admin 角色；owner 可开关', async () => {
    const denied = await request(app)
      .post(`/api/v1/projects/${projectId}/ci-config`)
      .set(reviewer.auth)
      .send({ ciRequired: true });
    expect(denied.status).toBe(403);

    const enabled = await request(app)
      .post(`/api/v1/projects/${projectId}/ci-config`)
      .set(DEV_AUTH)
      .send({ ciRequired: true });
    expect(enabled.status).toBe(200);
    expect(enabled.body.ciRequired).toBe(true);
  });

  it('CI 门全链路：提交停在 ci_running → 自报 403 → failed 回 in_progress+Issue → 重提 passed → 评审测试后 done', async () => {
    // 前置：上一个用例已开启项目 CI
    const { task, contextSnapshotId } = await prepareInProgressTask(app, projectId, reviewer, 'ci-flow');

    // 1. 提交 ChangeSet：任务停在 ci_running（不再直通 code_reviewing），ci_status=pending（忽略自报值）
    const cs1 = await submitChangeset(app, task.id, contextSnapshotId, { ciStatus: 'passed' });
    expect(cs1.taskStatus).toBe('ci_running');
    expect(cs1.ciStatus).toBe('pending');
    const sha1 = cs1.commits[0].sha as string;

    // 2. complete 被 CI 门拦截：missingConditions 含 ci_passed
    const gated = await request(app).post(`/api/v1/tasks/${task.id}/complete`).set(DEV_AUTH);
    expect(gated.status).toBe(409);
    expect(gated.body.details.missingConditions).toContain('ci_passed');

    // 3. Runner 工作队列可见该 ChangeSet，并携带必须 checkout 的 commit 集合
    const pending = await request(app).get('/api/v1/ci/pending').query({ projectId }).set(ciRunner.auth);
    expect(pending.status).toBe(200);
    const job = pending.body.items.find((j: { changesetId: string }) => j.changesetId === cs1.id);
    expect(job).toBeTruthy();
    expect(job.commitShas).toContain(sha1);

    // 4. 提交者不能给自己的 ChangeSet 回报 CI 结果（独立身份护栏）
    const selfReport = await request(app)
      .post(`/api/v1/changesets/${cs1.id}/ci-runs`)
      .set(DEV_AUTH)
      .send({ status: 'passed', commitSha: sha1 });
    expect(selfReport.status).toBe(403);
    expect(selfReport.body.code).toBe('SELF_REVIEW_FORBIDDEN');

    // 4b. 执行绑定：回报的 commit 不属于该 ChangeSet 声明集合 → 409 CI_COMMIT_MISMATCH
    //（防 Runner 跑了分支最新/别的代码把结果记到这个变更集头上）
    const mismatch = await request(app)
      .post(`/api/v1/changesets/${cs1.id}/ci-runs`)
      .set(ciRunner.auth)
      .send({ status: 'passed', commitSha: 'deadbeef-not-in-changeset' });
    expect(mismatch.status).toBe(409);
    expect(mismatch.body.code).toBe('CI_COMMIT_MISMATCH');
    expect(mismatch.body.details.declaredShas).toContain(sha1);

    // 5. Runner 宣告开跑（running）：任务保持 ci_running
    const running = await request(app)
      .post(`/api/v1/changesets/${cs1.id}/ci-runs`)
      .set(ciRunner.auth)
      .send({ status: 'running', commitSha: sha1, runUrl: 'https://ci.local/run/1' });
    expect(running.status).toBe(201);
    expect(running.body.taskStatus).toBe('ci_running');

    // 6. CI 失败：任务回 in_progress（原地返工）+ 自动建 Issue + ci_status=failed
    const failed = await request(app)
      .post(`/api/v1/changesets/${cs1.id}/ci-runs`)
      .set(ciRunner.auth)
      .send({
        status: 'failed',
        commitSha: sha1,
        runUrl: 'https://ci.local/run/1',
        summary: '单元测试 3 failed',
        logs: 'FAIL src/pay.spec.ts > 优惠券过期用例',
        checks: [{ name: 'unit', status: 'failed' }, { name: 'build', status: 'passed' }],
      });
    expect(failed.status).toBe(201);
    expect(failed.body.taskStatus).toBe('in_progress');
    expect(failed.body.issueId).toBeTruthy();

    const csList1 = await request(app).get(`/api/v1/tasks/${task.id}/changesets`).set(DEV_AUTH);
    const cs1Row = csList1.body.items.find((c: { id: string }) => c.id === cs1.id);
    expect(cs1Row.ciStatus).toBe('failed');
    // 队列不再包含（任务已离开 ci_running）
    const pending2 = await request(app).get('/api/v1/ci/pending').query({ projectId }).set(ciRunner.auth);
    expect(pending2.body.items.some((j: { changesetId: string }) => j.changesetId === cs1.id)).toBe(false);

    // 7. 了结 CI 失败 Issue（high 会阻塞 complete），修复后重提 → 重新进入 ci_running
    const closed = await request(app)
      .post(`/api/v1/issues/${failed.body.issueId}/close`)
      .set(DEV_AUTH)
      .send({ reason: 'wont_fix', note: '测试环境数据问题，新提交已规避' });
    expect(closed.status).toBe(200);
    const cs2 = await submitChangeset(app, task.id, contextSnapshotId);
    expect(cs2.taskStatus).toBe('ci_running');

    // 8. CI 通过（带执行 commit 与外部可核对证据）：任务越过 CI 门进入 code_reviewing
    const passed = await request(app)
      .post(`/api/v1/changesets/${cs2.id}/ci-runs`)
      .set(ciRunner.auth)
      .send({
        status: 'passed',
        commitSha: cs2.commits[0].sha,
        runUrl: 'https://ci.local/run/2',
        reportHash: 'sha256:abcdef0123456789',
        checks: [{ name: 'unit', status: 'passed' }, { name: 'build', status: 'passed' }],
      });
    expect(passed.status).toBe(201);
    expect(passed.body.taskStatus).toBe('code_reviewing');
    expect(passed.body.commitSha).toBe(cs2.commits[0].sha);

    // 9. 评审通过 + 必测用例通过 → complete 成功（五条件 + ci_passed 全满足）
    const review = await request(app)
      .post('/api/v1/reviews')
      .set(reviewer.auth)
      .send({ targetType: 'changeset', targetId: cs2.id, targetVersion: 1, status: 'approved' });
    expect(review.status).toBe(201);
    const tc = await createTestCase(app, reviewer, task.id, { title: 'ci-flow 用例' });
    const run = await request(app)
      .post(`/api/v1/tasks/${task.id}/test-runs`)
      .set(reviewer.auth)
      .send({ testCaseId: tc.id, changesetId: cs2.id, status: 'passed', actualResult: '通过' });
    expect(run.status).toBe(201);

    const done = await request(app).post(`/api/v1/tasks/${task.id}/complete`).set(DEV_AUTH);
    expect(done.status).toBe(200);
    expect(done.body.status).toBe('done');
  });

  it('评审/测试结果先到也不能越过 CI 门（推导优先级）', async () => {
    const { task, contextSnapshotId } = await prepareInProgressTask(app, projectId, reviewer, 'ci-order');
    const cs = await submitChangeset(app, task.id, contextSnapshotId);
    expect(cs.taskStatus).toBe('ci_running');

    // CI 未通过前评审先 approved：任务仍停在 ci_running
    const review = await request(app)
      .post('/api/v1/reviews')
      .set(reviewer.auth)
      .send({ targetType: 'changeset', targetId: cs.id, targetVersion: 1, status: 'approved' });
    expect(review.status).toBe(201);
    const detail = await request(app).get(`/api/v1/tasks/${task.id}`).set(DEV_AUTH);
    expect(detail.body.status).toBe('ci_running');

    // CI 通过后推导立刻前进（评审已 approved、无必测用例但零测试门在 complete 层拦）
    const passed = await request(app)
      .post(`/api/v1/changesets/${cs.id}/ci-runs`)
      .set(ciRunner.auth)
      .send({ status: 'passed', commitSha: cs.commits[0].sha, runUrl: 'https://ci.local/run/3' });
    expect(passed.status).toBe(201);
    expect(['testing', 'passed']).toContain(passed.body.taskStatus);
  });

  it('关闭 CI 门后降级为既有流程：提交直通 code_reviewing', async () => {
    const disabled = await request(app)
      .post(`/api/v1/projects/${projectId}/ci-config`)
      .set(DEV_AUTH)
      .send({ ciRequired: false });
    expect(disabled.status).toBe(200);

    const { task, contextSnapshotId } = await prepareInProgressTask(app, projectId, reviewer, 'ci-off');
    const cs = await submitChangeset(app, task.id, contextSnapshotId);
    expect(cs.taskStatus).toBe('code_reviewing');
    expect(cs.ciStatus ?? null).toBeNull();
  });
});
