import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import type pg from 'pg';
import { getPool, withTransaction } from '../../database/db.js';
import { hashApiKey, requireScope, type AuthContext } from '../../common/auth.js';
import { Errors } from '../../common/errors.js';
import { h, listResponse, parseBody, parsePagination, pathParam } from '../../common/http.js';
import { withIdempotency, writeAudit, writeTimeline } from '../../common/infra.js';
import { allowedCommands, assertTransition } from '../../common/state-machine.js';
import { insertIssue } from '../issue/issue.controller.js';
import {
  assertFeaturesStageEntryAllowed,
  evaluateFeatureStageEntryGate,
} from '../review/feature-stage-review.js';
import { recomputeDeliveryStatus } from '../changeset/delivery-status.js';
import { recomputeUpstreamStatus } from '../../common/upstream-status.js';
import { canonicalJson, sha256Digest } from './runner-jobs.js';
import { decryptEnvironmentCredentials, requireTestEnvironmentProvider } from '../test-env/capability.js';

export const runnerRouter = Router();

async function runnerJobFeatureIds(
  client: pg.Pool | pg.PoolClient,
  job: Record<string, unknown>,
): Promise<string[]> {
  return (
    await client.query(
      `SELECT feature_id FROM feature_tasks
        WHERE task_id = $1 AND deleted_at IS NULL ORDER BY feature_id`,
      [job.task_id],
    )
  ).rows.map((row) => row.feature_id as string);
}

async function runnerAcceptanceStageReady(
  client: pg.Pool | pg.PoolClient,
  job: Record<string, unknown>,
): Promise<boolean> {
  if (job.job_type !== 'acceptance') return true;
  const task = (
    await client.query(`SELECT status FROM tasks WHERE id = $1 AND deleted_at IS NULL`, [job.task_id])
  ).rows[0];
  if (!task || task.status === 'done') return false;
  const featureIds = await runnerJobFeatureIds(client, job);
  if (featureIds.length === 0) return false;
  const gates = await Promise.all(
    featureIds.map((featureId) => evaluateFeatureStageEntryGate(client, featureId, 'verification')),
  );
  return gates.every((gate) => gate.allowed);
}

async function assertRunnerJobTargetMutable(
  client: pg.Pool | pg.PoolClient,
  job: Record<string, unknown>,
): Promise<void> {
  const task = (
    await client.query(`SELECT status FROM tasks WHERE id = $1 AND deleted_at IS NULL`, [job.task_id])
  ).rows[0];
  if (!task) throw Errors.notFound('Runner Job 任务', String(job.task_id));
  if (task.status === 'done') {
    throw Errors.conflict('RUNNER_JOB_TARGET_TERMINAL', '已完成任务不接受迟到的 Runner 结果', {
      taskId: job.task_id,
      jobId: job.id,
      status: task.status,
    });
  }
}

async function assertRunnerAcceptanceStageReady(
  client: pg.Pool | pg.PoolClient,
  job: Record<string, unknown>,
): Promise<void> {
  if (job.job_type !== 'acceptance') return;
  await assertRunnerJobTargetMutable(client, job);
  await assertFeaturesStageEntryAllowed(client, await runnerJobFeatureIds(client, job), 'verification');
}

const RUNNER_SCOPES = [
  'runner_job:claim',
  'runner_job:heartbeat',
  'runner_job:credentials',
  'runner_job:complete',
] as const;
const digestSchema = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const artifactDigestSchema = z.string().regex(/^(?:sha256:[0-9a-f]{64}|sha512:[0-9a-f]{128})$/);
const runnerCapabilitiesSchema = z.array(z.enum(['ci', 'acceptance'])).min(1).default(['ci', 'acceptance']);
const expirySchema = z.string().datetime().refine((value) => new Date(value).getTime() > Date.now(), {
  message: 'expiresAt 必须晚于当前时间',
});

const attestationPayloadSchema = z.object({
  version: z.literal(1),
  jobId: z.string().uuid(),
  nonce: z.string().min(32).max(256),
  specDigest: digestSchema,
  commitSha: z.string().min(7).max(256),
  environment: z.object({
    id: z.string().uuid().nullable(),
    generation: z.number().int().nonnegative().nullable(),
  }).strict().nullable(),
  results: z.object({
    exitCode: z.number().int(),
    checks: z.array(z.object({
      name: z.string().min(1).max(200),
      status: z.enum(['passed', 'failed', 'skipped']),
      durationMs: z.number().int().nonnegative().optional(),
      details: z.record(z.unknown()).optional(),
    }).strict()).min(1),
    summary: z.string().max(10_000).optional(),
    logs: z.string().max(1_000_000).optional(),
    runUrl: z.string().url().optional(),
    actualResult: z.string().max(100_000).optional(),
    failureReason: z.string().max(100_000).optional(),
  }).strict(),
  artifactHashes: z.record(artifactDigestSchema),
}).strict();

type AttestationPayload = z.infer<typeof attestationPayloadSchema>;

function generateRawKey(): string {
  return `mac_runner_${crypto.randomBytes(24).toString('base64url')}`;
}

function hashSecret(value: string): string {
  return `sha256:${crypto.createHash('sha256').update(value).digest('hex')}`;
}

function normalizeEd25519PublicKey(publicKeyPem: string) {
  let key: crypto.KeyObject;
  try {
    key = crypto.createPublicKey(publicKeyPem);
  } catch {
    throw Errors.validation('publicKeyPem 不是合法公钥');
  }
  if (key.asymmetricKeyType !== 'ed25519') throw Errors.validation('Runner 签名公钥必须是 Ed25519');
  const der = key.export({ type: 'spki', format: 'der' });
  return {
    pem: key.export({ type: 'spki', format: 'pem' }).toString(),
    fingerprint: `sha256:${crypto.createHash('sha256').update(der).digest('hex')}`,
  };
}

