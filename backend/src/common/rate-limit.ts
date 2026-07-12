import { createHmac } from 'node:crypto';
import type { Request, Response, NextFunction, RequestHandler } from 'express';
import pg from 'pg';
import { getConfig, type RuntimeConfig } from '../config.js';
import { getPool, type Queryable } from '../database/db.js';
import { Errors } from './errors.js';

export const RATE_LIMIT_CLEANUP_LOCK_NAME = 'multi-agent-collab:rate-limit-cleanup:v1';

export const RATE_LIMIT_POLICIES = Object.freeze({
  registrationIp: 'registration_ip',
  loginFailureIp: 'login_failure_ip',
  loginFailureCredential: 'login_failure_credential',
  authenticatedRead: 'authenticated_read',
  authenticatedWrite: 'authenticated_write',
});

export interface RateLimitPolicy {
  name: string;
  limit: number;
  windowSeconds: number;
}

export interface RateLimitDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAt: string;
  retryAfter: number;
}

export interface RateLimitReservation {
  decision: RateLimitDecision;
  reference: {
    policy: string;
    subjectHash: string;
    windowStart: string;
  };
}

export interface RateLimitBatchReservation {
  allowed: boolean;
  decisions: RateLimitDecision[];
  reservations: RateLimitReservation[];
  deniedDecision: RateLimitDecision | null;
}

interface RateLimitRow {
  window_start: Date | string;
  request_count: number;
  allowed: boolean;
  remaining: number;
  reset_at: Date | string;
  retry_after: number;
}

interface RateLimitEntry {
  policy: RateLimitPolicy;
  subject: string;
}

const POLICY_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SUBJECT_MAX_BYTES = 8_192;
const CLEANUP_BATCH_MAX = 10_000;

function decodeHmacKey(value: string | Buffer): Buffer {
  if (Buffer.isBuffer(value)) {
    if (value.length !== 32) throw new Error('RATE_LIMIT_HMAC_KEY 必须恰好为 32 字节');
    return Buffer.from(value);
  }
  if (/^[0-9a-fA-F]{64}$/.test(value)) return Buffer.from(value, 'hex');
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    const decoded = Buffer.from(value, 'base64');
    if (decoded.length === 32) return decoded;
  }
  throw new Error('RATE_LIMIT_HMAC_KEY 必须是 64 位 hex 或解码后 32 字节的 base64');
}

function validatePolicy(policy: RateLimitPolicy): void {
  if (!POLICY_NAME_PATTERN.test(policy.name)) throw new Error('rate limit policy 名称不合法');
  if (!Number.isInteger(policy.limit) || policy.limit < 1 || policy.limit > 1_000_000) {
    throw new Error('rate limit 必须是 1..1000000 的整数');
  }
  if (!Number.isInteger(policy.windowSeconds) || policy.windowSeconds < 1 || policy.windowSeconds > 604_800) {
    throw new Error('rate limit windowSeconds 必须是 1..604800 的整数');
  }
}

function validateSubject(subject: string): void {
  const bytes = Buffer.byteLength(subject, 'utf8');
  if (bytes < 1 || bytes > SUBJECT_MAX_BYTES) throw new Error('rate limit subject 长度不合法');
}

function isoDate(value: Date | string, field: string): string {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new Error(`PostgreSQL 返回了非法 ${field}`);
  return date.toISOString();
}

function integer(value: unknown, field: string): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(parsed)) throw new Error(`PostgreSQL 返回了非法 ${field}`);
  return parsed;
}

function toReservation(row: RateLimitRow, policy: RateLimitPolicy, subjectHash: string): RateLimitReservation {
  const decision = {
    allowed: row.allowed,
    limit: policy.limit,
    remaining: integer(row.remaining, 'remaining'),
    resetAt: isoDate(row.reset_at, 'reset_at'),
    retryAfter: integer(row.retry_after, 'retry_after'),
  };
  return {
    decision,
    reference: {
      policy: policy.name,
      subjectHash,
      windowStart: isoDate(row.window_start, 'window_start'),
    },
  };
}

