import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createTestApp, destroyTestApp, DEV_AUTH, seedIds } from '../../test/setup.js';
import { getPool } from '../../database/db.js';
import { buildGraphProjection } from './projection.js';
import { workflowCanvasProjection } from './workflow-projection.js';
import {
  registerMember,
  prepareFeatureDesignApproved,
  createTask,
  approveTask,
  approveWorkflowStage,
  submitChangeset,
  createTestCase,
  type Actor,
} from '../../test/helpers.js';

let app: Express;
let projectId: string;
let reviewer: Actor;
let tester: Actor;
let workflowReviewer: Actor;

// 贯穿链路共享对象（beforeAll 一次性搭建：test_failed 任务 + 依赖 + 冲突对）
let requirementId: string;
let featureId: string;
let designId: string;
let contractId: string;
let taskAId: string; // test_failed（红）
let taskBId: string; // 依赖 A
let taskCId: string; // 与 D 冲突
let taskDId: string;
let changesetId: string;
let testCaseId: string;
let testRunId: string;
let changeRequestId: string;
let decisionId: string;
let repositoryId: string;

beforeAll(async () => {
  app = await createTestApp();
  const seed = await seedIds();
  projectId = seed.projectId;
  repositoryId = seed.repositoryId;
  reviewer = await registerMember(app, projectId, 'graph-reviewer');
  tester = await registerMember(app, projectId, 'graph-tester', 'tester');
  workflowReviewer = await registerMember(app, projectId, 'graph-workflow-reviewer');

  const prepared = await prepareFeatureDesignApproved(app, projectId, reviewer, 'graph');
  const { requirement, feature, design, contract, frozenContract: frozen } = prepared;
  requirementId = requirement.id;
  await getPool().query(
    `INSERT INTO requirement_repositories (requirement_id, repository_id) VALUES ($1,$2)`,
    [requirementId, repositoryId],
  );
  featureId = feature.id;
  designId = design.id;
  contractId = contract.id;

  // 任务 A：走到 test_failed（红色源头）
  const taskA = await createTask(app, projectId, [featureId], {
    title: 'graph-任务A',
    requirementIds: [requirementId],
    designDocIds: [designId],
    contractLinks: [{ contractBaselineId: frozen.baseline.id, relationType: 'implements' }],
    impactAreas: [{ areaType: 'api', areaKey: 'POST:/api/graph/a', changeType: 'create' }],
  });
  taskAId = taskA.id;
  await approveTask(app, reviewer, taskAId);
  const claimed = await request(app).post(`/api/v1/tasks/${taskAId}/claim`).set(DEV_AUTH).send({});
  await request(app).post(`/api/v1/tasks/${taskAId}/start`).set(DEV_AUTH);
  const cs = await submitChangeset(app, taskAId, claimed.body.contextSnapshotId, {
    changedAreas: ['api:POST:/api/graph/a'],
  });
  changesetId = cs.id;
  await approveWorkflowStage(app, workflowReviewer, 'task', taskAId, 'development');
  const tc = await createTestCase(app, tester, taskAId, { title: 'graph-必测用例' });
  testCaseId = tc.id;
  const run = await request(app)
    .post(`/api/v1/tasks/${taskAId}/test-runs`)
    .set(tester.auth)
    .send({ testCaseId: tc.id, changesetId, status: 'failed', failureReason: 'graph 断言失败' });
  expect(run.status).toBe(201);
  testRunId = run.body.id;

  const changeRequest = await request(app).post('/api/v1/change-requests').set(DEV_AUTH).send({
    projectId,
    title: 'graph-变更请求',
    description: '验证 GraphProjection 变更关系',
    targets: [{ targetType: 'task', targetId: taskAId }],
  });
  changeRequestId = changeRequest.body.id;
  const decision = await request(app).post('/api/v1/decisions').set(DEV_AUTH).send({
    projectId,
    title: 'graph-独立决策',
    decision: '保持为项目级孤立节点，不推断业务关系',
  });
  decisionId = decision.body.id;

  // 任务 B：依赖 A（depends_on 边）
  const taskB = await createTask(app, projectId, [featureId], {
    title: 'graph-任务B',
    requirementIds: [requirementId],
    designDocIds: [designId],
    contractLinks: [{ contractBaselineId: frozen.baseline.id, relationType: 'implements' }],
    impactAreas: [{ areaType: 'api', areaKey: 'POST:/api/graph/b', changeType: 'create' }],
    dependencies: [{ dependsOnTaskId: taskAId, dependencyType: 'blocks' }],
  });
  taskBId = taskB.id;

  // 任务 C/D：同 API 影响范围 → 冲突边
  const taskC = await createTask(app, projectId, [featureId], {
    title: 'graph-任务C',
    requirementIds: [requirementId],
    designDocIds: [designId],
    contractLinks: [{ contractBaselineId: frozen.baseline.id, relationType: 'implements' }],
    impactAreas: [{ areaType: 'api', areaKey: 'POST:/api/graph/shared', changeType: 'modify' }],
  });
  taskCId = taskC.id;
  await approveTask(app, reviewer, taskCId); // ready → 参与冲突检测
  const taskD = await createTask(app, projectId, [featureId], {
    title: 'graph-任务D',
    requirementIds: [requirementId],
    designDocIds: [designId],
    contractLinks: [{ contractBaselineId: frozen.baseline.id, relationType: 'implements' }],
    impactAreas: [{ areaType: 'api', areaKey: 'POST:/api/graph/shared', changeType: 'modify' }],
  });
  taskDId = taskD.id;
});
afterAll(destroyTestApp);

