/**
 * 极简 API 封装：Node 22 全局 fetch + Bearer 头 + JSON + 统一错误对象。
 * 另含 9 条 E2E 场景共用的业务链路 helper（注册账户 → 项目 → 需求 → … → 任务交付）。
 */
import crypto from 'node:crypto';
import pg from 'pg';

export const BASE_URL = 'http://localhost:3100/api/v1';
export const DATABASE_URL = 'postgres://collab:collab@localhost:5433/collab_e2e';

// ---------------------------------------------------------------- fetch 封装

export interface ApiResponse<T = any> {
  status: number;
  body: T;
}

export interface Actor {
  accountId: string;
  apiKey: string;
  agentName?: string;
}

export interface CallOptions {
  actor?: Actor;
  body?: unknown;
  headers?: Record<string, string>;
}

export async function call<T = any>(method: string, path: string, opts: CallOptions = {}): Promise<ApiResponse<T>> {
  const headers: Record<string, string> = { 'content-type': 'application/json', ...(opts.headers ?? {}) };
  if (opts.actor) {
    headers.authorization = `Bearer ${opts.actor.apiKey}`;
    if (opts.actor.agentName) headers['x-agent-name'] = opts.actor.agentName;
  }
  const res = await fetch(`${BASE_URL}${path}`, {
    method,
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: res.status, body };
}

/** 断言状态码并返回 body；失败时抛出含响应错误对象的异常。 */
export function ok<T = any>(res: ApiResponse<T>, expected = 200, label = ''): T {
  if (res.status !== expected) {
    throw new Error(`${label || 'API'} 期望 ${expected} 实际 ${res.status}: ${JSON.stringify(res.body)}`);
  }
  return res.body;
}

export const uid = (): string => crypto.randomBytes(5).toString('hex');

// ---------------------------------------------------------------- 直连 PG（时间快进等）

export async function withDb<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: DATABASE_URL });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

// ---------------------------------------------------------------- 业务链路 helper

export async function registerAccount(displayName: string, agentName?: string): Promise<Actor> {
  const res = ok(await call('POST', '/accounts', { body: { displayName } }), 201, '注册账户');
  return { accountId: res.account.id, apiKey: res.apiKey.rawKey, agentName };
}

export interface ProjectContext {
  projectId: string;
  repositoryId: string;
  dev: Actor;
  reviewer: Actor;
}

/** 每个场景独立环境：开发账户建项目+仓库，评审账户加入为 reviewer（write 级别，可 approve/claim）。 */
export async function newProject(tag: string): Promise<ProjectContext> {
  const dev = await registerAccount(`e2e-dev-${tag}-${uid()}`, `dev-agent-${tag}`);
  const reviewer = await registerAccount(`e2e-rev-${tag}-${uid()}`, `review-agent-${tag}`);
  const project = ok(
    await call('POST', '/projects', { actor: dev, body: { name: `e2e-${tag}-${uid()}`, description: `E2E 场景 ${tag}` } }),
    201, '创建项目',
  );
  ok(
    await call('POST', `/projects/${project.id}/members`, {
      actor: dev, body: { accountId: reviewer.accountId, role: 'reviewer' },
    }),
    201, '添加评审成员',
  );
  const repo = ok(
    await call('POST', '/repositories', {
      actor: dev,
      body: { projectId: project.id, name: `order-service-${uid()}`, gitUrl: 'https://example.com/order-service.git' },
    }),
    201, '创建仓库',
  );
  return { projectId: project.id, repositoryId: repo.id, dev, reviewer };
}

export async function createRequirement(ctx: ProjectContext, title: string, extra: Record<string, unknown> = {}) {
  return ok(
    await call('POST', '/requirements', {
      actor: ctx.dev,
      body: {
        projectId: ctx.projectId,
        title,
        markdown: `# ${title}\n\n## 验收标准\n- 支付金额抵扣优惠券`,
        structuredJson: { acceptanceCriteria: [{ id: 'ac1', text: '支付金额抵扣优惠券' }] },
        repositoryIds: [ctx.repositoryId],
        ...extra,
      },
    }),
    201, '创建需求',
  );
}

export async function approveRequirement(ctx: ProjectContext, requirementId: string) {
  ok(await call('POST', `/requirements/${requirementId}/submit-review`, { actor: ctx.dev }), 200, '需求提交评审');
  return ok(await call('POST', `/requirements/${requirementId}/approve`, { actor: ctx.reviewer }), 200, '需求批准');
}

