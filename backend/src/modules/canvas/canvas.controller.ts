import { Router } from 'express';
import { z } from 'zod';
import type pg from 'pg';
import { getPool, withTransaction } from '../../database/db.js';
import { requireScope, assertProjectRole } from '../../common/auth.js';
import { Errors } from '../../common/errors.js';
import { h, parseBody, parsePagination, listResponse, pathParam } from '../../common/http.js';
import { withIdempotency } from '../../common/infra.js';
import { loadProjectEntities } from '../graph/aggregate.js';

export const canvasRouter = Router();

/**
 * 画布投影（canvas_views / canvas_nodes / canvas_edges）。
 *
 * 时间线说明：05_EVENT_AND_TIMELINE_MODEL 中画布仅定义 canvas.node.moved 一种事件，
 * 且节点拖拽属于高频展示层操作（08 §10.3 last-write-wins），只写 event_outbox 供 SSE 广播，
 * 不写 timeline_events；画布视图/布局属于展示层配置，无业务事件定义，不写时间线。
 */

function toCanvasView(r: Record<string, unknown>) {
  return {
    id: r.id, projectId: r.project_id, name: r.name, viewType: r.view_type,
    rootEntityType: r.root_entity_type ?? null, rootEntityId: r.root_entity_id ?? null,
    layoutType: r.layout_type, createdAt: r.created_at,
  };
}

function toCanvasNode(r: Record<string, unknown>) {
  return {
    id: r.id, projectId: r.project_id, canvasViewId: r.canvas_view_id ?? null,
    entityType: r.entity_type, entityId: r.entity_id,
    position: { x: Number(r.x), y: Number(r.y) },
    width: Number(r.width), height: Number(r.height),
    collapsed: r.collapsed, visualStatus: r.visual_status, zIndex: r.z_index,
    updatedAt: r.updated_at,
  };
}

/** 项目默认画布视图（seed 已建 default；缺失则创建）。 */
async function ensureDefaultView(client: pg.PoolClient, projectId: string): Promise<Record<string, unknown>> {
  const existing = (
    await client.query(`SELECT * FROM canvas_views WHERE project_id = $1 ORDER BY created_at LIMIT 1`, [projectId])
  ).rows[0];
  if (existing) return existing;
  return (
    await client.query(
      `INSERT INTO canvas_views (project_id, name, view_type, layout_type) VALUES ($1,'default','project','radial') RETURNING *`,
      [projectId],
    )
  ).rows[0];
}

/**
 * 增量投影（R2 P0-5）：从业务对象生成默认投影，把**尚未上图**的需求/功能点/任务补为
 * 画布节点与归属边。此前仅空画布投影一次，首投之后新建的实体永远不上图。
 * - 已有节点保留用户拖拽后的坐标，只补缺失节点（径向布局：需求居中、功能点 320、任务 640）；
 * - 幂等：节点靠 (view, entity) 唯一索引兜底，边按 (source, target, relation) 三元组去重。
 */
