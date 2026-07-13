import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import {
  createGitTestFixture,
  destroyGitTestFixture,
  type GitTestFixture,
} from '../../../backend/src/test/git-fixture.js';
import {
  BROWSER_API_URL,
  BROWSER_APP_URL,
  BROWSER_BACKEND_PORT,
  BROWSER_DATABASE_TARGET,
  BROWSER_DATABASE_URL,
  BROWSER_HOST,
  BROWSER_VITE_PORT,
  USES_EMBEDDED_BROWSER_DATABASE,
} from './config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BACKEND_DIR = path.resolve(__dirname, '../../../backend');
const FRONTEND_DIR = path.resolve(__dirname, '../../../frontend');
const backendRequire = createRequire(path.join(BACKEND_DIR, 'package.json'));
const frontendRequire = createRequire(path.join(FRONTEND_DIR, 'package.json'));
const TSX_CLI = backendRequire.resolve('tsx/cli');
const VITE_CLI = path.resolve(path.dirname(frontendRequire.resolve('vite')), '../../bin/vite.js');

let backend: ChildProcess | null = null;
let frontend: ChildProcess | null = null;
let embeddedHost: ChildProcess | null = null;
let gitFixture: GitTestFixture | null = null;

function spawnNode(entrypoint: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): ChildProcess {
  return spawn(process.execPath, [entrypoint, ...args], {
    cwd,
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

async function waitUntil(
  check: () => Promise<boolean>,
  timeoutMs: number,
  errorMessage: () => string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(errorMessage());
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
}

async function canConnectToPostgres(): Promise<boolean> {
  const client = new pg.Client({
    connectionString: BROWSER_DATABASE_TARGET.adminUrl,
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

async function ensureDatabaseServer(): Promise<void> {
  if (await canConnectToPostgres()) return;
  if (!USES_EMBEDDED_BROWSER_DATABASE) {
    throw new Error(`无法连接浏览器测试数据库服务器 ${BROWSER_DATABASE_TARGET.safeLabel}`);
  }

  embeddedHost = spawnNode(TSX_CLI, ['src/database/embedded.ts'], BACKEND_DIR, process.env);
  const log = captureOutput(embeddedHost);
  await Promise.race([
    waitUntil(canConnectToPostgres, 45_000, () => `嵌入式 PostgreSQL 启动超时:\n${log()}`),
    childFailure(embeddedHost, '嵌入式 PostgreSQL', log),
  ]);
}

async function recreateBrowserDatabase(): Promise<void> {
  const client = new pg.Client({ connectionString: BROWSER_DATABASE_TARGET.adminUrl });
  await client.connect();
  try {
    const name = pg.escapeIdentifier(BROWSER_DATABASE_TARGET.databaseName);
    await client.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await client.query(`CREATE DATABASE ${name}`);
  } finally {
    await client.end();
  }
}

async function urlIsReady(url: string): Promise<boolean> {
  try {
    const response = await fetch(url);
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
    console.warn(`[browser-e2e] ${label}未在 12s 内退出，已强制终止`);
  }
}

export default async function globalSetup(): Promise<() => Promise<void>> {
  try {
    await ensureDatabaseServer();
    await recreateBrowserDatabase();
    gitFixture = await createGitTestFixture();
    process.env.BROWSER_GIT_REMOTE_URL = gitFixture.remoteUrl;
    process.env.BROWSER_GIT_BRANCH = gitFixture.branch;
    process.env.BROWSER_GIT_HEAD_COMMIT_SHA = gitFixture.headCommitSha;
    process.env.BROWSER_GIT_CHANGED_FILE = gitFixture.changedFile;

    backend = spawnNode(TSX_CLI, ['src/main.ts'], BACKEND_DIR, {
      ...process.env,
      NODE_ENV: 'test',
      PORT: String(BROWSER_BACKEND_PORT),
      DATABASE_URL: BROWSER_DATABASE_URL,
      SEED: 'false',
      ALLOW_PUBLIC_ACCOUNT_REGISTRATION: 'true',
      IDEMPOTENCY_REQUIRE_POST: 'true',
      IDEMPOTENCY_ENCRYPTION_KEY: '4f469ecf5758ca0695977625ce88692257ca6fe2d8bb846b1bdb6be4ce2a793d',
      GIT_VERIFIER_ALLOW_LOCAL: 'true',
      GIT_VERIFIER_LOCAL_ROOT: gitFixture.root,
      GIT_VERIFIER_TEMP_ROOT: gitFixture.verifierTempRoot,
      RATE_LIMIT_HMAC_KEY: randomBytes(32).toString('hex'),
      RATE_LIMIT_REGISTRATION_LIMIT: '1000000',
      RATE_LIMIT_LOGIN_FAILURE_LIMIT: '1000000',
      RATE_LIMIT_READ_LIMIT: '1000000',
      RATE_LIMIT_WRITE_LIMIT: '1000000',
    });
    const backendLog = captureOutput(backend);
    await Promise.race([
      waitUntil(
        () => urlIsReady(`${BROWSER_API_URL}/health`),
        90_000,
        () => `浏览器测试后端启动超时:\n${backendLog()}`,
      ),
      childFailure(backend, '浏览器测试后端', backendLog),
    ]);

    frontend = spawnNode(
      VITE_CLI,
      ['--host', BROWSER_HOST, '--port', String(BROWSER_VITE_PORT), '--strictPort'],
      FRONTEND_DIR,
      {
        ...process.env,
        VITE_API_PROXY: `http://${BROWSER_HOST}:${BROWSER_BACKEND_PORT}`,
      },
    );
    const frontendLog = captureOutput(frontend);
    await Promise.race([
      waitUntil(
        () => urlIsReady(`${BROWSER_APP_URL}/api/v1/health`),
        60_000,
        () => `浏览器测试 Vite 启动超时:\n${frontendLog()}`,
      ),
      childFailure(frontend, '浏览器测试 Vite', frontendLog),
    ]);
    console.log(
      `[browser-e2e] ready app=${BROWSER_APP_URL} api=${BROWSER_API_URL} db=${BROWSER_DATABASE_TARGET.safeLabel}`,
    );
  } catch (error) {
    await terminate(frontend, 'Vite');
    await terminate(backend, '后端');
    await terminate(embeddedHost, '嵌入式 PostgreSQL');
    await destroyGitTestFixture();
    gitFixture = null;
    throw error;
  }

  return async () => {
    await terminate(frontend, 'Vite');
    await terminate(backend, '后端');
    await terminate(embeddedHost, '嵌入式 PostgreSQL');
    await destroyGitTestFixture();
    gitFixture = null;
  };
}
