import crypto from 'node:crypto';
import type pg from 'pg';
import type { AuthContext } from '../../common/auth.js';
import { Errors } from '../../common/errors.js';
import { writeTimeline } from '../../common/infra.js';
import { DELIVERY_STATES, recomputeDeliveryStatus } from '../changeset/delivery-status.js';

export type RunnerJobType = 'ci' | 'acceptance';

export function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw Errors.validation('Canonical JSON 不允许非有限数值');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const entries = Object.keys(record).sort().map((key) => {
      if (record[key] === undefined) throw Errors.validation('Canonical JSON 不允许 undefined', { key });
      return `${JSON.stringify(key)}:${canonicalJson(record[key])}`;
    });
    return `{${entries.join(',')}}`;
  }
  throw Errors.validation('Canonical JSON 包含不支持的值类型', { valueType: typeof value });
}

export function sha256Digest(value: unknown): string {
  return `sha256:${crypto.createHash('sha256').update(canonicalJson(value)).digest('hex')}`;
}

async function loadVerifiedChangeset(client: pg.PoolClient, changesetId: string) {
  const row = (
    await client.query(
      `SELECT cs.id, cs.project_id, cs.task_id, cs.repository_id, cs.status,
              p.ci_required, p.ci_policy_revision, p.machine_acceptance_required,
              gv.id AS git_verification_id, gv.status AS git_verification_status,
              gv.head_commit_sha, gv.tree_sha, gv.diff_hash, gv.verifier_version
         FROM changesets cs
         JOIN projects p ON p.id = cs.project_id
         JOIN git_verifications gv ON gv.id = cs.git_verification_id
        WHERE cs.id = $1`,
      [changesetId],
    )
  ).rows[0];
  if (!row) throw Errors.notFound('已验证 ChangeSet', changesetId);
  if (row.git_verification_status !== 'verified') {
    throw Errors.conflict('GIT_VERIFICATION_REQUIRED', 'Runner Job 只能绑定已验证的 Git 提交', {
      changesetId,
      gitVerificationStatus: row.git_verification_status,
    });
  }
  return row;
}

async function insertJob(
  client: pg.PoolClient,
  input: {
    projectId: string;
    jobType: RunnerJobType;
    changesetId: string;
    taskId: string;
    testCaseId?: string | null;
    commitSha: string;
    environmentId?: string | null;
    environmentGeneration?: number | null;
    expectedSnapshotId?: string | null;
    expectedCheckNames?: string[];
    policy: Record<string, unknown>;
    spec: Record<string, unknown>;
  },
) {
  const specDigest = sha256Digest(input.spec);
  const inserted = (
    await client.query(
      `INSERT INTO runner_jobs
         (project_id, job_type, changeset_id, task_id, test_case_id, commit_sha,
          environment_id, environment_generation, expected_snapshot_id, expected_check_names,
          policy_json, spec_json, spec_digest)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
       ON CONFLICT DO NOTHING
       RETURNING *`,
      [
        input.projectId,
        input.jobType,
        input.changesetId,
        input.taskId,
        input.testCaseId ?? null,
        input.commitSha,
        input.environmentId ?? null,
        input.environmentGeneration ?? null,
        input.expectedSnapshotId ?? null,
        input.expectedCheckNames ?? [],
        JSON.stringify(input.policy),
        JSON.stringify(input.spec),
        specDigest,
      ],
    )
  ).rows[0];
  if (inserted) return { row: inserted, created: true };
  const existing = (
    await client.query(
      `SELECT * FROM runner_jobs
        WHERE job_type = $1 AND changeset_id = $2
          AND test_case_id IS NOT DISTINCT FROM $3 AND spec_digest = $4`,
      [input.jobType, input.changesetId, input.testCaseId ?? null, specDigest],
    )
  ).rows[0];
  return { row: existing, created: false };
}

