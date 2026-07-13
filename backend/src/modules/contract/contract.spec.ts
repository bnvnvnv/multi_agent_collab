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
  createContract,
  type Actor,
} from '../../test/helpers.js';

let app: Express;
let projectId: string;
let reviewer: Actor;

beforeAll(async () => {
  app = await createTestApp();
  projectId = (await seedIds()).projectId;
  reviewer = await registerMember(app, projectId, 'contract-reviewer');
});
afterAll(destroyTestApp);

/** 准备一个挂在功能点上的设计文档。 */
async function prepareDesign(title: string) {
  const requirement = await createRequirement(app, projectId, `${title}-需求`);
  await approveRequirement(app, reviewer, requirement.id);
  const feature = await createFeature(app, projectId, [requirement.id], `${title}-功能点`);
  const design = await createDesignDoc(app, projectId, [feature.id], `${title}-设计`);
  return { requirement, feature, design };
}

describe('契约：独立评审、不可变 Revision 与 Baseline freeze', () => {
  it('需求分析批准失效后阻止关联 Contract 的创建、修改、提交和冻结', async () => {
    const { requirement, design } = await prepareDesign('契约阶段门禁');
    const existing = await createContract(app, projectId, design.id, '失效前契约');
    await getPool().query(
      `WITH current_requirement AS (
         SELECT * FROM requirements WHERE id = $1
       ), revision AS (
         INSERT INTO requirement_versions
           (requirement_id, version, title, summary, markdown_snapshot, structured_json_snapshot,
            change_summary, created_by_account_id, created_by_api_key_id, created_by_agent_id)
         SELECT id, 2, title, '需求分析发生变化', markdown, structured_json,
                '测试 Contract 前序批准失效', created_by_account_id, created_by_api_key_id, created_by_agent_id
           FROM current_requirement
       )
       UPDATE requirements SET version = 2, summary = '需求分析发生变化', status = 'draft', updated_at = now()
        WHERE id = $1`,
      [requirement.id],
    );

    const createBlocked = await request(app).post('/api/v1/contracts').set(DEV_AUTH).send({
      projectId,
      designDocId: design.id,
      contractType: 'api',
      name: '不应创建的契约',
      schemaJson: {},
    });
    expect(createBlocked.status).toBe(409);
    expect(createBlocked.body.code).toBe('WORKFLOW_STAGE_GATE_BLOCKED');

    const patchBlocked = await request(app)
      .patch(`/api/v1/contracts/${existing.id}`)
      .set(DEV_AUTH)
      .send({ expectedVersion: existing.version, markdown: '# blocked' });
    expect(patchBlocked.status).toBe(409);
    expect(patchBlocked.body.code).toBe('WORKFLOW_STAGE_GATE_BLOCKED');

    const submitBlocked = await request(app)
      .post(`/api/v1/contracts/${existing.id}/submit-review`)
      .set(DEV_AUTH);
    expect(submitBlocked.status).toBe(409);
    expect(submitBlocked.body.code).toBe('WORKFLOW_STAGE_GATE_BLOCKED');

    await getPool().query(`UPDATE contracts SET status = 'approved' WHERE id = $1`, [existing.id]);
    const freezeBlocked = await request(app)
      .post(`/api/v1/contracts/${existing.id}/freeze`)
      .set(DEV_AUTH);
    expect(freezeBlocked.status).toBe(409);
    expect(freezeBlocked.body.code).toBe('WORKFLOW_STAGE_GATE_BLOCKED');
    expect(freezeBlocked.body.details).toMatchObject({
      featureIds: [expect.any(String)],
      requirementIds: [requirement.id],
      blockedRequirementIds: [requirement.id],
    });
  });

  it('五种 contractType 均可创建，非法类型 400', async () => {
    const { design } = await prepareDesign('五类');
    for (const contractType of ['api', 'data', 'page', 'job', 'integration']) {
      const res = await request(app)
        .post('/api/v1/contracts')
        .set(DEV_AUTH)
        .send({ projectId, designDocId: design.id, contractType, name: `${contractType}-契约`, schemaJson: {} });
      expect(res.status).toBe(201);
      expect(res.body.status).toBe('draft');
      expect(res.body.contractType).toBe(contractType);
    }
    const bad = await request(app)
      .post('/api/v1/contracts')
      .set(DEV_AUTH)
      .send({ projectId, designDocId: design.id, contractType: 'grpc', name: 'x', schemaJson: {} });
    expect(bad.status).toBe(400);
  });

  it('draft 契约直接 freeze → 409 INVALID_STATE（仅 approved 可冻结）', async () => {
    const { design } = await prepareDesign('冻结前置');
    const contract = await createContract(app, projectId, design.id, '未通过契约');
    const res = await request(app).post(`/api/v1/contracts/${contract.id}/freeze`).set(DEV_AUTH);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('INVALID_STATE');
    expect(res.body.message).toContain('draft');
  });

  it('设计批准不级联契约；契约独立评审后 freeze 当前 Revision 为 Baseline', async () => {
    const { design } = await prepareDesign('冻结链路');
    const contract = await createContract(app, projectId, design.id, '支付接口契约');
    const designSubmitted = await request(app)
      .post(`/api/v1/design-docs/${design.id}/submit-review`)
      .set(DEV_AUTH);
    await request(app)
      .post('/api/v1/reviews')
      .set(reviewer.auth)
      .send({ reviewRoundId: designSubmitted.body.reviewRound.id, status: 'approved' });

    const afterDesignReview = await request(app).get(`/api/v1/contracts/${contract.id}`).set(DEV_AUTH);
    expect(afterDesignReview.body.status).toBe('draft');

    const submitted = await request(app).post(`/api/v1/contracts/${contract.id}/submit-review`).set(DEV_AUTH);
    expect(submitted.status).toBe(200);
    expect(submitted.body.reviewRound).toEqual(expect.objectContaining({
      targetType: 'contract', targetId: contract.id, revisionNumber: 1, status: 'open',
    }));
    const reviewed = await request(app)
      .post('/api/v1/reviews')
      .set(reviewer.auth)
      .send({ reviewRoundId: submitted.body.reviewRound.id, status: 'approved' });
    expect(reviewed.status).toBe(201);
    const approved = await request(app).get(`/api/v1/contracts/${contract.id}`).set(DEV_AUTH);
    expect(approved.body.status).toBe('approved');

    const frozen = await request(app).post(`/api/v1/contracts/${contract.id}/freeze`).set(DEV_AUTH);
    expect(frozen.status).toBe(200);
    expect(frozen.body.status).toBe('frozen');
    expect(frozen.body.version).toBe(1);
    expect(frozen.body.activeBaselineId).toBe(frozen.body.baseline.id);
    expect(frozen.body.baseline).toEqual(expect.objectContaining({
      contractId: contract.id, baselineNumber: 1, status: 'active',
    }));
    expect(frozen.body.baseline.contentHash).toMatch(/^sha256:[0-9a-f]{64}$/);

    const revision = await getPool().query(
      `SELECT id, content_hash FROM contract_versions WHERE contract_id = $1 AND version = 1`,
      [contract.id],
    );
    expect(frozen.body.baseline.contractVersionId).toBe(revision.rows[0].id);
    expect(frozen.body.baseline.contentHash).toBe(revision.rows[0].content_hash);

    const baselineDetail = await request(app)
      .get(`/api/v1/contract-baselines/${frozen.body.baseline.id}`)
      .set(DEV_AUTH);
    expect(baselineDetail.status).toBe(200);
    expect(baselineDetail.body).toEqual(frozen.body.baseline);

    const missingBaseline = await request(app)
      .get('/api/v1/contract-baselines/00000000-0000-0000-0000-000000000000')
      .set(DEV_AUTH);
    expect(missingBaseline.status).toBe(404);

    // 重复 freeze → INVALID_STATE
    const again = await request(app).post(`/api/v1/contracts/${contract.id}/freeze`).set(DEV_AUTH);
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('INVALID_STATE');
  });

  it('重新冻结新 Revision 时旧 active Baseline 原子 supersede，且 Revision 包含可编辑元数据', async () => {
    const { design } = await prepareDesign('基线换版');
    const contract = await createContract(app, projectId, design.id, '基线 v1');
    const firstSubmitted = await request(app).post(`/api/v1/contracts/${contract.id}/submit-review`).set(DEV_AUTH);
    await request(app)
      .post('/api/v1/reviews')
      .set(reviewer.auth)
      .send({ reviewRoundId: firstSubmitted.body.reviewRound.id, status: 'approved' });
    const firstFrozen = await request(app).post(`/api/v1/contracts/${contract.id}/freeze`).set(DEV_AUTH);
    expect(firstFrozen.status).toBe(200);

    // Isolate refreeze semantics while retaining the prior active baseline.
    await getPool().query(`UPDATE contracts SET status = 'change_pending' WHERE id = $1`, [contract.id]);
    const patched = await request(app)
      .patch(`/api/v1/contracts/${contract.id}`)
      .set(DEV_AUTH)
      .send({ expectedVersion: 1, name: '基线 v2', markdown: '# v2' });
    expect(patched.status).toBe(200);
    expect(patched.body.version).toBe(2);
    const revision = (
      await getPool().query(
        `SELECT name_snapshot, contract_type_snapshot, design_doc_id_snapshot, content_hash
           FROM contract_versions WHERE contract_id = $1 AND version = 2`,
        [contract.id],
      )
    ).rows[0];
    expect(revision).toEqual(expect.objectContaining({
      name_snapshot: '基线 v2',
      contract_type_snapshot: 'api',
      design_doc_id_snapshot: design.id,
    }));
    expect(revision.content_hash).toMatch(/^sha256:[0-9a-f]{64}$/);

    const secondSubmitted = await request(app).post(`/api/v1/contracts/${contract.id}/submit-review`).set(DEV_AUTH);
    await request(app)
      .post('/api/v1/reviews')
      .set(reviewer.auth)
      .send({ reviewRoundId: secondSubmitted.body.reviewRound.id, status: 'approved' });
    const secondFrozen = await request(app).post(`/api/v1/contracts/${contract.id}/freeze`).set(DEV_AUTH);
    expect(secondFrozen.status).toBe(200);
    expect(secondFrozen.body.version).toBe(2);
    expect(secondFrozen.body.baseline.baselineNumber).toBe(2);

    const baselines = await getPool().query(
      `SELECT id, status FROM contract_baselines WHERE contract_id = $1 ORDER BY baseline_number`,
      [contract.id],
    );
    expect(baselines.rows).toEqual([
      { id: firstFrozen.body.baseline.id, status: 'superseded' },
      { id: secondFrozen.body.baseline.id, status: 'active' },
    ]);
  });

  it('direct approve 路由已删除', async () => {
    const { design } = await prepareDesign('旧批准端点');
    const contract = await createContract(app, projectId, design.id, '旧批准端点契约');
    const res = await request(app).post(`/api/v1/contracts/${contract.id}/approve`).set(reviewer.auth);
    expect(res.status).toBe(404);
  });

  it('列表支持 contractType / designDocId / status 过滤', async () => {
    const { design } = await prepareDesign('过滤');
    await createContract(app, projectId, design.id, '过滤契约');
    const list = await request(app)
      .get('/api/v1/contracts')
      .query({ projectId, designDocId: design.id, contractType: 'api', status: 'draft' })
      .set(DEV_AUTH);
    expect(list.status).toBe(200);
    expect(list.body.total).toBe(1);
  });

  it('非项目成员创建契约返回 403', async () => {
    const { design } = await prepareDesign('越权');
    const outsider = await request(app).post('/api/v1/accounts').send({ displayName: 'contract-outsider' });
    const res = await request(app)
      .post('/api/v1/contracts')
      .set('Authorization', `Bearer ${outsider.body.apiKey.rawKey}`)
      .send({ projectId, designDocId: design.id, contractType: 'api', name: '越权契约', schemaJson: {} });
    expect(res.status).toBe(403);
  });
});
