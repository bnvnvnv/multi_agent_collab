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

async function waitForGrantedTableLock(pool: pg.Pool, tableName: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const locked = (
      await pool.query(
        `SELECT EXISTS (
           SELECT 1
             FROM pg_locks held
             JOIN pg_class relation ON relation.oid = held.relation
             JOIN pg_namespace namespace ON namespace.oid = relation.relnamespace
            WHERE namespace.nspname = 'public' AND relation.relname = $1
              AND held.mode = 'ShareRowExclusiveLock' AND held.granted
         ) AS locked`,
        [tableName],
      )
    ).rows[0].locked;
    if (locked === true) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for ${tableName} write barrier`);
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

  it('retires Feature-stage writes while preserving closed rounds and inactive assignments in migration 043', async () => {
    await writeMigration('001_legacy_feature_stage.sql', `
      CREATE TABLE review_rounds (
        id TEXT PRIMARY KEY,
        target_type TEXT NOT NULL,
        target_id TEXT,
        target_stage TEXT,
        status TEXT NOT NULL,
        closed_at TIMESTAMPTZ
      );
      CREATE TABLE work_assignments (
        id TEXT PRIMARY KEY,
        target_type TEXT NOT NULL,
        status TEXT NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL
      );
      INSERT INTO review_rounds(id, target_type, status, closed_at) VALUES
        ('feature-open', 'feature', 'open', NULL),
        ('feature-approved', 'feature', 'approved', '2026-01-01T00:00:00Z'),
        ('requirement-open', 'requirement', 'open', NULL);
      INSERT INTO work_assignments(id, target_type, status, updated_at) VALUES
        ('feature-active', 'feature', 'active', '2026-01-01T00:00:00Z'),
        ('feature-completed', 'feature', 'completed', '2026-01-01T00:00:00Z'),
        ('task-active', 'task', 'active', '2026-01-01T00:00:00Z');
    `);
    const pool = createPool();
    await runMigrations(pool, { migrationsDir });
    const retirementMigration = await fs.readFile(
      path.resolve(__dirname, '../../migrations/043_retire_legacy_feature_stage_writes.sql'),
      'utf8',
    );
    await writeMigration('043_retire_legacy_feature_stage_writes.sql', retirementMigration);

    await expect(runMigrations(pool, { migrationsDir })).resolves.toEqual([
      '043_retire_legacy_feature_stage_writes.sql',
    ]);
    const rounds = await pool.query(
      'SELECT id, status, closed_at FROM review_rounds ORDER BY id',
    );
    expect(rounds.rows).toEqual([
      { id: 'feature-approved', status: 'approved', closed_at: new Date('2026-01-01T00:00:00Z') },
      { id: 'feature-open', status: 'superseded', closed_at: expect.any(Date) },
      { id: 'requirement-open', status: 'open', closed_at: null },
    ]);
    const assignments = await pool.query(
      'SELECT id, status, updated_at FROM work_assignments ORDER BY id',
    );
    expect(assignments.rows).toEqual([
      { id: 'feature-active', status: 'released', updated_at: expect.any(Date) },
      { id: 'feature-completed', status: 'completed', updated_at: new Date('2026-01-01T00:00:00Z') },
      { id: 'task-active', status: 'active', updated_at: new Date('2026-01-01T00:00:00Z') },
    ]);
    expect(assignments.rows[0].updated_at.getTime()).toBeGreaterThan(new Date('2026-01-01T00:00:00Z').getTime());

    await expect(
      pool.query(
        `INSERT INTO review_rounds(id, target_type, status) VALUES ('feature-reopened', 'feature', 'open')`,
      ),
    ).rejects.toThrow(/review_rounds_no_feature_stage_review_check/);
    await expect(
      pool.query(
        `INSERT INTO review_rounds(id, target_type, status, closed_at)
         VALUES ('feature-forged-closed', 'feature', 'approved', now())`,
      ),
    ).rejects.toThrow(/review_rounds_no_feature_stage_review_check/);
    await expect(
      pool.query(
        `UPDATE review_rounds SET closed_at = now() WHERE id = 'feature-approved'`,
      ),
    ).rejects.toThrow(/review_rounds_no_feature_stage_review_check/);
    await expect(
      pool.query(
        `INSERT INTO work_assignments(id, target_type, status, updated_at)
         VALUES ('feature-reclaimed', 'feature', 'active', now())`,
      ),
    ).rejects.toThrow(/work_assignments_no_active_feature_check/);
  });

  it('retires duplicate ChangeSet reviews and prevents new ones in migration 044', async () => {
    await writeMigration('001_legacy_changeset_reviews.sql', `
      CREATE TABLE review_rounds (
        id TEXT PRIMARY KEY,
        target_type TEXT NOT NULL,
        target_id TEXT,
        target_stage TEXT,
        status TEXT NOT NULL,
        closed_at TIMESTAMPTZ
      );
      CREATE TABLE work_assignments (
        id TEXT PRIMARY KEY,
        target_type TEXT NOT NULL,
        status TEXT NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL
      );
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        title TEXT NOT NULL,
        status TEXT NOT NULL,
        previous_status TEXT,
        assignee_account_id TEXT,
        assignee_api_key_id TEXT,
        assignee_agent_id TEXT,
        deleted_at TIMESTAMPTZ,
        updated_at TIMESTAMPTZ NOT NULL
      );
      CREATE TABLE changesets (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        status TEXT NOT NULL,
        review_status TEXT,
        submitted_at TIMESTAMPTZ NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL
      );
      CREATE TABLE task_leases (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        status TEXT NOT NULL
      );
      CREATE TABLE timeline_events (
        project_id TEXT,
        event_type TEXT NOT NULL,
        target_type TEXT NOT NULL,
        target_id TEXT,
        actor_display_name TEXT,
        summary TEXT NOT NULL,
        payload JSONB NOT NULL
      );
      INSERT INTO review_rounds(id, target_type, status, closed_at) VALUES
        ('changeset-open', 'changeset', 'open', NULL),
        ('changeset-approved', 'changeset', 'approved', '2026-01-01T00:00:00Z'),
        ('task-open', 'task', 'open', NULL);
      INSERT INTO work_assignments(id, target_type, status, updated_at) VALUES
        ('changeset-active', 'changeset', 'active', '2026-01-01T00:00:00Z'),
        ('changeset-completed', 'changeset', 'completed', '2026-01-01T00:00:00Z'),
        ('task-active', 'task', 'active', '2026-01-01T00:00:00Z');
      INSERT INTO tasks
        (id, project_id, title, status, assignee_account_id, assignee_api_key_id,
         assignee_agent_id, updated_at)
      VALUES
        ('legacy-task', 'project-1', 'Legacy delivery', 'code_reviewing', 'account-1',
         'key-1', 'agent-1', '2026-01-01T00:00:00Z'),
        ('done-task', 'project-1', 'Completed delivery', 'done', NULL, NULL, NULL,
         '2026-01-01T00:00:00Z');
      INSERT INTO changesets(id, task_id, status, review_status, submitted_at, updated_at) VALUES
        ('legacy-changeset', 'legacy-task', 'code_reviewing', 'approved',
         '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
        ('done-changeset', 'done-task', 'approved', 'approved',
         '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
      INSERT INTO task_leases(id, task_id, status) VALUES
        ('legacy-lease', 'legacy-task', 'active'),
        ('done-lease', 'done-task', 'released');
    `);
    const pool = createPool();
    await runMigrations(pool, { migrationsDir });
    const retirementMigration = await fs.readFile(
      path.resolve(__dirname, '../../migrations/044_retire_changeset_reviews.sql'),
      'utf8',
    );
    await writeMigration('044_retire_changeset_reviews.sql', retirementMigration);

    await expect(runMigrations(pool, { migrationsDir })).resolves.toEqual([
      '044_retire_changeset_reviews.sql',
    ]);
    expect((await pool.query('SELECT id, status, closed_at FROM review_rounds ORDER BY id')).rows).toEqual([
      { id: 'changeset-approved', status: 'approved', closed_at: new Date('2026-01-01T00:00:00Z') },
      { id: 'changeset-open', status: 'superseded', closed_at: expect.any(Date) },
      { id: 'task-open', status: 'open', closed_at: null },
    ]);
    expect((await pool.query('SELECT id, status, updated_at FROM work_assignments ORDER BY id')).rows).toEqual([
      { id: 'changeset-active', status: 'released', updated_at: expect.any(Date) },
      { id: 'changeset-completed', status: 'completed', updated_at: new Date('2026-01-01T00:00:00Z') },
      { id: 'task-active', status: 'active', updated_at: new Date('2026-01-01T00:00:00Z') },
    ]);
    expect((await pool.query(
      `SELECT id, status, previous_status, assignee_account_id
         FROM tasks ORDER BY id`,
    )).rows).toEqual([
      { id: 'done-task', status: 'done', previous_status: null, assignee_account_id: null },
      { id: 'legacy-task', status: 'ready', previous_status: 'code_reviewing', assignee_account_id: null },
    ]);
    expect((await pool.query(
      `SELECT id, status, review_status FROM changesets ORDER BY id`,
    )).rows).toEqual([
      { id: 'done-changeset', status: 'approved', review_status: 'approved' },
      { id: 'legacy-changeset', status: 'submitted', review_status: null },
    ]);
    expect((await pool.query('SELECT id, status FROM task_leases ORDER BY id')).rows).toEqual([
      { id: 'done-lease', status: 'released' },
      { id: 'legacy-lease', status: 'released' },
    ]);
    expect((await pool.query(
      `SELECT event_type, target_id, payload FROM timeline_events`,
    )).rows).toEqual([{
      event_type: 'task.phase17_delivery_requeued',
      target_id: 'legacy-task',
      payload: expect.objectContaining({
        fromStatus: 'code_reviewing',
        toStatus: 'ready',
        changesetId: 'legacy-changeset',
      }),
    }]);

    await expect(
      pool.query(
        `INSERT INTO review_rounds(id, target_type, status)
         VALUES ('changeset-reopened', 'changeset', 'open')`,
      ),
    ).rejects.toThrow(/review_rounds_no_changeset_review_check/);
    await expect(
      pool.query(
        `INSERT INTO work_assignments(id, target_type, status, updated_at)
         VALUES ('changeset-reclaimed', 'changeset', 'active', now())`,
      ),
    ).rejects.toThrow(/work_assignments_no_active_changeset_review_check/);
  });

  it.each([
    {
      migrationName: '043_retire_legacy_feature_stage_writes.sql',
      targetType: 'feature',
      reviewConstraint: 'review_rounds_no_feature_stage_review_check',
      assignmentConstraint: 'work_assignments_no_active_feature_check',
    },
    {
      migrationName: '044_retire_changeset_reviews.sql',
      targetType: 'changeset',
      reviewConstraint: 'review_rounds_no_changeset_review_check',
      assignmentConstraint: 'work_assignments_no_active_changeset_review_check',
    },
  ])(
    '$migrationName blocks concurrent legacy writes before cleanup',
    async ({ migrationName, targetType, reviewConstraint, assignmentConstraint }) => {
      await writeMigration('001_legacy_retirement_race.sql', `
        CREATE TABLE review_rounds (
          id TEXT PRIMARY KEY,
          target_type TEXT NOT NULL,
          target_id TEXT,
          target_stage TEXT,
          status TEXT NOT NULL,
          closed_at TIMESTAMPTZ
        );
        CREATE TABLE work_assignments (
          id TEXT PRIMARY KEY,
          target_type TEXT NOT NULL,
          status TEXT NOT NULL,
          updated_at TIMESTAMPTZ NOT NULL
        );
        CREATE TABLE tasks (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          title TEXT NOT NULL,
          status TEXT NOT NULL,
          previous_status TEXT,
          assignee_account_id TEXT,
          assignee_api_key_id TEXT,
          assignee_agent_id TEXT,
          deleted_at TIMESTAMPTZ,
          updated_at TIMESTAMPTZ NOT NULL
        );
        CREATE TABLE changesets (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          status TEXT NOT NULL,
          review_status TEXT,
          submitted_at TIMESTAMPTZ NOT NULL,
          updated_at TIMESTAMPTZ NOT NULL
        );
        CREATE TABLE task_leases (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          status TEXT NOT NULL
        );
        CREATE TABLE timeline_events (
          project_id TEXT,
          event_type TEXT NOT NULL,
          target_type TEXT NOT NULL,
          target_id TEXT,
          actor_display_name TEXT,
          summary TEXT NOT NULL,
          payload JSONB NOT NULL
        );
        CREATE FUNCTION hold_retirement_cleanup()
        RETURNS TRIGGER
        LANGUAGE plpgsql
        AS $$
        BEGIN
          PERFORM pg_advisory_xact_lock(1704, 1744);
          RETURN NEW;
        END;
        $$;
        CREATE TRIGGER hold_retirement_cleanup
          BEFORE UPDATE ON review_rounds
          FOR EACH ROW EXECUTE FUNCTION hold_retirement_cleanup();
        INSERT INTO review_rounds(id, target_type, status)
          VALUES ('legacy-open', '${targetType}', 'open');
        INSERT INTO work_assignments(id, target_type, status, updated_at)
          VALUES ('legacy-active', '${targetType}', 'active', now());
      `);
      const setupPool = createPool();
      await runMigrations(setupPool, { migrationsDir });
      const retirementMigration = await fs.readFile(
        path.resolve(__dirname, `../../migrations/${migrationName}`),
        'utf8',
      );
      expect(retirementMigration).toContain(
        'LOCK TABLE review_rounds, work_assignments IN SHARE ROW EXCLUSIVE MODE;',
      );
      await writeMigration(migrationName, retirementMigration);

      const gatePool = createPool();
      const migrationPool = createPool();
      const writerPool = createPool();
      const observerPool = createPool();
      const gateClient = await gatePool.connect();
      const writerClient = await writerPool.connect();
      let gateHeld = false;
      let migrationPromise: Promise<string[]> | null = null;
      try {
        await gateClient.query('SELECT pg_advisory_lock($1, $2)', [1_704, 1_744]);
        gateHeld = true;
        migrationPromise = runMigrations(migrationPool, { migrationsDir });
        await waitForGrantedTableLock(observerPool, 'review_rounds');
        await waitForGrantedTableLock(observerPool, 'work_assignments');

        await writerClient.query("SET lock_timeout = '200ms'");
        await expect(
          writerClient.query(
            `INSERT INTO review_rounds(id, target_type, status)
             VALUES ('racing-round', $1, 'open')`,
            [targetType],
          ),
        ).rejects.toThrow(/lock timeout/i);
        await expect(
          writerClient.query(
            `INSERT INTO work_assignments(id, target_type, status, updated_at)
             VALUES ('racing-assignment', $1, 'active', now())`,
            [targetType],
          ),
        ).rejects.toThrow(/lock timeout/i);

        await gateClient.query('SELECT pg_advisory_unlock($1, $2)', [1_704, 1_744]);
        gateHeld = false;
        await expect(migrationPromise).resolves.toEqual([migrationName]);
        await writerClient.query("SET lock_timeout = '0'");
        await expect(
          writerClient.query(
            `INSERT INTO review_rounds(id, target_type, status)
             VALUES ('post-migration-round', $1, 'open')`,
            [targetType],
          ),
        ).rejects.toThrow(new RegExp(reviewConstraint));
        await expect(
          writerClient.query(
            `INSERT INTO work_assignments(id, target_type, status, updated_at)
             VALUES ('post-migration-assignment', $1, 'active', now())`,
            [targetType],
          ),
        ).rejects.toThrow(new RegExp(assignmentConstraint));
      } finally {
        if (gateHeld) {
          await gateClient.query('SELECT pg_advisory_unlock($1, $2)', [1_704, 1_744]);
        }
        writerClient.release();
        gateClient.release();
        if (migrationPromise) await migrationPromise.catch(() => undefined);
      }
    },
  );
});
