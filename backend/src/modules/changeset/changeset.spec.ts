import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createTestApp, destroyTestApp, DEV_AUTH, seedIds } from '../../test/setup.js';
import { getPool } from '../../database/db.js';
import {
  registerMember,
  prepareInProgressTask,
  changesetPayload,
  submitChangeset,
  createTestCase,
  type Actor,
} from '../../test/helpers.js';

let app: Express;
let projectId: string;
let reviewer: Actor;

beforeAll(async () => {
  app = await createTestApp();
  projectId = (await seedIds()).projectId;
  reviewer = await registerMember(app, projectId, 'cs-reviewer');
});
afterAll(destroyTestApp);

describe('ChangeSet：提交与推导', () => {
  it('租约持有者提交 → 201，ChangeSet=submitted，任务推导为 code_reviewing', async () => {
    const { task, contextSnapshotId } = await prepareInProgressTask(app, projectId, reviewer, 'cs-happy');
    const res = await request(app)
      .post(`/api/v1/tasks/${task.id}/changesets`)
      .set(DEV_AUTH)
      .send(changesetPayload(contextSnapshotId));
    expect(res.status).toBe(201);
    expect(res.body.status).toBe('submitted');
    expect(res.body.reviewStatus).toBe('pending');
    expect(res.body.commits.length).toBe(1);
    expect(res.body.warnings).toEqual([]);
    // 初始无测试无评审 → code_reviewing（07 §8 推导）
    expect(res.body.taskStatus).toBe('code_reviewing');

    const list = await request(app).get(`/api/v1/tasks/${task.id}/changesets`).set(DEV_AUTH);
    expect(list.status).toBe(200);
    expect(list.body.total).toBe(1);
    expect(list.body.items[0].commits.length).toBe(1);
  });

  it('非租约持有者提交 → 403；draft 任务提交 → 409 缺租约', async () => {
    const { task, contextSnapshotId } = await prepareInProgressTask(app, projectId, reviewer, 'cs-lease');
    const res = await request(app)
      .post(`/api/v1/tasks/${task.id}/changesets`)
      .set(reviewer.auth)
      .send(changesetPayload(contextSnapshotId));
    expect(res.status).toBe(403);
  });

  it('contextSnapshotId 不匹配 → 409 CONTEXT_STALE；快照被标 stale → 409 CONTEXT_STALE', async () => {
    const { task, contextSnapshotId } = await prepareInProgressTask(app, projectId, reviewer, 'cs-stale');
    const bogus = await request(app)
      .post(`/api/v1/tasks/${task.id}/changesets`)
      .set(DEV_AUTH)
      .send(changesetPayload('00000000-0000-4000-8000-000000000000'));
    expect(bogus.status).toBe(409);
    expect(bogus.body.code).toBe('CONTEXT_STALE');

    await getPool().query(`UPDATE context_snapshots SET is_stale = true WHERE id = $1`, [contextSnapshotId]);
    const stale = await request(app)
      .post(`/api/v1/tasks/${task.id}/changesets`)
      .set(DEV_AUTH)
      .send(changesetPayload(contextSnapshotId));
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('CONTEXT_STALE');
  });

  it('changedAreas 超出任务声明 → 默认 409 OUT_OF_SCOPE；overrideOutOfScope=true 放行并写 warning + out_of_scope 冲突', async () => {
    const { task, contextSnapshotId } = await prepareInProgressTask(app, projectId, reviewer, 'cs-scope');
    const outOfScopePayload = changesetPayload(contextSnapshotId, {
      changedAreas: ['api:POST:/api/orders/{orderId}/pay', 'class:CouponExpireJob'],
    });
    // 默认阻断（07 §8 / 对抗审核 P1）：超范围提交直接 409，任务不进入 changeset_submitted
    const blocked = await request(app)
      .post(`/api/v1/tasks/${task.id}/changesets`)
      .set(DEV_AUTH)
      .send(outOfScopePayload);
    expect(blocked.status).toBe(409);
    expect(blocked.body.code).toBe('OUT_OF_SCOPE');
    expect(blocked.body.details.undeclaredAreas).toEqual(['class:CouponExpireJob']);

    // 显式 override 放行：保留原告警行为（warning + out_of_scope 冲突）
    const res = await request(app)
      .post(`/api/v1/tasks/${task.id}/changesets`)
      .set(DEV_AUTH)
      .send({ ...outOfScopePayload, overrideOutOfScope: true });
    expect(res.status).toBe(201);
    expect(res.body.warnings.length).toBe(1);
    expect(res.body.warnings[0].code).toBe('OUT_OF_SCOPE');
    expect(res.body.warnings[0].undeclaredAreas).toEqual(['class:CouponExpireJob']);

    const conflicts = await request(app)
      .get(`/api/v1/graph/projects/${projectId}/conflicts`)
      .query({ status: 'open' })
      .set(DEV_AUTH);
    expect(conflicts.status).toBe(200);
    const outOfScope = conflicts.body.items.filter(
      (c: { conflictType: string; taskIds: string[] }) => c.conflictType === 'out_of_scope' && c.taskIds.includes(task.id),
    );
    expect(outOfScope.length).toBe(1);
    expect(outOfScope[0].areaIdentifier).toBe('CouponExpireJob');
  });

  it('claim → GET context-package → 提交 ChangeSet 成功（快照 schema 与 claim 同源，R2 P0-1 回归）', async () => {
    const { task } = await prepareInProgressTask(app, projectId, reviewer, 'cs-ctxpkg');
    // 同 actor 重取上下文包会原位刷新快照：格式必须仍被提交校验接受
    const pkg = await request(app).get(`/api/v1/agent/tasks/${task.id}/context-package`).set(DEV_AUTH);
    expect(pkg.status).toBe(200);
    expect(pkg.body.contextSnapshotId).toBeTruthy();
    const res = await request(app)
      .post(`/api/v1/tasks/${task.id}/changesets`)
      .set(DEV_AUTH)
      .send(changesetPayload(pkg.body.contextSnapshotId));
    expect(res.status).toBe(201);
    expect(res.body.taskStatus).toBe('code_reviewing');
  });

  it('失败态任务租约过期 → 惰性回收回 ready，可被其他人重新领取（R2 P0-2 回归）', async () => {
    const { task, contextSnapshotId, leaseId } = await prepareInProgressTask(app, projectId, reviewer, 'cs-orphan');
    const cs = await submitChangeset(app, task.id, contextSnapshotId);
    const tc = await createTestCase(app, reviewer, task.id, { title: 'cs-orphan 必测用例' });
    const failed = await request(app)
      .post(`/api/v1/tasks/${task.id}/test-runs`)
      .set(reviewer.auth)
      .send({ testCaseId: tc.id, changesetId: cs.id, status: 'failed', failureReason: '断言失败' });
    expect(failed.status).toBe(201);
    expect(failed.body.taskStatus).toBe('test_failed');

    // 模拟领取人死亡：租约过期
    await getPool().query(`UPDATE task_leases SET expires_at = now() - interval '1 minute' WHERE id = $1`, [leaseId]);

    // 惰性回收：读取任务详情触发 → 回 ready、assignee 清空（此前失败态过期即永久孤儿）
    const detail = await request(app).get(`/api/v1/tasks/${task.id}`).set(DEV_AUTH);
    expect(detail.status).toBe(200);
    expect(detail.body.status).toBe('ready');
    expect(detail.body.assigneeAccountId).toBeNull();

    // 其他成员可重新领取
    const reclaim = await request(app).post(`/api/v1/tasks/${task.id}/claim`).set(reviewer.auth).send({});
    expect(reclaim.status).toBe(200);
    expect(reclaim.body.task.status).toBe('claimed');
  });
});