describe('GET /graph/requirements/{requirementId}', () => {
  it('返回节点+边，聚合状态按 红>橙>黄>灰>绿 上卷到需求', async () => {
    const res = await request(app).get(`/api/v1/graph/requirements/${requirementId}`).set(DEV_AUTH);
    expect(res.status).toBe(200);
    const nodes = res.body.nodes as Array<{
      id: string; type: string; label: string; status: string; aggregatedStatus: string;
      taskId: string | null; context: { projectId: string; taskId?: string; taskIds?: string[] };
    }>;
    const edges = res.body.edges as Array<{ source: string; target: string; relationType: string; dependencyType?: string }>;

    const byId = new Map(nodes.map((n) => [n.id, n]));
    // 单需求交付链路覆盖全部可达实体；无业务 link 的 decision 不得被文本猜测后挂入。
    const expectedTypes = [
      'requirement', 'feature', 'design_doc', 'contract', 'task', 'impact_area',
      'changeset', 'commit', 'test_case', 'test_run', 'review', 'issue',
      'change_request', 'repository',
    ];
    for (const type of expectedTypes) expect(nodes.some((node) => node.type === type), type).toBe(true);
    expect(nodes.some((node) => node.id === decisionId || node.type === 'decision')).toBe(false);
    expect(byId.get(requirementId)?.type).toBe('requirement');
    expect(byId.get(featureId)?.type).toBe('feature');
    expect(byId.get(designId)?.type).toBe('design_doc');
    expect(nodes.some((n) => n.type === 'contract')).toBe(true);
    expect(byId.get(taskAId)?.type).toBe('task');
    expect(byId.get(changesetId)?.type).toBe('changeset');
    expect(byId.get(testCaseId)?.type).toBe('test_case');
    expect(byId.get(testRunId)?.type).toBe('test_run');
    expect(byId.get(changeRequestId)?.type).toBe('change_request');
    expect(nodes.some((n) => n.type === 'issue')).toBe(true);
    // 节点字段
    expect(byId.get(taskAId)?.label).toBe('graph-任务A');
    expect(byId.get(taskAId)?.status).toBe('test_failed');
    // 聚合上卷：test_failed(红) → 任务红 → 功能点红 → 需求红
    expect(byId.get(taskAId)?.aggregatedStatus).toBe('red');
    expect(byId.get(featureId)?.aggregatedStatus).toBe('red');
    expect(byId.get(requirementId)?.aggregatedStatus).toBe('red');
    // 设计聚合：approved(绿) + 独立评审并冻结的契约(绿) → green
    expect(byId.get(designId)?.aggregatedStatus).toBe('green');

    // 下游详情节点必须携带稳定 taskId/context，前端无需猜测所属任务。
    for (const type of ['changeset', 'commit', 'test_case', 'test_run', 'issue', 'change_request']) {
      const node = nodes.find((candidate) => candidate.type === type && candidate.taskId === taskAId);
      expect(node, `${type}.taskId`).toBeTruthy();
      expect(node?.context.projectId).toBe(projectId);
      expect(node?.context.taskIds).toContain(taskAId);
    }

    // 边：结构边 + 依赖边 + 冲突边
    expect(edges.some((e) => e.relationType === 'requirement_has_feature' && e.source === requirementId && e.target === featureId)).toBe(true);
    expect(edges.some((e) => e.relationType === 'feature_has_task' && e.target === taskAId)).toBe(true);
    expect(edges.some((e) => e.relationType === 'feature_has_design' && e.target === designId)).toBe(true);
    expect(edges.some((e) => e.relationType === 'design_defines_contract' && e.target === contractId)).toBe(true);
    expect(edges.some((e) => e.relationType === 'task_implements_contract' && e.source === taskAId)).toBe(true);
    expect(edges.some((e) => e.relationType === 'task_declares_impact' && e.source === taskAId)).toBe(true);
    expect(edges.some((e) => e.relationType === 'task_has_changeset' && e.target === changesetId)).toBe(true);
    expect(edges.some((e) => e.relationType === 'changeset_has_commit' && e.source === changesetId)).toBe(true);
    expect(edges.some((e) => e.relationType === 'task_has_test_case' && e.target === testCaseId)).toBe(true);
    expect(edges.some((e) => e.relationType === 'test_case_has_run' && e.target === testRunId)).toBe(true);
    expect(edges.some((e) => e.relationType === 'review_targets')).toBe(true);
    expect(edges.some((e) => e.relationType === 'issue_relates_to')).toBe(true);
    expect(edges.some((e) => e.relationType === 'change_request_affects' && e.source === changeRequestId)).toBe(true);
    expect(edges.some((e) => e.relationType === 'requirement_relates_repository' && e.target === repositoryId)).toBe(true);
    const dep = edges.find((e) => e.relationType === 'task_depends_on_task' && e.source === taskBId);
    expect(dep?.target).toBe(taskAId);
    expect(dep?.dependencyType).toBe('blocks');
    const conflictEdge = edges.find(
      (e) => e.relationType === 'task_conflicts_with_task' &&
        [e.source, e.target].sort().join() === [taskCId, taskDId].sort().join(),
    );
    expect(conflictEdge).toBeTruthy();
  });

  it('需求不存在 → 404', async () => {
    const res = await request(app)
      .get('/api/v1/graph/requirements/00000000-0000-0000-0000-000000000001')
      .set(DEV_AUTH);
    expect(res.status).toBe(404);
  });
});

