import express, { type Express, type Request, type Response, type NextFunction } from 'express';
import { AppError } from './common/errors.js';
import { requestContextMiddleware, requirePostIdempotencyKey, writeAudit } from './common/infra.js';
import { getConfig, type RuntimeConfig } from './config.js';
import { getPool } from './database/db.js';
import {
  appLogger,
  createHttpObservabilityMiddleware,
  normalizeHttpPath,
  principalCategory,
  StructuredLogger,
} from './observability/logger.js';
import { defaultMetrics, type ObservabilityMetrics } from './observability/metrics.js';
import { checkReadiness, type ReadinessDependencies } from './observability/readiness.js';

const READINESS_TIMEOUT_MS = 500;

export async function checkDatabaseReady(
  timeoutMs = READINESS_TIMEOUT_MS,
  check: () => Promise<unknown> = () => getPool().query('SELECT 1'),
): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      check(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('database readiness timeout')), timeoutMs);
      }),
    ]);
    return true;
  } catch {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function respondWithReadiness(res: Response, dependencies: ReadinessDependencies): Promise<void> {
  const readiness = await checkReadiness(dependencies);
  res.status(readiness.status === 'ok' ? 200 : 503).json(readiness);
}

export interface AppOptions {
  logger?: StructuredLogger;
  metrics?: ObservabilityMetrics;
  readiness?: ReadinessDependencies;
}

/**
 * Express 应用工厂。各业务模块在 Phase 2+ 通过 registerModules 挂载到 /api/v1。
 * 统一响应：成功直接返回资源 JSON；失败返回 { code, message, details }。
 */
export function createApp(config: RuntimeConfig = getConfig(), options: AppOptions = {}): Express {
  const app = express();
  const logger = options.logger ?? appLogger;
  const metrics = options.metrics ?? defaultMetrics;
  const readinessDependencies: ReadinessDependencies = {
    ...options.readiness,
    requireWorkers: options.readiness?.requireWorkers ?? config.nodeEnv === 'production',
  };
  app.disable('x-powered-by');
  app.locals.observabilityLogger = logger;
  app.locals.runtimeConfig = config;
  if (config.trustProxyHops > 0) app.set('trust proxy', config.trustProxyHops);
  app.get('/internal/metrics', (_req, res, next) => {
    void metrics.registry.metrics().then((body) => {
      res.setHeader('Cache-Control', 'no-store');
      res.type(metrics.registry.contentType).send(body);
    }, next);
  });
  app.use(createHttpObservabilityMiddleware({ logger, metrics, logRequests: config.logRequests }));
  app.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'none'; base-uri 'none'; frame-ancestors 'none'");
    res.setHeader('Permissions-Policy', 'camera=(), geolocation=(), microphone=()');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    if (config.publicProtocol === 'https') {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
  });
  app.use(requestContextMiddleware);
  app.use(express.json({ limit: '4mb' }));
  app.use((req, _res, next) => {
    const forwardedProtocol = req.headers['x-forwarded-proto'];
    if (
      config.trustProxyHops > 0
      && forwardedProtocol !== undefined
      && (typeof forwardedProtocol !== 'string' || !/^(?:http|https)$/.test(forwardedProtocol))
    ) {
      next(new AppError('INVALID_FORWARDED_PROTO', 400, 'X-Forwarded-Proto 必须由可信代理设置为 http 或 https'));
      return;
    }
    if (config.publicProtocol && forwardedProtocol && req.protocol !== config.publicProtocol) {
      next(new AppError('PUBLIC_ORIGIN_PROTOCOL_MISMATCH', 400, '代理协议与 PUBLIC_ORIGIN 不一致'));
      return;
    }
    const origin = req.get('origin');
    if (config.publicOrigin && origin && origin !== config.publicOrigin) {
      next(new AppError('ORIGIN_NOT_ALLOWED', 403, '请求 Origin 不受信任'));
      return;
    }
    if (config.publicProtocol && origin && req.protocol !== config.publicProtocol) {
      next(new AppError('PUBLIC_ORIGIN_PROTOCOL_MISMATCH', 400, '请求协议与 PUBLIC_ORIGIN 不一致'));
      return;
    }
    next();
  });
  app.use('/api/v1', requirePostIdempotencyKey);

  app.get('/api/v1/livez', (_req, res) => {
    res.json({ status: 'ok' });
  });
  app.get('/api/v1/readyz', (_req, res) => void respondWithReadiness(res, readinessDependencies));
  // 兼容旧探针路径，但不再返回假健康。
  app.get('/api/v1/health', (_req, res) => void respondWithReadiness(res, readinessDependencies));

  return app;
}

export function registerErrorHandler(app: Express): void {
  const logger = app.locals.observabilityLogger instanceof StructuredLogger
    ? app.locals.observabilityLogger
    : appLogger;
  app.use((_req: Request, res: Response) => {
    res.locals.errorCode = 'NOT_FOUND';
    res.status(404).json({ code: 'NOT_FOUND', message: '接口不存在', details: {} });
  });
  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppError) {
      res.locals.errorCode = err.code;
      if (err.code === 'RATE_LIMITED') {
        const limit = Number(err.details.limit);
        const remaining = Number(err.details.remaining);
        const retryAfter = Number(err.details.retryAfter);
        if (Number.isSafeInteger(limit) && limit > 0) res.setHeader('RateLimit-Limit', String(limit));
        if (Number.isSafeInteger(remaining) && remaining >= 0) {
          res.setHeader('RateLimit-Remaining', String(remaining));
        }
        if (Number.isSafeInteger(retryAfter) && retryAfter > 0) {
          res.setHeader('RateLimit-Reset', String(retryAfter));
          res.setHeader('Retry-After', String(retryAfter));
        }
      }
      const sendError = () => {
        res.status(err.httpStatus).json({ code: err.code, message: err.message, details: err.details });
      };
      // 401/403 使用独立写入：业务事务即使未开始或已回滚，拒绝事实仍可审计。
      if (err.httpStatus === 401 || err.httpStatus === 403) {
        const projectId = typeof err.details.projectId === 'string' ? err.details.projectId : null;
        void writeAudit(req.auth ?? null, {
          projectId,
          action: 'authorization.denied',
          success: false,
          errorCode: err.code,
          requestId: req.requestId,
          metadata: { method: req.method, path: `${req.baseUrl}${req.path}`, httpStatus: err.httpStatus },
        }).then(sendError, sendError);
        return;
      }
      sendError();
      return;
    }
    res.locals.errorCode = 'INTERNAL_ERROR';
    logger.error('http_unhandled_error', {
      requestId: req.requestId ?? null,
      method: req.method,
      path: normalizeHttpPath(req),
      principal: principalCategory(req),
      error: err,
    });
    res.status(500).json({ code: 'INTERNAL_ERROR', message: '服务器内部错误', details: {} });
  });
}
