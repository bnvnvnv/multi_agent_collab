import request from 'supertest';
import type { Express } from 'express';
import { DEV_AUTH } from './setup.js';
import { getGitTestFixture } from './git-fixture.js';

/**
 * 测试共用工具：注册第二账户（评审人）、创建 需求→功能点→设计→契约→任务 链路。
 * 所有评审结论都绑定 submit-review 返回的不可变 ReviewRound。
 */

export interface Actor {
  accountId: string;
  auth: { Authorization: string };
}

export type FeatureReviewStage = 'feature' | 'design' | 'development' | 'verification' | 'acceptance';

const independentStageReviewers = new WeakMap<Express, Map<string, Promise<Actor>>>();
let independentStageReviewerSequence = 0;

/** 注册新账户并加入项目；默认 reviewer 只承担评审与契约冻结动作。 */
export async function registerMember(
  app: Express,
  projectId: string,
  displayName: string,
  role = 'reviewer',
): Promise<Actor> {
  const account = await request(app).post('/api/v1/accounts').send({ displayName });
  if (account.status !== 201) throw new Error(`注册账户失败: ${JSON.stringify(account.body)}`);
  const accountId = account.body.account.id;
  const added = await request(app)
    .post(`/api/v1/projects/${projectId}/members`)
    .set(DEV_AUTH)
    .send({ accountId, role });
  if (added.status !== 201) throw new Error(`添加成员失败: ${JSON.stringify(added.body)}`);
  const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const scopedKey = await request(app)
    .post('/api/v1/api-keys')
    .set('Authorization', `Bearer ${account.body.apiKey.rawKey}`)
    .send({
      name: `${displayName}-project-key`,
      scopes: account.body.apiKey.scopes,
      projectIds: [projectId],
      expiresAt,
    });
  if (scopedKey.status !== 201) throw new Error(`签发项目 Key 失败: ${JSON.stringify(scopedKey.body)}`);
  return { accountId, auth: { Authorization: `Bearer ${scopedKey.body.rawKey}` } };
}

/** 创建需求（draft）。 */
export async function createRequirement(app: Express, projectId: string, title = '需求A') {
  const res = await request(app)
    .post('/api/v1/requirements')
    .set(DEV_AUTH)
    .send({ projectId, title, markdown: `# ${title}\n验收标准…` });
  if (res.status !== 201) throw new Error(`创建需求失败: ${JSON.stringify(res.body)}`);
  return res.body;
}

/** 对进行中的不可变评审轮次提交结论。 */
export async function submitReviewDecision(
  app: Express,
  reviewer: Actor,
  reviewRoundId: string,
  status: 'commented' | 'approved' | 'changes_requested' | 'rejected' = 'approved',
  comments?: string,
) {
  const res = await request(app)
    .post('/api/v1/reviews')
    .set(reviewer.auth)
    .send({ reviewRoundId, status, ...(comments ? { comments } : {}) });
  if (res.status !== 201) throw new Error(`提交评审结论失败: ${JSON.stringify(res.body)}`);
  return res.body;
}

/** 提交功能点可视阶段的不可变证据快照并开启 ReviewRound。 */
export async function submitFeatureStageReview(
  app: Express,
  featureId: string,
  stage: FeatureReviewStage,
  submitter: Actor | null = null,
) {
  const res = await request(app)
    .post(`/api/v1/features/${featureId}/stages/${stage}/submit-review`)
    .set(submitter ? submitter.auth : DEV_AUTH)
    .send({});
  if (res.status !== 201) throw new Error(`功能点 ${stage} 阶段提交评审失败: ${JSON.stringify(res.body)}`);
  return res.body;
}

/** 提交并批准功能点阶段；reviewer 必须独立于提交者和该阶段关键证据贡献者。 */
export async function approveFeatureStage(
  app: Express,
  reviewer: Actor,
  featureId: string,
  stage: FeatureReviewStage,
  submitter: Actor | null = null,
) {
  const submitted = await submitFeatureStageReview(app, featureId, stage, submitter);
  const decision = await submitReviewDecision(app, reviewer, submitted.reviewRound.id);
  const summary = await request(app)
    .get(`/api/v1/features/${featureId}/stages/${stage}/review-summary`)
    .set(reviewer.auth);
  if (summary.status !== 200) throw new Error(`读取功能点 ${stage} 阶段评审结果失败: ${JSON.stringify(summary.body)}`);
  if (summary.body.review?.effectiveStatus !== 'approved' || summary.body.review?.isCurrent !== true) {
    throw new Error(`功能点 ${stage} 阶段评审未形成当前有效批准: ${JSON.stringify(summary.body)}`);
  }
  return { ...submitted, decision, summary: summary.body };
}

