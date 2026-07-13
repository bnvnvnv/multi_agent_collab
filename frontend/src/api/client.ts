/**
 * 类型化 fetch 封装：BASE=/api/v1、Cookie Session + CSRF、统一错误抛 ApiError。
 * 401 时清空会话并跳登录页。组件一律通过本模块调用后端，禁止自行拼 URL。
 */
import { useSessionStore } from '../state/session';
import type {
  Account,
  ApiErrorBody,
  ApiKeyInfo,
  BrowserSessionResponse,
  CanvasData,
  ChangeRequest,
  ChangeSet,
  ClaimNextResponse,
  CloseIssueRequest,
  Conflict,
  Contract,
  ContractType,
  DesignDoc,
  DocumentEditSessionResult,
  DocumentEditSnapshot,
  DocumentType,
  EntityDetail,
  Feature,
  GraphData,
  Issue,
  IssueEvidenceRef,
  ListResponse,
  ImpactAreaInput,
  Project,
  ProjectStats,
  RegisterResponse,
  Requirement,
  RequirementReviewStage,
  ResolveIssueRequest,
  Review,
  ReviewRound,
  SearchEntityType,
  SearchResponse,
  StreamTokenResponse,
  SplitSuggestionResponse,
  Task,
  TaskReviewStage,
  TaskIssueItem,
  TestRun,
  TimelineEvent,
  WorkQueueResponse,
  WorkType,
  WorkflowReviewStage,
  WorkflowScopeType,
  WorkflowStageSubmissionEvidence,
  WorkflowStageReviewSubmission,
  WorkflowStageReviewSummaryResponse,
  VerifyIssueRequest,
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
  /** 401 时不自动跳登录（登录页自身的校验请求使用） */
  skipAuthRedirect?: boolean;
  /** 调用方需要跨手工重试复用时可显式指定；普通 POST 自动生成。 */
  idempotencyKey?: string;
  /** 首个账户注册时使用，不进入任何客户端状态或持久化存储。 */
  bootstrapToken?: string;
  signal?: AbortSignal;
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

function readCookie(name: string): string | null {
  if (typeof document === 'undefined') return null;
  for (const part of document.cookie.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0 || part.slice(0, separator).trim() !== name) continue;
    const value = part.slice(separator + 1).trim();
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }
  return null;
}

function isMutation(method: RequestOptions['method']): boolean {
  return method !== undefined && method !== 'GET';
}

async function request<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = {};
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  if (opts.bootstrapToken) headers['X-Bootstrap-Token'] = opts.bootstrapToken;
  if (isMutation(opts.method)) {
    const csrfToken = readCookie('macs_csrf');
    if (csrfToken) headers['X-CSRF-Token'] = csrfToken;
  }
  if (opts.method === 'POST') {
    headers['Idempotency-Key'] = opts.idempotencyKey ?? crypto.randomUUID();
  }

  let resp: Response;
  const requestUrl = `${API_BASE}${path}${buildQuery(opts.query)}`;
  const requestInit: RequestInit = {
    method: opts.method ?? 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    credentials: 'include',
    signal: opts.signal,
  };
  try {
    resp = await fetch(requestUrl, requestInit);
  } catch (error) {
    if (opts.signal?.aborted) throw error;
    if (opts.method !== 'POST') {
      throw new ApiError('NETWORK_ERROR', '网络请求失败，请检查后端服务是否可用', {}, 0);
    }
    try {
      resp = await fetch(requestUrl, requestInit);
    } catch (error) {
      if (opts.signal?.aborted) throw error;
      throw new ApiError('NETWORK_ERROR', '网络请求失败，请检查后端服务是否可用', {}, 0);
    }
  }

  if (!resp.ok) {
    let body: Partial<ApiErrorBody> & { error?: Partial<ApiErrorBody> } = {};
    try {
      body = (await resp.json()) as ApiErrorBody;
    } catch {
      /* 非 JSON 错误体，用状态码兜底 */
    }
    if (resp.status === 401 && !opts.skipAuthRedirect) {
      // 401 统一处理：清理内存会话并解释原因，凭证明文始终不在浏览器状态中。
      useSessionStore.getState().logout('登录会话已失效或已过期，请重新登录');
      window.location.hash = '#/login';
    }
    const error = body.error ?? body;
    throw new ApiError(
      error.code ?? `HTTP_${resp.status}`,
      error.message ?? `请求失败（${resp.status}）`,
      (error.details as Record<string, unknown>) ?? {},
      resp.status,
    );
  }
  if (resp.status === 204) return undefined as T;
  const payload = await resp.json() as { success?: boolean; data?: T } | T;
  if (payload && typeof payload === 'object' && 'success' in payload && payload.success === true) {
    return payload.data as T;
  }
  return payload as T;
}

