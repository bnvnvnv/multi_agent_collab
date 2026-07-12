/**
 * 极简 API 封装：Node 22 全局 fetch + Bearer 头 + JSON + 统一错误对象。
 * 另含 9 条 E2E 场景共用的业务链路 helper（注册账户 → 项目 → 需求 → … → 任务交付）。
 */
import crypto from 'node:crypto';
import pg from 'pg';
import { BASE_URL, DATABASE_URL } from './config.js';

export { BASE_URL, DATABASE_URL };

// ---------------------------------------------------------------- fetch 封装

export interface ApiResponse<T = any> {
  status: number;
  body: T;
}

export interface Actor {
  accountId: string;
  apiKeyId: string;
  apiKey: string;
  scopes?: string[];
  agentId?: string;
  agentName?: string;
}

export type AgentRole =
  | 'analyst'
  | 'architect'
  | 'developer'
  | 'reviewer'
  | 'tester'
  | 'acceptor'
  | 'coordinator';

export interface CallOptions {
  actor?: Actor;
  body?: unknown;
  headers?: Record<string, string>;
}

export async function call<T = any>(method: string, path: string, opts: CallOptions = {}): Promise<ApiResponse<T>> {
  const headers: Record<string, string> = { 'content-type': 'application/json', ...(opts.headers ?? {}) };
  if (method === 'POST' && !headers['idempotency-key'] && !headers['Idempotency-Key']) {
    headers['idempotency-key'] = crypto.randomUUID();
  }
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
  if (body && typeof body === 'object' && body.success === true && 'data' in body) {
    body = body.data;
  } else if (body && typeof body === 'object' && body.success === false && body.error) {
    body = { ...body.error, requestId: body.requestId };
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

export async function registerAccount(
  displayName: string,
): Promise<Actor> {
  const res = ok(await call('POST', '/accounts', { body: { displayName } }), 201, '注册账户');
  return {
    accountId: res.account.id,
    apiKeyId: res.apiKey.id,
    apiKey: res.apiKey.rawKey,
    scopes: res.apiKey.scopes as string[],
  };
}

/**
 * 通过正式治理 API 创建 Agent Identity、分配项目角色并签发项目范围 Agent Key。
 * 成员关系不会也不应隐式扩大注册时 Human Key 的项目权限。
 */
export async function provisionProjectAgent(
  owner: Actor,
  actor: Actor,
  projectId: string,
  agentName: string,
  role: AgentRole,
): Promise<Actor> {
  if (!actor.scopes?.length) throw new Error(`账户 ${actor.accountId} 缺少可委派 scopes`);
  const identity = ok(
    await call('POST', '/agent-identities', {
      actor,
      body: { name: agentName, role },
    }),
    201,
    `创建 ${agentName} Agent Identity`,
  );
  ok(
    await call('POST', `/projects/${projectId}/agent-roles`, {
      actor: owner,
      body: { agentId: identity.id, role },
    }),
    201,
    `分配 ${agentName} 项目角色`,
  );
  const key = ok(
    await call('POST', `/agent-identities/${identity.id}/api-keys`, {
      actor,
      body: {
        name: `e2e-${agentName}-project-key-${uid()}`,
        scopes: actor.scopes,
        projectIds: [projectId],
        expiresAt: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString(),
      },
    }),
    201,
    `签发 ${agentName} 项目范围 Agent Key`,
  );
  if (!key.rawKey) throw new Error(`签发 ${agentName} 项目范围 Agent Key 未返回一次性明文`);
  return {
    accountId: actor.accountId,
    apiKeyId: key.id,
    apiKey: key.rawKey,
    scopes: key.scopes as string[],
    agentId: identity.id,
    agentName,
  };
}

export async function issueProjectAccountKey(actor: Actor, projectId: string, tag: string): Promise<Actor> {
  if (!actor.scopes?.length) throw new Error(`账户 ${actor.accountId} 缺少可委派 scopes`);
  const key = ok(
    await call('POST', '/api-keys', {
      actor,
      body: {
        name: `e2e-${tag}-human-project-key-${uid()}`,
        scopes: actor.scopes,
        projectIds: [projectId],
        expiresAt: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString(),
      },
    }),
    201,
    `签发 ${tag} Human 项目范围 Key`,
  );
  if (!key.rawKey) throw new Error(`签发 ${tag} Human 项目范围 Key 未返回一次性明文`);
  return {
    accountId: actor.accountId,
    apiKeyId: key.id,
    apiKey: key.rawKey,
    scopes: key.scopes as string[],
  };
}

export interface ProjectContext {
  projectId: string;
  repositoryId: string;
  git: {
    remoteUrl: string;
    branch: string;
    headCommitSha: string;
    changedFile: string;
  };
  owner: Actor;
  analyst: Actor;
  architect: Actor;
  dev: Actor;
  collaborator: Actor;
  reviewer: Actor;
  tester: Actor;
  acceptor: Actor;
  humanReviewer: Actor;
}

function e2eGitFixture(): ProjectContext['git'] {
  const values = {
    remoteUrl: process.env.E2E_GIT_REMOTE_URL,
    branch: process.env.E2E_GIT_BRANCH,
    headCommitSha: process.env.E2E_GIT_HEAD_COMMIT_SHA,
    changedFile: process.env.E2E_GIT_CHANGED_FILE,
  };
  for (const [key, value] of Object.entries(values)) {
    if (!value) throw new Error(`E2E Git fixture missing ${key}`);
  }
  return values as ProjectContext['git'];
}

/** 每个场景独立环境：Human Owner 管理治理资源，各工种使用独立 Agent Principal。 */
export async function newProject(tag: string): Promise<ProjectContext> {
  const git = e2eGitFixture();
  const owner = await registerAccount(`e2e-owner-${tag}-${uid()}`);
  const analystAccount = await registerAccount(`e2e-analyst-${tag}-${uid()}`);
  const architectAccount = await registerAccount(`e2e-architect-${tag}-${uid()}`);
  const devAccount = await registerAccount(`e2e-dev-${tag}-${uid()}`);
  const collaboratorAccount = await registerAccount(`e2e-dev2-${tag}-${uid()}`);
  const reviewerAccount = await registerAccount(`e2e-rev-${tag}-${uid()}`);
  const testerAccount = await registerAccount(`e2e-test-${tag}-${uid()}`);
  const acceptorAccount = await registerAccount(`e2e-accept-${tag}-${uid()}`);
  const project = ok(
    await call('POST', '/projects', { actor: owner, body: { name: `e2e-${tag}-${uid()}`, description: `E2E 场景 ${tag}` } }),
    201, '创建项目',
  );
  const addMember = async (actor: Actor, role: 'developer' | 'reviewer' | 'tester', label: string) => {
    ok(
      await call('POST', `/projects/${project.id}/members`, {
        actor: owner, body: { accountId: actor.accountId, role },
      }),
      201, label,
    );
  };
  await addMember(analystAccount, 'developer', '添加需求分析成员');
  await addMember(architectAccount, 'developer', '添加架构成员');
  await addMember(devAccount, 'developer', '添加开发成员');
  await addMember(collaboratorAccount, 'developer', '添加协作开发成员');
  await addMember(reviewerAccount, 'reviewer', '添加评审成员');
  await addMember(testerAccount, 'tester', '添加测试成员');
  await addMember(acceptorAccount, 'developer', '添加验收成员');
  const humanReviewer = await issueProjectAccountKey(reviewerAccount, project.id, 'reviewer');
  const analyst = await provisionProjectAgent(
    owner, analystAccount, project.id, `analysis-agent-${tag}`, 'analyst',
  );
  const architect = await provisionProjectAgent(
    owner, architectAccount, project.id, `architect-agent-${tag}`, 'architect',
  );
  const dev = await provisionProjectAgent(owner, devAccount, project.id, `dev-agent-${tag}`, 'developer');
  const collaborator = await provisionProjectAgent(
    owner, collaboratorAccount, project.id, `dev-agent-2-${tag}`, 'developer',
  );
  const reviewer = await provisionProjectAgent(
    owner, reviewerAccount, project.id, `review-agent-${tag}`, 'reviewer',
  );
  const tester = await provisionProjectAgent(owner, testerAccount, project.id, `test-agent-${tag}`, 'tester');
  const acceptor = await provisionProjectAgent(
    owner, acceptorAccount, project.id, `accept-agent-${tag}`, 'acceptor',
  );
  const repo = ok(
    await call('POST', '/repositories', {
      actor: owner,
      body: {
        projectId: project.id,
        name: `order-service-${uid()}`,
        gitUrl: git.remoteUrl,
        defaultBranch: 'main',
      },
    }),
    201, '创建仓库',
  );
  return {
    projectId: project.id,
    repositoryId: repo.id,
    git,
    owner,
    analyst,
    architect,
    dev,
    collaborator,
    reviewer,
    tester,
    acceptor,
    humanReviewer,
  };
}

export async function createRequirement(ctx: ProjectContext, title: string, extra: Record<string, unknown> = {}) {
  return ok(
    await call('POST', '/requirements', {
      actor: ctx.analyst,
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
  const submitted = ok(
    await call('POST', `/requirements/${requirementId}/submit-review`, { actor: ctx.analyst }),
    200, '需求提交评审',
  );
  await submitReview(ctx, submitted.reviewRound.id, 'approved');
  return ok(await call('GET', `/requirements/${requirementId}`, { actor: ctx.analyst }), 200, '读取已批准需求');
}

export async function createFeature(ctx: ProjectContext, requirementIds: string[], title: string) {
  return ok(
    await call('POST', '/features', {
      actor: ctx.analyst,
      body: { projectId: ctx.projectId, title, requirementIds, markdown: `## ${title}` },
    }),
    201, '创建功能点',
  );
}

export async function createDesignDoc(ctx: ProjectContext, featureIds: string[], title: string) {
  return ok(
    await call('POST', '/design-docs', {
      actor: ctx.architect,
      body: { projectId: ctx.projectId, title, featureIds, markdown: `# ${title}\n设计说明` },
    }),
    201, '创建设计文档',
  );
}

export async function approveDesignDoc(ctx: ProjectContext, designDocId: string) {
  const submitted = ok(
    await call('POST', `/design-docs/${designDocId}/submit-review`, { actor: ctx.architect }),
    200, '设计提交评审',
  );
  await submitReview(ctx, submitted.reviewRound.id, 'approved');
  return ok(await call('GET', `/design-docs/${designDocId}`, { actor: ctx.architect }), 200, '读取已批准设计');
}

export async function freezeDesignDoc(ctx: ProjectContext, designDocId: string) {
  return ok(
    await call('POST', `/design-docs/${designDocId}/freeze`, { actor: ctx.architect }),
    200,
    '冻结设计文档',
  );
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
      actor: ctx.architect,
      body: { projectId: ctx.projectId, designDocId, contractType, name, schemaJson },
    }),
    201, '创建契约',
  );
}

export async function freezeContract(ctx: ProjectContext, contractId: string) {
  const submitted = ok(
    await call('POST', `/contracts/${contractId}/submit-review`, { actor: ctx.architect }),
    200, '契约提交评审',
  );
  await submitReview(ctx, submitted.reviewRound.id, 'approved');
  return ok(
    await call('POST', `/contracts/${contractId}/freeze`, { actor: ctx.architect }),
    200, '冻结契约',
  );
}

export type FeatureReviewStage = 'feature' | 'design' | 'development' | 'verification' | 'acceptance';

function featureStageSubmitter(ctx: ProjectContext, stage: FeatureReviewStage): Actor {
  if (stage === 'feature') return ctx.analyst;
  if (stage === 'design') return ctx.architect;
  if (stage === 'development') return ctx.dev;
  if (stage === 'verification') return ctx.tester;
  return ctx.acceptor;
}

export async function submitFeatureStage(
  ctx: ProjectContext,
  featureId: string,
  stage: FeatureReviewStage,
  actor: Actor = featureStageSubmitter(ctx, stage),
) {
  return ok(
    await call('POST', `/features/${featureId}/stages/${stage}/submit-review`, { actor }),
    201,
    `提交 ${stage} 阶段评审`,
  );
}

export async function approveSubmittedFeatureStage(
  ctx: ProjectContext,
  submission: any,
  reviewer: Actor = ctx.reviewer,
) {
  const context = ok(
    await call('GET', `/review-rounds/${submission.reviewRound.id}/feature-stage-context`, { actor: reviewer }),
    200,
    '读取阶段评审不可变上下文',
  );
  if (context.featureId !== submission.featureId || context.stage !== submission.stage) {
    throw new Error(`阶段评审上下文与提交目标不一致: ${JSON.stringify(context)}`);
  }
  const decision = await submitReview(
    ctx,
    submission.reviewRound.id,
    'approved',
    `${submission.stage} 阶段证据完整`,
    reviewer,
  );
  const summary = ok(
    await call(
      'GET',
      `/features/${submission.featureId}/stages/${submission.stage}/review-summary`,
      { actor: reviewer },
    ),
    200,
    '读取阶段评审有效性',
  );
  if (summary.review?.effectiveStatus !== 'approved' || summary.review?.isCurrent !== true) {
    throw new Error(`阶段批准未成为当前有效结论: ${JSON.stringify(summary.review)}`);
  }
  return { context, decision, summary };
}

export async function approveFeatureStage(
  ctx: ProjectContext,
  featureId: string,
  stage: FeatureReviewStage,
  actor: Actor = featureStageSubmitter(ctx, stage),
  reviewer: Actor = ctx.reviewer,
) {
  const submission = await submitFeatureStage(ctx, featureId, stage, actor);
  const approved = await approveSubmittedFeatureStage(ctx, submission, reviewer);
  return { submission, ...approved };
}

export interface ApprovedDesignBundle {
  designDoc: any;
  contract: any;
  taskLinks: {
    designDocIds: string[];
    contractLinks: Array<{ contractBaselineId: string }>;
  };
}

/** 为非设计主题场景建立真实、最小且已通过阶段门禁的 DesignDoc + Contract。 */
export async function prepareMinimalFeatureDesign(
  ctx: ProjectContext,
  featureId: string,
  tag = '最小设计',
): Promise<ApprovedDesignBundle> {
  await approveFeatureStage(ctx, featureId, 'feature');
  const design = await createDesignDoc(ctx, [featureId], `${tag}-设计文档`);
  const contract = await createContract(ctx, design.id, 'api', `${tag}-API 契约`, {
    method: 'POST',
    path: `/e2e/${uid()}`,
  });
  await approveDesignDoc(ctx, design.id);
  const frozenDesign = await freezeDesignDoc(ctx, design.id);
  const frozenContract = await freezeContract(ctx, contract.id);
  await approveFeatureStage(ctx, featureId, 'design');
  return {
    designDoc: frozenDesign,
    contract: frozenContract,
    taskLinks: {
      designDocIds: [frozenDesign.id],
      contractLinks: [{ contractBaselineId: frozenContract.baseline.id }],
    },
  };
}

export function taskPayload(ctx: ProjectContext, featureIds: string[], overrides: Record<string, unknown> = {}) {
  const { impactAreas: impactAreaOverrides, ...rest } = overrides;
  const requestedImpactAreas = Array.isArray(impactAreaOverrides)
    ? impactAreaOverrides
    : [{ areaType: 'api', areaKey: 'POST:/pay', changeType: 'modify' }];
  const impactAreas = requestedImpactAreas.some(
    (area) => Boolean(area && typeof area === 'object' && (area as Record<string, unknown>).areaType === 'path'),
  )
    ? requestedImpactAreas
    : [
        ...requestedImpactAreas,
        { areaType: 'path', areaKey: ctx.git.changedFile, changeType: 'modify' },
      ];
  return {
    projectId: ctx.projectId,
    title: '改造订单支付接口',
    featureIds,
    goal: '支付接口支持 couponId 抵扣',
    boundary: { inScope: ['order-service 支付模块'], outOfScope: ['退款流程'] },
    completionCriteria: ['接口通过全部必测用例'],
    impactAreas,
    testRequirements: ['支付成功用例'],
    deliverables: ['代码'],
    ...rest,
  };
}

export async function createTask(ctx: ProjectContext, featureIds: string[], overrides: Record<string, unknown> = {}) {
  return ok(
    await call('POST', '/tasks', { actor: ctx.dev, body: taskPayload(ctx, featureIds, overrides) }),
    201, '创建任务',
  );
}

export async function approveTask(ctx: ProjectContext, taskId: string) {
  const submitted = ok(
    await call('POST', `/tasks/${taskId}/submit-review`, { actor: ctx.dev }),
    200, '任务提交评审',
  );
  await submitReview(ctx, submitted.reviewRound.id, 'approved');
  return ok(await call('GET', `/tasks/${taskId}`, { actor: ctx.dev }), 200, '读取已批准任务');
}

export async function claimAndStart(ctx: ProjectContext, taskId: string) {
  const claimed = ok(await call('POST', `/tasks/${taskId}/claim`, { actor: ctx.dev, body: {} }), 200, '领取任务');
  ok(await call('POST', `/tasks/${taskId}/start`, { actor: ctx.dev }), 200, '开始任务');
  return { leaseId: claimed.leaseId as string, contextSnapshotId: claimed.contextSnapshotId as string };
}

export function changesetPayload(ctx: ProjectContext, contextSnapshotId: string, overrides: Record<string, unknown> = {}) {
  const { changedAreas: changedAreaOverrides, ...rest } = overrides;
  const requestedChangedAreas = Array.isArray(changedAreaOverrides)
    ? changedAreaOverrides.filter((area): area is string => typeof area === 'string')
    : ['api:POST:/pay'];
  const changedAreas = requestedChangedAreas.some((area) => area.startsWith('path:'))
    ? requestedChangedAreas
    : [...requestedChangedAreas, `path:${ctx.git.changedFile}`];
  return {
    contextSnapshotId,
    repositoryId: ctx.repositoryId,
    branch: ctx.git.branch,
    headCommitSha: ctx.git.headCommitSha,
    diffSummary: '支付接口支持 couponId 抵扣',
    changedAreas,
    ...rest,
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
      actor: ctx.tester,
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
  return ok(await call('POST', `/tasks/${taskId}/test-runs`, { actor: ctx.tester, body }), 201, '提交测试执行');
}

export async function submitReview(
  ctx: ProjectContext,
  reviewRoundId: string,
  status: string,
  comments?: string,
  actor: Actor = ctx.reviewer,
) {
  return ok(
    await call('POST', '/reviews', {
      actor,
      body: { reviewRoundId, status, comments },
    }),
    201, '提交评审',
  );
}

export type StageWorkAssignmentKind =
  | 'task_test'
  | 'verification_stage_close'
  | 'acceptance_stage_close'
  | 'task_complete';

export interface ClaimedWorkAssignment {
  workType: 'test' | 'acceptance';
  item: any;
  claim: {
    kind: 'assignment';
    assignmentId: string;
    expiresAt: string;
  };
  contextRef: string;
  prompt: string;
}

/** 精确领取一项测试/验收工作，并校验服务端派生的职责类型。 */
export async function claimStageWork(
  ctx: ProjectContext,
  actor: Actor,
  workType: 'test' | 'acceptance',
  targetId: string,
  expectedKind: StageWorkAssignmentKind,
): Promise<ClaimedWorkAssignment> {
  const claimed = ok<ClaimedWorkAssignment>(
    await call('POST', '/agent/work-queue/claim-next', {
      actor,
      body: { projectId: ctx.projectId, workTypes: [workType], targetId },
    }),
    200,
    `领取 ${expectedKind} 工作`,
  );
  if (claimed.claim.kind !== 'assignment' || claimed.item?.extra?.assignmentKind !== expectedKind) {
    throw new Error(`工作职责不匹配，期望 ${expectedKind}: ${JSON.stringify(claimed)}`);
  }
  return claimed;
}

export async function completeWorkAssignment(actor: Actor, assignmentId: string) {
  return ok(
    await call('POST', `/agent/work-queue/assignments/${assignmentId}/complete`, { actor, body: {} }),
    200,
    '确认 Agent 工作回执',
  );
}

export async function releaseWorkAssignment(actor: Actor, assignmentId: string) {
  return ok(
    await call('POST', `/agent/work-queue/assignments/${assignmentId}/release`, { actor, body: {} }),
    200,
    '释放 Agent 工作占用',
  );
}

export async function claimTaskTestWork(ctx: ProjectContext, taskId: string) {
  return claimStageWork(ctx, ctx.tester, 'test', taskId, 'task_test');
}

/** 领取并提交唯一的 Feature 阶段收口工作，完成回执后交由独立 Reviewer 批准。 */
export async function closeFeatureStageThroughWorkQueue(
  ctx: ProjectContext,
  featureId: string,
  stage: 'verification' | 'acceptance',
) {
  const actor = stage === 'verification' ? ctx.tester : ctx.acceptor;
  const workType = stage === 'verification' ? 'test' : 'acceptance';
  const assignmentKind = stage === 'verification' ? 'verification_stage_close' : 'acceptance_stage_close';
  const claimed = await claimStageWork(ctx, actor, workType, featureId, assignmentKind);
  const submission = await submitFeatureStage(ctx, featureId, stage, actor);
  const receipt = await completeWorkAssignment(actor, claimed.claim.assignmentId);
  const approval = await approveSubmittedFeatureStage(ctx, submission);
  return { claimed, submission, receipt, approval };
}

/**
 * 严格执行最终两阶段，并通过 task_complete Assignment 调用领域命令和提交工作回执。
 * 调用前要求当前 ChangeSet 已代码评审通过、Development 已批准且 Task 测试工作已回执。
 */
export async function completeTaskThroughAcceptance(
  ctx: ProjectContext,
  featureId: string,
  taskId: string,
) {
  const verification = await closeFeatureStageThroughWorkQueue(ctx, featureId, 'verification');
  const acceptance = await closeFeatureStageThroughWorkQueue(ctx, featureId, 'acceptance');
  const claimed = await claimStageWork(ctx, ctx.acceptor, 'acceptance', taskId, 'task_complete');
  const task = ok(
    await call('POST', `/tasks/${taskId}/complete`, { actor: ctx.acceptor, body: {} }),
    200,
    '完整验收完成任务',
  );
  const receipt = await completeWorkAssignment(ctx.acceptor, claimed.claim.assignmentId);
  return { verification, acceptance, claimed, task, receipt };
}

export async function enableTrustedCi(ctx: ProjectContext): Promise<void> {
  ok(
    await call('PATCH', `/projects/${ctx.projectId}/settings`, {
      actor: ctx.owner,
      body: { ciRequired: true },
    }),
    200,
    '开启可信 CI 门禁',
  );
}

function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
}

export async function runTrustedCi(ctx: ProjectContext): Promise<string> {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const keyId = `e2e-key-${uid()}`;
  const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const registration = ok(
    await call('POST', `/projects/${ctx.projectId}/trusted-runners`, {
      actor: ctx.owner,
      body: {
        name: `e2e-runner-${uid()}`,
        capabilities: ['ci'],
        signingKey: {
          keyId,
          publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
          expiresAt,
        },
        apiKey: { name: `e2e-runner-key-${uid()}`, expiresAt },
      },
    }),
    201,
    '注册可信 Runner',
  );
  const runner: Actor = {
    accountId: ctx.owner.accountId,
    apiKeyId: registration.apiKey.id,
    apiKey: registration.apiKey.rawKey,
  };
  const job = ok(
    await call('POST', '/runner-jobs/claim', { actor: runner, body: { leaseSeconds: 300 } }),
    200,
    'Runner 领取 CI Job',
  );
  const payload = {
    version: 1,
    jobId: job.id,
    nonce: job.nonce,
    specDigest: job.specDigest,
    commitSha: job.commitSha,
    environment: null,
    results: {
      exitCode: 0,
      checks: [{ name: 'e2e', status: 'passed' }],
    },
    artifactHashes: {
      report: `sha256:${crypto.createHash('sha256').update(`e2e-report:${job.id}`).digest('hex')}`,
    },
  };
  const signature = crypto.sign(null, Buffer.from(canonicalJson(payload)), privateKey).toString('base64');
  const completed = ok(
    await call('POST', `/runner-jobs/${job.id}/complete`, {
      actor: runner,
      body: { keyId, payload, signature },
    }),
    201,
    'Runner 提交签名 Attestation',
  );
  return completed.attestation.id as string;
}

export async function resolveIssue(
  ctx: ProjectContext,
  issueId: string,
  fixedChangesetId: string,
) {
  return ok(
    await call('POST', `/issues/${issueId}/resolve`, {
      actor: ctx.dev,
      body: { resolution: '已修复并提交可信 ChangeSet', fixedChangesetId },
    }),
    200,
    'Issue resolve',
  );
}

export async function verifyAndCloseIssue(ctx: ProjectContext, issueId: string, attestationId: string) {
  ok(
    await call('POST', `/issues/${issueId}/verify`, {
      actor: ctx.reviewer,
      body: {
        passed: true,
        note: '可信 Runner 验证通过',
        evidenceRefs: [{ type: 'runner_attestation', id: attestationId }],
      },
    }),
    200,
    'Issue verify',
  );
  return ok(
    await call('POST', `/issues/${issueId}/close`, { actor: ctx.reviewer, body: {} }),
    200,
    'Issue close',
  );
}

/** 关闭 Issue：可信 ChangeSet 修复 → Runner 在声明后执行 → 独立评审复验 → 显式关闭。 */
export async function closeIssue(ctx: ProjectContext, issueId: string, fixedChangesetId: string) {
  await resolveIssue(ctx, issueId, fixedChangesetId);
  const attestationId = await runTrustedCi(ctx);
  return verifyAndCloseIssue(ctx, issueId, attestationId);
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
