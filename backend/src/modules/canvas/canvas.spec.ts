import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createTestApp, destroyTestApp, DEV_AUTH, seedIds } from '../../test/setup.js';
import { getPool, withTransaction, type Queryable } from '../../database/db.js';
import {
  CANVAS_PROJECTION_VERSION,
  materializeGraphProjection,
  type GraphProjection,
  type ProjectionNode,
} from '../graph/projection.js';
import {
  registerMember,
  prepareFeatureDesignApproved,
  createTask,
  approveTask,
  submitChangeset,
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
  const prepared = await prepareFeatureDesignApproved(app, projectId, reviewer, 'canvas');
  requirementId = prepared.requirement.id;
  featureId = prepared.feature.id;
  const task = await createTask(app, projectId, [featureId], {
    title: 'canvas-任务',
    requirementIds: [requirementId],
    designDocIds: [prepared.design.id],
    contractLinks: [{
      contractBaselineId: prepared.frozenContract.baseline.id,
      relationType: 'implements',
    }],
    impactAreas: [{ areaType: 'api', areaKey: 'POST:/api/canvas/x', changeType: 'create' }],
  });
  taskId = task.id;
  await approveTask(app, reviewer, taskId);
});
afterAll(destroyTestApp);

interface CanvasNode {
  id: string; entityType: string; entityId: string; label: string;
  status: string | null; aggregatedStatus: string;
  position: { x: number; y: number };
  taskId: string | null;
  context: { projectId: string; entityType: string; entityId: string; taskId?: string };
  phase?: string;
  phaseLabel?: string;
  detailTarget?: { entityType: string; entityId: string; taskId?: string };
  metrics?: Array<{ key: string; label: string; value: number; total?: number }>;
  workers?: Array<{ agentId: string | null; name: string; role: string; state: string }>;
  workflow?: {
    designGates?: Array<{
      featureId: string;
      review: { effectiveStatus?: string | null; isCurrent?: boolean };
      designs: number;
      contracts: number;
    }>;
    predecessorReview?: { effectiveStatus?: string | null; isCurrent?: boolean };
  };
}

