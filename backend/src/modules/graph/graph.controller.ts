import { Router } from 'express';
import { getPool } from '../../database/db.js';
import { assertProjectRole } from '../../common/auth.js';
import { Errors } from '../../common/errors.js';
import { h, pathParam } from '../../common/http.js';
import { loadProjectEntities, type ProjectEntities } from './aggregate.js';
import { statusColor } from './status-color.js';

export const graphRouter = Router();

/**
 * 协作图谱（03_backend/04_API_DESIGN /graph/*）：
 * 节点 {id, type, label, status, aggregatedStatus}，聚合状态按 03_NODE_VISUAL_SPEC §8 上卷。
 * 边类型对齐 09 号文档的约定：任务依赖统一为 task_depends_on_task 边 + dependencyType 属性。
 */

interface GraphNode {
  id: string;
  type: string;
  label: string;
  status: string;
  aggregatedStatus: string;
}

interface GraphEdge {
  id: string;
  source: string;
  target: string;
  relationType: string;
  dependencyType?: string;
  severity?: string;
  label?: string | null;
}

function makeNode(entities: ProjectEntities, entityType: string, row: Record<string, unknown>): GraphNode {
  return {
    id: row.id as string,
    type: entityType,
    label: (row.title as string) ?? (row.name as string) ?? (row.diff_summary as string) ?? (row.id as string),
    status: row.status as string,
    aggregatedStatus: entities.aggOf(entityType, row.id as string),
  };
}

/** 以需求为中心的图谱：需求 → 功能点 → 设计/契约 → 任务 → ChangeSet/Issue + 依赖边 + 冲突边。 */
graphRouter.get(
  '/graph/requirements/:requirementId',
  h(async (req, res) => {
    const requirementId = pathParam(req, 'requirementId');
    const reqRow = (
      await getPool().query(`SELECT * FROM requirements WHERE id = $1 AND deleted_at IS NULL`, [requirementId])
    ).rows[0];
    if (!reqRow) throw Errors.notFound('需求', requirementId);
    await assertProjectRole(getPool(), req.auth, reqRow.project_id, 'read');

    const entities = await loadProjectEntities(getPool(), reqRow.project_id);
    const nodes: GraphNode[] = [makeNode(entities, 'requirement', reqRow)];
    const edges: GraphEdge[] = [];
    const nodeIds = new Set<string>([requirementId]);

    // 功能点
    const featureIds = entities.requirementFeatures
      .filter((rf) => rf.requirementId === requirementId)
      .map((rf) => rf.featureId);
    for (const fid of featureIds) {
      const f = entities.features.get(fid);
      if (!f) continue;
      nodes.push(makeNode(entities, 'feature', f));
      nodeIds.add(fid);
      edges.push({ id: `rf-${requirementId}-${fid}`, source: requirementId, target: fid, relationType: 'requirement_has_feature' });
    }
    // 设计文档 + 契约
    for (const fd of entities.featureDesigns) {
      if (!nodeIds.has(fd.featureId)) continue;
      const d = entities.designs.get(fd.designDocId);
      if (!d) continue;
      if (!nodeIds.has(fd.designDocId)) {
        nodes.push(makeNode(entities, 'design_doc', d));
        nodeIds.add(fd.designDocId);
        for (const c of entities.contracts.values()) {
          if (c.design_doc_id !== fd.designDocId) continue;
          nodes.push(makeNode(entities, 'contract', c));
          nodeIds.add(c.id);
          edges.push({ id: `dc-${fd.designDocId}-${c.id}`, source: fd.designDocId, target: c.id, relationType: 'design_has_contract' });
        }
      }
      edges.push({ id: `fd-${fd.featureId}-${fd.designDocId}`, source: fd.featureId, target: fd.designDocId, relationType: 'feature_has_design' });
    }
    // 任务：功能点关联 ∪ 直接关联
    const taskIds = new Set<string>();
    for (const ft of entities.featureTasks) {
      if (!nodeIds.has(ft.featureId)) continue;
      taskIds.add(ft.taskId);
      edges.push({ id: `ft-${ft.featureId}-${ft.taskId}`, source: ft.featureId, target: ft.taskId, relationType: 'feature_has_task' });
    }
    for (const tr of entities.taskRequirements) {
      if (tr.requirementId !== requirementId) continue;
      if (!taskIds.has(tr.taskId)) {
        taskIds.add(tr.taskId);
        edges.push({ id: `rt-${requirementId}-${tr.taskId}`, source: requirementId, target: tr.taskId, relationType: 'requirement_has_task' });
      }
    }
    for (const tid of taskIds) {
      const t = entities.tasks.get(tid);
      if (!t) continue;
      nodes.push(makeNode(entities, 'task', t));
      nodeIds.add(tid);
    }
    // ChangeSet
    for (const cs of entities.changesets.values()) {
      if (!taskIds.has(cs.task_id as string)) continue;
      nodes.push(makeNode(entities, 'changeset', cs));
      nodeIds.add(cs.id);
      edges.push({ id: `tc-${cs.task_id}-${cs.id}`, source: cs.task_id as string, target: cs.id, relationType: 'task_has_changeset' });
    }
    // Issue（关联到图内任务/功能点/需求的）
    for (const l of entities.issueLinks) {
      if (!nodeIds.has(l.targetId)) continue;
      const issue = entities.issues.get(l.issueId);
      if (!issue) continue;
      if (!nodeIds.has(l.issueId)) {
        nodes.push(makeNode(entities, 'issue', issue));
        nodeIds.add(l.issueId);
      }
      edges.push({ id: `il-${l.issueId}-${l.targetId}`, source: l.issueId, target: l.targetId, relationType: 'issue_relates_to' });
    }
    // 任务依赖边（双方都在图内）
    for (const d of entities.taskDependencies) {
      if (!taskIds.has(d.sourceTaskId) || !taskIds.has(d.targetTaskId)) continue;
      edges.push({
        id: d.id, source: d.sourceTaskId, target: d.targetTaskId,
        relationType: 'task_depends_on_task', dependencyType: d.relationType, label: d.description,
      });
    }
    // 冲突边（open 冲突且双方任务都在图内）
    for (const c of entities.conflicts) {
      const inGraph = c.taskIds.filter((tid) => taskIds.has(tid));
      if (inGraph.length < 2) continue;
      edges.push({
        id: c.id, source: inGraph[0], target: inGraph[1],
        relationType: 'conflicts_with', severity: c.severity,
        label: `${c.conflictType}:${c.areaType ?? ''}:${c.areaIdentifier ?? ''}`,
      });
    }

    res.json({ requirementId, nodes, edges });
  }),
);

