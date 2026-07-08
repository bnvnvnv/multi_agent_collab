import crypto from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { getPool } from '../../database/db.js';
import { authMiddleware, assertProjectRole } from '../../common/auth.js';
import { Errors } from '../../common/errors.js';
import { h, parseBody, pathParam } from '../../common/http.js';

/**
 * SSE 实时事件（08_REALTIME_COLLABORATION_DESIGN §8/§10）：
 * - POST /events/stream-token：签发一次性短时（60s）stream token（浏览器 EventSource 无法带鉴权头）；
 * - GET  /events/stream：SSE 端点，token 或 Authorization 头鉴权；
 * - 模块内单例 interval 轮询 event_outbox（1s），推送后置 published，按 projectId 过滤广播；
 * - 事件一律以"无名事件 + data 信封（含 eventType）"发送：浏览器 EventSource 的 onmessage
 *   只接收无名事件，命名事件需逐类型 addEventListener，极易漏订阅（R2 P0-3）；
 * - Last-Event-ID 头/参数从指定 outbox id 之后补发；心跳注释行每 15s；
 * - 连接/断开写 agent.online / agent.offline 到 outbox（05 号事件清单），不写 timeline。
 */

/** 需要鉴权的路由（挂在 authMiddleware 之后）。 */
export const eventsRouter = Router();
/** SSE 端点单独挂在 authMiddleware 之前：token 鉴权在处理器内完成。 */
export const publicEventsRouter = Router();

const STREAM_TOKEN_TTL_MS = 60_000;
const POLL_INTERVAL_MS = 1_000;
const HEARTBEAT_INTERVAL_MS = 15_000;

interface StreamTokenRecord {
  accountId: string;
  accountName: string;
  agentId: string | null;
  agentName: string | null;
  projectId: string | null;
  expiresAt: number;
}

/** 一次性 stream token（内存即可；用后即焚）。 */
const streamTokens = new Map<string, StreamTokenRecord>();

eventsRouter.post(
  '/events/stream-token',
  h(async (req, res) => {
    const body = parseBody(
      z.object({ projectId: z.string().uuid().optional(), topics: z.array(z.string()).optional() }),
      req.body ?? {},
    );
    if (body.projectId) await assertProjectRole(getPool(), req.auth, body.projectId, 'read');
    // 顺手清理过期 token，避免 Map 无限增长
    const now = Date.now();
    for (const [k, v] of streamTokens) if (v.expiresAt < now) streamTokens.delete(k);

    const token = `st_${crypto.randomBytes(24).toString('hex')}`;
    const expiresAt = now + STREAM_TOKEN_TTL_MS;
    streamTokens.set(token, {
      accountId: req.auth.accountId,
      accountName: req.auth.accountName,
      agentId: req.auth.agentId,
      agentName: req.auth.agentName,
      projectId: body.projectId ?? null,
      expiresAt,
    });
    res.status(201).json({
      token,
      expiresAt: new Date(expiresAt).toISOString(),
      streamUrl: `/api/v1/events/stream?token=${token}`,
    });
  }),
);

interface PresenceIdentity {
  accountId: string;
  accountName: string;
  agentId: string | null;
  agentName: string | null;
}

interface SseConnection {
  res: Response;
  projectId: string | null;
  delivered: Set<string>;
  identity: PresenceIdentity;
}

/** presence 展示名：与 writeTimeline 的 actorDisplay 同规则（account/agent）。 */
function presenceDisplayName(identity: PresenceIdentity): string {
  return identity.agentName ? `${identity.accountName}/${identity.agentName}` : identity.accountName;
}

const connections = new Set<SseConnection>();
let pollTimer: NodeJS.Timeout | null = null;
let heartbeatTimer: NodeJS.Timeout | null = null;

