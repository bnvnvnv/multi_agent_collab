import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createTestApp, destroyTestApp, DEV_AUTH, seedIds } from '../../test/setup.js';
import {
  registerMember,
  createRequirement,
  approveRequirement,
  createFeature,
  createDesignDoc,
  type Actor,
} from '../../test/helpers.js';

let app: Express;
let projectId: string;
let reviewer: Actor;

beforeAll(async () => {
  app = await createTestApp();
  projectId = (await seedIds()).projectId;
  reviewer = await registerMember(app, projectId, 'design-reviewer');
});
afterAll(destroyTestApp);

/** 准备一个 ready_for_design 的功能点。 */
async function readyFeature(title: string) {
  const requirement = await createRequirement(app, projectId, `${title}-需求`);
  const feature = await createFeature(app, projectId, [requirement.id], `${title}-功能点`);
  await approveRequirement(app, reviewer, requirement.id);
  return { requirement, feature };
}

describe('设计文档：评审链路与上游状态推导', () => {
  it('创建 → 功能点 designing / 需求 designing；submit → design_reviewing；approve → design_approved', async () => {
    const { requirement, feature } = await readyFeature('链路');
    const design = await createDesignDoc(app, projectId, [feature.id], '支付设计');
    expect(design.status).toBe('draft');

    let f = await request(app).get(`/api/v1/features/${feature.id}`).set(DEV_AUTH);
    expect(f.body.status).toBe('designing');
    let r = await request(app).get(`/api/v1/requirements/${requirement.id}`).set(DEV_AUTH);
    expect(r.body.status).toBe('designing');

    const submitted = await request(app).post(`/api/v1/design-docs/${design.id}/submit-review`).set(DEV_AUTH);
    expect(submitted.status).toBe(200);
    expect(submitted.body.status).toBe('submitted_for_review');
    f = await request(app).get(`/api/v1/features/${feature.id}`).set(DEV_AUTH);
    expect(f.body.status).toBe('design_reviewing');

    const approved = await request(app).post(`/api/v1/design-docs/${design.id}/approve`).set(reviewer.auth);
    expect(approved.status).toBe(200);
    expect(approved.body.status).toBe('approved');
    f = await request(app).get(`/api/v1/features/${feature.id}`).set(DEV_AUTH);
    expect(f.body.status).toBe('design_approved');
    r = await request(app).get(`/api/v1/requirements/${requirement.id}`).set(DEV_AUTH);
    expect(r.body.status).toBe('ready_for_design'); // 设计已全部定稿、任务未建
  });

  it('自评审 approve 返回 403 SELF_REVIEW_FORBIDDEN', async () => {
    const { feature } = await readyFeature('自评审');
    const design = await createDesignDoc(app, projectId, [feature.id], '自评审设计');
    await request(app).post(`/api/v1/design-docs/${design.id}/submit-review`).set(DEV_AUTH);
    const res = await request(app).post(`/api/v1/design-docs/${design.id}/approve`).set(DEV_AUTH);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('SELF_REVIEW_FORBIDDEN');
  });

  it('draft 直接 approve → 409 INVALID_STATE；评审中 PATCH → 409', async () => {
    const { feature } = await readyFeature('非法转移');
    const design = await createDesignDoc(app, projectId, [feature.id], '非法转移设计');
    const res = await request(app).post(`/api/v1/design-docs/${design.id}/approve`).set(reviewer.auth);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('INVALID_STATE');

    await request(app).post(`/api/v1/design-docs/${design.id}/submit-review`).set(DEV_AUTH);
    const patch = await request(app)
      .patch(`/api/v1/design-docs/${design.id}`)
      .set(DEV_AUTH)
      .send({ expectedVersion: 1, markdown: '# 评审中偷改' });
    expect(patch.status).toBe(409);
    expect(patch.body.code).toBe('INVALID_STATE');
  });

  it('PATCH 乐观锁冲突返回 409 VERSION_CONFLICT，成功则版本+1', async () => {
    const { feature } = await readyFeature('版本');
    const design = await createDesignDoc(app, projectId, [feature.id], '版本设计');
    const ok = await request(app)
      .patch(`/api/v1/design-docs/${design.id}`)
      .set(DEV_AUTH)
      .send({ expectedVersion: 1, markdown: '# v2' });
    expect(ok.status).toBe(200);
    expect(ok.body.version).toBe(2);

    const stale = await request(app)
      .patch(`/api/v1/design-docs/${design.id}`)
      .set(DEV_AUTH)
      .send({ expectedVersion: 1, markdown: '# 并发' });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('VERSION_CONFLICT');
  });

  it('列表支持 featureId / status 过滤', async () => {
    const { feature } = await readyFeature('过滤');
    await createDesignDoc(app, projectId, [feature.id], '过滤设计');
    const list = await request(app)
      .get('/api/v1/design-docs')
      .query({ projectId, featureId: feature.id, status: 'draft' })
      .set(DEV_AUTH);
    expect(list.status).toBe(200);
    expect(list.body.total).toBe(1);
  });
});
