import crypto from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { hostname } from 'node:os';
import type { Response } from 'express';
import type pg from 'pg';
import { getPool, withTransaction } from '../../database/db.js';
import { Errors } from '../../common/errors.js';
import { appLogger } from '../../observability/logger.js';
import {
  recordRuntimeWorkerError,
  recordRuntimeWorkerSuccess,
} from '../../observability/workers.js';
import { PresenceLeaseStore, type PresenceIdentity } from './presence.js';

export type { PresenceIdentity } from './presence.js';

const INSTANCE_ID = `${hostname()}:${process.pid}:${crypto.randomBytes(4).toString('hex')}`;
const EVENT_CHANNEL = 'collab_event_outbox';
const HEARTBEAT_INTERVAL_MS = envInt('SSE_HEARTBEAT_INTERVAL_MS', 15_000, 1_000, 300_000);
const PRESENCE_TTL_SECONDS = envInt('PRESENCE_TTL_SECONDS', 45, 5, 3_600);
const presenceLeases = new PresenceLeaseStore(getPool, INSTANCE_ID, PRESENCE_TTL_SECONDS);

export interface ConsumedStreamToken extends PresenceIdentity {
  projectId: string;
}

interface OutboxRow {
  id: string;
  project_id: string;
  project_sequence: string;
  schema_version: number;
  event_type: string;
  payload: Record<string, unknown>;
  created_at: string | Date;
  attempt_count: number;
}

interface WebhookDeliveryRow {
  id: string;
  webhook_id: string;
  url: string;
  secret: string | null;
  event_id: string;
  project_id: string;
  project_sequence: string;
  schema_version: number;
  event_type: string;
  payload: Record<string, unknown>;
  event_created_at: string | Date;
  attempt_count: number;
}

export interface SseConnection {
  id: string;
  res: Response;
  projectId: string;
  identity: PresenceIdentity;
  lastSequence: string;
  pumping: boolean;
  closed: boolean;
  presenceRegistered: boolean;
  heartbeatPending: boolean;
  writeTail: Promise<void>;
  closeWaiters: Set<() => void>;
}

const connections = new Set<SseConnection>();
let running = false;
let pollTimer: NodeJS.Timeout | null = null;
let heartbeatTimer: NodeJS.Timeout | null = null;
let reconnectTimer: NodeJS.Timeout | null = null;
let listener: pg.PoolClient | null = null;
let listenerNotificationHandler: (() => void) | null = null;
let listenerErrorHandler: ((error: Error) => void) | null = null;
const activePumpPromises = new Set<Promise<void>>();
const activePresenceOperations = new Set<Promise<unknown>>();
let heartbeatPromise: Promise<void> | null = null;
let deliveryPromise: Promise<void> | null = null;
let lastCleanupAt = 0;

function envInt(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    appLogger.warn('runtime_integer_config_invalid', { name, value: raw, fallback });
    return fallback;
  }
  return value;
}

export function hashStreamToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

/** 原子消费使同一 token 在多个 API 副本上并发使用时也只有一个成功。 */
export async function consumeStreamToken(rawToken: string): Promise<ConsumedStreamToken | null> {
  const row = (
    await getPool().query(
      `WITH consumed AS (
         UPDATE event_stream_tokens
         SET consumed_at = now()
         WHERE token_hash = $1 AND consumed_at IS NULL AND expires_at > now()
         RETURNING project_id, account_id, api_key_id, agent_id
       )
       SELECT c.project_id, c.account_id, c.api_key_id, c.agent_id,
              a.display_name AS account_name, ai.name AS agent_name
       FROM consumed c
       JOIN accounts a ON a.id = c.account_id
       LEFT JOIN agent_identities ai ON ai.id = c.agent_id`,
      [hashStreamToken(rawToken)],
    )
  ).rows[0];
  if (!row) return null;
  return {
    projectId: row.project_id,
    accountId: row.account_id,
    accountName: row.account_name,
    apiKeyId: row.api_key_id,
    agentId: row.agent_id,
    agentName: row.agent_name,
  };
}

