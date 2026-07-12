import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import pg from 'pg';
import { getPool } from '../../database/db.js';
import { createTestApp, destroyTestApp, DEV_AUTH, seedIds } from '../../test/setup.js';
import { recycleExpiredEnvironments } from './test-env.controller.js';

const execFileAsync = promisify(execFile);
const ENV_KEYS = ['TEST_ENV_PROVIDER', 'TEST_ENV_ENCRYPTION_KEY'] as const;
const originalEnvironment = new Map<string, string | undefined>();

let app: Express;
let projectId: string;
let taskId: string;
let testCaseId: string;
let snapshotId: string;
const resources = new Set<string>();

async function docker(args: string[]): Promise<string> {
  return (await execFileAsync('docker', args, { encoding: 'utf8' })).stdout.trim();
}

async function resourceForEnvironment(environmentId: string): Promise<string> {
  const row = (
    await getPool().query(
      'SELECT provider_resource_id FROM test_environments WHERE id = $1',
      [environmentId],
    )
  ).rows[0];
  expect(row.provider_resource_id).toBeTruthy();
  resources.add(row.provider_resource_id);
  return row.provider_resource_id;
}

async function claim(idempotencyKey: string) {
  return request(app)
    .post('/api/v1/test-environments/claim')
    .set(DEV_AUTH)
    .set('Idempotency-Key', idempotencyKey)
    .send({ taskId, testCaseId, requiredSnapshotId: snapshotId, leaseDuration: 600 });
}

beforeAll(async () => {
  for (const key of ENV_KEYS) originalEnvironment.set(key, process.env[key]);
  process.env.TEST_ENV_PROVIDER = 'docker-postgres';
  process.env.TEST_ENV_ENCRYPTION_KEY = '42'.repeat(32);
  app = await createTestApp();
  projectId = (await seedIds()).projectId;
  const task = (
    await getPool().query(
      `INSERT INTO tasks (project_id, title, status, goal, boundary_json, completion_criteria)
       VALUES ($1, 'real provider task', 'in_progress', 'provider', '{"inScope":["provider"]}', '["real"]')
       RETURNING id`,
      [projectId],
    )
  ).rows[0];
  taskId = task.id;
  const testCase = (
    await getPool().query(
      `INSERT INTO test_cases (project_id, task_id, title, expected_result)
       VALUES ($1,$2,'real provider case','one row') RETURNING id`,
      [projectId, taskId],
    )
  ).rows[0];
  testCaseId = testCase.id;
  const snapshot = await request(app)
    .post(`/api/v1/test-cases/${testCaseId}/data-snapshots`)
    .set(DEV_AUTH)
    .set('Idempotency-Key', 'real-provider-snapshot-1')
    .send({
      name: 'real SQL snapshot',
      datasets: [{
        table: 'phase3_rows',
        format: 'sql',
        data: 'CREATE TABLE phase3_rows (id integer PRIMARY KEY, value text NOT NULL); INSERT INTO phase3_rows VALUES (1, \'ready\');',
        rowCount: 1,
      }],
    });
  expect(snapshot.status).toBe(201);
  snapshotId = snapshot.body.id;
});

afterAll(async () => {
  for (const resource of resources) {
    await docker(['rm', '--force', resource]).catch(() => undefined);
  }
  const labelled = await docker(['ps', '--all', '--quiet', '--filter', 'label=macs.test-environment=true'])
    .catch(() => '');
  for (const resource of labelled.split('\n').filter(Boolean)) {
    await docker(['rm', '--force', resource]).catch(() => undefined);
  }
  for (const [key, value] of originalEnvironment) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await destroyTestApp();
});

