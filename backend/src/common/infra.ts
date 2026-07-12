import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Request, Response, NextFunction } from 'express';
import type pg from 'pg';
import { getPool, withTransaction, type Queryable } from '../database/db.js';
import { Errors } from './errors.js';

declare global {
  namespace Express {
    interface Request {
      requestId: string;
    }
  }
}

interface RequestContext {
  requestId: string;
  method: string;
  path: string;
  ip: string | null;
  userAgent: string | null;
  idempotencyKey: string | null;
}

const requestContext = new AsyncLocalStorage<RequestContext>();

function headerValue(value: string | string[] | undefined): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function shouldUseDirectResponse(req: Request): boolean {
  if (process.env.TEST_DIRECT_RESPONSES === 'true') return true;
  return new Set([
    '/api/v1/health',
    '/api/v1/livez',
    '/api/v1/readyz',
    '/api/v1/events/stream',
  ]).has(req.path);
}

function installResponseEnvelope(req: Request, res: Response): void {
  if (shouldUseDirectResponse(req)) return;
  const directJson = res.json.bind(res);
  res.json = ((body: unknown) => {
    if (body && typeof body === 'object' && 'success' in body && 'requestId' in body) {
      return directJson(body);
    }
    if (res.statusCode >= 400) {
      const error = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
      return directJson({
        success: false,
        data: null,
        error: {
          code: typeof error.code === 'string' ? error.code : 'HTTP_ERROR',
          message: typeof error.message === 'string' ? error.message : '请求失败',
          details: error.details && typeof error.details === 'object' ? error.details : {},
        },
        requestId: req.requestId,
      });
    }
    return directJson({ success: true, data: body, error: null, requestId: req.requestId });
  }) as Response['json'];
}

/** 为 Timeline/Audit 统一注入请求关联信息，且不依赖业务 Controller 逐层传参。 */
export function requestContextMiddleware(req: Request, res: Response, next: NextFunction): void {
  const supplied = headerValue(req.headers['x-request-id']);
  const requestId = supplied && /^[A-Za-z0-9._:-]{8,128}$/.test(supplied) ? supplied : crypto.randomUUID();
  req.requestId = requestId;
  res.setHeader('X-Request-Id', requestId);
  installResponseEnvelope(req, res);
  requestContext.run(
    {
      requestId,
      method: req.method,
      path: `${req.baseUrl}${req.path}`,
      ip: req.ip || null,
      userAgent: headerValue(req.headers['user-agent']),
      idempotencyKey: headerValue(req.headers['idempotency-key']),
    },
    next,
  );
}

export function currentRequestContext(): RequestContext | undefined {
  return requestContext.getStore();
}

type IdempotencyPolicyEnv = Partial<Pick<NodeJS.ProcessEnv, 'NODE_ENV' | 'IDEMPOTENCY_REQUIRE_POST'>>;

export function isPostIdempotencyRequired(env: IdempotencyPolicyEnv = process.env): boolean {
  if (env.IDEMPOTENCY_REQUIRE_POST === 'true') return true;
  if (env.IDEMPOTENCY_REQUIRE_POST === 'false') return false;
  return env.NODE_ENV !== 'test';
}

/** 生产默认要求所有 POST 带幂等键；单元测试通过显式兼容开关保留既有调用。 */
export function requirePostIdempotencyKey(req: Request, _res: Response, next: NextFunction): void {
  if (req.method !== 'POST' || !isPostIdempotencyRequired()) {
    next();
    return;
  }
  const key = headerValue(req.headers['idempotency-key']);
  if (!key) {
    next(Errors.idempotencyKeyRequired());
    return;
  }
  if (key.length > 200) {
    next(Errors.validation('Idempotency-Key 长度不能超过 200 字符'));
    return;
  }
  next();
}

export interface RecoverableSecretOptions<T> {
  extract: (value: T) => string | null;
  restore: (snapshot: T, secret: string | null) => T;
  ttlSeconds?: number;
}

export interface IdempotencyOptions<T = unknown> {
  /** 响应快照必须移除 rawKey、token 等一次性秘密。 */
  sanitizeSnapshot?: (value: T) => unknown;
  /** 仅用于注册等网络重试恢复；秘密以 AES-256-GCM 短期加密，过期后恢复为 null。 */
  recoverableSecret?: RecoverableSecretOptions<T>;
}

