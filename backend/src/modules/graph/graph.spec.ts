import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createTestApp, destroyTestApp, DEV_AUTH, seedIds } from '../../test/setup.js';
import {
  registerMember,
  createRequirement,
  approveRequirement,
  createFeature,
  createDesignDoc,
  approveDesignDoc,
  createContract,
  createTask,
  approveTask,
  submitChangeset,
  createTestCase,
  type Actor,
} from '../../test/helpers.js';

let app: Express;
let projectId: string;
let reviewer: Actor;
let tester: Actor;

// 贯穿链路共享对象（beforeAll 一次性搭建：test_failed 任务 + 依赖 + 冲突对）
let requirementId: string;
let featureId: string;
let designId: string;
let taskAId: string; // test_failed（红）
let taskBId: string; // 依赖 A
let taskCId: string; // 与 D 冲突
let taskDId: string;
let changesetId: string;

beforeAll(async () => {
  app = await createTestApp();
  projectId = (await seedIds()).projectId;
  reviewer = await registerMember(app, projectId, 'graph-reviewer');
  tester = await registerMember(app, projectId, 'graph-tester', 'tester');

  const requirement = await createRequirement(app, projectId, 'graph-需求');
  requirementId = requirement.id;
  const feature = await createFeature(app, projectId, [requirementId], 'graph-功能点');
  featureId = feature.id;
  await approveRequirement(app, reviewer, requirementId);
  const design = await createDesignDoc(app, projectId, [featureId], 'graph-设计');
  designId = design.id;
  await createContract(app, projectId, designId, 'graph-契约');
  await approveDesignDoc(app, reviewer, designId);

  // 任务 A：走到 test_failed（红色源头）
  const taskA = await createTask(app, projectId, [featureId], {
    title: 'graph-任务A',
    requirementIds: [requirementId],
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
  const tc = await createTestCase(app, tester, taskAId, { title: 'graph-必测用例' });
  await request(app)
    .post(`/api/v1/tasks/${taskAId}/test-runs`)
    .set(tester.auth)
    .send({ testCaseId: tc.id, changesetId, status: 'failed', failureReason: 'graph 断言失败' });

  // 任务 B：依赖 A（depends_on 边）
  const taskB = await createTask(app, projectId, [featureId], {
    title: 'graph-任务B',
    impactAreas: [{ areaType: 'api', areaKey: 'POST:/api/graph/b', changeType: 'create' }],
    dependencies: [{ dependsOnTaskId: taskAId, dependencyType: 'blocks' }],
  });
  taskBId = taskB.id;

  // 任务 C/D：同 API 影响范围 → 冲突边
  const taskC = await createTask(app, projectId, [featureId], {
    title: 'graph-任务C',
    impactAreas: [{ areaType: 'api', areaKey: 'POST:/api/graph/shared', changeType: 'modify' }],
  });
  taskCId = taskC.id;
  await approveTask(app, reviewer, taskCId); // ready → 参与冲突检测
  const taskD = await createTask(app, projectId, [featureId], {
    title: 'graph-任务D',
    impactAreas: [{ areaType: 'api', areaKey: 'POST:/api/graph/shared', changeType: 'modify' }],
  });
  taskDId = taskD.id;
});
afterAll(destroyTestApp);

describe('GET /graph/requirements/{requirementId}', () => {
  it('返回节点+边，聚合状态按 红>橙>黄>灰>绿 上卷到需求', async () => {
    const res = await request(app).get(`/api/v1/graph/requirements/${requirementId}`).set(DEV_AUTH);
    expect(res.status).toBe(200);
    const nodes = res.body.nodes as Array<{ id: string; type: string; label: string; status: string; aggregatedStatus: string }>;
    const edges = res.body.edges as Array<{ source: string; target: string; relationType: string; dependencyType?: string }>;

    const byId = new Map(nodes.map((n) => [n.id, n]));
    // 节点齐全：需求/功能点/设计/契约/任务/ChangeSet/Issue
    expect(byId.get(requirementId)?.type).toBe('requirement');
    expect(byId.get(featureId)?.type).toBe('feature');
    expect(byId.get(designId)?.type).toBe('design_doc');
    expect(nodes.some((n) => n.type === 'contract')).toBe(true);
    expect(byId.get(taskAId)?.type).toBe('task');
    expect(byId.get(changesetId)?.type).toBe('changeset');
    expect(nodes.some((n) => n.type === 'issue')).toBe(true);
    // 节点字段
    expect(byId.get(taskAId)?.label).toBe('graph-任务A');
    expect(byId.get(taskAId)?.status).toBe('test_failed');
    // 聚合上卷：test_failed(红) → 任务红 → 功能点红 → 需求红
    expect(byId.get(taskAId)?.aggregatedStatus).toBe('red');
    expect(byId.get(featureId)?.aggregatedStatus).toBe('red');
    expect(byId.get(requirementId)?.aggregatedStatus).toBe('red');
    // 设计聚合：approved(绿) + 契约 approved(绿) → green
    expect(byId.get(designId)?.aggregatedStatus).toBe('green');

    // 边：结构边 + 依赖边 + 冲突边
    expect(edges.some((e) => e.relationType === 'requirement_has_feature' && e.source === requirementId && e.target === featureId)).toBe(true);
    expect(edges.some((e) => e.relationType === 'feature_has_task' && e.target === taskAId)).toBe(true);
    expect(edges.some((e) => e.relationType === 'feature_has_design' && e.target === designId)).toBe(true);
    expect(edges.some((e) => e.relationType === 'task_has_changeset' && e.target === changesetId)).toBe(true);
    const dep = edges.find((e) => e.relationType === 'task_depends_on_task' && e.source === taskBId);
    expect(dep?.target).toBe(taskAId);
    expect(dep?.dependencyType).toBe('blocks');
    const conflictEdge = edges.find(
      (e) => e.relationType === 'conflicts_with' &&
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
    const nodes = res.body.nodes as Array<{ id: string; type: string; status: string; aggregatedStatus: string }>;
    const edges = res.body.edges as Array<{ source: string; target: string; relationType: string }>;

    expect(nodes.some((n) => n.id === taskAId && n.type === 'task')).toBe(true);
    expect(nodes.some((n) => n.id === taskBId && n.type === 'task')).toBe(true); // 反向依赖也进图
    expect(nodes.some((n) => n.id === changesetId && n.type === 'changeset')).toBe(true);
    const run = nodes.find((n) => n.type === 'test_run');
    expect(run?.status).toBe('failed');
    expect(run?.aggregatedStatus).toBe('red');
    expect(nodes.some((n) => n.type === 'issue')).toBe(true);
    expect(edges.some((e) => e.relationType === 'task_depends_on_task')).toBe(true);
    expect(edges.some((e) => e.relationType === 'changeset_has_test_run' && e.source === changesetId)).toBe(true);

    // 冲突任务子图：C 的子图里有与 D 的冲突边
    const resC = await request(app).get(`/api/v1/graph/tasks/${taskCId}`).set(DEV_AUTH);
    const conflictEdges = (resC.body.edges as Array<{ relationType: string; target: string }>).filter(
      (e) => e.relationType === 'conflicts_with',
    );
    expect(conflictEdges.some((e) => e.target === taskDId)).toBe(true);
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