async function reserveHashed(
  db: Queryable,
  policy: RateLimitPolicy,
  subjectHash: string,
): Promise<RateLimitReservation> {
  const result = await db.query<RateLimitRow>(
    `WITH db_clock AS MATERIALIZED (
       SELECT transaction_timestamp() AS current_time
     ), bucket AS MATERIALIZED (
       SELECT db_clock.current_time,
              to_timestamp(floor(extract(epoch FROM db_clock.current_time) / $3::integer) * $3::integer) AS window_start
         FROM db_clock
     ), charged AS (
       INSERT INTO rate_limit_windows (
         policy, subject_hash, window_start, window_seconds, limit_value,
         request_count, expires_at, created_at, updated_at
       )
       SELECT $1, $2, bucket.window_start, $3, $4, 1,
              bucket.window_start + make_interval(secs => $3),
              bucket.current_time, bucket.current_time
         FROM bucket
       ON CONFLICT (policy, subject_hash, window_start) DO UPDATE
         SET request_count = LEAST(rate_limit_windows.request_count + 1, rate_limit_windows.limit_value + 1),
             updated_at = EXCLUDED.updated_at
       WHERE rate_limit_windows.window_seconds = EXCLUDED.window_seconds
         AND rate_limit_windows.limit_value = EXCLUDED.limit_value
       RETURNING window_start, request_count, expires_at
     )
     SELECT charged.window_start,
            charged.request_count,
            charged.request_count <= $4::integer AS allowed,
            GREATEST($4::integer - charged.request_count, 0)::integer AS remaining,
            charged.expires_at AS reset_at,
            GREATEST(1, ceil(extract(epoch FROM (charged.expires_at - bucket.current_time))))::integer AS retry_after
       FROM charged CROSS JOIN bucket`,
    [policy.name, subjectHash, policy.windowSeconds, policy.limit],
  );
  const row = result.rows[0];
  if (!row) {
    throw new Error(`rate limit policy ${policy.name} 的 limit/windowSeconds 在副本间不一致`);
  }
  return toReservation(row, policy, subjectHash);
}

async function refundReference(db: Queryable, reference: RateLimitReservation['reference']): Promise<boolean> {
  const result = await db.query<{ refunded: boolean }>(
    `WITH decremented AS (
       UPDATE rate_limit_windows
          SET request_count = request_count - 1,
              updated_at = transaction_timestamp()
        WHERE policy = $1 AND subject_hash = $2 AND window_start = $3::timestamptz
          AND request_count > 1
        RETURNING TRUE AS refunded
     ), removed AS (
       DELETE FROM rate_limit_windows
        WHERE policy = $1 AND subject_hash = $2 AND window_start = $3::timestamptz
          AND request_count = 1
          AND NOT EXISTS (SELECT 1 FROM decremented)
        RETURNING TRUE AS refunded
     )
     SELECT refunded FROM decremented
     UNION ALL
     SELECT refunded FROM removed`,
    [reference.policy, reference.subjectHash, reference.windowStart],
  );
  return result.rows.length === 1 && result.rows[0].refunded === true;
}

export class PostgresRateLimiter {
  private readonly hmacKey: Buffer;

  constructor(private readonly db: Queryable, hmacKey: string | Buffer) {
    this.hmacKey = decodeHmacKey(hmacKey);
  }

  hashSubject(subject: string): string {
    validateSubject(subject);
    return createHmac('sha256', this.hmacKey).update(subject, 'utf8').digest('hex');
  }

  async reserve(policy: RateLimitPolicy, subject: string): Promise<RateLimitReservation> {
    validatePolicy(policy);
    return reserveHashed(this.db, policy, this.hashSubject(subject));
  }

