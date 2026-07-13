import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startEmbeddedPostgres } from '../database/embedded.js';
import { runMigrations } from '../database/migrate.js';
import {
  cleanupExpiredRateLimitWindows,
  PostgresRateLimiter,
  RATE_LIMIT_CLEANUP_LOCK_NAME,
  type RateLimitPolicy,
} from './rate-limit.js';

const databaseName = `collab_rate_limit_${process.pid}_${randomUUID().slice(0, 8)}`;
const hmacKey = '55'.repeat(32);
let adminUrl: string;
let databaseUrl: string;
let firstPool: pg.Pool;
let secondPool: pg.Pool;
let firstLimiter: PostgresRateLimiter;
let secondLimiter: PostgresRateLimiter;

function databaseTargets(baseUrl: string): { adminUrl: string; databaseUrl: string } {
  const admin = new URL(baseUrl);
  admin.pathname = '/postgres';
  const database = new URL(baseUrl);
  database.pathname = `/${databaseName}`;
  return { adminUrl: admin.toString(), databaseUrl: database.toString() };
}

async function withAdmin(action: (client: pg.Client) => Promise<void>): Promise<void> {
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  try {
    await action(client);
  } finally {
    await client.end();
  }
}

beforeAll(async () => {
  const baseUrl = process.env.TEST_DATABASE_URL?.trim()
    || process.env.DATABASE_URL?.trim()
    || await startEmbeddedPostgres();
  ({ adminUrl, databaseUrl } = databaseTargets(baseUrl));
  await withAdmin(async (client) => {
    await client.query(`DROP DATABASE IF EXISTS ${pg.escapeIdentifier(databaseName)} WITH (FORCE)`);
    await client.query(`CREATE DATABASE ${pg.escapeIdentifier(databaseName)}`);
  });
  firstPool = new pg.Pool({ connectionString: databaseUrl, max: 30 });
  secondPool = new pg.Pool({ connectionString: databaseUrl, max: 30 });
  await runMigrations(firstPool);
  firstLimiter = new PostgresRateLimiter(firstPool, hmacKey);
  secondLimiter = new PostgresRateLimiter(secondPool, hmacKey);
}, 30_000);

beforeEach(async () => {
  await firstPool.query('TRUNCATE rate_limit_windows');
});

afterAll(async () => {
  await Promise.allSettled([firstPool?.end(), secondPool?.end()]);
  if (adminUrl) {
    await withAdmin(async (client) => {
      // Normal teardown must prove every pool released its clients. FORCE would hide leaks and
      // can surface delayed 57P01 errors in the next Vitest file while sockets are closing.
      await client.query(`DROP DATABASE IF EXISTS ${pg.escapeIdentifier(databaseName)}`);
    });
  }
});

