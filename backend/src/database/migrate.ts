import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const MIGRATION_LOCK_NAMESPACE = 1_296_125_763;
const MIGRATION_LOCK_KEY = 1_296_647_506;

export interface MigrationOptions {
  migrationsDir?: string;
}

export interface MigrationManifestEntry {
  name: string;
  checksum: string;
}

interface MigrationFile {
  name: string;
  sql: string;
  checksum: string;
}

interface AppliedMigrationRow {
  name: string;
  checksum: string | null;
}

function readMigrationFiles(migrationsDir: string): MigrationFile[] {
  return fs.readdirSync(migrationsDir)
    .filter((file) => file.endsWith('.sql'))
    .sort()
    .map((name) => {
      const sql = fs.readFileSync(path.join(migrationsDir, name), 'utf8');
      return {
        name,
        sql,
        checksum: createHash('sha256').update(sql, 'utf8').digest('hex'),
      };
    });
}

export function getLocalMigrationManifest(options: MigrationOptions = {}): MigrationManifestEntry[] {
  const migrationsDir = options.migrationsDir ?? MIGRATIONS_DIR;
  return readMigrationFiles(migrationsDir).map(({ name, checksum }) => ({ name, checksum }));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function inTransaction(client: pg.PoolClient, action: () => Promise<void>): Promise<void> {
  await client.query('BEGIN');
  try {
    await action();
    await client.query('COMMIT');
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      throw new Error(
        `${errorMessage(error)}; rollback failed: ${errorMessage(rollbackError)}`,
        { cause: error },
      );
    }
    throw error;
  }
}

export async function runMigrations(pool: pg.Pool, options: MigrationOptions = {}): Promise<string[]> {
  const migrationsDir = options.migrationsDir ?? MIGRATIONS_DIR;
  const client = await pool.connect();
  let lockHeld = false;
  let operationError: unknown;

  try {
    await client.query('SELECT pg_advisory_lock($1, $2)', [MIGRATION_LOCK_NAMESPACE, MIGRATION_LOCK_KEY]);
    lockHeld = true;

    const files = readMigrationFiles(migrationsDir);
    const filesByName = new Map(files.map((file) => [file.name, file]));

    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      name TEXT PRIMARY KEY,
      checksum TEXT,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
    await client.query('ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS checksum TEXT');

    const appliedRows = (await client.query<AppliedMigrationRow>(
      'SELECT name, checksum FROM schema_migrations ORDER BY name',
    )).rows;
    const applied = new Set(appliedRows.map((row) => row.name));
    const legacyRows: Array<{ name: string; checksum: string }> = [];

    for (const row of appliedRows) {
      const file = filesByName.get(row.name);
      if (!file) {
        throw new Error(`Applied migration ${row.name} is missing from ${migrationsDir}`);
      }
      if (row.checksum === null) {
        legacyRows.push({ name: row.name, checksum: file.checksum });
      } else if (row.checksum !== file.checksum) {
        throw new Error(
          `Migration checksum mismatch for ${row.name}: expected ${row.checksum}, got ${file.checksum}`,
        );
      }
    }

    if (legacyRows.length > 0) {
      await inTransaction(client, async () => {
        for (const row of legacyRows) {
          const updated = await client.query(
            'UPDATE schema_migrations SET checksum = $2 WHERE name = $1 AND checksum IS NULL',
            [row.name, row.checksum],
          );
          if (updated.rowCount !== 1) {
            throw new Error(`Could not baseline checksum for migration ${row.name}`);
          }
        }
      });
    }
    await client.query('ALTER TABLE schema_migrations ALTER COLUMN checksum SET NOT NULL');

    const newlyApplied: string[] = [];
    for (const file of files) {
      if (applied.has(file.name)) continue;
      try {
        await inTransaction(client, async () => {
          await client.query(file.sql);
          await client.query(
            'INSERT INTO schema_migrations(name, checksum) VALUES ($1, $2)',
            [file.name, file.checksum],
          );
        });
      } catch (error) {
        throw new Error(`Migration ${file.name} failed: ${errorMessage(error)}`, { cause: error });
      }
      newlyApplied.push(file.name);
    }
    return newlyApplied;
  } catch (error) {
    operationError = error;
    throw error;
  } finally {
    let unlockError: Error | undefined;
    if (lockHeld) {
      try {
        const unlocked = await client.query<{ unlocked: boolean }>(
          'SELECT pg_advisory_unlock($1, $2) AS unlocked',
          [MIGRATION_LOCK_NAMESPACE, MIGRATION_LOCK_KEY],
        );
        if (unlocked.rows[0]?.unlocked !== true) {
          throw new Error('Migration advisory lock was not held during unlock');
        }
      } catch (error) {
        unlockError = new Error(`Failed to release migration advisory lock: ${errorMessage(error)}`, {
          cause: error,
        });
      }
    }

    if (unlockError) client.release(unlockError);
    else client.release();
    if (unlockError && operationError === undefined) throw unlockError;
  }
}

// 独立运行：npm run migrate
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { initDb, closeDb } = await import('./db.js');
  const url = process.env.DATABASE_URL ?? (
    await (await import('./embedded.js')).startEmbeddedPostgres()
  );
  const pool = await initDb(url);
  const applied = await runMigrations(pool);
  console.log(applied.length ? `Applied: ${applied.join(', ')}` : 'Already up to date');
  await closeDb();
  process.exit(0);
}
