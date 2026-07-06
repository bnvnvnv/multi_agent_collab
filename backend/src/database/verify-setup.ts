import { initDb, closeDb } from './db.js';

const pool = await initDb(process.env.DATABASE_URL ?? 'postgres://collab:collab@localhost:5433/collab');
const t = await pool.query(
  "SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema='public'",
);
const a = await pool.query('SELECT display_name FROM accounts');
const e = await pool.query('SELECT count(*)::int AS n FROM test_environments');
const m = await pool.query('SELECT name FROM schema_migrations ORDER BY name');
console.log('migrations:', m.rows.map((r) => r.name).join(', '));
console.log('tables:', t.rows[0].n);
console.log('accounts:', a.rows.map((r) => r.display_name).join(','));
console.log('test_environments:', e.rows[0].n);
await closeDb();
