import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import pg from 'pg';
import { parse as parseCsv } from 'csv-parse/sync';

const execFileAsync = promisify(execFile);
const PROVIDER_NAME = 'docker-postgres';
const DEFAULT_IMAGE = 'postgres:16.4-alpine';
const DEFAULT_HEALTH_TIMEOUT_MS = 60_000;
const DEFAULT_NETWORK = 'macs-testenv-internal';

export interface DatabaseCredentials {
  username: string;
  password: string;
}

export interface PublicDatabaseConnection {
  host: string;
  port: number;
  database: string;
}

export interface ProvisionedEnvironment {
  providerName: typeof PROVIDER_NAME;
  resourceId: string;
  connection: { database: PublicDatabaseConnection };
  credentials: { database: DatabaseCredentials };
  providerState: Record<string, unknown>;
}

export interface SnapshotDataset {
  table: string;
  format: 'sql' | 'json' | 'csv';
  data: string;
  rowCount?: number;
}

export interface SnapshotApplyResult {
  validated: boolean;
  tables: Array<{ table: string; expectedRowCount: number | null; actualRowCount: number | null }>;
}

export interface ManagedEnvironmentResource {
  resourceId: string;
  environmentId: string;
  generation: number;
  health: string;
}

function intEnv(name: string, fallback: number, min: number, max: number): number {
  const parsed = Number(process.env[name] ?? fallback);
  return Number.isFinite(parsed) ? Math.min(max, Math.max(min, Math.floor(parsed))) : fallback;
}

async function docker(args: string[], timeout = 30_000, extraEnv: NodeJS.ProcessEnv = {}): Promise<string> {
  try {
    const { stdout } = await execFileAsync('docker', args, {
      timeout,
      maxBuffer: 4 * 1024 * 1024,
      encoding: 'utf8',
      env: { ...process.env, ...extraEnv },
    });
    return stdout.trim();
  } catch (error) {
    const detail = typeof error === 'object' && error !== null && 'stderr' in error
      ? String((error as { stderr?: unknown }).stderr ?? '').trim()
      : '';
    throw new Error(detail.slice(0, 2_000) || 'Docker provider command failed');
  }
}

async function dockerWithInput(args: string[], input: string, timeout = 30_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('docker', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`docker command timed out after ${timeout}ms`));
    }, timeout);
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(Buffer.concat(stdout).toString('utf8').trim());
      else reject(new Error(Buffer.concat(stderr).toString('utf8').trim() || `docker exited ${code}`));
    });
    child.stdin.end(input);
  });
}

function sqlLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

async function ensureInternalNetwork(): Promise<string> {
  const network = process.env.TEST_ENV_DOCKER_NETWORK?.trim() || DEFAULT_NETWORK;
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(network)) {
    throw new Error('TEST_ENV_DOCKER_NETWORK is not a valid Docker network name');
  }
  try {
    await docker(['network', 'inspect', network], 5_000);
  } catch {
    try {
      await docker([
        'network', 'create', '--driver', 'bridge', '--internal',
        '--label', 'macs.test-environment-network=true', network,
      ], 10_000);
    } catch (error) {
      // Another backend instance may have created the shared network concurrently.
      await docker(['network', 'inspect', network], 5_000).catch(() => { throw error; });
    }
  }
  const properties = JSON.parse(
    await docker(['network', 'inspect', '--format', '{{json .}}', network], 5_000),
  ) as { Internal?: boolean; Labels?: Record<string, string> | null };
  if (properties.Internal !== true || properties.Labels?.['macs.test-environment-network'] !== 'true') {
    throw new Error(`Docker network ${network} must be internal and carry the managed-network label`);
  }
  return network;
}

async function containerAddress(resourceId: string, network: string): Promise<string> {
  const networks = JSON.parse(
    await docker(['inspect', '--format', '{{json .NetworkSettings.Networks}}', resourceId], 5_000),
  ) as Record<string, { IPAddress?: string }>;
  const address = networks[network]?.IPAddress;
  if (!address) throw new Error(`cannot determine PostgreSQL address on internal network ${network}`);
  return address;
}

async function connectPostgres(config: pg.ClientConfig, timeoutMs = 15_000): Promise<pg.Client> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    const client = new pg.Client(config);
    try {
      await client.connect();
      await client.query('SELECT 1');
      return client;
    } catch (error) {
      lastError = error;
      await client.end().catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }
  throw lastError instanceof Error ? lastError : new Error('PostgreSQL connection failed');
}

function qualifiedIdentifier(value: string): string {
  const parts = value.split('.');
  if (parts.length > 2 || parts.some((part) => !/^[A-Za-z_][A-Za-z0-9_$]*$/.test(part))) {
    throw new Error(`invalid PostgreSQL identifier: ${value}`);
  }
  return parts.map((part) => `"${part.replaceAll('"', '""')}"`).join('.');
}

