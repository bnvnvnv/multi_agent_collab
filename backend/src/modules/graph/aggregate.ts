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

/** Internal claim facts used only to derive the compact canvas worker summaries. */
export interface ActiveWorkerClaim {
  sourceId: string;
  workType: string;
  targetType: string;
  targetId: string;
  reviewTargetType: string | null;
  reviewTargetId: string | null;
  reviewTargetStage: string | null;
  agentId: string | null;
  displayName: string;
  agentRole: string | null;
  claimedAt: unknown;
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
  issueLinks: Array<{ issueId: string; targetType: string; targetId: string; relationType: string }>;
  taskDependencies: Array<{
    id: string; sourceTaskId: string; targetTaskId: string; relationType: string; description: string | null;
  }>;
  conflicts: Array<{ id: string; conflictType: string; severity: string; taskIds: string[]; areaType: string | null; areaIdentifier: string | null }>;
  /** Active, unexpired execution claims. Account and credential identifiers are deliberately omitted. */
  activeWorkerClaims: ActiveWorkerClaim[];
  /** 自身颜色。 */
  colorOf(entityType: string, id: string): ColorCategory;
  /** 上卷聚合颜色。 */
  aggOf(entityType: string, id: string): ColorCategory;
}

export async function loadProjectEntities(db: Queryable, projectId: string): Promise<ProjectEntities> {
  const rowsToMap = (rows: EntityRow[]) => new Map(rows.map((r) => [r.id, r]));
  const requirements = rowsToMap(
    (
      await db.query(
        `SELECT id, title, status, priority, seq, version, created_at
         FROM requirements WHERE project_id = $1 AND deleted_at IS NULL`,
        [projectId],
      )
    ).rows,
  );
  const features = rowsToMap(
    (
      await db.query(
        `SELECT id, title, status, seq, created_at
         FROM features WHERE project_id = $1 AND deleted_at IS NULL`,
        [projectId],
      )
    ).rows,
  );
  const designs = rowsToMap(
    (
      await db.query(
        `SELECT id, title, status, created_at
         FROM design_docs WHERE project_id = $1 AND deleted_at IS NULL`,
        [projectId],
      )
    ).rows,
  );
  const contracts = rowsToMap(
    (
      await db.query(
        `SELECT id, design_doc_id, name, status, created_at
         FROM contracts WHERE project_id = $1 AND deleted_at IS NULL`,
        [projectId],
      )
    ).rows,
  );
  const tasks = rowsToMap(
    (
      await db.query(
        `SELECT task.id, task.title, task.status, task.priority, task.seq, task.version,
                task.assignee_agent_id, agent.name AS assignee_agent_name, task.created_at
         FROM tasks task
         LEFT JOIN agent_identities agent ON agent.id = task.assignee_agent_id
         WHERE task.project_id = $1 AND task.deleted_at IS NULL`,
        [projectId],
      )
    ).rows,
  );
  const changesets = rowsToMap(
    (
      await db.query(
        `SELECT id, task_id, repository_id, diff_summary, status, seq, submitted_at
         FROM changesets WHERE project_id = $1`,
        [projectId],
      )
    ).rows,
  );
  const issues = rowsToMap(
    (
      await db.query(
        `SELECT id, title, status, severity, seq, source_type, source_id, created_at
         FROM issues WHERE project_id = $1`,
        [projectId],
      )
    ).rows,
  );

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
      `SELECT il.issue_id, il.target_type, il.target_id, il.relation_type FROM issue_links il
       JOIN issues i ON i.id = il.issue_id AND i.project_id = $1
       WHERE il.deleted_at IS NULL`,
      [projectId],
    )
  ).rows.map((r: Record<string, string>) => ({
    issueId: r.issue_id,
    targetType: r.target_type,
    targetId: r.target_id,
    relationType: r.relation_type,
  }));
  const taskDependencies = (
    await db.query(
      `SELECT id, source_task_id, target_task_id, relation_type, description
       FROM task_dependencies WHERE project_id = $1`,
      [projectId],
    )
  ).rows.map((r: Record<string, unknown>) => ({
    id: r.id as string,
    sourceTaskId: r.source_task_id as string,
    targetTaskId: r.target_task_id as string,
    relationType: r.relation_type as string,
    description: (r.description as string | null) ?? null,
  }));
  const conflicts = (
    await db.query(
      `SELECT id, conflict_type, severity, task_ids, area_type, area_identifier
       FROM conflicts WHERE project_id = $1 AND status IN ('open','acknowledged')`,
      [projectId],
    )
  ).rows.map((r: Record<string, unknown>) => ({
    id: r.id as string,
    conflictType: r.conflict_type as string,
    severity: r.severity as string,
    taskIds: (r.task_ids as string[]) ?? [],
    areaType: (r.area_type as string | null) ?? null,
    areaIdentifier: (r.area_identifier as string | null) ?? null,
  }));
  const activeWorkerClaims = (
    await db.query(
      `SELECT active.*
       FROM (
         SELECT wa.id AS source_id, wa.work_type, wa.target_type, wa.target_id,
                round.target_type AS review_target_type, round.target_id AS review_target_id,
                round.target_stage AS review_target_stage,
                wa.agent_id,
                COALESCE(agent.name, account.display_name, '未命名执行者') AS display_name,
                agent.role AS agent_role, wa.created_at AS claimed_at
         FROM work_assignments wa
         LEFT JOIN accounts account ON account.id = wa.account_id
         LEFT JOIN agent_identities agent ON agent.id = wa.agent_id
         LEFT JOIN review_rounds round
           ON wa.work_type = 'review'
          AND wa.work_key = concat('review:', round.target_id::text, ':', round.id::text)
         WHERE wa.project_id = $1 AND wa.status = 'active' AND wa.expires_at > now()

         UNION ALL

         SELECT lease.id AS source_id, 'dev'::text AS work_type, 'task'::text AS target_type,
                task.id AS target_id, NULL::text AS review_target_type,
                NULL::uuid AS review_target_id, NULL::text AS review_target_stage,
                COALESCE(lease.agent_id, task.assignee_agent_id) AS agent_id,
                COALESCE(lease_agent.name, assignee.name, account.display_name, '未命名执行者') AS display_name,
                COALESCE(lease_agent.role, assignee.role) AS agent_role, lease.locked_at AS claimed_at
         FROM task_leases lease
         JOIN tasks task ON task.id = lease.task_id AND task.project_id = $1 AND task.deleted_at IS NULL
         LEFT JOIN accounts account ON account.id = lease.account_id
         LEFT JOIN agent_identities lease_agent ON lease_agent.id = lease.agent_id
         LEFT JOIN agent_identities assignee ON assignee.id = task.assignee_agent_id
         WHERE lease.status = 'active' AND lease.expires_at > now()
       ) active
       ORDER BY active.claimed_at, active.source_id`,
      [projectId],
    )
  ).rows.map((r: Record<string, unknown>) => ({
    sourceId: r.source_id as string,
    workType: r.work_type as string,
    targetType: r.target_type as string,
    targetId: r.target_id as string,
    reviewTargetType: (r.review_target_type as string | null) ?? null,
    reviewTargetId: (r.review_target_id as string | null) ?? null,
    reviewTargetStage: (r.review_target_stage as string | null) ?? null,
    agentId: (r.agent_id as string | null) ?? null,
    displayName: r.display_name as string,
    agentRole: (r.agent_role as string | null) ?? null,
    claimedAt: r.claimed_at,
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

  const append = (index: Map<string, string[]>, key: string, value: string) => {
    const values = index.get(key) ?? [];
    values.push(value);
    index.set(key, values);
  };
  const changesetIdsByTask = new Map<string, string[]>();
  const issueIdsByTask = new Map<string, string[]>();
  const contractIdsByDesign = new Map<string, string[]>();
  const designIdsByFeature = new Map<string, string[]>();
  const taskIdsByFeature = new Map<string, string[]>();
  const featureIdsByRequirement = new Map<string, string[]>();
  const taskIdsByRequirement = new Map<string, string[]>();
  for (const changeset of changesets.values()) append(changesetIdsByTask, String(changeset.task_id), changeset.id);
  for (const link of issueLinks) {
    if (link.targetType === 'task') append(issueIdsByTask, link.targetId, link.issueId);
  }
  for (const contract of contracts.values()) {
    if (contract.design_doc_id) append(contractIdsByDesign, String(contract.design_doc_id), contract.id);
  }
  for (const relation of featureDesigns) append(designIdsByFeature, relation.featureId, relation.designDocId);
  for (const relation of featureTasks) append(taskIdsByFeature, relation.featureId, relation.taskId);
  for (const relation of requirementFeatures) {
    append(featureIdsByRequirement, relation.requirementId, relation.featureId);
  }
  for (const relation of taskRequirements) {
    append(taskIdsByRequirement, relation.requirementId, relation.taskId);
  }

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
        for (const changesetId of changesetIdsByTask.get(id) ?? []) {
          if (changesets.get(changesetId)?.status !== 'superseded') {
            colors.push(colorOf('changeset', changesetId));
          }
        }
        // wont_fix/duplicate/invalid 为已了结的灰色 Issue，同样不参与聚合
        for (const issueId of issueIdsByTask.get(id) ?? []) {
          const issueStatus = issues.get(issueId)?.status as string | undefined;
          if (issueStatus && ['wont_fix', 'duplicate', 'invalid'].includes(issueStatus)) continue;
          colors.push(colorOf('issue', issueId));
        }
        result = rollupColors(colors);
        break;
      }
      case 'design_doc': {
        const colors: ColorCategory[] = [colorOf('design_doc', id)];
        for (const contractId of contractIdsByDesign.get(id) ?? []) colors.push(colorOf('contract', contractId));
        result = rollupColors(colors);
        break;
      }
      case 'feature': {
        const colors: ColorCategory[] = [colorOf('feature', id)];
        for (const designDocId of designIdsByFeature.get(id) ?? []) colors.push(aggOf('design_doc', designDocId));
        for (const taskId of taskIdsByFeature.get(id) ?? []) colors.push(aggOf('task', taskId));
        result = rollupColors(colors);
        break;
      }
      case 'requirement': {
        const colors: ColorCategory[] = [colorOf('requirement', id)];
        for (const featureId of featureIdsByRequirement.get(id) ?? []) colors.push(aggOf('feature', featureId));
        for (const taskId of taskIdsByRequirement.get(id) ?? []) colors.push(aggOf('task', taskId));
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
    issueLinks, taskDependencies, conflicts, activeWorkerClaims,
    colorOf, aggOf,
  };
}