function expectedAcceptanceChecks(executionSpec: Record<string, unknown>): string[] {
  const calls = Array.isArray(executionSpec.calls) ? executionSpec.calls : [];
  const expected: string[] = [];
  for (const [callIndex, rawCall] of calls.entries()) {
    if (!rawCall || typeof rawCall !== 'object' || Array.isArray(rawCall)) continue;
    const call = rawCall as Record<string, unknown>;
    expected.push(`acceptance:call:${callIndex + 1}:status`);
    expected.push(`acceptance:call:${callIndex + 1}:contract-schema`);
    const expect = call.expect && typeof call.expect === 'object' && !Array.isArray(call.expect)
      ? call.expect as Record<string, unknown>
      : {};
    const assertions = Array.isArray(expect.bodyAssert) ? expect.bodyAssert : [];
    for (let assertionIndex = 0; assertionIndex < assertions.length; assertionIndex += 1) {
      expected.push(`acceptance:call:${callIndex + 1}:body-assert:${assertionIndex + 1}`);
    }
  }
  return expected;
}

/** Called by the trusted Git verifier transaction after ChangeSet creation. */
export async function enqueueCiJobForVerifiedChangeset(
  client: pg.PoolClient,
  auth: AuthContext,
  changesetId: string,
) {
  const changeset = await loadVerifiedChangeset(client, changesetId);
  if (!changeset.ci_required) return null;
  const policy = {
    ciRequired: true,
    ciPolicyRevision: Number(changeset.ci_policy_revision),
    requireAllChecksPassed: true,
    requireZeroExitCode: true,
  };
  const spec = {
    version: 1,
    jobType: 'ci',
    projectId: changeset.project_id,
    taskId: changeset.task_id,
    changesetId: changeset.id,
    repositoryId: changeset.repository_id,
    commitSha: changeset.head_commit_sha,
    ciPolicyRevision: Number(changeset.ci_policy_revision),
    gitVerification: {
      id: changeset.git_verification_id,
      treeSha: changeset.tree_sha,
      diffHash: changeset.diff_hash,
      verifierVersion: changeset.verifier_version,
    },
    policy,
    environment: null,
  };
  const { row: job, created } = await insertJob(client, {
    projectId: changeset.project_id,
    jobType: 'ci',
    changesetId: changeset.id,
    taskId: changeset.task_id,
    commitSha: changeset.head_commit_sha,
    policy,
    spec,
  });
  if (created) {
    await writeTimeline(client, auth, {
      projectId: changeset.project_id,
      eventType: 'runner_job.created',
      targetType: 'runner_job',
      targetId: job.id,
      summary: `创建 ChangeSet ${changeset.id} 的可信 CI Job`,
      payload: { changesetId: changeset.id, jobType: 'ci', specDigest: job.spec_digest },
    });
  }
  return job;
}

