import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createTestApp, destroyTestApp, DEV_AUTH, seedIds } from '../../test/setup.js';
import { getPool } from '../../database/db.js';
import {
  registerMember,
  prepareInProgressTask,
  changesetPayload,
  type Actor,
} from '../../test/helpers.js';

let app: Express;
let projectId: string;
let reviewer: Actor;

beforeAll(async () => {
  app = await createTestApp();
  projectId = (await seedIds()).projectId;
  reviewer = await registerMember(app, projectId, 'cr-reviewer');
});
afterAll(destroyTestApp);

/** 准备：冻结契约 + 关联的 in_progress 任务。 */
async function preparedFrozenChain(title: string) {
  return prepareInProgressTask(app, projectId, reviewer, title);
}

describe('Change Request：变更流程', () => {
  it('create → analyze → accept：契约 change_pending，开发中任务 context_stale，快照失效', async () => {
    const { contract, task, contextSnapshotId } = await preparedFrozenChain('cr-accept');
    const created = await request(app)
      .post('/api/v1/change-requests')
      .set(DEV_AUTH)
      .send({
        projectId,
        title: '支付接口增加 couponId',
        description: '契约新增入参',
        reason: '业务要求支持优惠券',
        targets: [{ targetType: 'contract', targetId: contract.id }],
      });
    expect(created.status).toBe(201);
    expect(created.body.status).toBe('created');
    const crId = created.body.id;

    // created 直接 accept → 409（须先 analyze）
    const early = await request(app).post(`/api/v1/change-requests/${crId}/accept`).set(DEV_AUTH);
    expect(early.status).toBe(409);
    expect(early.body.code).toBe('INVALID_STATE');

    const analyzed = await request(app).post(`/api/v1/change-requests/${crId}/analyze`).set(DEV_AUTH);
    expect(analyzed.status).toBe(200);
    expect(analyzed.body.status).toBe('analyzing');
    expect(analyzed.body.impactAnalysis.affectedTasks.map((t: { id: string }) => t.id)).toContain(task.id);

    const accepted = await request(app).post(`/api/v1/change-requests/${crId}/accept`).set(DEV_AUTH);
    expect(accepted.status).toBe(200);
    expect(accepted.body.status).toBe('accepted');
    expect(accepted.body.staleTaskIds).toContain(task.id);

    const contractAfter = await request(app).get(`/api/v1/contracts/${contract.id}`).set(DEV_AUTH);
    expect(contractAfter.body.status).toBe('change_pending');
    const taskAfter = await request(app).get(`/api/v1/tasks/${task.id}`).set(DEV_AUTH);
    expect(taskAfter.body.status).toBe('context_stale');
    expect(taskAfter.body.previousStatus).toBe('in_progress');

    const snapshot = (
      await getPool().query('SELECT is_stale FROM context_snapshots WHERE id = $1', [contextSnapshotId])
    ).rows[0];
    expect(snapshot.is_stale).toBe(true);

    // 契约变化同时使 design 阶段批准失效；严格阶段门禁在 ChangeSet 命令入口优先拒绝。
    const submit = await request(app)
      .post(`/api/v1/tasks/${task.id}/changesets`)
      .set(DEV_AUTH)
      .send(changesetPayload(contextSnapshotId));
    expect(submit.status).toBe(409);
    expect(submit.body.code).toBe('FEATURE_STAGE_GATE_BLOCKED');
    expect(submit.body.details.blockers).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'STAGE_REVIEW_STALE' })]),
    );

    // implement：change_pending 契约重新进入评审；close 收尾
    const implemented = await request(app).post(`/api/v1/change-requests/${crId}/implement`).set(DEV_AUTH);
    expect(implemented.status).toBe(200);
    expect(implemented.body.status).toBe('implemented');
    const contractReviewing = await request(app).get(`/api/v1/contracts/${contract.id}`).set(DEV_AUTH);
    expect(contractReviewing.body.status).toBe('reviewing');

    const closed = await request(app).post(`/api/v1/change-requests/${crId}/close`).set(DEV_AUTH);
    expect(closed.status).toBe(200);
    expect(closed.body.status).toBe('closed');
  });

  it('reject：created → rejected；rejected 后 analyze → 409', async () => {
    const created = await request(app)
      .post('/api/v1/change-requests')
      .set(DEV_AUTH)
      .send({ projectId, title: '待拒绝变更', description: '无必要' });
    const rejected = await request(app)
      .post(`/api/v1/change-requests/${created.body.id}/reject`)
      .set(DEV_AUTH)
      .send({ reason: '影响面过大' });
    expect(rejected.status).toBe(200);
    expect(rejected.body.status).toBe('rejected');

    const analyze = await request(app).post(`/api/v1/change-requests/${created.body.id}/analyze`).set(DEV_AUTH);
    expect(analyze.status).toBe(409);
  });

  it('列表与详情：projectId/status 过滤，详情含 targets', async () => {
    const { task } = await prepareInProgressTask(app, projectId, reviewer, 'cr-list');
    const created = await request(app)
      .post('/api/v1/change-requests')
      .set(DEV_AUTH)
      .send({
        projectId,
        title: 'cr-list 变更',
        description: '范围调整',
        targets: [{ targetType: 'task', targetId: task.id }],
      });
    expect(created.status).toBe(201);

    const list = await request(app)
      .get('/api/v1/change-requests')
      .query({ projectId, status: 'created' })
      .set(DEV_AUTH);
    expect(list.status).toBe(200);
    expect(list.body.items.some((c: { id: string }) => c.id === created.body.id)).toBe(true);

    const detail = await request(app).get(`/api/v1/change-requests/${created.body.id}`).set(DEV_AUTH);
    expect(detail.status).toBe(200);
    expect(detail.body.targets).toEqual([
      expect.objectContaining({ targetType: 'task', targetId: task.id }),
    ]);
  });

  it('目标不属于该项目 → 404', async () => {
    const res = await request(app)
      .post('/api/v1/change-requests')
      .set(DEV_AUTH)
      .send({
        projectId,
        title: '非法目标',
        description: 'x',
        targets: [{ targetType: 'task', targetId: '00000000-0000-4000-8000-000000000000' }],
      });
    expect(res.status).toBe(404);
  });
});
