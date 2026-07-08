import { Router } from 'express';
import { z } from 'zod';
import { getPool, withTransaction } from '../../database/db.js';
import { requireScope, assertProjectRole } from '../../common/auth.js';
import { Errors } from '../../common/errors.js';
import { h, parseBody, parsePagination, listResponse, pathParam } from '../../common/http.js';
import { withIdempotency, writeTimeline } from '../../common/infra.js';
import { assertTransition } from '../../common/state-machine.js';
import { recomputeUpstreamStatus } from '../../common/upstream-status.js';
import { insertIssue } from '../issue/issue.controller.js';
import { recomputeDeliveryStatus } from '../changeset/delivery-status.js';

/**
 * CI 集成（docs/spec/03_backend/09_CI_INTEGRATION.md）：
 * - CI 是项目级 opt-in（ci-config），默认关闭时全链路与既有行为一致；
 * - CI Runner 是独立身份：经 /ci/pending 发现待验证 ChangeSet，跑完经 /ci-runs 回报；
 * - 回报者不得是 ChangeSet 提交者（与测试/评审同一"不能给自己发绿灯"护栏）；
 * - passed 由推导越过 CI 门前进；failed 显式回退 in_progress 并自动建 Issue（07 §14.5）。
 */

export const ciRouter = Router();

const runStatusEnum = z.enum(['running', 'passed', 'failed']);

function toCiRun(r: Record<string, unknown>) {
  return {
    id: r.id, projectId: r.project_id, changesetId: r.changeset_id, taskId: r.task_id,
    status: r.status, commitSha: r.commit_sha ?? null,
    runUrl: r.run_url ?? null, reportHash: r.report_hash ?? null,
    summary: r.summary ?? null, checks: r.checks ?? [], createdAt: r.created_at,
  };
}

/** 项目 CI 开关（09 §3，admin）。关闭即降级为既有流程（推导立即越过 CI 门）。 */
ciRouter.post(
  '/projects/:projectId/ci-config',
  h(async (req, res) => {
    requireScope(req.auth, 'project', 'update');
    const body = parseBody(
      z
        .object({
          ciRequired: z.boolean().optional(),
          // 机器验收门（10_MACHINE_ACCEPTANCE A3）：required×机器可验用例只认带机器证据的 passed
          machineAcceptanceRequired: z.boolean().optional(),
        })
        .refine((b) => b.ciRequired !== undefined || b.machineAcceptanceRequired !== undefined, {
          message: '至少提供 ciRequired 或 machineAcceptanceRequired 之一',
        }),
      req.body,
    );
    const projectId = pathParam(req, 'projectId');
    await assertProjectRole(getPool(), req.auth, projectId, 'admin');
    const result = await withTransaction(async (client) => {
      const row = (
        await client.query(
          `UPDATE projects SET ci_required = COALESCE($2, ci_required),
             machine_acceptance_required = COALESCE($3, machine_acceptance_required)
           WHERE id = $1 RETURNING id, name, ci_required, machine_acceptance_required`,
          [projectId, body.ciRequired ?? null, body.machineAcceptanceRequired ?? null],
        )
      ).rows[0];
      if (!row) throw Errors.notFound('项目', projectId);
      await writeTimeline(client, req.auth, {
        projectId,
        eventType: 'project.updated',
        targetType: 'project',
        targetId: projectId,
        summary: `项目「${row.name}」验证门配置更新（CI:${row.ci_required ? '开' : '关'} / 机器验收:${row.machine_acceptance_required ? '开' : '关'}）`,
        payload: { ciRequired: row.ci_required, machineAcceptanceRequired: row.machine_acceptance_required },
      });
      return { id: row.id, ciRequired: row.ci_required, machineAcceptanceRequired: row.machine_acceptance_required };
    });
    res.json(result);
  }),
);

/** CI Runner 工作队列（09 §2.1）：开启 CI 的项目中，处于 ci_running 的任务的活跃 ChangeSet。 */
ciRouter.get(
  '/ci/pending',
  h(async (req, res) => {
    const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : null;
    if (!projectId) throw Errors.validation('缺少 projectId 查询参数');
    await assertProjectRole(getPool(), req.auth, projectId, 'read');
    const p = parsePagination(req);
    const fromWhere = `
      FROM changesets cs
      JOIN tasks t ON t.id = cs.task_id AND t.deleted_at IS NULL
      JOIN projects p ON p.id = cs.project_id
      WHERE cs.project_id = $1 AND p.ci_required AND cs.status <> 'superseded' AND t.status = 'ci_running'
        AND NOT EXISTS (SELECT 1 FROM ci_runs r WHERE r.changeset_id = cs.id AND r.status = 'passed')`;
    const total = (await getPool().query(`SELECT count(*)::int AS n ${fromWhere}`, [projectId])).rows[0].n;
    const rows = (
      await getPool().query(
        `SELECT cs.id, cs.task_id, cs.repository_id, cs.branch, cs.diff_summary, cs.changed_files,
                cs.submitted_at, t.title AS task_title,
                (SELECT r.status FROM ci_runs r WHERE r.changeset_id = cs.id
                  ORDER BY r.created_at DESC LIMIT 1) AS latest_ci_status,
                (SELECT json_agg(cr.commit_sha) FROM commit_records cr WHERE cr.changeset_id = cs.id) AS commit_shas
         ${fromWhere} ORDER BY cs.submitted_at LIMIT $2 OFFSET $3`,
        [projectId, p.pageSize, p.offset],
      )
    ).rows;
    res.json(
      listResponse(
        rows.map((r) => ({
          changesetId: r.id, taskId: r.task_id, taskTitle: r.task_title,
          repositoryId: r.repository_id ?? null, branch: r.branch,
          // Runner 必须按其中的 sha checkout 执行并在回报时带上（勿按 branch 最新跑）
          commitShas: r.commit_shas ?? [],
          diffSummary: r.diff_summary ?? null, changedFiles: r.changed_files ?? [],
          submittedAt: r.submitted_at, latestCiStatus: r.latest_ci_status ?? null,
        })),
        total,
        p,
      ),
    );
  }),
);

