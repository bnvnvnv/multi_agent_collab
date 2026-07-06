import pg from 'pg';

let pool: pg.Pool | null = null;

export function getPool(): pg.Pool {
  if (!pool) throw new Error('Database pool not initialised — call initDb() first');
  return pool;
}

export async function initDb(connectionString: string): Promise<pg.Pool> {
  pool = new pg.Pool({ connectionString, max: 10 });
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
