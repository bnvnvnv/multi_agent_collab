import { Router } from 'express';
import { z } from 'zod';
import type pg from 'pg';
import { getPool, withTransaction } from '../../database/db.js';
import { assertProjectRole, requireScope, type AuthContext } from '../../common/auth.js';
import { Errors } from '../../common/errors.js';
import { h, parseBody, parsePagination, listResponse, pathParam } from '../../common/http.js';
import { writeTimeline } from '../../common/infra.js';
import { repositoryPathScopeCoversScope, repositoryPathScopesOverlap } from '../../common/path-scope.js';

export const conflictRouter = Router();

/** 合法的影响范围类型（08_CONFLICT_DETECTION §2）。 */
const AREA_TYPES = ['api', 'class', 'table', 'page', 'job', 'config', 'path'];

/** 参与冲突检测的"活跃"任务状态（08 §6 伪代码）。 */
const CONFLICT_ACTIVE_TASK_STATUSES = [
  'ready', 'claimed', 'in_progress', 'changeset_submitted',
  'ci_running', 'code_reviewing', 'testing', 'review_failed', 'test_failed',
];

/**
 * 影响范围重叠判断（08 §7）：非 path 精确匹配；path 支持目录通配（src/a/* 覆盖 src/a/b/*）。
 */
export function areaOverlaps(areaType: string, a: string, b: string): boolean {
  return areaType === 'path' ? repositoryPathScopesOverlap(a, b) : a === b;
}

/** Directional ChangeSet scope check: the task declaration must contain the submitted area. */
export function areaCovers(areaType: string, declared: string, submitted: string): boolean {
  return areaType === 'path' ? repositoryPathScopeCoversScope(declared, submitted) : declared === submitted;
}

/**
 * area_type × change_type 组合 → 冲突类型与严重性（08 §4）：
 * 同表且双方都是 create/delete（迁移顺序敏感）判 migration_conflict；job/config 归入类级冲突。
 */
function classifyConflict(
  areaType: string,
  changeA: string,
  changeB: string,
): { conflictType: string; severity: string } {
  switch (areaType) {
    case 'api':
      return { conflictType: 'same_api_modify', severity: 'high' };
    case 'table':
      if (['create', 'delete'].includes(changeA) && ['create', 'delete'].includes(changeB)) {
        return { conflictType: 'migration_conflict', severity: 'critical' };
      }
      return { conflictType: 'same_table_modify', severity: 'high' };
    case 'page':
      return { conflictType: 'same_page_modify', severity: 'medium' };
    case 'path':
      return { conflictType: 'broad_path_overlap', severity: 'medium' };
    // class / job / config：类级共享代码或配置冲突
    default:
      return { conflictType: 'same_class_modify', severity: 'medium' };
  }
}

/** 解析 "{areaType}:{areaKey}" 字符串（ChangeSet.changedAreas 输入格式）。 */
export function parseAreaString(area: string): { areaType: string; areaKey: string } {
  const idx = area.indexOf(':');
  const areaType = idx > 0 ? area.slice(0, idx) : '';
  const areaKey = idx > 0 ? area.slice(idx + 1) : '';
  if (!AREA_TYPES.includes(areaType) || !areaKey) {
    throw Errors.validation(`changedAreas 格式错误，应为 {areaType}:{areaKey}：${area}`, { area });
  }
  return { areaType, areaKey };
}

/**
 * 任务影响范围冲突检测（08 §6）：与同项目其他活跃任务按 (area_type, area_key 重叠) 比对，
 * 双方 change_type 均为写操作时按组合判定冲突类型；同一对任务同一范围只保留一条 open 记录。
 * 必须在任务创建/修改影响范围的同一事务内调用。
 */
