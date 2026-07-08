import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createTestApp, destroyTestApp, DEV_AUTH, seedIds } from '../../test/setup.js';
import { getPool } from '../../database/db.js';
import { createRequirement } from '../../test/helpers.js';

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
  await destroyTestApp();
});

async function issueStreamToken(): Promise<{ token: string; expiresAt: string; streamUrl: string }> {
  const res = await request(app).post('/api/v1/events/stream-token').set(DEV_AUTH).send({ projectId });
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
    const published = (
      await getPool().query(
        `SELECT count(*)::int AS n FROM event_outbox WHERE event_type = 'requirement.created' AND status = 'published'`,
      )
    ).rows[0].n;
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
});
