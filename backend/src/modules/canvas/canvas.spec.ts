import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createTestApp, destroyTestApp, DEV_AUTH, seedIds } from '../../test/setup.js';
import { getPool } from '../../database/db.js';
import {
  registerMember,
  createRequirement,
  approveRequirement,
  createFeature,
  createTask,
  type Actor,
} from '../../test/helpers.js';

let app: Express;
let projectId: string;
let reviewer: Actor;
let requirementId: string;
let featureId: string;
let taskId: string;

beforeAll(async () => {
  app = await createTestApp();
  projectId = (await seedIds()).projectId;
  reviewer = await registerMember(app, projectId, 'canvas-reviewer');
  const requirement = await createRequirement(app, projectId, 'canvas-需求');
  requirementId = requirement.id;
  const feature = await createFeature(app, projectId, [requirementId], 'canvas-功能点');
  featureId = feature.id;
  await approveRequirement(app, reviewer, requirementId);
  const task = await createTask(app, projectId, [featureId], {
    title: 'canvas-任务',
    impactAreas: [{ areaType: 'api', areaKey: 'POST:/api/canvas/x', changeType: 'create' }],
  });
  taskId = task.id;
});
afterAll(destroyTestApp);

interface CanvasNode {
  id: string; entityType: string; entityId: string; label: string;
  status: string | null; aggregatedStatus: string;
  position: { x: number; y: number };
}

describe('GET /canvas（自动投影）', () => {
  it('画布为空时从业务对象生成默认径向投影并落库；再次读取不重复生成', async () => {
    const res = await request(app).get('/api/v1/canvas').query({ projectId }).set(DEV_AUTH);
    expect(res.status).toBe(200);
    expect(res.body.canvasViewId).toBeTruthy();
    const nodes = res.body.nodes as CanvasNode[];
    const edges = res.body.edges as Array<{ sourceNodeId: string; targetNodeId: string; relationType: string }>;

    const reqNode = nodes.find((n) => n.entityType === 'requirement' && n.entityId === requirementId);
    const featureNode = nodes.find((n) => n.entityType === 'feature' && n.entityId === featureId);
    const taskNode = nodes.find((n) => n.entityType === 'task' && n.entityId === taskId);
    expect(reqNode).toBeTruthy();
    expect(featureNode).toBeTruthy();
    expect(taskNode).toBeTruthy();
    // 简单径向坐标：功能点环绕需求（半径 320）、任务外圈（半径 640）
    expect(typeof reqNode!.position.x).toBe('number');
    const dxF = featureNode!.position.x - reqNode!.position.x;
    const dyF = featureNode!.position.y - reqNode!.position.y;
    expect(Math.round(Math.hypot(dxF, dyF))).toBe(320);
    const dxT = taskNode!.position.x - reqNode!.position.x;
    const dyT = taskNode!.position.y - reqNode!.position.y;
    expect(Math.abs(Math.hypot(dxT, dyT) - 640)).toBeLessThan(2);
    // 节点带业务状态与聚合状态
    expect(taskNode!.status).toBe('draft');
    expect(taskNode!.aggregatedStatus).toBe('gray');
    expect(taskNode!.label).toBe('canvas-任务');
    // 投影边
    expect(
      edges.some((e) => e.relationType === 'requirement_has_feature' && e.sourceNodeId === reqNode!.id && e.targetNodeId === featureNode!.id),
    ).toBe(true);
    expect(edges.some((e) => e.relationType === 'feature_has_task' && e.targetNodeId === taskNode!.id)).toBe(true);

    // 幂等：第二次读取节点数不变（不重复投影）
    const res2 = await request(app).get('/api/v1/canvas').query({ projectId }).set(DEV_AUTH);
    expect((res2.body.nodes as CanvasNode[]).length).toBe(nodes.length);

    // requirementId 过滤只保留该需求子树
    const filtered = await request(app).get('/api/v1/canvas').query({ projectId, requirementId }).set(DEV_AUTH);
    const filteredIds = (filtered.body.nodes as CanvasNode[]).map((n) => n.entityId);
    expect(filteredIds).toContain(requirementId);
    expect(filteredIds).toContain(featureId);
    expect(filteredIds).toContain(taskId);
  });

  it('首投之后新建的实体在下次读取时增量补投影，旧节点坐标不动（R2 P0-5 回归）', async () => {
    const before = await request(app).get('/api/v1/canvas').query({ projectId }).set(DEV_AUTH);
    const beforeNodes = before.body.nodes as CanvasNode[];

    const requirement = await createRequirement(app, projectId, 'canvas-后建需求');
    const feature = await createFeature(app, projectId, [requirement.id], 'canvas-后建功能点');
    const task = await createTask(app, projectId, [feature.id], {
      title: 'canvas-后建任务',
      impactAreas: [{ areaType: 'api', areaKey: 'POST:/api/canvas/y', changeType: 'create' }],
    });

    const after = await request(app).get('/api/v1/canvas').query({ projectId }).set(DEV_AUTH);
    const nodes = after.body.nodes as CanvasNode[];
    const edges = after.body.edges as Array<{ sourceNodeId: string; targetNodeId: string; relationType: string }>;
    expect(nodes.length).toBe(beforeNodes.length + 3);
    const newReqNode = nodes.find((n) => n.entityId === requirement.id);
    const newFeatureNode = nodes.find((n) => n.entityId === feature.id);
    const newTaskNode = nodes.find((n) => n.entityId === task.id);
    expect(newReqNode).toBeTruthy();
    expect(newFeatureNode).toBeTruthy();
    expect(newTaskNode).toBeTruthy();
    expect(
      edges.some((e) => e.sourceNodeId === newReqNode!.id && e.targetNodeId === newFeatureNode!.id),
    ).toBe(true);
    expect(
      edges.some((e) => e.sourceNodeId === newFeatureNode!.id && e.targetNodeId === newTaskNode!.id),
    ).toBe(true);
    // 增量投影不得改动已有节点的坐标
    const oldTaskBefore = beforeNodes.find((n) => n.entityId === taskId)!;
    const oldTaskAfter = nodes.find((n) => n.entityId === taskId)!;
    expect(oldTaskAfter.position).toEqual(oldTaskBefore.position);
  });
});