export async function detectConflicts(client: pg.PoolClient, auth: AuthContext, taskId: string): Promise<number> {
  const task = (
    await client.query(`SELECT id, project_id, title FROM tasks WHERE id = $1 AND deleted_at IS NULL`, [taskId])
  ).rows[0];
  if (!task) return 0;
  const areas = (
    await client.query(`SELECT area_type, area_key, change_type FROM impact_areas WHERE task_id = $1`, [taskId])
  ).rows;
  if (!areas.length) return 0;

  const candidates = (
    await client.query(
      `SELECT ia.task_id, ia.area_type, ia.area_key, ia.change_type, t.title, t.status
       FROM impact_areas ia
       JOIN tasks t ON t.id = ia.task_id AND t.deleted_at IS NULL
       WHERE ia.project_id = $1 AND ia.task_id <> $2
         AND ia.change_type <> 'read' AND t.status = ANY($3)`,
      [task.project_id, taskId, CONFLICT_ACTIVE_TASK_STATUSES],
    )
  ).rows;

  let detected = 0;
  for (const area of areas) {
    if (area.change_type === 'read') continue;
    for (const other of candidates) {
      if (other.area_type !== area.area_type) continue;
      if (!areaOverlaps(area.area_type, area.area_key, other.area_key)) continue;
      const { conflictType, severity } = classifyConflict(area.area_type, area.change_type, other.change_type);
      const pair = [taskId, other.task_id].sort();
      // 去重：同一对任务在同一范围类型上只保留一条 open 冲突
      const existing = (
        await client.query(
          `SELECT id FROM conflicts
           WHERE project_id = $1 AND conflict_type = $2 AND area_type = $3
             AND status = 'open' AND task_ids @> $4::uuid[] AND task_ids <@ $4::uuid[]`,
          [task.project_id, conflictType, area.area_type, pair],
        )
      ).rows[0];
      if (existing) continue;
      const conflict = (
        await client.query(
          `INSERT INTO conflicts (project_id, conflict_type, area_type, area_identifier, task_ids, severity, detail)
           VALUES ($1,$2,$3,$4,$5::uuid[],$6,$7) RETURNING id`,
          [
            task.project_id, conflictType, area.area_type, area.area_key, pair, severity,
            JSON.stringify({
              tasks: [
                { taskId, title: task.title, areaKey: area.area_key, changeType: area.change_type },
                { taskId: other.task_id, title: other.title, areaKey: other.area_key, changeType: other.change_type },
              ],
            }),
          ],
        )
      ).rows[0];
      await writeTimeline(client, auth, {
        projectId: task.project_id,
        eventType: 'conflict.detected',
        targetType: 'conflict',
        targetId: conflict.id,
        summary: `检测到冲突（${conflictType}）：任务「${task.title}」与「${other.title}」在 ${area.area_type}:${area.area_key} 重叠`,
        payload: { conflictType, severity, taskIds: pair, areaType: area.area_type, areaKey: area.area_key },
      });
      detected += 1;
    }
  }
  return detected;
}

/**
 * ChangeSet 超范围检查（08 §10）：changedAreas 与任务声明的 impact_areas 比对，
 * 超出部分不阻断提交，返回 undeclaredAreas 供响应 warning，并写 out_of_scope 冲突 + timeline。
 */
/** 计算 ChangeSet 超出任务声明范围的部分（纯计算，不写库），供默认阻断预检使用。 */
export async function computeUndeclaredAreas(
  client: pg.PoolClient,
  taskId: string,
  changedAreas: string[],
): Promise<string[]> {
  if (!changedAreas.length) return [];
  const declared = (
    await client.query(`SELECT area_type, area_key, change_type FROM impact_areas WHERE task_id = $1`, [taskId])
  ).rows;
  const undeclared: string[] = [];
  for (const raw of changedAreas) {
    const { areaType, areaKey } = parseAreaString(raw);
    const matched = declared.some(
      (d) => d.change_type !== 'read'
        && d.area_type === areaType
        && areaCovers(areaType, d.area_key, areaKey),
    );
    if (!matched) undeclared.push(raw);
  }
  return undeclared;
}

