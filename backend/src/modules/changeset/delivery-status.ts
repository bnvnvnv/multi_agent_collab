import type pg from 'pg';
import type { AuthContext } from '../../common/auth.js';
import { writeTimeline } from '../../common/infra.js';
import { recomputeUpstreamStatus } from '../../common/upstream-status.js';

/**
 * 交付链路展示状态推导（07_STATE_TRANSITION_RULES §8）：
 * ChangeSet 提交后，代码评审与测试并行进行，任务对外展示状态由服务端按优先级推导。
 */

/** 提交 ChangeSet 之后、done 之前的交付链路状态：展示状态可被重算。 */
export const DELIVERY_STATES = [
  'changeset_submitted', 'ci_running', 'code_reviewing', 'testing', 'test_failed', 'review_failed', 'passed',
];

/** 任务当前活跃（非 superseded）的 ChangeSet；同任务最多一条。 */
export async function getActiveChangeset(db: pg.Pool | pg.PoolClient, taskId: string) {
  return (
    await db.query(
      `SELECT * FROM changesets WHERE task_id = $1 AND status <> 'superseded'
       ORDER BY submitted_at DESC LIMIT 1`,
      [taskId],
    )
  ).rows[0];
}

/** 活跃 ChangeSet 上各 required 测试用例的最新执行结果。 */
export async function requiredCaseLatestRuns(
  db: pg.Pool | pg.PoolClient,
  taskId: string,
  changesetId: string,
): Promise<Array<{ id: string; title: string; latest_status: string | null }>> {
  return (
    await db.query(
      `SELECT tc.id, tc.title,
              (SELECT tr.status FROM test_runs tr
                WHERE tr.test_case_id = tc.id AND tr.changeset_id = $2
                ORDER BY tr.executed_at DESC LIMIT 1) AS latest_status
       FROM test_cases tc
       WHERE tc.task_id = $1 AND tc.is_required AND tc.status = 'active'`,
      [taskId, changesetId],
    )
  ).rows;
}

/**
 * 07 §8 推导优先级：
 * 任一 required 测试 failed → test_failed；评审打回/拒绝 → review_failed；
 * 评审未 approved → code_reviewing；required 测试未全 passed → testing；否则 passed。
 * 无活跃 ChangeSet 返回 null（不在推导范围）。
 */
export async function computeDeliveryStatus(db: pg.Pool | pg.PoolClient, taskId: string): Promise<string | null> {
  const cs = await getActiveChangeset(db, taskId);
  if (!cs) return null;
  const cases = await requiredCaseLatestRuns(db, taskId, cs.id);
  if (cases.some((c) => c.latest_status === 'failed')) return 'test_failed';
  if (cs.review_status === 'changes_requested' || cs.review_status === 'rejected') return 'review_failed';
  if (cs.review_status !== 'approved') return 'code_reviewing';
  if (!cases.every((c) => c.latest_status === 'passed')) return 'testing';
  return 'passed';
}

/**
 * 重算任务展示状态并联动上游（必须在写事务内调用）。
 * 仅当任务处于交付链路状态时生效；变化时写对应 timeline 事件。
 */
export async function recomputeDeliveryStatus(
  client: pg.PoolClient,
  auth: AuthContext,
  taskId: string,
): Promise<Record<string, unknown>> {
  const task = (
    await client.query(`SELECT * FROM tasks WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`, [taskId])
  ).rows[0];
  if (!task || !DELIVERY_STATES.includes(task.status)) return task;
  const next = await computeDeliveryStatus(client, taskId);
  if (!next || next === task.status) return task;
  const updated = (
    await client.query(`UPDATE tasks SET status = $2, updated_at = now() WHERE id = $1 RETURNING *`, [taskId, next])
  ).rows[0];
  const eventType =
    next === 'test_failed' ? 'task.test_failed' : next === 'review_failed' ? 'task.review_failed' : 'task.updated';
  await writeTimeline(client, auth, {
    projectId: task.project_id,
    eventType,
    targetType: 'task',
    targetId: taskId,
    summary: `任务「${task.title}」展示状态：${task.status} → ${next}`,
    payload: { fromStatus: task.status, toStatus: next, reason: 'delivery_recompute' },
  });
  await recomputeUpstreamStatus(client, auth, { taskId });
  return updated;
}
