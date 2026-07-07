import type { Queryable } from '../../database/db.js';
import { statusColor, rollupColors, type ColorCategory } from './status-color.js';

/**
 * 项目级实体与聚合状态计算（图谱 / 画布共用）。
 *
 * 聚合规则（03_NODE_VISUAL_SPEC §8 上卷 + 04_STATUS_MACHINES §11 逐状态颜色）：
 * - task：自身 ∪ 其 ChangeSet ∪ 关联 Issue；
 * - design_doc：自身 ∪ 其契约；
 * - feature：自身 ∪ 其设计聚合 ∪ 其任务聚合；
 * - requirement：自身 ∪ 其功能点聚合 ∪ 直接关联任务聚合。
 * 叶子对象（contract / changeset / issue / test_run / review）聚合即自身颜色。
 */

export interface EntityRow extends Record<string, unknown> {
  id: string;
}

export interface ProjectEntities {
  requirements: Map<string, EntityRow>;
  features: Map<string, EntityRow>;
  designs: Map<string, EntityRow>;
  contracts: Map<string, EntityRow>;
  tasks: Map<string, EntityRow>;
  changesets: Map<string, EntityRow>;
  issues: Map<string, EntityRow>;
  /** 关联对（均已过滤软删除）。 */
  requirementFeatures: Array<{ requirementId: string; featureId: string }>;
  featureDesigns: Array<{ featureId: string; designDocId: string }>;
  featureTasks: Array<{ featureId: string; taskId: string }>;
  taskRequirements: Array<{ taskId: string; requirementId: string }>;
  issueLinks: Array<{ issueId: string; targetType: string; targetId: string }>;
  taskDependencies: Array<{
    id: string; sourceTaskId: string; targetTaskId: string; relationType: string; description: string | null;
  }>;
  conflicts: Array<{ id: string; conflictType: string; severity: string; taskIds: string[]; areaType: string | null; areaIdentifier: string | null }>;
  /** 自身颜色。 */
  colorOf(entityType: string, id: string): ColorCategory;
  /** 上卷聚合颜色。 */
  aggOf(entityType: string, id: string): ColorCategory;
}