async function projectDefaultCanvas(client: pg.PoolClient, projectId: string, viewId: string): Promise<void> {
  const entities = await loadProjectEntities(client, projectId);
  interface NodeDraft { entityType: string; entityId: string; x: number; y: number }
  const drafts: NodeDraft[] = [];
  const edgeDrafts: Array<{ sourceEntityId: string; targetEntityId: string; relationType: string }> = [];

  let reqIndex = 0;
  for (const requirement of entities.requirements.values()) {
    const cx = 500 + reqIndex * 1400;
    const cy = 420;
    drafts.push({ entityType: 'requirement', entityId: requirement.id, x: cx, y: cy });
    const featureIds = entities.requirementFeatures
      .filter((rf) => rf.requirementId === requirement.id)
      .map((rf) => rf.featureId);
    featureIds.forEach((fid, j) => {
      const angle = (2 * Math.PI * j) / Math.max(featureIds.length, 1);
      drafts.push({
        entityType: 'feature', entityId: fid,
        x: Math.round(cx + 320 * Math.cos(angle)), y: Math.round(cy + 320 * Math.sin(angle)),
      });
      edgeDrafts.push({ sourceEntityId: requirement.id, targetEntityId: fid, relationType: 'requirement_has_feature' });
      const taskIds = entities.featureTasks.filter((ft) => ft.featureId === fid).map((ft) => ft.taskId);
      taskIds.forEach((tid, k) => {
        const taskAngle = angle + (k - (taskIds.length - 1) / 2) * 0.35;
        drafts.push({
          entityType: 'task', entityId: tid,
          x: Math.round(cx + 640 * Math.cos(taskAngle)), y: Math.round(cy + 640 * Math.sin(taskAngle)),
        });
        edgeDrafts.push({ sourceEntityId: fid, targetEntityId: tid, relationType: 'feature_has_task' });
      });
    });
    reqIndex += 1;
  }

  // 已上图实体保留原节点（含用户拖拽后的坐标），只补缺失的
  const nodeIdByEntity = new Map<string, string>(
    (
      await client.query(`SELECT id, entity_id FROM canvas_nodes WHERE project_id = $1`, [projectId])
    ).rows.map((n: Record<string, unknown>) => [n.entity_id as string, n.id as string]),
  );
  for (const d of drafts) {
    if (nodeIdByEntity.has(d.entityId)) continue; // 已上图或同一实体多归属（如任务挂多个功能点）
    const inserted = (
      await client.query(
        `INSERT INTO canvas_nodes (project_id, canvas_view_id, entity_type, entity_id, x, y, visual_status)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (COALESCE(canvas_view_id, '00000000-0000-0000-0000-000000000000'::uuid), entity_type, entity_id)
         DO UPDATE SET updated_at = now() RETURNING id`,
        [projectId, viewId, d.entityType, d.entityId, d.x, d.y, entities.aggOf(d.entityType, d.entityId)],
      )
    ).rows[0];
    nodeIdByEntity.set(d.entityId, inserted.id);
  }
  const existingEdges = new Set(
    (
      await client.query(
        `SELECT source_node_id, target_node_id, relation_type FROM canvas_edges WHERE project_id = $1`,
        [projectId],
      )
    ).rows.map((e: Record<string, unknown>) => `${e.source_node_id}|${e.target_node_id}|${e.relation_type}`),
  );
  for (const e of edgeDrafts) {
    const sourceNodeId = nodeIdByEntity.get(e.sourceEntityId);
    const targetNodeId = nodeIdByEntity.get(e.targetEntityId);
    if (!sourceNodeId || !targetNodeId) continue;
    const key = `${sourceNodeId}|${targetNodeId}|${e.relationType}`;
    if (existingEdges.has(key)) continue;
    existingEdges.add(key);
    await client.query(
      `INSERT INTO canvas_edges (project_id, canvas_view_id, source_node_id, target_node_id, relation_type)
       VALUES ($1,$2,$3,$4,$5)`,
      [projectId, viewId, sourceNodeId, targetNodeId, e.relationType],
    );
  }
}

