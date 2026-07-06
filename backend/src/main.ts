import { createApp, registerErrorHandler } from './app.js';
import { initDb } from './database/db.js';
import { runMigrations } from './database/migrate.js';
import { runSeed } from './database/seed.js';
import { startEmbeddedPostgres } from './database/embedded.js';

async function main() {
  const url = process.env.DATABASE_URL ?? (await startEmbeddedPostgres());
  const pool = await initDb(url);
  const applied = await runMigrations(pool);
  if (applied.length) console.log(`已应用迁移: ${applied.join(', ')}`);
  if (process.env.SEED !== 'false') await runSeed(pool);

  const app = createApp();
  const { registerModules } = await import('./modules/index.js');
  registerModules(app);
  registerErrorHandler(app);

  const port = Number(process.env.PORT ?? 3000);
  app.listen(port, () => {
    console.log(`Collab backend listening on http://localhost:${port}/api/v1`);
  });
}

main().catch((err) => {
  console.error('启动失败:', err);
  process.exit(1);
});