export async function createFeature(ctx: ProjectContext, requirementIds: string[], title: string) {
  return ok(
    await call('POST', '/features', {
      actor: ctx.dev,
      body: { projectId: ctx.projectId, title, requirementIds, markdown: `## ${title}` },
    }),
    201, '创建功能点',
  );
}

export async function createDesignDoc(ctx: ProjectContext, featureIds: string[], title: string) {
  return ok(
    await call('POST', '/design-docs', {
      actor: ctx.dev,
      body: { projectId: ctx.projectId, title, featureIds, markdown: `# ${title}\n设计说明` },
    }),
    201, '创建设计文档',
  );
}

export async function approveDesignDoc(ctx: ProjectContext, designDocId: string) {
  ok(await call('POST', `/design-docs/${designDocId}/submit-review`, { actor: ctx.dev }), 200, '设计提交评审');
  return ok(await call('POST', `/design-docs/${designDocId}/approve`, { actor: ctx.reviewer }), 200, '设计批准');
}

export async function createContract(
  ctx: ProjectContext,
  designDocId: string,
  contractType: 'api' | 'data',
  name: string,
  schemaJson: Record<string, unknown>,
) {
  return ok(
    await call('POST', '/contracts', {
      actor: ctx.dev,
      body: { projectId: ctx.projectId, designDocId, contractType, name, schemaJson },
    }),
    201, '创建契约',
  );
}

export const freezeContract = async (ctx: ProjectContext, contractId: string) =>
  ok(await call('POST', `/contracts/${contractId}/freeze`, { actor: ctx.dev }), 200, '冻结契约');

export function taskPayload(ctx: ProjectContext, featureIds: string[], overrides: Record<string, unknown> = {}) {
  return {
    projectId: ctx.projectId,
    title: '改造订单支付接口',
    featureIds,
    goal: '支付接口支持 couponId 抵扣',
    boundary: { inScope: ['order-service 支付模块'], outOfScope: ['退款流程'] },
    completionCriteria: ['接口通过全部必测用例'],
    impactAreas: [{ areaType: 'api', areaKey: 'POST:/pay', changeType: 'modify' }],
    testRequirements: ['支付成功用例'],
    deliverables: ['代码'],
    ...overrides,
  };
}

export async function createTask(ctx: ProjectContext, featureIds: string[], overrides: Record<string, unknown> = {}) {
  return ok(
    await call('POST', '/tasks', { actor: ctx.dev, body: taskPayload(ctx, featureIds, overrides) }),
    201, '创建任务',
  );
}

export async function approveTask(ctx: ProjectContext, taskId: string) {
  ok(await call('POST', `/tasks/${taskId}/submit-review`, { actor: ctx.dev }), 200, '任务提交评审');
  return ok(await call('POST', `/tasks/${taskId}/approve`, { actor: ctx.reviewer }), 200, '任务批准');
}

export async function claimAndStart(ctx: ProjectContext, taskId: string) {
  const claimed = ok(await call('POST', `/tasks/${taskId}/claim`, { actor: ctx.dev, body: {} }), 200, '领取任务');
  ok(await call('POST', `/tasks/${taskId}/start`, { actor: ctx.dev }), 200, '开始任务');
  return { leaseId: claimed.leaseId as string, contextSnapshotId: claimed.contextSnapshotId as string };
}

export function changesetPayload(ctx: ProjectContext, contextSnapshotId: string, overrides: Record<string, unknown> = {}) {
  return {
    contextSnapshotId,
    repositoryId: ctx.repositoryId,
    branch: `feat/pay-${uid()}`,
    diffSummary: '支付接口支持 couponId 抵扣',
    commits: [{ sha: `sha-${uid()}`, message: 'feat: coupon pay', authorName: 'dev-agent' }],
    changedFiles: ['src/modules/payment/pay.ts'],
    changedAreas: ['api:POST:/pay'],
    ciStatus: 'passed',
    ...overrides,
  };
}

export async function submitChangeset(
  ctx: ProjectContext,
  taskId: string,
  contextSnapshotId: string,
  overrides: Record<string, unknown> = {},
) {
  return ok(
    await call('POST', `/tasks/${taskId}/changesets`, {
      actor: ctx.dev,
      body: changesetPayload(ctx, contextSnapshotId, overrides),
    }),
    201, '提交 ChangeSet',
  );
}

