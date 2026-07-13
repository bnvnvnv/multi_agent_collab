import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startEmbeddedPostgres } from './embedded.js';
import { runMigrations } from './migrate.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const databaseName = `collab_migrate_${process.pid}_${randomUUID().slice(0, 8)}`;
const pools = new Set<pg.Pool>();
let adminUrl: string;
let databaseUrl: string;
let tempRoot: string;
let migrationsDir: string;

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

async function recreateDatabase(): Promise<void> {
  await withAdmin(async (client) => {
    const identifier = pg.escapeIdentifier(databaseName);
    await client.query(`DROP DATABASE IF EXISTS ${identifier} WITH (FORCE)`);
    await client.query(`CREATE DATABASE ${identifier}`);
  });
}

function createPool(): pg.Pool {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 2 });
  pools.add(pool);
  return pool;
}

async function closePools(): Promise<void> {
  await Promise.all([...pools].map((pool) => pool.end()));
  pools.clear();
}

async function writeMigration(name: string, sql: string): Promise<void> {
  await fs.writeFile(path.join(migrationsDir, name), sql, 'utf8');
}

beforeAll(async () => {
  const baseUrl = process.env.TEST_DATABASE_URL?.trim()
    || process.env.DATABASE_URL?.trim()
    || await startEmbeddedPostgres();
  ({ adminUrl, databaseUrl } = databaseTargets(baseUrl));
  tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'collab-migrations-'));
});

beforeEach(async () => {
  await recreateDatabase();
  migrationsDir = await fs.mkdtemp(path.join(tempRoot, 'case-'));
});

afterEach(async () => {
  await closePools();
  await fs.rm(migrationsDir, { recursive: true, force: true });
});

afterAll(async () => {
  await closePools();
  if (adminUrl) {
    await withAdmin(async (client) => {
      await client.query(`DROP DATABASE IF EXISTS ${pg.escapeIdentifier(databaseName)} WITH (FORCE)`);
    });
  }
  if (tempRoot) await fs.rm(tempRoot, { recursive: true, force: true });
});

