import { Router } from 'express';
import { z } from 'zod';
import type pg from 'pg';
import { getPool, withTransaction } from '../../database/db.js';
import { requireScope, assertProjectRole, type AuthContext } from '../../common/auth.js';
import { Errors } from '../../common/errors.js';
import { h, parseBody, parsePagination, listResponse, pathParam } from '../../common/http.js';
import { withIdempotency, writeTimeline } from '../../common/infra.js';
import { assertTransition } from '../../common/state-machine.js';
import { recomputeUpstreamStatus } from '../../common/upstream-status.js';
import { checkOutOfScopeAreas, computeUndeclaredAreas, resolveConflictsForTask } from '../conflict/conflict.controller.js';
import { escalateAndBlockTask, ESCALATION_LIMIT } from '../issue/escalation.js';
import { getActiveChangeset, requiredCaseLatestRuns, recomputeDeliveryStatus } from './delivery-status.js';

export const changesetRouter = Router();

async function loadTask(db: pg.Pool | pg.PoolClient, id: string, forUpdate = false) {
  const row = (
    await db.query(`SELECT * FROM tasks WHERE id = $1 AND deleted_at IS NULL${forUpdate ? ' FOR UPDATE' : ''}`, [id])
  ).rows[0];
  if (!row) throw Errors.notFound('任务', id);
  return row;
}

/** 取任务当前活跃租约（过期租约先置 expired，与 task 模块一致）。 */
async function getActiveLease(client: pg.PoolClient, taskId: string) {
  await client.query(
    `UPDATE task_leases SET status = 'expired' WHERE task_id = $1 AND status = 'active' AND expires_at <= now()`,
    [taskId],
  );
  return (
    await client.query(`SELECT * FROM task_leases WHERE task_id = $1 AND status = 'active' FOR UPDATE`, [taskId])
  ).rows[0];
}

function assertLeaseHolder(lease: Record<string, unknown>, auth: AuthContext) {
  if (lease.account_id !== auth.accountId || (lease.agent_id ?? null) !== (auth.agentId ?? null)) {
    throw Errors.forbidden('只有租约持有者可以执行该操作', { leaseId: lease.id as string });
  }
}

function toChangeSet(r: Record<string, unknown>, commits?: Array<Record<string, unknown>>) {
  return {
    id: r.id, seq: r.seq, projectId: r.project_id, taskId: r.task_id,
    repositoryId: r.repository_id ?? null, contextSnapshotId: r.context_snapshot_id,
    branch: r.branch, diffSummary: r.diff_summary,
    changedFiles: r.changed_files ?? [], changedAreas: r.changed_areas ?? [],
    status: r.status, ciStatus: r.ci_status ?? null, reviewStatus: r.review_status,
    submittedAt: r.submitted_at,
    ...(commits
      ? {
          commits: commits.map((c) => ({
            sha: c.commit_sha, message: c.commit_message,
            authorName: c.author_name, committedAt: c.committed_at,
          })),
        }
      : {}),
  };
}