/** 需求 submit-review + ReviewRound approved → ready_for_design。 */
export async function approveRequirement(app: Express, reviewer: Actor, requirementId: string) {
  const submitted = await request(app).post(`/api/v1/requirements/${requirementId}/submit-review`).set(DEV_AUTH);
  if (submitted.status !== 200) throw new Error(`需求提交评审失败: ${JSON.stringify(submitted.body)}`);
  await submitReviewDecision(app, reviewer, submitted.body.reviewRound.id);
  const approved = await request(app).get(`/api/v1/requirements/${requirementId}`).set(DEV_AUTH);
  if (approved.status !== 200) throw new Error(`读取已批准需求失败: ${JSON.stringify(approved.body)}`);
  return approved.body;
}

export async function createFeature(app: Express, projectId: string, requirementIds: string[], title = '功能点A') {
  const res = await request(app)
    .post('/api/v1/features')
    .set(DEV_AUTH)
    .send({ projectId, title, requirementIds, markdown: `## ${title}` });
  if (res.status !== 201) throw new Error(`创建功能点失败: ${JSON.stringify(res.body)}`);
  return res.body;
}

export async function createDesignDoc(app: Express, projectId: string, featureIds: string[], title = '设计A') {
  const res = await request(app)
    .post('/api/v1/design-docs')
    .set(DEV_AUTH)
    .send({ projectId, title, featureIds, markdown: `# ${title}` });
  if (res.status !== 201) throw new Error(`创建设计失败: ${JSON.stringify(res.body)}`);
  return res.body;
}

/** 设计 submit-review + ReviewRound approved → approved。契约仍须独立评审。 */
export async function approveDesignDoc(app: Express, reviewer: Actor, designDocId: string) {
  const submitted = await request(app).post(`/api/v1/design-docs/${designDocId}/submit-review`).set(DEV_AUTH);
  if (submitted.status !== 200) throw new Error(`设计提交评审失败: ${JSON.stringify(submitted.body)}`);
  await submitReviewDecision(app, reviewer, submitted.body.reviewRound.id);
  const approved = await request(app).get(`/api/v1/design-docs/${designDocId}`).set(DEV_AUTH);
  if (approved.status !== 200) throw new Error(`读取已批准设计失败: ${JSON.stringify(approved.body)}`);
  return approved.body;
}

/** DesignDoc 独立评审通过后冻结；默认由测试 owner 执行冻结命令。 */
export async function freezeDesignDoc(app: Express, designDocId: string, actor: Actor | null = null) {
  const frozen = await request(app)
    .post(`/api/v1/design-docs/${designDocId}/freeze`)
    .set(actor ? actor.auth : DEV_AUTH);
  if (frozen.status !== 200) throw new Error(`冻结设计文档失败: ${JSON.stringify(frozen.body)}`);
  return frozen.body;
}

export async function createContract(app: Express, projectId: string, designDocId: string, name = '契约A') {
  const res = await request(app)
    .post('/api/v1/contracts')
    .set(DEV_AUTH)
    .send({
      projectId,
      designDocId,
      contractType: 'api',
      name,
      schemaJson: { method: 'POST', path: '/api/orders/{orderId}/pay' },
    });
  if (res.status !== 201) throw new Error(`创建契约失败: ${JSON.stringify(res.body)}`);
  return res.body;
}

/** 契约独立评审通过后冻结，返回包含不可变 baseline 的冻结响应。 */
export async function freezeContract(app: Express, reviewer: Actor, contractId: string) {
  const submitted = await request(app).post(`/api/v1/contracts/${contractId}/submit-review`).set(DEV_AUTH);
  if (submitted.status !== 200) throw new Error(`契约提交评审失败: ${JSON.stringify(submitted.body)}`);
  await submitReviewDecision(app, reviewer, submitted.body.reviewRound.id);
  const frozen = await request(app).post(`/api/v1/contracts/${contractId}/freeze`).set(reviewer.auth);
  if (frozen.status !== 200) throw new Error(`冻结契约失败: ${JSON.stringify(frozen.body)}`);
  if (!frozen.body.baseline?.id) throw new Error(`冻结响应缺少 baseline: ${JSON.stringify(frozen.body)}`);
  return frozen.body;
}

