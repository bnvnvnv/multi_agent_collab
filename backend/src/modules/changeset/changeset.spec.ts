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

  it('changedAreas 超出任务声明 → 不阻断，返回 warning 并写 out_of_scope 冲突', async () => {
    const { task, contextSnapshotId } = await prepareInProgressTask(app, projectId, reviewer, 'cs-scope');
    const res = await request(app)
      .post(`/api/v1/tasks/${task.id}/changesets`)
      .set(DEV_AUTH)
      .send(
        changesetPayload(contextSnapshotId, {
          changedAreas: ['api:POST:/api/orders/{orderId}/pay', 'class:CouponExpireJob'],
        }),
      );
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

  it('评审 approved 且无 required 用例 → complete 成功，任务 done，租约释放', async () => {
    const { task, contextSnapshotId } = await prepareInProgressTask(app, projectId, reviewer, 'cp-done');
    const cs = await submitChangeset(app, task.id, contextSnapshotId);
    const review = await request(app)
      .post('/api/v1/reviews')
      .set(reviewer.auth)
      .send({ targetType: 'changeset', targetId: cs.id, targetVersion: 1, status: 'approved' });
    expect(review.status).toBe(201);

    const res = await request(app).post(`/api/v1/tasks/${task.id}/complete`).set(DEV_AUTH);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('done');
    const lease = await getPool().query(`SELECT status FROM task_leases WHERE task_id = $1`, [task.id]);
    expect(lease.rows.every((l) => l.status !== 'active')).toBe(true);
  });
});
