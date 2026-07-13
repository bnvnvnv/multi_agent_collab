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
  it('需求分析未批准时禁止提前派生功能点', async () => {
    const requirement = await createRequirement(app, projectId, '需求-功能点联动');
    const blocked = await request(app).post('/api/v1/features').set(DEV_AUTH).send({
      projectId,
      title: '下单功能',
      requirementIds: [requirement.id],
    });
    expect(blocked.status).toBe(409);
    expect(blocked.body.code).toBe('REQUIREMENT_ANALYSIS_NOT_APPROVED');
    expect(blocked.body.details.requirements).toEqual([{ id: requirement.id, status: 'draft' }]);
  });

  it('挂在已 ready_for_design 需求下创建 → 直接 ready_for_design', async () => {
    const requirement = await createRequirement(app, projectId, '已评审需求');
    await approveRequirement(app, reviewer, requirement.id);
    const feature = await createFeature(app, projectId, [requirement.id], '后建功能点');
    expect(feature.status).toBe('ready_for_design');
  });

  it('列表支持 requirementId 过滤与分页', async () => {
    const requirement = await createRequirement(app, projectId, '过滤用需求');
    await approveRequirement(app, reviewer, requirement.id);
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
    await approveRequirement(app, reviewer, requirement.id);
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

  it('需求分析批准失效后禁止继续修改功能点', async () => {
    const requirement = await createRequirement(app, projectId, '功能点前序失效需求');
    await approveRequirement(app, reviewer, requirement.id);
    const feature = await createFeature(app, projectId, [requirement.id], '前序门禁功能点');
    await getPool().query(
      `WITH current_requirement AS (
         SELECT * FROM requirements WHERE id = $1
       ), revision AS (
         INSERT INTO requirement_versions
           (requirement_id, version, title, summary, markdown_snapshot, structured_json_snapshot,
            change_summary, created_by_account_id, created_by_api_key_id, created_by_agent_id)
         SELECT id, 2, title, '需求分析发生变化', markdown, structured_json,
                '测试前序批准失效', created_by_account_id, created_by_api_key_id, created_by_agent_id
           FROM current_requirement
       )
       UPDATE requirements SET version = 2, summary = '需求分析发生变化', status = 'draft', updated_at = now()
        WHERE id = $1`,
      [requirement.id],
    );

    const blocked = await request(app)
      .patch(`/api/v1/features/${feature.id}`)
      .set(DEV_AUTH)
      .send({ expectedVersion: feature.version, summary: '不应越级修改' });
    expect(blocked.status).toBe(409);
    expect(blocked.body.code).toBe('WORKFLOW_STAGE_GATE_BLOCKED');
    expect(blocked.body.details.blockedRequirementIds).toEqual([requirement.id]);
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
