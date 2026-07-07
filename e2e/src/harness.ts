/**
 * E2E harness（vitest globalSetup）：
 * 1. 确保嵌入式 PostgreSQL 运行（复用 backend 的 startEmbeddedPostgres 逻辑，spawn `npx tsx`）；
 * 2. DROP/CREATE 全新 collab_e2e 库（参考 backend/src/test/setup.ts 的做法）；
 * 3. spawn 子进程 `npx tsx src/main.ts`（cwd=../backend，PORT=3100、DATABASE_URL 指向 collab_e2e、SEED=true）；
 * 4. 轮询 /health 就绪；teardown 时 kill 子进程（Windows 下 taskkill 杀进程树）。
 */
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BACKEND_DIR = path.resolve(__dirname, '../../backend');

const PG_PORT = Number(process.env.EMBEDDED_PG_PORT ?? 5433);
const PG_BASE = `postgres://collab:collab@localhost:${PG_PORT}`;
export const E2E_DB = 'collab_e2e';
export const PORT = 3100;
export const BASE_URL = `http://localhost:${PORT}/api/v1`;
export const DATABASE_URL = `${PG_BASE}/${E2E_DB}`;

let backend: ChildProcess | null = null;

async function pgReachable(): Promise<boolean> {
  const client = new pg.Client({ connectionString: `${PG_BASE}/postgres`, connectionTimeoutMillis: 1500 });
  try {
    await client.connect();
    await client.end();
    return true;
  } catch {
    await client.end().catch(() => undefined);
    return false;
  }
}

/** 嵌入式 PG 未运行则借 backend 的 startEmbeddedPostgres 拉起（spawn npx tsx，跑完即退出，pg 守护进程常驻）。 */
async function ensureEmbeddedPostgres(): Promise<void> {
  if (await pgReachable()) return;
  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      'npx',
      ['tsx', '-e', "import('./src/database/embedded.ts').then(m => m.startEmbeddedPostgres()).then(u => { console.log('PG_READY ' + u); process.exit(0); }).catch(e => { console.error(e); process.exit(1); })"],
      { cwd: BACKEND_DIR, shell: true, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let out = '';
    child.stdout?.on('data', (d) => (out += String(d)));
    child.stderr?.on('data', (d) => (out += String(d)));
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`嵌入式 PG 启动失败:\n${out}`))));
  });
  const deadline = Date.now() + 30_000;
  while (!(await pgReachable())) {
    if (Date.now() > deadline) throw new Error('嵌入式 PostgreSQL 启动超时');
    await new Promise((r) => setTimeout(r, 500));
  }
}

async function recreateDatabase(): Promise<void> {
  const admin = new pg.Client({ connectionString: `${PG_BASE}/postgres` });
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${E2E_DB} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${E2E_DB}`);
  } finally {
    await admin.end();
  }
}

async function waitForHealth(): Promise<void> {
  const deadline = Date.now() + 90_000;
  for (;;) {
    try {
      const res = await fetch(`${BASE_URL}/health`);
      if (res.ok) return;
    } catch {
      // not ready yet
    }
    if (Date.now() > deadline) throw new Error('后端 /health 就绪超时（90s）');
    await new Promise((r) => setTimeout(r, 500));
  }
}

export default async function setup(): Promise<() => Promise<void>> {
  await ensureEmbeddedPostgres();
  await recreateDatabase();

  backend = spawn('npx', ['tsx', 'src/main.ts'], {
    cwd: BACKEND_DIR,
    shell: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: String(PORT), DATABASE_URL, SEED: 'true' },
  });
  let bootLog = '';
  backend.stdout?.on('data', (d) => (bootLog += String(d)));
  backend.stderr?.on('data', (d) => (bootLog += String(d)));
  const exited = new Promise<never>((_, reject) => {
    backend?.on('exit', (code) => reject(new Error(`后端进程提前退出（code=${code}）:\n${bootLog}`)));
  });
  await Promise.race([waitForHealth(), exited]);
  console.log(`[e2e] backend ready at ${BASE_URL} (db=${E2E_DB})`);

  return async () => {
    if (backend?.pid) {
      if (process.platform === 'win32') {
        await new Promise<void>((resolve) => {
          execFile('taskkill', ['/pid', String(backend!.pid), '/T', '/F'], () => resolve());
        });
      } else {
        backend.kill('SIGTERM');
      }
    }
  };
}
