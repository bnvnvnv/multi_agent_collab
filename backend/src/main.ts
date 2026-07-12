import type { Server } from 'node:http';
import { createApp, registerErrorHandler } from './app.js';
import { initializeConfig } from './config.js';
import { initDb, closeDb } from './database/db.js';
import { runMigrations } from './database/migrate.js';
import { runSeed } from './database/seed.js';
import { startEventService, stopEventService } from './modules/events/events.service.js';
import {
  startTestEnvironmentService,
  stopTestEnvironmentService,
} from './modules/test-env/test-env.controller.js';
import {
  startDocumentEditSessionService,
  stopDocumentEditSessionService,
} from './modules/document-edit/document-edit.controller.js';
import { getTestEnvironmentCapability } from './modules/test-env/capability.js';
import { startRateLimitCleanupService } from './common/rate-limit.js';
import { appLogger } from './observability/logger.js';
import {
  configureRuntimeWorker,
  disableRuntimeWorker,
  startRuntimeWorker,
  stopRuntimeWorker,
} from './observability/workers.js';

function intervalFromEnv(name: string, fallback: number, minimum: number, maximum: number): number {
  const value = Number(process.env[name] ?? fallback);
  return Number.isFinite(value) ? Math.min(maximum, Math.max(minimum, Math.floor(value))) : fallback;
}

async function main() {
  const config = initializeConfig();
  // embedded-postgres is a development-only dependency and is pruned from the
  // production image, so its module must not be loaded when DATABASE_URL exists.
  const embeddedPostgres = config.databaseUrl ? null : await import('./database/embedded.js');
  const url = config.databaseUrl ?? (await embeddedPostgres!.startEmbeddedPostgres());
  const pool = await initDb(url);
  const applied = await runMigrations(pool);
  if (applied.length) appLogger.info('database_migrations_applied', { count: applied.length, migrations: applied });
  if (config.seed) await runSeed(pool);
  else appLogger.info('database_seed_skipped', { reason: 'disabled' });

  const eventPollMs = intervalFromEnv('EVENT_WORKER_POLL_MS', 1_000, 50, 60_000);
  const documentEditPollMs = intervalFromEnv('DOCUMENT_EDIT_CLEANUP_MS', 15_000, 5_000, 60_000);
  const testEnvironmentPollMs = intervalFromEnv('TEST_ENV_RECYCLE_POLL_MS', 30_000, 5_000, 300_000);
  const testEnvironmentCapability = getTestEnvironmentCapability();
  configureRuntimeWorker('event_delivery', {
    required: true,
    maxStalenessMs: Math.max(30_000, eventPollMs * 3),
  });
  configureRuntimeWorker('document_edit', {
    required: true,
    maxStalenessMs: Math.max(60_000, documentEditPollMs * 3),
  });
  configureRuntimeWorker('test_environment', {
    required: testEnvironmentCapability.available,
    maxStalenessMs: Math.max(120_000, testEnvironmentPollMs * 3),
    reason: testEnvironmentCapability.reason,
  });
  if (!testEnvironmentCapability.available) {
    disableRuntimeWorker('test_environment', testEnvironmentCapability.reason);
  }

  const app = createApp(config);
  const { registerModules } = await import('./modules/index.js');
  registerModules(app);
  registerErrorHandler(app);
  const stopRateLimitCleanup = startRateLimitCleanupService(pool, {
    intervalMs: config.rateLimitCleanupIntervalMs,
    batchSize: config.rateLimitCleanupBatchSize,
    retentionSeconds: config.rateLimitCleanupRetentionSeconds,
    onError: (error) => appLogger.error('rate_limit_cleanup_failed', { error }),
  });
  // Worker 在无 SSE 连接、无新注册 Webhook 时也必须运行，才能从重启前的持久队列续投。
  await startRuntimeWorker('event_delivery', startEventService);
  if (testEnvironmentCapability.available) {
    await startRuntimeWorker('test_environment', startTestEnvironmentService);
  }
  await startRuntimeWorker('document_edit', startDocumentEditSessionService);

  const server: Server = app.listen(config.port, () => {
    appLogger.info('server_started', { port: config.port, environment: config.nodeEnv });
  });

  // ---- 优雅关闭 ----
  // SIGTERM/SIGINT：停止接收新连接 → 掐断存量连接（SSE 长连不掐断则 close 永不完成，
  // 客户端有指数退避重连）→ 关连接池。嵌入式 PG 是有意脱离进程的本地守护
  // （跨 dev watch 重启复用），默认不停；STOP_EMBEDDED_PG_ON_EXIT=true 显式开启。
  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    appLogger.info('server_shutdown_started', { signal });
    const forceExit = setTimeout(() => {
      appLogger.error('server_shutdown_timeout', { timeoutMs: 10_000 });
      process.exit(1);
    }, 10_000);
    forceExit.unref();
    server.close(() => {
      void (async () => {
        try {
          const stops = [
            stopRateLimitCleanup(),
            stopRuntimeWorker('document_edit', stopDocumentEditSessionService),
            stopRuntimeWorker('event_delivery', stopEventService),
          ];
          if (testEnvironmentCapability.available) {
            stops.push(stopRuntimeWorker('test_environment', stopTestEnvironmentService));
          }
          const stopResults = await Promise.allSettled(stops);
          await closeDb();
          if (embeddedPostgres && config.stopEmbeddedPostgresOnExit) {
            await embeddedPostgres.stopEmbeddedPostgres();
          }
          const failures = stopResults.filter((result) => result.status === 'rejected');
          appLogger.info('server_shutdown_completed', { workerStopFailures: failures.length });
          process.exit(failures.length ? 1 : 0);
        } catch (err) {
          appLogger.error('server_shutdown_failed', { error: err });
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
    appLogger.error('unhandled_rejection', { error: reason });
  });
  process.on('uncaughtException', (err) => {
    appLogger.error('uncaught_exception', { error: err });
    process.exit(1);
  });
}

main().catch((err) => {
  appLogger.error('server_start_failed', { error: err });
  process.exit(1);
});