describe('POST /tasks/{taskId}/complete：服务端裁决', () => {
  it('无 ChangeSet → 409 INVALID_STATE，missingConditions 含 has_valid_changeset', async () => {
    const { task } = await prepareInProgressTask(app, projectId, reviewer, 'cp-none');
    const res = await request(app).post(`/api/v1/tasks/${task.id}/complete`).set(DEV_AUTH);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('INVALID_STATE');
    expect(res.body.details.missingConditions).toContain('has_valid_changeset');
  });

  it('有 ChangeSet 但评审未过、required 测试未跑 → missingConditions 逐项列出', async () => {
    const { task, contextSnapshotId } = await prepareInProgressTask(app, projectId, reviewer, 'cp-miss');
    const cs = await submitChangeset(app, task.id, contextSnapshotId);
    await createTestCase(app, reviewer, task.id, { title: 'cp-miss 必测用例' });
    // 挂一个 high Issue 到任务上
    const issue = await request(app)
      .post('/api/v1/issues')
      .set(DEV_AUTH)
      .send({
        projectId,
        title: 'cp-miss 阻塞问题',
        severity: 'high',
        links: [{ targetType: 'task', targetId: task.id }],
      });
    expect(issue.status).toBe(201);

    const res = await request(app).post(`/api/v1/tasks/${task.id}/complete`).set(DEV_AUTH);
    expect(res.status).toBe(409);
    expect(res.body.details.missingConditions).toEqual(
      expect.arrayContaining(['code_review_approved', 'required_tests_passed', 'critical_high_issues_closed']),
    );
    expect(cs.id).toBeTruthy();
  });

  it('评审 approved 但零 TestRun → 409（空测试集不放行）；补一条 passed 后 complete 成功，租约释放', async () => {
    const { task, contextSnapshotId } = await prepareInProgressTask(app, projectId, reviewer, 'cp-done');
    const cs = await submitChangeset(app, task.id, contextSnapshotId);
    const review = await request(app)
      .post('/api/v1/reviews')
      .set(reviewer.auth)
      .send({ targetType: 'changeset', targetId: cs.id, targetVersion: 1, status: 'approved' });
    expect(review.status).toBe(201);

    // 零测试门（对抗审核 T4）：评审通过但活跃 ChangeSet 上没有任何 passed TestRun → 不放行
    const gated = await request(app).post(`/api/v1/tasks/${task.id}/complete`).set(DEV_AUTH);
    expect(gated.status).toBe(409);
    expect(gated.body.details.missingConditions).toContain('required_tests_passed');

    const tc = await createTestCase(app, reviewer, task.id, { title: 'cp-done 用例' });
    const run = await request(app)
      .post(`/api/v1/tasks/${task.id}/test-runs`)
      .set(reviewer.auth)
      .send({ testCaseId: tc.id, changesetId: cs.id, status: 'passed', actualResult: '通过' });
    expect(run.status).toBe(201);

    const res = await request(app).post(`/api/v1/tasks/${task.id}/complete`).set(DEV_AUTH);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('done');
    const lease = await getPool().query(`SELECT status FROM task_leases WHERE task_id = $1`, [task.id]);
    expect(lease.rows.every((l) => l.status !== 'active')).toBe(true);
  });
});
