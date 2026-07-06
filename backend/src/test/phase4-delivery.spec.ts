import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createTestApp, destroyTestApp, DEV_AUTH, seedIds } from './setup.js';
import {
  registerMember,
  createRequirement,
  approveRequirement,
  createFeature,
  createDesignDoc,
  approveDesignDoc,
  createContract,
  createTask,
  approveTask,
  submitChangeset,
  createTestCase,
  type Actor,
} from './helpers.js';

/**
 * Phase 4 贯穿链路（07 §6~§11）：
 * 领任务 → 提交 ChangeSet → 他人建测试用例 → test run failed → Issue 自动生成 → 任务 test_failed
 * → resolve/verify Issue → 重提 ChangeSet（旧的 superseded）→ test run passed → review approved
 * → complete 裁决通过 → 任务 done，feature/requirement 全链路推导到 done。
 */

let app: Express;
let projectId: string;
let reviewer: Actor;
let tester: Actor;

beforeAll(async () => {
  app = await createTestApp();
  projectId = (await seedIds()).projectId;
  reviewer = await registerMember(app, projectId, 'e2e-reviewer');
  tester = await registerMember(app, projectId, 'e2e-tester', 'tester');
});
afterAll(destroyTestApp);

async function getStatus(kind: 'requirements' | 'features' | 'tasks', id: string): Promise<string> {
  const res = await request(app).get(`/api/v1/${kind}/${id}`).set(DEV_AUTH);
  expect(res.status).toBe(200);
  return res.body.status;
}

describe('Phase 4 贯穿：失败恢复到 complete', () => {
  it('完整交付链路 happy path（含失败恢复）', async () => {
    // 1. 需求→功能点→设计→契约 freeze→任务 ready→claim→start
    const requirement = await createRequirement(app, projectId, 'e2e-需求');
    const feature = await createFeature(app, projectId, [requirement.id], 'e2e-功能点');
    await approveRequirement(app, reviewer, requirement.id);
    const design = await createDesignDoc(app, projectId, [feature.id], 'e2e-设计');
    const contract = await createContract(app, projectId, design.id, 'e2e-契约');
    await approveDesignDoc(app, reviewer, design.id);
    await request(app).post(`/api/v1/contracts/${contract.id}/freeze`).set(DEV_AUTH);
    const task = await createTask(app, projectId, [feature.id], {
      title: 'e2e-任务',
      requirementIds: [requirement.id],
      designDocIds: [design.id],
      contractLinks: [{ contractId: contract.id }],
    });
    await approveTask(app, reviewer, task.id);
    const claimed = await request(app).post(`/api/v1/tasks/${task.id}/claim`).set(DEV_AUTH).send({});
    expect(claimed.status).toBe(200);
    const contextSnapshotId = claimed.body.contextSnapshotId as string;
    await request(app).post(`/api/v1/tasks/${task.id}/start`).set(DEV_AUTH);

    // 2. 提交 ChangeSet → 推导 code_reviewing
    const cs1 = await submitChangeset(app, task.id, contextSnapshotId);
    expect(cs1.taskStatus).toBe('code_reviewing');

    // 3. 他人创建 required 测试用例并执行 failed → Issue 自动生成，任务 test_failed
    const tc = await createTestCase(app, tester, task.id, { title: 'e2e-必测用例' });
    const failedRun = await request(app)
      .post(`/api/v1/tasks/${task.id}/test-runs`)
      .set(tester.auth)
      .send({ testCaseId: tc.id, changesetId: cs1.id, status: 'failed', failureReason: '支付回调 500' });
    expect(failedRun.status).toBe(201);
    expect(failedRun.body.taskStatus).toBe('test_failed');
    const issueId = failedRun.body.issueId as string;
    expect(issueId).toBeTruthy();
    // 上游联动：feature/requirement → problem
    expect(await getStatus('features', feature.id)).toBe('problem');
    expect(await getStatus('requirements', requirement.id)).toBe('problem');

    // 4. complete 被拒：逐项列出缺失条件
    const rejected = await request(app).post(`/api/v1/tasks/${task.id}/complete`).set(DEV_AUTH);
    expect(rejected.status).toBe(409);
    expect(rejected.body.code).toBe('INVALID_STATE');
    expect(rejected.body.details.missingConditions).toEqual(
      expect.arrayContaining(['code_review_approved', 'required_tests_passed', 'critical_high_issues_closed']),
    );

    // 5. Issue 修复闭环：开发者 resolve，测试者 verify → 自动 closed
    const resolved = await request(app)
      .post(`/api/v1/issues/${issueId}/resolve`)
      .set(DEV_AUTH)
      .send({ resolution: '修复回调空指针，重提 ChangeSet' });
    expect(resolved.status).toBe(200);
    const verified = await request(app)
      .post(`/api/v1/issues/${issueId}/verify`)
      .set(tester.auth)
      .send({ passed: true, note: '本地复测通过' });
    expect(verified.body.status).toBe('closed');

    // 6. test_failed 状态下持租约者直接重提 ChangeSet（07 §9.1），旧的置 superseded
    const cs2 = await submitChangeset(app, task.id, contextSnapshotId);
    expect(cs2.taskStatus).toBe('code_reviewing');
    const csList = await request(app).get(`/api/v1/tasks/${task.id}/changesets`).set(DEV_AUTH);
    expect(csList.body.total).toBe(2);
    const first = csList.body.items.find((c: { id: string }) => c.id === cs1.id);
    expect(first.status).toBe('superseded');

    // 7. 新 ChangeSet 上测试通过（评审未过 → 仍 code_reviewing）
    const passedRun = await request(app)
      .post(`/api/v1/tasks/${task.id}/test-runs`)
      .set(tester.auth)
      .send({ testCaseId: tc.id, changesetId: cs2.id, status: 'passed', actualResult: '支付成功' });
    expect(passedRun.status).toBe(201);
    expect(passedRun.body.taskStatus).toBe('code_reviewing');

    // 8. 评审 approved → 全部必测通过 + 评审通过 → passed；上游 verifying
    const review = await request(app)
      .post('/api/v1/reviews')
      .set(reviewer.auth)
      .send({ targetType: 'changeset', targetId: cs2.id, targetVersion: 1, status: 'approved', comments: 'LGTM' });
    expect(review.status).toBe(201);
    expect(await getStatus('tasks', task.id)).toBe('passed');
    expect(await getStatus('features', feature.id)).toBe('verifying');
    expect(await getStatus('requirements', requirement.id)).toBe('verifying');

    // 9. complete 裁决通过 → done；feature/requirement 推导 done
    const completed = await request(app).post(`/api/v1/tasks/${task.id}/complete`).set(DEV_AUTH);
    expect(completed.status).toBe(200);
    expect(completed.body.status).toBe('done');
    expect(await getStatus('features', feature.id)).toBe('done');
    expect(await getStatus('requirements', requirement.id)).toBe('done');
  });
});
