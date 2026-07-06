import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createTestApp, destroyTestApp, DEV_AUTH, seedIds } from '../../test/setup.js';
import { registerMember, type Actor } from '../../test/helpers.js';

let app: Express;
let projectId: string;
let verifier: Actor;

beforeAll(async () => {
  app = await createTestApp();
  projectId = (await seedIds()).projectId;
  verifier = await registerMember(app, projectId, 'issue-verifier');
});
afterAll(destroyTestApp);

async function createIssue(overrides: Record<string, unknown> = {}) {
  const res = await request(app)
    .post('/api/v1/issues')
    .set(DEV_AUTH)
    .send({ projectId, title: '手工 Issue', severity: 'medium', ...overrides });
  expect(res.status).toBe(201);
  return res.body;
}

describe('Issue：创建 / 列表 / 状态机', () => {
  it('创建 → 201 open；列表按 severity/status 过滤；GET 详情含 links', async () => {
    const issue = await createIssue({ title: '过滤用例', severity: 'critical' });
    expect(issue.status).toBe('open');
    expect(issue.sourceType).toBe('manual');

    const list = await request(app)
      .get('/api/v1/issues')
      .query({ projectId, severity: 'critical', status: 'open' })
      .set(DEV_AUTH);
    expect(list.status).toBe(200);
    expect(list.body.items.some((i: { id: string }) => i.id === issue.id)).toBe(true);

    const detail = await request(app).get(`/api/v1/issues/${issue.id}`).set(DEV_AUTH);
    expect(detail.status).toBe(200);
    expect(detail.body.links).toEqual([]);
  });

  it('resolve（缺 resolution → 400）→ resolved；resolve 人自验证 → 403；他人验证 passed → 自动 closed', async () => {
    const issue = await createIssue({ title: '修复验证链路' });
    const missing = await request(app).post(`/api/v1/issues/${issue.id}/resolve`).set(DEV_AUTH).send({});
    expect(missing.status).toBe(400);

    const resolved = await request(app)
      .post(`/api/v1/issues/${issue.id}/resolve`)
      .set(DEV_AUTH)
      .send({ resolution: '修正空指针' });
    expect(resolved.status).toBe(200);
    expect(resolved.body.status).toBe('resolved');
    expect(resolved.body.metadata.resolution).toBe('修正空指针');

    const self = await request(app).post(`/api/v1/issues/${issue.id}/verify`).set(DEV_AUTH).send({ passed: true });
    expect(self.status).toBe(403);
    expect(self.body.code).toBe('SELF_REVIEW_FORBIDDEN');

    const verified = await request(app)
      .post(`/api/v1/issues/${issue.id}/verify`)
      .set(verifier.auth)
      .send({ passed: true, note: '复测通过' });
    expect(verified.status).toBe(200);
    expect(verified.body.status).toBe('closed');
    expect(verified.body.closedAt).toBeTruthy();
  });

  it('验证不通过 → 置回 open，可重新 resolve', async () => {
    const issue = await createIssue({ title: '验证不通过回流' });
    await request(app).post(`/api/v1/issues/${issue.id}/resolve`).set(DEV_AUTH).send({ resolution: '试修' });
    const failed = await request(app)
      .post(`/api/v1/issues/${issue.id}/verify`)
      .set(verifier.auth)
      .send({ passed: false, note: '仍复现' });
    expect(failed.status).toBe(200);
    expect(failed.body.status).toBe('open');
  });

  it('open 直接 close（无 reason）→ 409；带 reason=wont_fix → 200 wont_fix', async () => {
    const issue = await createIssue({ title: '裁决关闭' });
    const invalid = await request(app).post(`/api/v1/issues/${issue.id}/close`).set(DEV_AUTH).send({});
    expect(invalid.status).toBe(409);
    expect(invalid.body.code).toBe('INVALID_STATE');

    const closed = await request(app)
      .post(`/api/v1/issues/${issue.id}/close`)
      .set(DEV_AUTH)
      .send({ reason: 'wont_fix', note: '收益太低' });
    expect(closed.status).toBe(200);
    expect(closed.body.status).toBe('wont_fix');
  });
});