export interface IdempotencyOwner {
  accountId: string | null;
  subjectKey: string | null;
}

interface StoredIdempotencyRecord {
  request_hash: string;
  response_snapshot: unknown;
  response_secret_ciphertext: string | null;
  response_secret_expires_at: Date | string | null;
  state?: 'in_progress' | 'completed';
  work_lease_expires_at?: Date | string | null;
  external_snapshot?: unknown;
}

export interface IdempotencyResult<T> {
  result: T;
  replayed: boolean;
}

export function resolveIdempotencyOwner(auth: Request['auth']): IdempotencyOwner {
  if (auth.runnerId) return { accountId: null, subjectKey: `runner:${auth.runnerId}` };
  if (auth.agentId) return { accountId: null, subjectKey: `agent:${auth.agentId}` };
  return { accountId: auth.accountId, subjectKey: null };
}

function ownerQuery(owner: IdempotencyOwner): { value: string; predicate: string; lockKind: string } {
  const value = owner.accountId ?? owner.subjectKey;
  if (!value) throw new Error('idempotency owner is required');
  return owner.accountId !== null
    ? { value, predicate: 'account_id = $1', lockKind: 'account' }
    : { value, predicate: 'account_id IS NULL AND subject_key = $1', lockKind: 'subject' };
}

/**
 * Fast-path a completed replay before an expensive external verification. The authoritative
 * advisory-lock check still runs in withIdempotency for first/concurrent requests.
 */
export async function readCompletedIdempotencyReplay<T>(req: Request, scope: string): Promise<T | null> {
  const key = headerValue(req.headers['idempotency-key']);
  if (!key) return null;
  const owner = resolveIdempotencyOwner(req.auth);
  const ownerSql = ownerQuery(owner);
  const row = (
    await getPool().query(
      `SELECT request_hash, response_snapshot
         FROM idempotency_records
        WHERE ${ownerSql.predicate} AND idempotency_key = $2 AND scope = $3
          AND state = 'completed' AND expires_at > now()`,
      [ownerSql.value, key, scope],
    )
  ).rows[0] as Pick<StoredIdempotencyRecord, 'request_hash' | 'response_snapshot'> | undefined;
  if (!row) return null;
  if (row.request_hash !== requestHash(req)) {
    throw Errors.conflict('IDEMPOTENCY_KEY_REUSED', '同一 Idempotency-Key 被用于不同请求体', { scope });
  }
  return row.response_snapshot as T;
}

export interface ExternalIdempotencyReservation<TExternal = unknown> {
  recordId: string | null;
  workToken: string | null;
  externalSnapshot: TExternal | null;
}

export type ExternalIdempotencyStart<TResponse, TExternal = unknown> =
  | { replayed: true; result: TResponse }
  | { replayed: false; reservation: ExternalIdempotencyReservation<TExternal> };

/**
 * Reserve an idempotency key before an external side effect. The reservation transaction is
 * intentionally short: callers perform network/process work only after it commits.
 */
