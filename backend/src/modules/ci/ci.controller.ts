import { Router } from 'express';
import { z } from 'zod';
import { getPool } from '../../database/db.js';
import { requireScope, assertProjectRole } from '../../common/auth.js';
import { Errors } from '../../common/errors.js';
import { h, parseBody, parsePagination, listResponse, pathParam } from '../../common/http.js';
import { withIdempotency, writeTimeline } from '../../common/infra.js';
import { reconcileProjectCiPolicy } from '../runner/runner-jobs.js';

/**
 * CI 集成（docs/spec/03_backend/09_CI_INTEGRATION.md）：
 * - CI 是项目级 opt-in（ci-config），默认关闭时全链路与既有行为一致；
 * - /ci/pending 与 /acceptance/pending 仅保留为旧客户端的只读观察视图；
 * - 可信执行必须由独立 Runner Principal 领取 Job 并提交 Ed25519 Attestation；
 * - CiRun/TestRun、任务状态和失败 Issue 均由已验签 Attestation 原子投影。
 */

export const ciRouter = Router();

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
    const { result } = await withIdempotency(req, 'project:ci-config', async (client) => {
      const before = (
        await client.query(
          `SELECT id, name, ci_required, ci_policy_revision, machine_acceptance_required
             FROM projects WHERE id = $1 FOR UPDATE`,
          [projectId],
        )
      ).rows[0];
      if (!before) throw Errors.notFound('项目', projectId);
      const nextCiRequired = body.ciRequired ?? before.ci_required as boolean;
      const nextMachineAcceptance = body.machineAcceptanceRequired
        ?? before.machine_acceptance_required as boolean;
      const ciChanged = nextCiRequired !== before.ci_required;
      const machineAcceptanceChanged = nextMachineAcceptance !== before.machine_acceptance_required;
      const nextCiPolicyRevision = Number(before.ci_policy_revision) + (ciChanged ? 1 : 0);
      const row = (
        await client.query(
          `UPDATE projects
              SET ci_required = $2, ci_policy_revision = $3,
                  machine_acceptance_required = $4, updated_at = now()
            WHERE id = $1
            RETURNING id, name, ci_required, ci_policy_revision, machine_acceptance_required`,
          [projectId, nextCiRequired, nextCiPolicyRevision, nextMachineAcceptance],
        )
      ).rows[0];
      if (body.ciRequired !== undefined) {
        await reconcileProjectCiPolicy(
          client,
          req.auth,
          projectId,
          before.ci_required as boolean,
          row.ci_required as boolean,
        );
      }
      if (ciChanged || machineAcceptanceChanged) {
        await writeTimeline(client, req.auth, {
          projectId,
          eventType: 'project.updated',
          targetType: 'project',
          targetId: projectId,
          summary: `项目「${row.name}」验证门配置更新（CI:${row.ci_required ? '开' : '关'} / 机器验收:${row.machine_acceptance_required ? '开' : '关'}）`,
          payload: {
            ciRequired: row.ci_required,
            ciPolicyRevision: row.ci_policy_revision,
            machineAcceptanceRequired: row.machine_acceptance_required,
          },
        });
      }
      return { id: row.id, ciRequired: row.ci_required, machineAcceptanceRequired: row.machine_acceptance_required };
    });
    res.json(result);
  }),
);

/** 旧客户端只读观察视图；Runner 必须使用 /runner-jobs/claim 建立可信租约。 */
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
        AND NOT EXISTS (
          SELECT 1 FROM ci_runs r
          JOIN runner_attestations ra ON ra.id = r.attestation_id AND ra.status = 'verified'
          WHERE r.changeset_id = cs.id AND r.status = 'passed' AND r.trust_status = 'verified'
        )`;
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
          // 仅供人工观察；可信 Job 的 commit 由服务端 spec 固定。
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
 * 旧客户端的机器验收只读观察视图：交付评审/测试阶段的任务中，
 * 存在 required×机器可验用例、且该用例在活跃 ChangeSet 上还没有"机器执行的 passed"。
 * 该接口不分配租约或 nonce；可信 Runner 必须改用 /runner-jobs/claim。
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
          JOIN runner_attestations ra ON ra.id = tr.attestation_id AND ra.status = 'verified'
          WHERE tr.test_case_id = tc.id AND tr.changeset_id = cs.id AND tr.status = 'passed'
            AND tr.trust_status = 'verified' AND tr.executed_commit_sha IS NOT NULL))`;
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

/** 兼容拒绝路由：防止旧客户端把普通 API Key 的自报结果误当成可信 CI。 */
ciRouter.post(
  '/changesets/:changesetId/ci-runs',
  h(async (req, res) => {
    requireScope(req.auth, 'ci_run', 'create');
    throw Errors.forbidden('CI 结果必须通过已签名的 Runner Job Attestation 提交');
  }),
);
