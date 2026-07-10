/**
 * 类型化 fetch 封装：BASE=/api/v1、Authorization 注入、统一错误抛 ApiError({code,message,details})。
 * 401 时清空会话并跳登录页。组件一律通过本模块调用后端，禁止自行拼 URL。
 */
import { useSessionStore } from '../state/session';
import type {
  Account,
  ApiErrorBody,
  ApiKeyInfo,
  CanvasData,
  ChangeRequest,
  ChangeSet,
  ClaimNextResponse,
  Conflict,
  DesignDoc,
  EntityDetail,
  Feature,
  GraphData,
  Issue,
  ListResponse,
  Project,
  ProjectStats,
  RegisterResponse,
  Requirement,
  Review,
  StreamTokenResponse,
  Task,
  TaskIssueItem,
  TestRun,
  TimelineEvent,
  WorkQueueResponse,
  WorkType,
} from './types';

export const API_BASE = '/api/v1';

/** 统一错误对象：后端错误体 {code,message,details} + HTTP 状态码 */
export class ApiError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly details: Record<string, unknown> = {},
    public readonly status = 0,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

type Query = Record<string, string | number | boolean | undefined | null>;

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  body?: unknown;
  query?: Query;
  /** 覆盖会话中的 key（登录页校验 key 时使用） */
  apiKey?: string;
  /** 401 时不自动跳登录（登录页自身的校验请求使用） */
  skipAuthRedirect?: boolean;
}

function buildQuery(query?: Query): string {
  if (!query) return '';
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null || v === '') continue;
    qs.set(k, String(v));
  }
  const s = qs.toString();
  return s ? `?${s}` : '';
}

