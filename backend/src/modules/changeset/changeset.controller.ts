import { Router } from 'express';
import { z } from 'zod';
import type pg from 'pg';
import { getPool, withTransaction } from '../../database/db.js';
import {
  requireScope, assertProjectRole, assertProjectCapability, assertNotSameActor, acceptanceAssignmentRole,
  type AuthContext,
} from '../../common/auth.js';
import { Errors } from '../../common/errors.js';
import { h, parseBody, parsePagination, listResponse, pathParam } from '../../common/http.js';
import {
  checkpointExternalIdempotency,
  completeExternalIdempotency,
  releaseExternalIdempotency,
  reserveExternalIdempotency,
  writeTimeline,
  type ExternalIdempotencyReservation,
} from '../../common/infra.js';
import { assertTransition } from '../../common/state-machine.js';
import { recomputeUpstreamStatus } from '../../common/upstream-status.js';
import {
  checkOutOfScopeAreas,
  computeUndeclaredAreas,
  parseAreaString,
  resolveConflictsForTask,
} from '../conflict/conflict.controller.js';
import { escalateAndBlockTask, ESCALATION_LIMIT } from '../issue/escalation.js';
import {
  assertFeaturesStageEntryAllowed,
  latestApprovedFeatureStage,
  type FeatureReviewStage,
} from '../review/feature-stage-review.js';
import { openReviewRound, toReviewRound } from '../review/review-rounds.js';
import { enqueueRunnerJobsForVerifiedChangeset } from '../runner/runner-jobs.js';
import { evaluateTaskCompletionGate } from '../task/task-gates.js';
import { getActiveChangeset, recomputeDeliveryStatus } from './delivery-status.js';
import {
  GIT_VERIFIER_VERSION,
  GitVerificationError,
  evaluateChangedFileScopeEvidence,
  verifyGitReference,
  type VerifiedGitCommit,
} from './git-verifier.js';

export const changesetRouter = Router();

async function loadTask(db: pg.Pool | pg.PoolClient, id: string, forUpdate = false) {
  const row = (
    await db.query(`SELECT * FROM tasks WHERE id = $1 AND deleted_at IS NULL${forUpdate ? ' FOR UPDATE' : ''}`, [id])
  ).rows[0];
  if (!row) throw Errors.notFound('任务', id);
  return row;
}

async function taskFeatureIds(db: pg.Pool | pg.PoolClient, taskId: string): Promise<string[]> {
  return (
    await db.query(
      `SELECT feature_id FROM feature_tasks
        WHERE task_id = $1 AND deleted_at IS NULL ORDER BY feature_id`,
      [taskId],
    )
  ).rows.map((row) => row.feature_id as string);
}

async function assertTaskFeatureStageApproved(
  db: pg.Pool | pg.PoolClient,
  taskId: string,
  stage: FeatureReviewStage,
): Promise<void> {
  const featureIds = await taskFeatureIds(db, taskId);
  if (featureIds.length === 0) {
    throw Errors.validation('交付工作项必须关联至少一个功能点', { taskId, stage });
  }
  const approvals = await Promise.all(
    featureIds.map(async (featureId) => ({
      featureId,
      approval: await latestApprovedFeatureStage(db, featureId, stage),
    })),
  );
  const blocked = approvals.filter((item) => !item.approval).map((item) => item.featureId);
  if (blocked.length > 0) {
    throw Errors.conflict('FEATURE_STAGE_GATE_BLOCKED', '关联功能点尚未通过当前有效的阶段评审', {
      taskId,
      stage,
      featureIds: blocked,
    });
  }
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
  if (
    lease.account_id !== auth.accountId
    || lease.api_key_id !== auth.apiKeyId
    || (lease.agent_id ?? null) !== (auth.agentId ?? null)
  ) {
    throw Errors.forbidden('只有租约持有者可以执行该操作', { leaseId: lease.id as string });
  }
}

