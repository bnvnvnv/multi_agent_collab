import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createTestApp, destroyTestApp, DEV_AUTH, seedIds } from '../../test/setup.js';
import { getPool } from '../../database/db.js';
import {
  registerMember,
  createRequirement,
  approveRequirement,
  createFeature,
  createTask,
  approveTask,
  prepareInProgressTask,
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
  reviewer = await registerMember(app, projectId, 'cf-reviewer');
});
afterAll(destroyTestApp);

async function preparedFeatureId(title: string) {
  const requirement = await createRequirement(app, projectId, `${title}-需求`);
  const feature = await createFeature(app, projectId, [requirement.id], `${title}-功能点`);
  await approveRequirement(app, reviewer, requirement.id);
  return feature.id as string;
}

async function listConflicts(status = 'open') {
  const res = await request(app)
    .get(`/api/v1/graph/projects/${projectId}/conflicts`)
    .query({ status, pageSize: 100 })
    .set(DEV_AUTH);
  expect(res.status).toBe(200);
  return res.body.items as Array<{
    id: string; conflictType: string; areaType: string; areaIdentifier: string;
    taskIds: string[]; severity: string; status: string;
    tasks: Array<{ id: string; title: string; status: string }>;
  }>;
}

describe('冲突检测：impact_areas 重叠', () => {
  it('两任务同 API 重叠 → same_api_modify(high)，含双方任务摘要；重复检测不重复建', async () => {
    const featureId = await preparedFeatureId('cf-api');
    const areaKey = 'POST:/api/conflict/pay';
    const taskA = await createTask(app, projectId, [featureId], {
      title: 'cf-api-任务A',
      impactAreas: [{ areaType: 'api', areaKey, changeType: 'modify' }],
    });
    await approveTask(app, reviewer, taskA.id); // ready → 活跃
    const taskB = await createTask(app, projectId, [featureId], {
      title: 'cf-api-任务B',
      impactAreas: [{ areaType: 'api', areaKey, changeType: 'modify' }],
    });

    const conflicts = (await listConflicts()).filter(
      (c) => c.conflictType === 'same_api_modify' && c.taskIds.includes(taskB.id),
    );
    expect(conflicts.length).toBe(1);
    expect(conflicts[0].severity).toBe('high');
    expect(conflicts[0].areaIdentifier).toBe(areaKey);
    expect(conflicts[0].taskIds.sort()).toEqual([taskA.id, taskB.id].sort());
    expect(conflicts[0].tasks.map((t) => t.title).sort()).toEqual(['cf-api-任务A', 'cf-api-任务B']);

    // PATCH 任务 B（再次触发检测）→ 同一对任务同一范围仍只有一条 open
    const patch = await request(app)
      .patch(`/api/v1/tasks/${taskB.id}`)
      .set(DEV_AUTH)
      .send({ expectedVersion: 1, summary: '触发重检' });
    expect(patch.status).toBe(200);
    const again = (await listConflicts()).filter(
      (c) => c.conflictType === 'same_api_modify' && c.taskIds.includes(taskB.id),
    );
    expect(again.length).toBe(1);
  });

  it('path 前缀重叠 → broad_path_overlap；table create+create → migration_conflict(critical)', async () => {
    const featureId = await preparedFeatureId('cf-mix');
    const taskA = await createTask(app, projectId, [featureId], {
      title: 'cf-mix-任务A',
      impactAreas: [
        { areaType: 'path', areaKey: 'src/payment/*', changeType: 'modify' },
        { areaType: 'table', areaKey: 'order_payment', changeType: 'create' },
      ],
    });
    await approveTask(app, reviewer, taskA.id);
    const taskB = await createTask(app, projectId, [featureId], {
      title: 'cf-mix-任务B',
      impactAreas: [
        { areaType: 'path', areaKey: 'src/payment/service/*', changeType: 'modify' },
        { areaType: 'table', areaKey: 'order_payment', changeType: 'create' },
      ],
    });

    const items = await listConflicts();
    const pathConflict = items.filter(
      (c) => c.conflictType === 'broad_path_overlap' && c.taskIds.includes(taskB.id),
    );
    expect(pathConflict.length).toBe(1);
    const migration = items.filter(
      (c) => c.conflictType === 'migration_conflict' && c.taskIds.includes(taskB.id),
    );
    expect(migration.length).toBe(1);
    expect(migration[0].severity).toBe('critical');
  });

  it('change_type=read 双方只读 → 不判冲突；非活跃任务（draft 对 draft）→ 不判冲突', async () => {
    const featureId = await preparedFeatureId('cf-skip');
    const areaKey = 'coupon_readonly';
    const taskA = await createTask(app, projectId, [featureId], {
      title: 'cf-skip-任务A',
      impactAreas: [{ areaType: 'table', areaKey, changeType: 'read' }],
    });
    await approveTask(app, reviewer, taskA.id);
    const taskB = await createTask(app, projectId, [featureId], {
      title: 'cf-skip-任务B',
      impactAreas: [{ areaType: 'table', areaKey, changeType: 'read' }],
    });
    const readConflicts = (await listConflicts()).filter((c) => c.taskIds.includes(taskB.id));
    expect(readConflicts.length).toBe(0);

    // 双 draft：先建 C（draft），再建 D 同 API → C 非活跃不判
    const areaKey2 = 'POST:/api/conflict/draft-only';
    const taskC = await createTask(app, projectId, [featureId], {
      title: 'cf-skip-任务C',
      impactAreas: [{ areaType: 'api', areaKey: areaKey2, changeType: 'modify' }],
    });
    const taskD = await createTask(app, projectId, [featureId], {
      title: 'cf-skip-任务D',
      impactAreas: [{ areaType: 'api', areaKey: areaKey2, changeType: 'modify' }],
    });
    const draftConflicts = (await listConflicts()).filter(
      (c) => c.taskIds.includes(taskC.id) || c.taskIds.includes(taskD.id),
    );
    expect(draftConflicts.length).toBe(0);
  });
});

