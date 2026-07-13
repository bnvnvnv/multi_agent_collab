import { Router } from 'express';
import { z } from 'zod';
import type pg from 'pg';
import { getPool, withTransaction } from '../../database/db.js';
import { requireScope, assertProjectRole } from '../../common/auth.js';
import { Errors } from '../../common/errors.js';
import { h, parseBody, parsePagination, listResponse, pathParam } from '../../common/http.js';
import { withIdempotency } from '../../common/infra.js';
import {
  CANVAS_PROJECTION_VERSION,
  buildGraphProjection,
  materializeGraphProjection,
  rootProjection,
} from '../graph/projection.js';
import { workflowCanvasProjection } from '../graph/workflow-projection.js';

export const canvasRouter = Router();

const DEFAULT_NODE_LIMIT = 300;
const MAX_NODE_LIMIT = 2_000;
const CANVAS_NODE_COLUMNS = [
  'id',
  'project_id',
  'canvas_view_id',
  'entity_type',
  'entity_id',
  'x',
  'y',
  'width',
  'height',
  'collapsed',
  'visual_status',
  'z_index',
  'updated_at',
  'projection_data',
  'projection_sort_key',
] as const;
const CANVAS_ENTITY_TYPES = new Set([
  'requirement',
  'feature',
  'design_doc',
  'contract',
  'task',
  'changeset',
  'commit',
  'test_case',
  'test_run',
  'review',
  'issue',
  'change_request',
  'decision',
  'repository',
  'impact_area',
  'requirement_analysis_phase',
  'requirement_design_phase',
  'task_split_phase',
  'development_phase',
  'verification_phase',
  'acceptance_phase',
]);
const WORKFLOW_FOCUS_ALIASES: Readonly<Record<string, string>> = {
  requirement: 'requirement_analysis_phase',
  development_phase: 'task',
};

function parseNodeLimit(value: unknown): number {
  if (value === undefined) return DEFAULT_NODE_LIMIT;
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) {
    throw Errors.validation('nodeLimit 必须是正整数', { min: 1, max: MAX_NODE_LIMIT });
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed > MAX_NODE_LIMIT) {
    throw Errors.validation(`nodeLimit 必须在 1 到 ${MAX_NODE_LIMIT} 之间`, { min: 1, max: MAX_NODE_LIMIT });
  }
  return parsed;
}

function parseFocus(
  entityTypeValue: unknown,
  entityIdValue: unknown,
): { entityType: string; entityId: string } | null {
  const hasType = entityTypeValue !== undefined;
  const hasId = entityIdValue !== undefined;
  if (hasType !== hasId) {
    throw Errors.validation('focusEntityType 与 focusEntityId 必须同时提供');
  }
  if (!hasType) return null;
  if (typeof entityTypeValue !== 'string' || !CANVAS_ENTITY_TYPES.has(entityTypeValue)) {
    throw Errors.validation('focusEntityType 不受支持', { allowed: [...CANVAS_ENTITY_TYPES] });
  }
  const parsedId = z.string().uuid().safeParse(entityIdValue);
  if (!parsedId.success) throw Errors.validation('focusEntityId 必须是 UUID');
  return {
    entityType: WORKFLOW_FOCUS_ALIASES[entityTypeValue] ?? entityTypeValue,
    entityId: parsedId.data,
  };
}

function toCanvasView(r: Record<string, unknown>) {
  return {
    id: r.id,
    projectId: r.project_id,
    name: r.name,
    viewType: r.view_type,
    rootEntityType: r.root_entity_type ?? null,
    rootEntityId: r.root_entity_id ?? null,
    layoutType: r.layout_type,
    createdAt: r.created_at,
  };
}

function toCanvasNode(r: Record<string, unknown>) {
  return {
    id: r.id,
    projectId: r.project_id,
    canvasViewId: r.canvas_view_id,
    entityType: r.entity_type,
    entityId: r.entity_id,
    position: { x: Number(r.x), y: Number(r.y) },
    width: Number(r.width),
    height: Number(r.height),
    collapsed: r.collapsed,
    visualStatus: r.visual_status,
    zIndex: r.z_index,
    updatedAt: r.updated_at,
  };
}

