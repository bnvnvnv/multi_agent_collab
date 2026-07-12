import { randomUUID } from 'node:crypto';
import type { Express } from 'express';
import request, { type Response as SupertestResponse } from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp, registerErrorHandler } from '../app.js';
import { parseConfig } from '../config.js';
import { getPool } from '../database/db.js';
import { registerModules } from '../modules/index.js';
import { createTestApp, destroyTestApp, DEV_AUTH, seedIds } from '../test/setup.js';

const TEST_RATE_LIMIT_KEY = '66'.repeat(32);
let projectId: string;

function rateLimitedApp(overrides: Record<string, string> = {}): Express {
  const config = parseConfig({
    NODE_ENV: 'test',
    TRUST_PROXY_HOPS: '0',
    RATE_LIMIT_HMAC_KEY: TEST_RATE_LIMIT_KEY,
    RATE_LIMIT_REGISTRATION_LIMIT: '1000000',
    RATE_LIMIT_LOGIN_FAILURE_LIMIT: '1000000',
    RATE_LIMIT_READ_LIMIT: '1000000',
    RATE_LIMIT_WRITE_LIMIT: '1000000',
    ...overrides,
  });
  const app = createApp(config);
  registerModules(app);
  registerErrorHandler(app);
  return app;
}

function postWithIdempotency(app: Express, path: string) {
  return request(app).post(path).set('Idempotency-Key', randomUUID());
}

function expectRateLimited(response: SupertestResponse, limit: number): void {
  expect(response.status).toBe(429);
  expect(response.body.code).toBe('RATE_LIMITED');
  expect(response.headers['ratelimit-limit']).toBe(String(limit));
  expect(response.headers['ratelimit-remaining']).toBe('0');
  expect(Number(response.headers['ratelimit-reset'])).toBeGreaterThanOrEqual(1);
  expect(Number(response.headers['retry-after'])).toBeGreaterThanOrEqual(1);
}

beforeAll(async () => {
  await createTestApp();
  projectId = (await seedIds()).projectId;
});

beforeEach(async () => {
  await getPool().query('TRUNCATE rate_limit_windows');
});

afterAll(async () => {
  await destroyTestApp();
});

