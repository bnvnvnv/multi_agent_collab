import express, { type Express, type Request, type Response, type NextFunction } from 'express';
import { AppError } from './common/errors.js';
import { writeAudit } from './common/infra.js';

/**
 * Express 应用工厂。各业务模块在 Phase 2+ 通过 registerModules 挂载到 /api/v1。
 * 统一响应：成功直接返回资源 JSON；失败返回 { code, message, details }。
 */
export function createApp(): Express {
  const app = express();
  app.use(express.json({ limit: '4mb' }));

  // 请求日志：绝不输出 Authorization 头（编码规范 §1）
  app.use((req: Request, _res: Response, next: NextFunction) => {
    if (process.env.LOG_REQUESTS === 'true') {
      console.log(`${req.method} ${req.path}`);
    }
    next();
  });

  app.get('/api/v1/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  return app;
}

export function registerErrorHandler(app: Express): void {
  app.use((_req: Request, res: Response) => {
    res.status(404).json({ code: 'NOT_FOUND', message: '接口不存在', details: {} });
  });
  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppError) {
      // 鉴权/授权失败落审计（对抗审核 P1）：403 时已有 auth 上下文，记录被拒动作
      if (err.httpStatus === 403 && req.auth) {
        writeAudit(req.auth, {
          action: `${req.method} ${req.baseUrl}${req.path}`,
          success: false,
          errorCode: err.code,
        }).catch(() => undefined);
      }
      res.status(err.httpStatus).json({ code: err.code, message: err.message, details: err.details });
      return;
    }
    console.error('UNHANDLED_ERROR', err);
    res.status(500).json({ code: 'INTERNAL_ERROR', message: '服务器内部错误', details: {} });
  });
}