changesetRouter.post(
  '/tasks/:taskId/changesets',
  h(async (req, res) => {
    requireScope(req.auth, 'changeset', 'create');
    const body = parseBody(
      z.object({
        contextSnapshotId: z.string().uuid(),
        repositoryId: z.string().uuid().optional(),
        branch: z.string().min(1),
        commits: z
          .array(
            z.object({
              sha: z.string().min(1),
              message: z.string().optional(),
              authorName: z.string().optional(),
              committedAt: z.string().optional(),
            }),
          )
          .min(1),
        pullRequest: z
          .object({ provider: z.string().optional(), url: z.string().min(1), title: z.string().optional() })
          .optional(),
        diffSummary: z.string().min(1),
        changedFiles: z.array(z.string()).default([]),
        changedAreas: z.array(z.string()).default([]),
        ciStatus: z.string().optional(),
        // 超范围默认阻断（对抗审核 P1）：显式声明才放行，放行时仍写 warning + conflict
        overrideOutOfScope: z.boolean().default(false),
      }),
      req.body,
    );
    const { result } = await withIdempotency(req, 'changeset:create', async (client) => {
        const task = await loadTask(client, pathParam(req, 'taskId'), true);
        await assertProjectRole(client, req.auth, task.project_id, 'write');
        // 仅租约持有者可提交
        const lease = await getActiveLease(client, task.id);
        if (!lease) throw Errors.leaseExpired(task.id);
        assertLeaseHolder(lease, req.auth);
        // 上下文过期状态：必须先刷新确认（refresh_context）才能继续提交（07 §12）
        if (task.status === 'context_stale') throw Errors.contextStale(task.id);
        // 状态：test_failed/review_failed 先按 07 §9.1 恢复 in_progress，再 submit_changeset
        let current: string = task.status;
        if (current === 'test_failed' || current === 'review_failed') {
          current = assertTransition('task', current, 'resume');
        }
        const target = assertTransition('task', current, 'submit_changeset');
        // contextSnapshotId 必须是该任务当前（最新且未 stale）的上下文快照
        const snapshot = (
          await client.query(`SELECT * FROM context_snapshots WHERE id = $1 AND task_id = $2`, [
            body.contextSnapshotId,
            task.id,
          ])
        ).rows[0];
        const latest = (
          await client.query(
            `SELECT id FROM context_snapshots WHERE task_id = $1 ORDER BY created_at DESC LIMIT 1`,
            [task.id],
          )
        ).rows[0];
        if (!snapshot || snapshot.is_stale || !latest || latest.id !== snapshot.id) {
          throw Errors.contextStale(task.id);
        }
        // 快照中的上游版本必须与当前一致（对抗审核 P1：基于旧版上游的产出不得提交）
        const snapJson = (snapshot.snapshot_json ?? {}) as Record<string, Record<string, number>>;
        for (const [table, key] of [
          ['requirements', 'requirementVersions'],
          ['design_docs', 'designVersions'],
          ['contracts', 'contractVersions'],
        ] as const) {
          for (const [id, version] of Object.entries(snapJson[key] ?? {})) {
            const current = (
              await client.query(`SELECT version FROM ${table} WHERE id = $1 AND deleted_at IS NULL`, [id])
            ).rows[0];
            if (!current || current.version !== version) throw Errors.contextStale(task.id);
          }
        }
        if (body.repositoryId) {
          const repo = (
            await client.query(`SELECT id FROM repositories WHERE id = $1 AND project_id = $2`, [
              body.repositoryId,
              task.project_id,
            ])
          ).rows[0];
          if (!repo) throw Errors.notFound('仓库', body.repositoryId);
        }
        // 超范围默认阻断（对抗审核 P1）：changedAreas 超出任务声明的影响范围 → 409 OUT_OF_SCOPE，
        // 显式 overrideOutOfScope=true 放行（放行时保留原告警行为：timeline warning + out_of_scope 冲突）
        const undeclaredPreview = await computeUndeclaredAreas(client, task.id, body.changedAreas);
        if (undeclaredPreview.length && !body.overrideOutOfScope) {
          throw Errors.conflict('OUT_OF_SCOPE', 'ChangeSet 修改了任务边界外的影响范围，如确需修改请传 overrideOutOfScope=true', {
            taskId: task.id,
            undeclaredAreas: undeclaredPreview,
          });
        }
        // 同任务旧的活跃 ChangeSet 置 superseded（04 §6：失败/打回不回流，新提交替代）
        await client.query(
          `UPDATE changesets SET status = 'superseded', updated_at = now()
           WHERE task_id = $1 AND status <> 'superseded'`,
          [task.id],
        );
        // CI 门（09_CI_INTEGRATION）：开启 CI 的项目，ci_status 是受控枚举——提交即 pending，
        // 由独立 CI Runner 回调改写，忽略提交者自报值（自报 CI 正是要堵的口子）
        const ciRequired = (
          await client.query(`SELECT ci_required FROM projects WHERE id = $1`, [task.project_id])
        ).rows[0]?.ci_required as boolean;
        const cs = (
          await client.query(
            `INSERT INTO changesets (project_id, task_id, repository_id, context_snapshot_id, branch,
               diff_summary, changed_files, changed_areas, status, ci_status,
               submitted_by_account_id, submitted_by_api_key_id, submitted_by_agent_id)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'submitted',$9,$10,$11,$12) RETURNING *`,
            [
              task.project_id, task.id, body.repositoryId ?? null, body.contextSnapshotId, body.branch,
              body.diffSummary, JSON.stringify(body.changedFiles), JSON.stringify(body.changedAreas),
              ciRequired ? 'pending' : (body.ciStatus ?? null), req.auth.accountId, req.auth.apiKeyId, req.auth.agentId,
            ],
          )
        ).rows[0];
        const commits: Array<Record<string, unknown>> = [];
        for (const c of body.commits) {
          commits.push(
            (
              await client.query(
                `INSERT INTO commit_records (changeset_id, repository_id, commit_sha, commit_message, author_name, committed_at)
                 VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
                [cs.id, body.repositoryId ?? null, c.sha, c.message ?? null, c.authorName ?? null, c.committedAt ?? null],
              )
            ).rows[0],
          );
        }
        if (body.pullRequest) {
          await client.query(
            `INSERT INTO pull_request_records (changeset_id, provider, url, title) VALUES ($1,$2,$3,$4)`,
            [cs.id, body.pullRequest.provider ?? null, body.pullRequest.url, body.pullRequest.title ?? null],
          );
        }
        // 超范围 override 放行：写 warning + out_of_scope 冲突 + timeline（08 §10 原告警行为）
        const undeclaredAreas = await checkOutOfScopeAreas(client, req.auth, task, cs.id, body.changedAreas);
        await client.query(`UPDATE tasks SET status = $2, updated_at = now() WHERE id = $1`, [task.id, target]);
        await writeTimeline(client, req.auth, {
          projectId: task.project_id,
          eventType: 'changeset.submitted',
          targetType: 'changeset',
          targetId: cs.id,
          summary: `任务「${task.title}」提交 ChangeSet（${body.branch}，${body.commits.length} commits）`,
          payload: { taskId: task.id, branch: body.branch, undeclaredAreas },
        });
        await writeTimeline(client, req.auth, {
          projectId: task.project_id,
          eventType: 'task.changeset_submitted',
          targetType: 'task',
          targetId: task.id,
          summary: `任务「${task.title}」状态：${task.status} → ${target}`,
          payload: { fromStatus: task.status, toStatus: target, changesetId: cs.id },
        });
        // 按 07 §8 推导展示状态（初始无测试无评审 → code_reviewing）并联动上游
        let updatedTask = await recomputeDeliveryStatus(client, req.auth, task.id);
        // 打回循环上限（对抗审核 P1）：同一任务 supersede 次数达上限 → 自动 blocked + critical 升级 Issue
        const supersededCount = (
          await client.query(
            `SELECT count(*)::int AS n FROM changesets WHERE task_id = $1 AND status = 'superseded'`,
            [task.id],
          )
        ).rows[0].n;
        let escalationIssueId: string | null = null;
        if (supersededCount >= ESCALATION_LIMIT) {
          const fresh = (await client.query(`SELECT * FROM tasks WHERE id = $1 FOR UPDATE`, [task.id])).rows[0];
          const escalated = await escalateAndBlockTask(
            client, req.auth, fresh,
            `任务 ChangeSet 已被替换 ${supersededCount} 次，疑似打回循环`,
            { supersededCount, changesetId: cs.id },
          );
          escalationIssueId = escalated.issueId;
          updatedTask = (await client.query(`SELECT * FROM tasks WHERE id = $1`, [task.id])).rows[0];
        }
        return {
          ...toChangeSet(cs, commits),
          taskStatus: updatedTask.status,
          escalationIssueId,
          warnings: undeclaredAreas.length
            ? [{ code: 'OUT_OF_SCOPE', message: 'ChangeSet 修改了任务边界外的影响范围', undeclaredAreas }]
            : [],
        };
      },
    );
    res.status(201).json(result);
  }),
);

changesetRouter.get(
  '/tasks/:taskId/changesets',
  h(async (req, res) => {
    const task = await loadTask(getPool(), pathParam(req, 'taskId'));
    await assertProjectRole(getPool(), req.auth, task.project_id, 'read');
    const p = parsePagination(req);
    const params: unknown[] = [task.id];
    let where = `task_id = $1`;
    const status = typeof req.query.status === 'string' ? req.query.status : null;
    if (status) {
      params.push(status);
      where += ` AND status = $${params.length}`;
    }
    const total = (await getPool().query(`SELECT count(*)::int AS n FROM changesets WHERE ${where}`, params)).rows[0].n;
    const rows = (
      await getPool().query(
        `SELECT * FROM changesets WHERE ${where} ORDER BY submitted_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, p.pageSize, p.offset],
      )
    ).rows;
    const commitRows = rows.length
      ? (
          await getPool().query(`SELECT * FROM commit_records WHERE changeset_id = ANY($1::uuid[]) ORDER BY created_at`, [
            rows.map((r) => r.id),
          ])
        ).rows
      : [];
    const items = rows.map((r) => toChangeSet(r, commitRows.filter((c) => c.changeset_id === r.id)));
    res.json(listResponse(items, total, p));
  }),
);

/** Issue 已了结的状态（07 §11：critical/high 未关闭时任务不能 done）。 */
const ISSUE_SETTLED_STATUSES = ['closed', 'wont_fix', 'duplicate', 'invalid'];

changesetRouter.post(
  '/tasks/:taskId/complete',
  h(async (req, res) => {
    requireScope(req.auth, 'task', 'complete');
    const result = await withTransaction(async (client) => {
      let task = await loadTask(client, pathParam(req, 'taskId'), true);
      await assertProjectRole(client, req.auth, task.project_id, 'write');
      // complete 仅限当前 assignee（租约持有者）或项目 maintainer/owner（对抗审核 T6）
      if (task.assignee_account_id !== req.auth.accountId) {
        const member = (
          await client.query(`SELECT role FROM project_members WHERE project_id = $1 AND account_id = $2`, [
            task.project_id,
            req.auth.accountId,
          ])
        ).rows[0];
        if (!member || !['maintainer', 'owner'].includes(member.role)) {
          throw Errors.forbidden('只有任务当前负责人或项目 maintainer/owner 可以完成任务', { taskId: task.id });
        }
      }
      // 先按最新证据重算展示状态，再做 complete 裁决（07 §10 / §11）
      task = await recomputeDeliveryStatus(client, req.auth, task.id);
      const missingConditions: string[] = [];
      const cs = await getActiveChangeset(client, task.id);
      if (!cs) {
        missingConditions.push('has_valid_changeset');
      } else {
        if (cs.review_status !== 'approved') missingConditions.push('code_review_approved');
        const cases = await requiredCaseLatestRuns(client, task.id, cs.id);
        if (!cases.every((c) => c.latest_status === 'passed')) missingConditions.push('required_tests_passed');
        // 空集不放行（对抗审核 T4）：最新活跃 ChangeSet 上必须至少存在一条 passed TestRun
        const passedRuns = (
          await client.query(
            `SELECT count(*)::int AS n FROM test_runs WHERE changeset_id = $1 AND status = 'passed'`,
            [cs.id],
          )
        ).rows[0].n;
        if (passedRuns === 0 && !missingConditions.includes('required_tests_passed')) {
          missingConditions.push('required_tests_passed');
        }
        // CI 门（09_CI_INTEGRATION）：开启 CI 的项目，活跃 ChangeSet 最新 CI 结果必须 passed
        const gates = (
          await client.query(`SELECT ci_required, machine_acceptance_required FROM projects WHERE id = $1`, [
            task.project_id,
          ])
        ).rows[0];
        // 机器验收门（10_MACHINE_ACCEPTANCE A3：防人工声明旁路）：required×机器可验用例只认带机器证据的 passed
        if (gates?.machine_acceptance_required) {
          const pendingMachine = cases.some(
            (c) => c.machine_verifiable && !(c.latest_status === 'passed' && c.latest_machine === true),
          );
          if (pendingMachine) missingConditions.push('machine_acceptance_passed');
        }
        const ciRequired = gates?.ci_required;
        if (ciRequired) {
          const latestCi = (
            await client.query(
              `SELECT status FROM ci_runs WHERE changeset_id = $1 ORDER BY created_at DESC LIMIT 1`,
              [cs.id],
            )
          ).rows[0];
          if (latestCi?.status !== 'passed') missingConditions.push('ci_passed');
        }
      }
      // depends_on/blocks 硬依赖任务必须全部 done（对抗审核 T6）
      const blockingDeps = await client.query(
        `SELECT d.target_task_id, t.status FROM task_dependencies d
         JOIN tasks t ON t.id = d.target_task_id AND t.deleted_at IS NULL
         WHERE d.source_task_id = $1 AND d.relation_type = ANY($2) AND t.status <> 'done'`,
        [task.id, ['blocks', 'depends_on']],
      );
      if (blockingDeps.rows.length) missingConditions.push('hard_dependencies_done');
      const openIssues = (
        await client.query(
          `SELECT count(*)::int AS n FROM issues i
           JOIN issue_links l ON l.issue_id = i.id AND l.deleted_at IS NULL
           WHERE l.target_type = 'task' AND l.target_id = $1
             AND i.severity IN ('critical','high') AND i.status <> ALL($2)`,
          [task.id, ISSUE_SETTLED_STATUSES],
        )
      ).rows[0].n;
      if (openIssues > 0) missingConditions.push('critical_high_issues_closed');
      if (missingConditions.length) {
        throw Errors.invalidState('任务未满足完成条件', { missingConditions, currentStatus: task.status });
      }
      const target = assertTransition('task', task.status as string, 'complete');
      const updated = (
        await client.query(`UPDATE tasks SET status = $2, updated_at = now() WHERE id = $1 RETURNING *`, [
          task.id,
          target,
        ])
      ).rows[0];
      // 完成后释放租约
      await client.query(`UPDATE task_leases SET status = 'released' WHERE task_id = $1 AND status = 'active'`, [
        task.id,
      ]);
      // 任务离开活跃集 → 自动解除其全部未解决冲突（08 §8 冲突生命周期闭环，R2 P1"冲突只生不灭"）
      await resolveConflictsForTask(
        client, req.auth,
        { id: task.id as string, project_id: task.project_id as string, title: task.title as string },
        '已完成（done）',
      );
      await writeTimeline(client, req.auth, {
        projectId: task.project_id as string,
        eventType: 'task.completed',
        targetType: 'task',
        targetId: task.id as string,
        summary: `任务「${task.title}」完成`,
        payload: { fromStatus: task.status, toStatus: target, changesetId: cs.id },
      });
      // 上游推导：feature/requirement 全任务 done → verifying/done
      await recomputeUpstreamStatus(client, req.auth, { taskId: task.id as string });
      return {
        id: updated.id, projectId: updated.project_id, title: updated.title,
        status: updated.status, previousStatus: updated.previous_status ?? null,
        version: updated.version, updatedAt: updated.updated_at,
      };
    });
    res.json(result);
  }),
);
