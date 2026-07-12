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
): Promise<Array<{ id: string; title: string; latest_status: string | null; machine_verifiable: boolean; latest_machine: boolean | null }>> {
  return (
    await db.query(
      `SELECT tc.id, tc.title, (tc.execution_spec IS NOT NULL) AS machine_verifiable,
              latest.status AS latest_status, latest.machine_verified AS latest_machine
       FROM test_cases tc
       LEFT JOIN LATERAL (
           SELECT tr.status,
                  (tr.status = 'passed'
                   AND tr.trust_status = 'verified'
                   AND tr.executed_commit_sha IS NOT NULL
                   AND ra.status = 'verified'
                   AND NOT EXISTS (
                     SELECT 1 FROM runner_attestation_trust_revocations revocation
                      WHERE revocation.attestation_id = ra.id
                   )) AS machine_verified
             FROM test_runs tr
             LEFT JOIN runner_attestations ra ON ra.id = tr.attestation_id
            WHERE tr.test_case_id = tc.id AND tr.changeset_id = $2
            ORDER BY tr.executed_at DESC, tr.id DESC
            LIMIT 1
       ) latest ON true
       WHERE tc.task_id = $1 AND tc.is_required AND tc.status = 'active'`,
      [taskId, changesetId],
    )
  ).rows;
}

/**
 * 07 §8 推导优先级：
 * CI 门（09_CI_INTEGRATION）→ 任一 required 测试 failed → test_failed；评审打回/拒绝 → review_failed；
 * 评审未 approved → code_reviewing；required 测试未全 passed → testing；否则 passed。
 * 无活跃 ChangeSet 返回 null（不在推导范围）。
 */
export async function computeDeliveryStatus(db: pg.Pool | pg.PoolClient, taskId: string): Promise<string | null> {
  const cs = await getActiveChangeset(db, taskId);
  if (!cs) return null;
  // CI 门：项目开启 CI 时，活跃 ChangeSet 的最新 CiRun 必须 passed 才能进入评审/测试推导；
  // 评审/测试结果先到也不能越过 CI。failed 的回退与 Issue 由可信 Runner Attestation
  // 投影显式执行；此处对非 passed 结果兜底停在 ci_running（等待新 Job）。
  const ciRequired = (
    await db.query(
      `SELECT p.ci_required FROM projects p JOIN tasks t ON t.project_id = p.id WHERE t.id = $1`,
      [taskId],
    )
  ).rows[0]?.ci_required;
  if (ciRequired) {
    const latestCi = (
      await db.query(
        `SELECT cr.status FROM ci_runs cr
         JOIN runner_attestations ra ON ra.id = cr.attestation_id AND ra.status = 'verified'
         WHERE cr.changeset_id = $1 AND cr.trust_status = 'verified'
           AND NOT EXISTS (
             SELECT 1 FROM runner_attestation_trust_revocations revocation
              WHERE revocation.attestation_id = ra.id
           )
         ORDER BY cr.created_at DESC LIMIT 1`,
        [cs.id],
      )
    ).rows[0];
    if (latestCi?.status !== 'passed') return 'ci_running';
  }
  const cases = await requiredCaseLatestRuns(db, taskId, cs.id);
  if (cases.some((c) => c.latest_status === 'failed')) return 'test_failed';
  if (cs.review_status === 'changes_requested' || cs.review_status === 'rejected') return 'review_failed';
  if (cs.review_status !== 'approved') return 'code_reviewing';
  if (cases.length === 0 || !cases.every((c) => c.latest_status === 'passed')) return 'testing';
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
  // 防止“补跑洗白”：任务已 test_failed/review_failed 时，仅靠对当前 ChangeSet
  // 补一条 passed run / 补一条 approved 评审不足以翻绿——还需其来源 Issue 已了结
  //（open/fixing 状态的关联 Issue 存在即维持失败态）；提交新 ChangeSet（resume）不受此限，
  // 因为那时任务已离开失败态。
  if (
    ['test_failed', 'review_failed'].includes(task.status) &&
    !['test_failed', 'review_failed'].includes(next)
  ) {
    const sourceType = task.status === 'test_failed' ? 'test_run' : 'review';
    const unresolved = (
      await client.query(
        `SELECT count(*)::int AS n FROM issues i
         JOIN issue_links l ON l.issue_id = i.id AND l.deleted_at IS NULL
         WHERE l.target_type = 'task' AND l.target_id = $1
           AND i.source_type = $2 AND i.status IN ('open','fixing')`,
        [taskId, sourceType],
      )
    ).rows[0].n;
    if (unresolved > 0) return task;
  }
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