async function request<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  const key = opts.apiKey ?? useSessionStore.getState().apiKey;
  const headers: Record<string, string> = {};
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  if (key) headers['Authorization'] = `Bearer ${key}`;

  let resp: Response;
  try {
    resp = await fetch(`${API_BASE}${path}${buildQuery(opts.query)}`, {
      method: opts.method ?? 'GET',
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
  } catch {
    throw new ApiError('NETWORK_ERROR', '网络请求失败，请检查后端服务是否可用', {}, 0);
  }

  if (!resp.ok) {
    let body: Partial<ApiErrorBody> = {};
    try {
      body = (await resp.json()) as ApiErrorBody;
    } catch {
      /* 非 JSON 错误体，用状态码兜底 */
    }
    if (resp.status === 401 && !opts.skipAuthRedirect) {
      // 401 统一处理：写入失效说明（登录页展示，R2 P2"静默踢出无解释"）→ 清会话 → 跳登录
      useSessionStore.getState().setAuthNotice('登录状态已失效（API Key 被吊销或已过期），请重新登录');
      useSessionStore.getState().logout();
      window.location.hash = '#/login';
    }
    throw new ApiError(
      body.code ?? `HTTP_${resp.status}`,
      body.message ?? `请求失败（${resp.status}）`,
      (body.details as Record<string, unknown>) ?? {},
      resp.status,
    );
  }
  if (resp.status === 204) return undefined as T;
  return (await resp.json()) as T;
}

/* ------------------------------ 账户与 Key ------------------------------ */

/** 注册账户（无需鉴权），返回账户 + 初始 API Key（rawKey 仅此一次） */
export function registerAccount(displayName: string): Promise<RegisterResponse> {
  return request('/accounts', { method: 'POST', body: { displayName }, skipAuthRedirect: true });
}

/** 当前账户（可用 apiKey 覆盖参数在登录页校验 key 有效性） */
export function getMe(apiKeyOverride?: string): Promise<Account> {
  return request('/accounts/me', { apiKey: apiKeyOverride, skipAuthRedirect: !!apiKeyOverride });
}

export function listApiKeys(): Promise<ListResponse<ApiKeyInfo>> {
  return request('/api-keys', { query: { pageSize: 100 } });
}

/** 创建 API Key（rawKey 仅创建时返回一次） */
export function createApiKey(name: string): Promise<ApiKeyInfo> {
  return request('/api-keys', { method: 'POST', body: { name } });
}

export function revokeApiKey(apiKeyId: string): Promise<unknown> {
  return request(`/api-keys/${encodeURIComponent(apiKeyId)}`, { method: 'DELETE' });
}

/* -------------------------------- 项目 -------------------------------- */

export function listProjects(): Promise<ListResponse<Project>> {
  return request('/projects', { query: { pageSize: 100 } });
}

export function createProject(name: string, description?: string): Promise<Project> {
  return request('/projects', { method: 'POST', body: { name, description } });
}

/** 驾驶舱统计：健康度计数 + 需要处理清单（UI 重设计 §9.3） */
export function getProjectStats(projectId: string): Promise<ProjectStats> {
  return request(`/projects/${encodeURIComponent(projectId)}/stats`);
}

/* ------------------------------ 需求与任务 ------------------------------ */

export function listRequirements(projectId: string): Promise<ListResponse<Requirement>> {
  return request('/requirements', { query: { projectId, pageSize: 100 } });
}

export function createRequirement(input: {
  projectId: string;
  title: string;
  summary?: string;
  markdown: string;
}): Promise<Requirement> {
  return request('/requirements', { method: 'POST', body: input });
}

export function getRequirement(id: string): Promise<Requirement> {
  return request(`/requirements/${encodeURIComponent(id)}`);
}

export function listTasks(projectId: string): Promise<ListResponse<Task>> {
  return request('/tasks', { query: { projectId, pageSize: 100 } });
}

export function listFeatures(projectId: string): Promise<ListResponse<Feature>> {
  return request('/features', { query: { projectId, pageSize: 100 } });
}

export function getTask(id: string): Promise<Task> {
  return request(`/tasks/${encodeURIComponent(id)}`);
}

export function getFeature(id: string): Promise<Feature> {
  return request(`/features/${encodeURIComponent(id)}`);
}

export function getDesignDoc(id: string): Promise<DesignDoc> {
  return request(`/design-docs/${encodeURIComponent(id)}`);
}

/* --------------------------- 实体详情（按类型） --------------------------- */

/** entityType -> REST 路径段（有独立详情接口的实体） */
const ENTITY_PATH: Record<string, string> = {
  requirement: 'requirements',
  feature: 'features',
  design: 'design-docs',
  design_doc: 'design-docs',
  designdoc: 'design-docs',
  task: 'tasks',
  issue: 'issues',
};

/** 仅这四类实体支持 Markdown 编辑（issue 有详情但不可编辑内容） */
const EDITABLE_ENTITY = new Set(['requirement', 'feature', 'design', 'design_doc', 'designdoc', 'task']);

/** 该实体类型是否支持详情拉取与 Markdown 编辑 */
export function isEditableEntity(entityType: string): boolean {
  return EDITABLE_ENTITY.has((entityType ?? '').toLowerCase());
}

/** 规范化实体类型别名（test_run/testrun 等） */
export function normalizeEntityType(entityType: string): string {
  const t = (entityType ?? '').toLowerCase();
  if (t === 'testrun') return 'test_run';
  if (t === 'testcase') return 'test_case';
  if (t === 'change_set') return 'changeset';
  if (t === 'design_doc' || t === 'designdoc') return 'design';
  if (t === 'changerequest') return 'change_request';
  return t;
}

export function getEntityDetail(entityType: string, entityId: string): Promise<EntityDetail> {
  const seg = ENTITY_PATH[(entityType ?? '').toLowerCase()];
  if (!seg) return Promise.reject(new ApiError('UNSUPPORTED_ENTITY', `暂不支持 ${entityType} 详情`, {}, 0));
  return request(`/${seg}/${encodeURIComponent(entityId)}`);
}

/**
 * 保存实体 Markdown（乐观锁：expectedVersion）。
 * 409 VERSION_CONFLICT 时 details 含 {expected, actual}，由编辑器进入冲突处理流程。
 */
export function updateEntityMarkdown(
  entityType: string,
  entityId: string,
  input: { expectedVersion: number; markdown: string; title?: string; summary?: string },
): Promise<EntityDetail> {
  const seg = isEditableEntity(entityType) ? ENTITY_PATH[(entityType ?? '').toLowerCase()] : undefined;
  if (!seg) return Promise.reject(new ApiError('UNSUPPORTED_ENTITY', `暂不支持编辑 ${entityType}`, {}, 0));
  return request(`/${seg}/${encodeURIComponent(entityId)}`, { method: 'PATCH', body: input });
}

/* -------------------------- 交付链路读接口（为什么红） -------------------------- */

/** Issue 详情（含 links 关联对象） */
export function getIssue(id: string): Promise<Issue> {
  return request(`/issues/${encodeURIComponent(id)}`);
}

/** 项目 Issue 列表（可按 status/severity 过滤） */
export function listIssues(params: {
  projectId: string;
  status?: string;
  severity?: string;
  pageSize?: number;
}): Promise<ListResponse<Issue>> {
  return request('/issues', { query: { pageSize: 50, ...params } });
}

/** 任务关联 Issue（按 issue_links，覆盖评审打回/CI 失败等全部来源，UI 重设计 §9.2） */
export function listTaskIssues(taskId: string): Promise<{ taskId: string; items: TaskIssueItem[] }> {
  return request(`/tasks/${encodeURIComponent(taskId)}/issues`);
}

/** 任务的测试执行列表（最新在前） */
export function listTestRuns(taskId: string, pageSize = 20): Promise<ListResponse<TestRun>> {
  return request(`/tasks/${encodeURIComponent(taskId)}/test-runs`, { query: { pageSize } });
}

/** 对象的评审列表（最新在前） */
export function listReviews(targetType: string, targetId: string, pageSize = 20): Promise<ListResponse<Review>> {
  return request('/reviews', { query: { targetType, targetId, pageSize } });
}

/** 任务的变更集列表（最新在前） */
export function listChangesets(taskId: string, pageSize = 20): Promise<ListResponse<ChangeSet>> {
  return request(`/tasks/${encodeURIComponent(taskId)}/changesets`, { query: { pageSize } });
}

/* ---------------------------- 状态流转动作（人工干预） ---------------------------- */

/** 提交评审：requirement / design / task 通用（draft → submitted_for_review） */
export function submitEntityReview(entityType: string, id: string): Promise<unknown> {
  const seg = ENTITY_PATH[(entityType ?? '').toLowerCase()];
  if (!seg) return Promise.reject(new ApiError('UNSUPPORTED_ENTITY', `暂不支持提交评审 ${entityType}`, {}, 0));
  return request(`/${seg}/${encodeURIComponent(id)}/submit-review`, { method: 'POST', body: {} });
}

/** 评审通过：requirement / design / task 通用（submitted_for_review → 下一状态） */
export function approveEntity(entityType: string, id: string): Promise<unknown> {
  const seg = ENTITY_PATH[(entityType ?? '').toLowerCase()];
  if (!seg) return Promise.reject(new ApiError('UNSUPPORTED_ENTITY', `暂不支持评审通过 ${entityType}`, {}, 0));
  return request(`/${seg}/${encodeURIComponent(id)}/approve`, { method: 'POST', body: {} });
}

/** 打回（changes_requested）：走统一评审接口 POST /reviews */
export function requestChanges(input: {
  targetType: string;
  targetId: string;
  targetVersion: number;
  comments: string;
}): Promise<Review> {
  return request('/reviews', {
    method: 'POST',
    body: { ...input, status: 'changes_requested' },
  });
}

/** 冻结设计文档（approved → frozen） */
export function freezeDesignDoc(id: string): Promise<unknown> {
  return request(`/design-docs/${encodeURIComponent(id)}/freeze`, { method: 'POST', body: {} });
}

/** 认领任务（ready → claimed，签发租约） */
export function claimTask(id: string): Promise<unknown> {
  return request(`/tasks/${encodeURIComponent(id)}/claim`, { method: 'POST', body: {} });
}

/** 开始开发（claimed → in_progress，需租约持有者） */
export function startTask(id: string): Promise<unknown> {
  return request(`/tasks/${encodeURIComponent(id)}/start`, { method: 'POST', body: {} });
}

/** 标记任务完成（服务端裁决；失败时 details.missingConditions 列出缺失条件） */
export function completeTask(id: string): Promise<unknown> {
  return request(`/tasks/${encodeURIComponent(id)}/complete`, { method: 'POST', body: {} });
}

/** 标记 Issue 已解决（open/fixing → resolved，需 resolution 说明） */
export function resolveIssue(id: string, resolution: string): Promise<unknown> {
  return request(`/issues/${encodeURIComponent(id)}/resolve`, { method: 'POST', body: { resolution } });
}

/** 验证 Issue（resolved → verified / 重开） */
export function verifyIssue(id: string, passed: boolean, note?: string): Promise<unknown> {
  return request(`/issues/${encodeURIComponent(id)}/verify`, { method: 'POST', body: { passed, note } });
}

/**
 * 关闭 Issue：verified → closed（不带 reason）；open/fixing 直接裁决则带
 * reason=wont_fix/duplicate/invalid。complete 的"已了结"口径是 closed/wont_fix/
 * duplicate/invalid——verified 不算，人类必须能走到 close 这一步。
 */
export function closeIssue(
  id: string,
  opts: { reason?: 'wont_fix' | 'duplicate' | 'invalid'; note?: string } = {},
): Promise<unknown> {
  return request(`/issues/${encodeURIComponent(id)}/close`, { method: 'POST', body: opts });
}

/** 释放任务（claimed/in_progress → ready，主动放弃） */
export function releaseTask(id: string, reason?: string): Promise<unknown> {
  return request(`/tasks/${encodeURIComponent(id)}/release`, { method: 'POST', body: reason ? { reason } : {} });
}

/** 解除阻塞（blocked → 恢复先前状态） */
export function unblockTask(id: string, note?: string): Promise<unknown> {
  return request(`/tasks/${encodeURIComponent(id)}/unblock`, { method: 'POST', body: note ? { note } : {} });
}

/** 刷新上下文（context_stale → 恢复先前状态 + 生成新快照） */
export function refreshTaskContext(id: string, note?: string): Promise<unknown> {
  return request(`/tasks/${encodeURIComponent(id)}/context/refresh`, { method: 'POST', body: note ? { note } : {} });
}

/** 重新打开（D2 可重做）：requirement / feature / task 的 done → 回到工作态 */
export function reopenEntity(entityType: string, id: string, reason?: string): Promise<unknown> {
  const seg = ENTITY_PATH[(entityType ?? '').toLowerCase()];
  if (!seg) return Promise.reject(new ApiError('UNSUPPORTED_ENTITY', `暂不支持重新打开 ${entityType}`, {}, 0));
  return request(`/${seg}/${encodeURIComponent(id)}/reopen`, { method: 'POST', body: reason ? { reason } : {} });
}

/** 人工暂停任务（活跃状态 → blocked，UI 重设计 §9.6） */
export function blockTask(id: string, reason?: string): Promise<unknown> {
  return request(`/tasks/${encodeURIComponent(id)}/block`, { method: 'POST', body: reason ? { reason } : {} });
}

/* ------------------------- 统一任务池（§9.1：work-queue + claim-next） ------------------------- */

export function getWorkQueue(projectId: string): Promise<WorkQueueResponse> {
  return request('/agent/work-queue', { query: { projectId } });
}

/** 领取下一件 / 领取指定工作项（targetId）；响应即领取凭据卡数据 */
export function claimNextWork(input: {
  projectId: string;
  workTypes?: WorkType[];
  targetId?: string;
  leaseMinutes?: number;
}): Promise<ClaimNextResponse> {
  return request('/agent/work-queue/claim-next', { method: 'POST', body: input });
}

/** 释放非 dev 工种的工作占用（dev 走 releaseTask） */
export function releaseWorkAssignment(assignmentId: string): Promise<unknown> {
  return request(`/agent/work-queue/assignments/${encodeURIComponent(assignmentId)}/release`, {
    method: 'POST',
    body: {},
  });
}

/* ------------------------- 冲突治理与变更请求（人类审批） ------------------------- */

export function listConflicts(projectId: string, status?: string): Promise<ListResponse<Conflict>> {
  return request(`/graph/projects/${encodeURIComponent(projectId)}/conflicts`, {
    query: { status, pageSize: 100 },
  });
}

export function acknowledgeConflict(id: string, note?: string): Promise<Conflict> {
  return request(`/conflicts/${encodeURIComponent(id)}/acknowledge`, { method: 'POST', body: note ? { note } : {} });
}

export function resolveConflict(id: string, note?: string): Promise<Conflict> {
  return request(`/conflicts/${encodeURIComponent(id)}/resolve`, { method: 'POST', body: note ? { note } : {} });
}

export function listChangeRequests(projectId: string, status?: string): Promise<ListResponse<ChangeRequest>> {
  return request('/change-requests', { query: { projectId, status, pageSize: 100 } });
}

export function analyzeChangeRequest(id: string): Promise<ChangeRequest> {
  return request(`/change-requests/${encodeURIComponent(id)}/analyze`, { method: 'POST', body: {} });
}

export function acceptChangeRequest(id: string, note?: string): Promise<ChangeRequest> {
  return request(`/change-requests/${encodeURIComponent(id)}/accept`, { method: 'POST', body: note ? { note } : {} });
}

export function rejectChangeRequest(id: string, note?: string): Promise<ChangeRequest> {
  return request(`/change-requests/${encodeURIComponent(id)}/reject`, { method: 'POST', body: note ? { note } : {} });
}

export function implementChangeRequest(id: string): Promise<ChangeRequest> {
  return request(`/change-requests/${encodeURIComponent(id)}/implement`, { method: 'POST', body: {} });
}

export function closeChangeRequest(id: string): Promise<ChangeRequest> {
  return request(`/change-requests/${encodeURIComponent(id)}/close`, { method: 'POST', body: {} });
}

/* -------------------------------- 画布 -------------------------------- */

export function getCanvas(projectId: string, requirementId?: string): Promise<CanvasData> {
  return request('/canvas', { query: { projectId, requirementId } });
}

/** 保存节点拖拽位置（画布位置是唯一允许乐观更新的状态） */
export function updateCanvasNodePosition(
  canvasNodeId: string,
  position: { x: number; y: number },
): Promise<unknown> {
  // 同时携带 position 对象与顶层 x/y，兼容两种后端字段约定
  return request(`/canvas/nodes/${encodeURIComponent(canvasNodeId)}`, {
    method: 'PATCH',
    body: { position, x: position.x, y: position.y },
  });
}

/** 批量保存画布布局（自动分层布局落库：layoutType + 节点坐标） */
export function updateCanvasLayout(
  canvasViewId: string,
  input: { layoutType?: string; nodes: Array<{ nodeId: string; x: number; y: number }> },
): Promise<unknown> {
  return request(`/canvas/views/${encodeURIComponent(canvasViewId)}/layout`, { method: 'PATCH', body: input });
}

export function getRequirementGraph(requirementId: string): Promise<GraphData> {
  return request(`/graph/requirements/${encodeURIComponent(requirementId)}`);
}

/* ------------------------------- 时间线 ------------------------------- */

export function getTimeline(params: {
  projectId?: string;
  targetType?: string;
  targetId?: string;
  page?: number;
  pageSize?: number;
}): Promise<ListResponse<TimelineEvent>> {
  return request('/timeline', { query: { ...params } });
}

/* ------------------------------- SSE 事件 ------------------------------ */

/** 换取一次性 SSE 订阅 token（浏览器 EventSource 无法携带 Authorization 头） */
export function createStreamToken(projectId?: string): Promise<StreamTokenResponse> {
  return request('/events/stream-token', { method: 'POST', body: projectId ? { projectId } : {} });
}

/** 组装 SSE 订阅地址（组件/hook 不自行拼 URL） */
export function eventStreamUrl(token: string, lastEventId?: string): string {
  const qs = new URLSearchParams({ token });
  if (lastEventId) qs.set('lastEventId', lastEventId);
  return `${API_BASE}/events/stream?${qs.toString()}`;
}
