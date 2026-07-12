import pg from 'pg';
import type { Express } from 'express';
import { createApp, registerErrorHandler } from '../app.js';
import { registerModules } from '../modules/index.js';
import { initDb, closeDb, getPool } from '../database/db.js';
import { runMigrations } from '../database/migrate.js';
import { runSeed } from '../database/seed.js';
import { startEmbeddedPostgres } from '../database/embedded.js';
import { createGitTestFixture, destroyGitTestFixture, setGitTestRepositoryId } from './git-fixture.js';

const TEST_DB = 'collab_test';
const TEST_ENV_OVERRIDES = {
  TEST_DIRECT_RESPONSES: 'true',
  IDEMPOTENCY_REQUIRE_POST: 'false',
  ALLOW_PUBLIC_ACCOUNT_REGISTRATION: 'true',
  GIT_VERIFIER_ALLOW_LOCAL: 'true',
  GIT_VERIFIER_HTTPS_ALLOWLIST: 'git.example.local,example.com',
  RATE_LIMIT_HMAC_KEY: '44'.repeat(32),
  RATE_LIMIT_REGISTRATION_LIMIT: '1000000',
  RATE_LIMIT_LOGIN_FAILURE_LIMIT: '1000000',
  RATE_LIMIT_READ_LIMIT: '1000000',
  RATE_LIMIT_WRITE_LIMIT: '1000000',
} as const;
const originalTestEnvironment = new Map<string, string | undefined>();

/** 每个测试文件调用一次：全新 collab_test 库 + 迁移 + seed，返回可直接 supertest 的 app。 */
export async function createTestApp(): Promise<Express> {
  for (const [key, value] of Object.entries(TEST_ENV_OVERRIDES)) {
    if (!originalTestEnvironment.has(key)) originalTestEnvironment.set(key, process.env[key]);
    process.env[key] = value;
  }
  const gitFixture = await createGitTestFixture();
  if (!originalTestEnvironment.has('GIT_VERIFIER_LOCAL_ROOT')) {
    originalTestEnvironment.set('GIT_VERIFIER_LOCAL_ROOT', process.env.GIT_VERIFIER_LOCAL_ROOT);
  }
  if (!originalTestEnvironment.has('GIT_VERIFIER_TEMP_ROOT')) {
    originalTestEnvironment.set('GIT_VERIFIER_TEMP_ROOT', process.env.GIT_VERIFIER_TEMP_ROOT);
  }
  process.env.GIT_VERIFIER_LOCAL_ROOT = gitFixture.root;
  process.env.GIT_VERIFIER_TEMP_ROOT = gitFixture.verifierTempRoot;
  const testUrl = await resolveTestDatabaseUrl();
  const { adminUrl, databaseName } = parseDatabaseUrl(testUrl);
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${pg.escapeIdentifier(databaseName)} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${pg.escapeIdentifier(databaseName)}`);
  } finally {
    await admin.end();
  }

  const pool = await initDb(testUrl);
  await runMigrations(pool);
  await runSeed(pool);
  const repository = await pool.query(
    `UPDATE repositories
        SET git_url = $1, default_branch = $2,
            git_verifier_config = jsonb_build_object('transportPolicy','local_test_only')
      WHERE name = 'order-service' RETURNING id`,
    [gitFixture.remoteUrl, 'main'],
  );
  setGitTestRepositoryId(repository.rows[0].id);

  const app = createApp();
  registerModules(app);
  registerErrorHandler(app);
  return app;
}

async function resolveTestDatabaseUrl(): Promise<string> {
  const explicitTestUrl = process.env.TEST_DATABASE_URL?.trim();
  if (explicitTestUrl) return explicitTestUrl;

  const baseUrl = process.env.DATABASE_URL?.trim() || (await startEmbeddedPostgres());
  const parsed = new URL(baseUrl);
  parsed.pathname = `/${TEST_DB}`;
  return parsed.toString();
}

function parseDatabaseUrl(connectionString: string): { adminUrl: string; databaseName: string } {
  let parsed: URL;
  try {
    parsed = new URL(connectionString);
  } catch (cause) {
    throw new Error('TEST_DATABASE_URL/DATABASE_URL 必须是合法的 PostgreSQL URL', { cause });
  }

  const databaseName = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
  if (!databaseName || ['postgres', 'template0', 'template1'].includes(databaseName)) {
    throw new Error(`测试数据库名不安全: ${databaseName || '（空）'}`);
  }
  parsed.pathname = '/postgres';
  return { adminUrl: parsed.toString(), databaseName };
}

export async function destroyTestApp(): Promise<void> {
  await closeDb();
  await destroyGitTestFixture();
  for (const [key, value] of originalTestEnvironment) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  originalTestEnvironment.clear();
}

/** seed 的 dev-key 对应鉴权头。 */
export const DEV_AUTH = { Authorization: 'Bearer dev-key' };

export async function seedIds(): Promise<{ accountId: string; projectId: string; repositoryId: string; apiKeyId: string }> {
  const pool = getPool();
  const account = (await pool.query(`SELECT id FROM accounts WHERE display_name='demo-owner'`)).rows[0];
  const project = (await pool.query(`SELECT id FROM projects WHERE name='coupon-demo'`)).rows[0];
  const repo = (await pool.query(`SELECT id FROM repositories WHERE name='order-service'`)).rows[0];
  const key = (await pool.query(`SELECT id FROM api_keys WHERE name='dev-key'`)).rows[0];
  return { accountId: account.id, projectId: project.id, repositoryId: repo.id, apiKeyId: key.id };
}