/**
 * Acceptance Runner 工作队列（10_MACHINE_ACCEPTANCE §3）：交付评审/测试阶段的任务中，
 * 存在 required×机器可验用例、且该用例在活跃 ChangeSet 上还没有"机器执行的 passed"。
 * Runner 必须按 commitShas 之一部署后执行，回报 TestRun 时带 executedCommitSha + machineEvidence。
 */
ciRouter.get(
  '/acceptance/pending',
  h(async (req, res) => {
    const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : null;
    if (!projectId) throw Errors.validation('缺少 projectId 查询参数');
    await assertProjectRole(getPool(), req.auth, projectId, 'read');
    const p = parsePagination(req);
    const pendingCaseExists = `EXISTS (
      SELECT 1 FROM test_cases tc
      WHERE tc.task_id = t.id AND tc.is_required AND tc.status = 'active' AND tc.execution_spec IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM test_runs tr
          WHERE tr.test_case_id = tc.id AND tr.changeset_id = cs.id AND tr.status = 'passed'
            AND tr.executed_commit_sha IS NOT NULL AND tr.machine_evidence IS NOT NULL))`;
    const fromWhere = `
      FROM tasks t
      JOIN changesets cs ON cs.task_id = t.id AND cs.status <> 'superseded'
      WHERE t.project_id = $1 AND t.deleted_at IS NULL
        AND t.status IN ('code_reviewing', 'testing', 'passed') AND ${pendingCaseExists}`;
    const total = (await getPool().query(`SELECT count(*)::int AS n ${fromWhere}`, [projectId])).rows[0].n;
    const rows = (
      await getPool().query(
        `SELECT t.id AS task_id, t.title, t.status, cs.id AS changeset_id,
                (SELECT json_agg(cr.commit_sha) FROM commit_records cr WHERE cr.changeset_id = cs.id) AS commit_shas,
                (SELECT json_agg(json_build_object('testCaseId', tc.id, 'title', tc.title)) FROM test_cases tc
                  WHERE tc.task_id = t.id AND tc.is_required AND tc.status = 'active' AND tc.execution_spec IS NOT NULL) AS machine_cases
         ${fromWhere} ORDER BY t.created_at LIMIT $2 OFFSET $3`,
        [projectId, p.pageSize, p.offset],
      )
    ).rows;
    res.json(
      listResponse(
        rows.map((r) => ({
          taskId: r.task_id, taskTitle: r.title, taskStatus: r.status,
          changesetId: r.changeset_id, commitShas: r.commit_shas ?? [],
          machineCases: r.machine_cases ?? [],
        })),
        total,
        p,
      ),
    );
  }),
);

/**
 * CI 结果回调（09 §3）：running 宣告开跑；passed 越过 CI 门（推导前进）；
 * failed → 任务回 in_progress + 自动建 Issue（sourceType=ci_run）。
 * 结果晚到（ChangeSet 已 superseded）只落记录与时间线，不动状态、不建 Issue。
 */