  async consume(policy: RateLimitPolicy, subject: string): Promise<RateLimitDecision> {
    return (await this.reserve(policy, subject)).decision;
  }

  async refund(reservation: RateLimitReservation): Promise<boolean> {
    return refundReference(this.db, reservation.reference);
  }

  async reserveMany(entries: RateLimitEntry[]): Promise<RateLimitBatchReservation> {
    if (entries.length < 1 || entries.length > 16) throw new Error('rate limit 批量预约数量必须是 1..16');
    const prepared = entries.map((entry, index) => {
      validatePolicy(entry.policy);
      return { ...entry, index, subjectHash: this.hashSubject(entry.subject) };
    });
    const unique = new Set(prepared.map((entry) => `${entry.policy.name}:${entry.subjectHash}`));
    if (unique.size !== prepared.length) throw new Error('rate limit 批量预约不允许重复 policy/subject');
    prepared.sort((left, right) => (
      left.policy.name.localeCompare(right.policy.name) || left.subjectHash.localeCompare(right.subjectHash)
    ));

    if (!(this.db instanceof pg.Pool)) {
      throw new Error('rate limit 批量预约需要 pg.Pool 以建立短事务');
    }
    const client = await this.db.connect();
    let released = false;
    try {
      await client.query('BEGIN');
      const reservations: RateLimitReservation[] = [];
      for (const entry of prepared) {
        reservations.push(await reserveHashed(client, entry.policy, entry.subjectHash));
      }
      const denied = reservations.find((reservation) => !reservation.decision.allowed);
      if (denied) {
        for (const reservation of [...reservations].reverse()) {
          if (!await refundReference(client, reservation.reference)) {
            throw new Error('rate limit 超限预约退款失败');
          }
        }
        await client.query('COMMIT');
        return {
          allowed: false,
          decisions: reservations.map((reservation) => reservation.decision),
          reservations: [],
          deniedDecision: denied.decision,
        };
      }
      await client.query('COMMIT');
      const restoredOrder = reservations
        .map((reservation, sortedIndex) => ({ reservation, originalIndex: prepared[sortedIndex].index }))
        .sort((left, right) => left.originalIndex - right.originalIndex)
        .map((entry) => entry.reservation);
      return {
        allowed: true,
        decisions: restoredOrder.map((reservation) => reservation.decision),
        reservations: restoredOrder,
        deniedDecision: null,
      };
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        client.release(error instanceof Error ? error : new Error(String(error)));
        released = true;
        throw error;
      }
      throw error;
    } finally {
      if (!released) client.release();
    }
  }

  async refundMany(reservations: RateLimitReservation[]): Promise<void> {
    if (reservations.length === 0) return;
    if (!(this.db instanceof pg.Pool)) throw new Error('rate limit 批量退款需要 pg.Pool');
    const ordered = [...reservations].sort((left, right) => (
      left.reference.policy.localeCompare(right.reference.policy)
      || left.reference.subjectHash.localeCompare(right.reference.subjectHash)
    ));
    const client = await this.db.connect();
    let released = false;
    try {
      await client.query('BEGIN');
      for (const reservation of ordered) {
        if (!await refundReference(client, reservation.reference)) {
          throw new Error('rate limit 预约不存在或已退款');
        }
      }
      await client.query('COMMIT');
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        client.release(error instanceof Error ? error : new Error(String(error)));
        released = true;
        throw error;
      }
      throw error;
    } finally {
      if (!released) client.release();
    }
  }
}

export interface CleanupRateLimitOptions {
  batchSize?: number;
  retentionSeconds?: number;
}

export interface CleanupRateLimitResult {
  lockAcquired: boolean;
  deleted: number;
  mayHaveMore: boolean;
}