describe('GET /graph/tasks/{taskId}', () => {
  it('任务子图含依赖任务、ChangeSet、TestRun、Issue 与冲突边', async () => {
    const res = await request(app).get(`/api/v1/graph/tasks/${taskAId}`).set(DEV_AUTH);
    expect(res.status).toBe(200);
    const nodes = res.body.nodes as Array<{
      id: string; type: string; status: string; aggregatedStatus: string; taskId: string | null;
    }>;
    const edges = res.body.edges as Array<{ source: string; target: string; relationType: string }>;

    expect(nodes.some((n) => n.id === taskAId && n.type === 'task')).toBe(true);
    expect(nodes.some((n) => n.id === taskBId && n.type === 'task')).toBe(true); // 反向依赖也进图
    expect(nodes.some((n) => n.id === changesetId && n.type === 'changeset')).toBe(true);
    const run = nodes.find((n) => n.type === 'test_run');
    expect(run?.status).toBe('failed');
    expect(run?.aggregatedStatus).toBe('red');
    expect(nodes.some((n) => n.type === 'issue')).toBe(true);
    expect(edges.some((e) => e.relationType === 'task_depends_on_task')).toBe(true);
    expect(edges.some((e) => e.relationType === 'test_case_has_run' && e.source === testCaseId && e.target === testRunId)).toBe(true);
    expect(nodes.find((node) => node.id === testRunId)?.taskId).toBe(taskAId);

    // 冲突任务子图：C 的子图里有与 D 的冲突边
    const resC = await request(app).get(`/api/v1/graph/tasks/${taskCId}`).set(DEV_AUTH);
    const conflictEdges = (resC.body.edges as Array<{ relationType: string; source: string; target: string }>).filter(
      (e) => e.relationType === 'task_conflicts_with_task',
    );
    expect(
      conflictEdges.some(
        (edge) => [edge.source, edge.target].sort().join() === [taskCId, taskDId].sort().join(),
      ),
    ).toBe(true);
  });
});

