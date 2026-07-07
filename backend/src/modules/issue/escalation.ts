import type pg from 'pg';
import type { AuthContext } from '../../common/auth.js';
import { writeTimeline } from '../../common/infra.js';
import { assertTransition, allowedCommands } from '../../common/state-machine.js';
import { recomputeUpstreamStatus } from '../../common/upstream-status.js';
import { insertIssue } from './issue.controller.js';

/** 打回循环升级上限（对抗审核 P1）：supersede / verify_fail 达到该次数即自动阻塞任务。 */
export const ESCALATION_LIMIT = 3;

/**
 * 打回循环超限升级：任务自动 blocked（记录 previous_status）+ 创建 critical
 * Issue（source_type='escalation'）+ timeline。必须在写事务内调用。
 * 任务当前状态不允许 block（如已 blocked）时只建 Issue 不改状态。
 */
export async function escalateAndBlockTask(
  client: pg.PoolClient,
  auth: AuthContext,
  task: Record<string, unknown>,
  reason: string,
  payload: Record<string, unknown> = {},
): Promise<{ issueId: string; taskStatus: string }> {
  const taskId = task.id as string;
  const projectId = task.project_id as string;
  let taskStatus = task.status as string;
  if (allowedCommands('task', taskStatus).includes('block')) {
    const target = assertTransition('task', taskStatus, 'block');
    await client.query(
      `UPDATE tasks SET status = $2, previous_status = $3, updated_at = now() WHERE id = $1`,
      [taskId, target, taskStatus],
    );
    await writeTimeline(client, auth, {
      projectId,
      eventType: 'task.blocked',
      targetType: 'task',
      targetId: taskId,
      summary: `任务「${task.title}」打回循环超限自动阻塞：${reason}`,
      payload: { fromStatus: taskStatus, toStatus: target, reason, ...payload, actorDisplayName: 'system' },
    });
    taskStatus = target;
  }
  const issue = await insertIssue(client, auth, {
    projectId,
    title: `打回循环超限：任务「${task.title}」需要人工介入`,
    description: reason,
    sourceType: 'escalation',
    sourceId: taskId,
    severity: 'critical',
    ownerAccountId: (task.assignee_account_id as string | null) ?? null,
    ownerAgentId: (task.assignee_agent_id as string | null) ?? null,
    links: [{ targetType: 'task', targetId: taskId, relationType: 'escalated_from' }],
  });
  await recomputeUpstreamStatus(client, auth, { taskId });
  return { issueId: issue.id as string, taskStatus };
}