export async function checkOutOfScopeAreas(
  client: pg.PoolClient,
  auth: AuthContext,
  task: { id: string; project_id: string; title: string },
  changesetId: string,
  changedAreas: string[],
): Promise<string[]> {
  const undeclared = await computeUndeclaredAreas(client, task.id, changedAreas);
  for (const raw of undeclared) {
    const { areaType, areaKey } = parseAreaString(raw);
    // 去重：同任务同范围只保留一条 open 的 out_of_scope 记录
    const existing = (
      await client.query(
        `SELECT id FROM conflicts
         WHERE project_id = $1 AND conflict_type = 'out_of_scope' AND area_type = $2
           AND area_identifier = $3 AND status = 'open' AND task_ids @> $4::uuid[]`,
        [task.project_id, areaType, areaKey, [task.id]],
      )
    ).rows[0];
    if (existing) continue;
    const conflict = (
      await client.query(
        `INSERT INTO conflicts (project_id, conflict_type, area_type, area_identifier, task_ids, severity, detail)
         VALUES ($1,'out_of_scope',$2,$3,$4::uuid[],'medium',$5) RETURNING id`,
        [task.project_id, areaType, areaKey, [task.id], JSON.stringify({ changesetId, area: raw })],
      )
    ).rows[0];
    await writeTimeline(client, auth, {
      projectId: task.project_id,
      eventType: 'conflict.detected',
      targetType: 'conflict',
      targetId: conflict.id,
      summary: `任务「${task.title}」的 ChangeSet 修改了边界外范围 ${raw}`,
      payload: { conflictType: 'out_of_scope', changesetId, area: raw, taskId: task.id },
    });
  }
  return undeclared;
}

function toConflict(r: Record<string, unknown>) {
  return {
    id: r.id, projectId: r.project_id, conflictType: r.conflict_type,
    areaType: r.area_type, areaIdentifier: r.area_identifier,
    taskIds: r.task_ids, severity: r.severity, status: r.status,
    detail: r.detail, detectedAt: r.detected_at, resolvedAt: r.resolved_at ?? null,
  };
}

/**
 * 任务达到 done 时自动解除其全部未解决冲突（R2 P1"冲突只生不灭"闭环）：
 * 检测只针对活跃任务，任务离开活跃集后并行修改风险即消失，残留 open 记录会
 * 永久把对方任务挡在 claimable 列表之外。必须在 complete 的同一事务内调用。
 */
export async function resolveConflictsForTask(
  client: pg.PoolClient,
  auth: AuthContext,
  task: { id: string; project_id: string; title: string },
  reason: string,
): Promise<number> {
  const rows = (
    await client.query(
      `UPDATE conflicts SET status = 'resolved', resolved_at = now(), updated_at = now(),
         detail = detail || $2::jsonb
       WHERE project_id = $3 AND status <> 'resolved' AND task_ids @> ARRAY[$1::uuid]
       RETURNING id, conflict_type`,
      [
        task.id,
        JSON.stringify({ resolution: { auto: true, reason, taskId: task.id, at: new Date().toISOString() } }),
        task.project_id,
      ],
    )
  ).rows;
  for (const c of rows) {
    await writeTimeline(client, auth, {
      projectId: task.project_id,
      eventType: 'conflict.resolved',
      targetType: 'conflict',
      targetId: c.id as string,
      summary: `冲突自动解除（${c.conflict_type}）：任务「${task.title}」${reason}`,
      payload: { conflictType: c.conflict_type, taskId: task.id, auto: true, reason },
    });
  }
  return rows.length;
}

/** 加载冲突并校验项目写权限（resolve/acknowledge 共用）。 */
async function loadConflictForUpdate(client: pg.PoolClient, auth: AuthContext, conflictId: string) {
  const row = (await client.query(`SELECT * FROM conflicts WHERE id = $1 FOR UPDATE`, [conflictId])).rows[0];
  if (!row) throw Errors.notFound('冲突', conflictId);
  await assertProjectRole(client, auth, row.project_id, 'write');
  return row;
}