canvasRouter.get(
  '/canvas',
  h(async (req, res) => {
    const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : null;
    if (!projectId) throw Errors.validation('缺少 projectId 查询参数');
    await assertProjectRole(getPool(), req.auth, projectId, 'read');
    const requirementId = typeof req.query.requirementId === 'string' ? req.query.requirementId : null;

    // 增量投影（R2 P0-5）：每次读取都把未上图的实体补进画布；已有节点/边不动，幂等
    const view = await withTransaction(async (client) => {
      const v = await ensureDefaultView(client, projectId);
      await projectDefaultCanvas(client, projectId, v.id as string);
      return v;
    });

    const entities = await loadProjectEntities(getPool(), projectId);
    let nodeRows = (
      await getPool().query(`SELECT * FROM canvas_nodes WHERE project_id = $1 ORDER BY created_at`, [projectId])
    ).rows;
    if (requirementId) {
      // 需求过滤：需求自身 + 其功能点 + 功能点任务
      const keep = new Set<string>([requirementId]);
      for (const rf of entities.requirementFeatures) if (rf.requirementId === requirementId) keep.add(rf.featureId);
      for (const ft of entities.featureTasks) if (keep.has(ft.featureId)) keep.add(ft.taskId);
      for (const tr of entities.taskRequirements) if (tr.requirementId === requirementId) keep.add(tr.taskId);
      nodeRows = nodeRows.filter((n) => keep.has(n.entity_id));
    }
    const nodeIds = new Set(nodeRows.map((n) => n.id));
    const edgeRows = (
      await getPool().query(`SELECT * FROM canvas_edges WHERE project_id = $1 ORDER BY created_at`, [projectId])
    ).rows.filter((e) => nodeIds.has(e.source_node_id) && nodeIds.has(e.target_node_id));

    const entityMaps: Record<string, Map<string, Record<string, unknown>>> = {
      requirement: entities.requirements, feature: entities.features, design_doc: entities.designs,
      contract: entities.contracts, task: entities.tasks, changeset: entities.changesets, issue: entities.issues,
    };
    const rowOf = (entityType: string, entityId: string) => entityMaps[entityType]?.get(entityId);
    const label = (entityType: string, entityId: string): string => {
      const row = rowOf(entityType, entityId);
      return (row?.title as string) ?? (row?.name as string) ?? entityId;
    };

    // 节点富化（UI 重设计 §5.2）：短编号 / 优先级 / 负责 Agent / 关联 Issue / 子任务进度
    const assigneeAgentIds = [
      ...new Set(
        [...entities.tasks.values()].map((t) => t.assignee_agent_id as string | null).filter((v): v is string => !!v),
      ),
    ];
    const agentNames = new Map<string, string>(
      assigneeAgentIds.length
        ? (
            await getPool().query(`SELECT id, name FROM agent_identities WHERE id = ANY($1::uuid[])`, [assigneeAgentIds])
          ).rows.map((r: Record<string, string>) => [r.id, r.name])
        : [],
    );
    const CLOSED_ISSUE = new Set(['closed', 'wont_fix', 'duplicate', 'invalid', 'verified']);
    const openIssuesOf = (taskId: string) =>
      entities.issueLinks
        .filter((l) => l.targetType === 'task' && l.targetId === taskId)
        .map((l) => entities.issues.get(l.issueId))
        .filter((i): i is NonNullable<typeof i> => !!i && !CLOSED_ISSUE.has(i.status as string))
        .map((i) => ({ id: i.id, seq: i.seq, severity: i.severity, status: i.status }));
    const taskIdsUnderFeature = (featureId: string) =>
      entities.featureTasks.filter((ft) => ft.featureId === featureId).map((ft) => ft.taskId);
    const taskIdsUnderRequirement = (requirementId: string) => {
      const ids = new Set<string>();
      for (const rf of entities.requirementFeatures) {
        if (rf.requirementId !== requirementId) continue;
        for (const tid of taskIdsUnderFeature(rf.featureId)) ids.add(tid);
      }
      for (const tr of entities.taskRequirements) if (tr.requirementId === requirementId) ids.add(tr.taskId);
      return [...ids];
    };
    const progressOf = (taskIds: string[]) => ({
      done: taskIds.filter((tid) => entities.tasks.get(tid)?.status === 'done').length,
      total: taskIds.length,
    });
    const enrich = (entityType: string, entityId: string): Record<string, unknown> => {
      const row = rowOf(entityType, entityId);
      if (!row) return {};
      const extra: Record<string, unknown> = { seq: row.seq ?? null, priority: row.priority ?? null };
      if (entityType === 'task') {
        const agentId = row.assignee_agent_id as string | null;
        extra.assignee = agentId ? { agentId, name: agentNames.get(agentId) ?? 'Agent' } : null;
        extra.issues = openIssuesOf(entityId);
      }
      if (entityType === 'feature') extra.progress = progressOf(taskIdsUnderFeature(entityId));
      if (entityType === 'requirement') extra.progress = progressOf(taskIdsUnderRequirement(entityId));
      return extra;
    };

    // 派生边（读取时计算，不落库）：任务依赖 + open 冲突——此前只投影归属边，关系图形同虚设
    const nodeIdOfEntity = new Map<string, string>(nodeRows.map((n) => [n.entity_id as string, n.id as string]));
    const derivedEdges: Array<Record<string, unknown>> = [];
    for (const d of entities.taskDependencies) {
      const source = nodeIdOfEntity.get(d.sourceTaskId);
      const target = nodeIdOfEntity.get(d.targetTaskId);
      if (!source || !target) continue;
      derivedEdges.push({
        id: `dep-${d.id}`, canvasViewId: view.id, sourceNodeId: source, targetNodeId: target,
        relationType: 'task_depends_on_task', dependencyType: d.relationType, label: d.description,
      });
    }
    for (const c of entities.conflicts) {
      const inCanvas = c.taskIds.filter((tid) => nodeIdOfEntity.has(tid));
      for (let i = 0; i + 1 < inCanvas.length; i += 1) {
        derivedEdges.push({
          id: `conf-${c.id}-${i}`, canvasViewId: view.id,
          sourceNodeId: nodeIdOfEntity.get(inCanvas[i]), targetNodeId: nodeIdOfEntity.get(inCanvas[i + 1]),
          relationType: 'conflicts_with', severity: c.severity, conflictId: c.id,
          label: `${c.conflictType}${c.areaIdentifier ? `:${c.areaIdentifier}` : ''}`,
        });
      }
    }

    res.json({
      canvasViewId: view.id,
      layoutType: view.layout_type,
      nodes: nodeRows.map((n) => ({
        ...toCanvasNode(n),
        label: label(n.entity_type, n.entity_id),
        status: (rowOf(n.entity_type, n.entity_id)?.status as string) ?? null,
        aggregatedStatus: entities.aggOf(n.entity_type, n.entity_id),
        ...enrich(n.entity_type, n.entity_id),
      })),
      edges: [
        ...edgeRows.map((e) => ({
          id: e.id, canvasViewId: e.canvas_view_id ?? null,
          sourceNodeId: e.source_node_id, targetNodeId: e.target_node_id,
          relationType: e.relation_type, label: e.label ?? null,
        })),
        ...derivedEdges,
      ],
    });
  }),
);