async function ensureProjectView(client: pg.PoolClient, projectId: string): Promise<Record<string, unknown>> {
  const loadExisting = async () => (
    await client.query(
      `SELECT * FROM canvas_views
       WHERE project_id = $1 AND view_type = 'project'
         AND root_entity_type IS NULL AND root_entity_id IS NULL
       ORDER BY (name = 'default') DESC, created_at, id
       LIMIT 1`,
      [projectId],
    )
  ).rows[0] as Record<string, unknown> | undefined;
  const existing = await loadExisting();
  if (existing) return existing;
  await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`canvas:project:${projectId}`]);
  const concurrent = await loadExisting();
  if (concurrent) return concurrent;
  return (
    await client.query(
      `INSERT INTO canvas_views (project_id, name, view_type, layout_type)
       VALUES ($1,'default','project','layered') RETURNING *`,
      [projectId],
    )
  ).rows[0];
}

async function ensureRequirementView(
  client: pg.PoolClient,
  projectId: string,
  requirementId: string,
): Promise<Record<string, unknown>> {
  const requirement = (
    await client.query(
      `SELECT id FROM requirements WHERE id = $1 AND project_id = $2 AND deleted_at IS NULL`,
      [requirementId, projectId],
    )
  ).rows[0];
  if (!requirement) throw Errors.notFound('需求', requirementId);
  const loadExisting = async () => (
    await client.query(
      `SELECT * FROM canvas_views
       WHERE project_id = $1 AND root_entity_type = 'requirement' AND root_entity_id = $2
       ORDER BY created_at, id LIMIT 1`,
      [projectId, requirementId],
    )
  ).rows[0] as Record<string, unknown> | undefined;
  const existing = await loadExisting();
  if (existing) return existing;
  await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`canvas:requirement:${projectId}:${requirementId}`]);
  const concurrent = await loadExisting();
  if (concurrent) return concurrent;
  return (
    await client.query(
      `INSERT INTO canvas_views
         (project_id, name, view_type, root_entity_type, root_entity_id, layout_type)
       VALUES ($1,$2,'requirement','requirement',$3,'layered') RETURNING *`,
      [projectId, `requirement:${requirementId}`, requirementId],
    )
  ).rows[0];
}

async function resolveCanvasView(
  client: pg.PoolClient,
  projectId: string,
  canvasViewId: string | null,
  requirementId: string | null,
): Promise<Record<string, unknown>> {
  if (!canvasViewId) {
    return requirementId
      ? ensureRequirementView(client, projectId, requirementId)
      : ensureProjectView(client, projectId);
  }
  const view = (
    await client.query(
      `SELECT * FROM canvas_views WHERE id = $1 AND project_id = $2`,
      [canvasViewId, projectId],
    )
  ).rows[0];
  if (!view) throw Errors.notFound('画布视图', canvasViewId);
  if (
    requirementId &&
    (view.root_entity_type !== 'requirement' || String(view.root_entity_id) !== requirementId)
  ) {
    throw Errors.validation('canvasViewId 与 requirementId 不属于同一需求视图', {
      canvasViewId,
      requirementId,
      rootEntityType: view.root_entity_type,
      rootEntityId: view.root_entity_id,
    });
  }
  return view;
}

