import { getPool } from '../database/db.js';
import { getLocalMigrationManifest, type MigrationManifestEntry } from '../database/migrate.js';
import { getRuntimeWorkerSnapshots, type RuntimeWorkerSnapshot } from './workers.js';

export const READINESS_BUDGET_MS = 500;

export type ReadinessCheckStatus = 'ok' | 'unavailable';

export interface ReadinessResult {
  status: ReadinessCheckStatus;
  checks: {
    database: ReadinessCheckStatus;
    migrations: ReadinessCheckStatus;
    workers: ReadinessCheckStatus;
  };
  details: {
    database: { reason: string | null };
    migrations: {
      reason: string | null;
      latestLocal: string | null;
      latestApplied: string | null;
      affectedMigration: string | null;
      pendingCount: number;
    };
    workers: {
      required: boolean;
      items: Array<{
        name: RuntimeWorkerSnapshot['name'];
        state: RuntimeWorkerSnapshot['state'];
        reason: string | null;
        lastSuccessAgeMs: number | null;
      }>;
    };
    durationMs: number;
  };
}

interface QueryResult {
  rows: Array<Record<string, unknown>>;
}

export interface ReadinessDependencies {
  query?: (text: string, values?: unknown[]) => Promise<QueryResult>;
  getMigrationManifest?: () => MigrationManifestEntry[];
  getWorkerSnapshots?: (now: number) => RuntimeWorkerSnapshot[];
  requireWorkers?: boolean;
  timeoutMs?: number;
  now?: () => number;
}

interface StorageInspection {
  database: ReadinessCheckStatus;
  databaseReason: string | null;
  migrations: ReadinessCheckStatus;
  migrationsReason: string | null;
  latestLocal: MigrationManifestEntry | null;
  latestApplied: MigrationManifestEntry | null;
  affectedMigration: string | null;
  pendingCount: number;
}

const TIMEOUT = Symbol('readiness-timeout');

function latest(entries: MigrationManifestEntry[]): MigrationManifestEntry | null {
  return entries.length ? entries[entries.length - 1] : null;
}

async function inspectStorage(
  query: (text: string, values?: unknown[]) => Promise<QueryResult>,
  getManifest: () => MigrationManifestEntry[],
): Promise<StorageInspection> {
  let local: MigrationManifestEntry[] = [];
  let localManifestReason: string | null = null;
  try {
    local = getManifest();
  } catch {
    localManifestReason = 'local_manifest_unavailable';
  }
  const latestLocal = latest(local);
  if (!latestLocal && !localManifestReason) localManifestReason = 'local_migrations_empty';

  let table: QueryResult;
  try {
    table = await query(`SELECT 1 AS database_ok, to_regclass('public.schema_migrations')::text AS migrations_table`);
  } catch {
    return {
      database: 'unavailable',
      databaseReason: 'query_failed',
      migrations: 'unavailable',
      migrationsReason: 'database_unavailable',
      latestLocal,
      latestApplied: null,
      affectedMigration: null,
      pendingCount: local.length,
    };
  }
  if (!table.rows[0]?.migrations_table) {
    return {
      database: 'ok',
      databaseReason: null,
      migrations: 'unavailable',
      migrationsReason: 'schema_migrations_missing',
      latestLocal,
      latestApplied: null,
      affectedMigration: null,
      pendingCount: local.length,
    };
  }
  if (localManifestReason) {
    return {
      database: 'ok',
      databaseReason: null,
      migrations: 'unavailable',
      migrationsReason: localManifestReason,
      latestLocal,
      latestApplied: null,
      affectedMigration: null,
      pendingCount: 0,
    };
  }

  let appliedRows: Array<Record<string, unknown>>;
  try {
    appliedRows = (await query('SELECT name, checksum FROM schema_migrations ORDER BY name')).rows;
  } catch {
    return {
      database: 'ok',
      databaseReason: null,
      migrations: 'unavailable',
      migrationsReason: 'schema_query_failed',
      latestLocal,
      latestApplied: null,
      affectedMigration: null,
      pendingCount: local.length,
    };
  }
  const applied = appliedRows.map((row) => ({
    name: typeof row.name === 'string' ? row.name : '',
    checksum: typeof row.checksum === 'string' ? row.checksum : '',
  }));
  const latestApplied = latest(applied);
  const localByName = new Map(local.map((entry) => [entry.name, entry]));
  const appliedByName = new Map(applied.map((entry) => [entry.name, entry]));

  const missingFile = applied.find((entry) => !localByName.has(entry.name));
  if (missingFile) {
    return {
      database: 'ok', databaseReason: null, migrations: 'unavailable',
      migrationsReason: 'migration_file_missing', latestLocal, latestApplied,
      affectedMigration: missingFile.name, pendingCount: 0,
    };
  }
  const mismatch = applied.find((entry) => localByName.get(entry.name)?.checksum !== entry.checksum);
  if (mismatch) {
    return {
      database: 'ok', databaseReason: null, migrations: 'unavailable',
      migrationsReason: 'migration_checksum_mismatch', latestLocal, latestApplied,
      affectedMigration: mismatch.name, pendingCount: 0,
    };
  }
  const pending = local.filter((entry) => !appliedByName.has(entry.name));
  if (pending.length) {
    return {
      database: 'ok', databaseReason: null, migrations: 'unavailable',
      migrationsReason: 'schema_behind', latestLocal, latestApplied,
      affectedMigration: pending[0].name, pendingCount: pending.length,
    };
  }
  return {
    database: 'ok',
    databaseReason: null,
    migrations: 'ok',
    migrationsReason: null,
    latestLocal,
    latestApplied,
    affectedMigration: null,
    pendingCount: 0,
  };
}

