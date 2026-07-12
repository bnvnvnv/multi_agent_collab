import crypto from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { getPool } from '../../database/db.js';
import { authMiddleware, assertProjectRole } from '../../common/auth.js';
import { Errors } from '../../common/errors.js';
import { h, parseBody, pathParam } from '../../common/http.js';
import {
  assertSafeWebhookUrl,
  consumeStreamToken,
  hashStreamToken,
  registerSseConnection,
  startEventService,
  unregisterSseConnection,
  type PresenceIdentity,
  type SseConnection,
} from './events.service.js';

export const eventsRouter = Router();
export const publicEventsRouter = Router();

const STREAM_TOKEN_TTL_MS = 60_000;

eventsRouter.post(
  '/events/stream-token',
  h(async (req, res) => {
    const body = parseBody(
      z.object({ projectId: z.string().uuid(), topics: z.array(z.string().min(1)).max(32).optional() }),
      req.body ?? {},
    );
    await assertProjectRole(getPool(), req.auth, body.projectId, 'read');

    const token = `st_${crypto.randomBytes(24).toString('hex')}`;
    const expiresAt = new Date(Date.now() + STREAM_TOKEN_TTL_MS);
    await getPool().query(
      `INSERT INTO event_stream_tokens
         (token_hash, project_id, account_id, api_key_id, agent_id, topics, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [
        hashStreamToken(token),
        body.projectId,
        req.auth.accountId,
        req.auth.apiKeyId,
        req.auth.agentId,
        body.topics ?? [],
        expiresAt,
      ],
    );
    res.status(201).json({
      token,
      expiresAt: expiresAt.toISOString(),
      streamUrl: `/api/v1/events/stream?token=${token}`,
    });
  }),
);

eventsRouter.post(
  '/projects/:projectId/webhooks',
  h(async (req, res) => {
    const body = parseBody(
      z.object({
        url: z.string().url(),
        secret: z.string().min(8).optional(),
        eventPrefixes: z.array(z.string().min(1)).max(64).default([]),
      }),
      req.body,
    );
    const projectId = pathParam(req, 'projectId');
    await assertProjectRole(getPool(), req.auth, projectId, 'admin');
    await assertSafeWebhookUrl(body.url);
    const row = (
      await getPool().query(
        `INSERT INTO webhooks (project_id, url, secret, event_prefixes, created_by_account_id)
         VALUES ($1,$2,$3,$4,$5)
         RETURNING id, project_id, url, event_prefixes, status, created_at`,
        [projectId, body.url, body.secret ?? null, body.eventPrefixes, req.auth.accountId],
      )
    ).rows[0];
    await startEventService();
    res.status(201).json({
      id: row.id,
      projectId: row.project_id,
      url: row.url,
      eventPrefixes: row.event_prefixes,
      status: row.status,
      createdAt: row.created_at,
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
        `SELECT id, project_id, url, event_prefixes, status, created_at
         FROM webhooks WHERE project_id = $1 ORDER BY created_at`,
        [projectId],
      )
    ).rows;
    res.json({
      items: rows.map((row) => ({
        id: row.id,
        projectId: row.project_id,
        url: row.url,
        eventPrefixes: row.event_prefixes,
        status: row.status,
        createdAt: row.created_at,
      })),
      total: rows.length,
    });
  }),
);

eventsRouter.delete(
  '/webhooks/:webhookId',
  h(async (req, res) => {
    const webhookId = pathParam(req, 'webhookId');
    const row = (
      await getPool().query(`SELECT id, project_id FROM webhooks WHERE id = $1`, [webhookId])
    ).rows[0];
    if (!row) throw Errors.notFound('Webhook', webhookId);
    await assertProjectRole(getPool(), req.auth, row.project_id, 'admin');
    await getPool().query(`UPDATE webhooks SET status = 'disabled' WHERE id = $1`, [row.id]);
    res.json({ id: row.id, status: 'disabled' });
  }),
);

publicEventsRouter.get(
  '/events/stream',
  h(async (req: Request, res: Response) => {
    const rawToken = req.query.token ?? req.query.stream_token;
    let identity: PresenceIdentity;
    let projectId: string;

    if (typeof rawToken === 'string' && rawToken) {
      const consumed = await consumeStreamToken(rawToken);
      if (!consumed) throw Errors.unauthorized('stream token 无效、已使用或已过期');
      identity = consumed;
      projectId = consumed.projectId;
    } else {
      await new Promise<void>((resolve, reject) => {
        void authMiddleware(req, res, (error?: unknown) => (error ? reject(error) : resolve()));
      });
      const parsedProjectId = z.string().uuid().safeParse(req.query.projectId);
      if (!parsedProjectId.success) throw Errors.validation('缺少或无效的 projectId 查询参数');
      projectId = parsedProjectId.data;
      await assertProjectRole(getPool(), req.auth, projectId, 'read');
      identity = {
        accountId: req.auth.accountId,
        accountName: req.auth.accountName,
        apiKeyId: req.auth.apiKeyId,
        agentId: req.auth.agentId,
        agentName: req.auth.agentName,
      };
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(`retry: 5000\n: connected\n\n`);
    res.flushHeaders?.();

    const lastEventId =
      (typeof req.headers['last-event-id'] === 'string' ? req.headers['last-event-id'] : undefined) ??
      (typeof req.query.lastEventId === 'string' ? req.query.lastEventId : undefined);
    let connection: SseConnection | null = null;
    let closed = false;
    res.on('close', () => {
      closed = true;
      if (connection) void unregisterSseConnection(connection).catch(() => undefined);
    });

    connection = await registerSseConnection(res, projectId, identity, lastEventId);
    if (closed) {
      await unregisterSseConnection(connection);
      return;
    }
  }),
);