describe('GET /canvas（自动投影）', () => {
  it('从统一 GraphProjection 增量物化分层画布；再次读取节点和边均幂等', async () => {
    const res = await request(app).get('/api/v1/canvas').query({ projectId }).set(DEV_AUTH);
    expect(res.status).toBe(200);
    expect(res.body.canvasViewId).toBeTruthy();
    expect(res.body.projectionRevision).toEqual(expect.any(Number));
    expect(res.body.pageInfo).toMatchObject({
      total: expect.any(Number),
      returned: expect.any(Number),
      hasMore: false,
      nextLimit: null,
    });
    const nodes = res.body.nodes as CanvasNode[];
    const edges = res.body.edges as Array<{ sourceNodeId: string; targetNodeId: string; relationType: string }>;

    const analysisNode = nodes.find((n) => n.entityType === 'requirement_analysis_phase' && n.entityId === requirementId);
    const designNode = nodes.find((n) => n.entityType === 'requirement_design_phase' && n.entityId === requirementId);
    const splitNode = nodes.find((n) => n.entityType === 'task_split_phase' && n.entityId === requirementId);
    const developmentNode = nodes.find((n) => n.entityType === 'task' && n.entityId === taskId);
    expect(analysisNode).toBeTruthy();
    expect(designNode).toBeTruthy();
    expect(splitNode).toBeTruthy();
    expect(developmentNode).toBeTruthy();
    expect(nodes.some((n) => n.entityType === 'feature' || n.entityType === 'development_phase')).toBe(false);
    expect(nodes.some((n) => n.entityType === 'verification_phase' || n.entityType === 'acceptance_phase')).toBe(false);
    // 功能点保留为结构化事实；真实开发任务领取后才成为分支节点。
    expect(typeof analysisNode!.position.x).toBe('number');
    expect(analysisNode?.phaseLabel).toBe('需求分析');
    expect(designNode?.phaseLabel).toBe('需求设计');
    expect(splitNode?.phaseLabel).toBe('任务拆分');
    expect(designNode?.workflow?.designGates).toEqual([
      expect.objectContaining({
        featureId,
        featureTitle: 'canvas-功能点',
        designs: 1,
        contracts: 1,
        status: 'ready',
        review: expect.objectContaining({ rounds: 0, effectiveStatus: null, isCurrent: false }),
      }),
    ]);
    expect(designNode!.position.x - analysisNode!.position.x).toBe(330);
    expect(splitNode!.position.x - designNode!.position.x).toBe(330);
    expect(developmentNode!.position.x - splitNode!.position.x).toBe(330);
    expect(developmentNode!.position.y).toBe(analysisNode!.position.y);
    expect(developmentNode).toMatchObject({
      status: 'ready',
      aggregatedStatus: 'yellow',
      label: 'canvas-任务',
      taskId,
      phase: 'development',
      phaseLabel: '代码编写',
      detailTarget: { entityType: 'task', entityId: taskId, taskId },
      context: { projectId, entityType: 'task', entityId: taskId, taskId },
    });
    expect(developmentNode!.metrics).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'changesets', value: 0 }),
    ]));
    expect(nodes.some((node) => node.entityType === 'impact_area')).toBe(false);
    // 只保留清晰的主流程边，不把功能点和证据逐条铺成节点。
    expect(
      edges.some((e) => e.relationType === 'workflow_next' && e.sourceNodeId === analysisNode!.id && e.targetNodeId === designNode!.id),
    ).toBe(true);
    expect(edges.some((e) => e.relationType === 'workflow_next' && e.sourceNodeId === designNode!.id && e.targetNodeId === splitNode!.id)).toBe(true);
    expect(edges.some((e) => e.relationType === 'workflow_next' && e.sourceNodeId === splitNode!.id && e.targetNodeId === developmentNode!.id)).toBe(true);

    // 幂等：第二次读取节点、边和物化表行数均不变。
    const res2 = await request(app).get('/api/v1/canvas').query({ projectId }).set(DEV_AUTH);
    expect((res2.body.nodes as CanvasNode[]).length).toBe(nodes.length);
    expect(res2.body.edges).toHaveLength(edges.length);
    const counts = await getPool().query(
      `SELECT
         (SELECT count(*)::int FROM canvas_nodes WHERE canvas_view_id = $1) AS nodes,
         (SELECT count(*)::int FROM canvas_edges WHERE canvas_view_id = $1) AS edges`,
      [res.body.canvasViewId],
    );
    expect(counts.rows[0]).toEqual({ nodes: nodes.length, edges: edges.length });

    // requirementId 使用独立 requirement view，同一业务实体拥有独立 node id/坐标空间。
    const filtered = await request(app).get('/api/v1/canvas').query({ projectId, requirementId }).set(DEV_AUTH);
    expect(filtered.body.canvasViewId).not.toBe(res.body.canvasViewId);
    const filteredIds = (filtered.body.nodes as CanvasNode[]).map((n) => n.entityId);
    expect(filteredIds).toContain(requirementId);
    expect(filteredIds).toContain(taskId);
    const filteredDevelopment = (filtered.body.nodes as CanvasNode[]).find(
      (node) => node.entityType === 'task' && node.entityId === taskId,
    )!;
    expect(filteredDevelopment.detailTarget).toMatchObject({ entityType: 'task', entityId: taskId, taskId });
    expect(filteredDevelopment.id).not.toBe(developmentNode!.id);
  });

  it('布局语义版本变化会重算持久化视图、清除旧列坐标，且不伪造业务图 revision', async () => {
    const before = await request(app)
      .get('/api/v1/canvas')
      .query({ projectId, requirementId })
      .set(DEV_AUTH);
    expect(before.status).toBe(200);
    const taskNode = (before.body.nodes as CanvasNode[]).find(
      (node) => node.entityType === 'task' && node.entityId === taskId,
    )!;
    expect(taskNode).toBeTruthy();

    await getPool().query(
      `UPDATE canvas_nodes
          SET x = 9999, y = 8888,
              projection_data = jsonb_set(projection_data, '{workers}', $2::jsonb)
        WHERE id = $1`,
      [
        taskNode.id,
        JSON.stringify([{ agentId: null, name: '陈旧缓存', role: 'analyst', state: 'idle' }]),
      ],
    );
    await getPool().query(
      `UPDATE canvas_views SET projection_version = 0 WHERE id = $1`,
      [before.body.canvasViewId],
    );

    const refreshed = await request(app)
      .get('/api/v1/canvas')
      .query({ projectId, requirementId })
      .set(DEV_AUTH);
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.projectionRevision).toBe(before.body.projectionRevision);
    const refreshedTask = (refreshed.body.nodes as CanvasNode[]).find(
      (node) => node.entityType === 'task' && node.entityId === taskId,
    )!;
    expect(refreshedTask.position).toEqual(taskNode.position);
    expect(refreshedTask.workers).toEqual([
      { agentId: null, name: '待领取', role: 'dev', state: 'idle' },
    ]);
    const view = (
      await getPool().query(
        `SELECT projection_version FROM canvas_views WHERE id = $1`,
        [before.body.canvasViewId],
      )
    ).rows[0];
    expect(Number(view.projection_version)).toBe(CANVAS_PROJECTION_VERSION);
  });

  it('首投之后新建的实体在下次读取时增量补投影，旧节点坐标不动（R2 P0-5 回归）', async () => {
    const before = await request(app).get('/api/v1/canvas').query({ projectId }).set(DEV_AUTH);
    const beforeNodes = before.body.nodes as CanvasNode[];

    const prepared = await prepareFeatureDesignApproved(app, projectId, reviewer, 'canvas-后建');
    const { requirement, feature, design, frozenContract } = prepared;
    const task = await createTask(app, projectId, [feature.id], {
      title: 'canvas-后建任务',
      requirementIds: [requirement.id],
      designDocIds: [design.id],
      contractLinks: [{ contractBaselineId: frozenContract.baseline.id, relationType: 'implements' }],
      impactAreas: [{ areaType: 'api', areaKey: 'POST:/api/canvas/y', changeType: 'create' }],
    });

    const after = await request(app).get('/api/v1/canvas').query({ projectId }).set(DEV_AUTH);
    expect(after.body.projectionRevision).toBeGreaterThan(before.body.projectionRevision);
    const nodes = after.body.nodes as CanvasNode[];
    const edges = after.body.edges as Array<{ sourceNodeId: string; targetNodeId: string; relationType: string }>;
    // 新需求已完成设计但任务拆分首轮未批准：只派生分析/设计/拆分，共 3 个节点。
    expect(nodes.length).toBe(beforeNodes.length + 3);
    const newAnalysisNode = nodes.find((n) => n.entityType === 'requirement_analysis_phase' && n.entityId === requirement.id);
    const newSplitNode = nodes.find((n) => n.entityType === 'task_split_phase' && n.entityId === requirement.id);
    const newDevelopmentNode = nodes.find((n) => n.entityType === 'task' && n.entityId === task.id);
    expect(newAnalysisNode).toBeTruthy();
    expect(newSplitNode).toBeTruthy();
    expect(newDevelopmentNode).toBeUndefined();
    expect(nodes.some((node) => node.entityType === 'feature' && node.entityId === feature.id)).toBe(false);
    expect(edges.some((e) => e.sourceNodeId === newSplitNode!.id && e.relationType === 'workflow_next')).toBe(false);

    await approveTask(app, reviewer, task.id);
    const released = await request(app).get('/api/v1/canvas').query({ projectId }).set(DEV_AUTH);
    const releasedNodes = released.body.nodes as CanvasNode[];
    const releasedEdges = released.body.edges as Array<{
      sourceNodeId: string; targetNodeId: string; relationType: string;
    }>;
    const releasedTask = releasedNodes.find((node) => node.entityType === 'task' && node.entityId === task.id);
    expect(releasedNodes.length).toBe(beforeNodes.length + 4);
    expect(releasedTask).toMatchObject({
      taskId: task.id,
      detailTarget: { entityType: 'task', entityId: task.id, taskId: task.id },
    });
    expect(releasedEdges.some((edge) => (
      edge.sourceNodeId === newSplitNode!.id
      && edge.targetNodeId === releasedTask!.id
      && edge.relationType === 'workflow_next'
    ))).toBe(true);
    // 新需求追加在后方时，已有分支的自动坐标保持稳定。
    const oldDevelopmentBefore = beforeNodes.find(
      (n) => n.entityType === 'task' && n.entityId === taskId,
    )!;
    const oldDevelopmentAfter = releasedNodes.find(
      (n) => n.entityType === 'task' && n.entityId === taskId,
    )!;
    expect(oldDevelopmentAfter.position).toEqual(oldDevelopmentBefore.position);
  });

  it('新视图将多个任务及其开发/测试/验收排成同行分支，并让需求阶段垂直居中', async () => {
    const rootId = randomUUID();
    const taskIds = [randomUUID(), randomUUID()];
    const makeNode = (type: string, id: string, sortKey: string): ProjectionNode => ({
      id,
      type,
      label: `${type}-${id}`,
      status: 'draft',
      aggregatedStatus: 'gray',
      taskId: null,
      context: { projectId, entityType: type, entityId: id },
      sortKey,
      data: { id, status: 'draft' },
    });
    const requirementStages = ['requirement_analysis_phase', 'requirement_design_phase', 'task_split_phase'];
    const nodes: ProjectionNode[] = requirementStages.map((type, index) => makeNode(type, rootId, `0${index + 1}:root`));
    const edges: GraphProjection['edges'] = [
      {
        id: 'analysis-design', sourceType: requirementStages[0], source: rootId,
        targetType: requirementStages[1], target: rootId, relationType: 'workflow_next',
      },
      {
        id: 'design-split', sourceType: requirementStages[1], source: rootId,
        targetType: requirementStages[2], target: rootId, relationType: 'workflow_next',
      },
    ];
    for (const [index, taskId] of taskIds.entries()) {
      const branch = ['task', 'verification_phase', 'acceptance_phase'];
      for (const [stageIndex, type] of branch.entries()) {
        nodes.push(makeNode(type, taskId, `0${stageIndex + 4}:${index}:${taskId}`));
      }
      edges.push({
        id: `root-${taskId}`,
        sourceType: 'task_split_phase', source: rootId,
        targetType: 'task', target: taskId,
        relationType: 'workflow_next',
      });
      for (let stageIndex = 0; stageIndex < branch.length - 1; stageIndex += 1) {
        edges.push({
          id: `${taskId}-${stageIndex}`,
          sourceType: branch[stageIndex], source: taskId,
          targetType: branch[stageIndex + 1], target: taskId,
          relationType: 'workflow_next',
        });
      }
    }
    const projection: GraphProjection = { projectId, nodes, edges };
    const viewId = (
      await getPool().query(
        `INSERT INTO canvas_views (project_id, name, view_type, layout_type)
         VALUES ($1, $2, 'workflow-layout-test', 'layered') RETURNING id`,
        [projectId, `workflow-layout-${randomUUID()}`],
      )
    ).rows[0].id as string;
    await materializeGraphProjection(getPool(), projectId, viewId, projection, {
      revision: await graphRevision(),
      projectionVersion: CANVAS_PROJECTION_VERSION,
      projectProjection: projection,
    });
    const rows = (
      await getPool().query(
        `SELECT entity_type, entity_id, x::float8 AS x, y::float8 AS y
           FROM canvas_nodes WHERE canvas_view_id = $1`,
        [viewId],
      )
    ).rows as Array<{ entity_type: string; entity_id: string; x: number; y: number }>;
    const position = (type: string, id: string) => rows.find((row) => row.entity_type === type && row.entity_id === id)!;
    expect(position('requirement_analysis_phase', rootId)).toMatchObject({ x: 450, y: 248 });
    expect(position('requirement_design_phase', rootId)).toMatchObject({ x: 780, y: 248 });
    expect(position('task_split_phase', rootId)).toMatchObject({ x: 1110, y: 248 });
    for (const [index, taskId] of taskIds.entries()) {
      const expectedY = 100 + index * 296;
      expect(position('task', taskId)).toMatchObject({ x: 1440, y: expectedY });
      expect(position('verification_phase', taskId)).toMatchObject({ x: 1770, y: expectedY });
      expect(position('acceptance_phase', taskId)).toMatchObject({ x: 2100, y: expectedY });
    }
  });

  it('项目视图在交叉任务归属产生相同中点时分离需求阶段节点', async () => {
    const requirementIds = [randomUUID(), randomUUID()];
    const taskIds = [randomUUID(), randomUUID(), randomUUID()];
    const makeNode = (type: string, id: string, sortKey: string): ProjectionNode => ({
      id,
      type,
      label: `${type}-${id}`,
      status: 'draft',
      aggregatedStatus: 'gray',
      taskId: null,
      context: { projectId, entityType: type, entityId: id },
      sortKey,
      data: { id, status: 'draft' },
    });
    const nodes: ProjectionNode[] = requirementIds.flatMap((id, index) => (
      ['requirement_analysis_phase', 'requirement_design_phase', 'task_split_phase']
        .map((type, stageIndex) => makeNode(type, id, `0${stageIndex + 1}:${index}:${id}`))
    ));
    const edges: GraphProjection['edges'] = [];
    for (const [index, taskId] of taskIds.entries()) {
      nodes.push(makeNode('task', taskId, `04:${index}:${taskId}`));
    }
    // R1 owns lanes A/C and R2 owns lane B, so both ideal root positions are y=396.
    for (const [requirementId, ownedTasks] of [
      [requirementIds[0], [taskIds[0], taskIds[2]]],
      [requirementIds[1], [taskIds[1]]],
    ] as const) {
      for (const taskId of ownedTasks) {
        edges.push({
          id: `${requirementId}-${taskId}`,
          sourceType: 'task_split_phase', source: requirementId,
          targetType: 'task', target: taskId,
          relationType: 'workflow_next',
        });
      }
    }
    const projection: GraphProjection = { projectId, nodes, edges };
    const viewId = (
      await getPool().query(
        `INSERT INTO canvas_views (project_id, name, view_type, layout_type)
         VALUES ($1, $2, 'workflow-root-overlap-test', 'layered') RETURNING id`,
        [projectId, `workflow-root-overlap-${randomUUID()}`],
      )
    ).rows[0].id as string;
    await materializeGraphProjection(getPool(), projectId, viewId, projection, {
      revision: await graphRevision(),
      projectionVersion: CANVAS_PROJECTION_VERSION,
      projectProjection: projection,
    });
    const roots = (
      await getPool().query(
        `SELECT entity_id, y::float8 AS y
           FROM canvas_nodes
          WHERE canvas_view_id = $1 AND entity_type = 'requirement_analysis_phase'
          ORDER BY y`,
        [viewId],
      )
    ).rows as Array<{ entity_id: string; y: number }>;

    expect(roots).toHaveLength(2);
    expect(roots[1].y - roots[0].y).toBeGreaterThanOrEqual(296);
    expect((roots[0].y + roots[1].y) / 2).toBe(396);
    expect(roots.map((root) => root.y)).toEqual([248, 544]);
  });

  it('未批准的新增任务不会派生或重排泳道，人工拖拽后仍保留坐标', async () => {
    const first = await request(app)
      .get('/api/v1/canvas')
      .query({ projectId, requirementId })
      .set(DEV_AUTH);
    expect(first.status).toBe(200);
    const firstRoot = (first.body.nodes as CanvasNode[]).find(
      (node) => node.entityType === 'requirement_analysis_phase' && node.entityId === requirementId,
    )!;
    expect(firstRoot.position.y).toBe(100);

    const secondTask = await createTask(app, projectId, [featureId], { title: 'canvas-动态泳道-B' });
    const expanded = await request(app)
      .get('/api/v1/canvas')
      .query({ projectId, requirementId })
      .set(DEV_AUTH);
    const expandedNodes = expanded.body.nodes as CanvasNode[];
    const expandedRoot = expandedNodes.find((node) => node.id === firstRoot.id)!;
    expect(expandedRoot.position.y).toBe(100);
    expect(expandedNodes.some((node) => node.entityId === secondTask.id)).toBe(false);
    const existingStages = expandedNodes.filter((node) => node.entityId === taskId);
    expect(new Set(existingStages.map((node) => node.position.y))).toEqual(new Set([100]));

    const moved = await request(app)
      .patch(`/api/v1/canvas/nodes/${expandedRoot.id}`)
      .set(DEV_AUTH)
      .send({ x: 777, y: 555 });
    expect(moved.status).toBe(200);
    await createTask(app, projectId, [featureId], { title: 'canvas-动态泳道-C' });
    const locked = await request(app)
      .get('/api/v1/canvas')
      .query({ projectId, requirementId })
      .set(DEV_AUTH);
    expect((locked.body.nodes as CanvasNode[]).find((node) => node.id === expandedRoot.id)?.position).toEqual({
      x: 777,
      y: 555,
    });
  });
});