export async function startEventService(): Promise<void> {
  if (running) return;
  running = true;
  pollTimer = setInterval(wakeWorkers, envInt('EVENT_WORKER_POLL_MS', 1_000, 50, 60_000));
  pollTimer.unref?.();
  heartbeatTimer = setInterval(() => void sendHeartbeats(), HEARTBEAT_INTERVAL_MS);
  heartbeatTimer.unref?.();
  await ensureListener().catch((error) => {
    recordRuntimeWorkerError('event_delivery', error);
    appLogger.warn('event_listener_start_failed', { mode: 'polling_fallback', error });
    scheduleListenerReconnect();
  });
  try {
    await runEventCycle();
  } catch (error) {
    await stopEventService();
    throw error;
  }
}

export async function stopEventService(): Promise<void> {
  running = false;
  if (pollTimer) clearInterval(pollTimer);
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  if (reconnectTimer) clearTimeout(reconnectTimer);
  pollTimer = null;
  heartbeatTimer = null;
  reconnectTimer = null;

  const currentListener = listener;
  listener = null;
  if (currentListener) {
    if (listenerNotificationHandler) currentListener.off('notification', listenerNotificationHandler);
    if (listenerErrorHandler) currentListener.off('error', listenerErrorHandler);
    listenerNotificationHandler = null;
    listenerErrorHandler = null;
    await currentListener.query(`UNLISTEN ${EVENT_CHANNEL}`).catch(() => undefined);
    currentListener.release();
  }
  await Promise.allSettled([...connections].map((connection) => unregisterSseConnection(connection)));
  await Promise.allSettled([
    ...activePumpPromises,
    ...activePresenceOperations,
    heartbeatPromise,
    deliveryPromise,
  ].filter(Boolean) as Promise<void>[]);
}

async function ensureListener(): Promise<void> {
  if (!running || listener) return;
  const client = await getPool().connect();
  try {
    await client.query(`LISTEN ${EVENT_CHANNEL}`);
    listener = client;
    listenerNotificationHandler = wakeWorkers;
    listenerErrorHandler = (error: Error) => {
      if (listener !== client) return;
      recordRuntimeWorkerError('event_delivery', error);
      appLogger.warn('event_listener_error', { mode: 'polling_fallback', error });
      listener = null;
      if (listenerNotificationHandler) client.off('notification', listenerNotificationHandler);
      if (listenerErrorHandler) client.off('error', listenerErrorHandler);
      listenerNotificationHandler = null;
      listenerErrorHandler = null;
      client.release(true);
      scheduleListenerReconnect();
    };
    client.on('notification', listenerNotificationHandler);
    client.on('error', listenerErrorHandler);
    appLogger.info('event_listener_connected', { channel: EVENT_CHANNEL });
  } catch (error) {
    client.release(true);
    throw error;
  }
}

function scheduleListenerReconnect(): void {
  if (!running || reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void ensureListener().catch((error) => {
      recordRuntimeWorkerError('event_delivery', error);
      appLogger.warn('event_listener_reconnect_failed', { mode: 'polling_fallback', error });
      scheduleListenerReconnect();
    });
  }, 2_000);
  reconnectTimer.unref?.();
}

function wakeWorkers(): void {
  if (running && !listener) {
    void ensureListener().catch((error) => {
      recordRuntimeWorkerError('event_delivery', error);
      appLogger.warn('event_listener_connect_failed', { mode: 'polling_fallback', error });
      scheduleListenerReconnect();
    });
  }
  void runEventCycle().catch((error) => {
    appLogger.error('event_cycle_failed', { error });
  });
}

/** 测试和运维探针可显式等待一轮完整处理。 */
export async function runEventCycle(): Promise<void> {
  try {
    await Promise.all([pumpSseConnections(), runDeliveryWorker()]);
    recordRuntimeWorkerSuccess('event_delivery');
  } catch (error) {
    recordRuntimeWorkerError('event_delivery', error);
    throw error;
  }
}