/* ------------------------------ 账户与 Key ------------------------------ */

/** 注册账户（首次部署需要 Bootstrap Token），返回初始 API Key 明文一次。 */
export function registerAccount(displayName: string, bootstrapToken?: string): Promise<RegisterResponse> {
  return request('/accounts', {
    method: 'POST',
    body: { displayName },
    bootstrapToken,
    skipAuthRedirect: true,
  });
}

/** 用 API Key 换取 HttpOnly 浏览器会话；API Key 不会被保存到客户端状态。 */
export function createBrowserSession(apiKey: string): Promise<BrowserSessionResponse> {
  return request('/sessions', { method: 'POST', body: { apiKey }, skipAuthRedirect: true });
}

/** 撤销当前浏览器会话并由服务端清除 Cookie。 */
export function revokeBrowserSession(): Promise<{ status: string }> {
  return request('/sessions/current', { method: 'DELETE' });
}

/** 当前 Cookie 会话对应的账户；启动探测可跳过全局 401 跳转。 */
export function getMe(skipAuthRedirect = false): Promise<Account> {
  return request('/accounts/me', { skipAuthRedirect });
}

export function listApiKeys(): Promise<ListResponse<ApiKeyInfo>> {
  return request('/api-keys', { query: { pageSize: 100 } });
}