export async function reserveExternalIdempotency<TResponse, TExternal = unknown>(
  req: Request,
  scope: string,
  leaseSeconds = 900,
): Promise<ExternalIdempotencyStart<TResponse, TExternal>> {
  const key = headerValue(req.headers['idempotency-key']);
  if (!key) {
    if (isPostIdempotencyRequired()) throw Errors.idempotencyKeyRequired();
    return {
      replayed: false,
      reservation: { recordId: null, workToken: null, externalSnapshot: null },
    };
  }
  const boundedLease = Math.min(1_800, Math.max(60, Math.floor(leaseSeconds)));
  const hash = requestHash(req);
  const owner = resolveIdempotencyOwner(req.auth);
  const ownerSql = ownerQuery(owner);
  const lockKey = `${ownerSql.lockKind}:${ownerSql.value}:${scope}:${key}`;

  return withTransaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [lockKey]);
    let existing = (
      await client.query(
        `SELECT id, request_hash, response_snapshot, state, work_lease_expires_at, external_snapshot, expires_at
           FROM idempotency_records
          WHERE ${ownerSql.predicate} AND idempotency_key = $2 AND scope = $3
          FOR UPDATE`,
        [ownerSql.value, key, scope],
      )
    ).rows[0] as (StoredIdempotencyRecord & { id: string; expires_at: Date | string }) | undefined;
    if (existing && new Date(existing.expires_at).getTime() <= Date.now()) {
      await client.query('DELETE FROM idempotency_records WHERE id = $1', [existing.id]);
      existing = undefined;
    }
    if (existing) {
      if (existing.request_hash !== hash) {
        throw Errors.conflict('IDEMPOTENCY_KEY_REUSED', '同一 Idempotency-Key 被用于不同请求体', { scope });
      }
      if (existing.state === 'completed') {
        return { replayed: true as const, result: existing.response_snapshot as TResponse };
      }
      const leaseExpiresAt = existing.work_lease_expires_at
        ? new Date(existing.work_lease_expires_at).getTime()
        : 0;
      if (leaseExpiresAt > Date.now()) {
        throw Errors.conflict('IDEMPOTENCY_IN_PROGRESS', '相同幂等请求正在执行外部验证，请稍后以原 Key 重试', {
          scope,
          retryAfterSeconds: Math.max(1, Math.ceil((leaseExpiresAt - Date.now()) / 1_000)),
        });
      }
      const workToken = crypto.randomUUID();
      const taken = (
        await client.query(
          `UPDATE idempotency_records
              SET work_token = $2, work_lease_expires_at = now() + make_interval(secs => $3)
            WHERE id = $1 AND state = 'in_progress'
            RETURNING id, external_snapshot`,
          [existing.id, workToken, boundedLease],
        )
      ).rows[0];
      return {
        replayed: false as const,
        reservation: {
          recordId: taken.id as string,
          workToken,
          externalSnapshot: (taken.external_snapshot ?? null) as TExternal | null,
        },
      };
    }

    const workToken = crypto.randomUUID();
    const inserted = (
      await client.query(
        `INSERT INTO idempotency_records
           (account_id, subject_key, idempotency_key, scope, request_hash, response_snapshot,
            state, work_token, work_lease_expires_at, expires_at)
         VALUES ($1,$2,$3,$4,$5,NULL,'in_progress',$6,
                 now() + make_interval(secs => $7), now() + interval '24 hours')
         RETURNING id`,
        [owner.accountId, owner.subjectKey, key, scope, hash, workToken, boundedLease],
      )
    ).rows[0];
    return {
      replayed: false as const,
      reservation: { recordId: inserted.id as string, workToken, externalSnapshot: null },
    };
  });
}

/** Checkpoint immutable external evidence in the same transaction that makes it terminal. */
export async function checkpointExternalIdempotency(
  client: pg.PoolClient,
  reservation: ExternalIdempotencyReservation,
  externalSnapshot: unknown,
  leaseSeconds = 900,
): Promise<void> {
  if (!reservation.recordId || !reservation.workToken) return;
  const boundedLease = Math.min(1_800, Math.max(60, Math.floor(leaseSeconds)));
  const updated = await client.query(
    `UPDATE idempotency_records
        SET external_snapshot = $3, work_lease_expires_at = now() + make_interval(secs => $4)
      WHERE id = $1 AND work_token = $2 AND state = 'in_progress'`,
    [reservation.recordId, reservation.workToken, JSON.stringify(externalSnapshot), boundedLease],
  );
  if (updated.rowCount !== 1) {
    throw Errors.conflict('IDEMPOTENCY_WORK_LOST', '外部验证工作租约已失效，结果未被采纳');
  }
}

/** Commit business facts and the replay response atomically after external verification. */
export async function completeExternalIdempotency<T>(
  reservation: ExternalIdempotencyReservation,
  execute: (client: pg.PoolClient) => Promise<T>,
): Promise<IdempotencyResult<T>> {
  if (!reservation.recordId || !reservation.workToken) {
    return { result: await withTransaction(execute), replayed: false };
  }
  const result = await withTransaction(async (client) => {
    const record = (
      await client.query('SELECT state, work_token FROM idempotency_records WHERE id = $1 FOR UPDATE', [reservation.recordId])
    ).rows[0];
    if (!record || record.state !== 'in_progress' || record.work_token !== reservation.workToken) {
      throw Errors.conflict('IDEMPOTENCY_WORK_LOST', '外部验证工作租约已失效，业务结果未提交');
    }
    const value = await execute(client);
    await client.query(
      `UPDATE idempotency_records
          SET state = 'completed', response_snapshot = $2,
              work_token = NULL, work_lease_expires_at = NULL
        WHERE id = $1`,
      [reservation.recordId, JSON.stringify(value)],
    );
    return value;
  });
  return { result, replayed: false };
}