async function pumpSseConnections(): Promise<void> {
  const byProject = new Map<string, SseConnection[]>();
  for (const connection of connections) {
    if (connection.closed || connection.pumping) continue;
    const projectConnections = byProject.get(connection.projectId) ?? [];
    projectConnections.push(connection);
    byProject.set(connection.projectId, projectConnections);
  }
  const cycle = Promise.all([...byProject.values()].map(pumpProjectConnections)).then(() => undefined);
  activePumpPromises.add(cycle);
  try {
    await cycle;
  } finally {
    activePumpPromises.delete(cycle);
  }
}

export async function pumpProjectConnections(projectConnections: SseConnection[]): Promise<void> {
  const activeConnections = projectConnections.filter((connection) => !connection.closed && !connection.pumping);
  if (!activeConnections.length) return;
  const projectId = activeConnections[0].projectId;
  if (activeConnections.some((connection) => connection.projectId !== projectId)) {
    throw new Error('SSE project pump cannot mix project connections');
  }
  for (const connection of activeConnections) connection.pumping = true;
  try {
    const minimumSequence = activeConnections.reduce(
      (minimum, connection) => BigInt(connection.lastSequence) < minimum ? BigInt(connection.lastSequence) : minimum,
      BigInt(activeConnections[0].lastSequence),
    ).toString();
    const rows = (
      await getPool().query(
        `SELECT id, project_id, project_sequence, schema_version, event_type, payload, created_at, attempt_count
         FROM event_outbox
         WHERE project_id = $1 AND project_sequence > $2::bigint
         ORDER BY project_sequence
         LIMIT 250`,
        [projectId, minimumSequence],
      )
    ).rows as OutboxRow[];
    await Promise.all(activeConnections.map((connection) => deliverOutboxRows(connection, rows)));
  } catch (error) {
    if (activeConnections.some((connection) => !connection.closed)) {
      recordRuntimeWorkerError('event_delivery', error);
      appLogger.warn('sse_pump_failed', { error });
    }
  } finally {
    for (const connection of activeConnections) connection.pumping = false;
  }
}

async function deliverOutboxRows(connection: SseConnection, rows: OutboxRow[]): Promise<void> {
  for (const row of rows) {
    if (
      connection.closed
      || row.project_id !== connection.projectId
      || BigInt(row.project_sequence) <= BigInt(connection.lastSequence)
    ) continue;
    const envelope = {
      ...(row.payload ?? {}),
      eventType: row.event_type,
      projectId: row.project_id,
      sequence: row.project_sequence,
      schemaVersion: row.schema_version,
      occurredAt: new Date(row.created_at).toISOString(),
    };
    const delivered = await writeSseFrame(
      connection,
      `id: ${row.id}\ndata: ${JSON.stringify(envelope)}\n\n`,
    );
    if (!delivered) break;
    connection.lastSequence = row.project_sequence;
  }
}

async function writeSseFrameDirect(connection: SseConnection, frame: string): Promise<boolean> {
  if (connection.closed || connection.res.destroyed || connection.res.writableEnded) return false;
  if (connection.res.write(frame)) return true;
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const timeout = setTimeout(() => {
      void unregisterSseConnection(connection).catch(() => undefined);
      finish(false);
      connection.res.destroy();
    }, envInt('SSE_WRITE_TIMEOUT_MS', 10_000, 100, 300_000));
    timeout.unref?.();
    const finish = (delivered: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      connection.res.off('drain', onDrain);
      connection.res.off('close', onClose);
      connection.closeWaiters.delete(onConnectionClosed);
      resolve(delivered);
    };
    const onDrain = () => finish(!connection.closed);
    const onClose = () => finish(false);
    const onConnectionClosed = () => finish(false);
    connection.res.once('drain', onDrain);
    connection.res.once('close', onClose);
    connection.closeWaiters.add(onConnectionClosed);
    if (connection.closed || connection.res.destroyed || connection.res.writableEnded) onConnectionClosed();
  });
}

export function writeSseFrame(connection: SseConnection, frame: string): Promise<boolean> {
  const write = connection.writeTail.then(() => writeSseFrameDirect(connection, frame));
  connection.writeTail = write.then(() => undefined, () => undefined);
  return write;
}