async function assertCanCompleteTask(
  client: pg.PoolClient,
  task: Record<string, unknown>,
  auth: AuthContext,
): Promise<Record<string, unknown> | null> {
  const member = (
    await client.query(`SELECT role FROM project_members WHERE project_id = $1 AND account_id = $2`, [
      task.project_id,
      auth.accountId,
    ])
  ).rows[0];
  const governanceOverride = !auth.agentId && !auth.runnerId
    && Boolean(member && ['maintainer', 'owner'].includes(member.role));
  if (governanceOverride) return null;

  const role = await acceptanceAssignmentRole(client, auth, task.project_id as string);
  if (!role) {
    throw Errors.forbidden('只有未绑定 Account reviewer 或绑定的 acceptor/reviewer Agent 可以执行完整验收', {
      taskId: task.id as string,
      agentId: auth.agentId,
    });
  }
  const changeset = await getActiveChangeset(client, task.id as string);
  if (!changeset) {
    throw Errors.invalidState('任务没有可供独立验收的活跃 ChangeSet', { taskId: task.id as string });
  }
  const assignment = (
    await client.query(
      `SELECT * FROM work_assignments
       WHERE project_id = $1 AND work_type = 'acceptance' AND target_type = 'task' AND target_id = $2
         AND work_key = $3 AND status = 'active' AND expires_at > now()
         AND account_id = $4 AND api_key_id IS NOT DISTINCT FROM $5::uuid
         AND agent_id IS NOT DISTINCT FROM $6::uuid
       FOR UPDATE`,
      [
        task.project_id,
        task.id,
        `acceptance:${task.id}:${changeset.id}`,
        auth.accountId,
        auth.apiKeyId,
        auth.agentId,
      ],
    )
  ).rows[0];
  if (!assignment) {
    throw Errors.forbidden('必须先领取当前 ChangeSet 的完整验收工作，且占用 Principal 必须精确匹配', {
      taskId: task.id as string,
      changesetId: changeset.id as string,
      role,
    });
  }
  await assertNotSameActor(client, task.project_id as string, {
    accountId: changeset.submitted_by_account_id as string | null,
    apiKeyId: changeset.submitted_by_api_key_id as string | null,
    agentId: changeset.submitted_by_agent_id as string | null,
  }, auth);
  return assignment;
}

function toGitVerification(r: Record<string, unknown>) {
  return {
    id: r.git_verification_id ?? r.id,
    status: r.git_verification_status ?? r.status,
    refName: r.ref_name,
    baseCommitSha: r.base_commit_sha ?? null,
    targetRefName: r.target_ref_name,
    targetRefCommitSha: r.target_ref_commit_sha,
    baselinePolicy: r.baseline_policy,
    headCommitSha: r.head_commit_sha,
    treeSha: r.tree_sha,
    diffHash: r.diff_hash,
    verifierVersion: r.verifier_version,
    verifiedAt: r.completed_at ?? null,
  };
}