function ensureTimers(): void {
  if (!pollTimer) {
    pollTimer = setInterval(() => void pollOutbox(), POLL_INTERVAL_MS);
    pollTimer.unref?.();
  }
  if (!heartbeatTimer) {
    heartbeatTimer = setInterval(sendHeartbeats, HEARTBEAT_INTERVAL_MS);
    heartbeatTimer.unref?.();
  }
}

function stopTimersIfIdle(): void {
  if (connections.size > 0 || webhookCache.length > 0) return;
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

function sendHeartbeats(): void {
  for (const conn of connections) {
    try {
      conn.res.write(`: heartbeat ${new Date().toISOString()}\n\n`);
    } catch {
      // 写失败由 close 事件负责清理
    }
  }
}

interface OutboxRow {
  id: string;
  event_type: string;
  payload: Record<string, unknown>;
}

/** 按 projectId 过滤广播（payload 无 projectId 的事件对所有连接可见）。 */
function deliver(conn: SseConnection, row: OutboxRow): void {
  const eventProject = (row.payload?.projectId as string | undefined) ?? null;
  if (conn.projectId && eventProject && conn.projectId !== eventProject) return;
  if (conn.delivered.has(row.id)) return;
  conn.delivered.add(row.id);
  // 无名事件（不写 event: 字段）：EventSource 只把无名事件派发给 onmessage，
  // 命名事件必须 addEventListener(type) 才收得到——此前前端因此整层收不到事件（R2 P0-3）。
  // 事件类型统一放在 data 信封的 eventType 字段，消费方按内容分发。
  conn.res.write(`id: ${row.id}\ndata: ${JSON.stringify({ eventType: row.event_type, ...(row.payload ?? {}) })}\n\n`);
}

/* ---------------- Webhook 出口（09_CI_INTEGRATION §8：Jenkins 触发 + 通知桥） ---------------- */

interface WebhookRow { id: string; project_id: string; url: string; secret: string | null; event_prefixes: string[] }
let webhookCache: WebhookRow[] = [];
let webhookCacheAt = 0;

async function loadWebhooks(force = false): Promise<void> {
  if (!force && Date.now() - webhookCacheAt < 30_000) return;
  webhookCacheAt = Date.now();
  webhookCache = (
    await getPool().query(`SELECT id, project_id, url, secret, event_prefixes FROM webhooks WHERE status = 'active'`)
  ).rows as WebhookRow[];
}

/** 投递（at-most-once，尽力而为）：5s 超时；secret 存在时带 HMAC-SHA256 签名头供接收方验真。 */
function deliverWebhook(hook: WebhookRow, row: OutboxRow): void {
  const body = JSON.stringify({ id: row.id, eventType: row.event_type, ...(row.payload ?? {}) });
  const headers: Record<string, string> = { 'Content-Type': 'application/json', 'X-Collab-Event': row.event_type };
  if (hook.secret) {
    headers['X-Collab-Signature'] = `sha256=${crypto.createHmac('sha256', hook.secret).update(body).digest('hex')}`;
  }
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 5_000);
  t.unref?.();
  void fetch(hook.url, { method: 'POST', headers, body, signal: ctl.signal })
    .catch((err: unknown) => console.error(`WEBHOOK_DELIVERY_FAILED ${hook.url}:`, (err as Error)?.message))
    .finally(() => clearTimeout(t));
}

function matchesHook(hook: WebhookRow, row: OutboxRow): boolean {
  const eventProject = (row.payload?.projectId as string | undefined) ?? null;
  if (eventProject && eventProject !== hook.project_id) return false;
  if (!hook.event_prefixes.length) return true;
  return hook.event_prefixes.some((p) => row.event_type.startsWith(p));
}

