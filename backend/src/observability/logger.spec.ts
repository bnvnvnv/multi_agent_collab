import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import type { AuthContext } from '../common/auth.js';
import {
  StructuredLogger,
  createHttpObservabilityMiddleware,
  sanitizeLogFields,
  type HttpMetricObservation,
} from './logger.js';

const auth: AuthContext = {
  accountId: 'account-id',
  accountName: 'account',
  apiKeyId: 'key-id',
  scopes: [],
  projectIds: [],
  agentId: 'agent-id',
  agentName: 'agent',
  agentRole: 'developer',
  runnerId: null,
  runnerName: null,
  authMethod: 'api_key',
};

describe('structured logger', () => {
  it('redacts credentials and bounds strings, keys, arrays, and binary values', () => {
    const lines: string[] = [];
    const logger = new StructuredLogger({
      silent: false,
      now: () => new Date('2026-07-11T00:00:00.000Z'),
      sink: (line) => lines.push(line),
    });
    const manyKeys = Object.fromEntries(Array.from({ length: 120 }, (_, index) => [`field${index}`, index]));
    logger.error('credential_probe', {
      authorization: 'Bearer top-secret',
      rawKey: 'mac_raw-secret',
      idempotencyKey: 'idem-secret',
      privateKey: 'private-secret',
      credential: 'database-secret',
      csrfToken: 'csrf-secret',
      cookie: 'macs_session=hs_cookie-secret',
      message: `stream st_stream-secret ${'x'.repeat(4_000)}`,
      binary: Buffer.alloc(16_384, 7),
      manyKeys,
    });

    expect(lines).toHaveLength(1);
    const line = lines[0];
    for (const secret of [
      'top-secret', 'mac_raw-secret', 'idem-secret', 'private-secret', 'database-secret',
      'csrf-secret', 'hs_cookie-secret', 'st_stream-secret',
    ]) expect(line).not.toContain(secret);
    const record = JSON.parse(line);
    expect(record.timestamp).toBe('2026-07-11T00:00:00.000Z');
    expect(record.level).toBe('error');
    expect(record.authorization).toBe('[REDACTED]');
    expect(record.rawKey).toBe('[REDACTED]');
    expect(record.binary).toBe('[BINARY length=16384]');
    expect(record.message).toContain('[TRUNCATED]');
    expect(record.manyKeys._truncatedKeys).toBe(true);
    expect(Object.keys(record.manyKeys).length).toBe(101);
  });

  it('records a correlated normalized route without reading headers, cookies, or request body', async () => {
    const lines: string[] = [];
    const observations: HttpMetricObservation[] = [];
    const logger = new StructuredLogger({ silent: false, sink: (line) => lines.push(line) });
    const app = express();
    app.use(createHttpObservabilityMiddleware({
      logger,
      metrics: { observeHttpRequest: (observation) => observations.push(observation) },
    }));
    app.use((req, _res, next) => {
      req.requestId = 'request-observe-123';
      req.auth = auth;
      next();
    });
    app.use(express.json());
    app.post('/projects/:projectId/tasks/:taskId', (_req, res) => {
      res.locals.errorCode = 'TASK_REJECTED';
      res.status(409).json({ status: 'rejected' });
    });

    await request(app)
      .post('/projects/8657b662-807a-4a25-90e2-61658412c07a/tasks/123')
      .set('Authorization', 'Bearer mac_header-secret')
      .set('Cookie', 'macs_session=hs_cookie-secret')
      .send({ rawKey: 'mac_body-secret', csrfToken: 'csrf-body-secret' })
      .expect(409);

    const requestLog = lines.map((line) => JSON.parse(line)).find((entry) => entry.event === 'http_request');
    expect(requestLog).toMatchObject({
      requestId: 'request-observe-123',
      method: 'POST',
      path: '/projects/:projectId/tasks/:taskId',
      status: 409,
      principal: 'agent',
      errorCode: 'TASK_REJECTED',
    });
    expect(lines.join('\n')).not.toContain('mac_header-secret');
    expect(lines.join('\n')).not.toContain('hs_cookie-secret');
    expect(lines.join('\n')).not.toContain('mac_body-secret');
    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({ path: '/projects/:projectId/tasks/:taskId', status: 409 });
  });

  it('uses a single bounded label for unmatched paths', async () => {
    const lines: string[] = [];
    const logger = new StructuredLogger({ silent: false, sink: (line) => lines.push(line) });
    const app = express();
    app.use(createHttpObservabilityMiddleware({ logger }));
    app.use((_req, res) => res.status(404).end());

    await request(app).get('/unknown/8657b662-807a-4a25-90e2-61658412c07a').expect(404);
    const output = lines.join('\n');
    expect(output).toContain('"path":"/unmatched"');
    expect(output).not.toContain('8657b662-807a-4a25-90e2-61658412c07a');
  });

  it('sanitizes nested values without mutating the input object', () => {
    const input = { nested: { apiKey: 'mac_nested-secret', safe: 'value' } };
    const sanitized = sanitizeLogFields(input);
    expect(sanitized).toEqual({ nested: { apiKey: '[REDACTED]', safe: 'value' } });
    expect(input.nested.apiKey).toBe('mac_nested-secret');
  });
});