canvasRouter.get(
  '/canvas',
  h(async (req, res) => {
    const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : null;
    if (!projectId) throw Errors.validation('缺少 projectId 查询参数');
    await assertProjectRole(getPool(), req.auth, projectId, 'read');
    const requirementId = typeof req.query.requirementId === 'string' ? req.query.requirementId : null;
    const canvasViewId = typeof req.query.canvasViewId === 'string' ? req.query.canvasViewId : null;
    const nodeLimit = parseNodeLimit(req.query.nodeLimit);
    const focus = parseFocus(req.query.focusEntityType, req.query.focusEntityId);

    const materialized = await withTransaction(async (client) => {
      const view = await resolveCanvasView(client, projectId, canvasViewId, requirementId);
      let revisionRow = (
        await client.query(`SELECT revision FROM project_graph_revisions WHERE project_id = $1`, [projectId])
      ).rows[0];
      if (!revisionRow) {
        await client.query(
          `INSERT INTO project_graph_revisions (project_id, revision)
           VALUES ($1, 1) ON CONFLICT (project_id) DO NOTHING`,
          [projectId],
        );
        revisionRow = (
          await client.query(`SELECT revision FROM project_graph_revisions WHERE project_id = $1`, [projectId])
        ).rows[0];
      }
      if (!revisionRow) throw new Error(`Project graph revision missing: ${projectId}`);
      const revision = String(revisionRow.revision);
      if (
        view.materialized_revision === null
        || String(view.materialized_revision) !== revision
        || Number(view.projection_version ?? 0) !== CANVAS_PROJECTION_VERSION
      ) {
        await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`canvas:materialize:${String(view.id)}`]);
        const currentView = (
          await client.query(
            `SELECT materialized_revision, projection_version
               FROM canvas_views WHERE id = $1 AND project_id = $2`,
            [view.id, projectId],
          )
        ).rows[0];
        if (
          currentView.materialized_revision === null
          || String(currentView.materialized_revision) !== revision
          || Number(currentView.projection_version ?? 0) !== CANVAS_PROJECTION_VERSION
        ) {
          const projectGraph = await buildGraphProjection(client, projectId);
          const projectWorkflow = workflowCanvasProjection(projectGraph);
          const rootType = (view.root_entity_type as string | null) ?? null;
          const rootId = (view.root_entity_id as string | null) ?? null;
          const projection = rootType && rootId
            ? workflowCanvasProjection(rootProjection(projectGraph, rootType, rootId))
            : projectWorkflow;
          await materializeGraphProjection(client, projectId, String(view.id), projection, {
            revision,
            projectionVersion: CANVAS_PROJECTION_VERSION,
            projectProjection: projectWorkflow,
          });
        }
      }
      const total = Number(
        (
          await client.query(
            `SELECT count(*)::int AS total FROM canvas_nodes
             WHERE project_id = $1 AND canvas_view_id = $2`,
            [projectId, view.id],
          )
        ).rows[0].total,
      );
      const nodeColumns = CANVAS_NODE_COLUMNS.join(', ');
      const nodes = focus
        ? (
            await client.query(
              `WITH base AS (
                 SELECT id FROM canvas_nodes
                 WHERE project_id = $1 AND canvas_view_id = $2
                 ORDER BY projection_sort_key, id
                 LIMIT $3
               ), focus AS (
                 SELECT id FROM canvas_nodes
                 WHERE project_id = $1 AND canvas_view_id = $2
                   AND entity_type = $4 AND entity_id = $5
               ), neighbor_ids AS (
                 SELECT CASE
                   WHEN edge.source_node_id = focus.id THEN edge.target_node_id
                   ELSE edge.source_node_id
                 END AS id
                 FROM focus
                 JOIN canvas_edges edge
                   ON edge.canvas_view_id = $2
                  AND (edge.source_node_id = focus.id OR edge.target_node_id = focus.id)
               ), candidates AS (
                 SELECT id, 0 AS priority FROM focus
                 UNION ALL SELECT id, 1 AS priority FROM neighbor_ids
                 UNION ALL SELECT id, 2 AS priority FROM base
               ), deduplicated AS (
                 SELECT id, min(priority) AS priority FROM candidates GROUP BY id
               )
               SELECT ${CANVAS_NODE_COLUMNS.map((column) => `node.${column}`).join(', ')}
               FROM deduplicated candidate
               JOIN canvas_nodes node ON node.id = candidate.id
               ORDER BY candidate.priority, node.projection_sort_key, node.id
               LIMIT $3`,
              [projectId, view.id, nodeLimit, focus.entityType, focus.entityId],
            )
          ).rows
        : (
            await client.query(
              `SELECT ${nodeColumns} FROM canvas_nodes
               WHERE project_id = $1 AND canvas_view_id = $2
               ORDER BY projection_sort_key, id LIMIT $3`,
              [projectId, view.id, nodeLimit],
            )
          ).rows;
      if (
        focus &&
        !nodes.some(
          (node) => String(node.entity_type) === focus.entityType && String(node.entity_id) === focus.entityId,
        )
      ) {
        throw Errors.validation('聚焦实体不属于当前画布视图', {
          canvasViewId: view.id,
          focusEntityType: focus.entityType,
          focusEntityId: focus.entityId,
        });
      }
      const nodeIds = nodes.map((node) => String(node.id));
      const edges = (
        await client.query(
          `SELECT id, canvas_view_id, source_node_id, target_node_id, relation_type, label, style_json
           FROM canvas_edges
           WHERE project_id = $1 AND canvas_view_id = $2
             AND source_node_id = ANY($3::uuid[]) AND target_node_id = ANY($3::uuid[])
           ORDER BY created_at, id`,
          [projectId, view.id, nodeIds],
        )
      ).rows;
      return { view, revision, total, nodes, edges };
    });

    res.json({
      canvasViewId: materialized.view.id,
      layoutType: materialized.view.layout_type,
      projectionRevision: Number(materialized.revision),
      pageInfo: {
        total: materialized.total,
        returned: materialized.nodes.length,
        hasMore: materialized.total > materialized.nodes.length,
        nextLimit:
          materialized.total > nodeLimit && nodeLimit < MAX_NODE_LIMIT
            ? Math.min(materialized.total, nodeLimit * 2, MAX_NODE_LIMIT)
            : null,
      },
      nodes: materialized.nodes.map((row) => ({
        ...toCanvasNode(row),
        ...((row.projection_data as Record<string, unknown> | null) ?? {}),
      })),
      edges: materialized.edges.map((row) => ({
        id: row.id,
        canvasViewId: row.canvas_view_id,
        sourceNodeId: row.source_node_id,
        targetNodeId: row.target_node_id,
        relationType: row.relation_type,
        label: row.label ?? null,
        ...((row.style_json as Record<string, unknown> | null) ?? {}),
      })),
    });
  }),
);