export async function checkReadiness(dependencies: ReadinessDependencies = {}): Promise<ReadinessResult> {
  const now = dependencies.now ?? Date.now;
  const startedAt = now();
  const timeoutMs = Math.min(
    READINESS_BUDGET_MS,
    Math.max(1, Math.floor(dependencies.timeoutMs ?? READINESS_BUDGET_MS)),
  );
  const workerItems = (dependencies.getWorkerSnapshots ?? getRuntimeWorkerSnapshots)(startedAt);
  const requireWorkers = dependencies.requireWorkers ?? false;
  const workersReady = !requireWorkers || workerItems.every((worker) => worker.ready);
  const publicWorkers = workerItems.map((worker) => {
    let reason = worker.reason;
    if (worker.required && !worker.ready) {
      if (worker.state !== 'running') reason = `state_${worker.state}`;
      else if (worker.lastSuccessAgeMs === null) reason = 'never_succeeded';
      else reason = 'last_success_stale';
    }
    return {
      name: worker.name,
      state: worker.state,
      reason,
      lastSuccessAgeMs: worker.lastSuccessAgeMs,
    };
  });
  const query = dependencies.query ?? ((text: string, values?: unknown[]) => getPool().query(text, values));
  const storagePromise = inspectStorage(query, dependencies.getMigrationManifest ?? getLocalMigrationManifest);
  let timer: NodeJS.Timeout | undefined;
  const storage = await Promise.race([
    storagePromise,
    new Promise<typeof TIMEOUT>((resolve) => {
      timer = setTimeout(() => resolve(TIMEOUT), timeoutMs);
    }),
  ]);
  if (timer) clearTimeout(timer);

  const inspected: StorageInspection = storage === TIMEOUT ? {
    database: 'unavailable',
    databaseReason: 'timeout',
    migrations: 'unavailable',
    migrationsReason: 'timeout',
    latestLocal: null,
    latestApplied: null,
    affectedMigration: null,
    pendingCount: 0,
  } : storage;
  const checks = {
    database: inspected.database,
    migrations: inspected.migrations,
    workers: workersReady ? 'ok' as const : 'unavailable' as const,
  };
  const ready = Object.values(checks).every((status) => status === 'ok');
  return {
    status: ready ? 'ok' : 'unavailable',
    checks,
    details: {
      database: { reason: inspected.databaseReason },
      migrations: {
        reason: inspected.migrationsReason,
        latestLocal: inspected.latestLocal?.name ?? null,
        latestApplied: inspected.latestApplied?.name ?? null,
        affectedMigration: inspected.affectedMigration,
        pendingCount: inspected.pendingCount,
      },
      workers: { required: requireWorkers, items: publicWorkers },
      durationMs: Math.max(0, now() - startedAt),
    },
  };
}