export async function createTestCase(ctx: ProjectContext, taskId: string, overrides: Record<string, unknown> = {}) {
  return ok(
    await call('POST', `/tasks/${taskId}/test-cases`, {
      actor: ctx.reviewer,
      body: {
        title: '支付成功且优惠券抵扣',
        steps: ['创建订单', '带 couponId 发起支付'],
        expectedResult: 'payAmount 抵扣优惠券金额',
        acceptanceCriteriaId: 'ac1',
        ...overrides,
      },
    }),
    201, '创建测试用例',
  );
}

export async function submitTestRun(
  ctx: ProjectContext,
  taskId: string,
  body: Record<string, unknown>,
) {
  return ok(await call('POST', `/tasks/${taskId}/test-runs`, { actor: ctx.reviewer, body }), 201, '提交测试执行');
}

export async function submitReview(
  ctx: ProjectContext,
  targetType: string,
  targetId: string,
  targetVersion: number,
  status: string,
  comments?: string,
) {
  return ok(
    await call('POST', '/reviews', {
      actor: ctx.reviewer,
      body: { targetType, targetId, targetVersion, status, comments },
    }),
    201, '提交评审',
  );
}

/** 关闭 Issue：开发者 resolve → 评审账户 verify（verify_pass 自动 close）。 */
export async function closeIssue(ctx: ProjectContext, issueId: string) {
  ok(await call('POST', `/issues/${issueId}/resolve`, { actor: ctx.dev, body: { resolution: '已修复' } }), 200, 'Issue resolve');
  return ok(await call('POST', `/issues/${issueId}/verify`, { actor: ctx.reviewer, body: { passed: true } }), 200, 'Issue verify');
}

export async function timeline(ctx: ProjectContext, query: Record<string, string> = {}) {
  const qs = new URLSearchParams({ projectId: ctx.projectId, pageSize: '200', ...query });
  return ok(await call('GET', `/timeline?${qs}`, { actor: ctx.dev }), 200, '查询时间线');
}

export function timelineTypes(list: any): string[] {
  return (list.items ?? []).map((e: any) => e.eventType as string);
}

// ---------------------------------------------------------------- SSE 客户端（fetch 流式读取）

export interface SseEvent {
  id?: string;
  event?: string;
  data: any;
}

export class SseStream {
  readonly events: SseEvent[] = [];
  private controller = new AbortController();

  private constructor() {}

  static async open(url: string, headers: Record<string, string> = {}): Promise<SseStream> {
    const stream = new SseStream();
    const res = await fetch(url, {
      headers: { accept: 'text/event-stream', ...headers },
      signal: stream.controller.signal,
    });
    if (res.status !== 200) {
      const text = await res.text();
      throw new Error(`SSE 连接失败 ${res.status}: ${text}`);
    }
    void stream.pump(res);
    return stream;
  }

  private async pump(res: Response): Promise<void> {
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          const ev: SseEvent = { data: null };
          const dataLines: string[] = [];
          for (const line of block.split('\n')) {
            if (line.startsWith('id:')) ev.id = line.slice(3).trim();
            else if (line.startsWith('event:')) ev.event = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          if (!ev.event && dataLines.length === 0) continue; // 心跳注释行
          try {
            ev.data = dataLines.length ? JSON.parse(dataLines.join('\n')) : null;
          } catch {
            ev.data = dataLines.join('\n');
          }
          // 后端以无名事件发送（data 信封自带 eventType，见 events.controller deliver）：
          // 从 data 派生 event 字段，保持 waitFor(e => e.event === '...') 的用法不变
          if (!ev.event && ev.data && typeof ev.data === 'object' && typeof ev.data.eventType === 'string') {
            ev.event = ev.data.eventType;
          }
          this.events.push(ev);
        }
      }
    } catch {
      // aborted / connection closed
    }
  }

  /** 轮询等待符合条件的事件出现。 */
  async waitFor(pred: (ev: SseEvent) => boolean, timeoutMs = 8000): Promise<SseEvent> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = this.events.find(pred);
      if (found) return found;
      if (Date.now() > deadline) {
        throw new Error(`等待 SSE 事件超时（${timeoutMs}ms）；已收到: ${this.events.map((e) => e.event).join(', ')}`);
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  close(): void {
    this.controller.abort();
  }
}

/** 换取一次性 stream token 并打开 SSE 流（浏览器路径：token 出现在 URL，API Key 不出现）。 */
export async function openStream(actor: Actor, projectId: string): Promise<{ stream: SseStream; token: string }> {
  const tokenRes = ok(
    await call('POST', '/events/stream-token', { actor, body: { projectId } }),
    201, '签发 stream token',
  );
  const stream = await SseStream.open(`${BASE_URL}/events/stream?token=${tokenRes.token}`);
  return { stream, token: tokenRes.token };
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