function mapTrustedRunnerRegistrationConflict(
  error: unknown,
  input: { projectId: string; name: string },
) {
  if (!isUniqueViolation(error)) return null;
  const rawConstraint = (error as { constraint?: unknown }).constraint;
  const constraint = typeof rawConstraint === 'string' ? rawConstraint : null;
  if (constraint === 'uq_trusted_runners_project_active_name') {
    return Errors.conflict(
      'TRUSTED_RUNNER_NAME_CONFLICT',
      '项目中已存在同名的 active Trusted Runner',
      {
        projectId: input.projectId,
        conflictField: 'name',
        requestedName: input.name,
        nextAction: 'choose_unique_runner_name_or_revoke_existing_runner',
      },
    );
  }
  if (constraint === 'runner_signing_keys_fingerprint_key') {
    return Errors.conflict(
      'RUNNER_SIGNING_KEY_CONFLICT',
      '该 Ed25519 公钥已绑定其他 Trusted Runner',
      {
        projectId: input.projectId,
        conflictField: 'signingKey.publicKeyPem',
        nextAction: 'generate_new_ed25519_key_pair',
      },
    );
  }
  return Errors.conflict(
    'TRUSTED_RUNNER_REGISTRATION_CONFLICT',
    'Trusted Runner 注册信息与现有记录冲突',
    {
      projectId: input.projectId,
      conflictField: 'unknown',
      nextAction: 'refresh_trusted_runner_list_and_retry_with_unique_identity',
    },
  );
}

function decodeBase64Signature(value: string): Buffer {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length % 4 !== 0) {
    throw Errors.validation('signature 必须是标准 base64');
  }
  const signature = Buffer.from(value, 'base64');
  if (signature.length !== 64) throw Errors.validation('Ed25519 signature 长度必须为 64 bytes');
  return signature;
}

async function assertProjectOwner(db: pg.Pool | pg.PoolClient, auth: AuthContext, projectId: string) {
  if (auth.agentId || auth.runnerId) throw Errors.forbidden('只有 Human Account Owner 可管理 Runner', { projectId });
  const member = (
    await db.query(
      `SELECT role FROM project_members WHERE project_id = $1 AND account_id = $2`,
      [projectId, auth.accountId],
    )
  ).rows[0];
  if (member?.role !== 'owner') throw Errors.forbidden('只有项目 owner 可管理 Runner', { projectId });
}

function assertRunner(auth: AuthContext): string {
  if (!auth.runnerId || auth.agentId || auth.authMethod !== 'api_key') {
    throw Errors.forbidden('该命令只允许可信 Runner Principal');
  }
  return auth.runnerId;
}

function toRunner(row: Record<string, unknown>) {
  return {
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    capabilities: row.capabilities,
    status: row.status,
    createdAt: row.created_at,
    revokedAt: row.revoked_at ?? null,
  };
}

function toJob(row: Record<string, unknown>) {
  return {
    id: row.id,
    projectId: row.project_id,
    jobType: row.job_type,
    changesetId: row.changeset_id,
    taskId: row.task_id,
    testCaseId: row.test_case_id ?? null,
    commitSha: row.commit_sha,
    spec: row.spec_json,
    specDigest: row.spec_digest,
    status: row.status,
    claimAttempt: row.claim_attempt,
    leaseExpiresAt: row.lease_expires_at ?? null,
    environment: row.environment_id
      ? {
          id: row.environment_id,
          generation: row.environment_generation,
          snapshotId: row.expected_snapshot_id ?? null,
          credentialsEndpoint: `/api/v1/runner-jobs/${row.id}/environment-credentials`,
        }
      : null,
    expectedChecks: row.expected_check_names ?? [],
    resultStatus: row.result_status ?? null,
    createdAt: row.created_at,
    completedAt: row.completed_at ?? null,
  };
}