export async function enqueueAcceptanceJob(
  client: pg.PoolClient,
  auth: AuthContext,
  testCaseId: string,
  changesetId: string,
) {
  const changeset = await loadVerifiedChangeset(client, changesetId);
  const testCase = (
    await client.query(
      `SELECT id, task_id, title, execution_spec, is_required, status
         FROM test_cases WHERE id = $1 AND task_id = $2`,
      [testCaseId, changeset.task_id],
    )
  ).rows[0];
  if (!testCase) throw Errors.notFound('测试用例', testCaseId);
  if (!testCase.is_required || testCase.status !== 'active' || !testCase.execution_spec) return null;
  const executionSpec = testCase.execution_spec as Record<string, unknown>;
  const expectedCheckNames = expectedAcceptanceChecks(executionSpec);
  if (!expectedCheckNames.length) return null;
  const explicitSnapshotId = typeof executionSpec.snapshotId === 'string' ? executionSpec.snapshotId : null;
  if (explicitSnapshotId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(explicitSnapshotId)) {
    throw Errors.validation('executionSpec.snapshotId 必须是 UUID', { testCaseId, snapshotId: explicitSnapshotId });
  }
  const snapshot = explicitSnapshotId
    ? (
        await client.query(
          `SELECT id FROM test_data_snapshots
            WHERE id = $1 AND test_case_id = $2 AND project_id = $3 AND deleted_at IS NULL`,
          [explicitSnapshotId, testCase.id, changeset.project_id],
        )
      ).rows[0]
    : (
        await client.query(
          `SELECT id FROM test_data_snapshots
            WHERE test_case_id = $1 AND project_id = $2 AND deleted_at IS NULL
            ORDER BY created_at DESC LIMIT 1`,
          [testCase.id, changeset.project_id],
        )
      ).rows[0];
  if (!snapshot) return null;
  const environment = (
    await client.query(
      `SELECT e.id, e.provider_generation, e.current_snapshot_id
         FROM test_environments e
        WHERE e.project_id = $1 AND e.leased_for_task_id = $2
          AND e.status = 'in_use' AND e.lease_expires_at > now() + interval '30 seconds'
          AND e.current_snapshot_id = $4
          AND e.provider_name = 'docker-postgres' AND e.provider_resource_id IS NOT NULL
          AND e.provider_state->>'health' = 'healthy'
          AND e.last_health_check_at > now() - interval '90 seconds'
          AND (e.leased_for_test_case_id IS NULL OR e.leased_for_test_case_id = $3)
          AND NOT EXISTS (
            SELECT 1 FROM test_environment_operations operation
             WHERE operation.environment_id = e.id AND operation.status = 'running'
          )
        ORDER BY (e.leased_for_test_case_id = $3) DESC, e.lease_expires_at DESC
        LIMIT 1`,
      [changeset.project_id, changeset.task_id, testCase.id, snapshot.id],
    )
  ).rows[0];
  if (!environment) return null;
  const policy = {
    machineAcceptanceRequired: changeset.machine_acceptance_required,
    requireAllChecksPassed: true,
    requireZeroExitCode: true,
  };
  const spec = {
    version: 1,
    jobType: 'acceptance',
    projectId: changeset.project_id,
    taskId: changeset.task_id,
    changesetId: changeset.id,
    testCaseId: testCase.id,
    commitSha: changeset.head_commit_sha,
    executionSpec,
    expectedChecks: expectedCheckNames,
    policy,
    environment: {
      id: environment.id,
      generation: environment.provider_generation,
      snapshotId: snapshot.id,
    },
  };
  const { row: job, created } = await insertJob(client, {
    projectId: changeset.project_id,
    jobType: 'acceptance',
    changesetId: changeset.id,
    taskId: changeset.task_id,
    testCaseId: testCase.id,
    commitSha: changeset.head_commit_sha,
    environmentId: environment?.id ?? null,
    environmentGeneration: environment?.provider_generation ?? null,
    expectedSnapshotId: snapshot.id,
    expectedCheckNames,
    policy,
    spec,
  });
  if (created) {
    await writeTimeline(client, auth, {
      projectId: changeset.project_id,
      eventType: 'runner_job.created',
      targetType: 'runner_job',
      targetId: job.id,
      summary: `创建测试用例「${testCase.title}」的可信 Acceptance Job`,
      payload: { changesetId: changeset.id, testCaseId: testCase.id, jobType: 'acceptance', specDigest: job.spec_digest },
    });
  }
  return job;
}

export async function enqueueAcceptanceJobsForVerifiedChangeset(
  client: pg.PoolClient,
  auth: AuthContext,
  changesetId: string,
) {
  const changeset = await loadVerifiedChangeset(client, changesetId);
  const cases = await client.query(
    `SELECT id FROM test_cases
      WHERE task_id = $1 AND is_required AND status = 'active' AND execution_spec IS NOT NULL`,
    [changeset.task_id],
  );
  const jobs = [];
  for (const testCase of cases.rows) {
    const job = await enqueueAcceptanceJob(client, auth, testCase.id, changesetId);
    if (job) jobs.push(job);
  }
  return jobs;
}

export async function enqueueRunnerJobsForVerifiedChangeset(
  client: pg.PoolClient,
  auth: AuthContext,
  changesetId: string,
) {
  return {
    ciJob: await enqueueCiJobForVerifiedChangeset(client, auth, changesetId),
    acceptanceJobs: await enqueueAcceptanceJobsForVerifiedChangeset(client, auth, changesetId),
  };
}

