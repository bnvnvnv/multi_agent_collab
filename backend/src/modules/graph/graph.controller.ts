import { Router } from 'express';
import { getPool } from '../../database/db.js';
import { assertProjectRole } from '../../common/auth.js';
import { Errors } from '../../common/errors.js';
import { h, pathParam } from '../../common/http.js';
import {
  buildGraphProjection,
  requirementProjection,
  taskProjection,
  type GraphProjection,
  type ProjectionNode,
} from './projection.js';

export const graphRouter = Router();

function toGraphNode(node: ProjectionNode) {
  return {
    id: node.id,
    type: node.type,
    label: node.label,
    status: node.status,
    aggregatedStatus: node.aggregatedStatus,
    taskId: node.taskId,
    context: node.context,
  };
}

function graphResponse(projection: GraphProjection) {
  return {
    nodes: projection.nodes.map(toGraphNode),
    edges: projection.edges.map((edge) => ({
      id: edge.id,
      source: edge.source,
      target: edge.target,
      relationType: edge.relationType,
      ...(edge.dependencyType ? { dependencyType: edge.dependencyType } : {}),
      ...(edge.severity ? { severity: edge.severity } : {}),
      ...(edge.conflictId ? { conflictId: edge.conflictId } : {}),
      ...(edge.label !== undefined ? { label: edge.label } : {}),
    })),
  };
}

/** Requirement-centered delivery graph, sliced from the canonical project projection. */
graphRouter.get(
  '/graph/requirements/:requirementId',
  h(async (req, res) => {
    const requirementId = pathParam(req, 'requirementId');
    const requirement = (
      await getPool().query(`SELECT id, project_id FROM requirements WHERE id = $1 AND deleted_at IS NULL`, [requirementId])
    ).rows[0];
    if (!requirement) throw Errors.notFound('需求', requirementId);
    await assertProjectRole(getPool(), req.auth, requirement.project_id, 'read');

    const projectGraph = await buildGraphProjection(getPool(), requirement.project_id);
    res.json({ requirementId, ...graphResponse(requirementProjection(projectGraph, requirementId)) });
  }),
);
/** Task-local graph, including delivery evidence, governance attachments and adjacent task relations. */
graphRouter.get(
  '/graph/tasks/:taskId',
  h(async (req, res) => {
    const taskId = pathParam(req, 'taskId');
    const task = (
      await getPool().query(`SELECT id, project_id FROM tasks WHERE id = $1 AND deleted_at IS NULL`, [taskId])
    ).rows[0];
    if (!task) throw Errors.notFound('任务', taskId);
    await assertProjectRole(getPool(), req.auth, task.project_id, 'read');

    const projectGraph = await buildGraphProjection(getPool(), task.project_id);
    res.json({ taskId, ...graphResponse(taskProjection(projectGraph, taskId)) });
  }),
);