/** 确认冲突（open → acknowledged）：表示已有人知晓并在协调，但尚未消除。 */
conflictRouter.post(
  '/conflicts/:conflictId/acknowledge',
  h(async (req, res) => {
    requireScope(req.auth, 'conflict', 'update');
    const body = parseBody(z.object({ note: z.string().max(2000).optional() }), req.body ?? {});
    const result = await withTransaction(async (client) => {
      const row = await loadConflictForUpdate(client, req.auth, pathParam(req, 'conflictId'));
      if (row.status !== 'open') {
        throw Errors.invalidState(`冲突当前状态为 ${row.status}，不允许执行 acknowledge`, {
          conflictId: row.id, currentStatus: row.status,
        });
      }
      const updated = (
        await client.query(
          `UPDATE conflicts SET status = 'acknowledged', updated_at = now(), detail = detail || $2::jsonb
           WHERE id = $1 RETURNING *`,
          [row.id, JSON.stringify({ acknowledgement: { note: body.note ?? null, byAccountId: req.auth.accountId, at: new Date().toISOString() } })],
        )
      ).rows[0];
      await writeTimeline(client, req.auth, {
        projectId: row.project_id,
        eventType: 'conflict.acknowledged',
        targetType: 'conflict',
        targetId: row.id,
        summary: `冲突已确认（${row.conflict_type}）${body.note ? `：${body.note}` : ''}`,
        payload: { conflictType: row.conflict_type, taskIds: row.task_ids, note: body.note ?? null },
      });
      return toConflict(updated);
    });
    res.json(result);
  }),
);

/** 解决冲突（open/acknowledged → resolved）：解除后不再拉黑 claimable，也不再出现在 blockedBy。 */
conflictRouter.post(
  '/conflicts/:conflictId/resolve',
  h(async (req, res) => {
    requireScope(req.auth, 'conflict', 'update');
    const body = parseBody(z.object({ note: z.string().max(2000).optional() }), req.body ?? {});
    const result = await withTransaction(async (client) => {
      const row = await loadConflictForUpdate(client, req.auth, pathParam(req, 'conflictId'));
      if (row.status === 'resolved') {
        throw Errors.invalidState('冲突已解决，不能重复 resolve', { conflictId: row.id, currentStatus: row.status });
      }
      const updated = (
        await client.query(
          `UPDATE conflicts SET status = 'resolved', resolved_at = now(), updated_at = now(),
             detail = detail || $2::jsonb WHERE id = $1 RETURNING *`,
          [row.id, JSON.stringify({ resolution: { note: body.note ?? null, byAccountId: req.auth.accountId, at: new Date().toISOString() } })],
        )
      ).rows[0];
      await writeTimeline(client, req.auth, {
        projectId: row.project_id,
        eventType: 'conflict.resolved',
        targetType: 'conflict',
        targetId: row.id,
        summary: `冲突已解决（${row.conflict_type}）${body.note ? `：${body.note}` : ''}`,
        payload: { conflictType: row.conflict_type, taskIds: row.task_ids, note: body.note ?? null },
      });
      return toConflict(updated);
    });
    res.json(result);
  }),
);

conflictRouter.get(
  '/graph/projects/:projectId/conflicts',
  h(async (req, res) => {
    const projectId = pathParam(req, 'projectId');
    await assertProjectRole(getPool(), req.auth, projectId, 'read');
    const p = parsePagination(req);
    const params: unknown[] = [projectId];
    let where = `project_id = $1`;
    const status = typeof req.query.status === 'string' ? req.query.status : null;
    if (status) {
      params.push(status);
      where += ` AND status = $${params.length}`;
    }
    const total = (await getPool().query(`SELECT count(*)::int AS n FROM conflicts WHERE ${where}`, params)).rows[0].n;
    const rows = (
      await getPool().query(
        `SELECT * FROM conflicts WHERE ${where} ORDER BY detected_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, p.pageSize, p.offset],
      )
    ).rows;
    // 附带双方任务摘要，供冲突视图展示
    const taskIds = [...new Set(rows.flatMap((r) => r.task_ids as string[]))];
    const tasks = taskIds.length
      ? (await getPool().query(`SELECT id, title, status, assignee_account_id FROM tasks WHERE id = ANY($1::uuid[])`, [taskIds])).rows
      : [];
    const taskMap = new Map(tasks.map((t) => [t.id, { id: t.id, title: t.title, status: t.status, assigneeAccountId: t.assignee_account_id }]));
    const items = rows.map((r) => ({
      ...toConflict(r),
      tasks: (r.task_ids as string[]).map((id) => taskMap.get(id)).filter(Boolean),
    }));
    res.json(listResponse(items, total, p));
  }),
);