/** Make a failed finalization retryable; optionally discard an external operation that never completed. */
export async function releaseExternalIdempotency(
  reservation: ExternalIdempotencyReservation,
  discard = false,
): Promise<void> {
  if (!reservation.recordId || !reservation.workToken) return;
  if (discard) {
    await getPool().query(
      `DELETE FROM idempotency_records
        WHERE id = $1 AND work_token = $2 AND state = 'in_progress'`,
      [reservation.recordId, reservation.workToken],
    );
    return;
  }
  await getPool().query(
    `UPDATE idempotency_records SET work_lease_expires_at = now()
      WHERE id = $1 AND work_token = $2 AND state = 'in_progress'`,
    [reservation.recordId, reservation.workToken],
  );
}

interface EncryptedSecretEnvelope {
  v: 1;
  alg: 'A256GCM';
  kid: string;
  iv: string;
  tag: string;
  ciphertext: string;
}

function idempotencyEncryptionKey(): { key: Buffer; keyId: string } {
  const configured = process.env.IDEMPOTENCY_ENCRYPTION_KEY?.trim();
  let key: Buffer;
  if (!configured) {
    if (process.env.NODE_ENV !== 'test') {
      throw Errors.serverConfiguration('账户注册幂等恢复需要配置 IDEMPOTENCY_ENCRYPTION_KEY');
    }
    key = crypto.createHash('sha256').update('collab-test-idempotency-key').digest();
  } else if (/^[0-9a-fA-F]{64}$/.test(configured)) {
    key = Buffer.from(configured, 'hex');
  } else {
    key = Buffer.from(configured, 'base64');
  }
  if (key.length !== 32) {
    throw Errors.serverConfiguration('IDEMPOTENCY_ENCRYPTION_KEY 必须是 32 字节 base64 或 64 位 hex');
  }
  const keyId = process.env.IDEMPOTENCY_ENCRYPTION_KEY_ID?.trim()
    || crypto.createHash('sha256').update(key).digest('hex').slice(0, 16);
  return { key, keyId };
}

function encryptIdempotencySecret(secret: string): { ciphertext: string; keyId: string } {
  const { key, keyId } = idempotencyEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  const envelope: EncryptedSecretEnvelope = {
    v: 1,
    alg: 'A256GCM',
    kid: keyId,
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ciphertext: encrypted.toString('base64'),
  };
  return { ciphertext: JSON.stringify(envelope), keyId };
}

function decryptIdempotencySecret(value: string): string {
  const envelope = JSON.parse(value) as EncryptedSecretEnvelope;
  const { key, keyId } = idempotencyEncryptionKey();
  if (envelope.v !== 1 || envelope.alg !== 'A256GCM' || envelope.kid !== keyId) {
    throw new Error('idempotency secret key mismatch');
  }
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(envelope.ciphertext, 'base64')),
    decipher.final(),
  ]).toString('utf8');
}

function requestHash(req: Request): string {
  return crypto
    .createHash('sha256')
    .update(`${req.method} ${req.baseUrl}${req.path}\n${JSON.stringify(req.body ?? {})}`)
    .digest('hex');
}

