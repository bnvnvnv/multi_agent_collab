import request from 'supertest';
import type { Express } from 'express';
import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import { checkDatabaseReady, createApp, registerErrorHandler } from './app.js';
import { parseConfig } from './config.js';
import { createTestApp, destroyTestApp } from './test/setup.js';
import { StructuredLogger } from './observability/logger.js';

let app: Express;

beforeAll(async () => {
  app = await createTestApp();
});

afterAll(async () => {
  await destroyTestApp();
});

describe('health probes', () => {
  it('separates process liveness from database readiness', async () => {
    const live = await request(app).get('/api/v1/livez');
    expect(live.status).toBe(200);
    expect(live.body).toEqual({ status: 'ok' });

    const ready = await request(app).get('/api/v1/readyz');
    expect(ready.status).toBe(200);
    expect(ready.body.checks.database).toBe('ok');

    const compatible = await request(app).get('/api/v1/health');
    expect(compatible.status).toBe(200);
    expect(compatible.body.checks.database).toBe('ok');
  });

  it('fails a timed-out readiness dependency without affecting liveness semantics', async () => {
    const startedAt = Date.now();
    const ready = await checkDatabaseReady(20, () => new Promise(() => undefined));
    expect(ready).toBe(false);
    expect(Date.now() - startedAt).toBeLessThan(250);
  });
});

describe('HTTP deployment boundary', () => {
  const productionConfig = (overrides: Record<string, string> = {}) => parseConfig({
    NODE_ENV: 'production',
    DATABASE_URL: 'postgresql://collab:secret@postgres:5432/collab',
    PUBLIC_ORIGIN: 'http://localhost:5173',
    SESSION_COOKIE_SECURE: 'false',
    TRUST_PROXY_HOPS: '1',
    BOOTSTRAP_TOKEN: 'bootstrap-token-at-least-thirty-two-characters',
    IDEMPOTENCY_ENCRYPTION_KEY: '22'.repeat(32),
    RATE_LIMIT_HMAC_KEY: '33'.repeat(32),
    SEED: 'false',
    ...overrides,
  });

  const standaloneApp = (overrides: Record<string, string> = {}) => {
    const instance = createApp(productionConfig(overrides));
    registerErrorHandler(instance);
    return instance;
  };

  it('sets API security headers and removes the Express fingerprint', async () => {
    const response = await request(standaloneApp()).get('/api/v1/livez');

    expect(response.status).toBe(200);
    expect(response.headers['x-powered-by']).toBeUndefined();
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['content-security-policy']).toContain("default-src 'none'");
    expect(response.headers['permissions-policy']).toContain('camera=()');
    expect(response.headers['referrer-policy']).toBe('no-referrer');
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['x-frame-options']).toBe('DENY');
  });

  it('emits a structured completion log by default in production without credential headers', async () => {
    const lines: string[] = [];
    const logger = new StructuredLogger({ silent: false, sink: (line) => lines.push(line) });
    const config = productionConfig();
    expect(config.logRequests).toBe(true);
    const instance = createApp(config, { logger });
    registerErrorHandler(instance);

    await request(instance)
      .get('/api/v1/livez')
      .set('Authorization', 'Bearer mac_log-secret')
      .set('Cookie', 'macs_session=hs_log-secret')
      .expect(200);

    const completion = lines.map((line) => JSON.parse(line)).find((entry) => entry.event === 'http_request');
    expect(completion).toMatchObject({
      level: 'info', method: 'GET', path: '/api/v1/livez', status: 200, principal: 'anonymous',
    });
    expect(completion.requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(lines.join('\n')).not.toContain('mac_log-secret');
    expect(lines.join('\n')).not.toContain('hs_log-secret');
  });

  it('accepts the configured trusted proxy protocol and rejects spoofed protocol/origin values', async () => {
    const instance = standaloneApp();
    const accepted = await request(instance)
      .get('/api/v1/livez')
      .set('Origin', 'http://localhost:5173')
      .set('X-Forwarded-Proto', 'http');
    expect(accepted.status).toBe(200);

    const wrongProtocol = await request(instance)
      .get('/api/v1/livez')
      .set('Origin', 'http://localhost:5173')
      .set('X-Forwarded-Proto', 'https');
    expect(wrongProtocol.status).toBe(400);
    expect(wrongProtocol.body.code).toBe('PUBLIC_ORIGIN_PROTOCOL_MISMATCH');

    const invalidForwarded = await request(instance)
      .get('/api/v1/livez')
      .set('X-Forwarded-Proto', 'https,http');
    expect(invalidForwarded.status).toBe(400);
    expect(invalidForwarded.body.code).toBe('INVALID_FORWARDED_PROTO');

    const wrongOrigin = await request(instance)
      .get('/api/v1/livez')
      .set('Origin', 'http://attacker.example')
      .set('X-Forwarded-Proto', 'http');
    expect(wrongOrigin.status).toBe(403);
    expect(wrongOrigin.body.code).toBe('ORIGIN_NOT_ALLOWED');
  });

  it('ignores forwarded protocol when no proxy is trusted and enables HSTS for HTTPS', async () => {
    const directConfig = parseConfig({
      NODE_ENV: 'development',
      PUBLIC_ORIGIN: 'http://localhost:5173',
      SESSION_COOKIE_SECURE: 'false',
      TRUST_PROXY_HOPS: '0',
    });
    const direct = createApp(directConfig);
    registerErrorHandler(direct);
    const ignored = await request(direct)
      .get('/api/v1/livez')
      .set('Origin', 'http://localhost:5173')
      .set('X-Forwarded-Proto', 'https');
    expect(ignored.status).toBe(200);

    const https = standaloneApp({
      PUBLIC_ORIGIN: 'https://collab.example.com',
      SESSION_COOKIE_SECURE: 'true',
    });
    const secure = await request(https)
      .get('/api/v1/livez')
      .set('Origin', 'https://collab.example.com')
      .set('X-Forwarded-Proto', 'https');
    expect(secure.status).toBe(200);
    expect(secure.headers['strict-transport-security']).toContain('max-age=31536000');
  });
});