export async function loadProjectEntities(db: Queryable, projectId: string): Promise<ProjectEntities> {
  const rowsToMap = (rows: EntityRow[]) => new Map(rows.map((r) => [r.id, r]));
  const requirements = rowsToMap(
    (await db.query(`SELECT * FROM requirements WHERE project_id = $1 AND deleted_at IS NULL`, [projectId])).rows,
  );
  const features = rowsToMap(
    (await db.query(`SELECT * FROM features WHERE project_id = $1 AND deleted_at IS NULL`, [projectId])).rows,
  );
  const designs = rowsToMap(
    (await db.query(`SELECT * FROM design_docs WHERE project_id = $1 AND deleted_at IS NULL`, [projectId])).rows,
  );
  const contracts = rowsToMap(
    (await db.query(`SELECT * FROM contracts WHERE project_id = $1 AND deleted_at IS NULL`, [projectId])).rows,
  );
  const tasks = rowsToMap(
    (await db.query(`SELECT * FROM tasks WHERE project_id = $1 AND deleted_at IS NULL`, [projectId])).rows,
  );
  const changesets = rowsToMap(
    (await db.query(`SELECT * FROM changesets WHERE project_id = $1`, [projectId])).rows,
  );
  const issues = rowsToMap((await db.query(`SELECT * FROM issues WHERE project_id = $1`, [projectId])).rows);

  const requirementFeatures = (
    await db.query(
      `SELECT rf.requirement_id, rf.feature_id FROM requirement_features rf
       JOIN requirements r ON r.id = rf.requirement_id AND r.project_id = $1
       WHERE rf.deleted_at IS NULL`,
      [projectId],
    )
  ).rows.map((r: Record<string, string>) => ({ requirementId: r.requirement_id, featureId: r.feature_id }));
  const featureDesigns = (
    await db.query(
      `SELECT fd.feature_id, fd.design_doc_id FROM feature_design_docs fd
       JOIN features f ON f.id = fd.feature_id AND f.project_id = $1
       WHERE fd.deleted_at IS NULL`,
      [projectId],
    )
  ).rows.map((r: Record<string, string>) => ({ featureId: r.feature_id, designDocId: r.design_doc_id }));
  const featureTasks = (
    await db.query(
      `SELECT ft.feature_id, ft.task_id FROM feature_tasks ft
       JOIN features f ON f.id = ft.feature_id AND f.project_id = $1
       WHERE ft.deleted_at IS NULL`,
      [projectId],
    )
  ).rows.map((r: Record<string, string>) => ({ featureId: r.feature_id, taskId: r.task_id }));
  const taskRequirements = (
    await db.query(
      `SELECT tr.task_id, tr.requirement_id FROM task_requirements tr
       JOIN requirements r ON r.id = tr.requirement_id AND r.project_id = $1
       WHERE tr.deleted_at IS NULL`,
      [projectId],
    )
  ).rows.map((r: Record<string, string>) => ({ taskId: r.task_id, requirementId: r.requirement_id }));
  const issueLinks = (
    await db.query(
      `SELECT il.issue_id, il.target_type, il.target_id FROM issue_links il
       JOIN issues i ON i.id = il.issue_id AND i.project_id = $1
       WHERE il.deleted_at IS NULL`,
      [projectId],
    )
  ).rows.map((r: Record<string, string>) => ({ issueId: r.issue_id, targetType: r.target_type, targetId: r.target_id }));
  const taskDependencies = (
    await db.query(`SELECT * FROM task_dependencies WHERE project_id = $1`, [projectId])
  ).rows.map((r: Record<string, unknown>) => ({
    id: r.id as string,
    sourceTaskId: r.source_task_id as string,
    targetTaskId: r.target_task_id as string,
    relationType: r.relation_type as string,
    description: (r.description as string | null) ?? null,
  }));
  const conflicts = (
    await db.query(`SELECT * FROM conflicts WHERE project_id = $1 AND status = 'open'`, [projectId])
  ).rows.map((r: Record<string, unknown>) => ({
    id: r.id as string,
    conflictType: r.conflict_type as string,
    severity: r.severity as string,
    taskIds: (r.task_ids as string[]) ?? [],
    areaType: (r.area_type as string | null) ?? null,
    areaIdentifier: (r.area_identifier as string | null) ?? null,
  }));

  const mapFor = (entityType: string): Map<string, EntityRow> => {
    switch (entityType) {
      case 'requirement': return requirements;
      case 'feature': return features;
      case 'design_doc': return designs;
      case 'contract': return contracts;
      case 'task': return tasks;
      case 'changeset': return changesets;
      case 'issue': return issues;
      default: return new Map();
    }
  };

  const colorOf = (entityType: string, id: string): ColorCategory => {
    const row = mapFor(entityType).get(id);
    return row ? statusColor(entityType, row.status as string) : 'gray';
  };

  // 聚合缓存：task / design / feature / requirement 自底向上计算
  const aggCache = new Map<string, ColorCategory>();
  const aggOf = (entityType: string, id: string): ColorCategory => {
    const key = `${entityType}:${id}`;
    const cached = aggCache.get(key);
    if (cached) return cached;
    let result: ColorCategory;
    switch (entityType) {
      case 'task': {
        const colors: ColorCategory[] = [colorOf('task', id)];
        // superseded 为被新提交替代的历史 ChangeSet，不参与聚合（否则灰色会永久压过修复后的绿色）
        for (const cs of changesets.values()) {
          if (cs.task_id === id && cs.status !== 'superseded') colors.push(colorOf('changeset', cs.id));
        }
        // wont_fix/duplicate/invalid 为已了结的灰色 Issue，同样不参与聚合
        for (const l of issueLinks) {
          if (l.targetType !== 'task' || l.targetId !== id) continue;
          const issueStatus = issues.get(l.issueId)?.status as string | undefined;
          if (issueStatus && ['wont_fix', 'duplicate', 'invalid'].includes(issueStatus)) continue;
          colors.push(colorOf('issue', l.issueId));
        }
        result = rollupColors(colors);
        break;
      }
      case 'design_doc': {
        const colors: ColorCategory[] = [colorOf('design_doc', id)];
        for (const c of contracts.values()) if (c.design_doc_id === id) colors.push(colorOf('contract', c.id));
        result = rollupColors(colors);
        break;
      }
      case 'feature': {
        const colors: ColorCategory[] = [colorOf('feature', id)];
        for (const fd of featureDesigns) if (fd.featureId === id) colors.push(aggOf('design_doc', fd.designDocId));
        for (const ft of featureTasks) if (ft.featureId === id) colors.push(aggOf('task', ft.taskId));
        result = rollupColors(colors);
        break;
      }
      case 'requirement': {
        const colors: ColorCategory[] = [colorOf('requirement', id)];
        for (const rf of requirementFeatures) if (rf.requirementId === id) colors.push(aggOf('feature', rf.featureId));
        for (const tr of taskRequirements) if (tr.requirementId === id) colors.push(aggOf('task', tr.taskId));
        result = rollupColors(colors);
        break;
      }
      default:
        result = colorOf(entityType, id);
    }
    aggCache.set(key, result);
    return result;
  };

  return {
    requirements, features, designs, contracts, tasks, changesets, issues,
    requirementFeatures, featureDesigns, featureTasks, taskRequirements,
    issueLinks, taskDependencies, conflicts,
    colorOf, aggOf,
  };
}