export async function registerSseConnection(
  res: Response,
  projectId: string,
  identity: PresenceIdentity,
  lastEventId?: string,
): Promise<SseConnection> {
  await startEventService();
  let lastSequence = '0';
  let resyncReason: string | null = null;
  if (lastEventId) {
    const anchor = (
      await getPool().query(
        `SELECT project_sequence FROM event_outbox WHERE id = $1 AND project_id = $2`,
        [lastEventId, projectId],
      )
    ).rows[0];
    if (anchor) {
      lastSequence = anchor.project_sequence;
    } else {
      lastSequence = await currentProjectSequence(projectId);
      resyncReason = 'last_event_id_out_of_window';
    }
  } else {
    lastSequence = await currentProjectSequence(projectId);
  }

  const conn: SseConnection = {
    id: crypto.randomUUID(),
    res,
    projectId,
    identity,
    lastSequence,
    pumping: false,
    closed: false,
    presenceRegistered: false,
    heartbeatPending: false,
    writeTail: Promise.resolve(),
    closeWaiters: new Set(),
  };
  try {
    await presenceLeases.register(conn.id, projectId, identity);
    conn.presenceRegistered = true;
    connections.add(conn);
    if (resyncReason) {
      await writeSseFrame(conn, `data: ${JSON.stringify({ eventType: 'resync', reason: resyncReason })}\n\n`);
    }
    await sendPresenceSnapshot(conn);
    if (lastEventId) await pumpProjectConnections([conn]);
    return conn;
  } catch (error) {
    markConnectionClosed(conn);
    connections.delete(conn);
    if (conn.presenceRegistered) {
      conn.presenceRegistered = false;
      await presenceLeases.disconnect(conn.id).catch(() => undefined);
    }
    throw error;
  }
}

function markConnectionClosed(conn: SseConnection): void {
  if (conn.closed) return;
  conn.closed = true;
  for (const notify of [...conn.closeWaiters]) notify();
  conn.closeWaiters.clear();
}

export async function unregisterSseConnection(conn: SseConnection): Promise<void> {
  markConnectionClosed(conn);
  connections.delete(conn);
  if (!conn.presenceRegistered) return;
  conn.presenceRegistered = false;
  const disconnect = presenceLeases.disconnect(conn.id);
  activePresenceOperations.add(disconnect);
  try {
    await disconnect;
  } finally {
    activePresenceOperations.delete(disconnect);
  }
}

async function currentProjectSequence(projectId: string): Promise<string> {
  const row = (
    await getPool().query(
      `SELECT COALESCE(max(project_sequence), 0)::bigint AS sequence
       FROM event_outbox WHERE project_id = $1`,
      [projectId],
    )
  ).rows[0];
  return row.sequence;
}

async function sendPresenceSnapshot(conn: SseConnection): Promise<void> {
  const visible = await presenceLeases.snapshot(conn.projectId);
  await writeSseFrame(
    conn,
    `data: ${JSON.stringify({
      eventType: 'presence.snapshot',
      projectId: conn.projectId,
      agents: visible,
    })}\n\n`,
  );
}

async function heartbeatConnection(connection: SseConnection): Promise<void> {
  if (connection.closed || connection.heartbeatPending) return;
  connection.heartbeatPending = true;
  try {
    const renewed = await presenceLeases.heartbeat(connection.id);
    if (!renewed && !connection.closed) {
      await presenceLeases.register(connection.id, connection.projectId, connection.identity);
      if (connection.closed) {
        await presenceLeases.disconnect(connection.id);
        return;
      }
      connection.presenceRegistered = true;
    }
    await writeSseFrame(connection, `: heartbeat ${new Date().toISOString()}\n\n`);
  } catch (error) {
    if (!connection.closed) {
      recordRuntimeWorkerError('event_delivery', error);
      appLogger.warn('sse_heartbeat_failed', { error });
    }
  } finally {
    connection.heartbeatPending = false;
  }
}

