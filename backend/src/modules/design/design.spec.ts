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
  await approveRequirement(app, reviewer, requirement.id);
  const feature = await createFeature(app, projectId, [requirement.id], `${title}-功能点`);
  return { requirement, feature };
}

describe('设计文档：评审链路与上游状态推导', () => {
  it('需求分析批准失效后不能越级创建设计，重新批准后才可继续', async () => {
    const requirement = await createRequirement(app, projectId, '阶段门禁-需求');
    await approveRequirement(app, reviewer, requirement.id);
    const feature = await createFeature(app, projectId, [requirement.id], '阶段门禁-功能点');

    await getPool().query(`UPDATE requirements SET status = 'changes_requested' WHERE id = $1`, [requirement.id]);
    const revised = await request(app)
      .patch(`/api/v1/requirements/${requirement.id}`)
      .set(DEV_AUTH)
      .send({ expectedVersion: requirement.version, summary: '补充分析边界' });
    expect(revised.status).toBe(200);

    const blocked = await request(app).post('/api/v1/design-docs').set(DEV_AUTH).send({
      projectId,
      title: '不应创建的设计',
      featureIds: [feature.id],
      markdown: '# blocked',
    });
    expect(blocked.status).toBe(409);
    expect(blocked.body.code).toBe('WORKFLOW_STAGE_GATE_BLOCKED');
    expect(blocked.body.details).toEqual(expect.objectContaining({
      featureIds: [feature.id],
      requirementIds: [requirement.id],
      blockedRequirementIds: [requirement.id],
    }));

    await approveRequirement(app, reviewer, requirement.id);
    const design = await createDesignDoc(app, projectId, [feature.id], '门禁通过后的设计');
    expect(design.status).toBe('draft');
  });

  it('创建 → submit-review 绑定 Revision → 统一评审批准；freeze 不产生新 Revision', async () => {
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
    expect(submitted.body.reviewRound).toEqual(expect.objectContaining({
      targetType: 'design_doc', targetId: design.id, revisionNumber: 1, status: 'open',
    }));
    f = await request(app).get(`/api/v1/features/${feature.id}`).set(DEV_AUTH);
    expect(f.body.status).toBe('design_reviewing');

    const approved = await request(app)
      .post('/api/v1/reviews')
      .set(reviewer.auth)
      .send({ reviewRoundId: submitted.body.reviewRound.id, status: 'approved' });
    expect(approved.status).toBe(201);
    const designAfter = await request(app).get(`/api/v1/design-docs/${design.id}`).set(DEV_AUTH);
    expect(designAfter.body.status).toBe('approved');
    f = await request(app).get(`/api/v1/features/${feature.id}`).set(DEV_AUTH);
    expect(f.body.status).toBe('design_approved');
    r = await request(app).get(`/api/v1/requirements/${requirement.id}`).set(DEV_AUTH);
    expect(r.body.status).toBe('ready_for_design'); // 设计已全部定稿、任务未建

    const frozen = await request(app).post(`/api/v1/design-docs/${design.id}/freeze`).set(DEV_AUTH);
    expect(frozen.status).toBe(200);
    expect(frozen.body.status).toBe('frozen');
    expect(frozen.body.version).toBe(1);
  });

  it('自评审 approve 返回 403 SELF_REVIEW_FORBIDDEN', async () => {
    const { feature } = await readyFeature('自评审');
    const design = await createDesignDoc(app, projectId, [feature.id], '自评审设计');
    const submitted = await request(app).post(`/api/v1/design-docs/${design.id}/submit-review`).set(DEV_AUTH);
    const res = await request(app)
      .post('/api/v1/reviews')
      .set(DEV_AUTH)
      .send({ reviewRoundId: submitted.body.reviewRound.id, status: 'approved' });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('SELF_REVIEW_FORBIDDEN');
  });

  it('direct approve 已删除；评审中 PATCH → 409', async () => {
    const { feature } = await readyFeature('非法转移');
    const design = await createDesignDoc(app, projectId, [feature.id], '非法转移设计');
    const res = await request(app).post(`/api/v1/design-docs/${design.id}/approve`).set(reviewer.auth);
    expect(res.status).toBe(404);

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
      .send({ expectedVersion: 1, title: '版本设计 v2', summary: '完整快照', markdown: '# v2' });
    expect(ok.status).toBe(200);
    expect(ok.body.version).toBe(2);
    const revision = (
      await getPool().query(
        `SELECT title_snapshot, summary_snapshot, content_hash
           FROM design_versions WHERE design_doc_id = $1 AND version = 2`,
        [design.id],
      )
    ).rows[0];
    expect(revision).toEqual(expect.objectContaining({
      title_snapshot: '版本设计 v2', summary_snapshot: '完整快照',
    }));
    expect(revision.content_hash).toMatch(/^sha256:[0-9a-f]{64}$/);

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