describe('distributed HTTP rate limits', () => {
  it('admits exactly 20 of 100 concurrent invalid logins across both failure dimensions', async () => {
    const app = rateLimitedApp({
      RATE_LIMIT_LOGIN_FAILURE_LIMIT: '20',
      RATE_LIMIT_LOGIN_FAILURE_WINDOW_SECONDS: '60',
    });
    const rawCredential = `invalid-${randomUUID()}`;
    const responses = await Promise.all(
      Array.from({ length: 100 }, () => (
        postWithIdempotency(app, '/api/v1/sessions').send({ apiKey: rawCredential })
      )),
    );

    expect(responses.filter((response) => response.status === 401)).toHaveLength(20);
    const denied = responses.filter((response) => response.status === 429);
    expect(denied).toHaveLength(80);
    for (const response of denied) expectRateLimited(response, 20);

    const stored = await getPool().query(
      `SELECT policy, subject_hash, request_count
         FROM rate_limit_windows
        WHERE policy IN ('login_failure_ip', 'login_failure_credential')
        ORDER BY policy`,
    );
    expect(stored.rows).toHaveLength(2);
    expect(stored.rows.every((row) => row.request_count === 20)).toBe(true);
    expect(stored.rows.every((row) => /^[0-9a-f]{64}$/.test(row.subject_hash))).toBe(true);
    expect(JSON.stringify(stored.rows)).not.toContain(rawCredential);
  }, 30_000);

  it('refunds successful and non-auth-error logins while retaining authentication failures', async () => {
    const app = rateLimitedApp({
      RATE_LIMIT_LOGIN_FAILURE_LIMIT: '1',
      RATE_LIMIT_LOGIN_FAILURE_WINDOW_SECONDS: '60',
    });
    const successfulIdempotencyKey = randomUUID();
    const success = await request(app)
      .post('/api/v1/sessions')
      .set('Idempotency-Key', successfulIdempotencyKey)
      .send({ apiKey: 'dev-key' });
    expect(success.status).toBe(201);
    expect((await getPool().query(
      `SELECT count(*)::int AS count FROM rate_limit_windows WHERE policy LIKE 'login_failure_%'`,
    )).rows[0].count).toBe(0);

    await getPool().query(
      `UPDATE idempotency_records SET response_secret_expires_at = now() - interval '1 second'
        WHERE scope = 'session:create' AND idempotency_key = $1`,
      [successfulIdempotencyKey],
    );
    const expiredReplay = await request(app)
      .post('/api/v1/sessions')
      .set('Idempotency-Key', successfulIdempotencyKey)
      .send({ apiKey: 'dev-key' });
    expect(expiredReplay.status).toBe(409);
    expect(expiredReplay.body.code).toBe('SESSION_RETRY_EXPIRED');
    expect((await getPool().query(
      `SELECT count(*)::int AS count FROM rate_limit_windows WHERE policy LIKE 'login_failure_%'`,
    )).rows[0].count).toBe(0);

    const rawCredential = `invalid-${randomUUID()}`;
    const firstFailure = await postWithIdempotency(app, '/api/v1/sessions').send({ apiKey: rawCredential });
    expect(firstFailure.status).toBe(401);
    const secondFailure = await postWithIdempotency(app, '/api/v1/sessions').send({ apiKey: rawCredential });
    expectRateLimited(secondFailure, 1);
    const retained = await getPool().query(
      `SELECT policy, request_count FROM rate_limit_windows
        WHERE policy LIKE 'login_failure_%' ORDER BY policy`,
    );
    expect(retained.rows).toEqual([
      { policy: 'login_failure_credential', request_count: 1 },
      { policy: 'login_failure_ip', request_count: 1 },
    ]);
  });

  it('ignores spoofed forwarding headers without trust and uses client IP behind one trusted proxy', async () => {
    const direct = rateLimitedApp({
      TRUST_PROXY_HOPS: '0',
      RATE_LIMIT_REGISTRATION_LIMIT: '1',
      RATE_LIMIT_REGISTRATION_WINDOW_SECONDS: '3600',
    });
    const firstDirect = await postWithIdempotency(direct, '/api/v1/accounts')
      .set('X-Forwarded-For', '198.51.100.10')
      .send({});
    expect(firstDirect.status).toBe(400);
    const spoofed = await postWithIdempotency(direct, '/api/v1/accounts')
      .set('X-Forwarded-For', '203.0.113.20')
      .send({});
    expectRateLimited(spoofed, 1);

    await getPool().query('TRUNCATE rate_limit_windows');
    const proxied = rateLimitedApp({
      TRUST_PROXY_HOPS: '1',
      RATE_LIMIT_REGISTRATION_LIMIT: '1',
      RATE_LIMIT_REGISTRATION_WINDOW_SECONDS: '3600',
    });
    const firstClient = await postWithIdempotency(proxied, '/api/v1/accounts')
      .set('X-Forwarded-For', '198.51.100.10')
      .send({});
    const secondClient = await postWithIdempotency(proxied, '/api/v1/accounts')
      .set('X-Forwarded-For', '203.0.113.20')
      .send({});
    expect(firstClient.status).toBe(400);
    expect(secondClient.status).toBe(400);
    const repeatedClient = await postWithIdempotency(proxied, '/api/v1/accounts')
      .set('X-Forwarded-For', '198.51.100.10')
      .send({});
    expectRateLimited(repeatedClient, 1);
  });

  it('keeps authenticated read and write quotas independent for the same account Principal', async () => {
    const app = rateLimitedApp({
      RATE_LIMIT_READ_LIMIT: '1',
      RATE_LIMIT_READ_WINDOW_SECONDS: '60',
      RATE_LIMIT_WRITE_LIMIT: '1',
      RATE_LIMIT_WRITE_WINDOW_SECONDS: '60',
    });
    const read = await request(app).get('/api/v1/accounts/me').set(DEV_AUTH);
    expect(read.status).toBe(200);
    expect(read.headers['ratelimit-limit']).toBe('1');

    const write = await postWithIdempotency(app, '/api/v1/projects')
      .set(DEV_AUTH)
      .send({ name: `rate-limit-${randomUUID()}` });
    expect(write.status).toBe(201);
    expect(write.headers['ratelimit-limit']).toBe('1');

    const deniedRead = await request(app).get('/api/v1/accounts/me').set(DEV_AUTH);
    expectRateLimited(deniedRead, 1);
    const deniedWrite = await postWithIdempotency(app, '/api/v1/projects')
      .set(DEV_AUTH)
      .send({ name: `rate-limit-${randomUUID()}` });
    expectRateLimited(deniedWrite, 1);
  });

  it('shares quota across Account keys but isolates an Agent Principal owned by that account', async () => {
    const setupApp = rateLimitedApp();
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const accountKey = await postWithIdempotency(setupApp, '/api/v1/api-keys')
      .set(DEV_AUTH)
      .send({ name: `account-rate-${randomUUID()}`, scopes: ['project:read'], projectIds: [projectId], expiresAt });
    expect(accountKey.status).toBe(201);
    const identity = await postWithIdempotency(setupApp, '/api/v1/agent-identities')
      .set(DEV_AUTH)
      .send({ name: `agent-rate-${randomUUID()}`, role: 'developer' });
    expect(identity.status).toBe(201);
    const assigned = await postWithIdempotency(setupApp, `/api/v1/projects/${projectId}/agent-roles`)
      .set(DEV_AUTH)
      .send({ agentId: identity.body.id, role: 'developer' });
    expect(assigned.status).toBe(201);
    const agentKey = await postWithIdempotency(setupApp, `/api/v1/agent-identities/${identity.body.id}/api-keys`)
      .set(DEV_AUTH)
      .send({ name: `agent-key-${randomUUID()}`, scopes: ['project:read'], projectIds: [projectId], expiresAt });
    expect(agentKey.status).toBe(201);

    await getPool().query('TRUNCATE rate_limit_windows');
    const app = rateLimitedApp({ RATE_LIMIT_READ_LIMIT: '1', RATE_LIMIT_READ_WINDOW_SECONDS: '60' });
    const firstAccountKey = await request(app).get('/api/v1/accounts/me').set(DEV_AUTH);
    expect(firstAccountKey.status).toBe(200);
    const secondAccountKey = await request(app)
      .get('/api/v1/accounts/me')
      .set('Authorization', `Bearer ${accountKey.body.rawKey}`);
    expectRateLimited(secondAccountKey, 1);

    const agent = await request(app)
      .get('/api/v1/accounts/me')
      .set('Authorization', `Bearer ${agentKey.body.rawKey}`);
    expect(agent.status).toBe(200);
    expect(agent.body.currentAgentId).toBe(identity.body.id);
  });
});
