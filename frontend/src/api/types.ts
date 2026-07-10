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
  /** 项目内短编号（migration 008；design/changeset 等无编号实体缺省） */
  seq?: number | null;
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

/** 画布节点（GET /canvas 返回形状，UI 重设计后端富化字段见 canvas.controller enrich） */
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
  /** 项目内短编号 */
  seq?: number | null;
  priority?: string | null;
  /** 任务：负责 Agent（小人接线数据源） */
  assignee?: { agentId: string; name: string } | null;
  /** 任务：未了结关联 Issue（"有红必有出处"角标） */
  issues?: Array<{ id: string; seq?: number | null; severity: string; status: string }>;
  /** 需求/功能点：子任务进度（进度环数据源） */
  progress?: { done: number; total: number };
}

/** 画布边（归属边落库 + 依赖/冲突派生边，字段与后端 canvas.controller 返回形状一致） */
export interface CanvasEdgeDto {
  id: string;
  sourceNodeId: string;
  targetNodeId: string;
  relationType?: string;
  label?: string | null;
  dependencyType?: string;
  severity?: string;
  conflictId?: string;
}

/** 画布数据 */
export interface CanvasData {
  canvasViewId?: string;
  layoutType?: string;
  nodes: CanvasNodeDto[];
  edges: CanvasEdgeDto[];
}

/* ------------------------- 驾驶舱统计（GET /projects/{id}/stats） ------------------------- */

export interface ProjectStatsCounts {
  inProgress: number;
  claimable: number;
  pendingReview: number;
  failedOrBlocked: number;
  done7d: number;
}

/** 需要处理清单条目（统一信封，按 kind 区分） */
export interface AttentionItem {
  kind: 'review_pending' | 'issue' | 'conflict' | 'task';
  severity?: string | null;
  weight: number;
  since: string;
  title?: string;
  status?: string;
  // review_pending
  changesetId?: string;
  taskId?: string | null;
  taskSeq?: number | null;
  // issue / task
  issueId?: string;
  seq?: number | null;
  // conflict
  conflictId?: string;
  conflictType?: string;
  areaType?: string | null;
  areaIdentifier?: string | null;
  tasks?: Array<{ taskId: string; seq?: number | null; title?: string | null }>;
}

export interface ProjectStats {
  projectId: string;
  counts: ProjectStatsCounts;
  attention: AttentionItem[];
}

/* ------------------------- 统一任务池（GET /agent/work-queue，§9.1） ------------------------- */

export type WorkType = 'dev' | 'review' | 'test' | 'split' | 'triage';
export type WorkReadiness = 'ready' | 'blocked' | 'held';

/** 工作项统一信封（五工种同一队列语义） */
export interface WorkItem {
  workType: WorkType;
  ref: { type: 'task' | 'changeset' | 'feature' | 'issue'; id: string; seq: number };
  title: string;
  priority?: string | null;
  status: string;
  readiness: WorkReadiness;
  claimableByMe: boolean;
  notClaimableReason?: 'self' | 'blocked' | 'held';
  blockedBy?: Array<{ type?: string; reason?: string; title?: string; seq?: number | null; [k: string]: unknown }>;
  holder?: { displayName: string; agentName: string | null; isMe: boolean } | null;
  holdExpiresAt?: string | null;
  since: string;
  /** review/test 附属任务引用 */
  task?: { id: string; seq: number; title: string } | null;
  extra?: {
    commitsCount?: number;
    changesetId?: string;
    pendingCases?: Array<{ id: string; title: string }>;
    severity?: string;
  };
}

export interface WorkQueueResponse {
  projectId: string;
  reviewIsolation: 'agent' | 'api_key' | 'account';
  counts: Record<WorkType, { ready: number; blocked: number; held: number }>;
  items: WorkItem[];
}

/** POST /agent/work-queue/claim-next 响应：领取凭据卡数据源（D3 交接仪式） */
export interface ClaimNextResponse {
  workType: WorkType;
  item: WorkItem;
  claim: {
    kind: 'lease' | 'assignment';
    leaseId?: string;
    assignmentId?: string;
    contextSnapshotId?: string;
    expiresAt: string;
  };
  task?: Task;
  contextRef?: string;
  prompt: string;
}

/** 任务关联 Issue（GET /tasks/{id}/issues，按 issue_links 修"为什么红"断链） */
export interface TaskIssueItem {
  id: string;
  seq?: number | null;
  title: string;
  description?: string | null;
  sourceType?: string;
  sourceId?: string | null;
  severity: string;
  status: string;
  relationType?: string;
  createdAt?: string;
  updatedAt?: string;
}

/** 时间线事件（GET /timeline items）。actor 是对象（timeline.controller），此前前端误读顶层字段导致归因全显示"系统" */
export interface TimelineEvent {
  id?: string;
  eventType: string;
  summary: string;
  actor?: { accountId?: string | null; agentId?: string | null; displayName?: string | null };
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
  /** 项目内短编号 CR-n */
  seq?: number | null;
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
  /** 机器验收执行绑定（10_MACHINE_ACCEPTANCE）：有 commit + 证据即"机器证据"标记 */
  executedCommitSha?: string | null;
  machineEvidence?: Record<string, unknown> | null;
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
  seq?: number | null;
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
  /** 项目内短编号 CS-n（migration 009） */
  seq?: number | null;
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