runnerRouter.post(
  '/projects/:projectId/trusted-runners',
  h(async (req, res) => {
    requireScope(req.auth, 'runner', 'create');
    const projectId = pathParam(req, 'projectId');
    const body = parseBody(
      z.object({
        name: z.string().trim().min(1).max(100),
        capabilities: runnerCapabilitiesSchema,
        signingKey: z.object({
          keyId: z.string().trim().min(1).max(100),
          publicKeyPem: z.string().min(32).max(10_000),
          expiresAt: expirySchema,
        }).strict(),
        apiKey: z.object({
          name: z.string().trim().min(1).max(100),
          expiresAt: expirySchema,
        }).strict(),
      }).strict(),
      req.body,
    );
    await assertProjectOwner(getPool(), req.auth, projectId);
    const publicKey = normalizeEd25519PublicKey(body.signingKey.publicKeyPem);
    const rawKey = generateRawKey();
    const { result, replayed } = await withIdempotency(
      req,
      'trusted-runner:create',
      async (client) => {
        const runner = (
          await client.query(
            `INSERT INTO trusted_runners
               (project_id, account_id, name, capabilities, created_by_account_id)
             VALUES ($1,$2,$3,$4,$2) RETURNING *`,
            [projectId, req.auth.accountId, body.name, body.capabilities],
          )
        ).rows[0];
        const signingKey = (
          await client.query(
            `INSERT INTO runner_signing_keys
               (runner_id, key_id, public_key_pem, fingerprint, expires_at)
             VALUES ($1,$2,$3,$4,$5)
             RETURNING id, key_id, algorithm, fingerprint, status, valid_from, expires_at, created_at`,
            [runner.id, body.signingKey.keyId, publicKey.pem, publicKey.fingerprint, body.signingKey.expiresAt ?? null],
          )
        ).rows[0];
        const apiKey = (
          await client.query(
            `INSERT INTO api_keys
               (account_id, name, key_hash, scopes, expires_at, bound_runner_id)
             VALUES ($1,$2,$3,$4,$5,$6)
             RETURNING id, name, scopes, status, expires_at, created_at, bound_runner_id`,
            [req.auth.accountId, body.apiKey.name, hashApiKey(rawKey), [...RUNNER_SCOPES], body.apiKey.expiresAt, runner.id],
          )
        ).rows[0];
        await client.query(
          `INSERT INTO api_key_project_scopes (api_key_id, project_id) VALUES ($1,$2)`,
          [apiKey.id, projectId],
        );
        await writeTimeline(client, req.auth, {
          projectId,
          eventType: 'runner.registered',
          targetType: 'trusted_runner',
          targetId: runner.id,
          summary: `注册可信 Runner「${runner.name}」`,
          payload: { capabilities: runner.capabilities, signingKeyFingerprint: signingKey.fingerprint },
        });
        return {
          runner: toRunner(runner),
          signingKey: {
            id: signingKey.id,
            keyId: signingKey.key_id,
            algorithm: signingKey.algorithm,
            fingerprint: signingKey.fingerprint,
            status: signingKey.status,
            validFrom: signingKey.valid_from,
            expiresAt: signingKey.expires_at ?? null,
          },
          apiKey: {
            id: apiKey.id,
            name: apiKey.name,
            scopes: apiKey.scopes,
            status: apiKey.status,
            expiresAt: apiKey.expires_at,
            boundRunnerId: apiKey.bound_runner_id,
            rawKey: rawKey as string | null,
          },
        };
      },
      {
        sanitizeSnapshot: (value) => ({ ...value, apiKey: { ...value.apiKey, rawKey: null } }),
        recoverableSecret: {
          extract: (value) => value.apiKey.rawKey,
          restore: (snapshot, secret) => ({ ...snapshot, apiKey: { ...snapshot.apiKey, rawKey: secret } }),
          ttlSeconds: 600,
        },
      },
    ).catch((error: unknown) => {
      const conflict = mapTrustedRunnerRegistrationConflict(error, { projectId, name: body.name });
      if (conflict) throw conflict;
      throw error;
    });
    if (!replayed) {
      await writeAudit(req.auth, {
        projectId,
        action: 'runner.registered',
        targetType: 'trusted_runner',
        targetId: result.runner.id as string,
        success: true,
      });
    }
    res.status(201).json(result);
  }),
);

runnerRouter.get(
  '/projects/:projectId/trusted-runners',
  h(async (req, res) => {
    const projectId = pathParam(req, 'projectId');
    await assertProjectOwner(getPool(), req.auth, projectId);
    const p = parsePagination(req);
    const total = (
      await getPool().query(`SELECT count(*)::int AS n FROM trusted_runners WHERE project_id = $1`, [projectId])
    ).rows[0].n;
    const rows = await getPool().query(
      `SELECT * FROM trusted_runners WHERE project_id = $1 ORDER BY created_at LIMIT $2 OFFSET $3`,
      [projectId, p.pageSize, p.offset],
    );
    res.json(listResponse(rows.rows.map(toRunner), total, p));
  }),
);

runnerRouter.delete(
  '/trusted-runners/:runnerId',
  h(async (req, res) => {
    requireScope(req.auth, 'runner', 'delete');
    const runnerId = pathParam(req, 'runnerId');
    const result = await withTransaction(async (client) => {
      const runner = (
        await client.query(`SELECT * FROM trusted_runners WHERE id = $1 FOR UPDATE`, [runnerId])
      ).rows[0];
      if (!runner) throw Errors.notFound('Runner', runnerId);
      await assertProjectOwner(client, req.auth, runner.project_id);
      if (runner.status !== 'active') throw Errors.invalidState('Runner 已撤销', { runnerId });
      await client.query(
        `UPDATE trusted_runners SET status = 'revoked', revoked_at = now() WHERE id = $1`,
        [runnerId],
      );
      await client.query(
        `UPDATE runner_signing_keys SET status = 'revoked', revoked_at = now()
          WHERE runner_id = $1 AND status = 'active'`,
        [runnerId],
      );
      await client.query(
        `UPDATE api_keys SET status = 'revoked', revoked_at = now()
          WHERE bound_runner_id = $1 AND status = 'active'`,
        [runnerId],
      );
      await client.query(
        `UPDATE runner_jobs SET status = 'cancelled', cancelled_at = now()
          WHERE claimed_by_runner_id = $1 AND status = 'claimed'`,
        [runnerId],
      );
      await writeTimeline(client, req.auth, {
        projectId: runner.project_id,
        eventType: 'runner.revoked',
        targetType: 'trusted_runner',
        targetId: runnerId,
        summary: `撤销可信 Runner「${runner.name}」`,
      });
      return { id: runnerId, status: 'revoked' };
    });
    res.json(result);
  }),
);

