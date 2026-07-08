import type { Server } from 'node:http';
import { createApp, registerErrorHandler } from './app.js';
import { initDb, closeDb } from './database/db.js';
import { runMigrations } from './database/migrate.js';
import { runSeed } from './database/seed.js';
import { startEmbeddedPostgres, stopEmbeddedPostgres } from './database/embedded.js';

/**
 * Seed 策略（R2 工程 P1：seed 会植入固定 dev-key，生产环境等于自带后门）：
 * - 显式 SEED=true → 执行；显式 SEED=false → 跳过；
 * - 未显式指定时，仅本地嵌入式 PG 开发模式（无 DATABASE_URL）默认执行，
 *   外部数据库（含 docker compose / 生产）一律默认跳过。
 */
function shouldSeed(usingEmbeddedPg: boolean): boolean {
  const flag = process.env.SEED;
  if (flag === 'true') return true;
  if (flag === 'false') return false;
  return usingEmbeddedPg;
}

async function main() {
  const usingEmbeddedPg = !process.env.DATABASE_URL;
  const url = process.env.DATABASE_URL ?? (await startEmbeddedPostgres());
  const pool = await initDb(url);
  const applied = await runMigrations(pool);
  if (applied.length) console.log(`已应用迁移: ${applied.join(', ')}`);
  if (shouldSeed(usingEmbeddedPg)) await runSeed(pool);
  else console.log('Seed 跳过（外部数据库默认不注入演示数据与 dev-key；显式 SEED=true 可开启）');

  const app = createApp();
  const { registerModules } = await import('./modules/index.js');
  registerModules(app);
  registerErrorHandler(app);

  const port = Number(process.env.PORT ?? 3000);
  const server: Server = app.listen(port, () => {
    console.log(`Collab backend listening on http://localhost:${port}/api/v1`);
  });

  // ---- 优雅关闭（R2 工程 P1）----
  // SIGTERM/SIGINT：停止接收新连接 → 掐断存量连接（SSE 长连不掐断则 close 永不完成，
  // 客户端有指数退避重连）→ 关连接池。嵌入式 PG 是有意脱离进程的本地守护
  // （跨 dev watch 重启复用），默认不停；STOP_EMBEDDED_PG_ON_EXIT=true 显式开启。
  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`收到 ${signal}，开始优雅关闭…`);
    const forceExit = setTimeout(() => {
      console.error('优雅关闭超时（10s），强制退出');
      process.exit(1);
    }, 10_000);
    forceExit.unref();
    server.close(() => {
      void (async () => {
        try {
          await closeDb();
          if (usingEmbeddedPg && process.env.STOP_EMBEDDED_PG_ON_EXIT === 'true') {
            await stopEmbeddedPostgres();
          }
          console.log('优雅关闭完成');
          process.exit(0);
        } catch (err) {
          console.error('关闭清理失败:', err);
          process.exit(1);
        }
      })();
    });
    server.closeAllConnections?.();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  // 未处理 rejection 只记录不崩（业务层已统一 AppError；此处兜住漏网的异步错误）；
  // uncaughtException 记录后按 Node 默认语义退出，交由进程管理器拉起。
  process.on('unhandledRejection', (reason) => {
    console.error('UNHANDLED_REJECTION', reason);
  });
  process.on('uncaughtException', (err) => {
    console.error('UNCAUGHT_EXCEPTION', err);
    process.exit(1);
  });
}

main().catch((err) => {
  console.error('启动失败:', err);
  process.exit(1);
});