export async function cleanupExpiredRateLimitWindows(
  pool: pg.Pool,
  options: CleanupRateLimitOptions = {},
): Promise<CleanupRateLimitResult> {
  const batchSize = options.batchSize ?? 1_000;
  const retentionSeconds = options.retentionSeconds ?? 300;
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > CLEANUP_BATCH_MAX) {
    throw new Error(`rate limit cleanup batchSize 必须是 1..${CLEANUP_BATCH_MAX} 的整数`);
  }
  if (!Number.isInteger(retentionSeconds) || retentionSeconds < 0 || retentionSeconds > 604_800) {
    throw new Error('rate limit cleanup retentionSeconds 必须是 0..604800 的整数');
  }

  const client = await pool.connect();
  let locked = false;
  let released = false;
  try {
    locked = (
      await client.query<{ locked: boolean }>(
        'SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked',
        [RATE_LIMIT_CLEANUP_LOCK_NAME],
      )
    ).rows[0]?.locked === true;
    if (!locked) return { lockAcquired: false, deleted: 0, mayHaveMore: false };
    const deleted = await client.query(
      `WITH expired AS (
         SELECT policy, subject_hash, window_start
           FROM rate_limit_windows
          WHERE expires_at <= transaction_timestamp() - make_interval(secs => $1)
          ORDER BY expires_at, policy, subject_hash, window_start
          LIMIT $2
          FOR UPDATE SKIP LOCKED
       )
       DELETE FROM rate_limit_windows target
        USING expired
        WHERE target.policy = expired.policy
          AND target.subject_hash = expired.subject_hash
          AND target.window_start = expired.window_start`,
      [retentionSeconds, batchSize],
    );
    const count = deleted.rowCount ?? 0;
    return { lockAcquired: true, deleted: count, mayHaveMore: count === batchSize };
  } finally {
    try {
      if (locked) {
        const unlocked = await client.query<{ unlocked: boolean }>(
          'SELECT pg_advisory_unlock(hashtextextended($1, 0)) AS unlocked',
          [RATE_LIMIT_CLEANUP_LOCK_NAME],
        );
        if (unlocked.rows[0]?.unlocked !== true) {
          const error = new Error('rate limit cleanup advisory lock release failed');
          client.release(error);
          released = true;
          throw error;
        }
      }
    } catch (error) {
      if (!released) {
        client.release(error instanceof Error ? error : new Error(String(error)));
        released = true;
      }
      throw error;
    } finally {
      if (!released) client.release();
    }
  }
}

function requestConfig(req: Request): RuntimeConfig {
  return (req.app.locals.runtimeConfig as RuntimeConfig | undefined) ?? getConfig();
}

function limiterForRequest(req: Request): PostgresRateLimiter {
  const key = requestConfig(req).rateLimitHmacKey;
  if (!key) throw Errors.serverConfiguration('RATE_LIMIT_HMAC_KEY 未配置，限流器拒绝处理请求');
  return new PostgresRateLimiter(getPool(), key);
}

function ipSubject(req: Request): string {
  if (!req.ip) throw Errors.serverConfiguration('无法确定请求来源 IP');
  return `ip:${req.ip}`;
}

function principalSubject(req: Request): string {
  if (req.auth.runnerId) return `runner:${req.auth.runnerId}`;
  if (req.auth.agentId) return `agent:${req.auth.agentId}`;
  return `account:${req.auth.accountId}`;
}

function policy(name: string, limit: number, windowSeconds: number): RateLimitPolicy {
  return { name, limit, windowSeconds };
}

export function setRateLimitHeaders(res: Response, decision: RateLimitDecision, includeRetryAfter = false): void {
  res.setHeader('RateLimit-Limit', String(decision.limit));
  res.setHeader('RateLimit-Remaining', String(decision.remaining));
  res.setHeader('RateLimit-Reset', String(decision.retryAfter));
  if (includeRetryAfter) res.setHeader('Retry-After', String(decision.retryAfter));
}

function enforceDecision(res: Response, decision: RateLimitDecision): void {
  setRateLimitHeaders(res, decision);
  if (!decision.allowed) throw Errors.rateLimited(decision);
}

