import pg from 'pg';
import type { Express } from 'express';
import { createApp, registerErrorHandler } from '../app.js';
import { registerModules } from '../modules/index.js';
import { initDb, closeDb, getPool } from '../database/db.js';
import { runMigrations } from '../database/migrate.js';
import { runSeed } from '../database/seed.js';
import { startEmbeddedPostgres } from '../database/embedded.js';

const TEST_DB = 'collab_test';

/** 每个测试文件调用一次：全新 collab_test 库 + 迁移 + seed，返回可直接 supertest 的 app。 */
export async function createTestApp(): Promise<Express> {
  const baseUrl = process.env.DATABASE_URL ?? (await startEmbeddedPostgres());
  const admin = new pg.Client({ connectionString: baseUrl.replace(/\/[^/]+$/, '/postgres') });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${TEST_DB}`);
  await admin.end();

  const pool = await initDb(baseUrl.replace(/\/[^/]+$/, `/${TEST_DB}`));
  await runMigrations(pool);
  await runSeed(pool);

  const app = createApp();
  registerModules(app);
  registerErrorHandler(app);
  return app;
}

export async function destroyTestApp(): Promise<void> {
  await closeDb();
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