describe('PostgresRateLimiter', () => {
  it('allows exactly 20 of 100 concurrent charges shared by two independent pools', async () => {
    // Keep the burst in one fixed window even when the test starts near a minute boundary.
    const policy: RateLimitPolicy = { name: 'concurrent-test', limit: 20, windowSeconds: 604_800 };
    const decisions = await Promise.all(
      Array.from({ length: 100 }, (_unused, index) => (
        index % 2 === 0 ? firstLimiter : secondLimiter
      ).consume(policy, 'shared-principal')),
    );

    expect(decisions.filter((decision) => decision.allowed)).toHaveLength(20);
    expect(decisions.filter((decision) => !decision.allowed)).toHaveLength(80);
    expect(decisions.every((decision) => decision.limit === 20)).toBe(true);
    expect(decisions.every((decision) => decision.remaining >= 0 && decision.remaining <= 19)).toBe(true);
    expect(decisions.every((decision) => decision.retryAfter >= 1)).toBe(true);
    const stored = await firstPool.query(
      `SELECT request_count, subject_hash, window_start, expires_at
         FROM rate_limit_windows WHERE policy = 'concurrent-test'`,
    );
    expect(stored.rows).toHaveLength(1);
    expect(stored.rows[0].request_count).toBe(21);
    expect(stored.rows[0].subject_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(new Date(stored.rows[0].expires_at).getTime()).toBeGreaterThan(new Date(stored.rows[0].window_start).getTime());
  }, 15_000);

  it('isolates subjects and policies while storing only HMAC digests', async () => {
    const policy = { name: 'isolation-a', limit: 1, windowSeconds: 60 };
    expect((await firstLimiter.consume(policy, 'subject-a')).allowed).toBe(true);
    expect((await firstLimiter.consume(policy, 'subject-a')).allowed).toBe(false);
    expect((await secondLimiter.consume(policy, 'subject-b')).allowed).toBe(true);
    expect((await secondLimiter.consume({ ...policy, name: 'isolation-b' }, 'subject-a')).allowed).toBe(true);

    const columns = await firstPool.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'rate_limit_windows' ORDER BY ordinal_position`,
    );
    expect(columns.rows.map((row) => row.column_name)).toEqual([
      'policy', 'subject_hash', 'window_start', 'window_seconds', 'limit_value',
      'request_count', 'expires_at', 'created_at', 'updated_at',
    ]);
    const subjects = await firstPool.query('SELECT DISTINCT subject_hash FROM rate_limit_windows');
    expect(subjects.rows).toHaveLength(2);
    expect(subjects.rows.every((row) => /^[0-9a-f]{64}$/.test(row.subject_hash))).toBe(true);
  });

  it('uses the database clock and restores quota after a fixed-window boundary', async () => {
    const policy = { name: 'one-second-window', limit: 1, windowSeconds: 1 };
    const first = await firstLimiter.consume(policy, 'window-subject');
    const denied = await secondLimiter.consume(policy, 'window-subject');
    expect(first.allowed).toBe(true);
    expect(denied.allowed).toBe(false);
    expect(new Date(first.resetAt).getTime()).toBeGreaterThan(Date.now() - 1_000);

    await firstPool.query('SELECT pg_sleep(1.1)');
    const restored = await secondLimiter.consume(policy, 'window-subject');
    expect(restored.allowed).toBe(true);
    expect(restored.remaining).toBe(0);
  });

  it('atomically reserves two dimensions and refunds a rejected or successful batch', async () => {
    const ipPolicy = { name: 'login-ip', limit: 1, windowSeconds: 60 };
    const credentialPolicy = { name: 'login-credential', limit: 1, windowSeconds: 60 };
    const first = await firstLimiter.reserveMany([
      { policy: ipPolicy, subject: 'ip-subject' },
      { policy: credentialPolicy, subject: 'credential-subject' },
    ]);
    expect(first.allowed).toBe(true);
    expect(first.reservations).toHaveLength(2);

    const denied = await secondLimiter.reserveMany([
      { policy: ipPolicy, subject: 'ip-subject' },
      { policy: credentialPolicy, subject: 'credential-subject' },
    ]);
    expect(denied.allowed).toBe(false);
    expect(denied.reservations).toEqual([]);
    const retained = await firstPool.query(
      `SELECT policy, request_count FROM rate_limit_windows
        WHERE policy IN ('login-ip', 'login-credential') ORDER BY policy`,
    );
    expect(retained.rows).toEqual([
      { policy: 'login-credential', request_count: 1 },
      { policy: 'login-ip', request_count: 1 },
    ]);

    await firstLimiter.refundMany(first.reservations);
    expect((await firstPool.query(
      `SELECT count(*)::int AS count FROM rate_limit_windows
        WHERE policy IN ('login-ip', 'login-credential')`,
    )).rows[0].count).toBe(0);
  });

  it('rejects invalid boundaries and replica policy drift before allowing traffic', async () => {
    expect(() => new PostgresRateLimiter(firstPool, 'weak')).toThrow(/RATE_LIMIT_HMAC_KEY/);
    await expect(firstLimiter.consume({ name: 'bad', limit: 0, windowSeconds: 60 }, 'subject')).rejects.toThrow(/limit/);
    await expect(firstLimiter.consume({ name: 'bad', limit: 1, windowSeconds: 0 }, 'subject')).rejects.toThrow(/windowSeconds/);
    await firstLimiter.consume({ name: 'drift', limit: 2, windowSeconds: 60 }, 'subject');
    await expect(secondLimiter.consume({ name: 'drift', limit: 3, windowSeconds: 60 }, 'subject')).rejects.toThrow(
      /副本间不一致/,
    );
  });

  it('propagates database failures instead of silently allowing', async () => {
    const closedPool = new pg.Pool({ connectionString: databaseUrl, max: 1 });
    await closedPool.end();
    const limiter = new PostgresRateLimiter(closedPool, hmacKey);
    await expect(limiter.consume({ name: 'closed-db', limit: 1, windowSeconds: 60 }, 'subject')).rejects.toThrow();
  });
});

describe('rate limit cleanup', () => {
  it('uses a cross-replica advisory lock and deletes only a bounded indexed batch', async () => {
    await firstPool.query(
      `INSERT INTO rate_limit_windows (
         policy, subject_hash, window_start, window_seconds, limit_value, request_count, expires_at
       )
       SELECT 'cleanup-test', lpad(n::text, 64, '0'),
              date_trunc('minute', transaction_timestamp() - interval '2 hours'),
              60, 10, 1,
              date_trunc('minute', transaction_timestamp() - interval '2 hours') + interval '60 seconds'
         FROM generate_series(1, 25) n`,
    );
    const firstBatch = await cleanupExpiredRateLimitWindows(firstPool, { batchSize: 10, retentionSeconds: 0 });
    expect(firstBatch).toEqual({ lockAcquired: true, deleted: 10, mayHaveMore: true });
    expect((await firstPool.query(
      `SELECT count(*)::int AS count FROM rate_limit_windows WHERE policy = 'cleanup-test'`,
    )).rows[0].count).toBe(15);

    const lockClient = await firstPool.connect();
    try {
      await lockClient.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [RATE_LIMIT_CLEANUP_LOCK_NAME]);
      const skipped = await cleanupExpiredRateLimitWindows(secondPool, { batchSize: 10, retentionSeconds: 0 });
      expect(skipped).toEqual({ lockAcquired: false, deleted: 0, mayHaveMore: false });
    } finally {
      await lockClient.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [RATE_LIMIT_CLEANUP_LOCK_NAME]);
      lockClient.release();
    }

    const secondBatch = await cleanupExpiredRateLimitWindows(secondPool, { batchSize: 10, retentionSeconds: 0 });
    expect(secondBatch.deleted).toBe(10);
    const indexes = await firstPool.query(
      `SELECT indexname FROM pg_indexes
        WHERE schemaname = 'public' AND tablename = 'rate_limit_windows' ORDER BY indexname`,
    );
    expect(indexes.rows.map((row) => row.indexname)).toContain('idx_rate_limit_windows_cleanup');
  });
});
