import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createTestApp, destroyTestApp, DEV_AUTH } from '../test/setup.js';
import { getPool } from '../database/db.js';
import { isPostIdempotencyRequired, resolveIdempotencyOwner } from './infra.js';

let app: Express;

beforeAll(async () => {
  app = await createTestApp();
});

afterAll(destroyTestApp);

describe('请求基础设施', () => {
  it('生产默认要求 POST 幂等键，测试可显式兼容', () => {
    expect(isPostIdempotencyRequired({ NODE_ENV: 'production' })).toBe(true);
    expect(isPostIdempotencyRequired({})).toBe(true);
    expect(isPostIdempotencyRequired({ NODE_ENV: 'test' })).toBe(false);
    expect(isPostIdempotencyRequired({ NODE_ENV: 'production', IDEMPOTENCY_REQUIRE_POST: 'false' })).toBe(false);
    expect(isPostIdempotencyRequired({ NODE_ENV: 'test', IDEMPOTENCY_REQUIRE_POST: 'true' })).toBe(true);
  });

  it('Human、Agent、Runner 的快速重放与权威幂等使用同一 owner 规则', () => {
    const base = { accountId: 'account-1', agentId: null, runnerId: null };
    expect(resolveIdempotencyOwner(base as never)).toEqual({ accountId: 'account-1', subjectKey: null });
    expect(resolveIdempotencyOwner({ ...base, agentId: 'agent-1' } as never)).toEqual({
      accountId: null,
      subjectKey: 'agent:agent-1',
    });
    expect(resolveIdempotencyOwner({ ...base, runnerId: 'runner-1' } as never)).toEqual({
      accountId: null,
      subjectKey: 'runner:runner-1',
    });
  });

  it('严格模式下缺 Idempotency-Key 返回 428，提供后正常执行', async () => {
    process.env.IDEMPOTENCY_REQUIRE_POST = 'true';
    try {
      const missing = await request(app).post('/api/v1/projects').set(DEV_AUTH).send({ name: 'strict-missing' });
      expect(missing.status).toBe(428);
      expect(missing.body.code).toBe('IDEMPOTENCY_KEY_REQUIRED');

      const accepted = await request(app)
        .post('/api/v1/projects')
        .set(DEV_AUTH)
        .set('Idempotency-Key', 'strict-project-create-0001')
        .send({ name: 'strict-present' });
      expect(accepted.status).toBe(201);
    } finally {
      process.env.IDEMPOTENCY_REQUIRE_POST = 'false';
    }
  });

  it('默认响应使用统一信封，health 仍保持探针直出', async () => {
    delete process.env.TEST_DIRECT_RESPONSES;
    try {
      const success = await request(app).get('/api/v1/projects').set(DEV_AUTH).set('X-Request-Id', 'envelope-ok-0001');
      expect(success.status).toBe(200);
      expect(success.body).toMatchObject({
        success: true,
        error: null,
        requestId: 'envelope-ok-0001',
      });
      expect(success.body.data).toHaveProperty('items');

      const failure = await request(app).get('/api/v1/accounts/me').set('X-Request-Id', 'envelope-fail-0001');
      expect(failure.status).toBe(401);
      expect(failure.body).toEqual({
        success: false,
        data: null,
        error: { code: 'UNAUTHORIZED', message: expect.any(String), details: {} },
        requestId: 'envelope-fail-0001',
      });

      const health = await request(app).get('/api/v1/health');
      expect(health.body).toHaveProperty('status');
      expect(health.body).not.toHaveProperty('success');
    } finally {
      process.env.TEST_DIRECT_RESPONSES = 'true';
    }
  });

  it('100 个并发同 key 请求只提交一次业务、Timeline 和 Audit', async () => {
    const key = 'concurrent-idempotency-key-0001';
    const name = 'concurrent-idempotency-project';
    const responses = await Promise.all(
      Array.from({ length: 100 }, () =>
        request(app)
          .post('/api/v1/projects')
          .set(DEV_AUTH)
          .set('Idempotency-Key', key)
          .send({ name }),
      ),
    );
    expect(new Set(responses.map((response) => response.status))).toEqual(new Set([201]));
    const ids = new Set(responses.map((response) => response.body.id));
    expect(ids.size).toBe(1);
    const projectId = [...ids][0];

    const projectCount = (
      await getPool().query(`SELECT count(*)::int AS n FROM projects WHERE name = $1`, [name])
    ).rows[0].n;
    const timelineCount = (
      await getPool().query(
        `SELECT count(*)::int AS n FROM timeline_events WHERE event_type = 'project.created' AND target_id = $1`,
        [projectId],
      )
    ).rows[0].n;
    const auditCount = (
      await getPool().query(
        `SELECT count(*)::int AS n FROM audit_logs WHERE action = 'project.created' AND target_id = $1`,
        [projectId],
      )
    ).rows[0].n;
    const idempotencyCount = (
      await getPool().query(
        `SELECT count(*)::int AS n FROM idempotency_records
          WHERE account_id IS NOT NULL AND idempotency_key = $1 AND scope = 'project:create'`,
        [key],
      )
    ).rows[0].n;
    expect({ projectCount, timelineCount, auditCount, idempotencyCount }).toEqual({
      projectCount: 1,
      timelineCount: 1,
      auditCount: 1,
      idempotencyCount: 1,
    });
  }, 20_000);
});
