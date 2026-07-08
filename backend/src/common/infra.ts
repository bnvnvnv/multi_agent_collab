import crypto from 'node:crypto';
import type { Request } from 'express';
import type pg from 'pg';
import { getPool, withTransaction } from '../database/db.js';
import { Errors } from './errors.js';

export interface IdempotencyOptions {
  /**
   * 响应快照脱敏钩子：存库与重放返回的是脱敏后的值，首次响应仍返回原值。
   * 用于剥离只允许下发一次的机密字段（如 api-key 创建的 rawKey，R2 工程 P2）。
   */
  sanitizeSnapshot?: (value: unknown) => unknown;
}

/** 内部哨兵：快照唯一键冲突（并发同 Key 的另一请求已先提交）→ 回滚本次业务写入。 */
class IdempotencyRace extends Error {
  constructor() {
    super('idempotency race');
  }
}

/**
 * 创建类操作幂等（API 设计 §幂等）：同一账户 + Idempotency-Key + scope 首次执行后
 * 快照响应，重放直接返回快照；同 key 不同请求（含 method + URL path，防跨资源串台）返回 409。
 *
 * execute 在 withIdempotency 自己开启的写事务内执行（收到事务 client），
 * 幂等记录插入与业务写入同事务提交：业务失败回滚时不会留下幂等快照（对抗审核 I2）。
 *
 * 并发闭合（R2 工程 P2）：两个并发同 Key 请求都会通过前置 SELECT，但快照 INSERT 的
 * 唯一键使后提交者冲突（READ COMMITTED 下 INSERT 会等待先行事务落定）——此时必须
 * 回滚后提交者的全部业务写入并返回赢家快照，否则同一 Key 双执行双提交。
 */
export async function withIdempotency<T>(
  req: Request,
  scope: string,
  execute: (client: pg.PoolClient) => Promise<T>,
  options: IdempotencyOptions = {},
): Promise<{ result: T; replayed: boolean }> {
  const key = req.headers['idempotency-key'];
  if (typeof key !== 'string' || !key.trim()) {
    return { result: await withTransaction(execute), replayed: false };
  }
  const pool = getPool();
  // request_hash 纳入 method + URL path（对抗审核 I1：同 key 同 body 不同 taskId 不得串台）
  const requestHash = crypto
    .createHash('sha256')
    .update(`${req.method} ${req.baseUrl}${req.path}\n${JSON.stringify(req.body ?? {})}`)
    .digest('hex');
  const readSnapshot = async () =>
    (
      await pool.query(
        `SELECT request_hash, response_snapshot FROM idempotency_records
         WHERE account_id = $1 AND idempotency_key = $2 AND scope = $3 AND expires_at > now()`,
        [req.auth.accountId, key, scope],
      )
    ).rows[0];
  const replayFrom = (row: { request_hash: string; response_snapshot: unknown }): { result: T; replayed: true } => {
    if (row.request_hash !== requestHash) {
      throw Errors.conflict('IDEMPOTENCY_KEY_REUSED', '同一 Idempotency-Key 被用于不同请求体', { scope });
    }
    return { result: row.response_snapshot as T, replayed: true };
  };

  const existing = await readSnapshot();
  if (existing) return replayFrom(existing);
  try {
    const result = await withTransaction(async (client) => {
      const value = await execute(client);
      const snapshot = options.sanitizeSnapshot ? options.sanitizeSnapshot(value) : value;
      const inserted = await client.query(
        `INSERT INTO idempotency_records (account_id, idempotency_key, scope, request_hash, response_snapshot, expires_at)
         VALUES ($1,$2,$3,$4,$5, now() + interval '24 hours')
         ON CONFLICT (account_id, idempotency_key, scope) DO NOTHING`,
        [req.auth.accountId, key, scope, requestHash, JSON.stringify(snapshot)],
      );
      if (inserted.rowCount === 0) throw new IdempotencyRace();
      return value;
    });
    return { result, replayed: false };
  } catch (err) {
    if (!(err instanceof IdempotencyRace)) throw err;
    const winner = await readSnapshot();
    if (winner) return replayFrom(winner);
    // 赢家记录不可见（如恰好过期清理）：按可重试冲突处理
    throw Errors.conflict('IDEMPOTENCY_KEY_REUSED', '并发幂等冲突，请使用原 Key 重试', { scope });
  }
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
  const actorDisplay = ev.payload?.actorDisplayName ?? (auth.agentName ? `${auth.accountName}/${auth.agentName}` : auth.accountName);
  await client.query(
    `INSERT INTO timeline_events (project_id, event_type, target_type, target_id,
       actor_account_id, actor_api_key_id, actor_agent_id, actor_display_name, summary, payload)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [
      ev.projectId, ev.eventType, ev.targetType, ev.targetId,
      auth.accountId, auth.apiKeyId, auth.agentId, actorDisplay, ev.summary,
      JSON.stringify(ev.payload ?? {}),
    ],
  );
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

export async function writeAudit(
  auth: { accountId: string; apiKeyId: string; agentId: string | null },
  input: { projectId?: string | null; action: string; targetType?: string; targetId?: string | null; success: boolean; errorCode?: string },
): Promise<void> {
  await getPool().query(
    `INSERT INTO audit_logs (project_id, account_id, api_key_id, agent_id, action, target_type, target_id, success, error_code)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [
      input.projectId ?? null, auth.accountId, auth.apiKeyId, auth.agentId,
      input.action, input.targetType ?? null, input.targetId ?? null, input.success, input.errorCode ?? null,
    ],
  );
}