/**
 * Reconcile the project CI policy with already-active delivery work.
 *
 * CI can be enabled after a verified ChangeSet was submitted. The project flag and
 * Runner queue must move atomically, otherwise the task enters `ci_running` without
 * any claimable execution job. Disabling CI cancels unfinished jobs and immediately
 * restores the delivery status derived from the existing review/test evidence.
 */
export async function reconcileProjectCiPolicy(
  client: pg.PoolClient,
  auth: AuthContext,
  projectId: string,
  previousCiRequired: boolean,
  ciRequired: boolean,
) {
  const active = (
    await client.query(
      `SELECT task.id AS task_id, changeset.id AS changeset_id,
              verification.status AS git_verification_status,
              EXISTS (
                SELECT 1
                  FROM ci_runs run
                  JOIN runner_attestations attestation
                    ON attestation.id = run.attestation_id AND attestation.status = 'verified'
                 WHERE run.changeset_id = changeset.id
                   AND run.status = 'passed' AND run.trust_status = 'verified'
                   AND NOT EXISTS (
                     SELECT 1 FROM runner_attestation_trust_revocations revocation
                      WHERE revocation.attestation_id = attestation.id
                   )
              ) AS trusted_ci_passed
         FROM tasks task
         JOIN LATERAL (
           SELECT candidate.id, candidate.git_verification_id
             FROM changesets candidate
            WHERE candidate.task_id = task.id AND candidate.status <> 'superseded'
            ORDER BY candidate.submitted_at DESC
            LIMIT 1
         ) changeset ON true
         LEFT JOIN git_verifications verification ON verification.id = changeset.git_verification_id
        WHERE task.project_id = $1 AND task.deleted_at IS NULL
          AND task.status = ANY($2::text[])
        ORDER BY task.id`,
      [projectId, DELIVERY_STATES],
    )
  ).rows as Array<{
    task_id: string;
    changeset_id: string;
    git_verification_status: string | null;
    trusted_ci_passed: boolean;
  }>;

  if (ciRequired) {
    const unverified = active.filter((item) => item.git_verification_status !== 'verified');
    if (unverified.length > 0) {
      throw Errors.conflict(
        'CI_BACKFILL_UNVERIFIED_CHANGESET',
        '开启 CI 前必须先处理没有可信 Git Verification 的当前 ChangeSet',
        { changesetIds: unverified.map((item) => item.changeset_id) },
      );
    }
    for (const item of active) {
      if (item.trusted_ci_passed) {
        await client.query(`UPDATE changesets SET ci_status = 'passed' WHERE id = $1`, [item.changeset_id]);
      } else {
        await enqueueCiJobForVerifiedChangeset(client, auth, item.changeset_id);
        await client.query(`UPDATE changesets SET ci_status = 'pending' WHERE id = $1`, [item.changeset_id]);
      }
    }
  } else if (previousCiRequired && active.length > 0) {
    const cancelled = (
      await client.query(
        `UPDATE runner_jobs job
            SET status = 'cancelled', nonce_hash = NULL, claimed_by_runner_id = NULL,
                claimed_at = NULL, heartbeat_at = NULL, lease_expires_at = NULL,
                cancelled_at = now()
          WHERE job.project_id = $1 AND job.job_type = 'ci'
            AND job.changeset_id = ANY($2::uuid[])
            AND job.status IN ('queued','claimed')
          RETURNING job.id, job.changeset_id`,
        [projectId, active.map((item) => item.changeset_id)],
      )
    ).rows;
    for (const job of cancelled) {
      await writeTimeline(client, auth, {
        projectId,
        eventType: 'runner_job.cancelled',
        targetType: 'runner_job',
        targetId: job.id,
        summary: `项目关闭 CI，Runner Job ${job.id} 已取消`,
        payload: { changesetId: job.changeset_id, reason: 'project_ci_disabled' },
      });
    }
    await client.query(
      `UPDATE changesets SET ci_status = NULL
        WHERE id = ANY($1::uuid[])`,
      [active.map((item) => item.changeset_id)],
    );
  }

  if (ciRequired || previousCiRequired !== ciRequired) {
    for (const item of active) {
      await recomputeDeliveryStatus(client, auth, item.task_id);
    }
  }
}