function toChangeSet(
  r: Record<string, unknown>,
  commits?: Array<Record<string, unknown>>,
  verification?: Record<string, unknown>,
) {
  return {
    id: r.id, seq: r.seq, projectId: r.project_id, taskId: r.task_id,
    repositoryId: r.repository_id, contextSnapshotId: r.context_snapshot_id,
    gitVerificationId: r.git_verification_id,
    branch: r.branch, diffSummary: r.diff_summary,
    changedFiles: r.changed_files ?? [], changedAreas: r.changed_areas ?? [],
    changedAreasSource: 'submitter_semantic_description',
    status: r.status, ciStatus: r.ci_status ?? null, reviewStatus: r.review_status,
    submittedAt: r.submitted_at,
    ...(verification ? { gitVerification: toGitVerification(verification) } : {}),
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

async function preflightGitSubmission(
  auth: AuthContext,
  taskId: string,
  contextSnapshotId: string,
  repositoryId: string,
) {
  const pool = getPool();
  const task = await loadTask(pool, taskId);
  await assertProjectRole(pool, auth, task.project_id, 'write');
  await assertProjectCapability(pool, auth, task.project_id, 'changeset:create');
  await assertFeaturesStageEntryAllowed(pool, await taskFeatureIds(pool, task.id as string), 'development');
  const lease = (
    await pool.query(
      `SELECT * FROM task_leases
        WHERE task_id = $1 AND status = 'active' AND expires_at > now()`,
      [task.id],
    )
  ).rows[0];
  if (!lease) throw Errors.leaseExpired(task.id);
  assertLeaseHolder(lease, auth);
  if (task.status === 'context_stale') throw Errors.contextStale(task.id);
  let current = task.status as string;
  if (current === 'test_failed' || current === 'review_failed') current = assertTransition('task', current, 'resume');
  assertTransition('task', current, 'submit_changeset');
  const snapshot = (
    await pool.query(
      `SELECT snapshot.id, snapshot.is_stale,
              snapshot.id = latest.id AS is_latest
         FROM context_snapshots snapshot
         JOIN LATERAL (
           SELECT id FROM context_snapshots WHERE task_id = $1 ORDER BY created_at DESC LIMIT 1
         ) latest ON true
        WHERE snapshot.id = $2 AND snapshot.task_id = $1`,
      [task.id, contextSnapshotId],
    )
  ).rows[0];
  if (!snapshot || snapshot.is_stale || !snapshot.is_latest) throw Errors.contextStale(task.id);
  const repository = (
    await pool.query(
      `SELECT * FROM repositories
        WHERE id = $1 AND project_id = $2 AND status = 'active'`,
      [repositoryId, task.project_id],
    )
  ).rows[0];
  if (!repository) throw Errors.notFound('仓库', repositoryId);
  return { task, repository };
}

async function persistGitVerification(
  auth: AuthContext,
  repository: Record<string, unknown>,
  input: { branch: string; targetBranch: string; headCommitSha: string },
  reservation: ExternalIdempotencyReservation<{ gitVerificationId?: string }>,
): Promise<{ row: Record<string, unknown> }> {
  const pool = getPool();
  const checkpointId = reservation.externalSnapshot?.gitVerificationId;
  if (checkpointId) {
    const checkpoint = (
      await pool.query(
        `SELECT * FROM git_verifications
          WHERE id = $1 AND idempotency_record_id = $2 AND repository_id = $3
            AND ref_name = $4 AND target_ref_name = $5
            AND requested_head_commit_sha = $6 AND status = 'verified'`,
        [
          checkpointId,
          reservation.recordId,
          repository.id,
          `refs/heads/${input.branch}`,
          `refs/heads/${input.targetBranch}`,
          input.headCommitSha.toLowerCase(),
        ],
      )
    ).rows[0];
    if (!checkpoint) {
      throw Errors.conflict('IDEMPOTENCY_EXTERNAL_RESULT_INVALID', '幂等请求保存的 Git 验证结果不可复用');
    }
    return { row: checkpoint };
  }

  let pending = reservation.recordId
    ? (
        await pool.query('SELECT * FROM git_verifications WHERE idempotency_record_id = $1', [reservation.recordId])
      ).rows[0]
    : null;
  if (!pending) {
    pending = (
      await pool.query(
        `INSERT INTO git_verifications
           (repository_id, ref_name, target_ref_name, baseline_policy,
            requested_head_commit_sha, verifier_version, idempotency_record_id,
            verified_by_account_id, verified_by_api_key_id, verified_by_agent_id)
         VALUES ($1,$2,$3,'target_ref_merge_base',$4,$5,$6,$7,$8,$9) RETURNING *`,
        [
          repository.id,
          `refs/heads/${input.branch}`,
          `refs/heads/${input.targetBranch}`,
          input.headCommitSha.toLowerCase(),
          GIT_VERIFIER_VERSION,
          reservation.recordId,
          auth.accountId,
          auth.apiKeyId,
          auth.agentId,
        ],
      )
    ).rows[0];
  }
  if (
    pending.repository_id !== repository.id
    || pending.ref_name !== `refs/heads/${input.branch}`
    || pending.target_ref_name !== `refs/heads/${input.targetBranch}`
    || pending.requested_head_commit_sha !== input.headCommitSha.toLowerCase()
  ) {
    throw Errors.conflict('IDEMPOTENCY_EXTERNAL_RESULT_INVALID', '幂等工作与 Git 验证请求不匹配');
  }
  if (pending.status === 'verified') return { row: pending };
  if (pending.status !== 'pending') {
    throw new GitVerificationError(
      (pending.error_code as string | null) ?? 'GIT_VERIFICATION_FAILED',
      (pending.error_message as string | null) ?? 'Git 验证失败',
    );
  }
  try {
    const result = await verifyGitReference({
      gitUrl: repository.git_url as string,
      branch: input.branch,
      targetBranch: input.targetBranch,
      headCommitSha: input.headCommitSha,
    });
    const row = await withTransaction(async (client) => {
      const verified = (
        await client.query(
          `UPDATE git_verifications
              SET base_commit_sha = $2, head_commit_sha = $3, tree_sha = $4, diff_hash = $5,
                  changed_files = $6, commits_json = $7, target_ref_commit_sha = $8,
                  status = 'verified', completed_at = now()
            WHERE id = $1 AND status = 'pending' RETURNING *`,
          [
            pending.id,
            result.baseCommitSha,
            result.headCommitSha,
            result.treeSha,
            result.diffHash,
            JSON.stringify(result.changedFiles),
            JSON.stringify(result.commits),
            result.targetRefCommitSha,
          ],
        )
      ).rows[0];
      if (!verified) throw new Error('Git verification terminal update lost');
      await checkpointExternalIdempotency(client, reservation, { gitVerificationId: verified.id });
      await client.query(
        `UPDATE repositories
            SET git_verification_status = 'verified', git_verified_at = now(),
                git_verification_error = NULL, updated_at = now()
          WHERE id = $1`,
        [repository.id],
      );
      return verified;
    });
    return { row };
  } catch (cause) {
    const failure = cause instanceof GitVerificationError
      ? cause
      : new GitVerificationError('GIT_VERIFICATION_FAILED', 'Git 验证失败');
    await withTransaction(async (client) => {
      await client.query(
        `UPDATE git_verifications
            SET status = 'failed', error_code = $2, error_message = $3, completed_at = now()
          WHERE id = $1 AND status = 'pending'`,
        [pending.id, failure.code, failure.message.slice(0, 2_000)],
      );
      await client.query(
        `UPDATE repositories
            SET git_verification_status = 'failed', git_verification_error = $2, updated_at = now()
          WHERE id = $1`,
        [repository.id, `${failure.code}: ${failure.message}`.slice(0, 2_000)],
      );
    });
    throw Errors.conflict(failure.code, failure.message, {
      gitVerificationId: pending.id,
      ...failure.details,
    });
  }
}

changesetRouter.post(
  '/tasks/:taskId/changesets',
  h(async (req, res) => {
    requireScope(req.auth, 'changeset', 'create');
    const body = parseBody(
      z
        .object({
          contextSnapshotId: z.string().uuid(),
          repositoryId: z.string().uuid(),
          branch: z.string().min(1).max(240),
          headCommitSha: z.string().regex(/^[0-9a-fA-F]{40,64}$/),
          diffSummary: z.string().min(1),
          // changedAreas is submitter-authored semantic intent. Files and commits always come from Git.
          changedAreas: z.array(z.string()).min(1),
          overrideOutOfScope: z.boolean().default(false),
        })
        .strict(),
      req.body,
    );
    const idempotency = await reserveExternalIdempotency<
      Record<string, unknown>,
      { gitVerificationId?: string }
    >(req, 'changeset:create');
    if (idempotency.replayed) {
      res.status(201).json(idempotency.result);
      return;
    }
    const { reservation } = idempotency;
    const taskId = pathParam(req, 'taskId');
    let externalVerified = Boolean(reservation.externalSnapshot?.gitVerificationId);
    try {
      const preflight = await preflightGitSubmission(req.auth, taskId, body.contextSnapshotId, body.repositoryId);
      const targetBranch = String(preflight.repository.default_branch ?? '').trim();
      if (!targetBranch) throw Errors.conflict('GIT_TARGET_REF_REQUIRED', '仓库缺少受信 defaultBranch 配置');
      const verification = await persistGitVerification(req.auth, preflight.repository, {
        branch: body.branch,
        targetBranch,
        headCommitSha: body.headCommitSha,
      }, reservation);
      externalVerified = true;
      const { result } = await completeExternalIdempotency(reservation, async (client) => {
        // Lock policy before Task to serialize CI enable/disable with ChangeSet finalization.
        // Both configuration routes use project FOR UPDATE then lock delivery Tasks.
        const projectPolicy = (
          await client.query(
            `SELECT id, ci_required, ci_policy_revision, machine_acceptance_required
               FROM projects WHERE id = $1 FOR SHARE`,
            [preflight.task.project_id],
          )
        ).rows[0];
        if (!projectPolicy) throw Errors.notFound('项目', preflight.task.project_id as string);
        const task = await loadTask(client, taskId, true);
        if (task.project_id !== projectPolicy.id) {
          throw Errors.conflict('TASK_PROJECT_CHANGED', '任务所属项目在 Git 验证期间发生变化', { taskId });
        }
        await assertProjectRole(client, req.auth, task.project_id, 'write');
        await assertProjectCapability(client, req.auth, task.project_id, 'changeset:create');
        await assertFeaturesStageEntryAllowed(
          client, await taskFeatureIds(client, task.id as string), 'development',
        );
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
        // 快照中的上游版本必须与当前一致，基于旧版上游的产出不得提交。
        const snapJson = (snapshot.snapshot_json ?? {}) as Record<string, unknown>;
        for (const [table, key] of [
          ['requirements', 'requirementVersions'],
          ['features', 'featureVersions'],
          ['design_docs', 'designVersions'],
        ] as const) {
          const versions = (snapJson[key] ?? {}) as Record<string, number>;
          for (const [id, version] of Object.entries(versions)) {
            const current = (
              await client.query(`SELECT version FROM ${table} WHERE id = $1 AND deleted_at IS NULL`, [id])
            ).rows[0];
            if (!current || current.version !== version) throw Errors.contextStale(task.id);
          }
        }
        if (snapJson.taskVersion !== task.version) throw Errors.contextStale(task.id);
        const baselineSnapshots = (snapJson.contractBaselines ?? {}) as Record<
          string,
          { baselineId?: string; revisionId?: string; revisionNumber?: number; contentHash?: string }
        >;
        for (const [contractId, baseline] of Object.entries(baselineSnapshots)) {
          const current = (
            await client.query(
              `SELECT cb.id, cb.contract_version_id, cb.content_hash, cb.status,
                      cv.version, c.active_baseline_id, c.status AS contract_status
                 FROM task_contract_links tcl
                 JOIN contract_baselines cb ON cb.id = tcl.baseline_id
                 JOIN contract_versions cv ON cv.id = cb.contract_version_id
                 JOIN contracts c ON c.id = cb.contract_id AND c.deleted_at IS NULL
                WHERE tcl.task_id = $1 AND tcl.contract_id = $2 AND tcl.deleted_at IS NULL`,
              [task.id, contractId],
            )
          ).rows[0];
          if (
            !current || current.id !== baseline.baselineId || current.contract_version_id !== baseline.revisionId
            || current.version !== baseline.revisionNumber || current.content_hash !== baseline.contentHash
            || current.status !== 'active' || current.contract_status !== 'frozen'
            || current.active_baseline_id !== current.id
          ) throw Errors.contextStale(task.id);
        }
        const repo = (
          await client.query(
            `SELECT id, default_branch FROM repositories WHERE id = $1 AND project_id = $2 AND status = 'active'`,
            [body.repositoryId, task.project_id],
          )
        ).rows[0];
        if (!repo) throw Errors.notFound('仓库', body.repositoryId);
        const trustedGit = (
          await client.query(
            `SELECT * FROM git_verifications
              WHERE id = $1 AND repository_id = $2 AND status = 'verified'
                AND ref_name = $3 AND requested_head_commit_sha = $4
                AND target_ref_name = $5 AND target_ref_commit_sha IS NOT NULL
                AND baseline_policy = 'target_ref_merge_base'
              FOR SHARE`,
            [
              verification.row.id,
              body.repositoryId,
              `refs/heads/${body.branch}`,
              body.headCommitSha.toLowerCase(),
              `refs/heads/${repo.default_branch}`,
            ],
          )
        ).rows[0];
        if (!trustedGit) {
          throw Errors.conflict('GIT_VERIFICATION_REQUIRED', 'ChangeSet 必须绑定本次请求的可信 Git 验证结果');
        }
        // 超范围默认阻断：changedAreas 超出任务声明的影响范围 -> 409 OUT_OF_SCOPE，
        // 显式 overrideOutOfScope=true 放行（放行时保留原告警行为：timeline warning + out_of_scope 冲突）
        const undeclaredPreview = await computeUndeclaredAreas(client, task.id, body.changedAreas);
        if (undeclaredPreview.length && !body.overrideOutOfScope) {
          throw Errors.conflict('OUT_OF_SCOPE', 'ChangeSet 修改了任务边界外的影响范围，如确需修改请传 overrideOutOfScope=true', {
            taskId: task.id,
            undeclaredAreas: undeclaredPreview,
          });
        }
        const taskPathScopes = (
          await client.query(
            `SELECT area_key FROM impact_areas
              WHERE task_id = $1 AND area_type = 'path' AND change_type <> 'read'
              ORDER BY area_key`,
            [task.id],
          )
        ).rows.map((row) => row.area_key as string);
        const submittedPathScopes = body.changedAreas
          .map((raw) => parseAreaString(raw))
          .filter((area) => area.areaType === 'path')
          .map((area) => area.areaKey);
        const changedFiles = Array.isArray(trustedGit.changed_files)
          ? trustedGit.changed_files.filter((file: unknown): file is string => typeof file === 'string')
          : [];
        const scopeEvidence = evaluateChangedFileScopeEvidence({
          changedFiles,
          taskPathScopes,
          submittedPathScopes,
        });
        if (!scopeEvidence.valid) {
          throw Errors.conflict(
            'OUT_OF_SCOPE',
            'Git 验证得到的 changedFiles 无法由任务与 ChangeSet 的 path scope 共同证明',
            { taskId: task.id, ...scopeEvidence },
          );
        }
        // 同任务旧的活跃 ChangeSet 置 superseded（04 §6：失败/打回不回流，新提交替代）
        await client.query(
          `UPDATE changesets SET status = 'superseded', updated_at = now()
           WHERE task_id = $1 AND status <> 'superseded'`,
          [task.id],
        );
        // CI 门（09_CI_INTEGRATION）：开启 CI 的项目提交即 pending，只接受可信 Runner 回写。
        const ciRequired = projectPolicy.ci_required as boolean;
        const cs = (
          await client.query(
            `INSERT INTO changesets
               (project_id, task_id, repository_id, git_verification_id, context_snapshot_id, branch,
               diff_summary, changed_files, changed_areas, status, ci_status,
               submitted_by_account_id, submitted_by_api_key_id, submitted_by_agent_id)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'submitted',$10,$11,$12,$13) RETURNING *`,
            [
              task.project_id,
              task.id,
              body.repositoryId,
              trustedGit.id,
              body.contextSnapshotId,
              body.branch,
              body.diffSummary,
              JSON.stringify(trustedGit.changed_files ?? []),
              JSON.stringify(body.changedAreas),
              ciRequired ? 'pending' : null,
              req.auth.accountId,
              req.auth.apiKeyId,
              req.auth.agentId,
            ],
          )
        ).rows[0];
        const commits: Array<Record<string, unknown>> = [];
        const verifiedCommits = (trustedGit.commits_json ?? []) as VerifiedGitCommit[];
        for (const [index, commit] of verifiedCommits.entries()) {
          commits.push(
            (
              await client.query(
                `INSERT INTO commit_records
                   (changeset_id, repository_id, commit_order, commit_sha,
                    commit_message, author_name, committed_at)
                 VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
                [
                  cs.id,
                  body.repositoryId,
                  index + 1,
                  commit.sha,
                  commit.message ?? null,
                  commit.authorName ?? null,
                  commit.committedAt ?? null,
                ],
              )
            ).rows[0],
          );
        }
        const reviewRound = await openReviewRound(client, req.auth, {
          projectId: task.project_id,
          targetType: 'changeset',
          targetId: cs.id,
          revisionNumber: 1,
        });
        await enqueueRunnerJobsForVerifiedChangeset(client, req.auth, cs.id);
        // 超范围 override 放行：写 warning + out_of_scope 冲突 + timeline（08 §10 原告警行为）
        const undeclaredAreas = await checkOutOfScopeAreas(client, req.auth, task, cs.id, body.changedAreas);
        await client.query(`UPDATE tasks SET status = $2, updated_at = now() WHERE id = $1`, [task.id, target]);
        await writeTimeline(client, req.auth, {
          projectId: task.project_id,
          eventType: 'changeset.submitted',
          targetType: 'changeset',
          targetId: cs.id,
          summary: `任务「${task.title}」提交可信 ChangeSet（${body.branch}，${commits.length} commits）`,
          payload: {
            taskId: task.id,
            branch: body.branch,
            gitVerificationId: trustedGit.id,
            headCommitSha: trustedGit.head_commit_sha,
            diffHash: trustedGit.diff_hash,
            undeclaredAreas,
            reviewRoundId: reviewRound.id,
          },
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
        // 同一任务 supersede 次数达上限时自动 blocked，并把关联 Issue 升级为 critical。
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
          ...toChangeSet(cs, commits, trustedGit),
          reviewRound: toReviewRound(reviewRound),
          taskStatus: updatedTask.status,
          escalationIssueId,
          warnings: undeclaredAreas.length
            ? [{ code: 'OUT_OF_SCOPE', message: 'ChangeSet 修改了任务边界外的影响范围', undeclaredAreas }]
            : [],
        };
      });
      res.status(201).json(result);
    } catch (error) {
      await releaseExternalIdempotency(reservation, !externalVerified).catch(() => undefined);
      throw error;
    }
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
          await getPool().query(
            `SELECT * FROM commit_records
              WHERE changeset_id = ANY($1::uuid[]) ORDER BY changeset_id, commit_order`,
            [rows.map((r) => r.id)],
          )
        ).rows
      : [];
    const verificationRows = rows.length
      ? (
          await getPool().query(
            `SELECT * FROM git_verifications WHERE id = ANY($1::uuid[])`,
            [rows.map((r) => r.git_verification_id)],
          )
        ).rows
      : [];
    const items = rows.map((r) => toChangeSet(
      r,
      commitRows.filter((commit) => commit.changeset_id === r.id),
      verificationRows.find((item) => item.id === r.git_verification_id),
    ));
    res.json(listResponse(items, total, p));
  }),
);

changesetRouter.post(
  '/tasks/:taskId/complete',
  h(async (req, res) => {
    requireScope(req.auth, 'task', 'complete');
    const result = await withTransaction(async (client) => {
      let task = await loadTask(client, pathParam(req, 'taskId'), true);
      await assertProjectRole(client, req.auth, task.project_id, 'write');
      await assertProjectCapability(client, req.auth, task.project_id, 'task:complete');
      const acceptanceAssignment = await assertCanCompleteTask(client, task, req.auth);
      // 先按最新证据重算展示状态，再做 complete 裁决（07 §10 / §11）
      task = await recomputeDeliveryStatus(client, req.auth, task.id);
      const gate = await evaluateTaskCompletionGate(client, task.id);
      if (!gate.passed) {
        throw Errors.invalidState('任务未满足完成条件', {
          missingConditions: gate.missingConditions,
          checks: gate.checks,
          currentStatus: task.status,
        });
      }
      // 交付证据完整后，最终完成仍必须绑定当前有效的 Feature acceptance 批准。
      await assertTaskFeatureStageApproved(client, task.id as string, 'acceptance');
      const cs = await getActiveChangeset(client, task.id);
      if (!cs) throw Errors.invalidState('任务没有活跃 ChangeSet');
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
        payload: {
          fromStatus: task.status,
          toStatus: target,
          changesetId: cs.id,
          acceptanceAssignmentId: acceptanceAssignment?.id ?? null,
        },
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