runnerRouter.post(
  '/runner-attestations/:attestationId/revoke-trust',
  h(async (req, res) => {
    requireScope(req.auth, 'runner', 'delete');
    const body = parseBody(
      z.object({ reason: z.string().trim().min(1).max(2_000) }).strict(),
      req.body,
    );
    const { result } = await withIdempotency(req, 'runner-attestation:revoke-trust', async (client) => {
      const attestation = (
        await client.query(
          `SELECT attestation.id, attestation.runner_id, job.project_id, job.task_id, job.changeset_id
             FROM runner_attestations attestation
             JOIN runner_jobs job ON job.id = attestation.job_id
            WHERE attestation.id = $1`,
          [pathParam(req, 'attestationId')],
        )
      ).rows[0];
      if (!attestation) throw Errors.notFound('Runner Attestation', pathParam(req, 'attestationId'));
      await assertProjectOwner(client, req.auth, attestation.project_id);
      let revocation;
      try {
        revocation = (
          await client.query(
            `INSERT INTO runner_attestation_trust_revocations
               (attestation_id, reason, revoked_by_account_id, revoked_by_api_key_id)
             VALUES ($1,$2,$3,$4) RETURNING *`,
            [attestation.id, body.reason, req.auth.accountId, req.auth.apiKeyId],
          )
        ).rows[0];
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw Errors.conflict('ATTESTATION_TRUST_ALREADY_REVOKED', '该 Runner Attestation 的信任已被撤销');
        }
        throw error;
      }
      await writeTimeline(client, req.auth, {
        projectId: attestation.project_id,
        eventType: 'runner_attestation.trust_revoked',
        targetType: 'runner_attestation',
        targetId: attestation.id,
        summary: `撤销 Runner Attestation ${attestation.id} 的门控信任`,
        payload: {
          runnerId: attestation.runner_id,
          taskId: attestation.task_id,
          changesetId: attestation.changeset_id,
          reason: body.reason,
          revocationId: revocation.id,
        },
      });
      return {
        id: revocation.id,
        attestationId: attestation.id,
        trustStatus: 'revoked',
        reason: revocation.reason,
        revokedAt: revocation.revoked_at,
      };
    });
    res.status(201).json(result);
  }),
);

runnerRouter.post(
  '/runner-jobs/claim',
  h(async (req, res) => {
    requireScope(req.auth, 'runner_job', 'claim');
    const runnerId = assertRunner(req.auth);
    const body = parseBody(
      z.object({ leaseSeconds: z.number().int().min(30).max(900).default(300) }),
      req.body ?? {},
    );
    const { result } = await withIdempotency(
      req,
      'runner-job:claim',
      async (client) => {
      const nonce = crypto.randomBytes(32).toString('base64url');
      const runner = (
        await client.query(`SELECT * FROM trusted_runners WHERE id = $1 AND status = 'active'`, [runnerId])
      ).rows[0];
      if (!runner) throw Errors.unauthorized('Runner 已撤销');
      let job: Record<string, unknown> | null = null;
      const stageBlockedJobIds: string[] = [];
      for (;;) {
        const candidate = (
          await client.query(
          `WITH candidate AS (
             SELECT j.id
               FROM runner_jobs j
               JOIN changesets cs ON cs.id = j.changeset_id
               JOIN tasks task ON task.id = j.task_id AND task.deleted_at IS NULL AND task.status <> 'done'
              WHERE j.project_id = $1
                AND j.job_type = ANY($2::text[])
                AND NOT (j.id = ANY($6::uuid[]))
                AND (j.status = 'queued' OR (j.status = 'claimed' AND j.lease_expires_at <= now()))
                AND cs.status <> 'superseded'
                AND (
                  j.job_type = 'ci'
                  OR EXISTS (
                    SELECT 1 FROM test_environments e
                     WHERE e.id = j.environment_id
                       AND e.provider_generation = j.environment_generation
                       AND e.current_snapshot_id = j.expected_snapshot_id
                       AND e.status = 'in_use' AND e.lease_expires_at > now() + interval '30 seconds'
                       AND e.provider_name = 'docker-postgres' AND e.provider_resource_id IS NOT NULL
                       AND e.provider_state->>'health' = 'healthy'
                       AND e.last_health_check_at > now() - interval '90 seconds'
                       AND NOT EXISTS (
                         SELECT 1 FROM test_environment_operations operation
                          WHERE operation.environment_id = e.id AND operation.status = 'running'
                       )
                  )
                )
              ORDER BY j.created_at, j.id
              FOR UPDATE OF j SKIP LOCKED
              LIMIT 1
           )
           UPDATE runner_jobs j
              SET status = 'claimed', claimed_by_runner_id = $3, nonce_hash = $4,
                  claim_attempt = claim_attempt + 1, claimed_at = now(), heartbeat_at = now(),
                  lease_expires_at = now() + make_interval(secs => $5)
             FROM candidate
            WHERE j.id = candidate.id
           RETURNING j.*`,
            [
              runner.project_id,
              runner.capabilities,
              runnerId,
              hashSecret(nonce),
              body.leaseSeconds,
              stageBlockedJobIds,
            ],
          )
        ).rows[0] as Record<string, unknown> | undefined;
        if (!candidate) break;
        if (await runnerAcceptanceStageReady(client, candidate)) {
          job = candidate;
          break;
        }
        stageBlockedJobIds.push(candidate.id as string);
        await client.query(
          `UPDATE runner_jobs
              SET status = 'queued', claimed_by_runner_id = NULL, nonce_hash = NULL,
                  claim_attempt = GREATEST(claim_attempt - 1, 0),
                  claimed_at = NULL, heartbeat_at = NULL, lease_expires_at = NULL
            WHERE id = $1`,
          [candidate.id],
        );
      }
      if (!job) return null;
      await writeTimeline(client, req.auth, {
        projectId: job.project_id as string,
        eventType: 'runner_job.claimed',
        targetType: 'runner_job',
        targetId: job.id as string,
        summary: `Runner「${runner.name}」领取 ${job.job_type} Job`,
        payload: { runnerId, claimAttempt: job.claim_attempt, leaseExpiresAt: job.lease_expires_at },
      });
      return { ...toJob(job), nonce: nonce as string | null };
      },
      {
        sanitizeSnapshot: (value) => value ? { ...value, nonce: null } : null,
        recoverableSecret: {
          extract: (value) => value?.nonce ?? null,
          restore: (snapshot, secret) => snapshot ? { ...snapshot, nonce: secret } : null,
          ttlSeconds: body.leaseSeconds,
        },
      },
    );
    if (!result) {
      res.status(204).end();
      return;
    }
    if (!result.nonce) {
      throw Errors.conflict('RUNNER_NONCE_RECOVERY_EXPIRED', 'Runner Job nonce 的幂等恢复窗口已过期，请等待租约回收');
    }
    res.json(result);
  }),
);