canvasRouter.get(
  '/canvas/views',
  h(async (req, res) => {
    const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : null;
    if (!projectId) throw Errors.validation('缺少 projectId 查询参数');
    await assertProjectRole(getPool(), req.auth, projectId, 'read');
    const pagination = parsePagination(req);
    const total = (
      await getPool().query(`SELECT count(*)::int AS n FROM canvas_views WHERE project_id = $1`, [projectId])
    ).rows[0].n;
    const rows = (
      await getPool().query(
        `SELECT * FROM canvas_views WHERE project_id = $1 ORDER BY created_at, id LIMIT $2 OFFSET $3`,
        [projectId, pagination.pageSize, pagination.offset],
      )
    ).rows;
    res.json(listResponse(rows.map(toCanvasView), total, pagination));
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
    });
    res.status(201).json(result);
  }),
);

canvasRouter.patch(
  '/canvas/views/:canvasViewId/layout',
  h(async (req, res) => {
    requireScope(req.auth, 'canvas', 'update');
    const body = parseBody(
      z.object({
        layoutType: z.string().optional(),
        nodes: z
          .array(z.object({ nodeId: z.string().uuid(), x: z.number(), y: z.number() }))
          .max(MAX_NODE_LIMIT)
          .default([]),
      }),
      req.body ?? {},
    );
    const uniqueNodeIds = new Set(body.nodes.map((node) => node.nodeId));
    if (uniqueNodeIds.size !== body.nodes.length) {
      throw Errors.validation('批量布局中 nodeId 不能重复');
    }
    const result = await withTransaction(async (client) => {
      const viewId = pathParam(req, 'canvasViewId');
      const view = (await client.query(`SELECT * FROM canvas_views WHERE id = $1 FOR UPDATE`, [viewId])).rows[0];
      if (!view) throw Errors.notFound('画布视图', viewId);
      await assertProjectRole(client, req.auth, view.project_id, 'write');
      if (body.nodes.length) {
        const existing = (
          await client.query(
            `SELECT id FROM canvas_nodes
             WHERE canvas_view_id = $1 AND project_id = $2 AND id = ANY($3::uuid[])
             FOR UPDATE`,
            [view.id, view.project_id, [...uniqueNodeIds]],
          )
        ).rows as Array<{ id: string }>;
        const existingIds = new Set(existing.map((row) => String(row.id)));
        const missingId = body.nodes.find((node) => !existingIds.has(node.nodeId))?.nodeId;
        if (missingId) throw Errors.notFound('该视图中的画布节点', missingId);
      }
      const updated = (
        await client.query(`UPDATE canvas_views SET layout_type = $2 WHERE id = $1 RETURNING *`, [
          view.id,
          body.layoutType ?? view.layout_type,
        ])
      ).rows[0];
      if (body.nodes.length) {
        await client.query(
          `WITH input AS (
             SELECT * FROM jsonb_to_recordset($3::jsonb) AS item(node_id uuid, x numeric, y numeric)
           ), moved AS (
             UPDATE canvas_nodes node
             SET x = input.x, y = input.y, position_locked = true, updated_at = now()
             FROM input
             WHERE node.id = input.node_id
               AND node.canvas_view_id = $1 AND node.project_id = $2
             RETURNING node.*
           ), emitted AS (
             INSERT INTO event_outbox (event_type, payload)
             SELECT 'canvas.node.moved', jsonb_build_object(
               'eventType', 'canvas.node.moved',
               'projectId', moved.project_id,
               'canvasId', moved.canvas_view_id,
               'nodeId', moved.id,
               'entityType', moved.entity_type,
               'entityId', moved.entity_id,
               'position', jsonb_build_object('x', moved.x, 'y', moved.y),
               'movedBy', jsonb_build_object('accountId', $4::text, 'displayName', $5::text),
               'movedAt', now()
             )
             FROM moved
             RETURNING id
           )
           SELECT (SELECT count(*) FROM moved) AS moved_count,
                  (SELECT count(*) FROM emitted) AS emitted_count`,
          [
            view.id,
            view.project_id,
            JSON.stringify(body.nodes.map((node) => ({ node_id: node.nodeId, x: node.x, y: node.y }))),
            req.auth.accountId,
            req.auth.accountName,
          ],
        );
      }
      return toCanvasView(updated);
    });
    res.json(result);
  }),
);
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
      canvasId: node.canvas_view_id,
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
      const nodeId = pathParam(req, 'canvasNodeId');
      const node = (await client.query(`SELECT * FROM canvas_nodes WHERE id = $1 FOR UPDATE`, [nodeId])).rows[0];
      if (!node) throw Errors.notFound('画布节点', nodeId);
      await assertProjectRole(client, req.auth, node.project_id, 'write');
      const updated = (
        await client.query(
          `UPDATE canvas_nodes
           SET x = $2, y = $3, width = $4, height = $5, collapsed = $6, z_index = $7,
               position_locked = CASE WHEN $9::boolean THEN true ELSE position_locked END,
               updated_at = now()
           WHERE id = $1 AND canvas_view_id = $8 RETURNING *`,
          [
            node.id,
            body.x ?? Number(node.x),
            body.y ?? Number(node.y),
            body.width ?? Number(node.width),
            body.height ?? Number(node.height),
            body.collapsed ?? node.collapsed,
            body.zIndex ?? node.z_index,
            node.canvas_view_id,
            body.x !== undefined || body.y !== undefined,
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