export const registrationRateLimitMiddleware: RequestHandler = async (req, res, next) => {
  if (req.method !== 'POST' || req.path !== '/accounts') {
    next();
    return;
  }
  try {
    const config = requestConfig(req);
    const decision = await limiterForRequest(req).consume(
      policy(
        RATE_LIMIT_POLICIES.registrationIp,
        config.rateLimitRegistrationLimit,
        config.rateLimitRegistrationWindowSeconds,
      ),
      ipSubject(req),
    );
    enforceDecision(res, decision);
    next();
  } catch (error) {
    next(error);
  }
};

export const authenticatedRateLimitMiddleware: RequestHandler = async (req, res, next) => {
  try {
    const config = requestConfig(req);
    const read = ['GET', 'HEAD', 'OPTIONS'].includes(req.method);
    const decision = await limiterForRequest(req).consume(
      read
        ? policy(RATE_LIMIT_POLICIES.authenticatedRead, config.rateLimitReadLimit, config.rateLimitReadWindowSeconds)
        : policy(RATE_LIMIT_POLICIES.authenticatedWrite, config.rateLimitWriteLimit, config.rateLimitWriteWindowSeconds),
      principalSubject(req),
    );
    enforceDecision(res, decision);
    next();
  } catch (error) {
    next(error);
  }
};

export async function reserveLoginFailureLimits(req: Request, res: Response, rawCredential: string): Promise<{
  limiter: PostgresRateLimiter;
  reservations: RateLimitReservation[];
}> {
  const config = requestConfig(req);
  const limiter = limiterForRequest(req);
  const batch = await limiter.reserveMany([
    {
      policy: policy(
        RATE_LIMIT_POLICIES.loginFailureIp,
        config.rateLimitLoginFailureLimit,
        config.rateLimitLoginFailureWindowSeconds,
      ),
      subject: ipSubject(req),
    },
    {
      policy: policy(
        RATE_LIMIT_POLICIES.loginFailureCredential,
        config.rateLimitLoginFailureLimit,
        config.rateLimitLoginFailureWindowSeconds,
      ),
      subject: `credential:${rawCredential}`,
    },
  ]);
  const effectiveDecision = batch.deniedDecision ?? batch.decisions.reduce((strictest, decision) => (
    decision.remaining < strictest.remaining ? decision : strictest
  ));
  setRateLimitHeaders(res, effectiveDecision);
  if (!batch.allowed) {
    if (!batch.deniedDecision) throw Errors.serverConfiguration('登录限流器返回了不完整的拒绝结果');
    throw Errors.rateLimited(batch.deniedDecision);
  }
  if (batch.reservations.length !== 2) throw Errors.serverConfiguration('登录限流器返回了不完整的预约结果');
  return { limiter, reservations: batch.reservations };
}

export function startRateLimitCleanupService(
  pool: pg.Pool,
  options: Required<CleanupRateLimitOptions> & { intervalMs: number; onError?: (error: unknown) => void },
): () => Promise<void> {
  if (!Number.isInteger(options.intervalMs) || options.intervalMs < 1_000 || options.intervalMs > 3_600_000) {
    throw new Error('rate limit cleanup intervalMs 必须是 1000..3600000 的整数');
  }
  let stopped = false;
  let activeRun: Promise<void> | null = null;
  const run = (): Promise<void> => {
    if (stopped) return Promise.resolve();
    if (activeRun) return activeRun;
    activeRun = (async () => {
      try {
        await cleanupExpiredRateLimitWindows(pool, options);
      } catch (error) {
        options.onError?.(error);
      }
    })().finally(() => {
      activeRun = null;
    });
    return activeRun;
  };
  const timer = setInterval(() => void run(), options.intervalMs);
  timer.unref();
  void run();
  return async () => {
    stopped = true;
    clearInterval(timer);
    await activeRun;
  };
}