runnerRouter.post(
  '/runner-jobs/:jobId/heartbeat',
  h(async (req, res) => {
    requireScope(req.auth, 'runner_job', 'heartbeat');
    const runnerId = assertRunner(req.auth);
    const body = parseBody(
      z.object({ leaseSeconds: z.number().int().min(30).max(900).default(300) }),
      req.body ?? {},
    );
    const { result } = await withIdempotency(req, 'runner-job:heartbeat', async (client) => {
      const job = (
        await client.query(`SELECT * FROM runner_jobs WHERE id = $1 FOR UPDATE`, [pathParam(req, 'jobId')])
      ).rows[0];
      if (!job) throw Errors.notFound('Runner Job', pathParam(req, 'jobId'));
      if (job.status !== 'claimed' || job.claimed_by_runner_id !== runnerId) {
        throw Errors.forbidden('Runner 不是该 Job 的当前租约持有者');
      }
      if (new Date(job.lease_expires_at) <= new Date()) throw Errors.conflict('RUNNER_LEASE_EXPIRED', 'Runner Job 租约已过期');
      const environment = await assertJobEnvironmentCurrent(client, job, true);
      const updated = (
        await client.query(
          `UPDATE runner_jobs SET heartbeat_at = now(),
             lease_expires_at = CASE WHEN $3::timestamptz IS NULL
               THEN now() + make_interval(secs => $2)
               ELSE LEAST(now() + make_interval(secs => $2), $3::timestamptz)
             END
           WHERE id = $1 RETURNING *`,
          [job.id, body.leaseSeconds, environment?.lease_expires_at ?? null],
        )
      ).rows[0];
      return toJob(updated);
    });
    res.json(result);
  }),
);

