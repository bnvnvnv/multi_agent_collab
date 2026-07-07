/**
 * 核心 API 类型（依据 docs/spec/03_backend/05_OPENAPI.yaml 与后端实际实现手写）。
 * 约定：全部 camelCase；列表 {items,total,page,pageSize}；错误 {code,message,details}。
 */

/** 统一错误响应体 */
export interface ApiErrorBody {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

/** 统一分页列表响应 */
export interface ListResponse<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
}

/** Agent 展示身份（永不包含裸 key） */
export interface AgentIdentity {
  id: string;
  name: string;
  role?: string;
  createdAt?: string;
}

/** 账户 */
export interface Account {
  id: string;
  displayName: string;
  email?: string | null;
  status?: string;
  createdAt?: string;
  currentApiKeyId?: string;
  agents?: AgentIdentity[];
}

/** API Key（列表/创建返回，rawKey 仅注册与创建时返回一次） */
export interface ApiKeyInfo {
  id: string;
  name: string;
  scopes?: string[];
  status?: string;
  expiresAt?: string | null;
  lastUsedAt?: string | null;
  createdAt?: string;
  revokedAt?: string | null;
  /** 明文 key：仅 POST /accounts 与 POST /api-keys 返回一次 */
  rawKey?: string;
}

/** POST /accounts 注册响应 */
export interface RegisterResponse {
  account: Account;
  apiKey: ApiKeyInfo;
}

/** 项目 */
export interface Project {
  id: string;
  name: string;
  description?: string | null;
  status?: string;
  myRole?: string;
}

/** 文档型实体公共字段（需求/功能点/设计/任务共享） */
export interface BaseDoc {
  id: string;
  projectId: string;
  title: string;
  summary?: string | null;
  markdown?: string | null;
  structuredJson?: Record<string, unknown> | null;
  status: string;
  version: number;
  createdAt?: string;
  updatedAt?: string;
}

/** 需求 */
export interface Requirement extends BaseDoc {
  priority?: string;
  repositoryIds?: string[];
}

/** 功能点 */
export type Feature = BaseDoc;

/** 设计文档 */
export type DesignDoc = BaseDoc;

/** 任务 */
export interface Task extends BaseDoc {
  goal?: string | null;
  boundary?: Record<string, unknown> | null;
  completionCriteria?: string[] | null;
  testRequirements?: unknown;
  deliverables?: unknown;
  previousStatus?: string | null;
  priority?: string;
  assigneeAccountId?: string | null;
  assigneeApiKeyId?: string | null;
  assigneeAgentId?: string | null;
}

/**
 * 详情抽屉通用实体形状：四类可编辑实体的并集。
 * 任务专属字段设为可选，其余实体天然缺省。
 */
export type EntityDetail = BaseDoc & {
  priority?: string;
  goal?: string | null;
  boundary?: Record<string, unknown> | null;
  completionCriteria?: string[] | null;
  assigneeAgentId?: string | null;
  assigneeAccountId?: string | null;
  previousStatus?: string | null;
  repositoryIds?: string[];
};

/** 画布节点（GET /canvas 返回形状） */
export interface CanvasNodeDto {
  id: string;
  entityType: string;
  entityId: string;
  label: string;
  status: string;
  /** 后端计算的子节点状态上卷档位：danger / conflict / in_progress / draft / done */
  aggregatedStatus?: string;
  position: { x: number; y: number };
  collapsed?: boolean;
  badges?: Record<string, unknown>;
}

/** 画布边 */
export interface CanvasEdgeDto {
  id: string;
  source: string;
  target: string;
  edgeType?: string;
}

/** 画布数据 */
export interface CanvasData {
  nodes: CanvasNodeDto[];
  edges: CanvasEdgeDto[];
}

/** 时间线事件（GET /timeline items） */
export interface TimelineEvent {
  id?: string;
  eventType: string;
  summary: string;
  actorDisplayName?: string | null;
  targetType?: string;
  targetId?: string;
  payload?: Record<string, unknown>;
  createdAt: string;
}

/** SSE 一次性订阅 token */
export interface StreamTokenResponse {
  token: string;
  expiresAt?: string;
  streamUrl?: string;
}

/** SSE 推送事件体 */
export interface RealtimeEvent {
  eventType: string;
  projectId?: string;
  targetType?: string;
  targetId?: string;
  summary?: string;
  /** 后端解析后的展示身份（可能是字符串或对象），前端永不展示裸 key */
  actor?: unknown;
}

/** 需求图谱（GET /graph/requirements/{id}） */
export interface GraphData {
  nodes: Array<Record<string, unknown>>;
  edges: Array<Record<string, unknown>>;
}