/** 轮询器：pending 事件推给 SSE 连接 + 注册的 Webhook 后置 published（05 §4 Outbox 最小实现）。 */
async function pollOutbox(): Promise<void> {
  try {
    await loadWebhooks();
    if (!connections.size && !webhookCache.length) return;
    const rows = (
      await getPool().query(
        `SELECT id, event_type, payload FROM event_outbox WHERE status = 'pending' ORDER BY created_at, id LIMIT 200`,
      )
    ).rows as OutboxRow[];
    if (!rows.length) return;
    for (const row of rows) {
      for (const conn of connections) deliver(conn, row);
      for (const hook of webhookCache) if (matchesHook(hook, row)) deliverWebhook(hook, row);
    }
    await getPool().query(
      `UPDATE event_outbox SET status = 'published', published_at = now() WHERE id = ANY($1::uuid[])`,
      [rows.map((r) => r.id)],
    );
  } catch {
    // 数据库不可用（如测试收尾）时静默跳过本轮
  }
}

/** Webhook 注册（admin）：url + 可选 secret + 事件前缀过滤。注册即启动投递轮询。 */
eventsRouter.post(
  '/projects/:projectId/webhooks',
  h(async (req, res) => {
    const body = parseBody(
      z.object({
        url: z.string().url(),
        secret: z.string().min(8).optional(),
        eventPrefixes: z.array(z.string().min(1)).default([]),
      }),
      req.body,
    );
    const projectId = pathParam(req, 'projectId');
    await assertProjectRole(getPool(), req.auth, projectId, 'admin');
    const row = (
      await getPool().query(
        `INSERT INTO webhooks (project_id, url, secret, event_prefixes, created_by_account_id)
         VALUES ($1,$2,$3,$4,$5) RETURNING id, project_id, url, event_prefixes, status, created_at`,
        [projectId, body.url, body.secret ?? null, body.eventPrefixes, req.auth.accountId],
      )
    ).rows[0];
    await loadWebhooks(true);
    ensureTimers();
    res.status(201).json({
      id: row.id, projectId: row.project_id, url: row.url,
      eventPrefixes: row.event_prefixes, status: row.status, createdAt: row.created_at,
    });
  }),
);

eventsRouter.get(
  '/projects/:projectId/webhooks',
  h(async (req, res) => {
    const projectId = pathParam(req, 'projectId');
    await assertProjectRole(getPool(), req.auth, projectId, 'read');
    const rows = (
      await getPool().query(
        `SELECT id, project_id, url, event_prefixes, status, created_at FROM webhooks WHERE project_id = $1 ORDER BY created_at`,
        [projectId],
      )
    ).rows;
    // secret 永不回显
    res.json({
      items: rows.map((r) => ({
        id: r.id, projectId: r.project_id, url: r.url,
        eventPrefixes: r.event_prefixes, status: r.status, createdAt: r.created_at,
      })),
      total: rows.length,
    });
  }),
);

eventsRouter.delete(
  '/webhooks/:webhookId',
  h(async (req, res) => {
    const row = (
      await getPool().query(`SELECT id, project_id FROM webhooks WHERE id = $1`, [pathParam(req, 'webhookId')])
    ).rows[0];
    if (!row) throw Errors.notFound('Webhook', pathParam(req, 'webhookId'));
    await assertProjectRole(getPool(), req.auth, row.project_id, 'admin');
    await getPool().query(`UPDATE webhooks SET status = 'disabled' WHERE id = $1`, [row.id]);
    await loadWebhooks(true);
    res.json({ id: row.id, status: 'disabled' });
  }),
);

async function writePresenceEvent(
  eventType: 'agent.online' | 'agent.offline',
  identity: { accountId: string; accountName: string; agentId: string | null; agentName: string | null },
  projectId: string | null,
): Promise<void> {
  await getPool().query(`INSERT INTO event_outbox (event_type, payload) VALUES ($1, $2)`, [
    eventType,
    JSON.stringify({
      eventType,
      projectId,
      accountId: identity.accountId,
      accountName: identity.accountName,
      agentId: identity.agentId,
      agentName: identity.agentName,
      at: new Date().toISOString(),
    }),
  ]);
}

