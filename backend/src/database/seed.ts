import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';

export function hashApiKey(rawKey: string): string {
  return crypto.createHash('sha256').update(rawKey).digest('hex');
}

/** 任务模板种子（09 §6，Phase 5 拆分引擎）。幂等：按 key 冲突跳过，老库可重复补种。 */
async function seedTaskTemplates(pool: pg.Pool): Promise<void> {
  const templates = [
    {
      key: 'api-endpoint',
      name: 'API 接口实现',
      category: 'api',
      description: '实现单个 API 接口，包括参数校验、业务逻辑与错误处理',
      goalTemplate: '实现接口 {method} {endpoint}',
      boundaryTemplate: {
        inScope: ['{endpoint} 接口实现', '参数校验与错误处理'],
        outOfScope: ['前端页面', '历史数据迁移'],
      },
      completionCriteriaTemplate: ['接口通过全部必测用例', '通过代码评审'],
      impactAreaHints: [
        { areaType: 'api', areaKey: '{method}:{endpoint}', changeType: 'create' },
        { areaType: 'class', areaKey: '{entity}Controller', changeType: 'create' },
      ],
      defaultEstimatedHours: 4,
    },
    {
      key: 'data-migration',
      name: '数据表结构迁移',
      category: 'data',
      description: '创建/变更表结构并编写可重复执行的迁移脚本',
      goalTemplate: '创建/变更表 {table} 结构与迁移脚本',
      boundaryTemplate: { inScope: ['{table} 表结构与迁移脚本'], outOfScope: ['业务逻辑改造'] },
      completionCriteriaTemplate: ['迁移脚本可重复执行', '回滚脚本通过验证'],
      impactAreaHints: [{ areaType: 'table', areaKey: '{table}', changeType: 'create' }],
      defaultEstimatedHours: 3,
    },
    {
      key: 'page-component',
      name: '页面组件实现',
      category: 'page',
      description: '实现页面组件与交互逻辑',
      goalTemplate: '实现页面 {page} 组件与交互',
      boundaryTemplate: { inScope: ['{page} 页面组件'], outOfScope: ['后端接口实现'] },
      completionCriteriaTemplate: ['页面通过验收用例', '通过代码评审'],
      impactAreaHints: [{ areaType: 'page', areaKey: '{page}', changeType: 'create' }],
      defaultEstimatedHours: 4,
    },
  ];
  for (const t of templates) {
    await pool.query(
      `INSERT INTO task_templates (key, name, category, description, goal_template, boundary_template,
         completion_criteria_template, impact_area_hints, default_estimated_hours)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (key) DO NOTHING`,
      [
        t.key, t.name, t.category, t.description, t.goalTemplate,
        JSON.stringify(t.boundaryTemplate), JSON.stringify(t.completionCriteriaTemplate),
        JSON.stringify(t.impactAreaHints), t.defaultEstimatedHours,
      ],
    );
  }
}

/** 本地开发 seed（08_operations/02_LOCAL_DEVELOPMENT_GUIDE.md §3）。幂等：已存在则跳过。 */
export async function runSeed(pool: pg.Pool): Promise<void> {
  // 任务模板独立幂等（按 key），放在主体早退之前，保证已初始化的库也能补种
  await seedTaskTemplates(pool);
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
