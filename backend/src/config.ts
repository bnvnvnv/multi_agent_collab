import { z } from 'zod';

export type NodeEnvironment = 'development' | 'test' | 'production';

export interface RuntimeConfig {
  nodeEnv: NodeEnvironment;
  port: number;
  databaseUrl: string | null;
  seed: boolean;
  stopEmbeddedPostgresOnExit: boolean;
  logRequests: boolean;
  allowPublicAccountRegistration: boolean;
  bootstrapToken: string | null;
  idempotencyEncryptionKey: string | null;
  publicOrigin: string | null;
  publicProtocol: 'http' | 'https' | null;
  trustProxyHops: number;
  sessionCookieSecure: boolean;
  rateLimitHmacKey: string | null;
  rateLimitRegistrationLimit: number;
  rateLimitRegistrationWindowSeconds: number;
  rateLimitLoginFailureLimit: number;
  rateLimitLoginFailureWindowSeconds: number;
  rateLimitReadLimit: number;
  rateLimitReadWindowSeconds: number;
  rateLimitWriteLimit: number;
  rateLimitWriteWindowSeconds: number;
  rateLimitCleanupIntervalMs: number;
  rateLimitCleanupBatchSize: number;
  rateLimitCleanupRetentionSeconds: number;
}

const optionalTrimmedString = z.preprocess(
  (value) => typeof value === 'string' && value.trim() === '' ? undefined : value,
  z.string().trim().optional(),
);

const envBoolean = z.preprocess(
  (value) => typeof value === 'string' ? value.trim().toLowerCase() : value,
  z.union([z.boolean(), z.enum(['true', 'false'])]),
).transform((value) => value === true || value === 'true');

const optionalInteger = (fallback: number, minimum: number, maximum: number) => z.preprocess(
  (value) => typeof value === 'string' && value.trim() === '' ? undefined : value,
  z.coerce.number().int().min(minimum).max(maximum).default(fallback),
);

const rawConfigSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: optionalInteger(3000, 1, 65_535),
  DATABASE_URL: optionalTrimmedString,
  SEED: envBoolean.default(false),
  STOP_EMBEDDED_PG_ON_EXIT: envBoolean.default(false),
  LOG_REQUESTS: envBoolean.optional(),
  ALLOW_PUBLIC_ACCOUNT_REGISTRATION: envBoolean.default(false),
  BOOTSTRAP_TOKEN: optionalTrimmedString,
  IDEMPOTENCY_ENCRYPTION_KEY: optionalTrimmedString,
  PUBLIC_ORIGIN: optionalTrimmedString,
  TRUST_PROXY_HOPS: optionalInteger(0, 0, 10),
  SESSION_COOKIE_SECURE: envBoolean.optional(),
  RATE_LIMIT_HMAC_KEY: optionalTrimmedString,
  RATE_LIMIT_REGISTRATION_LIMIT: optionalInteger(5, 1, 1_000_000),
  RATE_LIMIT_REGISTRATION_WINDOW_SECONDS: optionalInteger(3_600, 1, 604_800),
  RATE_LIMIT_LOGIN_FAILURE_LIMIT: optionalInteger(20, 1, 1_000_000),
  RATE_LIMIT_LOGIN_FAILURE_WINDOW_SECONDS: optionalInteger(60, 1, 604_800),
  RATE_LIMIT_READ_LIMIT: optionalInteger(600, 1, 1_000_000),
  RATE_LIMIT_READ_WINDOW_SECONDS: optionalInteger(60, 1, 604_800),
  RATE_LIMIT_WRITE_LIMIT: optionalInteger(120, 1, 1_000_000),
  RATE_LIMIT_WRITE_WINDOW_SECONDS: optionalInteger(60, 1, 604_800),
  RATE_LIMIT_CLEANUP_INTERVAL_MS: optionalInteger(60_000, 1_000, 3_600_000),
  RATE_LIMIT_CLEANUP_BATCH_SIZE: optionalInteger(1_000, 1, 10_000),
  RATE_LIMIT_CLEANUP_RETENTION_SECONDS: optionalInteger(300, 0, 604_800),
}).passthrough().superRefine((config, context) => {
  if (config.DATABASE_URL && !isPostgresUrl(config.DATABASE_URL)) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['DATABASE_URL'],
      message: '必须是 postgres/postgresql URL',
    });
  }
  if (config.BOOTSTRAP_TOKEN && config.BOOTSTRAP_TOKEN.length < 32) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['BOOTSTRAP_TOKEN'],
      message: '至少需要 32 个字符',
    });
  }
  if (config.IDEMPOTENCY_ENCRYPTION_KEY && !isEncryptionKey(config.IDEMPOTENCY_ENCRYPTION_KEY)) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['IDEMPOTENCY_ENCRYPTION_KEY'],
      message: '必须是 64 位 hex 或解码后 32 字节的 base64',
    });
  }
  if (config.RATE_LIMIT_HMAC_KEY && !isEncryptionKey(config.RATE_LIMIT_HMAC_KEY)) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['RATE_LIMIT_HMAC_KEY'],
      message: '必须是 64 位 hex 或解码后 32 字节的 base64',
    });
  }
  const idempotencyKey = secretKeyBytes(config.IDEMPOTENCY_ENCRYPTION_KEY);
  const rateLimitKey = secretKeyBytes(config.RATE_LIMIT_HMAC_KEY);
  if (idempotencyKey && rateLimitKey && idempotencyKey.equals(rateLimitKey)) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['RATE_LIMIT_HMAC_KEY'],
      message: '必须使用独立于 IDEMPOTENCY_ENCRYPTION_KEY 的密钥',
    });
  }

  const origin = parsePublicOrigin(config.PUBLIC_ORIGIN);
  if (config.PUBLIC_ORIGIN && !origin) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['PUBLIC_ORIGIN'],
      message: '必须是无路径、查询或凭据的 http/https Origin',
    });
  }
  const secureCookie = config.SESSION_COOKIE_SECURE ?? origin?.protocol === 'https:';
  if (origin?.protocol === 'https:' && !secureCookie) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['SESSION_COOKIE_SECURE'],
      message: 'HTTPS PUBLIC_ORIGIN 必须启用 Secure Cookie',
    });
  }
  if (origin?.protocol === 'http:' && secureCookie) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['SESSION_COOKIE_SECURE'],
      message: 'HTTP PUBLIC_ORIGIN 必须显式禁用 Secure Cookie，否则浏览器无法登录',
    });
  }
  if (origin?.protocol === 'https:' && config.TRUST_PROXY_HOPS === 0) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['TRUST_PROXY_HOPS'],
      message: 'HTTPS 入口必须声明可信反向代理跳数',
    });
  }

  if (config.NODE_ENV === 'production') {
    if (!config.DATABASE_URL) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['DATABASE_URL'], message: '生产环境必填' });
    }
    if (!config.PUBLIC_ORIGIN) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['PUBLIC_ORIGIN'], message: '生产环境必填' });
    }
    if (!config.IDEMPOTENCY_ENCRYPTION_KEY) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['IDEMPOTENCY_ENCRYPTION_KEY'],
        message: '生产环境必填',
      });
    }
    if (!config.RATE_LIMIT_HMAC_KEY) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['RATE_LIMIT_HMAC_KEY'],
        message: '生产环境必填',
      });
    }
    if (!config.ALLOW_PUBLIC_ACCOUNT_REGISTRATION && !config.BOOTSTRAP_TOKEN) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['BOOTSTRAP_TOKEN'],
        message: '关闭公开注册时生产环境必填',
      });
    }
    if (config.SEED) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['SEED'], message: '生产环境禁止启用 seed' });
    }
  }
});

let initializedConfig: RuntimeConfig | undefined;