describe('GraphProjection 项目全集', () => {
  it('项目投影包含全部 15 类实体，所有边端点可达，独立 decision 不伪造关系', async () => {
    const projection = await buildGraphProjection(getPool(), projectId);
    const expectedTypes = [
      'requirement', 'feature', 'design_doc', 'contract', 'task', 'changeset', 'commit',
      'test_case', 'test_run', 'review', 'issue', 'change_request', 'decision', 'repository', 'impact_area',
    ];
    const actualTypes = new Set(projection.nodes.map((node) => node.type));
    for (const type of expectedTypes) expect(actualTypes.has(type), type).toBe(true);

    const nodeKeys = new Set(projection.nodes.map((node) => `${node.type}:${node.id}`));
    for (const edge of projection.edges) {
      expect(nodeKeys.has(`${edge.sourceType}:${edge.source}`), edge.id).toBe(true);
      expect(nodeKeys.has(`${edge.targetType}:${edge.target}`), edge.id).toBe(true);
    }
    expect(projection.nodes.some((node) => node.id === decisionId && node.type === 'decision')).toBe(true);
    expect(projection.edges.some((edge) => edge.source === decisionId || edge.target === decisionId)).toBe(false);
  });

  it('保留 Issue relation_type，并把节点打回 Issue 只投影到原 Task 代码编写节点', async () => {
    const created = await request(app)
      .post('/api/v1/issues')
      .set(DEV_AUTH)
      .set('Idempotency-Key', 'graph-stage-issue-relation')
      .send({
        projectId,
        title: 'graph-代码编写阶段打回',
        severity: 'high',
        links: [{ targetType: 'task', targetId: taskAId, relationType: 'stage:development' }],
      });
    expect(created.status).toBe(201);

    const canonical = await buildGraphProjection(getPool(), projectId);
    expect(canonical.edges).toContainEqual(expect.objectContaining({
      sourceType: 'issue',
      source: created.body.id,
      targetType: 'task',
      target: taskAId,
      relationType: 'issue_relates_to',
      label: 'stage:development',
    }));

    const workflow = workflowCanvasProjection(canonical);
    const issuesFor = (type: string, id: string) => (
      workflow.nodes.find((node) => node.type === type && node.id === id)?.data.workflow as {
        issues: Array<{ id: string }>;
      } | undefined
    )?.issues.map((issue) => issue.id) ?? [];
    expect(issuesFor('task', taskAId)).toContain(created.body.id);
    for (const taskId of [taskBId, taskCId, taskDId]) {
      expect(issuesFor('task', taskId)).not.toContain(created.body.id);
    }
    for (const type of ['verification_phase', 'acceptance_phase']) {
      expect(issuesFor(type, taskAId)).not.toContain(created.body.id);
    }
  });

  it('主画布聚合证据但不把测试执行数伪装成评审轮次，也不为证据逐条建节点', async () => {
    const canonical = await buildGraphProjection(getPool(), projectId);
    const workflow = workflowCanvasProjection(canonical);
    const types = new Set(workflow.nodes.map((node) => node.type));
    for (const type of [
      'requirement_analysis_phase', 'requirement_design_phase', 'task_split_phase', 'task', 'verification_phase',
    ]) {
      expect(types.has(type), type).toBe(true);
    }
    for (const hidden of ['feature', 'changeset', 'commit', 'test_case', 'test_run', 'review', 'issue']) {
      expect(types.has(hidden), hidden).toBe(false);
    }

    const taskVerification = workflow.nodes.find(
      (node) => node.type === 'verification_phase' && node.id === taskAId,
    );
    expect(taskVerification).toBeTruthy();
    const summary = taskVerification?.data.workflow as {
      review: { rounds: number; latestStatus: string | null };
      metrics: Array<{ key: string; value: number; total?: number }>;
      issues: Array<{ id: string }>;
    };
    expect(summary.metrics.find((metric) => metric.key === 'testCases')?.value).toBeGreaterThan(0);
    expect(summary.review.rounds).toBe(0);
    expect(summary.review.latestStatus).toBeNull();
    expect(summary.issues.length).toBeGreaterThan(0);

    for (const [sourceType, source, targetType, target] of [
      ['requirement_analysis_phase', requirementId, 'requirement_design_phase', requirementId],
      ['requirement_design_phase', requirementId, 'task_split_phase', requirementId],
      ['task_split_phase', requirementId, 'task', taskAId],
      ['task', taskAId, 'verification_phase', taskAId],
    ]) {
      expect(workflow.edges.some((edge) => (
        edge.sourceType === sourceType && edge.source === source
        && edge.targetType === targetType && edge.target === target
        && edge.relationType === 'workflow_next'
      ))).toBe(true);
    }
  });
});