async function independentStageReviewer(app: Express, projectId: string, evidenceReviewer: Actor): Promise<Actor> {
  let byProjectAndReviewer = independentStageReviewers.get(app);
  if (!byProjectAndReviewer) {
    byProjectAndReviewer = new Map();
    independentStageReviewers.set(app, byProjectAndReviewer);
  }
  const key = `${projectId}:${evidenceReviewer.accountId}`;
  let actor = byProjectAndReviewer.get(key);
  if (!actor) {
    independentStageReviewerSequence += 1;
    actor = registerMember(app, projectId, `fixture-stage-reviewer-${independentStageReviewerSequence}`);
    byProjectAndReviewer.set(key, actor);
  }
  const reviewer = await actor;
  if (reviewer.accountId === evidenceReviewer.accountId) {
    throw new Error('阶段 reviewer 必须独立于 Contract baseline freezer');
  }
  return reviewer;
}

/**
 * 准备可创建开发工作项的完整上游事实链：
 * 需求批准 → 功能点评审 → DesignDoc/Contract 评审冻结 → 设计阶段评审。
 *
 * evidenceReviewer 会冻结 Contract baseline，因此设计阶段由另一个账户批准。
 */
export async function prepareFeatureDesignApproved(
  app: Express,
  projectId: string,
  evidenceReviewer: Actor,
  title = '交付',
) {
  const requirement = await createRequirement(app, projectId, `${title}-需求`);
  await approveRequirement(app, evidenceReviewer, requirement.id);
  const feature = await createFeature(app, projectId, [requirement.id], `${title}-功能点`);
  await approveFeatureStage(app, evidenceReviewer, feature.id, 'feature');

  const design = await createDesignDoc(app, projectId, [feature.id], `${title}-设计`);
  const contract = await createContract(app, projectId, design.id, `${title}-契约`);
  await approveDesignDoc(app, evidenceReviewer, design.id);
  const frozenDesign = await freezeDesignDoc(app, design.id);
  const frozenContract = await freezeContract(app, evidenceReviewer, contract.id);

  const designStageReviewer = await independentStageReviewer(app, projectId, evidenceReviewer);
  const designStageReview = await approveFeatureStage(
    app,
    designStageReviewer,
    feature.id,
    'design',
  );
  return {
    requirement,
    feature,
    design,
    contract,
    frozenDesign,
    frozenContract,
    designStageReviewer,
    designStageReview,
  };
}

/** 标准任务契约请求体。 */
export function taskPayload(projectId: string, featureIds: string[], overrides: Record<string, unknown> = {}) {
  const requestedImpactAreas = Array.isArray(overrides.impactAreas)
    ? overrides.impactAreas
    : [{ areaType: 'api', areaKey: 'POST:/api/orders/{orderId}/pay', changeType: 'create' }];
  const impactAreas = requestedImpactAreas.some(
    (area) => typeof area === 'object' && area !== null && (area as Record<string, unknown>).areaType === 'path',
  )
    ? requestedImpactAreas
    : [...requestedImpactAreas, { areaType: 'path', areaKey: 'src/**', changeType: 'modify' }];
  return {
    projectId,
    title: '实现支付接口',
    featureIds,
    goal: '实现优惠券支付下单接口',
    boundary: { inScope: ['order-service 支付模块'], outOfScope: ['退款流程'] },
    completionCriteria: ['接口通过全部必测用例'],
    testRequirements: ['支付成功用例', '优惠券失效用例'],
    deliverables: ['代码', '接口文档'],
    ...overrides,
    impactAreas,
  };
}

/** 创建任务（draft）。 */
export async function createTask(
  app: Express,
  projectId: string,
  featureIds: string[],
  overrides: Record<string, unknown> = {},
) {
  const res = await request(app).post('/api/v1/tasks').set(DEV_AUTH).send(taskPayload(projectId, featureIds, overrides));
  if (res.status !== 201) throw new Error(`创建任务失败: ${JSON.stringify(res.body)}`);
  return res.body;
}

/** 任务 submit-review + ReviewRound approved → ready。 */
export async function approveTask(app: Express, reviewer: Actor, taskId: string) {
  const submitted = await request(app).post(`/api/v1/tasks/${taskId}/submit-review`).set(DEV_AUTH);
  if (submitted.status !== 200) throw new Error(`任务提交评审失败: ${JSON.stringify(submitted.body)}`);
  await submitReviewDecision(app, reviewer, submitted.body.reviewRound.id);
  const approved = await request(app).get(`/api/v1/tasks/${taskId}`).set(DEV_AUTH);
  if (approved.status !== 200) throw new Error(`读取已批准任务失败: ${JSON.stringify(approved.body)}`);
  return approved.body;
}