describe('runMigrations', () => {
  it('serializes two pools on an empty database and applies each migration once', async () => {
    await writeMigration('001_once.sql', `
      CREATE TABLE migration_probe (id INTEGER PRIMARY KEY, source TEXT NOT NULL);
      SELECT pg_sleep(0.15);
      INSERT INTO migration_probe(id, source) VALUES (1, 'first');
    `);
    const firstPool = createPool();
    const secondPool = createPool();

    const results = await Promise.all([
      runMigrations(firstPool, { migrationsDir }),
      runMigrations(secondPool, { migrationsDir }),
    ]);

    expect(results.flat()).toEqual(['001_once.sql']);
    expect(results.filter((result) => result.length === 0)).toHaveLength(1);
    const probe = await firstPool.query('SELECT id, source FROM migration_probe');
    expect(probe.rows).toEqual([{ id: 1, source: 'first' }]);
    const records = await firstPool.query('SELECT name, checksum FROM schema_migrations');
    expect(records.rows).toEqual([{ name: '001_once.sql', checksum: expect.stringMatching(/^[0-9a-f]{64}$/) }]);
  });

  it('returns no migrations on a repeated run', async () => {
    await writeMigration('001_repeat.sql', 'CREATE TABLE repeat_probe (id INTEGER PRIMARY KEY);');
    const pool = createPool();

    await expect(runMigrations(pool, { migrationsDir })).resolves.toEqual(['001_repeat.sql']);
    await expect(runMigrations(pool, { migrationsDir })).resolves.toEqual([]);
  });

  it('baselines legacy rows once and then rejects a changed file', async () => {
    const originalSql = 'CREATE TABLE legacy_probe (id INTEGER PRIMARY KEY);';
    await writeMigration('001_legacy.sql', originalSql);
    const pool = createPool();
    await pool.query(`CREATE TABLE schema_migrations (
      name TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
    await pool.query("INSERT INTO schema_migrations(name) VALUES ('001_legacy.sql')");

    await expect(runMigrations(pool, { migrationsDir })).resolves.toEqual([]);
    const stored = await pool.query('SELECT checksum FROM schema_migrations WHERE name = $1', ['001_legacy.sql']);
    expect(stored.rows[0].checksum).toBe(createHash('sha256').update(originalSql).digest('hex'));
    const nullable = await pool.query(`
      SELECT is_nullable
        FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'schema_migrations' AND column_name = 'checksum'
    `);
    expect(nullable.rows[0].is_nullable).toBe('NO');

    await writeMigration('001_legacy.sql', `${originalSql}\n-- changed after baseline`);
    await expect(runMigrations(pool, { migrationsDir })).rejects.toThrow(
      /Migration checksum mismatch for 001_legacy\.sql/,
    );
  });

  it('fails closed when an applied migration checksum is changed', async () => {
    const originalSql = 'CREATE TABLE checksum_probe (id INTEGER PRIMARY KEY);';
    await writeMigration('001_checksum.sql', originalSql);
    const pool = createPool();
    await runMigrations(pool, { migrationsDir });

    await writeMigration('001_checksum.sql', `${originalSql}\n-- unauthorized edit`);
    await expect(runMigrations(pool, { migrationsDir })).rejects.toThrow(
      /Migration checksum mismatch for 001_checksum\.sql/,
    );
    const records = await pool.query('SELECT count(*)::int AS count FROM schema_migrations');
    expect(records.rows[0].count).toBe(1);
  });

  it('rolls back a failed migration and can retry it from another pool', async () => {
    await writeMigration('001_retry.sql', `
      CREATE TABLE retry_probe (id INTEGER PRIMARY KEY);
      INSERT INTO retry_probe(id) VALUES (1);
      SELECT 1 / 0;
    `);
    const failedPool = createPool();

    await expect(runMigrations(failedPool, { migrationsDir })).rejects.toThrow(
      /Migration 001_retry\.sql failed/,
    );
    const rolledBack = await failedPool.query("SELECT to_regclass('public.retry_probe')::text AS name");
    expect(rolledBack.rows[0].name).toBeNull();
    const records = await failedPool.query('SELECT count(*)::int AS count FROM schema_migrations');
    expect(records.rows[0].count).toBe(0);

    await writeMigration('001_retry.sql', `
      CREATE TABLE retry_probe (id INTEGER PRIMARY KEY);
      INSERT INTO retry_probe(id) VALUES (1);
    `);
    const retryPool = createPool();
    await expect(runMigrations(retryPool, { migrationsDir })).resolves.toEqual(['001_retry.sql']);
    const retried = await retryPool.query('SELECT id FROM retry_probe');
    expect(retried.rows).toEqual([{ id: 1 }]);
  });

  it('backfills the canvas position lock only for coordinates changed before migration 041', async () => {
    await writeMigration('001_canvas.sql', `
      CREATE TABLE canvas_nodes (
        id UUID PRIMARY KEY,
        created_at TIMESTAMPTZ NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL
      );
      INSERT INTO canvas_nodes(id, created_at, updated_at) VALUES
        ('00000000-0000-0000-0000-000000000001', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
        ('00000000-0000-0000-0000-000000000002', '2026-01-01T00:00:00Z', '2026-01-01T00:00:01Z');
    `);
    const pool = createPool();
    await runMigrations(pool, { migrationsDir });
    const positionLockMigration = await fs.readFile(
      path.resolve(__dirname, '../../migrations/041_canvas_position_lock.sql'),
      'utf8',
    );
    await writeMigration('041_canvas_position_lock.sql', positionLockMigration);

    await expect(runMigrations(pool, { migrationsDir })).resolves.toEqual(['041_canvas_position_lock.sql']);
    const rows = await pool.query('SELECT id, position_locked FROM canvas_nodes ORDER BY id');
    expect(rows.rows).toEqual([
      { id: '00000000-0000-0000-0000-000000000001', position_locked: false },
      { id: '00000000-0000-0000-0000-000000000002', position_locked: true },
    ]);
  });
});