describe('GET /timeline', () => {
  it('分页时间线：target 过滤 + actor 过滤，返回解析身份且不泄漏 key', async () => {
    const byTarget = await request(app)
      .get('/api/v1/timeline')
      .query({ projectId, targetType: 'task', targetId: taskAId, pageSize: 5, page: 1 })
      .set(DEV_AUTH);
    expect(byTarget.status).toBe(200);
    expect(byTarget.body.total).toBeGreaterThan(0);
    expect(byTarget.body.items.length).toBeLessThanOrEqual(5);
    for (const item of byTarget.body.items) {
      expect(item.targetType).toBe('task');
      expect(item.targetId).toBe(taskAId);
      expect(item.actor.displayName).toBeTruthy();
    }
    // 永不返回 key：响应文本不含裸 key 与 api_key 字段
    const raw = JSON.stringify(byTarget.body);
    expect(raw).not.toContain('dev-key');
    expect(raw).not.toContain('apiKeyId');

    // actor 过滤：reviewer 的操作（approve 等）
    const byActor = await request(app)
      .get('/api/v1/timeline')
      .query({ projectId, actorAccountId: reviewer.accountId, pageSize: 100 })
      .set(DEV_AUTH);
    expect(byActor.status).toBe(200);
    expect(byActor.body.total).toBeGreaterThan(0);
    for (const item of byActor.body.items) {
      expect(item.actor.accountId).toBe(reviewer.accountId);
    }

    // 缺 projectId → 400
    const missing = await request(app).get('/api/v1/timeline').set(DEV_AUTH);
    expect(missing.status).toBe(400);
  });
});
