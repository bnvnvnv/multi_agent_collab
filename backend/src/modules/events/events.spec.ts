import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import type { Express, Response as ExpressResponse } from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createTestApp, destroyTestApp, DEV_AUTH, seedIds } from '../../test/setup.js';
import { getPool } from '../../database/db.js';
import { createRequirement } from '../../test/helpers.js';
import {
  runEventCycle,
  runEventMaintenance,
  pumpProjectConnections,
  startEventService,
  stopEventService,
  writeSseFrame,
  type SseConnection,
} from './events.service.js';

let app: Express;
let projectId: string;
let server: Server;
let baseUrl: string;

beforeAll(async () => {
  app = await createTestApp();
  projectId = (await seedIds()).projectId;
  // SSE 用真实端口 + 全局 fetch 读流（supertest 拿原始流不便）
  server = app.listen(0);
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  // 强制断开 keep-alive 的 SSE 连接后关闭
  (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await stopEventService();
  await destroyTestApp();
});

async function eventually<T>(read: () => Promise<T>, accept: (value: T) => boolean, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let value = await read();
  while (!accept(value)) {
    if (Date.now() > deadline) throw new Error(`等待数据库状态超时，最后值: ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
    value = await read();
  }
  return value;
}

async function issueStreamToken(forProjectId = projectId): Promise<{ token: string; expiresAt: string; streamUrl: string }> {
  const res = await request(app).post('/api/v1/events/stream-token').set(DEV_AUTH).send({ projectId: forProjectId });
  expect(res.status).toBe(201);
  return res.body;
}

/** 读取 SSE 流直到累计缓冲满足断言或超时。 */
async function readSseUntil(
  resp: globalThis.Response,
  predicate: (buffer: string) => boolean,
  timeoutMs = 15_000,
): Promise<string> {
  const reader = resp.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const remaining = deadline - Date.now();
    const chunk = await Promise.race([
      reader.read(),
      new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), remaining).unref()),
    ]);
    if (chunk === 'timeout') break;
    if (chunk.done) break;
    buffer += decoder.decode(chunk.value, { stream: true });
    if (predicate(buffer)) return buffer;
  }
  throw new Error(`SSE 超时未读到期望内容，最后 500 字节: ${buffer.slice(-500)}`);
}

describe('POST /events/stream-token', () => {
  it('签发一次性短时 token（<=60s），带 streamUrl', async () => {
    const body = await issueStreamToken();
    expect(body.token).toMatch(/^st_/);
    expect(body.streamUrl).toContain(`/api/v1/events/stream?token=${body.token}`);
    expect(new Date(body.expiresAt).getTime() - Date.now()).toBeLessThanOrEqual(60_000);
  });

  it('projectId 必填，且非项目成员不能签发 token', async () => {
    const missing = await request(app).post('/api/v1/events/stream-token').set(DEV_AUTH).send({});
    expect(missing.status).toBe(400);

    const outsider = await request(app).post('/api/v1/accounts').send({ displayName: 'sse-outsider' });
    expect(outsider.status).toBe(201);
    const denied = await request(app)
      .post('/api/v1/events/stream-token')
      .set('Authorization', `Bearer ${outsider.body.apiKey.rawKey}`)
      .send({ projectId });
    expect(denied.status).toBe(403);
  });

  it('token 仅以哈希落库，两个副本并发消费只有一个成功', async () => {
    const { token } = await issueStreamToken();
    const stored = (
      await getPool().query(
        `SELECT token_hash, consumed_at FROM event_stream_tokens WHERE token_hash = $1`,
        [crypto.createHash('sha256').update(token).digest('hex')],
      )
    ).rows[0];
    expect(stored).toBeTruthy();
    expect(stored.token_hash).not.toContain(token);

    const controllerA = new AbortController();
    const controllerB = new AbortController();
    const [responseA, responseB] = await Promise.all([
      fetch(`${baseUrl}/api/v1/events/stream?token=${token}`, { signal: controllerA.signal }),
      fetch(`${baseUrl}/api/v1/events/stream?token=${token}`, { signal: controllerB.signal }),
    ]);
    expect([responseA.status, responseB.status].sort()).toEqual([200, 401]);
    controllerA.abort();
    controllerB.abort();
    const consumed = (
      await getPool().query(`SELECT consumed_at FROM event_stream_tokens WHERE token_hash = $1`, [stored.token_hash])
    ).rows[0];
    expect(consumed.consumed_at).toBeTruthy();
  });
});

describe('GET /events/stream', () => {
  it('token 鉴权建立 SSE，收到 outbox 业务事件；连接写 agent.online（只 outbox 不写 timeline）', async () => {
    const { token } = await issueStreamToken();
    const controller = new AbortController();
    try {
      const resp = await fetch(`${baseUrl}/api/v1/events/stream?token=${token}`, {
        signal: controller.signal,
        headers: { Accept: 'text/event-stream' },
      });
      expect(resp.status).toBe(200);
      expect(resp.headers.get('content-type')).toContain('text/event-stream');

      // 触发业务事件（写事务同时写 timeline + outbox），SSE 应在 1s 轮询后推送
      await createRequirement(app, projectId, 'sse-需求A');
      const buffer = await readSseUntil(
        resp,
        (b) => b.includes('"eventType":"requirement.created"') && b.includes('sse-需求A'),
      );
      // 连接建立即下发 presence 快照（在线列表校准，含自己）
      expect(buffer).toContain('"eventType":"presence.snapshot"');
      expect(buffer).toContain('"displayName"');
      // 事件帧格式：id / data（无名事件：eventType 在 data 信封内，onmessage 才收得到）
      const frame = /id: ([0-9a-f-]{36})\ndata: (\{[^\n]*"eventType":"requirement\.created"[^\n]*\})\n/.exec(buffer);
      expect(frame).toBeTruthy();
      expect(buffer).not.toContain('\nevent: '); // 不得再出现命名事件字段
      const payload = JSON.parse(frame![2]);
      expect(payload.projectId).toBe(projectId);
      expect(payload.eventType).toBe('requirement.created');
      expect(Number(payload.sequence)).toBeGreaterThan(0);
      expect(payload.schemaVersion).toBe(1);
    } finally {
      controller.abort();
    }
    // agent.online 写入 outbox（不写 timeline）
    const online = (
      await getPool().query(`SELECT count(*)::int AS n FROM event_outbox WHERE event_type = 'agent.online'`)
    ).rows[0].n;
    expect(online).toBeGreaterThanOrEqual(1);
    const onlineTimeline = (
      await getPool().query(`SELECT count(*)::int AS n FROM timeline_events WHERE event_type = 'agent.online'`)
    ).rows[0].n;
    expect(onlineTimeline).toBe(0);
    // 推送过的事件被置 published
    const published = await eventually(
      async () => (
        await getPool().query(
          `SELECT count(*)::int AS n FROM event_outbox WHERE event_type = 'requirement.created' AND status = 'published'`,
        )
      ).rows[0].n as number,
      (count) => count > 0,
    );
    expect(published).toBeGreaterThanOrEqual(1);
  });

  it('Last-Event-ID 从指定 outbox id 之后补发断线期间的事件', async () => {
    // 第一段连接：读到需求 B 的事件并记录其 outbox id
    const first = await issueStreamToken();
    const controller1 = new AbortController();
    let lastEventId = '';
    try {
      const resp1 = await fetch(`${baseUrl}/api/v1/events/stream?token=${first.token}`, {
        signal: controller1.signal,
      });
      await createRequirement(app, projectId, 'sse-需求B');
      const buffer = await readSseUntil(
        resp1,
        (b) => b.includes('"eventType":"requirement.created"') && b.includes('sse-需求B'),
      );
      const match = /id: ([0-9a-f-]{36})\ndata: [^\n]*sse-需求B/.exec(buffer);
      expect(match).toBeTruthy();
      lastEventId = match![1];
    } finally {
      controller1.abort();
    }
    // 等待断开清理（连接归零 → 轮询器停止），断线期间产生新事件
    await new Promise((resolve) => setTimeout(resolve, 300));
    await createRequirement(app, projectId, 'sse-需求C-断线期间');

    // 第二段连接：带 Last-Event-ID → 服务端补发断线期间的事件
    const second = await issueStreamToken();
    const controller2 = new AbortController();
    try {
      const resp2 = await fetch(`${baseUrl}/api/v1/events/stream?token=${second.token}`, {
        signal: controller2.signal,
        headers: { 'Last-Event-ID': lastEventId },
      });
      const buffer2 = await readSseUntil(
        resp2,
        (b) => b.includes('"eventType":"requirement.created"') && b.includes('sse-需求C-断线期间'),
      );
      // 补发不应重复包含锚点事件本身
      expect(buffer2).not.toContain(`id: ${lastEventId}\n`);
    } finally {
      controller2.abort();
    }
  });

  it('严格隔离其他项目及缺少 projectId 的事件，跨项目 Last-Event-ID 不能作为锚点', async () => {
    const otherProject = await request(app)
      .post('/api/v1/projects')
      .set(DEV_AUTH)
      .send({ name: 'sse-other-project' });
    expect(otherProject.status).toBe(201);

    const { token } = await issueStreamToken(projectId);
    const controller = new AbortController();
    try {
      const resp = await fetch(`${baseUrl}/api/v1/events/stream?token=${token}`, { signal: controller.signal });
      await createRequirement(app, otherProject.body.id, 'sse-其他项目机密');
      await getPool().query(
        `INSERT INTO event_outbox (event_type, payload) VALUES ('system.unscoped', $1)`,
        [JSON.stringify({ summary: 'sse-无项目机密' })],
      );
      await createRequirement(app, projectId, 'sse-本项目可见');
      const buffer = await readSseUntil(resp, (b) => b.includes('sse-本项目可见'));
      expect(buffer).not.toContain('sse-其他项目机密');
      expect(buffer).not.toContain('sse-无项目机密');
    } finally {
      controller.abort();
    }

    const foreignEvent = (
      await getPool().query(
        `SELECT id FROM event_outbox
         WHERE event_type = 'requirement.created' AND payload->>'projectId' = $1
         ORDER BY created_at DESC LIMIT 1`,
        [otherProject.body.id],
      )
    ).rows[0];
    expect(foreignEvent).toBeTruthy();

    const replayToken = await issueStreamToken(projectId);
    const replayController = new AbortController();
    try {
      const replay = await fetch(`${baseUrl}/api/v1/events/stream?token=${replayToken.token}`, {
        signal: replayController.signal,
        headers: { 'Last-Event-ID': foreignEvent.id },
      });
      const buffer = await readSseUntil(replay, (b) => b.includes('last_event_id_out_of_window'));
      expect(buffer).not.toContain('sse-其他项目机密');
    } finally {
      replayController.abort();
    }
  });

  it('stream token 单次消费：重放已用 token → 401；无鉴权 → 401', async () => {
    const { token } = await issueStreamToken();
    const controller = new AbortController();
    const resp = await fetch(`${baseUrl}/api/v1/events/stream?token=${token}`, { signal: controller.signal });
    expect(resp.status).toBe(200);
    controller.abort();

    const replay = await fetch(`${baseUrl}/api/v1/events/stream?token=${token}`);
    expect(replay.status).toBe(401);
    const anonymous = await fetch(`${baseUrl}/api/v1/events/stream`);
    expect(anonymous.status).toBe(401);
  });

  it('Authorization 头直连（Agent 端方式）也可订阅', async () => {
    const controller = new AbortController();
    try {
      const resp = await fetch(`${baseUrl}/api/v1/events/stream?projectId=${projectId}`, {
        signal: controller.signal,
        headers: { Authorization: 'Bearer dev-key' },
      });
      expect(resp.status).toBe(200);
      await createRequirement(app, projectId, 'sse-需求D-头鉴权');
      await readSseUntil(resp, (b) => b.includes('sse-需求D-头鉴权'));
    } finally {
      controller.abort();
    }
  });

  it('Authorization 头直连也必须显式指定有效 projectId', async () => {
    const missing = await fetch(`${baseUrl}/api/v1/events/stream`, {
      headers: { Authorization: 'Bearer dev-key' },
    });
    expect(missing.status).toBe(400);
  });
});

describe('SSE 流可靠性', () => {
  it('同项目连接共享一次 outbox replay 查询并分别推进水位', async () => {
    await stopEventService();
    try {
      const baseline = (
        await getPool().query(
          'SELECT COALESCE(max(project_sequence), 0)::bigint AS sequence FROM event_outbox WHERE project_id = $1',
          [projectId],
        )
      ).rows[0].sequence as string;
      const inserted = await getPool().query(
        `INSERT INTO event_outbox (project_id, event_type, payload)
         VALUES ($1, 'pump.shared.first', $2), ($1, 'pump.shared.second', $2)
         RETURNING project_sequence`,
        [projectId, JSON.stringify({ projectId })],
      );

      class WritableResponse extends EventEmitter {
        writes: string[] = [];
        write(chunk: string): boolean {
          this.writes.push(chunk);
          return true;
        }
      }
      const makeConnection = (response: WritableResponse): SseConnection => ({
        id: crypto.randomUUID(),
        res: response as unknown as ExpressResponse,
        projectId,
        identity: {
          accountId: crypto.randomUUID(), accountName: 'pump', apiKeyId: crypto.randomUUID(),
          agentId: null, agentName: null,
        },
        lastSequence: baseline,
        pumping: false,
        closed: false,
        presenceRegistered: false,
        heartbeatPending: false,
        writeTail: Promise.resolve(),
        closeWaiters: new Set(),
      });
      const responseA = new WritableResponse();
      const responseB = new WritableResponse();
      const querySpy = vi.spyOn(getPool(), 'query');
      try {
        const connectionA = makeConnection(responseA);
        const connectionB = makeConnection(responseB);
        await pumpProjectConnections([connectionA, connectionB]);
        const replayReads = querySpy.mock.calls.filter(([sql]) => (
          typeof sql === 'string' && sql.includes('FROM event_outbox') && sql.includes('project_sequence >')
        ));
        expect(replayReads).toHaveLength(1);
        expect(responseA.writes.filter((frame) => frame.includes('pump.shared.'))).toHaveLength(2);
        expect(responseB.writes.filter((frame) => frame.includes('pump.shared.'))).toHaveLength(2);
        const latest = String(inserted.rows.at(-1).project_sequence);
        expect(BigInt(connectionA.lastSequence)).toBeGreaterThanOrEqual(BigInt(latest));
        expect(BigInt(connectionB.lastSequence)).toBeGreaterThanOrEqual(BigInt(latest));
      } finally {
        querySpy.mockRestore();
      }
    } finally {
      await startEventService();
    }
  });

  it('慢连接写超时后清理监听并允许快连接继续下一批', async () => {
    await stopEventService();
    process.env.SSE_WRITE_TIMEOUT_MS = '100';
    try {
      const baseline = (
        await getPool().query(
          'SELECT COALESCE(max(project_sequence), 0)::bigint AS sequence FROM event_outbox WHERE project_id = $1',
          [projectId],
        )
      ).rows[0].sequence as string;
      await getPool().query(
        `INSERT INTO event_outbox (project_id, event_type, payload)
         SELECT $1::uuid, 'pump.timeout.' || n,
                jsonb_build_object('projectId', $1::uuid::text, 'n', n)
           FROM generate_series(1, 251) AS n`,
        [projectId],
      );
      const latest = (
        await getPool().query(
          'SELECT max(project_sequence)::bigint AS sequence FROM event_outbox WHERE project_id = $1',
          [projectId],
        )
      ).rows[0].sequence as string;

      class SlowResponse extends EventEmitter {
        writes: string[] = [];
        destroyed = false;
        writableEnded = false;
        write(chunk: string): boolean {
          this.writes.push(chunk);
          return false;
        }
        destroy(): this {
          this.destroyed = true;
          this.emit('close');
          return this;
        }
      }
      class FastResponse extends EventEmitter {
        writes: string[] = [];
        destroyed = false;
        writableEnded = false;
        write(chunk: string): boolean {
          this.writes.push(chunk);
          return true;
        }
      }
      const makeConnection = (response: EventEmitter): SseConnection => ({
        id: crypto.randomUUID(),
        res: response as unknown as ExpressResponse,
        projectId,
        identity: {
          accountId: crypto.randomUUID(), accountName: 'pump-timeout', apiKeyId: crypto.randomUUID(),
          agentId: null, agentName: null,
        },
        lastSequence: baseline,
        pumping: false,
        closed: false,
        presenceRegistered: false,
        heartbeatPending: false,
        writeTail: Promise.resolve(),
        closeWaiters: new Set(),
      });
      const slowResponse = new SlowResponse();
      const fastResponse = new FastResponse();
      const slowConnection = makeConnection(slowResponse);
      const fastConnection = makeConnection(fastResponse);

      await pumpProjectConnections([slowConnection, fastConnection]);
      expect(slowConnection.closed).toBe(true);
      expect(slowResponse.destroyed).toBe(true);
      expect(slowResponse.listenerCount('drain')).toBe(0);
      expect(slowResponse.listenerCount('close')).toBe(0);
      expect(slowConnection.closeWaiters.size).toBe(0);
      expect(slowResponse.writes).toHaveLength(1);
      expect(fastResponse.writes).toHaveLength(250);
      expect(fastConnection.lastSequence).not.toBe(latest);

      await pumpProjectConnections([slowConnection, fastConnection]);
      expect(fastConnection.lastSequence).toBe(latest);
      expect(fastResponse.writes).toHaveLength(251);
    } finally {
      delete process.env.SSE_WRITE_TIMEOUT_MS;
      await startEventService();
    }
  });

  it('res.write 返回 false 时等待 drain，close 可中断等待', async () => {
    class BackpressureResponse extends EventEmitter {
      writes: string[] = [];
      blocked = true;

      write(chunk: string): boolean {
        this.writes.push(chunk);
        return !this.blocked;
      }
    }

    const response = new BackpressureResponse();
    const connection: SseConnection = {
      id: crypto.randomUUID(),
      res: response as unknown as ExpressResponse,
      projectId,
      identity: {
        accountId: crypto.randomUUID(), accountName: 'backpressure', apiKeyId: crypto.randomUUID(),
        agentId: null, agentName: null,
      },
      lastSequence: '0',
      pumping: false,
      closed: false,
      presenceRegistered: false,
      heartbeatPending: false,
      writeTail: Promise.resolve(),
      closeWaiters: new Set(),
    };

    let firstSettled = false;
    const firstWrite = writeSseFrame(connection, 'data: first\n\n').then((result) => {
      firstSettled = true;
      return result;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(firstSettled).toBe(false);
    response.emit('drain');
    await expect(firstWrite).resolves.toBe(true);

    const interrupted = writeSseFrame(connection, 'data: second\n\n');
    await new Promise((resolve) => setImmediate(resolve));
    response.emit('close');
    await expect(interrupted).resolves.toBe(false);
    expect(response.writes).toEqual(['data: first\n\n', 'data: second\n\n']);
  });

  it('按独立保留窗清理 published/dead outbox，保留窗口内事件', async () => {
    await stopEventService();
    process.env.EVENT_OUTBOX_PUBLISHED_RETENTION_HOURS = '1';
    process.env.EVENT_OUTBOX_DEAD_RETENTION_HOURS = '1';
    try {
      const inserted = await getPool().query(
        `INSERT INTO event_outbox
           (project_id, event_type, payload, status, published_at, created_at)
         VALUES
           ($1, 'retention.published.old', $2, 'published', now() - interval '2 hours', now() - interval '2 hours'),
           ($1, 'retention.published.recent', $2, 'published', now(), now()),
           ($1, 'retention.dead.old', $2, 'dead_letter', NULL, now() - interval '2 hours'),
           ($1, 'retention.dead.recent', $2, 'dead_letter', NULL, now())
         RETURNING id, event_type`,
        [projectId, JSON.stringify({ projectId })],
      );
      const result = await runEventMaintenance();
      expect(result.deletedOutboxEvents).toBeGreaterThanOrEqual(2);
      const remaining = await getPool().query(
        `SELECT event_type FROM event_outbox WHERE id = ANY($1::uuid[]) ORDER BY event_type`,
        [inserted.rows.map((row) => row.id)],
      );
      expect(remaining.rows.map((row) => row.event_type)).toEqual([
        'retention.dead.recent',
        'retention.published.recent',
      ]);
    } finally {
      delete process.env.EVENT_OUTBOX_PUBLISHED_RETENTION_HOURS;
      delete process.env.EVENT_OUTBOX_DEAD_RETENTION_HOURS;
      await startEventService();
    }
  });
});

interface ReceivedWebhook {
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

async function startWebhookReceiver(status: () => number): Promise<{
  server: HttpServer;
  url: string;
  received: ReceivedWebhook[];
}> {
  const received: ReceivedWebhook[] = [];
  const receiver = createHttpServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      received.push({ headers: req.headers, body });
      res.writeHead(status());
      res.end();
    });
  });
  await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  const port = (receiver.address() as AddressInfo).port;
  return { server: receiver, url: `http://127.0.0.1:${port}/webhook`, received };
}

async function closeHttpServer(httpServer: HttpServer): Promise<void> {
  httpServer.closeAllConnections?.();
  await new Promise<void>((resolve) => httpServer.close(() => resolve()));
}

describe('可靠 Webhook delivery worker', () => {
  it('默认拒绝环回/内网目标，防止基本 SSRF', async () => {
    delete process.env.ALLOW_PRIVATE_WEBHOOK_TARGETS;
    const denied = await request(app)
      .post(`/api/v1/projects/${projectId}/webhooks`)
      .set(DEV_AUTH)
      .send({ url: 'http://127.0.0.1:8080/internal', eventPrefixes: ['requirement.'] });
    expect(denied.status).toBe(400);
    expect(denied.body.message).toContain('不允许');
  });

  it('失败投递持久化，服务重启后重试成功并校验 HMAC', async () => {
    process.env.ALLOW_PRIVATE_WEBHOOK_TARGETS = 'true';
    process.env.WEBHOOK_MAX_ATTEMPTS = '4';
    process.env.WEBHOOK_RETRY_BASE_MS = '10';
    let fail = true;
    const receiver = await startWebhookReceiver(() => (fail ? 503 : 204));
    const secret = 'reliable-secret';
    try {
      const hook = await request(app)
        .post(`/api/v1/projects/${projectId}/webhooks`)
        .set(DEV_AUTH)
        .send({ url: receiver.url, secret, eventPrefixes: ['requirement.'] });
      expect(hook.status).toBe(201);

      const requirement = await createRequirement(app, projectId, 'webhook-restart-retry');
      const firstFailure = await eventually(
        async () => (
          await getPool().query(
            `SELECT d.id, d.status, d.attempt_count
             FROM webhook_deliveries d
             JOIN event_outbox e ON e.id = d.outbox_event_id
             WHERE d.webhook_id = $1 AND e.payload->>'targetId' = $2`,
            [hook.body.id, requirement.id],
          )
        ).rows[0],
        (row) => row?.status === 'retry' && row.attempt_count === 1,
      );

      // 模拟进程重启：停止 LISTEN/轮询，持久队列保留；恢复后继续同一 delivery。
      await stopEventService();
      fail = false;
      await getPool().query(`UPDATE webhook_deliveries SET next_attempt_at = now() WHERE id = $1`, [firstFailure.id]);
      await startEventService();
      await runEventCycle();

      const succeeded = await eventually(
        async () => (
          await getPool().query(
            `SELECT status, attempt_count, response_status, delivered_at
             FROM webhook_deliveries WHERE id = $1`,
            [firstFailure.id],
          )
        ).rows[0],
        (row) => row?.status === 'succeeded',
      );
      expect(succeeded).toMatchObject({ status: 'succeeded', attempt_count: 2, response_status: 204 });
      expect(succeeded.delivered_at).toBeTruthy();
      expect(receiver.received).toHaveLength(2);

      const delivered = receiver.received.at(-1)!;
      const timestamp = String(delivered.headers['x-collab-timestamp']);
      const expected = crypto.createHmac('sha256', secret).update(`${timestamp}.${delivered.body}`).digest('hex');
      expect(delivered.headers['x-collab-signature']).toBe(`sha256=${expected}`);

      await request(app).delete(`/api/v1/webhooks/${hook.body.id}`).set(DEV_AUTH);
    } finally {
      await closeHttpServer(receiver.server);
      delete process.env.ALLOW_PRIVATE_WEBHOOK_TARGETS;
      delete process.env.WEBHOOK_MAX_ATTEMPTS;
      delete process.env.WEBHOOK_RETRY_BASE_MS;
    }
  });

  it('超过最大次数进入 dead letter，不再被普通轮询领取', async () => {
    process.env.ALLOW_PRIVATE_WEBHOOK_TARGETS = 'true';
    process.env.WEBHOOK_MAX_ATTEMPTS = '2';
    process.env.WEBHOOK_RETRY_BASE_MS = '10';
    const receiver = await startWebhookReceiver(() => 503);
    try {
      const hook = await request(app)
        .post(`/api/v1/projects/${projectId}/webhooks`)
        .set(DEV_AUTH)
        .send({ url: receiver.url, eventPrefixes: ['requirement.'] });
      expect(hook.status).toBe(201);
      const requirement = await createRequirement(app, projectId, 'webhook-dead-letter');
      const firstFailure = await eventually(
        async () => (
          await getPool().query(
            `SELECT d.id, d.status, d.attempt_count
             FROM webhook_deliveries d
             JOIN event_outbox e ON e.id = d.outbox_event_id
             WHERE d.webhook_id = $1 AND e.payload->>'targetId' = $2`,
            [hook.body.id, requirement.id],
          )
        ).rows[0],
        (row) => row?.status === 'retry' && row.attempt_count === 1,
      );
      await getPool().query(`UPDATE webhook_deliveries SET next_attempt_at = now() WHERE id = $1`, [firstFailure.id]);
      await runEventCycle();
      const dead = await eventually(
        async () => (
          await getPool().query(
            `SELECT status, attempt_count, last_error FROM webhook_deliveries WHERE id = $1`,
            [firstFailure.id],
          )
        ).rows[0],
        (row) => row?.status === 'dead_letter',
      );
      expect(dead.attempt_count).toBe(2);
      expect(dead.last_error).toContain('HTTP 503');
      const callsAtDlq = receiver.received.length;
      await runEventCycle();
      expect(receiver.received).toHaveLength(callsAtDlq);
    } finally {
      await closeHttpServer(receiver.server);
      delete process.env.ALLOW_PRIVATE_WEBHOOK_TARGETS;
      delete process.env.WEBHOOK_MAX_ATTEMPTS;
      delete process.env.WEBHOOK_RETRY_BASE_MS;
    }
  });
});
