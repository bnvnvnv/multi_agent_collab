import type { NextFunction, Request, RequestHandler, Response } from 'express';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type LogSink = (line: string, level: LogLevel) => void;

export interface StructuredLoggerOptions {
  silent?: boolean;
  sink?: LogSink;
  now?: () => Date;
}

export interface HttpMetricObservation {
  method: string;
  path: string;
  status: number;
  durationSeconds: number;
  errorCode: string | null;
}

export interface HttpMetricRecorder {
  observeHttpRequest(observation: HttpMetricObservation): void;
}

const REDACTED = '[REDACTED]';
const MAX_LOG_DEPTH = 6;
const MAX_LOG_STRING_LENGTH = 2_048;
const MAX_LOG_OBJECT_KEYS = 100;

function defaultSink(line: string, level: LogLevel): void {
  const output = level === 'error' || level === 'warn' ? process.stderr : process.stdout;
  output.write(`${line}\n`);
}

function isSensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  return normalized === 'body'
    || normalized.includes('authorization')
    || normalized.includes('cookie')
    || normalized.includes('apikey')
    || normalized.includes('rawkey')
    || normalized.includes('privatekey')
    || normalized.includes('idempotencykey')
    || normalized.includes('credential')
    || normalized.includes('csrf')
    || normalized.includes('password')
    || normalized.includes('secret')
    || normalized.includes('token');
}

export function redactLogText(value: string): string {
  const redacted = value
    .replace(/\bBearer\s+[^\s,;]+/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:mac|hs|st)_[A-Za-z0-9_-]+\b/g, REDACTED)
    .replace(/(postgres(?:ql)?:\/\/[^:\s/@]+:)[^@\s/]+@/gi, '$1[REDACTED]@')
    .replace(
      /((?:api[_-]?key|raw[_-]?key|private[_-]?key|idempotency[_-]?key|credential|csrf|password|secret|token)\s*[=:]\s*)[^\s,;]+/gi,
      `$1${REDACTED}`,
    );
  return redacted.length > MAX_LOG_STRING_LENGTH
    ? `${redacted.slice(0, MAX_LOG_STRING_LENGTH)}[TRUNCATED]`
    : redacted;
}

function sanitizeValue(value: unknown, key: string, depth: number, seen: WeakSet<object>): unknown {
  if (isSensitiveKey(key)) return REDACTED;
  if (value === null || value === undefined || typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'string') return redactLogText(value);
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Error) {
    const code = 'code' in value && typeof value.code === 'string' ? value.code : undefined;
    return {
      name: value.name,
      message: redactLogText(value.message),
      ...(code ? { code } : {}),
    };
  }
  if (typeof value !== 'object') return String(value);
  if (Buffer.isBuffer(value) || ArrayBuffer.isView(value)) {
    return `[BINARY length=${value.byteLength}]`;
  }
  if (value instanceof ArrayBuffer) return `[BINARY length=${value.byteLength}]`;
  if (depth >= MAX_LOG_DEPTH) return '[TRUNCATED]';
  if (seen.has(value)) return '[CIRCULAR]';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.slice(0, 100).map((item) => sanitizeValue(item, '', depth + 1, seen));
    }
    const sanitized: Record<string, unknown> = {};
    for (const [childKey, childValue] of Object.entries(value).slice(0, MAX_LOG_OBJECT_KEYS)) {
      sanitized[childKey] = sanitizeValue(childValue, childKey, depth + 1, seen);
    }
    if (Object.keys(value).length > MAX_LOG_OBJECT_KEYS) sanitized._truncatedKeys = true;
    return sanitized;
  } finally {
    seen.delete(value);
  }
}

export function sanitizeLogFields(fields: Record<string, unknown>): Record<string, unknown> {
  return sanitizeValue(fields, '', 0, new WeakSet()) as Record<string, unknown>;
}

export class StructuredLogger {
  private readonly silent: boolean;
  private readonly sink: LogSink;
  private readonly now: () => Date;

  constructor(options: StructuredLoggerOptions = {}) {
    this.silent = options.silent ?? process.env.NODE_ENV === 'test';
    this.sink = options.sink ?? defaultSink;
    this.now = options.now ?? (() => new Date());
  }

  log(level: LogLevel, event: string, fields: Record<string, unknown> = {}): void {
    if (this.silent) return;
    const record = {
      ...sanitizeLogFields(fields),
      timestamp: this.now().toISOString(),
      level,
      event: redactLogText(event),
    };
    this.sink(JSON.stringify(record), level);
  }

  debug(event: string, fields?: Record<string, unknown>): void { this.log('debug', event, fields); }
  info(event: string, fields?: Record<string, unknown>): void { this.log('info', event, fields); }
  warn(event: string, fields?: Record<string, unknown>): void { this.log('warn', event, fields); }
  error(event: string, fields?: Record<string, unknown>): void { this.log('error', event, fields); }
}

export const appLogger = new StructuredLogger();

function normalizeTemplate(value: string): string {
  const path = value.split('?', 1)[0] || '/';
  const normalized = path
    .replace(/\/+/g, '/')
    .replace(/\/[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?=\/|$)/gi, '/:id')
    .replace(/\/\d+(?=\/|$)/g, '/:id')
    .replace(/\/[A-Za-z0-9_-]{32,}(?=\/|$)/g, '/:id');
  return normalized.length > 1 ? normalized.replace(/\/$/, '') : normalized;
}

export function normalizeHttpPath(req: Request): string {
  const routePath = req.route?.path;
  if (typeof routePath !== 'string') return '/unmatched';
  const baseUrl = req.baseUrl && req.baseUrl !== '/' ? req.baseUrl : '';
  return normalizeTemplate(`${baseUrl}${routePath.startsWith('/') ? routePath : `/${routePath}`}`);
}

export function principalCategory(req: Request): 'anonymous' | 'account' | 'agent' | 'runner' {
  const auth = req.auth;
  if (!auth) return 'anonymous';
  if (auth.runnerId) return 'runner';
  if (auth.agentId) return 'agent';
  return 'account';
}

export function createHttpObservabilityMiddleware(options: {
  logger?: StructuredLogger;
  metrics?: HttpMetricRecorder;
  logRequests?: boolean;
} = {}): RequestHandler {
  const logger = options.logger ?? appLogger;
  const logRequests = options.logRequests ?? true;
  return (req: Request, res: Response, next: NextFunction) => {
    const startedAt = process.hrtime.bigint();
    let recorded = false;
    const record = (aborted: boolean) => {
      if (recorded) return;
      recorded = true;
      const durationSeconds = Number(process.hrtime.bigint() - startedAt) / 1_000_000_000;
      const status = aborted ? 499 : res.statusCode;
      const path = normalizeHttpPath(req);
      const errorCode = typeof res.locals.errorCode === 'string' ? res.locals.errorCode : null;
      options.metrics?.observeHttpRequest({ method: req.method, path, status, durationSeconds, errorCode });
      if (!logRequests) return;
      const fields = {
        requestId: req.requestId ?? null,
        method: req.method,
        path,
        status,
        durationMs: Math.round(durationSeconds * 100_000) / 100,
        principal: principalCategory(req),
        errorCode,
        aborted,
      };
      if (status >= 500) logger.error('http_request', fields);
      else if (status >= 400) logger.warn('http_request', fields);
      else logger.info('http_request', fields);
    };
    res.once('finish', () => record(false));
    res.once('close', () => {
      if (!res.writableEnded) record(true);
    });
    next();
  };
}