describe('画布视图与布局', () => {
  it('POST /canvas/views 201 创建；GET 列表；PATCH layout 更新 layoutType', async () => {
    const created = await request(app).post('/api/v1/canvas/views').set(DEV_AUTH).send({
      projectId, name: '评审视图', viewType: 'requirement', rootEntityType: 'requirement', rootEntityId: requirementId,
    });
    expect(created.status).toBe(201);
    expect(created.body.layoutType).toBe('radial');

    const list = await request(app).get('/api/v1/canvas/views').query({ projectId, pageSize: 50 }).set(DEV_AUTH);
    expect(list.status).toBe(200);
    expect(list.body.items.map((v: { id: string }) => v.id)).toContain(created.body.id);

    const patched = await request(app)
      .patch(`/api/v1/canvas/views/${created.body.id}/layout`)
      .set(DEV_AUTH)
      .send({ layoutType: 'tree' });
    expect(patched.status).toBe(200);
    expect(patched.body.layoutType).toBe('tree');
  });
});

describe('PATCH /canvas/nodes/{id}（位置保存）', () => {
  it('保存 position，canvas.node.moved 只进 outbox、不写 timeline', async () => {
    const canvas = await request(app).get('/api/v1/canvas').query({ projectId }).set(DEV_AUTH);
    const node = (canvas.body.nodes as CanvasNode[]).find((n) => n.entityId === taskId)!;

    const before = (
      await getPool().query(`SELECT count(*)::int AS n FROM event_outbox WHERE event_type = 'canvas.node.moved'`)
    ).rows[0].n;
    const moved = await request(app)
      .patch(`/api/v1/canvas/nodes/${node.id}`)
      .set(DEV_AUTH)
      .send({ x: 111, y: 222 });
    expect(moved.status).toBe(200);
    expect(moved.body.position).toEqual({ x: 111, y: 222 });

    const outbox = (
      await getPool().query(
        `SELECT payload FROM event_outbox WHERE event_type = 'canvas.node.moved' ORDER BY created_at DESC LIMIT 1`,
      )
    ).rows[0];
    const after = (
      await getPool().query(`SELECT count(*)::int AS n FROM event_outbox WHERE event_type = 'canvas.node.moved'`)
    ).rows[0].n;
    expect(after).toBe(before + 1);
    expect(outbox.payload.nodeId).toBe(node.id);
    expect(outbox.payload.position).toEqual({ x: 111, y: 222 });
    expect(outbox.payload.movedBy.displayName).toBeTruthy();
    // 高频事件不写 timeline_events
    const timelineCount = (
      await getPool().query(`SELECT count(*)::int AS n FROM timeline_events WHERE event_type = 'canvas.node.moved'`)
    ).rows[0].n;
    expect(timelineCount).toBe(0);

    // 位置持久化：重新读取画布仍是新位置（last-write-wins）
    const reread = await request(app).get('/api/v1/canvas').query({ projectId }).set(DEV_AUTH);
    const rereadNode = (reread.body.nodes as CanvasNode[]).find((n) => n.id === node.id)!;
    expect(rereadNode.position).toEqual({ x: 111, y: 222 });
  });

  it('节点不存在 → 404；viewer 角色无写权限 → 403', async () => {
    const missing = await request(app)
      .patch('/api/v1/canvas/nodes/00000000-0000-0000-0000-000000000002')
      .set(DEV_AUTH)
      .send({ x: 1, y: 2 });
    expect(missing.status).toBe(404);

    const viewer = await registerMember(app, projectId, 'canvas-viewer', 'viewer');
    const canvas = await request(app).get('/api/v1/canvas').query({ projectId }).set(DEV_AUTH);
    const node = (canvas.body.nodes as CanvasNode[])[0];
    const forbidden = await request(app)
      .patch(`/api/v1/canvas/nodes/${node.id}`)
      .set(viewer.auth)
      .send({ x: 5, y: 5 });
    expect(forbidden.status).toBe(403);
  });
});