/** 任务局部子图：任务 + 双向依赖 + ChangeSet + TestRun + Review + Issue + 冲突边。 */
graphRouter.get(
  '/graph/tasks/:taskId',
  h(async (req, res) => {
    const taskId = pathParam(req, 'taskId');
    const task = (
      await getPool().query(`SELECT * FROM tasks WHERE id = $1 AND deleted_at IS NULL`, [taskId])
    ).rows[0];
    if (!task) throw Errors.notFound('任务', taskId);
    await assertProjectRole(getPool(), req.auth, task.project_id, 'read');

    const entities = await loadProjectEntities(getPool(), task.project_id);
    const nodes: GraphNode[] = [makeNode(entities, 'task', task)];
    const edges: GraphEdge[] = [];
    const nodeIds = new Set<string>([taskId]);
    const taskNodeIds = new Set<string>([taskId]);

    // 双向依赖任务
    for (const d of entities.taskDependencies) {
      if (d.sourceTaskId !== taskId && d.targetTaskId !== taskId) continue;
      const otherId = d.sourceTaskId === taskId ? d.targetTaskId : d.sourceTaskId;
      const other = entities.tasks.get(otherId);
      if (other && !nodeIds.has(otherId)) {
        nodes.push(makeNode(entities, 'task', other));
        nodeIds.add(otherId);
        taskNodeIds.add(otherId);
      }
      edges.push({
        id: d.id, source: d.sourceTaskId, target: d.targetTaskId,
        relationType: 'task_depends_on_task', dependencyType: d.relationType, label: d.description,
      });
    }
    // ChangeSet + Review + TestRun
    const csIds: string[] = [];
    for (const cs of entities.changesets.values()) {
      if (cs.task_id !== taskId) continue;
      csIds.push(cs.id);
      nodes.push(makeNode(entities, 'changeset', cs));
      nodeIds.add(cs.id);
      edges.push({ id: `tc-${taskId}-${cs.id}`, source: taskId, target: cs.id, relationType: 'task_has_changeset' });
    }
    const runs = (
      await getPool().query(`SELECT * FROM test_runs WHERE task_id = $1 ORDER BY executed_at DESC LIMIT 100`, [taskId])
    ).rows;
    for (const run of runs) {
      nodes.push({
        id: run.id, type: 'test_run',
        label: `test_run:${run.status}`,
        status: run.status, aggregatedStatus: statusColor('test_run', run.status),
      });
      nodeIds.add(run.id);
      const source = run.changeset_id && nodeIds.has(run.changeset_id) ? run.changeset_id : taskId;
      edges.push({ id: `run-${run.id}`, source, target: run.id, relationType: 'changeset_has_test_run' });
    }
    if (csIds.length) {
      const reviews = (
        await getPool().query(
          `SELECT * FROM reviews WHERE target_type = 'changeset' AND target_id = ANY($1::uuid[]) ORDER BY created_at DESC LIMIT 100`,
          [csIds],
        )
      ).rows;
      for (const rv of reviews) {
        nodes.push({
          id: rv.id, type: 'review',
          label: `review:${rv.status}`,
          status: rv.status, aggregatedStatus: statusColor('review', rv.status),
        });
        edges.push({ id: `rv-${rv.id}`, source: rv.target_id, target: rv.id, relationType: 'changeset_has_review' });
      }
    }
    // Issue
    for (const l of entities.issueLinks) {
      if (l.targetType !== 'task' || !taskNodeIds.has(l.targetId)) continue;
      const issue = entities.issues.get(l.issueId);
      if (!issue) continue;
      if (!nodeIds.has(l.issueId)) {
        nodes.push(makeNode(entities, 'issue', issue));
        nodeIds.add(l.issueId);
      }
      edges.push({ id: `il-${l.issueId}-${l.targetId}`, source: l.issueId, target: l.targetId, relationType: 'issue_relates_to' });
    }
    // 冲突边（涉及本任务且对方任务在图内则连边，否则也把对方任务补进图）
    for (const c of entities.conflicts) {
      if (!c.taskIds.includes(taskId)) continue;
      const others = c.taskIds.filter((tid) => tid !== taskId);
      for (const otherId of others) {
        const other = entities.tasks.get(otherId);
        if (!other) continue;
        if (!nodeIds.has(otherId)) {
          nodes.push(makeNode(entities, 'task', other));
          nodeIds.add(otherId);
        }
        edges.push({
          id: `cf-${c.id}-${otherId}`, source: taskId, target: otherId,
          relationType: 'conflicts_with', severity: c.severity,
          label: `${c.conflictType}:${c.areaType ?? ''}:${c.areaIdentifier ?? ''}`,
        });
      }
    }

    res.json({ taskId, nodes, edges });
  }),
);
