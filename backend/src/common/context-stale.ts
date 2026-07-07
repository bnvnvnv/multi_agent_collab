import type pg from 'pg';
import type { AuthContext } from './auth.js';
import { writeTimeline } from './infra.js';
import { assertTransition } from './state-machine.js';
import { recomputeUpstreamStatus } from './upstream-status.js';

/**
 * 上下文过期传播（07 §12 / 对抗审核 P1：PATCH 需求/设计同样要传播 stale）。
 * 变更请求 accept 与 requirement/design 直接 PATCH 共用。
 */

/** 需要标记 context_stale 的任务状态（开发进行中，07 §12）。 */
export const STALE_ELIGIBLE_TASK_STATUSES = [
  'claimed', 'in_progress', 'changeset_submitted', 'ci_running',
  'code_reviewing', 'testing', 'test_failed', 'review_failed',
];

/**
 * 把一组任务标记为 context_stale（存 previous_status），并把其上下文快照置 stale。
 * 只处理处于 STALE_ELIGIBLE 状态的任务；必须在写事务内调用。返回实际标记的任务 id。
 */
export async function markTasksContextStale(
  client: pg.PoolClient,
  auth: AuthContext,
  projectId: string,
  taskIds: string[],
  reason: { summary: (title: string) => string; payload?: Record<string, unknown> },
): Promise<string[]> {
  const staleTasks: string[] = [];
  for (const taskId of taskIds) {
    const task = (
      await client.query(`SELECT * FROM tasks WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`, [taskId])
    ).rows[0];
    if (!task || !STALE_ELIGIBLE_TASK_STATUSES.includes(task.status)) continue;
    const next = assertTransition('task', task.status, 'mark_context_stale');
    await client.query(
      `UPDATE tasks SET status = $2, previous_status = $3, updated_at = now() WHERE id = $1`,
      [task.id, next, task.status],
    );
    await client.query(`UPDATE context_snapshots SET is_stale = true WHERE task_id = $1`, [task.id]);
    await writeTimeline(client, auth, {
      projectId,
      eventType: 'task.context_stale',
      targetType: 'task',
      targetId: task.id,
      summary: reason.summary(task.title as string),
      payload: { fromStatus: task.status, toStatus: next, ...(reason.payload ?? {}) },
    });
    await recomputeUpstreamStatus(client, auth, { taskId: task.id });
    staleTasks.push(task.id);
  }
  return staleTasks;
}