publicEventsRouter.get(
  '/events/stream',
  h(async (req: Request, res: Response) => {
    // 1. 鉴权：一次性 stream token（?token= / ?stream_token=）或 Authorization 头
    const rawToken = req.query.token ?? req.query.stream_token;
    let identity: { accountId: string; accountName: string; agentId: string | null; agentName: string | null };
    let projectId: string | null = null;
    if (typeof rawToken === 'string' && rawToken) {
      const record = streamTokens.get(rawToken);
      streamTokens.delete(rawToken); // 单次消费
      if (!record || record.expiresAt < Date.now()) {
        throw Errors.unauthorized('stream token 无效、已使用或已过期');
      }
      identity = record;
      projectId = record.projectId;
    } else {
      await new Promise<void>((resolve, reject) => {
        void authMiddleware(req, res, (err?: unknown) => (err ? reject(err) : resolve()));
      });
      identity = {
        accountId: req.auth.accountId,
        accountName: req.auth.accountName,
        agentId: req.auth.agentId,
        agentName: req.auth.agentName,
      };
      const qp = typeof req.query.projectId === 'string' ? req.query.projectId : null;
      if (qp) {
        await assertProjectRole(getPool(), req.auth, qp, 'read');
        projectId = qp;
      }
    }

    // 2. 建立 SSE 流
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(`retry: 5000\n: connected\n\n`);
    const conn: SseConnection = { res, projectId, delivered: new Set(), identity };

    // 3. Last-Event-ID 补发（08 §10.2）：从指定 outbox id 之后按 (created_at, id) 顺序重放
    const lastEventId =
      (typeof req.headers['last-event-id'] === 'string' ? req.headers['last-event-id'] : undefined) ??
      (typeof req.query.lastEventId === 'string' ? req.query.lastEventId : undefined);
    if (lastEventId) {
      const anchor = (
        await getPool().query(`SELECT id FROM event_outbox WHERE id = $1`, [lastEventId])
      ).rows[0];
      if (anchor) {
        // (created_at, id) 元组比较在 SQL 内完成，避免时间戳经 JS Date 往返丢失微秒精度
        const missed = (
          await getPool().query(
            `SELECT id, event_type, payload FROM event_outbox
             WHERE (created_at, id) > (SELECT created_at, id FROM event_outbox WHERE id = $1)
             ORDER BY created_at, id LIMIT 500`,
            [lastEventId],
          )
        ).rows as OutboxRow[];
        for (const row of missed) deliver(conn, row);
      } else {
        // 超出补发窗口：通知客户端全量重拉（08 §10.2 resync 指令；同样走无名事件信封）
        res.write(`data: {"eventType":"resync","reason":"last_event_id_out_of_window"}\n\n`);
      }
    }

    connections.add(conn);
    ensureTimers();
    // presence 快照（R2 P1"晚加入盲区"）：agent.online 是一次性 outbox 事件，
    // 后加入者永远收不到先到者的 online——连接建立即直发当前在线列表（含自己），
    // 前端以此全量替换在线表；断线重连同样经此校准，漏掉的 offline 不会永久残留。
    const visible = [...connections].filter(
      (c) => !conn.projectId || !c.projectId || c.projectId === conn.projectId,
    );
    res.write(
      `data: ${JSON.stringify({
        eventType: 'presence.snapshot',
        projectId: conn.projectId,
        agents: visible.map((c) => ({
          accountId: c.identity.accountId,
          accountName: c.identity.accountName,
          agentName: c.identity.agentName,
          displayName: presenceDisplayName(c.identity),
        })),
      })}\n\n`,
    );
    // 4. 在线/离线事件（只写 outbox，不写 timeline）
    await writePresenceEvent('agent.online', identity, projectId);
    res.on('close', () => {
      connections.delete(conn);
      stopTimersIfIdle();
      writePresenceEvent('agent.offline', identity, projectId).catch(() => undefined);
    });
  }),
);