describe('冲突生命周期闭环（R2 P1：resolve 端点 / claim 阻断 / done 自动解除）', () => {
  it('open critical 冲突阻断 claim；acknowledge 后可领取；resolve 流转与重复 resolve 409', async () => {
    const featureId = await preparedFeatureId('cf-gate');
    const impact = [{ areaType: 'table', areaKey: 'cf_gate_orders', changeType: 'create' }];
    const taskA = await createTask(app, projectId, [featureId], { title: 'cf-gate-任务A', impactAreas: impact });
    await approveTask(app, reviewer, taskA.id); // ready → 活跃
    const taskB = await createTask(app, projectId, [featureId], { title: 'cf-gate-任务B', impactAreas: impact });
    await approveTask(app, reviewer, taskB.id);
    const critical = (await listConflicts()).find(
      (c) => c.conflictType === 'migration_conflict' && c.taskIds.includes(taskB.id),
    );
    expect(critical).toBeTruthy();
    const conflictId = critical!.id;

    // open critical → claim 409，details 携带冲突清单（此前列表拦、直连不拦）
    const denied = await request(app).post(`/api/v1/tasks/${taskB.id}/claim`).set(DEV_AUTH).send({});
    expect(denied.status).toBe(409);
    expect(denied.body.code).toBe('INVALID_STATE');
    expect(denied.body.details.criticalConflicts.length).toBe(1);
    expect(denied.body.details.criticalConflicts[0].conflictType).toBe('migration_conflict');

    // acknowledge：open → acknowledged（已有人协调，与 claimable 列表同口径，不再阻断）
    const acked = await request(app)
      .post(`/api/v1/conflicts/${conflictId}/acknowledge`)
      .set(reviewer.auth)
      .send({ note: '已协调：任务B 先行，任务A 变更迁移顺序' });
    expect(acked.status).toBe(200);
    expect(acked.body.status).toBe('acknowledged');
    const ackAgain = await request(app).post(`/api/v1/conflicts/${conflictId}/acknowledge`).set(reviewer.auth).send({});
    expect(ackAgain.status).toBe(409);

    const claimed = await request(app).post(`/api/v1/tasks/${taskB.id}/claim`).set(DEV_AUTH).send({});
    expect(claimed.status).toBe(200);

    // resolve：acknowledged → resolved；重复 resolve → 409
    const resolved = await request(app)
      .post(`/api/v1/conflicts/${conflictId}/resolve`)
      .set(reviewer.auth)
      .send({ note: '迁移已拆分为两个不冲突的脚本' });
    expect(resolved.status).toBe(200);
    expect(resolved.body.status).toBe('resolved');
    expect(resolved.body.resolvedAt).toBeTruthy();
    const resolveAgain = await request(app).post(`/api/v1/conflicts/${conflictId}/resolve`).set(reviewer.auth).send({});
    expect(resolveAgain.status).toBe(409);
  });

  it('未了结 critical Issue 阻断 claim（high 不阻断，保证失败返工可重领）；了结后可领取', async () => {
    const featureId = await preparedFeatureId('cf-issue');
    const task = await createTask(app, projectId, [featureId], {
      title: 'cf-issue-任务',
      impactAreas: [{ areaType: 'api', areaKey: 'POST:/api/cf/issue-gate', changeType: 'create' }],
    });
    await approveTask(app, reviewer, task.id);

    // high Issue：不阻断（失败测试自动建的就是 high，返工者必须能领）
    const high = await request(app).post('/api/v1/issues').set(DEV_AUTH).send({
      projectId, title: 'cf-issue-high', severity: 'high',
      links: [{ targetType: 'task', targetId: task.id }],
    });
    expect(high.status).toBe(201);
    const critical = await request(app).post('/api/v1/issues').set(DEV_AUTH).send({
      projectId, title: 'cf-issue-critical', severity: 'critical',
      links: [{ targetType: 'task', targetId: task.id }],
    });
    expect(critical.status).toBe(201);

    const denied = await request(app).post(`/api/v1/tasks/${task.id}/claim`).set(DEV_AUTH).send({});
    expect(denied.status).toBe(409);
    expect(denied.body.details.blockingIssues.length).toBe(1);
    expect(denied.body.details.blockingIssues[0].issueId).toBe(critical.body.id);

    // 了结 critical（wont_fix）后，仅剩 high → 可领取
    await getPool().query(`UPDATE issues SET status = 'wont_fix' WHERE id = $1`, [critical.body.id]);
    const claimed = await request(app).post(`/api/v1/tasks/${task.id}/claim`).set(DEV_AUTH).send({});
    expect(claimed.status).toBe(200);
  });

  it('任务 done 时自动解除其全部未解决冲突并写 conflict.resolved 时间线', async () => {
    const areaKey = 'POST:/api/cf/done-auto';
    const impact = [{ areaType: 'api', areaKey, changeType: 'create' }];
    const { feature, task, contextSnapshotId } = await prepareInProgressTask(app, projectId, reviewer, 'cf-done', {
      impactAreas: impact,
    });
    // 对手任务（draft 即可）：与 in_progress 的主任务同 API → same_api_modify(open)
    const rival = await createTask(app, projectId, [feature.id], { title: 'cf-done-对手', impactAreas: impact });
    const open = (await listConflicts()).filter(
      (c) => c.conflictType === 'same_api_modify' && c.taskIds.includes(task.id) && c.taskIds.includes(rival.id),
    );
    expect(open.length).toBe(1);

    // 把主任务推到 done：提交变更集（changedAreas 与覆写后的 impactAreas 对齐）→ 评审通过 → 测试通过 → complete
    const cs = await submitChangeset(app, task.id, contextSnapshotId, { changedAreas: [`api:${areaKey}`] });
    const review = await request(app)
      .post('/api/v1/reviews')
      .set(reviewer.auth)
      .send({ targetType: 'changeset', targetId: cs.id, targetVersion: 1, status: 'approved' });
    expect(review.status).toBe(201);
    const tc = await createTestCase(app, reviewer, task.id, { title: 'cf-done 用例' });
    const run = await request(app)
      .post(`/api/v1/tasks/${task.id}/test-runs`)
      .set(reviewer.auth)
      .send({ testCaseId: tc.id, changesetId: cs.id, status: 'passed', actualResult: '通过' });
    expect(run.status).toBe(201);
    const done = await request(app).post(`/api/v1/tasks/${task.id}/complete`).set(DEV_AUTH);
    expect(done.status).toBe(200);

    // open 中不再有该冲突；resolved 中出现且 detail 记录自动解除
    const stillOpen = (await listConflicts()).filter((c) => c.taskIds.includes(task.id));
    expect(stillOpen.length).toBe(0);
    const resolved = (await listConflicts('resolved')).filter(
      (c) => c.conflictType === 'same_api_modify' && c.taskIds.includes(task.id),
    );
    expect(resolved.length).toBe(1);

    const timeline = await request(app)
      .get('/api/v1/timeline')
      .query({ projectId, targetType: 'conflict', pageSize: 50 })
      .set(DEV_AUTH);
    expect(timeline.status).toBe(200);
    expect(
      timeline.body.items.some(
        (e: { eventType: string; payload?: { taskId?: string } }) =>
          e.eventType === 'conflict.resolved' && e.payload?.taskId === task.id,
      ),
    ).toBe(true);
  });
});