/** 创建 API Key（rawKey 仅创建时返回一次；权限和有效期必须显式声明） */
export function createApiKey(input: {
  name: string;
  scopes: string[];
  projectIds: string[];
  expiresAt: string;
}): Promise<ApiKeyInfo> {
  return request('/api-keys', { method: 'POST', body: input });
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

/** 驾驶舱统计：健康度计数 + 需要处理清单（UI 设计系统 §9.3） */
export function getProjectStats(projectId: string): Promise<ProjectStats> {
  return request(`/projects/${encodeURIComponent(projectId)}/stats`);
}

export function searchEntities(
  input: {
    projectId: string;
    q: string;
    types?: SearchEntityType[];
    limit?: number;
    cursor?: string;
  },
  signal?: AbortSignal,
): Promise<SearchResponse> {
  return request('/search', {
    query: {
      projectId: input.projectId,
      q: input.q,
      types: input.types?.join(','),
      limit: input.limit,
      cursor: input.cursor,
    },
    signal,
  });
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

export function listTasks(
  projectId: string,
  filters: {
    featureId?: string;
    requirementId?: string;
    status?: string;
    page?: number;
    pageSize?: number;
  } = {},
): Promise<ListResponse<Task>> {
  return request('/tasks', {
    query: { projectId, ...filters, pageSize: filters.pageSize ?? 100 },
  });
}

export function listFeatures(projectId: string, requirementId?: string): Promise<ListResponse<Feature>> {
  return request('/features', { query: { projectId, requirementId, pageSize: 100 } });
}

export function getTask(id: string): Promise<Task> {
  return request(`/tasks/${encodeURIComponent(id)}`);
}

export function getFeature(id: string): Promise<Feature> {
  return request(`/features/${encodeURIComponent(id)}`);
}

function workflowScopePath(scopeType: WorkflowScopeType): 'requirements' | 'tasks' {
  return scopeType === 'requirement' ? 'requirements' : 'tasks';
}

/** Requirement/Task six-stage truth; scope/stage compatibility is enforced by the server. */
export function getWorkflowStageReviewSummary(
  scopeType: WorkflowScopeType,
  scopeId: string,
  stage: WorkflowReviewStage,
): Promise<WorkflowStageReviewSummaryResponse> {
  return request(
    `/${workflowScopePath(scopeType)}/${encodeURIComponent(scopeId)}/stages/${encodeURIComponent(stage)}/review-summary`,
  );
}

export function submitWorkflowStageReview(
  scopeType: WorkflowScopeType,
  scopeId: string,
  stage: WorkflowReviewStage,
  evidence: WorkflowStageSubmissionEvidence = {},
): Promise<WorkflowStageReviewSubmission> {
  return request(
    `/${workflowScopePath(scopeType)}/${encodeURIComponent(scopeId)}/stages/${encodeURIComponent(stage)}/submit-review`,
    { method: 'POST', body: evidence },
  );
}

/** analysis is a compatibility alias for the native Requirement round, whose targetStage is null. */
export function getCurrentWorkflowStageReviewRound(
  scopeType: WorkflowScopeType,
  scopeId: string,
  stage: WorkflowReviewStage,
): Promise<ReviewRound> {
  return request('/review-rounds/current', {
    query: {
      targetType: scopeType,
      targetId: scopeId,
      targetStage: scopeType === 'requirement' && stage === 'analysis' ? undefined : stage,
    },
  });
}

export function getRequirementStageReviewSummary(
  requirementId: string,
  stage: RequirementReviewStage,
): Promise<WorkflowStageReviewSummaryResponse> {
  return getWorkflowStageReviewSummary('requirement', requirementId, stage);
}

export function submitRequirementStageReview(
  requirementId: string,
  stage: RequirementReviewStage,
  evidence: WorkflowStageSubmissionEvidence = {},
): Promise<WorkflowStageReviewSubmission> {
  return submitWorkflowStageReview('requirement', requirementId, stage, evidence);
}

export function getCurrentRequirementStageReviewRound(
  requirementId: string,
  stage: RequirementReviewStage,
): Promise<ReviewRound> {
  return getCurrentWorkflowStageReviewRound('requirement', requirementId, stage);
}

export function getTaskStageReviewSummary(
  taskId: string,
  stage: TaskReviewStage,
): Promise<WorkflowStageReviewSummaryResponse> {
  return getWorkflowStageReviewSummary('task', taskId, stage);
}

export function submitTaskStageReview(
  taskId: string,
  stage: TaskReviewStage,
  evidence: WorkflowStageSubmissionEvidence = {},
): Promise<WorkflowStageReviewSubmission> {
  return submitWorkflowStageReview('task', taskId, stage, evidence);
}

export function getCurrentTaskStageReviewRound(
  taskId: string,
  stage: TaskReviewStage,
): Promise<ReviewRound> {
  return getCurrentWorkflowStageReviewRound('task', taskId, stage);
}

export function getDesignDoc(id: string): Promise<DesignDoc> {
  return request(`/design-docs/${encodeURIComponent(id)}`);
}

export function listDesignDocs(projectId: string, featureId?: string): Promise<ListResponse<DesignDoc>> {
  return request('/design-docs', { query: { projectId, featureId, pageSize: 100 } });
}

export function listContracts(
  projectId: string,
  filters: { designDocId?: string; status?: string; contractType?: ContractType } = {},
): Promise<ListResponse<Contract>> {
  return request('/contracts', { query: { projectId, ...filters, pageSize: 100 } });
}

export function getContract(id: string): Promise<Contract> {
  return request(`/contracts/${encodeURIComponent(id)}`);
}

export function createFeature(input: {
  projectId: string;
  requirementIds: string[];
  acceptanceCriteriaIds: string[];
  title: string;
  summary?: string;
  markdown?: string;
  structuredJson?: Record<string, unknown>;
}): Promise<Feature> {
  return request('/features', { method: 'POST', body: input });
}

export function createDesignDoc(input: {
  projectId: string;
  featureIds: string[];
  title: string;
  summary?: string;
  markdown: string;
  structuredJson?: Record<string, unknown>;
}): Promise<DesignDoc> {
  return request('/design-docs', { method: 'POST', body: input });
}

export function createContract(input: {
  projectId: string;
  designDocId?: string;
  contractType: ContractType;
  name: string;
  markdown?: string;
  schemaJson: Record<string, unknown>;
}): Promise<Contract> {
  return request('/contracts', { method: 'POST', body: input });
}

export interface CreateTaskInput {
  projectId: string;
  title: string;
  summary?: string;
  markdown?: string;
  structuredJson?: Record<string, unknown>;
  goal: string;
  boundary: { inScope: string[]; outOfScope: string[] };
  completionCriteria: string[];
  impactAreas: ImpactAreaInput[];
  featureIds: string[];
  requirementIds?: string[];
  designDocIds?: string[];
  contractLinks?: Array<{ contractBaselineId: string; relationType?: string }>;
  dependencies?: Array<{
    dependsOnTaskId: string;
    dependencyType: 'blocks' | 'prefers' | 'shares_resource' | 'data_flow';
    description?: string;
  }>;
  testRequirements?: string[];
  deliverables?: string[];
  priority?: 'low' | 'medium' | 'high' | 'critical';
}

export function createTask(input: CreateTaskInput): Promise<Task> {
  return request('/tasks', { method: 'POST', body: input });
}

export function suggestTaskSplit(designDocId: string): Promise<SplitSuggestionResponse> {
  return request(`/design-docs/${encodeURIComponent(designDocId)}/suggest-split`, {
    method: 'POST',
    body: { strategy: 'auto', preferParallel: true },
  });
}

/* --------------------------- 实体详情（按类型） --------------------------- */

/** entityType -> REST 路径段（有独立详情接口的实体） */
const ENTITY_PATH: Record<string, string> = {
  requirement: 'requirements',
  feature: 'features',
  design: 'design-docs',
  design_doc: 'design-docs',
  designdoc: 'design-docs',
  contract: 'contracts',
  task: 'tasks',
  issue: 'issues',
};

/** 仅这四类实体支持 Markdown 编辑（issue 有详情但不可编辑内容） */
const EDITABLE_ENTITY = new Set(['requirement', 'feature', 'design', 'design_doc', 'designdoc', 'contract', 'task']);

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

export async function getEntityDetail(entityType: string, entityId: string): Promise<EntityDetail> {
  if (normalizeEntityType(entityType) === 'contract') {
    const contract = await getContract(entityId);
    return {
      ...contract,
      title: contract.name,
      structuredJson: contract.schemaJson ?? {},
    };
  }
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
  const body = normalizeEntityType(entityType) === 'contract'
    ? { expectedVersion: input.expectedVersion, markdown: input.markdown, ...(input.title ? { name: input.title } : {}) }
    : input;
  return request(`/${seg}/${encodeURIComponent(entityId)}`, { method: 'PATCH', body });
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

/** 任务关联 Issue（按 issue_links，覆盖评审打回/CI 失败等全部来源，UI 设计系统 §9.2） */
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

/** 提交普通对象评审；Requirement/Task 主流程只能使用显式 stage API。 */
export function submitEntityReview(entityType: string, id: string): Promise<{ reviewRound: ReviewRound }> {
  const normalized = (entityType ?? '').toLowerCase();
  if (normalized === 'requirement') {
    return Promise.reject(new ApiError(
      'REQUIREMENT_STAGE_REVIEW_REQUIRED',
      'Requirement 必须通过需求分析、需求设计或任务拆分阶段 API 提交评审',
      {},
      0,
    ));
  }
  if (normalized === 'task') {
    return Promise.reject(new ApiError(
      'TASK_STAGE_REVIEW_REQUIRED',
      'Task 必须通过代码编写、测试或验收阶段 API 提交评审',
      {},
      0,
    ));
  }
  if (normalized === 'changeset') {
    return Promise.reject(new ApiError(
      'CHANGESET_REVIEW_READ_ONLY',
      'ChangeSet 仅作为代码证据保留历史评审读取；请提交 Task 的代码编写阶段审核',
      {},
      0,
    ));
  }
  const seg = ENTITY_PATH[normalized];
  if (!seg) return Promise.reject(new ApiError('UNSUPPORTED_ENTITY', `暂不支持提交评审 ${entityType}`, {}, 0));
  return request(`/${seg}/${encodeURIComponent(id)}/submit-review`, { method: 'POST', body: {} });
}

function reviewTargetType(entityType: string): ReviewRound['targetType'] {
  const normalized = normalizeEntityType(entityType);
  if (normalized === 'design') return 'design_doc';
  if (['requirement', 'contract', 'task'].includes(normalized)) {
    return normalized as ReviewRound['targetType'];
  }
  throw new ApiError('UNSUPPORTED_ENTITY', `暂不支持评审 ${entityType}`, {}, 0);
}

/** 刷新页面后重新取得目标当前进行中的不可变评审轮次。 */
export function getCurrentReviewRound(entityType: string, targetId: string): Promise<ReviewRound> {
  if (normalizeEntityType(entityType) === 'changeset') {
    return Promise.reject(new ApiError(
      'CHANGESET_REVIEW_READ_ONLY',
      '当前流程不再创建 ChangeSet 评审轮次；历史结论请使用评审列表读取',
      {},
      0,
    ));
  }
  return request('/review-rounds/current', {
    query: { targetType: reviewTargetType(entityType), targetId },
  });
}

export function decideReview(
  reviewRoundId: string,
  status: 'commented' | 'approved' | 'changes_requested' | 'rejected',
  comments?: string,
): Promise<Review> {
  return request('/reviews', {
    method: 'POST',
    body: { reviewRoundId, status, ...(comments ? { comments } : {}) },
  });
}

/** 实体评审动作统一经 open Review Round，不再调用直接 approve 旁路。 */
export async function reviewEntity(
  entityType: string,
  targetId: string,
  status: 'approved' | 'changes_requested' | 'rejected',
  comments?: string,
): Promise<Review> {
  const round = await getCurrentReviewRound(entityType, targetId);
  return decideReview(round.id, status, comments);
}

/** 冻结设计文档（approved → frozen） */
export function freezeDesignDoc(id: string): Promise<unknown> {
  return request(`/design-docs/${encodeURIComponent(id)}/freeze`, { method: 'POST', body: {} });
}

export function freezeContract(id: string): Promise<Contract> {
  return request(`/contracts/${encodeURIComponent(id)}/freeze`, { method: 'POST', body: {} });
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

function normalizeIssueEvidenceRefs(refs: IssueEvidenceRef[] | undefined): IssueEvidenceRef[] {
  return (refs ?? []).map((ref) => ({ type: ref.type, id: ref.id.trim() })).filter((ref) => ref.id.length > 0);
}

/** 标记 Issue 已解决；必须绑定已验证 ChangeSet 或服务端可核验证据。 */
export function resolveIssue(id: string, input: ResolveIssueRequest): Promise<Issue> {
  const resolution = input.resolution.trim();
  const fixedChangesetId = input.fixedChangesetId?.trim() || undefined;
  const evidenceRefs = normalizeIssueEvidenceRefs(input.evidenceRefs);
  if (!resolution) {
    return Promise.reject(new ApiError('VALIDATION_ERROR', '解决说明不能为空', {}, 0));
  }
  if (!fixedChangesetId && evidenceRefs.length === 0) {
    return Promise.reject(new ApiError('VALIDATION_ERROR', '解决声明必须绑定 ChangeSet 或可信证据', {}, 0));
  }
  return request(`/issues/${encodeURIComponent(id)}/resolve`, {
    method: 'POST',
    body: {
      resolution,
      ...(fixedChangesetId ? { fixedChangesetId } : {}),
      ...(evidenceRefs.length ? { evidenceRefs } : {}),
    },
  });
}

/** 独立验证 Issue；至少绑定一条服务端可核验证据。 */
export function verifyIssue(id: string, input: VerifyIssueRequest): Promise<Issue> {
  const evidenceRefs = normalizeIssueEvidenceRefs(input.evidenceRefs);
  if (evidenceRefs.length === 0) {
    return Promise.reject(new ApiError('VALIDATION_ERROR', '验证结论必须绑定可信证据', {}, 0));
  }
  const note = input.note?.trim() || undefined;
  return request(`/issues/${encodeURIComponent(id)}/verify`, {
    method: 'POST',
    body: { passed: input.passed, ...(note ? { note } : {}), evidenceRefs },
  });
}

/**
 * 关闭 Issue：verified → closed（不带 reason）；open/fixing 直接裁决则带
 * reason=wont_fix/duplicate/invalid。complete 的"已了结"口径是 closed/wont_fix/
 * duplicate/invalid——verified 不算，人类必须能走到 close 这一步。
 */
export function closeIssue(
  id: string,
  opts: CloseIssueRequest = {},
): Promise<Issue> {
  const note = opts.note?.trim() || undefined;
  if (opts.reason && !note) {
    return Promise.reject(new ApiError('VALIDATION_ERROR', '风险裁决必须填写非空理由', {}, 0));
  }
  return request(`/issues/${encodeURIComponent(id)}/close`, {
    method: 'POST',
    body: opts.reason ? { reason: opts.reason, note } : note ? { note } : {},
  });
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

/** 人工暂停任务（活跃状态 → blocked，UI 设计系统 §9.6） */
export function blockTask(id: string, reason?: string): Promise<unknown> {
  return request(`/tasks/${encodeURIComponent(id)}/block`, { method: 'POST', body: reason ? { reason } : {} });
}

/* ------------------------- Agent 工作池（§9.1：work-queue + claim-next） ------------------------- */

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

/** 领域动作完成后确认非 dev 工作占用完成；不会代替领域 workflow 命令。 */
export function completeWorkAssignment(assignmentId: string): Promise<unknown> {
  return request(`/agent/work-queue/assignments/${encodeURIComponent(assignmentId)}/complete`, {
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

export function getChangeRequest(id: string): Promise<ChangeRequest> {
  return request(`/change-requests/${encodeURIComponent(id)}`);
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

export interface CanvasRequestOptions {
  nodeLimit?: number;
  focus?: { entityType: string; entityId: string };
  signal?: AbortSignal;
}

export function getCanvas(
  projectId: string,
  requirementId?: string,
  options: CanvasRequestOptions = {},
): Promise<CanvasData> {
  return request('/canvas', {
    query: {
      projectId,
      requirementId,
      nodeLimit: options.nodeLimit,
      focusEntityType: options.focus?.entityType,
      focusEntityId: options.focus?.entityId,
    },
    signal: options.signal,
  });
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

export function getDocumentEditSessions(projectId: string): Promise<DocumentEditSnapshot> {
  return request(`/projects/${encodeURIComponent(projectId)}/document-edit-sessions`);
}

export function heartbeatDocumentEditSession(
  projectId: string,
  editorSessionId: string,
  documentType: DocumentType,
  documentId: string,
): Promise<DocumentEditSessionResult> {
  return request(
    `/projects/${encodeURIComponent(projectId)}/document-edit-sessions/${encodeURIComponent(editorSessionId)}`,
    { method: 'PUT', body: { documentType, documentId } },
  );
}

export function releaseDocumentEditSession(projectId: string, editorSessionId: string): Promise<void> {
  return request(
    `/projects/${encodeURIComponent(projectId)}/document-edit-sessions/${encodeURIComponent(editorSessionId)}`,
    { method: 'DELETE' },
  );
}
