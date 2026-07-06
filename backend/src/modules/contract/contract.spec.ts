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
  const feature = await createFeature(app, projectId, [requirement.id], `${title}-功能点`);
  await approveRequirement(app, reviewer, requirement.id);
  const design = await createDesignDoc(app, projectId, [feature.id], `${title}-设计`);
  return { requirement, feature, design };
}

describe('契约：五种类型、随设计通过、freeze', () => {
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

  it('设计 approve 级联契约 approved → freeze 成功并写版本快照', async () => {
    const { design } = await prepareDesign('冻结链路');
    const contract = await createContract(app, projectId, design.id, '支付接口契约');
    await request(app).post(`/api/v1/design-docs/${design.id}/submit-review`).set(DEV_AUTH);
    await request(app).post(`/api/v1/design-docs/${design.id}/approve`).set(reviewer.auth);

    const approved = await request(app).get(`/api/v1/contracts/${contract.id}`).set(DEV_AUTH);
    expect(approved.body.status).toBe('approved');

    const frozen = await request(app).post(`/api/v1/contracts/${contract.id}/freeze`).set(DEV_AUTH);
    expect(frozen.status).toBe(200);
    expect(frozen.body.status).toBe('frozen');
    expect(frozen.body.version).toBe(2);

    // 重复 freeze → INVALID_STATE
    const again = await request(app).post(`/api/v1/contracts/${contract.id}/freeze`).set(DEV_AUTH);
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('INVALID_STATE');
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