async function graphRevision(): Promise<number> {
  const row = (
    await getPool().query(`SELECT revision FROM project_graph_revisions WHERE project_id = $1`, [projectId])
  ).rows[0];
  return Number(row.revision);
}

describe('图谱 revision 失效边界', () => {
  it('正式 API 的实体、关系和交付证据写入均推进项目 revision', async () => {
    let revision = await graphRevision();
    const prepared = await prepareFeatureDesignApproved(app, projectId, reviewer, 'revision');
    expect(await graphRevision()).toBeGreaterThan(revision); // 实体、关系、版本和阶段评审均推进 revision

    revision = await graphRevision();
    const task = await createTask(app, projectId, [prepared.feature.id], {
      title: 'revision-任务',
      requirementIds: [prepared.requirement.id],
      designDocIds: [prepared.design.id],
      contractLinks: [{
        contractBaselineId: prepared.frozenContract.baseline.id,
        relationType: 'implements',
      }],
    });
    expect(await graphRevision()).toBeGreaterThan(revision); // 同事务包含 feature_tasks / impact_areas

    revision = await graphRevision();
    await approveTask(app, reviewer, task.id);
    expect(await graphRevision()).toBeGreaterThan(revision); // task review round + reviews

    const claimed = await request(app).post(`/api/v1/tasks/${task.id}/claim`).set(DEV_AUTH).send({});
    expect(claimed.status).toBe(200);
    const started = await request(app).post(`/api/v1/tasks/${task.id}/start`).set(DEV_AUTH);
    expect(started.status).toBe(200);
    revision = await graphRevision();
    const changeset = await submitChangeset(app, task.id, claimed.body.contextSnapshotId);
    expect(changeset.id).toBeTruthy();
    expect(await graphRevision()).toBeGreaterThan(revision);

    revision = await graphRevision();
    const issue = await request(app).post('/api/v1/issues').set(DEV_AUTH).send({
      projectId,
      title: 'revision-Issue',
      severity: 'medium',
      sourceType: 'manual',
      links: [{ targetType: 'task', targetId: task.id, relationType: 'relates_to' }],
    });
    expect(issue.status).toBe(201);
    expect(await graphRevision()).toBeGreaterThan(revision); // issues + issue_links
  });

  it('工作占用与任务租约的领取/释放/过期会刷新真实工位', async () => {
    const principal = (
      await getPool().query(
        `SELECT account.id AS account_id, api_key.id AS api_key_id
         FROM accounts account JOIN api_keys api_key ON api_key.account_id = account.id
         WHERE account.display_name = 'demo-owner' AND api_key.name = 'dev-key'`,
      )
    ).rows[0];
    const agent = (
      await getPool().query(
        `INSERT INTO agent_identities (account_id, api_key_id, name, role, created_by_account_id)
         VALUES ($1,$2,'canvas-active-worker','analyst',$1) RETURNING id, name`,
        [principal.account_id, principal.api_key_id],
      )
    ).rows[0];

    const beforeAssignment = await graphRevision();
    const assignment = (
      await getPool().query(
        `INSERT INTO work_assignments
           (project_id, work_type, work_key, target_type, target_id,
            account_id, api_key_id, agent_id, expires_at)
         VALUES ($1,'analysis',$2,'requirement',$3,$4,$5,$6,now() + interval '10 minutes')
         RETURNING id`,
        [
          projectId, `analysis:${requirementId}:canvas-test`, requirementId,
          principal.account_id, principal.api_key_id, agent.id,
        ],
      )
    ).rows[0];
    expect(await graphRevision()).toBeGreaterThan(beforeAssignment);

    const claimedAssignmentCanvas = await request(app).get('/api/v1/canvas').query({ projectId }).set(DEV_AUTH);
    const claimedRequirement = (claimedAssignmentCanvas.body.nodes as CanvasNode[]).find(
      (node) => node.entityType === 'requirement_analysis_phase' && node.entityId === requirementId,
    )!;
    expect(claimedRequirement.workers).toEqual([
      { agentId: agent.id, name: agent.name, role: 'analyst', state: 'busy' },
    ]);
    expect(JSON.stringify(claimedRequirement.workers)).not.toContain(principal.account_id);
    expect(JSON.stringify(claimedRequirement.workers)).not.toContain(principal.api_key_id);

    const beforeAssignmentRelease = await graphRevision();
    await getPool().query(
      `UPDATE work_assignments SET status = 'released', updated_at = now() WHERE id = $1`,
      [assignment.id],
    );
    expect(await graphRevision()).toBeGreaterThan(beforeAssignmentRelease);
    const releasedAssignmentCanvas = await request(app).get('/api/v1/canvas').query({ projectId }).set(DEV_AUTH);
    const releasedRequirement = (releasedAssignmentCanvas.body.nodes as CanvasNode[]).find(
      (node) => node.entityType === 'requirement_analysis_phase' && node.entityId === requirementId,
    )!;
    expect(releasedRequirement.workers).toEqual([
      { agentId: null, name: '已完成', role: 'analyst', state: 'celebrate' },
    ]);

    const expiringAssignment = (
      await getPool().query(
        `INSERT INTO work_assignments
           (project_id, work_type, work_key, target_type, target_id,
            account_id, api_key_id, agent_id, expires_at)
         VALUES ($1,'analysis',$2,'requirement',$3,$4,$5,$6,now() + interval '10 minutes')
         RETURNING id`,
        [
          projectId, `analysis:${requirementId}:canvas-expiry`, requirementId,
          principal.account_id, principal.api_key_id, agent.id,
        ],
      )
    ).rows[0];
    const beforeAssignmentExpiry = await graphRevision();
    await getPool().query(
      `UPDATE work_assignments SET status = 'expired', expires_at = now() - interval '1 second', updated_at = now()
       WHERE id = $1`,
      [expiringAssignment.id],
    );
    expect(await graphRevision()).toBeGreaterThan(beforeAssignmentExpiry);

    const beforeLease = await graphRevision();
    const lease = (
      await getPool().query(
        `INSERT INTO task_leases (task_id, account_id, api_key_id, agent_id, expires_at)
         VALUES ($1,$2,$3,$4,now() + interval '10 minutes') RETURNING id`,
        [taskId, principal.account_id, principal.api_key_id, agent.id],
      )
    ).rows[0];
    expect(await graphRevision()).toBeGreaterThan(beforeLease);
    const claimedLeaseCanvas = await request(app).get('/api/v1/canvas').query({ projectId }).set(DEV_AUTH);
    const claimedDevelopment = (claimedLeaseCanvas.body.nodes as CanvasNode[]).find(
      (node) => node.entityType === 'task' && node.entityId === taskId,
    )!;
    expect(claimedDevelopment.workers).toEqual([
      { agentId: agent.id, name: agent.name, role: 'dev', state: 'busy' },
    ]);

    const beforeLeaseRelease = await graphRevision();
    await getPool().query(
      `UPDATE task_leases SET status = 'released' WHERE id = $1`,
      [lease.id],
    );
    expect(await graphRevision()).toBeGreaterThan(beforeLeaseRelease);
    const releasedLeaseCanvas = await request(app).get('/api/v1/canvas').query({ projectId }).set(DEV_AUTH);
    const releasedDevelopment = (releasedLeaseCanvas.body.nodes as CanvasNode[]).find(
      (node) => node.entityType === 'task' && node.entityId === taskId,
    )!;
    expect(releasedDevelopment.workers).toEqual([
      { agentId: null, name: '待领取', role: 'dev', state: 'error' },
    ]);

    const expiringLease = (
      await getPool().query(
        `INSERT INTO task_leases (task_id, account_id, api_key_id, agent_id, expires_at)
         VALUES ($1,$2,$3,$4,now() + interval '10 minutes') RETURNING id`,
        [taskId, principal.account_id, principal.api_key_id, agent.id],
      )
    ).rows[0];
    const beforeLeaseExpiry = await graphRevision();
    await getPool().query(
      `UPDATE task_leases SET status = 'expired', expires_at = now() - interval '1 second' WHERE id = $1`,
      [expiringLease.id],
    );
    expect(await graphRevision()).toBeGreaterThan(beforeLeaseExpiry);
  });

  it('focus 不能把同项目但不属于需求子图的实体带入当前 view', async () => {
    const unrelated = (
      await getPool().query(
        `SELECT id FROM requirements WHERE project_id = $1 AND id <> $2 AND deleted_at IS NULL
         ORDER BY created_at DESC LIMIT 1`,
        [projectId, requirementId],
      )
    ).rows[0];
    expect(unrelated).toBeTruthy();
    const response = await request(app)
      .get('/api/v1/canvas')
      .query({
        projectId,
        requirementId,
        nodeLimit: 10,
        focusEntityType: 'requirement',
        focusEntityId: unrelated.id,
      })
      .set(DEV_AUTH);
    expect(response.status).toBe(400);
    expect(response.body.code).toBe('VALIDATION_ERROR');
  });

  it('事实 Requirement focus 映射到六阶段需求分析节点', async () => {
    const response = await request(app)
      .get('/api/v1/canvas')
      .query({
        projectId,
        nodeLimit: 1,
        focusEntityType: 'requirement',
        focusEntityId: requirementId,
      })
      .set(DEV_AUTH);
    expect(response.status).toBe(200);
    expect(response.body.nodes).toContainEqual(expect.objectContaining({
      entityType: 'requirement_analysis_phase',
      entityId: requirementId,
    }));
  });
});