async function executeIdempotently<T>(
  req: Request,
  scope: string,
  owner: IdempotencyOwner,
  execute: (client: pg.PoolClient) => Promise<T>,
  options: IdempotencyOptions<T>,
): Promise<IdempotencyResult<T>> {
  const key = headerValue(req.headers['idempotency-key']);
  if (!key) {
    if (isPostIdempotencyRequired()) throw Errors.idempotencyKeyRequired();
    return { result: await withTransaction(execute), replayed: false };
  }
  const hash = requestHash(req);
  const ownerSql = ownerQuery(owner);
  const lockKey = `${ownerSql.lockKind}:${ownerSql.value}:${scope}:${key}`;

  return withTransaction(async (client) => {
    // 先锁 key 再执行业务，避免并发请求在幂等记录落库前产生唯一冲突或外部副作用。
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [lockKey]);
    const existing = (
      await client.query(
        `SELECT request_hash, response_snapshot, response_secret_ciphertext, response_secret_expires_at
           FROM idempotency_records
          WHERE ${ownerSql.predicate} AND idempotency_key = $2 AND scope = $3
            AND state = 'completed' AND expires_at > now()`,
        [ownerSql.value, key, scope],
      )
    ).rows[0] as StoredIdempotencyRecord | undefined;
    if (existing) {
      if (existing.request_hash !== hash) {
        throw Errors.conflict('IDEMPOTENCY_KEY_REUSED', '同一 Idempotency-Key 被用于不同请求体', { scope });
      }
      let result = existing.response_snapshot as T;
      if (options.recoverableSecret) {
        let secret: string | null = null;
        if (
          existing.response_secret_ciphertext
          && existing.response_secret_expires_at
          && new Date(existing.response_secret_expires_at).getTime() > Date.now()
        ) {
          try {
            secret = decryptIdempotencySecret(existing.response_secret_ciphertext);
          } catch {
            secret = null;
          }
        }
        result = options.recoverableSecret.restore(result, secret);
      }
      return { result, replayed: true };
    }

    await client.query(
      `DELETE FROM idempotency_records
        WHERE ${ownerSql.predicate} AND idempotency_key = $2 AND scope = $3 AND expires_at <= now()`,
      [ownerSql.value, key, scope],
    );
    const value = await execute(client);
    const snapshot = options.sanitizeSnapshot ? options.sanitizeSnapshot(value) : value;
    const secret = options.recoverableSecret?.extract(value) ?? null;
    const encrypted = secret === null ? null : encryptIdempotencySecret(secret);
    const ttlSeconds = Math.min(3600, Math.max(60, options.recoverableSecret?.ttlSeconds ?? 600));
    await client.query(
      `INSERT INTO idempotency_records
         (account_id, subject_key, idempotency_key, scope, request_hash, response_snapshot, expires_at,
          response_secret_ciphertext, response_secret_key_id, response_secret_expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,now() + interval '24 hours',$7,$8,
               CASE WHEN $7::text IS NULL THEN NULL ELSE now() + make_interval(secs => $9) END)`,
      [
        owner.accountId,
        owner.subjectKey,
        key,
        scope,
        hash,
        JSON.stringify(snapshot),
        encrypted?.ciphertext ?? null,
        encrypted?.keyId ?? null,
        ttlSeconds,
      ],
    );
    return { result: value, replayed: false };
  });
}

/**
 * 创建类操作幂等（API 设计 §幂等）：同一账户 + Idempotency-Key + scope 首次执行后
 * 快照响应，重放直接返回快照；同 key 不同请求（含 method + URL path，防跨资源串台）返回 409。
 *
 * execute 在 withIdempotency 自己开启的写事务内执行（收到事务 client），
 * 幂等记录插入与业务写入同事务提交：业务失败回滚时不会留下幂等快照。
 *
 * 并发闭合：两个并发同 Key 请求都会通过前置 SELECT，但快照 INSERT 的
 * 唯一键使后提交者冲突（READ COMMITTED 下 INSERT 会等待先行事务落定）——此时必须
 * 回滚后提交者的全部业务写入并返回赢家快照，否则同一 Key 双执行双提交。
 */
export async function withIdempotency<T>(
  req: Request,
  scope: string,
  execute: (client: pg.PoolClient) => Promise<T>,
  options: IdempotencyOptions<T> = {},
): Promise<IdempotencyResult<T>> {
  return executeIdempotently(
    req,
    scope,
    resolveIdempotencyOwner(req.auth),
    execute,
    options,
  );
}

