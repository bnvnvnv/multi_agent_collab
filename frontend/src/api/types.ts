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

export type SearchEntityType = 'requirement' | 'feature' | 'task' | 'issue' | 'change_request';

export interface SearchResultItem {
  entityType: SearchEntityType;
  entityId: string;
  projectId: string;
  seq: number;
  title: string;
  summary: string | null;
  status: string;
}

export interface SearchResponse {
  items: SearchResultItem[];
  nextCursor: string | null;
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
  projectIds?: string[];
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

/** POST /sessions：API Key 仅在该请求中使用，后续鉴权依赖 HttpOnly Cookie。 */
export interface BrowserSessionResponse {
  account: Account;
  expiresAt: string;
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
export interface Feature extends BaseDoc {
  requirementIds?: string[];
}

/** 设计文档 */
export interface DesignDoc extends BaseDoc {
  featureIds?: string[];
}

export type ContractType = 'api' | 'data' | 'page' | 'job' | 'integration';

export interface Contract {
  id: string;
  projectId: string;
  designDocId?: string | null;
  contractType: ContractType;
  name: string;
  status: string;
  version: number;
  markdown?: string | null;
  schemaJson?: Record<string, unknown> | null;
  activeBaselineId?: string | null;
  createdAt?: string;
  updatedAt?: string;
}

export interface ImpactAreaInput {
  areaType: 'api' | 'class' | 'table' | 'page' | 'job' | 'config' | 'path';
  areaKey: string;
  changeType: 'create' | 'modify' | 'delete' | 'read';
  description?: string;
}

export interface TaskDraftSuggestion {
  taskName: string;
  description: string;
  goal: string;
  boundary: { inScope: string[]; outOfScope: string[] };
  completionCriteria: string[];
  testRequirements: string[];
  estimatedComplexity: 'simple' | 'medium' | 'complex';
  estimatedHours: number;
  impactAreas: ImpactAreaInput[];
  dependencies: string[];
  suggestedDependencies: string[];
  reasoning: string;
}

export interface SplitSuggestionResponse {
  designDocId: string;
  designVersion: number;
  strategies: Array<{
    strategy: string;
    confidence: number;
    taskCount: number;
    parallelizable: boolean;
    suggestions: TaskDraftSuggestion[];
  }>;
  recommended: string;
}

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

export interface ReviewRound {
  id: string;
  projectId: string;
  targetType: 'requirement' | 'feature' | 'design_doc' | 'contract' | 'task' | 'changeset';
  targetId: string;
  /** Generic review targets may retain historical stage names; product workflow uses WorkflowReviewStage. */
  targetStage?: WorkflowReviewStage | string | null;
  revisionId: string;
  revisionNumber: number;
  roundNumber: number;
  status: 'open' | 'approved' | 'changes_requested' | 'rejected' | 'superseded';
  submittedAt: string;
  closedAt?: string | null;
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
  testRequirements?: unknown;
  deliverables?: unknown;
  featureIds?: string[];
  requirementIds?: string[];
  assigneeAgentId?: string | null;
  assigneeAccountId?: string | null;
  previousStatus?: string | null;
  repositoryIds?: string[];
};

export type CanvasWorkflowPhase =
  | 'analysis'
  | 'design'
  | 'split'
  | 'development'
  | 'verification'
  | 'acceptance';

export type RequirementReviewStage = 'analysis' | 'design' | 'split';
export type TaskReviewStage = 'development' | 'verification' | 'acceptance';
export type WorkflowReviewStage = RequirementReviewStage | TaskReviewStage;
export type WorkflowScopeType = 'requirement' | 'task';

export interface StageReviewInvalidReason {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

export interface CanvasDetailTarget {
  entityType: string;
  entityId: string;
  taskId?: string;
}

export interface CanvasReviewSummary {
  rounds: number;
  latestRound: number | null;
  /** 数据库中最新评审轮的原始结论，仅用于审计历史。 */
  latestStatus: string | null;
  /** 服务端按当前证据与前序批准链重算后的结论。 */
  effectiveStatus?: string | null;
  /** 缺失时代表旧服务契约，前端不得据此把 approved 当作当前有效。 */
  isCurrent?: boolean;
  invalidReason?: StageReviewInvalidReason | null;
}

export interface StageGateBlocker {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

export interface StageEvidenceCheck {
  code: string;
  passed: boolean;
  details?: Record<string, unknown>;
}

export interface StageReviewContributor {
  accountId: string | null;
  apiKeyId: string | null;
  agentId: string | null;
  sourceType: string;
  sourceId: string;
}

export interface WorkflowStageReviewSummary extends CanvasReviewSummary {
  latestReviewRoundId: string | null;
  effectiveStatus: string | null;
  isCurrent: boolean;
  revisionId: string | null;
  revisionNumber: number | null;
  evidenceHash: string | null;
  contentHash: string | null;
  basisReviewRoundIds: string[];
  submittedAt: string | null;
  closedAt: string | null;
}

export interface WorkflowStageGate {
  scopeType: WorkflowScopeType;
  scopeId: string;
  stage: WorkflowReviewStage;
  allowed: boolean;
  approvedReviewRoundIds: string[];
  blockers: StageGateBlocker[];
}

export interface WorkflowStageEvidenceGate {
  scopeType: WorkflowScopeType;
  scopeId: string;
  stage: WorkflowReviewStage;
  allowed: boolean;
  checks: StageEvidenceCheck[];
  blockers: StageGateBlocker[];
}

export interface WorkflowStageReviewSummaryResponse {
  scopeType: WorkflowScopeType;
  scopeId: string;
  stage: WorkflowReviewStage;
  review: WorkflowStageReviewSummary;
  entryGate: WorkflowStageGate;
  evidenceGate: WorkflowStageEvidenceGate;
}

export interface WorkflowStageReviewRevision {
  id: string;
  revisionNumber: number;
  evidenceHash: string;
  contentHash: string;
  snapshot: Record<string, unknown>;
  contributors: StageReviewContributor[];
  basisReviewRoundIds: string[];
}

export interface WorkflowStageReviewSubmission {
  scopeType: WorkflowScopeType;
  scopeId: string;
  stage: WorkflowReviewStage;
  /** analysis aliases the native Requirement revision and therefore has no workflow revision object. */
  revision?: WorkflowStageReviewRevision;
  reviewRound: ReviewRound;
}

export interface WorkflowStageSubmissionEvidence {
  completionSummary?: string;
  checklist?: string[];
  evidenceRefs?: Array<{ type: string; id: string; note?: string }>;
  structuredEvidence?: Record<string, unknown>;
}

export interface CanvasWorkflowMetric {
  key: string;
  label: string;
  value: number;
  total?: number;
}

export interface CanvasWorkflowWorker {
  agentId: string | null;
  name: string;
  role: 'analyst' | 'design' | 'dev' | 'test' | 'review';
  state: 'idle' | 'busy' | 'error' | 'celebrate';
}

export interface CanvasDesignGateSummary {
  featureId: string;
  featureSeq: number | null;
  featureTitle: string;
  status: string;
  review: CanvasReviewSummary;
  designs: number;
  contracts: number;
  issues?: Array<{ id: string; seq?: number | null; severity: string; status: string | null }>;
}

export interface CanvasWorkflowData {
  phase: CanvasWorkflowPhase;
  phaseLabel: string;
  detailTarget: CanvasDetailTarget;
  review: CanvasReviewSummary;
  metrics: CanvasWorkflowMetric[];
  /** Complete de-duplicated active worker set; the canvas renders at most three workstations plus +N. */
  workers: CanvasWorkflowWorker[];
  issues?: Array<{ id: string; seq?: number | null; severity: string; status: string | null }>;
  /** Legacy v3 projection compatibility. New six-stage canvases expose design as its own phase. */
  designGates?: CanvasDesignGateSummary[];
  /** Legacy v3 projection compatibility. New task branches use explicit predecessor nodes. */
  designReview?: CanvasReviewSummary;
}

/** 画布节点（GET /canvas 返回形状，UI 设计系统后端富化字段见 canvas.controller enrich） */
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
  issues?: Array<{ id: string; seq?: number | null; severity: string; status: string | null }>;
  /** 需求/功能点：子任务进度（进度环数据源） */
  progress?: { done: number; total: number };
  /** 交付叶子节点的所属任务，用于直接打开独立详情。 */
  taskId?: string | null;
  /** 产品画布阶段投影。阶段节点自身不是事实实体，详情必须跳转到 detailTarget。 */
  workflow?: CanvasWorkflowData;
  phase?: CanvasWorkflowPhase;
  phaseLabel?: string;
  detailTarget?: CanvasDetailTarget;
  review?: CanvasReviewSummary;
  metrics?: CanvasWorkflowMetric[];
  workers?: CanvasWorkflowWorker[];
  context?: Record<string, unknown>;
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
  canvasViewId: string;
  layoutType: string;
  /** 当前项目事实图 revision；实时失效后可据此确认投影已追平。 */
  projectionRevision: number;
  /** 当前有界窗口信息。加载更多会提高 nodeLimit 并整批重取，避免客户端分页拼接漂移。 */
  pageInfo: {
    total: number;
    returned: number;
    hasMore: boolean;
    nextLimit: number | null;
  };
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

/* ------------------------- Agent 工作池（GET /agent/work-queue，§9.1） ------------------------- */

export type WorkType = 'analysis' | 'design' | 'dev' | 'review' | 'test' | 'acceptance' | 'split' | 'triage';
export type WorkReadiness = 'ready' | 'blocked' | 'held';
export type WorkAssignmentKind =
  | 'requirement_analysis'
  | 'requirement_design'
  | 'requirement_split'
  | 'task_development'
  | 'task_verification'
  | 'task_acceptance';

/** 工作项统一信封（所有工种使用同一队列、占用和交接语义） */
export interface WorkItem {
  workType: WorkType;
  ref: {
    type: 'requirement' | 'feature' | 'design_doc' | 'contract' | 'task' | 'changeset' | 'issue';
    id: string;
    seq: number;
  };
  title: string;
  priority?: string | null;
  status: string;
  readiness: WorkReadiness;
  claimableByMe: boolean;
  notClaimableReason?: 'self' | 'blocked' | 'held' | 'forbidden';
  blockedBy?: Array<{ type?: string; reason?: string; title?: string; seq?: number | null; [k: string]: unknown }>;
  holder?: { displayName: string; agentName: string | null; isMe: boolean } | null;
  holdExpiresAt?: string | null;
  /** 仅当前精确 Principal 持有时返回。 */
  assignmentId?: string;
  since: string;
  /** review/test 附属任务引用 */
  task?: { id: string; seq: number; title: string } | null;
  extra?: {
    assignmentKind?: WorkAssignmentKind;
    commitsCount?: number;
    changesetId?: string;
    pendingCases?: Array<{ id: string; title: string }>;
    severity?: string;
    reviewRoundId?: string;
    targetType?: string;
    targetStage?: WorkflowReviewStage | string | null;
    revisionNumber?: number;
    reviewStatus?: string;
    effectiveStatus?: string | null;
    isCurrent?: boolean;
    invalidReason?: StageReviewInvalidReason | null;
    designDocs?: Array<{ id: string; title: string; status: string; version: number }>;
    [key: string]: unknown;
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
  sequence?: string | number;
  schemaVersion?: number;
  occurredAt?: string;
  targetType?: string;
  targetId?: string;
  summary?: string;
  /** 后端解析后的展示身份（可能是字符串或对象），前端永不展示裸 key */
  actor?: unknown;
  /** presence 事件（agent.online/offline）的身份字段（events.controller writePresenceEvent） */
  accountId?: string;
  accountName?: string;
  agentId?: string | null;
  agentName?: string | null;
  at?: string;
  /** presence.snapshot：连接建立时下发的当前在线列表（消除晚加入盲区） */
  agents?: Array<{
    accountId?: string;
    displayName?: string;
    accountName?: string;
    agentName?: string | null;
  }>;
  canvasId?: string | null;
  nodeId?: string;
  position?: { x: number; y: number };
  status?: string;
  toStatus?: string;
  version?: number;
  documentType?: string;
  documentId?: string;
  ttlSeconds?: number;
  editors?: DocumentEditSession[];
}

export type DocumentType = 'requirement' | 'feature' | 'design_doc' | 'contract' | 'task';

export interface DocumentEditSession {
  editorSessionId: string;
  documentType: DocumentType;
  documentId: string;
  editor: {
    accountId: string;
    accountName: string;
    apiKeyId: string;
    agentId?: string | null;
    agentName?: string | null;
    agentRole?: string | null;
  };
  acquiredAt: string;
  heartbeatAt: string;
  expiresAt: string;
}

export interface DocumentEditSnapshot {
  projectId: string;
  ttlSeconds: number;
  editors: DocumentEditSession[];
}

export interface DocumentEditSessionResult {
  acquired: boolean;
  session: DocumentEditSession;
  snapshot: DocumentEditSnapshot;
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
  reviewRoundId: string;
  roundNumber?: number;
  projectId: string;
  targetType: string;
  targetId: string;
  targetStage?: WorkflowReviewStage | string | null;
  targetVersion?: number | null;
  revisionId?: string;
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

export type IssueEvidenceType =
  | 'git_verification'
  | 'runner_attestation'
  | 'ci_run'
  | 'test_run'
  | 'changeset';

/** Issue 解决/复验所引用的服务端可核验证据。 */
export interface IssueEvidenceRef {
  type: IssueEvidenceType;
  id: string;
}

export interface IssueResolution {
  id: string;
  issueId: string;
  resolutionNumber: number;
  resolution: string;
  fixedChangesetId?: string | null;
  evidenceRefs: IssueEvidenceRef[];
  trustStatus: 'trusted' | 'legacy_untrusted';
  resolvedByAccountId?: string | null;
  resolvedByApiKeyId?: string | null;
  resolvedByAgentId?: string | null;
  createdAt: string;
}

export interface IssueVerification {
  id: string;
  issueId: string;
  resolutionId: string;
  verdict: 'passed' | 'failed';
  note?: string | null;
  evidenceRefs: IssueEvidenceRef[];
  trustStatus: 'trusted' | 'legacy_untrusted';
  verifiedByAccountId?: string | null;
  verifiedByApiKeyId?: string | null;
  verifiedByAgentId?: string | null;
  createdAt: string;
}

export interface IssueRiskAcceptance {
  id: string;
  issueId: string;
  verdict: 'wont_fix' | 'duplicate' | 'invalid';
  reason: string;
  acceptedByAccountId?: string | null;
  acceptedByApiKeyId?: string | null;
  acceptedByAgentId?: string | null;
  createdAt: string;
}

export interface ResolveIssueRequest {
  resolution: string;
  fixedChangesetId?: string;
  evidenceRefs?: IssueEvidenceRef[];
}

export interface VerifyIssueRequest {
  passed: boolean;
  note?: string;
  evidenceRefs: [IssueEvidenceRef, ...IssueEvidenceRef[]];
}

export type CloseIssueRequest =
  | { reason: 'wont_fix' | 'duplicate' | 'invalid'; note: string }
  | { reason?: never; note?: string };

/** 问题（GET /issues/{id}，详情含结构化解决、复验、风险接受与 links） */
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
  currentResolutionId?: string | null;
  currentResolution?: IssueResolution | null;
  verifications?: IssueVerification[];
  riskAcceptances?: IssueRiskAcceptance[];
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