async function sendHeartbeats(): Promise<void> {
  if (heartbeatPromise) return heartbeatPromise;
  heartbeatPromise = Promise.all([...connections].map(heartbeatConnection)).then(() => undefined).finally(() => {
    heartbeatPromise = null;
  });
  return heartbeatPromise;
}

async function runDeliveryWorker(): Promise<void> {
  if (deliveryPromise) return deliveryPromise;
  deliveryPromise = runDeliveryCycle().finally(() => {
    deliveryPromise = null;
  });
  return deliveryPromise;
}

async function runDeliveryCycle(): Promise<void> {
  await cancelDisabledWebhookDeliveries();
  const outboxRows = await claimOutboxRows();
  for (const row of outboxRows) await fanOutEvent(row);
  const deliveries = await claimWebhookDeliveries();
  await Promise.all(deliveries.map(deliverWebhook));

  const cleanupInterval = envInt('EVENT_MAINTENANCE_INTERVAL_MS', 60_000, 1_000, 3_600_000);
  if (Date.now() - lastCleanupAt > cleanupInterval) {
    const result = await runEventMaintenance();
    lastCleanupAt = Date.now();
    appLogger.info('event_maintenance_completed', result);
  }
}

export async function runEventMaintenance(): Promise<{
  expiredPresenceSessions: number;
  deletedOutboxEvents: number;
}> {
  const presence = await presenceLeases.cleanupExpired();
  await getPool().query(
    `DELETE FROM event_stream_tokens
     WHERE expires_at < now() - interval '1 hour' OR consumed_at < now() - interval '1 hour'`,
  );
  const publishedRetentionHours = envInt('EVENT_OUTBOX_PUBLISHED_RETENTION_HOURS', 168, 1, 87_600);
  const deadRetentionHours = envInt('EVENT_OUTBOX_DEAD_RETENTION_HOURS', 720, 1, 87_600);
  const deleted = await getPool().query(
    `DELETE FROM event_outbox e
      WHERE (
        (e.status = 'published' AND e.published_at < now() - make_interval(hours => $1))
        OR (e.status IN ('dead_letter', 'failed')
            AND e.created_at < now() - make_interval(hours => $2))
      )
      AND NOT EXISTS (
        SELECT 1 FROM webhook_deliveries d
         WHERE d.outbox_event_id = e.id AND d.status IN ('pending', 'retry', 'delivering')
      )`,
    [publishedRetentionHours, deadRetentionHours],
  );
  return {
    expiredPresenceSessions: presence.deletedSessions,
    deletedOutboxEvents: deleted.rowCount ?? 0,
  };
}

async function claimOutboxRows(): Promise<OutboxRow[]> {
  const lockSeconds = envInt('EVENT_LOCK_TIMEOUT_SECONDS', 30, 5, 3_600);
  return (
    await getPool().query(
      `WITH candidates AS (
         SELECT id
         FROM event_outbox
         WHERE next_attempt_at <= now()
           AND (
             status = 'pending'
             OR (status = 'processing' AND locked_at < now() - ($2 * interval '1 second'))
           )
         ORDER BY created_at, id
         FOR UPDATE SKIP LOCKED
         LIMIT 100
       )
       UPDATE event_outbox e
       SET status = 'processing', locked_at = now(), locked_by = $1
       FROM candidates c
       WHERE e.id = c.id
       RETURNING e.id, e.project_id, e.project_sequence, e.schema_version, e.event_type,
                 e.payload, e.created_at, e.attempt_count`,
      [INSTANCE_ID, lockSeconds],
    )
  ).rows as OutboxRow[];
}