/**
 * Phase 4 交付链路工具：完整设计前置链路→任务评审通过→claim→start，
 * 返回 in_progress 的任务与领取时生成的 contextSnapshotId（提交 ChangeSet 必需）。
 */
export async function prepareInProgressTask(
  app: Express,
  projectId: string,
  reviewer: Actor,
  title = '交付',
  overrides: Record<string, unknown> = {},
) {
  const prepared = await prepareFeatureDesignApproved(app, projectId, reviewer, title);
  const { requirement, feature, design, frozenContract } = prepared;
  const requestedImpactAreas = Array.isArray(overrides.impactAreas)
    ? overrides.impactAreas
    : [
        { areaType: 'api', areaKey: 'POST:/api/orders/{orderId}/pay', changeType: 'create' },
        { areaType: 'path', areaKey: 'src/**', changeType: 'modify' },
      ];
  const impactAreas = requestedImpactAreas.some(
    (area) => typeof area === 'object' && area !== null && (area as Record<string, unknown>).areaType === 'path',
  )
    ? requestedImpactAreas
    : [...requestedImpactAreas, { areaType: 'path', areaKey: 'src/**', changeType: 'modify' }];
  const task = await createTask(app, projectId, [feature.id], {
    requirementIds: [requirement.id],
    designDocIds: [design.id],
    contractLinks: [{ contractBaselineId: frozenContract.baseline.id, relationType: 'implements' }],
    title: `${title}-任务`,
    ...overrides,
    impactAreas,
  });
  await approveTask(app, reviewer, task.id);
  const claimed = await request(app).post(`/api/v1/tasks/${task.id}/claim`).set(DEV_AUTH).send({});
  if (claimed.status !== 200) throw new Error(`领取任务失败: ${JSON.stringify(claimed.body)}`);
  const started = await request(app).post(`/api/v1/tasks/${task.id}/start`).set(DEV_AUTH);
  if (started.status !== 200) throw new Error(`开始任务失败: ${JSON.stringify(started.body)}`);
  return {
    ...prepared,
    task,
    contextSnapshotId: claimed.body.contextSnapshotId as string,
    leaseId: claimed.body.leaseId as string,
  };
}

/** 标准 ChangeSet 请求体（changedAreas 与 taskPayload 默认 impactAreas 匹配）。 */
export function changesetPayload(contextSnapshotId: string, overrides: Record<string, unknown> = {}) {
  const git = getGitTestFixture();
  if (!git.repositoryId) throw new Error('Git fixture repositoryId is not initialized');
  const requestedChangedAreas = Array.isArray(overrides.changedAreas)
    ? overrides.changedAreas
    : ['api:POST:/api/orders/{orderId}/pay'];
  const changedAreas = requestedChangedAreas.some((area) => typeof area === 'string' && area.startsWith('path:'))
    ? requestedChangedAreas
    : [...requestedChangedAreas, 'path:src/**'];
  return {
    contextSnapshotId,
    repositoryId: git.repositoryId,
    branch: git.branch,
    headCommitSha: git.headCommitSha,
    diffSummary: '实现支付接口与优惠券校验',
    ...overrides,
    changedAreas,
  };
}

/** 提交 ChangeSet（默认 DEV_AUTH，即租约持有者）。 */
export async function submitChangeset(
  app: Express,
  taskId: string,
  contextSnapshotId: string,
  overrides: Record<string, unknown> = {},
) {
  const res = await request(app)
    .post(`/api/v1/tasks/${taskId}/changesets`)
    .set(DEV_AUTH)
    .send(changesetPayload(contextSnapshotId, overrides));
  if (res.status !== 201) throw new Error(`提交 ChangeSet 失败: ${JSON.stringify(res.body)}`);
  return res.body;
}

/** 创建测试用例（默认 required）。 */
export async function createTestCase(
  app: Express,
  actor: Actor | null,
  taskId: string,
  overrides: Record<string, unknown> = {},
) {
  const res = await request(app)
    .post(`/api/v1/tasks/${taskId}/test-cases`)
    .set(actor ? actor.auth : DEV_AUTH)
    .send({
      title: '支付成功用例',
      steps: ['创建订单', '发起支付'],
      expectedResult: '支付成功且状态回写',
      ...overrides,
    });
  if (res.status !== 201) throw new Error(`创建测试用例失败: ${JSON.stringify(res.body)}`);
  return res.body;
}
