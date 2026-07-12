import pg from 'pg';
import { appLogger } from '../observability/logger.js';

let pool: pg.Pool | null = null;

export function getPool(): pg.Pool {
  if (!pool) throw new Error('Database pool not initialised — call initDb() first');
  return pool;
}

export async function initDb(connectionString: string): Promise<pg.Pool> {
  pool = new pg.Pool({
    connectionString,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  });
  // 空闲连接的后台错误（如 PG 重启/网络闪断）默认以 'error' 事件抛出并崩掉进程；
  // 兜底记录即可——坏连接会被池丢弃，后续查询自动重建连接。
  pool.on('error', (err) => {
    appLogger.error('pg_pool_idle_connection_error', { error: err });
  });
  await pool.query('SELECT 1');
  return pool;
}

export async function closeDb(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = null;
  }
}

/** 事务包装：回调抛错则回滚。写操作必须走事务（编码规范 §5）。 */
export async function withTransaction<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export type Queryable = pg.Pool | pg.PoolClient;
