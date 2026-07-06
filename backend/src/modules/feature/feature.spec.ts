import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createTestApp, destroyTestApp, DEV_AUTH, seedIds } from '../../test/setup.js';
import {
  registerMember,
  createRequirement,
  approveRequirement,
  createFeature,
  type Actor,
} from '../../test/helpers.js';

let app: Express;
let projectId: string;
let reviewer: Actor;

beforeAll(async () => {
  app = await createTestApp();
  projectId = (await seedIds()).projectId;
  reviewer = await registerMember(app, projectId, 'feat-reviewer');
});
afterAll(destroyTestApp);

describe('功能点：创建、列表、更新与状态联动', () => {
  it('挂在 draft 需求下创建 → draft；需求 approve 后级联 ready_for_design', async () => {
    const requirement = await createRequirement(app, projectId, '需求-功能点联动');
    const feature = await createFeature(app, projectId, [requirement.id], '下单功能');
    expect(feature.status).toBe('draft');

    await approveRequirement(app, reviewer, requirement.id);
    const after = await request(app).get(`/api/v1/features/${feature.id}`).set(DEV_AUTH);
    expect(after.status).toBe(200);
    expect(after.body.status).toBe('ready_for_design');
    expect(after.body.requirementIds).toEqual([requirement.id]);
  });

  it('挂在已 ready_for_design 需求下创建 → 直接 ready_for_design', async () => {
    const requirement = await createRequirement(app, projectId, '已评审需求');
    await approveRequirement(app, reviewer, requirement.id);
    const feature = await createFeature(app, projectId, [requirement.id], '后建功能点');
    expect(feature.status).toBe('ready_for_design');
  });

  it('列表支持 requirementId 过滤与分页', async () => {
    const requirement = await createRequirement(app, projectId, '过滤用需求');
    await createFeature(app, projectId, [requirement.id], '过滤功能点1');
    await createFeature(app, projectId, [requirement.id], '过滤功能点2');
    const list = await request(app)
      .get('/api/v1/features')
      .query({ projectId, requirementId: requirement.id, page: 1, pageSize: 1 })
      .set(DEV_AUTH);
    expect(list.status).toBe(200);
    expect(list.body.total).toBe(2);
    expect(list.body.items.length).toBe(1);
  });

  it('PATCH 乐观锁：正确版本成功、过期版本 409 VERSION_CONFLICT', async () => {
    const requirement = await createRequirement(app, projectId, '功能点版本需求');
    const feature = await createFeature(app, projectId, [requirement.id], '版本功能点');
    const ok = await request(app)
      .patch(`/api/v1/features/${feature.id}`)
      .set(DEV_AUTH)
      .send({ expectedVersion: 1, summary: '补充说明' });
    expect(ok.status).toBe(200);
    expect(ok.body.version).toBe(2);

    const stale = await request(app)
      .patch(`/api/v1/features/${feature.id}`)
      .set(DEV_AUTH)
      .send({ expectedVersion: 1, summary: '并发写' });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('VERSION_CONFLICT');
  });

  it('创建功能点必须挂需求；跨项目需求返回 404', async () => {
    const missing = await request(app)
      .post('/api/v1/features')
      .set(DEV_AUTH)
      .send({ projectId, title: '无需求功能点', requirementIds: [] });
    expect(missing.status).toBe(400);
    expect(missing.body.code).toBe('VALIDATION_ERROR');

    const fake = await request(app)
      .post('/api/v1/features')
      .set(DEV_AUTH)
      .send({ projectId, title: '幽灵需求功能点', requirementIds: ['00000000-0000-0000-0000-000000000001'] });
    expect(fake.status).toBe(404);
  });

  it('非项目成员读取功能点列表返回 403', async () => {
    const outsider = await request(app).post('/api/v1/accounts').send({ displayName: 'feat-outsider' });
    const res = await request(app)
      .get('/api/v1/features')
      .query({ projectId })
      .set('Authorization', `Bearer ${outsider.body.apiKey.rawKey}`);
    expect(res.status).toBe(403);
  });
});