describe('Docker PostgreSQL TestEnvironment Provider', () => {
  it('并发同幂等键只供应一个健康容器，快照真实落库且凭证只下发一次', async () => {
    const [first, replay] = await Promise.all([claim('real-provider-claim-1'), claim('real-provider-claim-1')]);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(replay.status, JSON.stringify(replay.body)).toBe(200);
    expect(replay.body).toEqual(first.body);
    expect(first.body).toMatchObject({ snapshotApplied: true, provider: 'docker-postgres' });
    expect(first.body.connection.database.password).toBeUndefined();
    expect(first.body.connection.database.username).toBeUndefined();

    const resourceId = await resourceForEnvironment(first.body.environmentId);
    expect(await docker(['inspect', '--format', '{{.State.Health.Status}}', resourceId])).toBe('healthy');
    expect(await docker(['inspect', '--format', '{{json .NetworkSettings.Ports}}', resourceId])).toBe('{"5432/tcp":null}');
    expect(await docker(['network', 'inspect', '--format', '{{.Internal}}', 'macs-testenv-internal'])).toBe('true');
    const matching = await docker([
      'ps', '--quiet',
      '--filter', `label=macs.environment-id=${first.body.environmentId}`,
    ]);
    expect(matching.split('\n').filter(Boolean)).toHaveLength(1);

    const credentials = await request(app)
      .get(`/api/v1/test-environments/${first.body.environmentId}/credentials`)
      .set(DEV_AUTH);
    expect(credentials.status).toBe(200);
    expect(credentials.body.database.password).toBeTruthy();
    const stored = (
      await getPool().query('SELECT * FROM test_environments WHERE id = $1', [first.body.environmentId])
    ).rows[0];
    expect(stored.credentials).toBeNull();
    expect(stored.credential_ciphertext).not.toContain(credentials.body.database.password);

    const client = new pg.Client({
      host: first.body.connection.database.host,
      port: first.body.connection.database.port,
      database: first.body.connection.database.database,
      user: credentials.body.database.username,
      password: credentials.body.database.password,
    });
    await client.connect();
    expect((await client.query('SELECT * FROM phase3_rows')).rows).toEqual([{ id: 1, value: 'ready' }]);
    await client.end();

    const secondCredentials = await request(app)
      .get(`/api/v1/test-environments/${first.body.environmentId}/credentials`)
      .set(DEV_AUTH);
    expect(secondCredentials.status).toBe(409);
    expect(secondCredentials.body.code).toBe('CREDENTIALS_ALREADY_ISSUED');

    const heartbeat = await request(app)
      .post(`/api/v1/test-environments/${first.body.environmentId}/lease/heartbeat`)
      .set(DEV_AUTH)
      .set('Idempotency-Key', 'real-provider-heartbeat-1')
      .send({});
    expect(heartbeat.status).toBe(200);
    expect(new Date(heartbeat.body.leaseExpiresAt).getTime()).toBeGreaterThan(Date.now());

    const jsonSnapshot = await request(app)
      .post(`/api/v1/test-cases/${testCaseId}/data-snapshots`)
      .set(DEV_AUTH)
      .set('Idempotency-Key', 'real-provider-snapshot-2')
      .send({
        name: 'real JSON snapshot',
        datasets: [{
          table: 'phase3_rows',
          format: 'json',
          data: JSON.stringify([{ id: 2, value: 'replaced' }]),
          rowCount: 1,
        }],
      });
    const applied = await request(app)
      .post(`/api/v1/test-environments/${first.body.environmentId}/apply-snapshot`)
      .set(DEV_AUTH)
      .set('Idempotency-Key', 'real-provider-apply-2')
      .send({ snapshotId: jsonSnapshot.body.id, cleanBeforeApply: true, validateAfterApply: true });
    expect(applied.status).toBe(200);
    expect(applied.body).toMatchObject({ validated: true, tables: [{ actualRowCount: 1 }] });

    const released = await request(app)
      .post(`/api/v1/test-environments/${first.body.environmentId}/release`)
      .set(DEV_AUTH)
      .set('Idempotency-Key', 'real-provider-release-1')
      .send({});
    expect(released.status).toBe(200);
    expect(released.body.status).toBe('available');
    await expect(docker(['inspect', resourceId])).rejects.toThrow();
    resources.delete(resourceId);

    const cleared = (
      await getPool().query('SELECT * FROM test_environments WHERE id = $1', [first.body.environmentId])
    ).rows[0];
    expect(cleared.provider_resource_id).toBeNull();
    expect(cleared.credential_ciphertext).toBeNull();
    expect(cleared.connection).toEqual({});
  }, 120_000);

  it('过期租约只有在容器真实销毁后才回收到 available', async () => {
    const claimed = await claim('real-provider-claim-expiry');
    expect(claimed.status, JSON.stringify(claimed.body)).toBe(200);
    const resourceId = await resourceForEnvironment(claimed.body.environmentId);
    await getPool().query(
      `UPDATE test_environments SET lease_expires_at = now() - interval '1 second' WHERE id = $1`,
      [claimed.body.environmentId],
    );
    expect(await recycleExpiredEnvironments(projectId)).toBe(1);
    await expect(docker(['inspect', resourceId])).rejects.toThrow();
    resources.delete(resourceId);
    const stored = (
      await getPool().query('SELECT status, provider_resource_id FROM test_environments WHERE id = $1', [
        claimed.body.environmentId,
      ])
    ).rows[0];
    expect(stored).toEqual({ status: 'available', provider_resource_id: null });
  }, 120_000);
});
