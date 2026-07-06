import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const BACKEND_ROOT = path.resolve(__dirname, '../..');
const DATA_DIR = path.join(BACKEND_ROOT, '.pgdata');
const LOG_FILE = path.join(BACKEND_ROOT, '.pgdata.log');
const PORT = Number(process.env.EMBEDDED_PG_PORT ?? 5433);
const USER = 'collab';
const PASSWORD = 'collab';

/**
 * 本地无 Docker/PostgreSQL 时，用 @embedded-postgres/windows-x64 自带的真实 PG 17 二进制启动。
 * 不直接 spawn postgres.exe（管理员令牌会被拒绝），而是走 initdb/pg_ctl —— 它们在 Windows 上
 * 会自动切换到受限令牌运行（PostgreSQL restricted_token 机制）。
 */
export async function startEmbeddedPostgres(): Promise<string> {
  const binDir = findBinDir();
  const url = `postgres://${USER}:${PASSWORD}@localhost:${PORT}/collab`;

  if (!fs.existsSync(path.join(DATA_DIR, 'PG_VERSION'))) {
    const pwfile = path.join(BACKEND_ROOT, '.pgpass.tmp');
    fs.writeFileSync(pwfile, PASSWORD);
    try {
      await execFileAsync(path.join(binDir, 'initdb.exe'), [
        '-D', DATA_DIR, '-U', USER, '-A', 'password', `--pwfile=${pwfile}`, '-E', 'UTF8',
      ]);
    } finally {
      fs.rmSync(pwfile, { force: true });
    }
  }

  if (!(await isRunning())) {
    // 不能用 execFile 等待 pg_ctl：postgres 守护进程会继承 stdio 管道导致 promise 永不 resolve。
    // 改为 detached + ignore stdio 启动，然后轮询端口就绪。
    const child = spawn(
      path.join(binDir, 'pg_ctl.exe'),
      ['-D', DATA_DIR, '-l', LOG_FILE, '-w', '-o', `-p ${PORT}`, 'start'],
      { stdio: 'ignore', detached: true },
    );
    child.unref();
    const deadline = Date.now() + 30_000;
    while (!(await isRunning())) {
      if (Date.now() > deadline) throw new Error(`嵌入式 PostgreSQL 启动超时，日志见 ${LOG_FILE}`);
      await new Promise((r) => setTimeout(r, 500));
    }
  }

  await ensureDatabase();
  return url;
}

export async function stopEmbeddedPostgres(): Promise<void> {
  await execFileAsync(path.join(findBinDir(), 'pg_ctl.exe'), ['-D', DATA_DIR, '-m', 'fast', 'stop']).catch(
    () => undefined,
  );
}

function findBinDir(): string {
  const candidate = path.join(
    BACKEND_ROOT, 'node_modules', '@embedded-postgres', 'windows-x64', 'native', 'bin',
  );
  if (!fs.existsSync(path.join(candidate, 'pg_ctl.exe'))) {
    throw new Error(`未找到嵌入式 PostgreSQL 二进制: ${candidate}（请先 npm install）`);
  }
  return candidate;
}

async function isRunning(): Promise<boolean> {
  const client = new pg.Client({
    host: 'localhost', port: PORT, user: USER, password: PASSWORD, database: 'postgres',
    connectionTimeoutMillis: 1500,
  });
  try {
    await client.connect();
    await client.end();
    return true;
  } catch {
    await client.end().catch(() => undefined);
    return false;
  }
}

async function ensureDatabase(): Promise<void> {
  const client = new pg.Client({
    host: 'localhost', port: PORT, user: USER, password: PASSWORD, database: 'postgres',
  });
  await client.connect();
  try {
    const exists = await client.query(`SELECT 1 FROM pg_database WHERE datname = 'collab'`);
    if (exists.rows.length === 0) await client.query('CREATE DATABASE collab');
  } finally {
    await client.end();
  }
}