runnerRouter.get(
  '/runner-jobs/:jobId/environment-credentials',
  h(async (req, res) => {
    requireScope(req.auth, 'runner_job', 'credentials');
    const runnerId = assertRunner(req.auth);
    const nonce = typeof req.headers['x-runner-job-nonce'] === 'string'
      ? req.headers['x-runner-job-nonce'].trim()
      : '';
    if (nonce.length < 32 || nonce.length > 256) {
      throw Errors.validation('X-Runner-Job-Nonce 必须携带本次 Job claim 返回的 nonce');
    }

    const preflight = (
      await getPool().query(
        `SELECT j.id, j.job_type, j.task_id, j.environment_id, j.environment_generation,
                e.provider_resource_id
           FROM runner_jobs j
           JOIN test_environments e ON e.id = j.environment_id
          WHERE j.id = $1 AND j.status = 'claimed' AND j.claimed_by_runner_id = $2`,
        [pathParam(req, 'jobId'), runnerId],
      )
    ).rows[0];
    if (!preflight) throw Errors.notFound('Runner Job', pathParam(req, 'jobId'));
    await assertRunnerAcceptanceStageReady(getPool(), preflight);
    const provider = requireTestEnvironmentProvider();
    const liveHealthy = await provider.isHealthy(preflight.provider_resource_id);
    if (!liveHealthy) {
      await getPool().query(
        `UPDATE test_environments
            SET provider_state = jsonb_set(provider_state, '{health}', '"unhealthy"'::jsonb),
                last_health_check_at = now(), updated_at = now()
          WHERE id = $1 AND provider_generation = $2`,
        [preflight.environment_id, preflight.environment_generation],
      );
      throw Errors.conflict('RUNNER_ENVIRONMENT_UNHEALTHY', 'Runner Job 绑定的测试环境健康检查失败', {
        environmentId: preflight.environment_id,
      });
    }

    const result = await withTransaction(async (client) => {
      const job = (
        await client.query('SELECT * FROM runner_jobs WHERE id = $1 FOR UPDATE', [pathParam(req, 'jobId')])
      ).rows[0];
      if (!job) throw Errors.notFound('Runner Job', pathParam(req, 'jobId'));
      if (job.job_type !== 'acceptance' || job.status !== 'claimed' || job.claimed_by_runner_id !== runnerId) {
        throw Errors.forbidden('Runner 不是该 Acceptance Job 的当前租约持有者');
      }
      if (new Date(job.lease_expires_at) <= new Date()) {
        throw Errors.conflict('RUNNER_LEASE_EXPIRED', 'Runner Job 租约已过期');
      }
      if (!timingSafeEqualText(hashSecret(nonce), job.nonce_hash)) {
        throw Errors.conflict('RUNNER_NONCE_MISMATCH', 'Runner Job nonce 无效或已失效');
      }
      await assertRunnerAcceptanceStageReady(client, job);
      const environment = await assertJobEnvironmentCurrent(client, job, true);
      if (!environment) throw Errors.conflict('RUNNER_ENVIRONMENT_REQUIRED', 'Acceptance Job 缺少受管环境');
      let issuance;
      try {
        issuance = (
          await client.query(
            `INSERT INTO runner_job_credential_issuances
               (job_id, runner_id, claim_attempt, nonce_hash, environment_id,
                environment_generation, job_lease_expires_at, environment_lease_expires_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
            [
              job.id,
              runnerId,
              job.claim_attempt,
              job.nonce_hash,
              environment.id,
              environment.provider_generation,
              job.lease_expires_at,
              environment.lease_expires_at,
            ],
          )
        ).rows[0];
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw Errors.conflict('RUNNER_ENVIRONMENT_CREDENTIALS_ALREADY_ISSUED', '本次 Runner Job 租约已领取过环境凭证');
        }
        throw error;
      }
      const encrypted = {
        ciphertext: environment.credential_ciphertext as string,
        iv: environment.credential_iv as string,
        tag: environment.credential_tag as string,
      };
      const credentials = decryptEnvironmentCredentials<{ database: { username: string; password: string } }>(
        environment.id as string,
        Number(environment.provider_generation),
        encrypted,
      );
      await writeTimeline(client, req.auth, {
        projectId: job.project_id,
        eventType: 'runner_job.environment_credentials_issued',
        targetType: 'runner_job',
        targetId: job.id,
        summary: `向 Runner「${req.auth.runnerName ?? runnerId}」一次性下发 Acceptance 环境凭证`,
        payload: {
          environmentId: environment.id,
          generation: environment.provider_generation,
          claimAttempt: job.claim_attempt,
          issuanceId: issuance.id,
        },
      });
      return {
        jobId: job.id,
        environment: {
          id: environment.id,
          generation: environment.provider_generation,
          snapshotId: environment.current_snapshot_id,
          connection: environment.connection,
        },
        credentials,
        expiresAt: new Date(Math.min(
          new Date(job.lease_expires_at).getTime(),
          new Date(environment.lease_expires_at as string).getTime(),
        )).toISOString(),
        issuedAt: issuance.issued_at,
      };
    });
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
    res.json(result);
  }),
);

runnerRouter.post(
  '/runner-jobs/:jobId/complete',
  h(async (req, res) => {
    requireScope(req.auth, 'runner_job', 'complete');
    const runnerId = assertRunner(req.auth);
    const body = parseBody(
      z.object({
        keyId: z.string().min(1).max(100),
        payload: attestationPayloadSchema,
        signature: z.string().min(80).max(200),
      }).strict(),
      req.body,
    );
    const { result } = await withIdempotency(req, 'runner-job:complete', async (client) => {
      const job = (
        await client.query(`SELECT * FROM runner_jobs WHERE id = $1 FOR UPDATE`, [pathParam(req, 'jobId')])
      ).rows[0];
      if (!job) throw Errors.notFound('Runner Job', pathParam(req, 'jobId'));
      if (job.status === 'completed') throw Errors.conflict('ATTESTATION_REPLAY', 'Runner Job 已完成，nonce 不可重放');
      if (job.status !== 'claimed' || job.claimed_by_runner_id !== runnerId) {
        throw Errors.forbidden('Runner 不是该 Job 的当前租约持有者');
      }
      if (new Date(job.lease_expires_at) <= new Date()) throw Errors.conflict('RUNNER_LEASE_EXPIRED', 'Runner Job 租约已过期');
      await assertRunnerJobTargetMutable(client, job);
      await assertRunnerAcceptanceStageReady(client, job);
      const environment = await assertJobEnvironmentCurrent(client, job, true);
      assertPayloadMatchesJob(body.payload, job);
      if (!timingSafeEqualText(hashSecret(body.payload.nonce), job.nonce_hash)) {
        throw Errors.conflict('RUNNER_NONCE_MISMATCH', 'Runner Job nonce 无效或已失效');
      }
      if (job.job_type === 'acceptance') {
        const issuance = (
          await client.query(
            `SELECT id FROM runner_job_credential_issuances
              WHERE job_id = $1 AND runner_id = $2 AND claim_attempt = $3
                AND nonce_hash = $4 AND environment_id = $5 AND environment_generation = $6`,
            [
              job.id,
              runnerId,
              job.claim_attempt,
              job.nonce_hash,
              environment?.id,
              environment?.provider_generation,
            ],
          )
        ).rows[0];
        if (!issuance) {
          throw Errors.conflict(
            'RUNNER_ENVIRONMENT_CREDENTIALS_REQUIRED',
            'Acceptance Job 完成前必须用当前 Runner Job 租约一次性领取环境凭证',
            { jobId: job.id, claimAttempt: job.claim_attempt, environmentId: environment?.id ?? null },
          );
        }
      }
      assertExpectedChecks(body.payload, job);
      const signingKey = (
        await client.query(
          `SELECT * FROM runner_signing_keys
            WHERE runner_id = $1 AND key_id = $2 AND status = 'active'
              AND valid_from <= now() AND (expires_at IS NULL OR expires_at > now())`,
          [runnerId, body.keyId],
        )
      ).rows[0];
      if (!signingKey) throw Errors.forbidden('Runner 签名 Key 不存在、已撤销或已过期');
      const signature = decodeBase64Signature(body.signature);
      const payloadCanonical = canonicalJson(body.payload);
      let verified = false;
      try {
        verified = crypto.verify(
          null,
          Buffer.from(payloadCanonical),
          crypto.createPublicKey(signingKey.public_key_pem),
          signature,
        );
      } catch {
        verified = false;
      }
      if (!verified) throw Errors.forbidden('Runner Attestation 签名无效');

      const derivedStatus = deriveResultStatus(body.payload);
      const payloadHash = sha256Digest(body.payload);
      let attestation;
      try {
        attestation = (
          await client.query(
            `INSERT INTO runner_attestations
               (job_id, runner_id, signing_key_id, payload_json, payload_hash, signature_base64)
             VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
            [job.id, runnerId, signingKey.id, JSON.stringify(body.payload), payloadHash, body.signature],
          )
        ).rows[0];
      } catch (error) {
        if (isUniqueViolation(error)) throw Errors.conflict('ATTESTATION_REPLAY', 'Attestation payload 或签名已使用');
        throw error;
      }
      await client.query(
        `UPDATE runner_jobs SET status = 'completed', result_status = $2, attestation_id = $3,
           completed_at = now() WHERE id = $1`,
        [job.id, derivedStatus, attestation.id],
      );

      const projection = job.job_type === 'ci'
        ? await projectCiAttestation(client, req.auth, job, attestation, body.payload, derivedStatus)
        : await projectAcceptanceAttestation(client, req.auth, job, attestation, body.payload, derivedStatus);
      await writeTimeline(client, req.auth, {
        projectId: job.project_id,
        eventType: 'runner_attestation.verified',
        targetType: 'runner_attestation',
        targetId: attestation.id,
        summary: `${job.job_type} Runner Attestation 验证通过，结果 ${derivedStatus}`,
        payload: {
          jobId: job.id,
          runnerId,
          payloadHash,
          specDigest: job.spec_digest,
          resultStatus: derivedStatus,
          superseded: projection.superseded,
        },
      });
      return {
        job: { ...toJob({ ...job, status: 'completed', result_status: derivedStatus, completed_at: new Date() }) },
        attestation: {
          id: attestation.id,
          jobId: attestation.job_id,
          status: attestation.status,
          payloadHash: attestation.payload_hash,
          verifiedAt: attestation.verified_at,
        },
        resultStatus: derivedStatus,
        ...projection,
      };
    });
    res.status(201).json(result);
  }),
);

