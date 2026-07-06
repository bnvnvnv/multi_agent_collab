import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';

export function hashApiKey(rawKey: string): string {
  return crypto.createHash('sha256').update(rawKey).digest('hex');
}

/** 本地开发 seed（08_operations/02_LOCAL_DEVELOPMENT_GUIDE.md §3）。幂等：已存在则跳过。 */
export async function runSeed(pool: pg.Pool): Promise<void> {
  const existing = await pool.query(`SELECT id FROM accounts WHERE display_name = 'demo-owner'`);
  if (existing.rows.length > 0) return;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const account = (
      await client.query(
        `INSERT INTO accounts (display_name, email) VALUES ('demo-owner', 'demo-owner@example.local') RETURNING id`,
      )
    ).rows[0];
    const apiKey = (
      await client.query(
        `INSERT INTO api_keys (account_id, name, key_hash, scopes)
         VALUES ($1, 'dev-key', $2, $3) RETURNING id`,
        [account.id, hashApiKey('dev-key'), ['*']],
      )
    ).rows[0];
    const agent = (
      await client.query(
        `INSERT INTO agent_identities (account_id, api_key_id, name, role)
         VALUES ($1, $2, 'local-dev-agent', 'developer') RETURNING id`,
        [account.id, apiKey.id],
      )
    ).rows[0];
    const project = (
      await client.query(
        `INSERT INTO projects (name, description, created_by_account_id)
         VALUES ('coupon-demo', '优惠券支付贯穿示例项目', $1) RETURNING id`,
        [account.id],
      )
    ).rows[0];
    await client.query(
      `INSERT INTO project_members (project_id, account_id, role) VALUES ($1, $2, 'owner')`,
      [project.id, account.id],
    );
    await client.query(
      `INSERT INTO repositories (project_id, name, git_url)
       VALUES ($1, 'order-service', 'https://git.example.local/demo/order-service.git')`,
      [project.id],
    );
    await client.query(
      `INSERT INTO canvas_views (project_id, name, view_type) VALUES ($1, 'default', 'project')`,
      [project.id],
    );
    await client.query(
      `INSERT INTO test_environment_pools (project_id, name, env_type, max_size)
       VALUES ($1, 'default-pool', 'postgres', 3)`,
      [project.id],
    );
    await client.query(
      `INSERT INTO test_environments (project_id, pool_id, name, env_type, connection)
       SELECT $1, id, 'env-' || n, 'postgres',
              jsonb_build_object('host','localhost','port',5433,'database','test_env_' || n)
       FROM test_environment_pools, generate_series(1,3) AS n
       WHERE project_id = $1`,
      [project.id],
    );
    await client.query('COMMIT');
    console.log('Seed 完成: demo-owner / coupon-demo / order-service / dev-key / local-dev-agent');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// 独立运行：npm run seed
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { initDb, closeDb } = await import('./db.js');
  const { startEmbeddedPostgres } = await import('./embedded.js');
  const { runMigrations } = await import('./migrate.js');
  const url = process.env.DATABASE_URL ?? (await startEmbeddedPostgres());
  const pool = await initDb(url);
  await runMigrations(pool);
  await runSeed(pool);
  await closeDb();
  process.exit(0);
}
