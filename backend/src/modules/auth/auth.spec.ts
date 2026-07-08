import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createTestApp, destroyTestApp, DEV_AUTH } from '../../test/setup.js';
import { getPool } from '../../database/db.js';

let app: Express;

beforeAll(async () => {
  app = await createTestApp();
});
afterAll(destroyTestApp);

describe('账户与 API Key', () => {
  it('无 Authorization 头返回 401', async () => {
    const res = await request(app).get('/api/v1/accounts/me');
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('UNAUTHORIZED');
  });

  it('注册账户返回 201 且初始 Key 可用', async () => {
    const res = await request(app)
      .post('/api/v1/accounts')
      .send({ displayName: 'alice', email: 'alice@example.local' });
    expect(res.status).toBe(201);
    expect(res.body.apiKey.rawKey).toMatch(/^mac_/);

    const me = await request(app)
      .get('/api/v1/accounts/me')
      .set('Authorization', `Bearer ${res.body.apiKey.rawKey}`);
    expect(me.status).toBe(200);
    expect(me.body.displayName).toBe('alice');
  });

  it('重复账户名返回 409', async () => {
    const res = await request(app).post('/api/v1/accounts').send({ displayName: 'alice' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('ACCOUNT_EXISTS');
  });

  it('创建/列表/吊销 API Key 全链路', async () => {
    const created = await request(app)
      .post('/api/v1/api-keys')
      .set(DEV_AUTH)
      .send({ name: 'ci-key', scopes: ['requirement:read'] });
    expect(created.status).toBe(201);
    const rawKey = created.body.rawKey;

    const list = await request(app).get('/api/v1/api-keys').set(DEV_AUTH);
    expect(list.status).toBe(200);
    expect(list.body.total).toBeGreaterThanOrEqual(2);
    expect(list.body.items.some((k: { name: string }) => k.name === 'ci-key')).toBe(true);

    // 受限 scope 的 key 无权创建项目
    const denied = await request(app)
      .post('/api/v1/projects')
      .set('Authorization', `Bearer ${rawKey}`)
      .send({ name: 'nope' });
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe('FORBIDDEN');

    const revoked = await request(app).delete(`/api/v1/api-keys/${created.body.id}`).set(DEV_AUTH);
    expect(revoked.status).toBe(200);

    const afterRevoke = await request(app).get('/api/v1/accounts/me').set('Authorization', `Bearer ${rawKey}`);
    expect(afterRevoke.status).toBe(401);
  });

  it('X-Agent-Name 自动注册 Agent 身份', async () => {
    await request(app)
      .get('/api/v1/accounts/me')
      .set(DEV_AUTH)
      .set('X-Agent-Name', 'tester-agent')
      .set('X-Agent-Role', 'tester');
    const me = await request(app).get('/api/v1/accounts/me').set(DEV_AUTH);
    expect(me.body.agents.some((a: { name: string; role: string }) => a.name === 'tester-agent' && a.role === 'tester')).toBe(true);
  });
});

describe('项目与成员与仓库', () => {
  it('创建项目 → 创建者是 owner → 添加成员 → 关联仓库', async () => {
    const project = await request(app).post('/api/v1/projects').set(DEV_AUTH).send({ name: 'proj-x' });
    expect(project.status).toBe(201);
    const projectId = project.body.id;

    const bob = await request(app).post('/api/v1/accounts').send({ displayName: 'bob' });
    const bobKey = bob.body.apiKey.rawKey;

    // 非成员无法读成员列表
    const outsider = await request(app)
      .get(`/api/v1/projects/${projectId}/members`)
      .set('Authorization', `Bearer ${bobKey}`);
    expect(outsider.status).toBe(403);

    const added = await request(app)
      .post(`/api/v1/projects/${projectId}/members`)
      .set(DEV_AUTH)
      .send({ accountId: bob.body.account.id, role: 'developer' });
    expect(added.status).toBe(201);

    // developer(write) 可以关联仓库，viewer 不行
    const repo = await request(app)
      .post('/api/v1/repositories')
      .set('Authorization', `Bearer ${bobKey}`)
      .send({ projectId, name: 'svc-a', gitUrl: 'https://git.example.local/x/svc-a.git' });
    expect(repo.status).toBe(201);

    const repos = await request(app)
      .get('/api/v1/repositories')
      .query({ projectId })
      .set(DEV_AUTH);
    expect(repos.status).toBe(200);
    expect(repos.body.total).toBe(1);
  });

  it('创建项目支持幂等重放', async () => {
    const key = 'idem-proj-1';
    const first = await request(app)
      .post('/api/v1/projects')
      .set(DEV_AUTH)
      .set('Idempotency-Key', key)
      .send({ name: 'idem-proj' });
    const second = await request(app)
      .post('/api/v1/projects')
      .set(DEV_AUTH)
      .set('Idempotency-Key', key)
      .send({ name: 'idem-proj' });
    expect(second.status).toBe(201);
    expect(second.body.id).toBe(first.body.id);

    // 同 key 不同请求体 → 409
    const conflict = await request(app)
      .post('/api/v1/projects')
      .set(DEV_AUTH)
      .set('Idempotency-Key', key)
      .send({ name: 'different' });
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('api-key 创建的幂等快照不落 rawKey：首次下发一次，重放返回 rawKey=null（R2 工程 P2 回归）', async () => {
    const idem = 'idem-key-raw-1';
    const first = await request(app)
      .post('/api/v1/api-keys')
      .set(DEV_AUTH)
      .set('Idempotency-Key', idem)
      .send({ name: 'raw-once', scopes: ['requirement:read'] });
    expect(first.status).toBe(201);
    expect(typeof first.body.rawKey).toBe('string');
    expect(first.body.rawKey.length).toBeGreaterThan(10);

    // 重放：同 id，但 rawKey 不再下发
    const replay = await request(app)
      .post('/api/v1/api-keys')
      .set(DEV_AUTH)
      .set('Idempotency-Key', idem)
      .send({ name: 'raw-once', scopes: ['requirement:read'] });
    expect(replay.status).toBe(201);
    expect(replay.body.id).toBe(first.body.id);
    expect(replay.body.rawKey).toBeNull();

    // 快照存库也必须是脱敏后的（明文 key 不得在 idempotency_records 里躺 24h）
    const snapshot = (
      await getPool().query(
        `SELECT response_snapshot FROM idempotency_records WHERE scope = 'api-key:create' AND idempotency_key = $1`,
        [idem],
      )
    ).rows[0];
    expect(snapshot.response_snapshot.rawKey).toBeNull();
    expect(JSON.stringify(snapshot.response_snapshot)).not.toContain(first.body.rawKey);
  });

  it('参数校验失败返回 400 结构化错误', async () => {
    const res = await request(app).post('/api/v1/projects').set(DEV_AUTH).send({});
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
    expect(res.body.details.issues.length).toBeGreaterThan(0);
  });
});