function scaleProjection(size: number): GraphProjection {
  const nodes: ProjectionNode[] = Array.from({ length: size }, (_, index) => {
    const id = randomUUID();
    return {
      id,
      type: 'task',
      label: `scale-task-${index}`,
      status: 'draft',
      aggregatedStatus: 'gray',
      taskId: id,
      context: { projectId, entityType: 'task', entityId: id, taskId: id, taskIds: [id] },
      sortKey: `${String(index).padStart(6, '0')}:${id}`,
      data: { id, title: `scale-task-${index}`, status: 'draft', seq: index + 1, priority: 'medium' },
    };
  });
  return {
    projectId,
    nodes,
    edges: nodes.slice(1).map((node, index) => ({
      id: `scale-edge-${index}`,
      source: nodes[index].id,
      sourceType: 'task',
      target: node.id,
      targetType: 'task',
      relationType: 'task_depends_on_task',
      dependencyType: 'blocks',
    })),
  };
}

let scaleViewId: string;
let largeProjection: GraphProjection;

describe('2k 规模画布', () => {
  it('冷物化 SQL 数量为常数，热 GET 有界且 focus 命中窗口外节点', async () => {
    largeProjection = scaleProjection(2_000);
    scaleViewId = (
      await getPool().query(
        `INSERT INTO canvas_views (project_id, name, view_type, layout_type)
         VALUES ($1, 'scale-2k', 'scale', 'layered') RETURNING id`,
        [projectId],
      )
    ).rows[0].id;
    const revision = await graphRevision();
    let materializationQueries = 0;
    await withTransaction(async (client) => {
      const countingDb = {
        query: (...args: Parameters<typeof client.query>) => {
          materializationQueries += 1;
          return client.query(...args);
        },
      } as unknown as Queryable;
      await materializeGraphProjection(countingDb, projectId, scaleViewId, largeProjection, {
        revision,
        projectionVersion: CANVAS_PROJECTION_VERSION,
        projectProjection: largeProjection,
      });
    });
    expect(materializationQueries).toBe(5);
    const counts = (
      await getPool().query(
        `SELECT
           (SELECT count(*)::int FROM canvas_nodes WHERE canvas_view_id = $1) AS nodes,
           (SELECT count(*)::int FROM canvas_edges WHERE canvas_view_id = $1) AS edges`,
        [scaleViewId],
      )
    ).rows[0];
    expect(counts).toEqual({ nodes: 2_000, edges: 1_999 });

    const querySpy = vi.spyOn(pg.Client.prototype, 'query');
    const firstPage = await request(app)
      .get('/api/v1/canvas')
      .query({ projectId, canvasViewId: scaleViewId })
      .set(DEV_AUTH);
    const hotSql = querySpy.mock.calls.map((call) => {
      const statement = call[0] as string | { text?: string };
      return typeof statement === 'string' ? statement : statement.text ?? '';
    });
    querySpy.mockRestore();
    expect(firstPage.status).toBe(200);
    expect(firstPage.body.nodes).toHaveLength(300);
    expect(firstPage.body.pageInfo).toEqual({ total: 2_000, returned: 300, hasMore: true, nextLimit: 600 });
    expect(hotSql.length).toBeLessThanOrEqual(12);
    expect(hotSql.some((sql) => /FROM\s+(requirements|features|tasks|issues|changesets)\b/i.test(sql))).toBe(false);
    expect(hotSql.some((sql) => /INSERT INTO canvas_nodes|jsonb_to_recordset/i.test(sql))).toBe(false);

    const focusedNode = largeProjection.nodes.at(-1)!;
    const focused = await request(app)
      .get('/api/v1/canvas')
      .query({
        projectId,
        canvasViewId: scaleViewId,
        nodeLimit: 50,
        focusEntityType: focusedNode.type,
        focusEntityId: focusedNode.id,
      })
      .set(DEV_AUTH);
    expect(focused.status).toBe(200);
    expect(focused.body.nodes.length).toBeLessThanOrEqual(50);
    expect(focused.body.nodes.some((node: CanvasNode) => node.entityId === focusedNode.id)).toBe(true);
    expect(
      focused.body.nodes.some((node: CanvasNode) => node.entityId === largeProjection.nodes.at(-2)!.id),
    ).toBe(true);

    const maximum = await request(app)
      .get('/api/v1/canvas')
      .query({ projectId, canvasViewId: scaleViewId, nodeLimit: 2_000 })
      .set(DEV_AUTH);
    expect(maximum.status).toBe(200);
    expect(maximum.body.nodes).toHaveLength(2_000);
    const tooLarge = await request(app)
      .get('/api/v1/canvas')
      .query({ projectId, canvasViewId: scaleViewId, nodeLimit: 2_001 })
      .set(DEV_AUTH);
    expect(tooLarge.status).toBe(400);
  }, 20_000);

  it('重新物化保留坐标并批量清理陈旧节点/边，批量布局整批原子提交', async () => {
    const firstNodeId = (
      await getPool().query(
        `SELECT id FROM canvas_nodes WHERE canvas_view_id = $1 AND entity_id = $2`,
        [scaleViewId, largeProjection.nodes[0].id],
      )
    ).rows[0].id;
    await getPool().query(
      `UPDATE canvas_nodes SET x = 987, y = 654, position_locked = true WHERE id = $1`,
      [firstNodeId],
    );
    const reduced: GraphProjection = {
      projectId,
      nodes: largeProjection.nodes.slice(0, 1_500),
      edges: largeProjection.edges.slice(0, 1_499),
    };
    let materializationQueries = 0;
    await withTransaction(async (client) => {
      const countingDb = {
        query: (...args: Parameters<typeof client.query>) => {
          materializationQueries += 1;
          return client.query(...args);
        },
      } as unknown as Queryable;
      await materializeGraphProjection(countingDb, projectId, scaleViewId, reduced, {
        revision: await graphRevision(),
        projectionVersion: CANVAS_PROJECTION_VERSION,
        projectProjection: reduced,
      });
    });
    expect(materializationQueries).toBe(5);
    const state = (
      await getPool().query(
        `SELECT
           (SELECT count(*)::int FROM canvas_nodes WHERE canvas_view_id = $1) AS nodes,
           (SELECT count(*)::int FROM canvas_edges WHERE canvas_view_id = $1) AS edges,
           (SELECT jsonb_build_object('x', x, 'y', y) FROM canvas_nodes WHERE id = $2) AS position`,
        [scaleViewId, firstNodeId],
      )
    ).rows[0];
    expect(state).toEqual({ nodes: 1_500, edges: 1_499, position: { x: 987, y: 654 } });

    const layoutNodes = (
      await getPool().query(
        `SELECT id FROM canvas_nodes WHERE canvas_view_id = $1 ORDER BY projection_sort_key LIMIT 2`,
        [scaleViewId],
      )
    ).rows as Array<{ id: string }>;
    const moved = await request(app)
      .patch(`/api/v1/canvas/views/${scaleViewId}/layout`)
      .set(DEV_AUTH)
      .send({
        layoutType: 'tree',
        nodes: [
          { nodeId: layoutNodes[0].id, x: 11, y: 22 },
          { nodeId: layoutNodes[1].id, x: 33, y: 44 },
        ],
      });
    expect(moved.status).toBe(200);
    const movedRows = (
      await getPool().query(
        `SELECT id, x::int, y::int, position_locked FROM canvas_nodes WHERE id = ANY($1::uuid[]) ORDER BY id`, [
        layoutNodes.map((node) => node.id),
      ])
    ).rows;
    expect(new Set(movedRows.map((row) => `${row.x}:${row.y}`))).toEqual(new Set(['11:22', '33:44']));
    expect(movedRows.every((row) => row.position_locked === true)).toBe(true);

    const beforeRollback = movedRows.find((row) => row.id === layoutNodes[0].id)!;
    const rejected = await request(app)
      .patch(`/api/v1/canvas/views/${scaleViewId}/layout`)
      .set(DEV_AUTH)
      .send({
        layoutType: 'radial',
        nodes: [
          { nodeId: layoutNodes[0].id, x: 999, y: 999 },
          { nodeId: randomUUID(), x: 1, y: 1 },
        ],
      });
    expect(rejected.status).toBe(404);
    const afterRollback = (
      await getPool().query(`SELECT x::int, y::int FROM canvas_nodes WHERE id = $1`, [layoutNodes[0].id])
    ).rows[0];
    expect(afterRollback).toEqual({ x: beforeRollback.x, y: beforeRollback.y });
    const view = (await getPool().query(`SELECT layout_type FROM canvas_views WHERE id = $1`, [scaleViewId])).rows[0];
    expect(view.layout_type).toBe('tree');
  }, 20_000);
});