function plainRecord(value: unknown, table: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`dataset ${table} contains a non-object row`);
  }
  return value as Record<string, unknown>;
}

async function tableExists(client: pg.Client, table: string): Promise<boolean> {
  return (await client.query('SELECT to_regclass($1) IS NOT NULL AS present', [table])).rows[0].present;
}

async function insertRows(client: pg.Client, table: string, rows: Record<string, unknown>[]): Promise<void> {
  if (!rows.length) return;
  const columns = Object.keys(rows[0]);
  if (!columns.length) throw new Error(`dataset ${table} has an empty row`);
  for (const row of rows) {
    const actual = Object.keys(row);
    if (actual.length !== columns.length || actual.some((column, index) => column !== columns[index])) {
      throw new Error(`dataset ${table} rows must use the same ordered columns`);
    }
  }
  const tableSql = qualifiedIdentifier(table);
  const columnsSql = columns.map(qualifiedIdentifier).join(', ');
  const batchSize = 250;
  for (let offset = 0; offset < rows.length; offset += batchSize) {
    const batch = rows.slice(offset, offset + batchSize);
    const values: unknown[] = [];
    const tuples = batch.map((row) => {
      const placeholders = columns.map((column) => {
        values.push(row[column]);
        return `$${values.length}`;
      });
      return `(${placeholders.join(', ')})`;
    });
    await client.query(`INSERT INTO ${tableSql} (${columnsSql}) VALUES ${tuples.join(', ')}`, values);
  }
}

export class DockerPostgresProvider {
  readonly name = PROVIDER_NAME;

  async provision(environmentId: string, generation: number): Promise<ProvisionedEnvironment> {
    const image = process.env.TEST_ENV_POSTGRES_IMAGE?.trim() || DEFAULT_IMAGE;
    const adminUsername = 'macs_admin';
    const username = 'macs_runner';
    const database = 'macs_test';
    const adminPassword = crypto.randomBytes(32).toString('base64url');
    const password = crypto.randomBytes(32).toString('base64url');
    const name = `macs-testenv-${environmentId.slice(0, 8)}-${generation}`;
    const network = await ensureInternalNetwork();
    let resourceId: string | null = null;
    try {
      resourceId = await docker([
        'run', '--detach', '--rm',
        '--name', name,
        '--label', 'macs.test-environment=true',
        '--label', `macs.environment-id=${environmentId}`,
        '--label', `macs.generation=${generation}`,
        '--network', network,
        '--user', 'postgres:postgres',
        '--cap-drop', 'ALL',
        '--read-only',
        '--security-opt', 'no-new-privileges:true',
        '--pids-limit', process.env.TEST_ENV_DOCKER_PIDS_LIMIT ?? '256',
        '--memory', process.env.TEST_ENV_DOCKER_MEMORY ?? '384m',
        '--cpus', process.env.TEST_ENV_DOCKER_CPUS ?? '1.0',
        '--tmpfs', '/var/lib/postgresql/data:rw,noexec,nosuid,size=256m,uid=70,gid=70',
        '--tmpfs', '/var/run/postgresql:rw,nosuid,size=16m,uid=70,gid=70',
        '--tmpfs', '/tmp:rw,noexec,nosuid,size=32m,mode=1777',
        '--env', `POSTGRES_USER=${adminUsername}`,
        '--env', 'POSTGRES_PASSWORD',
        '--env', `POSTGRES_DB=${database}`,
        '--health-cmd', `pg_isready -U ${adminUsername} -d ${database}`,
        '--health-interval', '1s',
        '--health-timeout', '2s',
        '--health-retries', '30',
        image,
      ], intEnv('TEST_ENV_PROVISION_TIMEOUT_MS', 120_000, 10_000, 300_000), {
        POSTGRES_PASSWORD: adminPassword,
      });

      const deadline = Date.now() + intEnv(
        'TEST_ENV_HEALTH_TIMEOUT_MS',
        DEFAULT_HEALTH_TIMEOUT_MS,
        5_000,
        180_000,
      );
      let health = 'starting';
      while (Date.now() < deadline) {
        health = await docker(['inspect', '--format', '{{.State.Health.Status}}', resourceId], 5_000);
        if (health === 'healthy') break;
        if (health === 'unhealthy') throw new Error('PostgreSQL container became unhealthy');
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      if (health !== 'healthy') throw new Error('PostgreSQL container health check timed out');

      const host = await containerAddress(resourceId, network);
      const port = 5432;
      const bootstrap = await connectPostgres({
        host,
        port,
        database,
        user: adminUsername,
        password: adminPassword,
        connectionTimeoutMillis: 5_000,
      });
      try {
        await bootstrap.query(`CREATE ROLE ${username} LOGIN PASSWORD ${sqlLiteral(password)}
          NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`);
        await bootstrap.query(`REVOKE ALL ON DATABASE ${database} FROM PUBLIC`);
        await bootstrap.query(`GRANT CONNECT, TEMPORARY ON DATABASE ${database} TO ${username}`);
        await bootstrap.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
        await bootstrap.query(`GRANT USAGE, CREATE ON SCHEMA public TO ${username}`);
        await bootstrap.query(`ALTER ROLE ${username} SET statement_timeout = '30s'`);
        await bootstrap.query(`ALTER ROLE ${username} SET lock_timeout = '5s'`);
      } finally {
        await bootstrap.end();
      }
      return {
        providerName: PROVIDER_NAME,
        resourceId,
        connection: { database: { host, port, database } },
        credentials: { database: { username, password } },
        providerState: {
          image,
          containerName: name,
          network,
          health: 'healthy',
          credentialRole: 'restricted',
        },
      };
    } catch (error) {
      if (resourceId) await this.destroy(resourceId).catch(() => undefined);
      throw error;
    }
  }

  async destroy(resourceId: string): Promise<void> {
    try {
      await docker(['rm', '--force', resourceId], 30_000);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!/No such container/i.test(message)) throw error;
    }
  }