canvasRouter.get(
  '/canvas/views',
  h(async (req, res) => {
    const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : null;
    if (!projectId) throw Errors.validation('缺少 projectId 查询参数');
    await assertProjectRole(getPool(), req.auth, projectId, 'read');
    const p = parsePagination(req);
    const total = (
      await getPool().query(`SELECT count(*)::int AS n FROM canvas_views WHERE project_id = $1`, [projectId])
    ).rows[0].n;
    const rows = (
      await getPool().query(
        `SELECT * FROM canvas_views WHERE project_id = $1 ORDER BY created_at LIMIT $2 OFFSET $3`,
        [projectId, p.pageSize, p.offset],
      )
    ).rows;
    res.json(listResponse(rows.map(toCanvasView), total, p));
  }),
);

canvasRouter.post(
  '/canvas/views',
  h(async (req, res) => {
    requireScope(req.auth, 'canvas', 'create');
    const body = parseBody(
      z.object({
        projectId: z.string().uuid(),
        name: z.string().min(1).max(200),
        viewType: z.string().default('requirement'),
        rootEntityType: z.string().optional(),
        rootEntityId: z.string().uuid().optional(),
        layoutType: z.string().default('radial'),
      }),
      req.body,
    );
    await assertProjectRole(getPool(), req.auth, body.projectId, 'write');
    const { result } = await withIdempotency(req, 'canvas:view:create', async (client) => {
        const row = (
          await client.query(
            `INSERT INTO canvas_views (project_id, name, view_type, root_entity_type, root_entity_id, layout_type)
             VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
            [body.projectId, body.name, body.viewType, body.rootEntityType ?? null, body.rootEntityId ?? null, body.layoutType],
          )
        ).rows[0];
        return toCanvasView(row);
      },
    );
    res.status(201).json(result);
  }),
);

/** 更新画布布局：layoutType + 批量节点位置；节点移动只写 outbox（canvas.node.moved）。 */
canvasRouter.patch(
  '/canvas/views/:canvasViewId/layout',
  h(async (req, res) => {
    requireScope(req.auth, 'canvas', 'update');
    const body = parseBody(
      z.object({
        layoutType: z.string().optional(),
        nodes: z
          .array(z.object({ nodeId: z.string().uuid(), x: z.number(), y: z.number() }))
          .default([]),
      }),
      req.body ?? {},
    );
    const result = await withTransaction(async (client) => {
      const view = (
        await client.query(`SELECT * FROM canvas_views WHERE id = $1 FOR UPDATE`, [pathParam(req, 'canvasViewId')])
      ).rows[0];
      if (!view) throw Errors.notFound('画布视图', pathParam(req, 'canvasViewId'));
      await assertProjectRole(client, req.auth, view.project_id, 'write');
      const updated = (
        await client.query(`UPDATE canvas_views SET layout_type = $2 WHERE id = $1 RETURNING *`, [
          view.id,
          body.layoutType ?? view.layout_type,
        ])
      ).rows[0];
      for (const n of body.nodes) {
        const node = (
          await client.query(`UPDATE canvas_nodes SET x = $2, y = $3, updated_at = now()
             WHERE id = $1 AND project_id = $4 RETURNING *`, [n.nodeId, n.x, n.y, view.project_id])
        ).rows[0];
        if (!node) throw Errors.notFound('画布节点', n.nodeId);
        await writeNodeMovedOutbox(client, req.auth.accountId, req.auth.accountName, node);
      }
      return toCanvasView(updated);
    });
    res.json(result);
  }),
);

/** canvas.node.moved 只进 outbox 广播，不写 timeline（高频事件，last-write-wins）。 */
async function writeNodeMovedOutbox(
  client: pg.PoolClient,
  accountId: string,
  displayName: string,
  node: Record<string, unknown>,
): Promise<void> {
  await client.query(`INSERT INTO event_outbox (event_type, payload) VALUES ('canvas.node.moved', $1)`, [
    JSON.stringify({
      eventType: 'canvas.node.moved',
      projectId: node.project_id,
      canvasId: node.canvas_view_id ?? null,
      nodeId: node.id,
      entityType: node.entity_type,
      entityId: node.entity_id,
      position: { x: Number(node.x), y: Number(node.y) },
      movedBy: { accountId, displayName },
      movedAt: new Date().toISOString(),
    }),
  ]);
}

canvasRouter.patch(
  '/canvas/nodes/:canvasNodeId',
  h(async (req, res) => {
    requireScope(req.auth, 'canvas', 'update');
    const body = parseBody(
      z.object({
        x: z.number().optional(),
        y: z.number().optional(),
        width: z.number().positive().optional(),
        height: z.number().positive().optional(),
        collapsed: z.boolean().optional(),
        zIndex: z.number().int().optional(),
      }),
      req.body ?? {},
    );
    const result = await withTransaction(async (client) => {
      const node = (
        await client.query(`SELECT * FROM canvas_nodes WHERE id = $1 FOR UPDATE`, [pathParam(req, 'canvasNodeId')])
      ).rows[0];
      if (!node) throw Errors.notFound('画布节点', pathParam(req, 'canvasNodeId'));
      await assertProjectRole(client, req.auth, node.project_id, 'write');
      const updated = (
        await client.query(
          `UPDATE canvas_nodes SET x = $2, y = $3, width = $4, height = $5, collapsed = $6, z_index = $7, updated_at = now()
           WHERE id = $1 RETURNING *`,
          [
            node.id,
            body.x ?? Number(node.x), body.y ?? Number(node.y),
            body.width ?? Number(node.width), body.height ?? Number(node.height),
            body.collapsed ?? node.collapsed, body.zIndex ?? node.z_index,
          ],
        )
      ).rows[0];
      if (body.x !== undefined || body.y !== undefined) {
        await writeNodeMovedOutbox(client, req.auth.accountId, req.auth.accountName, updated);
      }
      return toCanvasNode(updated);
    });
    res.json(result);
  }),
);
