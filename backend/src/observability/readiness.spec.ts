import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp, registerErrorHandler } from '../app.js';
import { parseConfig } from '../config.js';
import type { MigrationManifestEntry } from '../database/migrate.js';
import { checkReadiness } from './readiness.js';
import type { RuntimeWorkerSnapshot } from './workers.js';

const manifest: MigrationManifestEntry[] = [
  { name: '001_base.sql', checksum: 'a'.repeat(64) },
  { name: '002_latest.sql', checksum: 'b'.repeat(64) },
];

function worker(overrides: Partial<RuntimeWorkerSnapshot> = {}): RuntimeWorkerSnapshot {
  return {
    name: 'event_delivery',
    required: true,
    state: 'running',
    maxStalenessMs: 30_000,
    reason: null,
    startedAt: '2026-07-11T00:00:00.000Z',
    stoppedAt: null,
    lastSuccessAt: '2026-07-11T00:00:01.000Z',
    lastSuccessAgeMs: 1_000,
    lastErrorAt: null,
    lastError: null,
    successCount: 1,
    errorCount: 0,
    ready: true,
    ...overrides,
  };
}

function queryWith(options: {
  table?: boolean;
  applied?: MigrationManifestEntry[];
} = {}) {
  return async (text: string) => {
    if (text.includes('to_regclass')) {
      return { rows: [{ database_ok: 1, migrations_table: options.table === false ? null : 'schema_migrations' }] };
    }
    return { rows: (options.applied ?? manifest).map((entry) => ({ ...entry })) };
  };
}

function dependencies(overrides: Record<string, unknown> = {}) {
  return {
    query: queryWith(),
    getMigrationManifest: () => manifest,
    getWorkerSnapshots: () => [worker()],
    requireWorkers: true,
    ...overrides,
  };
}

describe('production readiness', () => {
  it('accepts matching migrations and fresh workers without exposing checksums or internal errors', async () => {
    const result = await checkReadiness(dependencies());
    expect(result.status).toBe('ok');
    expect(result.checks).toEqual({ database: 'ok', migrations: 'ok', workers: 'ok' });
    expect(result.details.migrations).toMatchObject({
      latestLocal: '002_latest.sql', latestApplied: '002_latest.sql', reason: null,
    });
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('a'.repeat(64));
    expect(serialized).not.toContain('lastError');
  });

  it('fails when schema_migrations is missing', async () => {
    const result = await checkReadiness(dependencies({ query: queryWith({ table: false }) }));
    expect(result.checks.database).toBe('ok');
    expect(result.checks.migrations).toBe('unavailable');
    expect(result.details.migrations.reason).toBe('schema_migrations_missing');
  });

  it('fails closed for a tampered or missing applied migration file', async () => {
    const tampered = await checkReadiness(dependencies({
      query: queryWith({ applied: [{ ...manifest[0], checksum: 'c'.repeat(64) }, manifest[1]] }),
    }));
    expect(tampered.details.migrations).toMatchObject({
      reason: 'migration_checksum_mismatch', affectedMigration: '001_base.sql',
    });

    const missing = await checkReadiness(dependencies({
      query: queryWith({ applied: [...manifest, { name: '003_removed.sql', checksum: 'd'.repeat(64) }] }),
    }));
    expect(missing.details.migrations).toMatchObject({
      reason: 'migration_file_missing', affectedMigration: '003_removed.sql',
    });
  });

  it('fails when the database schema is behind the local migration head', async () => {
    const result = await checkReadiness(dependencies({ query: queryWith({ applied: [manifest[0]] }) }));
    expect(result.checks.migrations).toBe('unavailable');
    expect(result.details.migrations).toMatchObject({
      reason: 'schema_behind', affectedMigration: '002_latest.sql', pendingCount: 1,
    });
  });

  it('fails for workers that never succeeded, stopped, or became stale', async () => {
    for (const snapshot of [
      worker({ lastSuccessAt: null, lastSuccessAgeMs: null, ready: false }),
      worker({ state: 'stopped', ready: false }),
      worker({ lastSuccessAgeMs: 30_001, ready: false }),
    ]) {
      const result = await checkReadiness(dependencies({ getWorkerSnapshots: () => [snapshot] }));
      expect(result.checks.workers).toBe('unavailable');
      expect(result.status).toBe('unavailable');
    }
  });

  it('enforces one total timeout budget while liveness remains process-only', async () => {
    const never = () => new Promise<{ rows: Array<Record<string, unknown>> }>(() => undefined);
    const startedAt = Date.now();
    const timedOut = await checkReadiness(dependencies({ query: never, timeoutMs: 20 }));
    expect(timedOut.details.database.reason).toBe('timeout');
    expect(Date.now() - startedAt).toBeLessThan(250);

    const config = parseConfig({ NODE_ENV: 'test', LOG_REQUESTS: 'false' });
    const app = createApp(config, {
      readiness: {
        query: never,
        getMigrationManifest: () => manifest,
        getWorkerSnapshots: () => [worker()],
        requireWorkers: false,
        timeoutMs: 20,
      },
    });
    registerErrorHandler(app);
    await request(app).get('/api/v1/livez').expect(200, { status: 'ok' });
    const ready = await request(app).get('/api/v1/readyz').expect(503);
    expect(ready.body.details.database.reason).toBe('timeout');
  });
});