async function fanOutEvent(row: OutboxRow): Promise<void> {
  try {
    await withTransaction(async (client) => {
      if (row.project_id) {
        await client.query(
          `INSERT INTO webhook_deliveries (webhook_id, outbox_event_id, project_id)
           SELECT w.id, $1, $2
           FROM webhooks w
           WHERE w.project_id = $2
             AND w.status = 'active'
             AND w.created_at <= $4
             AND (
               cardinality(w.event_prefixes) = 0
               OR EXISTS (
                 SELECT 1 FROM unnest(w.event_prefixes) AS prefix
                 WHERE $3 LIKE prefix || '%'
               )
             )
           ON CONFLICT (webhook_id, outbox_event_id) DO NOTHING`,
          [row.id, row.project_id, row.event_type, row.created_at],
        );
      }
      await client.query(
        `UPDATE event_outbox
         SET status = 'published', published_at = COALESCE(published_at, now()),
             locked_at = NULL, locked_by = NULL, last_error = NULL
         WHERE id = $1 AND locked_by = $2`,
        [row.id, INSTANCE_ID],
      );
    });
  } catch (error) {
    const attempts = row.attempt_count + 1;
    const maxAttempts = envInt('EVENT_MAX_ATTEMPTS', 10, 1, 100);
    const dead = attempts >= maxAttempts;
    await getPool().query(
      `UPDATE event_outbox
       SET status = $3, attempt_count = $4, next_attempt_at = $5,
           locked_at = NULL, locked_by = NULL, last_error = $6
       WHERE id = $1 AND locked_by = $2`,
      [
        row.id,
        INSTANCE_ID,
        dead ? 'dead_letter' : 'pending',
        attempts,
        new Date(Date.now() + retryDelay(attempts)),
        errorText(error),
      ],
    );
  }
}

async function cancelDisabledWebhookDeliveries(): Promise<void> {
  await getPool().query(
    `UPDATE webhook_deliveries d
     SET status = 'cancelled', locked_at = NULL, locked_by = NULL,
         last_error = 'webhook disabled', updated_at = now()
     FROM webhooks w
     WHERE d.webhook_id = w.id AND w.status <> 'active'
       AND d.status IN ('pending', 'retry', 'delivering')`,
  );
}

async function claimWebhookDeliveries(): Promise<WebhookDeliveryRow[]> {
  const lockSeconds = envInt('EVENT_LOCK_TIMEOUT_SECONDS', 30, 5, 3_600);
  return (
    await getPool().query(
      `WITH candidates AS (
         SELECT d.id
         FROM webhook_deliveries d
         JOIN webhooks w ON w.id = d.webhook_id AND w.status = 'active'
         WHERE d.next_attempt_at <= now()
           AND (
             d.status IN ('pending', 'retry')
             OR (d.status = 'delivering' AND d.locked_at < now() - ($2 * interval '1 second'))
           )
         ORDER BY d.created_at, d.id
         FOR UPDATE OF d SKIP LOCKED
         LIMIT 20
       ), claimed AS (
         UPDATE webhook_deliveries d
         SET status = 'delivering', locked_at = now(), locked_by = $1, updated_at = now()
         FROM candidates c
         WHERE d.id = c.id
         RETURNING d.*
       )
       SELECT c.id, c.webhook_id, w.url, w.secret,
              e.id AS event_id, e.project_id, e.project_sequence, e.schema_version,
              e.event_type, e.payload, e.created_at AS event_created_at, c.attempt_count
       FROM claimed c
       JOIN webhooks w ON w.id = c.webhook_id
       JOIN event_outbox e ON e.id = c.outbox_event_id`,
      [INSTANCE_ID, lockSeconds],
    )
  ).rows as WebhookDeliveryRow[];
}

