import type { Request, Response, NextFunction, RequestHandler } from 'express';
import { z, ZodError, ZodType } from 'zod';
import { Errors } from './errors.js';

/** 列表统一分页（API 设计 §分页）：page/pageSize/sort，响应含 total。 */
export interface Pagination {
  page: number;
  pageSize: number;
  offset: number;
  sort?: string;
}

export function parsePagination(req: Request, maxPageSize = 200): Pagination {
  const page = Math.max(1, Number(req.query.page ?? 1) || 1);
  const pageSize = Math.min(maxPageSize, Math.max(1, Number(req.query.pageSize ?? 20) || 20));
  const sort = typeof req.query.sort === 'string' ? req.query.sort : undefined;
  return { page, pageSize, offset: (page - 1) * pageSize, sort };
}

export function listResponse<T>(items: T[], total: number, p: Pagination) {
  return { items, total, page: p.page, pageSize: p.pageSize };
}

export function parseBody<T extends ZodType>(schema: T, body: unknown): z.infer<T> {
  try {
    return schema.parse(body);
  } catch (err) {
    if (err instanceof ZodError) {
      throw Errors.validation('请求参数校验失败', {
        issues: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
    }
    throw err;
  }
}

/** async handler 包装，统一把异常交给错误中间件。 */
export function h(fn: (req: Request, res: Response) => Promise<void>): RequestHandler {
  return (req, res, next: NextFunction) => {
    fn(req, res).catch(next);
  };
}

/** Express 5 路径参数可能是 string | string[]，统一取 string。 */
export function pathParam(req: Request, name: string): string {
  const v = (req.params as Record<string, string | string[]>)[name];
  return Array.isArray(v) ? v[0] : v;
}