ciRouter.post(
  '/changesets/:changesetId/ci-runs',
  h(async (req, res) => {
    requireScope(req.auth, 'ci_run', 'create');
    const body = parseBody(
      z.object({
        status: runStatusEnum,
        // 执行绑定（09 §7）：必须声明所执行的 commit sha；服务端校验其属于该 ChangeSet 的 commit 集合
        commitSha: z.string().min(7),
        runUrl: z.string().optional(),
        reportHash: z.string().optional(),
        summary: z.string().optional(),
        logs: z.string().optional(),
        checks: z.array(z.object({ name: z.string().min(1), status: z.string().min(1), durationMs: z.number().int().optional() })).default([]),
        // failed 自动建 Issue 的严重级别
        severity: z.enum(['low', 'medium', 'high', 'critical']).default('high'),
      }),
      req.body,
    );
    const { result } = await withIdempotency(req, 'ci-run:report', async (client) => {
      const cs = (
        await client.query(`SELECT * FROM changesets WHERE id = $1 FOR UPDATE`, [pathParam(req, 'changesetId')])
      ).rows[0];
      if (!cs) throw Errors.notFound('ChangeSet', pathParam(req, 'changesetId'));
      const task = (
        await client.query(`SELECT * FROM tasks WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`, [cs.task_id])
      ).rows[0];
      if (!task) throw Errors.notFound('任务', cs.task_id);
      await assertProjectRole(client, req.auth, cs.project_id, 'write');
      // 护栏：提交者不能给自己的 ChangeSet 回报 CI 结果（三元组任一相同即拒绝）
      if (
        cs.submitted_by_account_id === req.auth.accountId ||
        cs.submitted_by_api_key_id === req.auth.apiKeyId ||
        (cs.submitted_by_agent_id != null && cs.submitted_by_agent_id === req.auth.agentId)
      ) {
        throw Errors.selfReviewForbidden();
      }
      // 执行绑定（09 §7）：回报的 commit 必须属于该 ChangeSet 声明的 commit 集合——
      // 防止 Runner 跑了分支最新/跑错代码后把结果记到这个变更集头上。
      // git sha 内容寻址保证：Runner 按此 sha checkout 到的代码内容不可伪造。
      const commitMatch = (
        await client.query(`SELECT 1 FROM commit_records WHERE changeset_id = $1 AND commit_sha = $2`, [
          cs.id,
          body.commitSha,
        ])
      ).rows[0];
      if (!commitMatch) {
        const declared = (
          await client.query(`SELECT commit_sha FROM commit_records WHERE changeset_id = $1`, [cs.id])
        ).rows.map((r) => r.commit_sha);
        throw Errors.conflict('CI_COMMIT_MISMATCH', 'CI 执行的 commit 不属于该 ChangeSet 声明的提交集合', {
          reportedSha: body.commitSha,
          declaredShas: declared,
        });
      }

      const run = (
        await client.query(
          `INSERT INTO ci_runs (project_id, changeset_id, task_id, status, commit_sha, run_url, report_hash,
             summary, logs, checks, reported_by_account_id, reported_by_api_key_id, reported_by_agent_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
          [
            cs.project_id, cs.id, task.id, body.status, body.commitSha, body.runUrl ?? null, body.reportHash ?? null,
            body.summary ?? null, body.logs ?? null, JSON.stringify(body.checks),
            req.auth.accountId, req.auth.apiKeyId, req.auth.agentId,
          ],
        )
      ).rows[0];
      const superseded = cs.status === 'superseded';
      if (!superseded) {
        await client.query(`UPDATE changesets SET ci_status = $2, updated_at = now() WHERE id = $1`, [
          cs.id,
          body.status,
        ]);
      }
      await writeTimeline(client, req.auth, {
        projectId: cs.project_id,
        eventType: body.status === 'passed' ? 'changeset.ci_passed' : body.status === 'failed' ? 'changeset.ci_failed' : 'changeset.ci_running',
        targetType: 'changeset',
        targetId: cs.id,
        summary: `任务「${task.title}」CI ${body.status}${body.summary ? `：${body.summary}` : ''}`,
        payload: { taskId: task.id, ciRunId: run.id, status: body.status, runUrl: body.runUrl ?? null, superseded },
      });

      let issueId: string | null = null;
      let taskStatus: string = task.status;
      if (!superseded) {
        if (body.status === 'failed') {
          if (task.status === 'ci_running') {
            // 07 §14.5：CI 失败 → 任务回 in_progress（租约持有者原地返工），显式命令而非推导
            const target = assertTransition('task', 'ci_running', 'ci_failed');
            await client.query(`UPDATE tasks SET status = $2, updated_at = now() WHERE id = $1`, [task.id, target]);
            await writeTimeline(client, req.auth, {
              projectId: cs.project_id,
              eventType: 'task.ci_failed',
              targetType: 'task',
              targetId: task.id,
              summary: `任务「${task.title}」CI 失败，回到开发中修复`,
              payload: { fromStatus: task.status, toStatus: target, changesetId: cs.id, ciRunId: run.id },
            });
            taskStatus = target;
            await recomputeUpstreamStatus(client, req.auth, { taskId: task.id });
          } else {
            const updated = await recomputeDeliveryStatus(client, req.auth, task.id);
            taskStatus = updated.status as string;
          }
          const issue = await insertIssue(client, req.auth, {
            projectId: cs.project_id,
            title: `CI 失败：${task.title}`,
            description: body.summary ?? body.logs ?? null,
            sourceType: 'ci_run',
            sourceId: run.id as string,
            severity: body.severity,
            ownerAccountId: task.assignee_account_id,
            ownerAgentId: task.assignee_agent_id,
            links: [
              { targetType: 'task', targetId: task.id },
              { targetType: 'changeset', targetId: cs.id },
            ],
          });
          issueId = issue.id as string;
        } else {
          // running：推导保持/进入 ci_running；passed：推导越过 CI 门前进（code_reviewing…）
          const updated = await recomputeDeliveryStatus(client, req.auth, task.id);
          taskStatus = updated.status as string;
        }
      }
      return { ...toCiRun(run), taskStatus, issueId };
    });
    res.status(201).json(result);
  }),
);
