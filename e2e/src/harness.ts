/**
 * E2E globalSetup：准备隔离数据库，使用 backend 本地 tsx CLI 启动服务，等待健康后运行场景。
 * 所有子进程均通过参数数组启动，不经过 shell，也不再执行 `tsx -e`。
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { createE2eGitFixture, destroyE2eGitFixture, type E2eGitFixture } from './git-fixture.js';
import {
  BASE_URL,
  DATABASE_URL,
  E2E_PORT,
  USES_EMBEDDED_DATABASE,
  databaseTarget,
} from './config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BACKEND_DIR = path.resolve(__dirname, '../../backend');
const backendRequire = createRequire(path.join(BACKEND_DIR, 'package.json'));
const TSX_CLI = backendRequire.resolve('tsx/cli');
const target = databaseTarget(DATABASE_URL);

let backend: ChildProcess | null = null;
let embeddedHost: ChildProcess | null = null;
let gitFixture: E2eGitFixture | null = null;

function spawnBackendTs(entrypoint: string, env: NodeJS.ProcessEnv = process.env): ChildProcess {
  return spawn(process.execPath, [TSX_CLI, entrypoint], {
    cwd: BACKEND_DIR,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
    env,
  });
}

function captureOutput(child: ChildProcess): () => string {
  let output = '';
  const append = (chunk: unknown) => {
    output = `${output}${String(chunk)}`.slice(-40_000);
  };
  child.stdout?.on('data', append);
  child.stderr?.on('data', append);
  return () => output;
}

function childFailure(child: ChildProcess, label: string, output: () => string): Promise<never> {
  return new Promise((_, reject) => {
    child.once('error', (error) => reject(new Error(`${label}启动失败: ${error.message}\n${output()}`)));
    child.once('exit', (code, signal) => {
      reject(new Error(`${label}提前退出（code=${code}, signal=${signal ?? 'none'}）:\n${output()}`));
    });
  });
}

async function pgReachable(): Promise<boolean> {
  const client = new pg.Client({ connectionString: target.adminUrl, connectionTimeoutMillis: 1500 });
  try {
    await client.connect();
    return true;
  } catch {
    return false;
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function waitUntil(
  check: () => Promise<boolean>,
  timeoutMs: number,
  errorMessage: () => string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(errorMessage());
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

async function ensureDatabaseServer(): Promise<void> {
  if (await pgReachable()) return;
  if (!USES_EMBEDDED_DATABASE) {
    throw new Error(
      `无法连接测试 PostgreSQL ${target.safeLabel}。请检查 E2E_DATABASE_URL、TEST_DATABASE_URL 或 DATABASE_URL。`,
    );
  }

  embeddedHost = spawnBackendTs('src/database/embedded.ts');
  const embeddedLog = captureOutput(embeddedHost);
  await Promise.race([
    waitUntil(
      pgReachable,
      45_000,
      () => `嵌入式 PostgreSQL 启动超时（45s）:\n${embeddedLog()}`,
    ),
    childFailure(embeddedHost, '嵌入式 PostgreSQL', embeddedLog),
  ]);
}

async function recreateDatabase(): Promise<void> {
  const admin = new pg.Client({ connectionString: target.adminUrl });
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${pg.escapeIdentifier(target.databaseName)} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${pg.escapeIdentifier(target.databaseName)}`);
  } finally {
    await admin.end();
  }
}

async function waitForHealth(): Promise<boolean> {
  try {
    const response = await fetch(`${BASE_URL}/health`);
    return response.ok;
  } catch {
    return false;
  }
}

async function terminate(child: ChildProcess | null, label: string): Promise<void> {
  if (!child?.pid || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    await new Promise<void>((resolve) => {
      execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], () => resolve());
    });
    return;
  }

  child.kill('SIGTERM');
  const exited = new Promise<boolean>((resolve) => child.once('exit', () => resolve(true)));
  let timeout: NodeJS.Timeout | undefined;
  const graceful = await Promise.race([
    exited,
    new Promise<boolean>((resolve) => {
      timeout = setTimeout(() => resolve(false), 12_000);
    }),
  ]);
  if (timeout) clearTimeout(timeout);
  if (!graceful && child.exitCode === null) {
    child.kill('SIGKILL');
    await new Promise<void>((resolve) => child.once('exit', () => resolve()));
  }
  if (!graceful) console.warn(`[e2e] ${label}未在 12s 内退出，已强制终止`);
}

export default async function setup(): Promise<() => Promise<void>> {
  try {
    await ensureDatabaseServer();
    await recreateDatabase();
    gitFixture = await createE2eGitFixture();
    process.env.E2E_GIT_REMOTE_URL = gitFixture.remoteUrl;
    process.env.E2E_GIT_BRANCH = gitFixture.branch;
    process.env.E2E_GIT_HEAD_COMMIT_SHA = gitFixture.headCommitSha;
    process.env.E2E_GIT_CHANGED_FILE = gitFixture.changedFile;

    backend = spawnBackendTs('src/main.ts', {
      ...process.env,
      PORT: String(E2E_PORT),
      DATABASE_URL,
      SEED: 'true',
      ALLOW_PUBLIC_ACCOUNT_REGISTRATION: 'true',
      IDEMPOTENCY_REQUIRE_POST: 'true',
      IDEMPOTENCY_ENCRYPTION_KEY: '4f469ecf5758ca0695977625ce88692257ca6fe2d8bb846b1bdb6be4ce2a793d',
      RATE_LIMIT_HMAC_KEY: randomBytes(32).toString('hex'),
      RATE_LIMIT_REGISTRATION_LIMIT: '1000000',
      RATE_LIMIT_LOGIN_FAILURE_LIMIT: '1000000',
      RATE_LIMIT_READ_LIMIT: '1000000',
      RATE_LIMIT_WRITE_LIMIT: '1000000',
      GIT_VERIFIER_ALLOW_LOCAL: 'true',
      GIT_VERIFIER_LOCAL_ROOT: gitFixture.root,
      GIT_VERIFIER_TEMP_ROOT: gitFixture.verifierTempRoot,
    });
    const backendLog = captureOutput(backend);
    await Promise.race([
      waitUntil(
        waitForHealth,
        90_000,
        () => `后端 /health 就绪超时（90s）:\n${backendLog()}`,
      ),
      childFailure(backend, '后端', backendLog),
    ]);
    console.log(`[e2e] backend ready at ${BASE_URL} (db=${target.safeLabel})`);
  } catch (error) {
    await terminate(backend, '后端');
    await terminate(embeddedHost, '嵌入式 PostgreSQL');
    await destroyE2eGitFixture(gitFixture);
    gitFixture = null;
    throw error;
  }

  return async () => {
    await terminate(backend, '后端');
    await terminate(embeddedHost, '嵌入式 PostgreSQL');
    await destroyE2eGitFixture(gitFixture);
    gitFixture = null;
  };
}