  async isHealthy(resourceId: string): Promise<boolean> {
    try {
      return (await docker(['inspect', '--format', '{{.State.Health.Status}}', resourceId], 5_000)) === 'healthy';
    } catch {
      return false;
    }
  }

  async listManagedResources(): Promise<ManagedEnvironmentResource[]> {
    const output = await docker([
      'ps', '--all', '--filter', 'label=macs.test-environment=true',
      '--format', '{{.ID}}\t{{.Label "macs.environment-id"}}\t{{.Label "macs.generation"}}',
    ], 10_000);
    if (!output) return [];
    const resources: ManagedEnvironmentResource[] = [];
    for (const line of output.split('\n')) {
      const [resourceId, environmentId, rawGeneration] = line.split('\t');
      const generation = Number(rawGeneration);
      if (!resourceId || !environmentId || !Number.isInteger(generation)) continue;
      let health = 'missing';
      try {
        health = await docker(['inspect', '--format', '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}', resourceId], 5_000);
      } catch {
        health = 'missing';
      }
      resources.push({ resourceId, environmentId, generation, health });
    }
    return resources;
  }

  async applySnapshot(
    connection: PublicDatabaseConnection,
    credentials: DatabaseCredentials,
    datasets: SnapshotDataset[],
    options: { cleanBeforeApply: boolean; validateAfterApply: boolean },
  ): Promise<SnapshotApplyResult> {
    const config: pg.ClientConfig = {
      host: connection.host,
      port: connection.port,
      database: connection.database,
      user: credentials.username,
      password: credentials.password,
      connectionTimeoutMillis: 3_000,
      statement_timeout: intEnv('TEST_ENV_SQL_TIMEOUT_MS', 30_000, 1_000, 120_000),
    };
    const client = await connectPostgres(config);
    try {
      await client.query('BEGIN');
      for (const dataset of datasets) {
        if (options.cleanBeforeApply && await tableExists(client, dataset.table)) {
          await client.query(`TRUNCATE TABLE ${qualifiedIdentifier(dataset.table)} RESTART IDENTITY CASCADE`);
        }
        if (dataset.format === 'sql') {
          await client.query(dataset.data);
          continue;
        }
        const parsed = dataset.format === 'json'
          ? JSON.parse(dataset.data) as unknown
          : parseCsv(dataset.data, { columns: true, skip_empty_lines: true, bom: true }) as unknown;
        if (!Array.isArray(parsed)) throw new Error(`dataset ${dataset.table} must decode to an array`);
        await insertRows(client, dataset.table, parsed.map((row) => plainRecord(row, dataset.table)));
      }

      const tables: SnapshotApplyResult['tables'] = [];
      for (const dataset of datasets) {
        let actualRowCount: number | null = null;
        if (await tableExists(client, dataset.table)) {
          actualRowCount = Number((await client.query(`SELECT count(*)::int AS count FROM ${qualifiedIdentifier(dataset.table)}`)).rows[0].count);
        }
        if (
          options.validateAfterApply
          && dataset.rowCount !== undefined
          && actualRowCount !== dataset.rowCount
        ) {
          throw new Error(
            `snapshot validation failed for ${dataset.table}: expected ${dataset.rowCount}, got ${actualRowCount ?? 'missing'}`,
          );
        }
        tables.push({ table: dataset.table, expectedRowCount: dataset.rowCount ?? null, actualRowCount });
      }
      await client.query('COMMIT');
      return { validated: options.validateAfterApply, tables };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      await client.end();
    }
  }
}

// Kept as a parameter-array process helper for operational diagnostics and future pg_dump use.
export const dockerCommandWithInput = dockerWithInput;
