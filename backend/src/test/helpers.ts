import request from 'supertest';
import type { Express } from 'express';
import { DEV_AUTH } from './setup.js';

/**
 * Phase 3 测试共用工具：注册第二账户（评审人）、创建 需求→功能点→设计→契约→任务 链路。
 * approve 类端点禁止自评审（SELF_REVIEW_FORBIDDEN），因此评审动作统一由 reviewer 账户执行。
 */

export interface Actor {
  accountId: string;
  auth: { Authorization: string };
}

/** 注册新账户并加入项目（默认 reviewer 角色，级别=write，可执行 approve/claim）。 */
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
  return { accountId, auth: { Authorization: `Bearer ${account.body.apiKey.rawKey}` } };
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

/** 需求 submit-review（owner 提交）+ approve（reviewer 通过）→ ready_for_design。 */
export async function approveRequirement(app: Express, reviewer: Actor, requirementId: string) {
  const submitted = await request(app).post(`/api/v1/requirements/${requirementId}/submit-review`).set(DEV_AUTH);
  if (submitted.status !== 200) throw new Error(`需求提交评审失败: ${JSON.stringify(submitted.body)}`);
  const approved = await request(app).post(`/api/v1/requirements/${requirementId}/approve`).set(reviewer.auth);
  if (approved.status !== 200) throw new Error(`需求评审通过失败: ${JSON.stringify(approved.body)}`);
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

/** 设计 submit-review + approve → approved（其下契约级联 approved）。 */
export async function approveDesignDoc(app: Express, reviewer: Actor, designDocId: string) {
  const submitted = await request(app).post(`/api/v1/design-docs/${designDocId}/submit-review`).set(DEV_AUTH);
  if (submitted.status !== 200) throw new Error(`设计提交评审失败: ${JSON.stringify(submitted.body)}`);
  const approved = await request(app).post(`/api/v1/design-docs/${designDocId}/approve`).set(reviewer.auth);
  if (approved.status !== 200) throw new Error(`设计评审通过失败: ${JSON.stringify(approved.body)}`);
  return approved.body;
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

/** 标准任务契约请求体。 */
export function taskPayload(projectId: string, featureIds: string[], overrides: Record<string, unknown> = {}) {
  return {
    projectId,
    title: '实现支付接口',
    featureIds,
    goal: '实现优惠券支付下单接口',
    boundary: { inScope: ['order-service 支付模块'], outOfScope: ['退款流程'] },
    completionCriteria: ['接口通过全部必测用例'],
    impactAreas: [{ areaType: 'api', areaKey: 'POST:/api/orders/{orderId}/pay', changeType: 'create' }],
    testRequirements: ['支付成功用例', '优惠券失效用例'],
    deliverables: ['代码', '接口文档'],
    ...overrides,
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

/** 任务 submit-review + approve → ready。 */
export async function approveTask(app: Express, reviewer: Actor, taskId: string) {
  const submitted = await request(app).post(`/api/v1/tasks/${taskId}/submit-review`).set(DEV_AUTH);
  if (submitted.status !== 200) throw new Error(`任务提交评审失败: ${JSON.stringify(submitted.body)}`);
  const approved = await request(app).post(`/api/v1/tasks/${taskId}/approve`).set(reviewer.auth);
  if (approved.status !== 200) throw new Error(`任务评审通过失败: ${JSON.stringify(approved.body)}`);
  return approved.body;
}

/**
 * Phase 4 交付链路工具：需求→功能点→任务→approve→claim→start，
 * 返回 in_progress 的任务与领取时生成的 contextSnapshotId（提交 ChangeSet 必需）。
 */
export async function prepareInProgressTask(
  app: Express,
  projectId: string,
  reviewer: Actor,
  title = '交付',
  overrides: Record<string, unknown> = {},
) {
  const requirement = await createRequirement(app, projectId, `${title}-需求`);
  const feature = await createFeature(app, projectId, [requirement.id], `${title}-功能点`);
  await approveRequirement(app, reviewer, requirement.id);
  const task = await createTask(app, projectId, [feature.id], {
    requirementIds: [requirement.id],
    title: `${title}-任务`,
    ...overrides,
  });
  await approveTask(app, reviewer, task.id);
  const claimed = await request(app).post(`/api/v1/tasks/${task.id}/claim`).set(DEV_AUTH).send({});
  if (claimed.status !== 200) throw new Error(`领取任务失败: ${JSON.stringify(claimed.body)}`);
  const started = await request(app).post(`/api/v1/tasks/${task.id}/start`).set(DEV_AUTH);
  if (started.status !== 200) throw new Error(`开始任务失败: ${JSON.stringify(started.body)}`);
  return {
    requirement,
    feature,
    task,
    contextSnapshotId: claimed.body.contextSnapshotId as string,
    leaseId: claimed.body.leaseId as string,
  };
}

/** 标准 ChangeSet 请求体（changedAreas 与 taskPayload 默认 impactAreas 匹配）。 */
export function changesetPayload(contextSnapshotId: string, overrides: Record<string, unknown> = {}) {
  return {
    contextSnapshotId,
    branch: 'feature/pay',
    diffSummary: '实现支付接口与优惠券校验',
    commits: [{ sha: `sha-${Math.random().toString(36).slice(2, 10)}`, message: 'feat: pay', authorName: 'dev' }],
    changedFiles: ['src/modules/payment/pay.ts'],
    changedAreas: ['api:POST:/api/orders/{orderId}/pay'],
    ...overrides,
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