export async function withPublicIdempotency<T>(
  req: Request,
  scope: string,
  subjectKey: string,
  execute: (client: pg.PoolClient) => Promise<T>,
  options: IdempotencyOptions<T> = {},
): Promise<IdempotencyResult<T>> {
  if (!subjectKey.trim() || subjectKey.length > 200) throw new Error('invalid public idempotency subject');
  return executeIdempotently(req, scope, { accountId: null, subjectKey }, execute, options);
}

export interface TimelineEventInput {
  projectId: string | null;
  eventType: string;
  targetType: string;
  targetId: string | null;
  summary: string;
  payload?: Record<string, unknown>;
}

/**
 * 时间线写入（编码规范 §1：写操作必须 Timeline）。同事务写 timeline_events 与 event_outbox
 * （05_EVENT_AND_TIMELINE_MODEL：Outbox 供 SSE 推送）。
 */
export async function writeTimeline(
  client: pg.PoolClient,
  auth: { accountId: string; accountName: string; apiKeyId: string; agentId: string | null; agentName: string | null },
  ev: TimelineEventInput,
): Promise<void> {
  const context = currentRequestContext();
  const actorDisplay = ev.payload?.actorDisplayName ?? (auth.agentName ? `${auth.accountName}/${auth.agentName}` : auth.accountName);
  if (ev.projectId) {
    await client.query(
      `INSERT INTO project_graph_revisions (project_id, revision)
       VALUES ($1, 1)
       ON CONFLICT (project_id)
       DO UPDATE SET revision = project_graph_revisions.revision + 1, updated_at = now()`,
      [ev.projectId],
    );
  }
  const timeline = await client.query(
    `INSERT INTO timeline_events (project_id, event_type, target_type, target_id,
       actor_account_id, actor_api_key_id, actor_agent_id, actor_display_name, summary, payload,
       request_id, idempotency_key)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
    [
      ev.projectId, ev.eventType, ev.targetType, ev.targetId,
      auth.accountId, auth.apiKeyId, auth.agentId, actorDisplay, ev.summary,
      JSON.stringify(ev.payload ?? {}), context?.requestId ?? null, context?.idempotencyKey ?? null,
    ],
  );
  await insertAudit(client, auth, {
    projectId: ev.projectId,
    action: ev.eventType,
    targetType: ev.targetType,
    targetId: ev.targetId,
    success: true,
    timelineEventId: timeline.rows[0].id,
  });
  await client.query(`INSERT INTO event_outbox (event_type, payload) VALUES ($1, $2)`, [
    ev.eventType,
    JSON.stringify({
      eventType: ev.eventType,
      projectId: ev.projectId,
      targetType: ev.targetType,
      targetId: ev.targetId,
      summary: ev.summary,
      actor: { accountName: auth.accountName, agentName: auth.agentName },
      ...ev.payload,
    }),
  ]);
}

interface AuditActor {
  accountId: string;
  apiKeyId: string;
  agentId: string | null;
}

export interface AuditInput {
  projectId?: string | null;
  action: string;
  targetType?: string | null;
  targetId?: string | null;
  success: boolean;
  errorCode?: string | null;
  requestId?: string | null;
  timelineEventId?: string | null;
  metadata?: Record<string, unknown>;
}

async function insertAudit(db: Queryable, auth: AuditActor | null, input: AuditInput): Promise<void> {
  const context = currentRequestContext();
  await db.query(
    `INSERT INTO audit_logs (project_id, account_id, api_key_id, agent_id, action, target_type, target_id,
       ip, user_agent, request_id, success, error_code, idempotency_key, request_method, request_path,
       timeline_event_id, metadata)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
    [
      input.projectId ?? null,
      auth?.accountId ?? null,
      auth?.apiKeyId ?? null,
      auth?.agentId ?? null,
      input.action,
      input.targetType ?? null,
      input.targetId ?? null,
      context?.ip ?? null,
      context?.userAgent ?? null,
      input.requestId ?? context?.requestId ?? null,
      input.success,
      input.errorCode ?? null,
      context?.idempotencyKey ?? null,
      context?.method ?? null,
      context?.path ?? null,
      input.timelineEventId ?? null,
      JSON.stringify(input.metadata ?? {}),
    ],
  );
}

export async function writeAudit(
  auth: AuditActor | null,
  input: AuditInput,
  db: Queryable = getPool(),
): Promise<void> {
  await insertAudit(db, auth, input);
}
