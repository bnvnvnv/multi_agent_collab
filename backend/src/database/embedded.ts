import fs from 'node:fs';
import { arch, platform } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import EmbeddedPostgres from 'embedded-postgres';
import pg from 'pg';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BACKEND_ROOT = path.resolve(__dirname, '../..');
const HOST = '127.0.0.1';
const PORT = parsePort(process.env.EMBEDDED_PG_PORT ?? '5433');
const USER = 'collab';
const PASSWORD = 'collab';
const DEFAULT_DATABASE = 'collab';
const DATA_DIR = path.join(
  BACKEND_ROOT,
  '.embedded-postgres',
  `${platform()}-${arch()}-${PORT}`,
);
const DATABASE_URL = `postgresql://${USER}:${PASSWORD}@${HOST}:${PORT}/${DEFAULT_DATABASE}`;

let embedded: EmbeddedPostgres | undefined;
let startPromise: Promise<string> | undefined;
let lastEmbeddedError = '';

function parsePort(value: string): number {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`EMBEDDED_PG_PORT 必须是 1-65535 的整数，实际为 ${value}`);
  }
  return port;
}

/**
 * 启动当前平台对应的嵌入式 PostgreSQL。
 *
 * `embedded-postgres` 会按 platform/arch 选择 optional dependency，不再自行拼接
 * Windows `.exe` 路径。CI 或受限环境应显式提供 TEST_DATABASE_URL/DATABASE_URL；
 * 嵌入式实例只作为无外部数据库时的本地开发回退。
 */
export async function startEmbeddedPostgres(): Promise<string> {
  if (!startPromise) {
    startPromise = start().catch((error: unknown) => {
      startPromise = undefined;
      throw error;
    });
  }
  return startPromise;
}

async function start(): Promise<string> {
  if (await isRunning()) {
    await ensureDatabase();
    return DATABASE_URL;
  }

  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    throw new Error(
      '嵌入式 PostgreSQL 不能从 root 私有目录安全启动；请为测试设置 TEST_DATABASE_URL，' +
        '为应用设置 DATABASE_URL。',
    );
  }

  lastEmbeddedError = '';
  embedded = new EmbeddedPostgres({
    databaseDir: DATA_DIR,
    port: PORT,
    user: USER,
    password: PASSWORD,
    authMethod: 'password',
    persistent: true,
    // Creating an OS user is an explicit opt-in because it mutates the host.
    createPostgresUser: process.env.EMBEDDED_PG_CREATE_USER === 'true',
    onLog: (message) => {
      if (process.env.DEBUG_EMBEDDED_PG === 'true') process.stderr.write(String(message));
    },
    onError: (error) => {
      lastEmbeddedError = error instanceof Error ? error.message : String(error);
      if (process.env.DEBUG_EMBEDDED_PG === 'true') console.error(error);
    },
  });

  try {
    if (!fs.existsSync(path.join(DATA_DIR, 'PG_VERSION'))) await embedded.initialise();
    await embedded.start();
    await ensureDatabase();
    return DATABASE_URL;
  } catch (cause) {
    embedded = undefined;
    const detail = cause instanceof Error
      ? cause.message
      : String(cause ?? (lastEmbeddedError || '未知错误'));
    throw new Error(
      `无法启动 ${platform()}/${arch()} 嵌入式 PostgreSQL: ${detail}. ` +
        '测试环境请优先设置 TEST_DATABASE_URL，应用运行请设置 DATABASE_URL。' +
        (typeof process.getuid === 'function' && process.getuid() === 0 ? ' 请使用 TEST_DATABASE_URL。' : ''),
      { cause },
    );
  }
}

export async function stopEmbeddedPostgres(): Promise<void> {
  const current = embedded;
  embedded = undefined;
  startPromise = undefined;
  if (current) await current.stop().catch(() => undefined);
}

async function isRunning(): Promise<boolean> {
  const client = new pg.Client({
    host: HOST,
    port: PORT,
    user: USER,
    password: PASSWORD,
    database: 'postgres',
    connectionTimeoutMillis: 1500,
  });
  try {
    await client.connect();
    return true;
  } catch {
    return false;
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function ensureDatabase(): Promise<void> {
  const client = new pg.Client({
    host: HOST,
    port: PORT,
    user: USER,
    password: PASSWORD,
    database: 'postgres',
  });
  await client.connect();
  try {
    const exists = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [DEFAULT_DATABASE]);
    if (exists.rows.length === 0) {
      await client.query(`CREATE DATABASE ${pg.escapeIdentifier(DEFAULT_DATABASE)}`);
    }
  } finally {
    await client.end();
  }
}

// E2E globalSetup 可直接启动这个文件作为长期宿主，无需 shell 或 `tsx -e`。
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startEmbeddedPostgres()
    .then((url) => console.log(`EMBEDDED_POSTGRES_READY ${url}`))
    .catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
}
