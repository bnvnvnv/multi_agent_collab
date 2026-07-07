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
  DesignDoc,
  EntityDetail,
  Feature,
  GraphData,
  ListResponse,
  Project,
  RegisterResponse,
  Requirement,
  StreamTokenResponse,
  Task,
  TimelineEvent,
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
      // 401 统一处理：清会话、跳登录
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

/** entityType -> REST 路径段；仅这四类实体有详情/编辑接口 */
const ENTITY_PATH: Record<string, string> = {
  requirement: 'requirements',
  feature: 'features',
  design: 'design-docs',
  design_doc: 'design-docs',
  designdoc: 'design-docs',
  task: 'tasks',
};

/** 该实体类型是否支持详情拉取与 Markdown 编辑 */
export function isEditableEntity(entityType: string): boolean {
  return (entityType ?? '').toLowerCase() in ENTITY_PATH;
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
  const seg = ENTITY_PATH[(entityType ?? '').toLowerCase()];
  if (!seg) return Promise.reject(new ApiError('UNSUPPORTED_ENTITY', `暂不支持编辑 ${entityType}`, {}, 0));
  return request(`/${seg}/${encodeURIComponent(entityId)}`, { method: 'PATCH', body: input });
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