describe('画布视图与布局', () => {
  it('两个 view 独立物化节点/边/坐标，layout 不能写入另一 view 的节点', async () => {
    const first = await request(app).post('/api/v1/canvas/views').set(DEV_AUTH).send({
      projectId, name: '评审视图 A', viewType: 'requirement', rootEntityType: 'requirement', rootEntityId: requirementId,
    });
    const second = await request(app).post('/api/v1/canvas/views').set(DEV_AUTH).send({
      projectId, name: '评审视图 B', viewType: 'requirement', rootEntityType: 'requirement', rootEntityId: requirementId,
    });
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(first.body.layoutType).toBe('radial');

    const list = await request(app).get('/api/v1/canvas/views').query({ projectId, pageSize: 50 }).set(DEV_AUTH);
    expect(list.status).toBe(200);
    expect(list.body.items.map((v: { id: string }) => v.id)).toEqual(
      expect.arrayContaining([first.body.id, second.body.id]),
    );

    const canvasA = await request(app)
      .get('/api/v1/canvas')
      .query({ projectId, canvasViewId: first.body.id })
      .set(DEV_AUTH);
    const canvasB = await request(app)
      .get('/api/v1/canvas')
      .query({ projectId, canvasViewId: second.body.id })
      .set(DEV_AUTH);
    expect(canvasA.status).toBe(200);
    expect(canvasB.status).toBe(200);
    const developmentA = (canvasA.body.nodes as CanvasNode[]).find(
      (node) => node.entityType === 'task' && node.entityId === taskId,
    )!;
    const developmentB = (canvasB.body.nodes as CanvasNode[]).find(
      (node) => node.entityType === 'task' && node.entityId === taskId,
    )!;
    expect(developmentA.id).not.toBe(developmentB.id);
    expect(canvasA.body.edges.every((edge: { canvasViewId: string }) => edge.canvasViewId === first.body.id)).toBe(true);
    expect(canvasB.body.edges.every((edge: { canvasViewId: string }) => edge.canvasViewId === second.body.id)).toBe(true);

    const moved = await request(app)
      .patch(`/api/v1/canvas/nodes/${developmentA.id}`)
      .set(DEV_AUTH)
      .send({ x: 901, y: 902 });
    expect(moved.status).toBe(200);
    const rereadB = await request(app)
      .get('/api/v1/canvas')
      .query({ projectId, canvasViewId: second.body.id })
      .set(DEV_AUTH);
    expect((rereadB.body.nodes as CanvasNode[]).find((node) => node.id === developmentB.id)?.position).toEqual(developmentB.position);

    const patched = await request(app)
      .patch(`/api/v1/canvas/views/${first.body.id}/layout`)
      .set(DEV_AUTH)
      .send({ layoutType: 'tree' });
    expect(patched.status).toBe(200);
    expect(patched.body.layoutType).toBe('tree');

    const crossView = await request(app)
      .patch(`/api/v1/canvas/views/${first.body.id}/layout`)
      .set(DEV_AUTH)
      .send({ layoutType: 'radial', nodes: [{ nodeId: developmentB.id, x: 1, y: 2 }] });
    expect(crossView.status).toBe(404);
    const layoutAfterRollback = await getPool().query(`SELECT layout_type FROM canvas_views WHERE id = $1`, [first.body.id]);
    expect(layoutAfterRollback.rows[0].layout_type).toBe('tree');

    const leaked = await getPool().query(
      `SELECT count(*)::int AS n FROM canvas_edges edge
       JOIN canvas_nodes source ON source.id = edge.source_node_id
       JOIN canvas_nodes target ON target.id = edge.target_node_id
       WHERE edge.canvas_view_id <> source.canvas_view_id
          OR edge.canvas_view_id <> target.canvas_view_id
          OR edge.project_id <> source.project_id
          OR edge.project_id <> target.project_id`,
    );
    expect(leaked.rows[0].n).toBe(0);
    await expect(
      getPool().query(
        `INSERT INTO canvas_edges
           (project_id, canvas_view_id, source_node_id, target_node_id, relation_type)
         VALUES ($1,$2,$3,$4,'invalid_cross_view')`,
        [projectId, first.body.id, developmentA.id, developmentB.id],
      ),
    ).rejects.toThrow();
  });
});

describe('PATCH /canvas/nodes/{id}（位置保存）', () => {
  it('保存 position，canvas.node.moved 只进 outbox、不写 timeline', async () => {
    const canvas = await request(app).get('/api/v1/canvas').query({ projectId }).set(DEV_AUTH);
    const node = (canvas.body.nodes as CanvasNode[]).find(
      (n) => n.entityType === 'task' && n.entityId === taskId,
    )!;

    const before = (
      await getPool().query(`SELECT count(*)::int AS n FROM event_outbox WHERE event_type = 'canvas.node.moved'`)
    ).rows[0].n;
    const revisionBeforeMove = await graphRevision();
    const moved = await request(app)
      .patch(`/api/v1/canvas/nodes/${node.id}`)
      .set(DEV_AUTH)
      .send({ x: 111, y: 222 });
    expect(moved.status).toBe(200);
    expect(moved.body.position).toEqual({ x: 111, y: 222 });
    expect((await getPool().query(`SELECT position_locked FROM canvas_nodes WHERE id = $1`, [node.id])).rows[0]).toEqual({
      position_locked: true,
    });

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
    expect(await graphRevision()).toBe(revisionBeforeMove);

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
