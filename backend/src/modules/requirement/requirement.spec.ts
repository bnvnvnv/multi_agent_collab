import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createTestApp, destroyTestApp, DEV_AUTH, seedIds } from '../../test/setup.js';
import { registerMember, createRequirement, type Actor } from '../../test/helpers.js';

let app: Express;
let projectId: string;
let repositoryId: string;
let reviewer: Actor;

beforeAll(async () => {
  app = await createTestApp();
  const seed = await seedIds();
  projectId = seed.projectId;
  repositoryId = seed.repositoryId;
  reviewer = await registerMember(app, projectId, 'req-reviewer');
});
afterAll(destroyTestApp);

describe('需求：CRUD、版本与评审链路', () => {
  it('创建 → 列表 → 详情（含仓库关联）', async () => {
    const created = await request(app)
      .post('/api/v1/requirements')
      .set(DEV_AUTH)
      .send({ projectId, title: '优惠券支付', markdown: '# 优惠券支付', repositoryIds: [repositoryId] });
    expect(created.status).toBe(201);
    expect(created.body.status).toBe('draft');
    expect(created.body.version).toBe(1);

    const list = await request(app).get('/api/v1/requirements').query({ projectId }).set(DEV_AUTH);
    expect(list.status).toBe(200);
    expect(list.body.items.some((r: { id: string }) => r.id === created.body.id)).toBe(true);

    const detail = await request(app).get(`/api/v1/requirements/${created.body.id}`).set(DEV_AUTH);
    expect(detail.status).toBe(200);
    expect(detail.body.repositoryIds).toEqual([repositoryId]);
  });

  it('PATCH 乐观锁：版本+1 写版本表，错误 expectedVersion 返回 409 VERSION_CONFLICT', async () => {
    const r = await createRequirement(app, projectId, '需版本管理的需求');
    const ok = await request(app)
      .patch(`/api/v1/requirements/${r.id}`)
      .set(DEV_AUTH)
      .send({ expectedVersion: 1, markdown: '# v2 内容', repositoryIds: [] });
    expect(ok.status).toBe(200);
    expect(ok.body.version).toBe(2);
    expect(ok.body.repositoryIds).toEqual([]);

    const stale = await request(app)
      .patch(`/api/v1/requirements/${r.id}`)
      .set(DEV_AUTH)
      .send({ expectedVersion: 1, markdown: '# 并发写' });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('VERSION_CONFLICT');
  });

  it('analysis stage submit-review 创建 Revision 评审轮次；评论不闭轮，批准后推进状态；自评审 403', async () => {
    const r = await createRequirement(app, projectId, '待评审需求');
    const submitted = await request(app)
      .post(`/api/v1/requirements/${r.id}/stages/analysis/submit-review`)
      .set(DEV_AUTH)
      .send({});
    expect(submitted.status).toBe(201);
    expect(submitted.body).toMatchObject({ scopeType: 'requirement', scopeId: r.id, stage: 'analysis' });
    expect(submitted.body.reviewRound).toEqual(expect.objectContaining({
      targetType: 'requirement',
      targetId: r.id,
      targetStage: null,
      revisionNumber: 1,
      roundNumber: 1,
      status: 'open',
    }));

    const current = await request(app)
      .get('/api/v1/review-rounds/current')
      .query({ targetType: 'requirement', targetId: r.id })
      .set(DEV_AUTH);
    expect(current.status).toBe(200);
    expect(current.body.id).toBe(submitted.body.reviewRound.id);

    const selfApprove = await request(app)
      .post('/api/v1/reviews')
      .set(DEV_AUTH)
      .send({ reviewRoundId: submitted.body.reviewRound.id, status: 'approved' });
    expect(selfApprove.status).toBe(403);
    expect(selfApprove.body.code).toBe('SELF_REVIEW_FORBIDDEN');

    const commented = await request(app)
      .post('/api/v1/reviews')
      .set(reviewer.auth)
      .send({ reviewRoundId: submitted.body.reviewRound.id, status: 'commented', comments: '补充建议' });
    expect(commented.status).toBe(201);
    expect(commented.body.reviewRound.status).toBe('open');

    const approved = await request(app)
      .post('/api/v1/reviews')
      .set(reviewer.auth)
      .send({ reviewRoundId: submitted.body.reviewRound.id, status: 'approved' });
    expect(approved.status).toBe(201);
    expect(approved.body.reviewRound.status).toBe('approved');
    const after = await request(app).get(`/api/v1/requirements/${r.id}`).set(DEV_AUTH);
    expect(after.body.status).toBe('ready_for_design');

    const noCurrent = await request(app)
      .get('/api/v1/review-rounds/current')
      .query({ targetType: 'requirement', targetId: r.id })
      .set(DEV_AUTH);
    expect(noCurrent.status).toBe(409);
  });

  it('已删除不绑定阶段执行占用的旧 Requirement submit-review 路由', async () => {
    const r = await createRequirement(app, projectId, '旧评审入口不可用');
    const res = await request(app).post(`/api/v1/requirements/${r.id}/submit-review`).set(DEV_AUTH);
    expect(res.status).toBe(404);
  });

  it('已删除绕过评审轮次的 direct approve 路由', async () => {
    const r = await createRequirement(app, projectId, '未提交的需求');
    const res = await request(app).post(`/api/v1/requirements/${r.id}/approve`).set(reviewer.auth);
    expect(res.status).toBe(404);
  });

  it('DELETE 软删后列表与详情不可见', async () => {
    const r = await createRequirement(app, projectId, '将被删除的需求');
    const removed = await request(app).delete(`/api/v1/requirements/${r.id}`).set(DEV_AUTH);
    expect(removed.status).toBe(200);
    expect(removed.body.deleted).toBe(true);

    const detail = await request(app).get(`/api/v1/requirements/${r.id}`).set(DEV_AUTH);
    expect(detail.status).toBe(404);
    const list = await request(app).get('/api/v1/requirements').query({ projectId }).set(DEV_AUTH);
    expect(list.body.items.some((x: { id: string }) => x.id === r.id)).toBe(false);
  });

  it('非项目成员写需求返回 403', async () => {
    const outsider = await request(app).post('/api/v1/accounts').send({ displayName: 'req-outsider' });
    const res = await request(app)
      .post('/api/v1/requirements')
      .set('Authorization', `Bearer ${outsider.body.apiKey.rawKey}`)
      .send({ projectId, title: '越权需求', markdown: '# x' });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('FORBIDDEN');
  });
});
