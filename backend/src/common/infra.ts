import crypto from 'node:crypto';
import type { Request } from 'express';
import type pg from 'pg';
import { getPool } from '../database/db.js';
import { Errors } from './errors.js';

/**
 * 创建类操作幂等（API 设计 §幂等）：同一账户 + Idempotency-Key + scope 首次执行后
 * 快照响应，重放直接返回快照；同 key 不同请求体返回 409。
 */
export async function withIdempotency<T>(
  req: Request,
  scope: string,
  execute: () => Promise<T>,
): Promise<{ result: T; replayed: boolean }> {
  const key = req.headers['idempotency-key'];
  if (typeof key !== 'string' || !key.trim()) {
    return { result: await execute(), replayed: false };
  }
  const pool = getPool();
  const requestHash = crypto.createHash('sha256').update(JSON.stringify(req.body ?? {})).digest('hex');
  const existing = (
    await pool.query(
      `SELECT request_hash, response_snapshot FROM idempotency_records
       WHERE account_id = $1 AND idempotency_key = $2 AND scope = $3 AND expires_at > now()`,
      [req.auth.accountId, key, scope],
    )
  ).rows[0];
  if (existing) {
    if (existing.request_hash !== requestHash) {
      throw Errors.conflict('IDEMPOTENCY_KEY_REUSED', '同一 Idempotency-Key 被用于不同请求体', { scope });
    }
    return { result: existing.response_snapshot as T, replayed: true };
  }
  const result = await execute();
  await pool.query(
    `INSERT INTO idempotency_records (account_id, idempotency_key, scope, request_hash, response_snapshot, expires_at)
     VALUES ($1,$2,$3,$4,$5, now() + interval '24 hours')
     ON CONFLICT (account_id, idempotency_key, scope) DO NOTHING`,
    [req.auth.accountId, key, scope, requestHash, JSON.stringify(result)],
  );
  return { result, replayed: false };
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
