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
  /** 后端计算的子节点状态上卷类别：red / orange / yellow / gray / green（graph/status-color.ts） */
  aggregatedStatus?: string;
  position: { x: number; y: number };
  collapsed?: boolean;
  badges?: Record<string, unknown>;
}

/** 画布边（字段与后端 canvas.controller 返回形状一致，R2 P0-4：曾因两端字段名不一致导致零连线） */
export interface CanvasEdgeDto {
  id: string;
  sourceNodeId: string;
  targetNodeId: string;
  relationType?: string;
  label?: string | null;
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
  /** presence 事件（agent.online/offline）的身份字段（events.controller writePresenceEvent） */
  accountName?: string;
  agentName?: string | null;
  /** presence.snapshot：连接建立时下发的当前在线列表（消除晚加入盲区） */
  agents?: Array<{ displayName?: string; accountName?: string; agentName?: string | null }>;
}

/** 并行冲突（GET /graph/projects/{id}/conflicts items，含双方任务摘要） */
export interface Conflict {
  id: string;
  projectId: string;
  conflictType: string;
  areaType?: string | null;
  areaIdentifier?: string | null;
  taskIds: string[];
  severity: string;
  status: string;
  detail?: Record<string, unknown> | null;
  detectedAt?: string;
  resolvedAt?: string | null;
  tasks?: Array<{ id: string; title: string; status: string }>;
}

/** 变更请求（GET /change-requests items） */
export interface ChangeRequest {
  id: string;
  projectId: string;
  title: string;
  status: string;
  reason?: string | null;
  description?: string | null;
  impactAnalysis?: {
    analyzedAt?: string;
    affectedTasks?: Array<{ id: string; title: string; status: string }>;
    affectedDesignDocs?: Array<{ id: string; title: string; status: string }>;
    affectedContractIds?: string[];
  } | null;
  targets?: Array<{ targetType: string; targetId: string }>;
  createdAt?: string;
}

/** 需求图谱（GET /graph/requirements/{id}） */
export interface GraphData {
  nodes: Array<Record<string, unknown>>;
  edges: Array<Record<string, unknown>>;
}

/* --------------------- 交付链路对象（测试/评审/问题/变更集） --------------------- */

/** 测试执行（GET /tasks/{taskId}/test-runs items） */
export interface TestRun {
  id: string;
  projectId: string;
  testCaseId: string;
  taskId: string;
  changesetId?: string | null;
  status: string;
  actualResult?: string | null;
  failureReason?: string | null;
  reproduceCommand?: string | null;
  environment?: string | null;
  logs?: string | null;
  executedAt?: string;
}

/** 评审（GET /reviews?targetType&targetId items） */
export interface Review {
  id: string;
  projectId: string;
  targetType: string;
  targetId: string;
  targetVersion?: number | null;
  status: string;
  comments?: string | null;
  commentsJson?: Record<string, unknown>;
  createdAt?: string;
}

/** Issue 关联对象 */
export interface IssueLink {
  targetType: string;
  targetId: string;
  relationType?: string | null;
}

/** 问题（GET /issues/{id}，详情含 links） */
export interface Issue {
  id: string;
  projectId: string;
  title: string;
  description?: string | null;
  sourceType?: string;
  sourceId?: string | null;
  severity: string;
  status: string;
  ownerAccountId?: string | null;
  ownerAgentId?: string | null;
  metadata?: Record<string, unknown>;
  createdAt?: string;
  updatedAt?: string;
  closedAt?: string | null;
  links?: IssueLink[];
}

/** 变更集（GET /tasks/{taskId}/changesets items） */
export interface ChangeSet {
  id: string;
  projectId: string;
  taskId: string;
  repositoryId?: string | null;
  branch?: string | null;
  diffSummary?: string | null;
  changedFiles?: string[];
  changedAreas?: string[];
  status: string;
  ciStatus?: string | null;
  reviewStatus?: string | null;
  submittedAt?: string;
  commits?: Array<{ sha: string; message?: string | null; authorName?: string | null; committedAt?: string | null }>;
}