async function deliverWebhook(delivery: WebhookDeliveryRow): Promise<void> {
  let responseStatus: number | null = null;
  try {
    await assertSafeWebhookUrl(delivery.url);
    const body = JSON.stringify({
      ...(delivery.payload ?? {}),
      id: delivery.event_id,
      sequence: delivery.project_sequence,
      schemaVersion: delivery.schema_version,
      eventType: delivery.event_type,
      projectId: delivery.project_id,
      occurredAt: new Date(delivery.event_created_at).toISOString(),
    });
    const timestamp = String(Math.floor(Date.now() / 1_000));
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-Collab-Event': delivery.event_type,
      'X-Collab-Event-Id': delivery.event_id,
      'X-Collab-Delivery': delivery.id,
      'X-Collab-Timestamp': timestamp,
    };
    if (delivery.secret) {
      const signature = crypto
        .createHmac('sha256', delivery.secret)
        .update(`${timestamp}.${body}`)
        .digest('hex');
      headers['X-Collab-Signature'] = `sha256=${signature}`;
    }

    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      envInt('WEBHOOK_TIMEOUT_MS', 5_000, 100, 60_000),
    );
    timeout.unref?.();
    try {
      const response = await fetch(delivery.url, {
        method: 'POST',
        headers,
        body,
        signal: controller.signal,
        redirect: 'manual',
      });
      responseStatus = response.status;
      await response.body?.cancel().catch(() => undefined);
      if (response.status < 200 || response.status >= 300) {
        throw new Error(`HTTP ${response.status}`);
      }
    } finally {
      clearTimeout(timeout);
    }

    await getPool().query(
      `UPDATE webhook_deliveries
       SET status = 'succeeded', attempt_count = attempt_count + 1,
           response_status = $3, delivered_at = now(), updated_at = now(),
           locked_at = NULL, locked_by = NULL, last_error = NULL
       WHERE id = $1 AND locked_by = $2`,
      [delivery.id, INSTANCE_ID, responseStatus],
    );
  } catch (error) {
    const attempts = delivery.attempt_count + 1;
    const maxAttempts = envInt('WEBHOOK_MAX_ATTEMPTS', 8, 1, 100);
    const dead = attempts >= maxAttempts;
    await getPool().query(
      `UPDATE webhook_deliveries
       SET status = $3, attempt_count = $4, response_status = $5,
           next_attempt_at = $6, last_error = $7, updated_at = now(),
           locked_at = NULL, locked_by = NULL
       WHERE id = $1 AND locked_by = $2`,
      [
        delivery.id,
        INSTANCE_ID,
        dead ? 'dead_letter' : 'retry',
        attempts,
        responseStatus,
        new Date(Date.now() + retryDelay(attempts)),
        errorText(error),
      ],
    );
  }
}

function retryDelay(attempt: number): number {
  const base = envInt('WEBHOOK_RETRY_BASE_MS', 1_000, 10, 3_600_000);
  return Math.min(3_600_000, base * 2 ** Math.min(attempt - 1, 12));
}

function errorText(error: unknown): string {
  const value = error instanceof Error ? error.message : String(error);
  return value.slice(0, 2_000);
}

/** DNS 和字面地址均拒绝内网/环回/链路本地；投递时重新校验并禁止重定向。 */
export async function assertSafeWebhookUrl(value: string): Promise<void> {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw Errors.validation('Webhook 仅支持 http/https URL');
  }
  if (url.username || url.password) throw Errors.validation('Webhook URL 不允许包含凭证');
  if (process.env.ALLOW_PRIVATE_WEBHOOK_TARGETS === 'true') return;

  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost')) {
    throw Errors.validation('Webhook URL 不允许指向本机或私有网络');
  }
  let addresses: Array<{ address: string }>;
  try {
    addresses = await lookup(host, { all: true, verbatim: true });
  } catch {
    throw Errors.validation('Webhook 主机无法解析');
  }
  if (!addresses.length || addresses.some(({ address }) => !isPublicAddress(address))) {
    throw Errors.validation('Webhook URL 不允许指向本机、私有、链路本地或保留地址');
  }
}

function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) {
    const octets = address.split('.').map(Number);
    const [a, b] = octets;
    return !(
      a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 0) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0 && octets[2] === 2) ||
      (a === 198 && (b === 18 || b === 19 || b === 51)) ||
      (a === 203 && b === 0 && octets[2] === 113)
    );
  }
  if (family === 6) {
    const normalized = address.toLowerCase();
    if (normalized.startsWith('::ffff:')) return isPublicAddress(normalized.slice(7));
    return !(
      normalized === '::' || normalized === '::1' ||
      normalized.startsWith('fc') || normalized.startsWith('fd') ||
      /^fe[89ab]/.test(normalized) || normalized.startsWith('ff') ||
      normalized.startsWith('2001:db8:')
    );
  }
  return false;
}