export function parseConfig(environment: NodeJS.ProcessEnv | Record<string, unknown>): RuntimeConfig {
  const parsed = rawConfigSchema.safeParse(environment);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `- ${issue.path.join('.') || 'environment'}: ${issue.message}`)
      .join('\n');
    throw new Error(`启动配置无效:\n${details}`);
  }
  const publicOrigin = parsePublicOrigin(parsed.data.PUBLIC_ORIGIN);
  return Object.freeze({
    nodeEnv: parsed.data.NODE_ENV,
    port: parsed.data.PORT,
    databaseUrl: parsed.data.DATABASE_URL ?? null,
    seed: parsed.data.SEED,
    stopEmbeddedPostgresOnExit: parsed.data.STOP_EMBEDDED_PG_ON_EXIT,
    logRequests: parsed.data.LOG_REQUESTS ?? parsed.data.NODE_ENV === 'production',
    allowPublicAccountRegistration: parsed.data.ALLOW_PUBLIC_ACCOUNT_REGISTRATION,
    bootstrapToken: parsed.data.BOOTSTRAP_TOKEN ?? null,
    idempotencyEncryptionKey: parsed.data.IDEMPOTENCY_ENCRYPTION_KEY ?? null,
    publicOrigin: publicOrigin?.origin ?? null,
    publicProtocol: publicOrigin ? (publicOrigin.protocol.slice(0, -1) as 'http' | 'https') : null,
    trustProxyHops: parsed.data.TRUST_PROXY_HOPS,
    sessionCookieSecure: parsed.data.SESSION_COOKIE_SECURE ?? publicOrigin?.protocol === 'https:',
    rateLimitHmacKey: parsed.data.RATE_LIMIT_HMAC_KEY ?? null,
    rateLimitRegistrationLimit: parsed.data.RATE_LIMIT_REGISTRATION_LIMIT,
    rateLimitRegistrationWindowSeconds: parsed.data.RATE_LIMIT_REGISTRATION_WINDOW_SECONDS,
    rateLimitLoginFailureLimit: parsed.data.RATE_LIMIT_LOGIN_FAILURE_LIMIT,
    rateLimitLoginFailureWindowSeconds: parsed.data.RATE_LIMIT_LOGIN_FAILURE_WINDOW_SECONDS,
    rateLimitReadLimit: parsed.data.RATE_LIMIT_READ_LIMIT,
    rateLimitReadWindowSeconds: parsed.data.RATE_LIMIT_READ_WINDOW_SECONDS,
    rateLimitWriteLimit: parsed.data.RATE_LIMIT_WRITE_LIMIT,
    rateLimitWriteWindowSeconds: parsed.data.RATE_LIMIT_WRITE_WINDOW_SECONDS,
    rateLimitCleanupIntervalMs: parsed.data.RATE_LIMIT_CLEANUP_INTERVAL_MS,
    rateLimitCleanupBatchSize: parsed.data.RATE_LIMIT_CLEANUP_BATCH_SIZE,
    rateLimitCleanupRetentionSeconds: parsed.data.RATE_LIMIT_CLEANUP_RETENTION_SECONDS,
  });
}

/** Real startup calls this once before any database or network side effect. */
export function initializeConfig(environment: NodeJS.ProcessEnv = process.env): RuntimeConfig {
  const config = parseConfig(environment);
  initializedConfig = config;
  return config;
}

/** Tests that instantiate Express directly retain environment-based compatibility. */
export function getConfig(): RuntimeConfig {
  return initializedConfig ?? parseConfig(process.env);
}

export function resetConfigForTests(): void {
  initializedConfig = undefined;
}

function isPostgresUrl(value: string): boolean {
  try {
    return ['postgres:', 'postgresql:'].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

function isEncryptionKey(value: string): boolean {
  return secretKeyBytes(value) !== null;
}

function secretKeyBytes(value: string | undefined): Buffer | null {
  if (!value) return null;
  if (/^[0-9a-fA-F]{64}$/.test(value)) return Buffer.from(value, 'hex');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return null;
  try {
    const decoded = Buffer.from(value, 'base64');
    return decoded.length === 32 ? decoded : null;
  } catch {
    return null;
  }
}

function parsePublicOrigin(value: string | undefined): URL | null {
  if (!value) return null;
  try {
    const parsed = new URL(value);
    if (!['http:', 'https:'].includes(parsed.protocol)) return null;
    if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) return null;
    return parsed;
  } catch {
    return null;
  }
}