function timingSafeEqualText(actual: string, expected: string): boolean {
  const left = Buffer.from(actual);
  const right = Buffer.from(expected);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function assertPayloadMatchesJob(payload: AttestationPayload, job: Record<string, unknown>) {
  if (payload.jobId !== job.id) throw Errors.conflict('RUNNER_JOB_MISMATCH', 'Attestation jobId 不匹配');
  if (payload.specDigest !== job.spec_digest) throw Errors.conflict('RUNNER_SPEC_MISMATCH', 'Attestation specDigest 不匹配');
  if (payload.commitSha !== job.commit_sha) throw Errors.conflict('RUNNER_COMMIT_MISMATCH', 'Attestation commit 不匹配');
  const expectedEnvironment = job.environment_id == null
    ? null
    : { id: job.environment_id, generation: job.environment_generation ?? null };
  if (canonicalJson(payload.environment) !== canonicalJson(expectedEnvironment)) {
    throw Errors.conflict('RUNNER_ENVIRONMENT_MISMATCH', 'Attestation environment/generation 不匹配');
  }
}

function deriveResultStatus(payload: AttestationPayload): 'passed' | 'failed' {
  return payload.results.exitCode === 0 && payload.results.checks.every((check) => check.status === 'passed')
    ? 'passed'
    : 'failed';
}

function assertExpectedChecks(payload: AttestationPayload, job: Record<string, unknown>): void {
  const expected = Array.isArray(job.expected_check_names) ? job.expected_check_names as string[] : [];
  const actual = payload.results.checks.map((check) => check.name);
  if (new Set(actual).size !== actual.length) {
    throw Errors.conflict('RUNNER_CHECKS_INVALID', 'Runner checks 名称不能重复');
  }
  const actualNames = new Set(actual);
  const missing = expected.filter((name) => !actualNames.has(name));
  if (missing.length) {
    throw Errors.conflict('RUNNER_EXPECTED_CHECKS_MISSING', 'Runner 结果未覆盖 Job 固定的预期 checks', {
      missing,
      expected,
    });
  }
}

async function assertJobEnvironmentCurrent(
  client: pg.PoolClient,
  job: Record<string, unknown>,
  lock: boolean,
): Promise<Record<string, unknown> | null> {
  if (job.job_type !== 'acceptance') return null;
  if (!job.environment_id || job.environment_generation == null || !job.expected_snapshot_id) {
    throw Errors.conflict('RUNNER_ENVIRONMENT_REQUIRED', 'Acceptance Job 必须绑定受管环境、代次和快照');
  }
  const environment = (
    await client.query(
      `SELECT e.* FROM test_environments e
        WHERE e.id = $1${lock ? ' FOR UPDATE' : ''}`,
      [job.environment_id],
    )
  ).rows[0];
  const activeOperation = environment
    ? (
        await client.query(
          `SELECT id, operation_type FROM test_environment_operations
            WHERE environment_id = $1 AND status = 'running' LIMIT 1`,
          [environment.id],
        )
      ).rows[0]
    : null;
  const valid = environment
    && environment.status === 'in_use'
    && Number(environment.provider_generation) === Number(job.environment_generation)
    && environment.current_snapshot_id === job.expected_snapshot_id
    && environment.provider_name === 'docker-postgres'
    && typeof environment.provider_resource_id === 'string'
    && environment.provider_state?.health === 'healthy'
    && environment.last_health_check_at
    && new Date(environment.last_health_check_at).getTime() > Date.now() - 90_000
    && environment.lease_expires_at
    && new Date(environment.lease_expires_at).getTime() > Date.now()
    && !activeOperation;
  if (!valid) {
    throw Errors.conflict('RUNNER_ENVIRONMENT_STALE', 'Acceptance Job 绑定的环境已过期、换代、不健康或快照不匹配', {
      environmentId: job.environment_id,
      expectedGeneration: job.environment_generation,
      actualGeneration: environment?.provider_generation ?? null,
      expectedSnapshotId: job.expected_snapshot_id,
      actualSnapshotId: environment?.current_snapshot_id ?? null,
      status: environment?.status ?? null,
      activeOperation: activeOperation?.operation_type ?? null,
    });
  }
  return environment;
}

async function projectCiAttestation(
  client: pg.PoolClient,
  auth: AuthContext,
  job: Record<string, unknown>,
  attestation: Record<string, unknown>,
  payload: AttestationPayload,
  status: 'passed' | 'failed',
) {
  const changeset = (
    await client.query(`SELECT * FROM changesets WHERE id = $1 FOR UPDATE`, [job.changeset_id])
  ).rows[0];
  const task = (
    await client.query(`SELECT * FROM tasks WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`, [job.task_id])
  ).rows[0];
  if (!changeset || !task) throw Errors.notFound('CI 投影目标');
  const artifactValues = Object.values(payload.artifactHashes);
  const run = (
    await client.query(
      `INSERT INTO ci_runs
         (project_id, changeset_id, task_id, status, commit_sha, run_url, report_hash,
          summary, logs, checks, reported_by_account_id, reported_by_api_key_id,
          reported_by_agent_id, attestation_id, trust_status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'verified')
       RETURNING *`,
      [
        job.project_id,
        job.changeset_id,
        job.task_id,
        status,
        job.commit_sha,
        payload.results.runUrl ?? null,
        artifactValues[0] ?? attestation.payload_hash,
        payload.results.summary ?? null,
        payload.results.logs ?? null,
        JSON.stringify(payload.results.checks),
        auth.accountId,
        auth.apiKeyId,
        auth.agentId,
        attestation.id,
      ],
    )
  ).rows[0];
  const superseded = changeset.status === 'superseded';
  let issueId: string | null = null;
  let taskStatus = task.status as string;
  if (!superseded) {
    await client.query(`UPDATE changesets SET ci_status = $2, updated_at = now() WHERE id = $1`, [changeset.id, status]);
    if (status === 'failed') {
      if (task.status === 'ci_running' && allowedCommands('task', task.status).includes('ci_failed')) {
        const next = assertTransition('task', task.status, 'ci_failed');
        await client.query(`UPDATE tasks SET status = $2, updated_at = now() WHERE id = $1`, [task.id, next]);
        taskStatus = next;
        await recomputeUpstreamStatus(client, auth, { taskId: task.id });
      } else {
        taskStatus = (await recomputeDeliveryStatus(client, auth, task.id)).status as string;
      }
      const issue = await insertIssue(client, auth, {
        projectId: job.project_id as string,
        title: `CI 失败：${task.title}`,
        description: payload.results.summary ?? payload.results.logs ?? null,
        sourceType: 'ci_run',
        sourceId: run.id,
        severity: 'high',
        ownerAccountId: task.assignee_account_id,
        ownerAgentId: task.assignee_agent_id,
        links: [
          { targetType: 'task', targetId: task.id },
          { targetType: 'changeset', targetId: changeset.id },
        ],
      });
      issueId = issue.id as string;
    } else {
      taskStatus = (await recomputeDeliveryStatus(client, auth, task.id)).status as string;
    }
  }
  return { ciRunId: run.id as string, testRunId: null, issueId, taskStatus, superseded };
}

async function projectAcceptanceAttestation(
  client: pg.PoolClient,
  auth: AuthContext,
  job: Record<string, unknown>,
  attestation: Record<string, unknown>,
  payload: AttestationPayload,
  status: 'passed' | 'failed',
) {
  const changeset = (
    await client.query(`SELECT * FROM changesets WHERE id = $1 FOR UPDATE`, [job.changeset_id])
  ).rows[0];
  const task = (
    await client.query(`SELECT * FROM tasks WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`, [job.task_id])
  ).rows[0];
  const testCase = (
    await client.query(`SELECT * FROM test_cases WHERE id = $1 AND task_id = $2`, [job.test_case_id, job.task_id])
  ).rows[0];
  if (!changeset || !task || !testCase) throw Errors.notFound('Acceptance 投影目标');
  const featureIds = (
    await client.query(
      `SELECT feature_id FROM feature_tasks
        WHERE task_id = $1 AND deleted_at IS NULL ORDER BY feature_id`,
      [task.id],
    )
  ).rows.map((row) => row.feature_id as string);
  await assertFeaturesStageEntryAllowed(client, featureIds, 'verification');
  const environment = payload.environment
    ? `${payload.environment.id}@${payload.environment.generation ?? 'unknown'}`
    : 'trusted-runner';
  const run = (
    await client.query(
      `INSERT INTO test_runs
         (project_id, test_case_id, task_id, changeset_id, status, actual_result,
          failure_reason, environment, logs, executed_commit_sha, machine_evidence,
          executed_by_account_id, executed_by_api_key_id, executed_by_agent_id,
          attestation_id, trust_status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,'verified')
       RETURNING *`,
      [
        job.project_id,
        testCase.id,
        task.id,
        changeset.id,
        status,
        payload.results.actualResult ?? payload.results.summary ?? null,
        status === 'failed' ? (payload.results.failureReason ?? payload.results.summary ?? null) : null,
        environment,
        payload.results.logs ?? null,
        job.commit_sha,
        JSON.stringify({ checks: payload.results.checks, artifactHashes: payload.artifactHashes }),
        auth.accountId,
        auth.apiKeyId,
        auth.agentId,
        attestation.id,
      ],
    )
  ).rows[0];
  const superseded = changeset.status === 'superseded';
  let issueId: string | null = null;
  let taskStatus = task.status as string;
  if (!superseded) {
    if (status === 'failed') {
      const issue = await insertIssue(client, auth, {
        projectId: job.project_id as string,
        title: `测试失败：${testCase.title}`,
        description: payload.results.failureReason ?? payload.results.summary ?? null,
        sourceType: 'test_run',
        sourceId: run.id,
        severity: 'high',
        ownerAccountId: task.assignee_account_id,
        ownerAgentId: task.assignee_agent_id,
        links: [
          { targetType: 'task', targetId: task.id },
          { targetType: 'changeset', targetId: changeset.id },
        ],
      });
      issueId = issue.id as string;
    }
    taskStatus = (await recomputeDeliveryStatus(client, auth, task.id)).status as string;
  }
  return { ciRunId: null, testRunId: run.id as string, issueId, taskStatus, superseded };
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === '23505';
}
