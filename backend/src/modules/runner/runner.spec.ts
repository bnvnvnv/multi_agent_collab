import crypto from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createTestApp, destroyTestApp, DEV_AUTH, seedIds } from '../../test/setup.js';
import { getPool, withTransaction } from '../../database/db.js';
import type { AuthContext } from '../../common/auth.js';
import {
  approveWorkflowStage,
  prepareInProgressTask,
  registerMember,
  submitChangeset,
  type Actor,
} from '../../test/helpers.js';
import { requiredCaseLatestRuns } from '../changeset/delivery-status.js';
import {
  canonicalJson,
  enqueueAcceptanceJob,
  enqueueCiJobForVerifiedChangeset,
} from './runner-jobs.js';

let app: Express;
let projectId: string;
let ownerContext: AuthContext;
let runnerAuth: { Authorization: string };
let runnerId: string;
let reviewer: Actor;
let tester: Actor;
let stageReviewer: Actor;
let privateKey: crypto.KeyObject;
let wrongPrivateKey: crypto.KeyObject;
const keyId = 'runner-signing-v1';

beforeAll(async () => {
  app = await createTestApp();
  const seed = await seedIds();
  projectId = seed.projectId;
  ownerContext = {
    accountId: seed.accountId,
    accountName: 'demo-owner',
    apiKeyId: seed.apiKeyId,
    scopes: ['*'],
    projectIds: [projectId],
    agentId: null,
    agentName: null,
    agentRole: null,
    runnerId: null,
    runnerName: null,
    authMethod: 'api_key',
  };
  reviewer = await registerMember(app, projectId, 'runner-reviewer', 'reviewer');
  tester = await registerMember(app, projectId, 'runner-tester', 'tester');
  stageReviewer = await registerMember(app, projectId, 'runner-stage-reviewer', 'reviewer');
  const pair = crypto.generateKeyPairSync('ed25519');
  privateKey = pair.privateKey;
  wrongPrivateKey = crypto.generateKeyPairSync('ed25519').privateKey;
  const registered = await request(app)
    .post(`/api/v1/projects/${projectId}/trusted-runners`)
    .set(DEV_AUTH)
    .send({
      name: 'build-runner-1',
      capabilities: ['ci', 'acceptance'],
      signingKey: {
        keyId,
        publicKeyPem: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
        expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      },
      apiKey: {
        name: 'build-runner-key',
        expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      },
    });
  if (registered.status !== 201) throw new Error(`Runner 注册失败: ${JSON.stringify(registered.body)}`);
  runnerId = registered.body.runner.id;
  runnerAuth = { Authorization: `Bearer ${registered.body.apiKey.rawKey}` };
  expect(registered.body.apiKey.scopes).toEqual([
    'runner_job:claim', 'runner_job:heartbeat', 'runner_job:credentials', 'runner_job:complete',
  ]);
});

afterAll(destroyTestApp);

afterEach(async () => {
  await getPool().query(
    `UPDATE runner_jobs
        SET status = 'cancelled', cancelled_at = COALESCE(cancelled_at, now())
      WHERE status IN ('queued', 'claimed')`,
  );
});

function sha(char: string): string {
  return char.repeat(40);
}

function digest(char: string): string {
  return `sha256:${char.repeat(64)}`;
}

async function createVerifiedChangeset(options: { ciRequired?: boolean } = {}) {
  await getPool().query(`UPDATE projects SET ci_required = $2 WHERE id = $1`, [projectId, options.ciRequired ?? true]);
  const prepared = await prepareInProgressTask(
    app,
    projectId,
    reviewer,
    `runner-${crypto.randomUUID()}`,
  );
  const changeset = await submitChangeset(app, prepared.task.id, prepared.contextSnapshotId);
  const verification = (
    await getPool().query('SELECT * FROM git_verifications WHERE id = $1', [changeset.gitVerificationId])
  ).rows[0];
  return {
    ...prepared,
    changeset,
    verification,
    commitSha: changeset.commits[0].sha as string,
  };
}

async function enqueueCi(changesetId: string) {
  return withTransaction((client) => enqueueCiJobForVerifiedChangeset(client, ownerContext, changesetId));
}

async function claim() {
  return request(app).post('/api/v1/runner-jobs/claim').set(runnerAuth).send({ leaseSeconds: 300 });
}

function payloadFor(
  claimed: Record<string, unknown>,
  overrides: Record<string, unknown> = {},
) {
  return {
    version: 1,
    jobId: claimed.id,
    nonce: claimed.nonce,
    specDigest: claimed.specDigest,
    commitSha: claimed.commitSha,
    environment: null,
    results: {
      exitCode: 0,
      checks: [{ name: 'build', status: 'passed', durationMs: 12 }],
      summary: 'trusted run passed',
    },
    artifactHashes: { report: digest('a') },
    ...overrides,
  };
}

function signedBody(payload: Record<string, unknown>, signer = privateKey) {
  return {
    keyId,
    payload,
    signature: crypto.sign(null, Buffer.from(canonicalJson(payload)), signer).toString('base64'),
  };
}

async function createQueuedAcceptanceStageGateFixture(label: string) {
  const prepared = await createVerifiedChangeset({ ciRequired: false });
  await approveWorkflowStage(app, stageReviewer, 'task', prepared.task.id, 'development');
  const testCaseResponse = await request(app)
    .post(`/api/v1/tasks/${prepared.task.id}/test-cases`)
    .set(tester.auth)
    .send({
      title: `${label}-acceptance`,
      steps: ['run'],
      expectedResult: 'pass',
      executionSpec: {
        calls: [{
          contractId: prepared.contract.id,
          input: {},
          expect: { status: 200, bodyAssert: [] },
        }],
      },
    });
  if (testCaseResponse.status !== 201) {
    throw new Error(`创建 Runner 门禁测试用例失败: ${JSON.stringify(testCaseResponse.body)}`);
  }
  const testCase = testCaseResponse.body;
  const snapshot = (
    await getPool().query(
      `INSERT INTO test_data_snapshots
         (project_id, test_case_id, task_id, name, datasets, created_by_account_id, created_by_api_key_id)
       VALUES ($1,$2,$3,$4,'[]',$5,$6) RETURNING *`,
      [
        projectId,
        testCase.id,
        prepared.task.id,
        `${label}-snapshot`,
        ownerContext.accountId,
        ownerContext.apiKeyId,
      ],
    )
  ).rows[0];
  const environment = (
    await getPool().query(
      `INSERT INTO test_environments
         (project_id, name, env_type, status, connection, current_snapshot_id,
          leased_by_account_id, leased_by_api_key_id, leased_for_task_id, leased_for_test_case_id,
          lease_expires_at, lease_heartbeat_at, lease_duration_seconds,
          provider_name, provider_resource_id, provider_generation, provider_state,
          credential_ciphertext, credential_iv, credential_tag, provisioned_at, last_health_check_at)
       VALUES ($1,$2,'docker','in_use',$3,$4,$5,$6,$7,$8,
               now() + interval '15 minutes',now(),900,
               'docker-postgres',$9,1,'{"health":"healthy","credentialRole":"restricted"}',
               'test-ciphertext','test-iv','test-tag',now(),now()) RETURNING *`,
      [
        projectId,
        `${label}-env-${crypto.randomUUID()}`,
        JSON.stringify({ database: { host: '127.0.0.1', port: 5432, database: 'macs_test' } }),
        snapshot.id,
        ownerContext.accountId,
        ownerContext.apiKeyId,
        prepared.task.id,
        testCase.id,
        `${label}-resource-${crypto.randomUUID()}`,
      ],
    )
  ).rows[0];
  const job = await withTransaction((client) =>
    enqueueAcceptanceJob(client, ownerContext, testCase.id, prepared.changeset.id));
  if (!job) throw new Error('Acceptance Job 未创建');
  return { ...prepared, testCase, snapshot, environment, job };
}

async function invalidateDevelopmentStageEvidence(changesetId: string) {
  const changed = await getPool().query(
    `UPDATE projects project
        SET ci_required = true, updated_at = now()
       FROM changesets changeset
      WHERE changeset.id = $1 AND changeset.project_id = project.id
      RETURNING project.id`,
    [changesetId],
  );
  if (changed.rowCount !== 1) throw new Error(`ChangeSet 不存在: ${changesetId}`);
}

function acceptancePayloadFor(claimed: Record<string, unknown>) {
  const environment = claimed.environment as { id: string; generation: number };
  const expectedChecks = claimed.expectedChecks as string[];
  return payloadFor(claimed, {
    environment: {
      id: environment.id,
      generation: environment.generation,
    },
    results: {
      exitCode: 0,
      checks: expectedChecks.map((name) => ({ name, status: 'passed' })),
      summary: 'stage gate recheck fixture',
    },
  });
}

describe('Trusted Runner identity', () => {
  it('Runner Key 是受限 Principal，不能读取普通业务 API；bound Agent/Runner 互斥', async () => {
    const denied = await request(app).get('/api/v1/projects').set(runnerAuth);
    expect(denied.status).toBe(403);

    await expect(
      getPool().query(
        `UPDATE api_keys SET bound_agent_id = (
           SELECT id FROM agent_identities WHERE account_id = $1 LIMIT 1
         ) WHERE bound_runner_id = $2`,
        [ownerContext.accountId, runnerId],
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('非 owner 不能注册 Runner；非 Ed25519 公钥被拒绝', async () => {
    const reviewer = await registerMember(app, projectId, 'runner-non-owner');
    const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const input = {
      name: 'invalid-runner',
      signingKey: {
        keyId: 'rsa',
        publicKeyPem: rsa.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
      apiKey: { name: 'invalid', expiresAt: new Date(Date.now() + 60_000).toISOString() },
    };
    const forbidden = await request(app)
      .post(`/api/v1/projects/${projectId}/trusted-runners`)
      .set(reviewer.auth)
      .send(input);
    expect(forbidden.status).toBe(403);
    const invalidKey = await request(app)
      .post(`/api/v1/projects/${projectId}/trusted-runners`)
      .set(DEV_AUTH)
      .send(input);
    expect(invalidKey.status).toBe(400);
  });

  it('同项目 active Runner 名称冲突稳定返回结构化 409，且事务不留下半成品', async () => {
    const pair = crypto.generateKeyPairSync('ed25519');
    const before = await getPool().query(
      `SELECT
         (SELECT count(*)::int FROM trusted_runners WHERE project_id = $1) AS runners,
         (SELECT count(*)::int FROM runner_signing_keys) AS signing_keys,
         (SELECT count(*)::int FROM api_keys WHERE bound_runner_id IS NOT NULL) AS runner_api_keys`,
      [projectId],
    );
    const response = await request(app)
      .post(`/api/v1/projects/${projectId}/trusted-runners`)
      .set(DEV_AUTH)
      .set('Idempotency-Key', `runner-name-conflict-${crypto.randomUUID()}`)
      .send({
        name: 'BUILD-RUNNER-1',
        capabilities: ['ci'],
        signingKey: {
          keyId: 'unique-name-conflict-key',
          publicKeyPem: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
          expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        },
        apiKey: {
          name: 'unique-name-conflict-api-key',
          expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        },
      });
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({
      code: 'TRUSTED_RUNNER_NAME_CONFLICT',
      details: {
        projectId,
        conflictField: 'name',
        requestedName: 'BUILD-RUNNER-1',
        nextAction: 'choose_unique_runner_name_or_revoke_existing_runner',
      },
    });
    const after = await getPool().query(
      `SELECT
         (SELECT count(*)::int FROM trusted_runners WHERE project_id = $1) AS runners,
         (SELECT count(*)::int FROM runner_signing_keys) AS signing_keys,
         (SELECT count(*)::int FROM api_keys WHERE bound_runner_id IS NOT NULL) AS runner_api_keys`,
      [projectId],
    );
    expect(after.rows[0]).toEqual(before.rows[0]);
  });

  it('复用已注册 Ed25519 公钥稳定返回结构化 409', async () => {
    const pair = crypto.generateKeyPairSync('ed25519');
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const firstName = `fingerprint-owner-${crypto.randomUUID()}`;
    const first = await request(app)
      .post(`/api/v1/projects/${projectId}/trusted-runners`)
      .set(DEV_AUTH)
      .set('Idempotency-Key', `runner-fingerprint-first-${crypto.randomUUID()}`)
      .send({
        name: firstName,
        capabilities: ['ci'],
        signingKey: {
          keyId: 'fingerprint-first',
          publicKeyPem: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
          expiresAt,
        },
        apiKey: { name: 'fingerprint-first-key', expiresAt },
      });
    expect(first.status).toBe(201);

    const secondName = `fingerprint-duplicate-${crypto.randomUUID()}`;
    const duplicate = await request(app)
      .post(`/api/v1/projects/${projectId}/trusted-runners`)
      .set(DEV_AUTH)
      .set('Idempotency-Key', `runner-fingerprint-second-${crypto.randomUUID()}`)
      .send({
        name: secondName,
        capabilities: ['acceptance'],
        signingKey: {
          keyId: 'fingerprint-second',
          publicKeyPem: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
          expiresAt,
        },
        apiKey: { name: 'fingerprint-second-key', expiresAt },
      });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body).toMatchObject({
      code: 'RUNNER_SIGNING_KEY_CONFLICT',
      details: {
        projectId,
        conflictField: 'signingKey.publicKeyPem',
        nextAction: 'generate_new_ed25519_key_pair',
      },
    });
    expect((
      await getPool().query('SELECT count(*)::int AS n FROM trusted_runners WHERE name = $1', [secondName])
    ).rows[0].n).toBe(0);
  });

  it('owner 撤销 Runner 时同步撤销其签名 Key 与最小权限 API Key', async () => {
    const pair = crypto.generateKeyPairSync('ed25519');
    const registered = await request(app)
      .post(`/api/v1/projects/${projectId}/trusted-runners`)
      .set(DEV_AUTH)
      .send({
        name: 'revoked-runner',
        capabilities: ['ci'],
        signingKey: {
          keyId: 'revoke-key',
          publicKeyPem: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        },
        apiKey: {
          name: 'revoked-runner-key',
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        },
      });
    expect(registered.status).toBe(201);
    const revoked = await request(app)
      .delete(`/api/v1/trusted-runners/${registered.body.runner.id}`)
      .set(DEV_AUTH);
    expect(revoked.status).toBe(200);
    expect(revoked.body.status).toBe('revoked');
    const rows = await getPool().query(
      `SELECT tr.status AS runner_status, rsk.status AS signing_status, ak.status AS key_status
         FROM trusted_runners tr
         JOIN runner_signing_keys rsk ON rsk.runner_id = tr.id
         JOIN api_keys ak ON ak.bound_runner_id = tr.id
        WHERE tr.id = $1`,
      [registered.body.runner.id],
    );
    expect(rows.rows[0]).toEqual({ runner_status: 'revoked', signing_status: 'revoked', key_status: 'revoked' });
  });
});

describe('Runner Job lease and signed completion', () => {
  it('claim nonce 与 complete 响应可按 Runner Principal 幂等恢复', async () => {
    const { changeset } = await createVerifiedChangeset();
    const job = await enqueueCi(changeset.id);
    const idempotencyKey = `runner-claim-${crypto.randomUUID()}`;
    const first = await request(app)
      .post('/api/v1/runner-jobs/claim')
      .set(runnerAuth)
      .set('Idempotency-Key', idempotencyKey)
      .send({ leaseSeconds: 300 });
    const replay = await request(app)
      .post('/api/v1/runner-jobs/claim')
      .set(runnerAuth)
      .set('Idempotency-Key', idempotencyKey)
      .send({ leaseSeconds: 300 });
    expect(first.status).toBe(200);
    expect(replay.status).toBe(200);
    expect(first.body.id).toBe(job.id);
    expect(replay.body).toEqual(first.body);
    expect(replay.body.nonce).toBeTruthy();

    const completionKey = `runner-complete-${crypto.randomUUID()}`;
    const signed = signedBody(payloadFor(first.body));
    const completed = await request(app)
      .post(`/api/v1/runner-jobs/${first.body.id}/complete`)
      .set(runnerAuth)
      .set('Idempotency-Key', completionKey)
      .send(signed);
    const completedReplay = await request(app)
      .post(`/api/v1/runner-jobs/${first.body.id}/complete`)
      .set(runnerAuth)
      .set('Idempotency-Key', completionKey)
      .send(signed);
    expect(completed.status).toBe(201);
    expect(completedReplay.status).toBe(201);
    expect(completedReplay.body).toEqual(completed.body);
    const record = (
      await getPool().query(
        `SELECT subject_key FROM idempotency_records
          WHERE idempotency_key = $1 AND scope = 'runner-job:claim'`,
        [idempotencyKey],
      )
    ).rows[0];
    expect(record.subject_key).toBe(`runner:${runnerId}`);
  });

  it('同一 queued Job 并发 claim 只有一个成功', async () => {
    const { changeset } = await createVerifiedChangeset();
    const firstJob = await enqueueCi(changeset.id);
    const sameJob = await enqueueCi(changeset.id);
    expect(sameJob.id).toBe(firstJob.id);
    expect(sameJob.spec_digest).toBe(firstJob.spec_digest);
    const [a, b] = await Promise.all([claim(), claim()]);
    expect([a.status, b.status].sort()).toEqual([200, 204]);
    const winner = a.status === 200 ? a : b;
    const heartbeat = await request(app)
      .post(`/api/v1/runner-jobs/${winner.body.id}/heartbeat`)
      .set(runnerAuth)
      .send({ leaseSeconds: 600 });
    expect(heartbeat.status).toBe(200);
    expect(new Date(heartbeat.body.leaseExpiresAt).getTime()).toBeGreaterThan(new Date(winner.body.leaseExpiresAt).getTime());
    await getPool().query(`UPDATE runner_jobs SET status = 'cancelled', cancelled_at = now() WHERE id = $1`, [winner.body.id]);
  });

  it('伪签名、错误 nonce/commit/spec 均拒绝；正确签名完成后不可重放', async () => {
    const { changeset } = await createVerifiedChangeset();
    await enqueueCi(changeset.id);
    const claimed = await claim();
    expect(claimed.status).toBe(200);

    const validPayload = payloadFor(claimed.body);
    const wrongCommitSha = validPayload.commitSha === sha('f') ? sha('0') : sha('f');
    const forged = await request(app)
      .post(`/api/v1/runner-jobs/${claimed.body.id}/complete`)
      .set(runnerAuth)
      .send(signedBody(validPayload, wrongPrivateKey));
    expect(forged.status).toBe(403);

    for (const [field, value, code] of [
      ['nonce', `${claimed.body.nonce}-wrong`, 'RUNNER_NONCE_MISMATCH'],
      ['commitSha', wrongCommitSha, 'RUNNER_COMMIT_MISMATCH'],
      ['specDigest', digest('b'), 'RUNNER_SPEC_MISMATCH'],
    ] as const) {
      const payload = payloadFor(claimed.body, { [field]: value });
      const response = await request(app)
        .post(`/api/v1/runner-jobs/${claimed.body.id}/complete`)
        .set(runnerAuth)
        .send(signedBody(payload));
      expect(response.status).toBe(409);
      expect(response.body.code).toBe(code);
    }

    const completed = await request(app)
      .post(`/api/v1/runner-jobs/${claimed.body.id}/complete`)
      .set(runnerAuth)
      .send(signedBody(validPayload));
    expect(completed.status).toBe(201);
    expect(completed.body.resultStatus).toBe('passed');
    expect(completed.body.attestation.status).toBe('verified');

    const replay = await request(app)
      .post(`/api/v1/runner-jobs/${claimed.body.id}/complete`)
      .set(runnerAuth)
      .send(signedBody(validPayload));
    expect(replay.status).toBe(409);
    expect(replay.body.code).toBe('ATTESTATION_REPLAY');
  });

  it('普通 API Key 不能自报 CI；可信结果由 exitCode/checks 推导并投影', async () => {
    const { changeset, task, commitSha } = await createVerifiedChangeset();
    const ordinary = await request(app)
      .post(`/api/v1/changesets/${changeset.id}/ci-runs`)
      .set(DEV_AUTH)
      .send({ status: 'passed', commitSha });
    expect(ordinary.status).toBe(403);

    await enqueueCi(changeset.id);
    const claimed = await claim();
    const clientClaimedStatus = payloadFor(claimed.body, {
      results: {
        exitCode: 7,
        checks: [{ name: 'build', status: 'passed' }],
        summary: 'client cannot claim green with non-zero exit',
      },
    });
    const completed = await request(app)
      .post(`/api/v1/runner-jobs/${claimed.body.id}/complete`)
      .set(runnerAuth)
      .send(signedBody(clientClaimedStatus));
    expect(completed.status).toBe(201);
    expect(completed.body.resultStatus).toBe('failed');
    expect(completed.body.issueId).toBeTruthy();

    const run = (
      await getPool().query(`SELECT * FROM ci_runs WHERE id = $1`, [completed.body.ciRunId])
    ).rows[0];
    expect(run).toEqual(expect.objectContaining({
      status: 'failed', trust_status: 'verified', attestation_id: completed.body.attestation.id,
    }));
    const taskAfter = (await getPool().query(`SELECT status FROM tasks WHERE id = $1`, [task.id])).rows[0];
    expect(taskAfter.status).toBe('in_progress');
  });

  it('superseded ChangeSet 的晚到 Attestation 保留审计投影但不改变当前任务', async () => {
    const { changeset, task } = await createVerifiedChangeset();
    await enqueueCi(changeset.id);
    const claimed = await claim();
    await getPool().query(`UPDATE changesets SET status = 'superseded' WHERE id = $1`, [changeset.id]);
    const completed = await request(app)
      .post(`/api/v1/runner-jobs/${claimed.body.id}/complete`)
      .set(runnerAuth)
      .send(signedBody(payloadFor(claimed.body)));
    expect(completed.status).toBe(201);
    expect(completed.body.superseded).toBe(true);
    expect(completed.body.attestation.status).toBe('verified');
    const taskAfter = (await getPool().query(`SELECT status FROM tasks WHERE id = $1`, [task.id])).rows[0];
    expect(taskAfter.status).toBe('ci_running');
  });

  it('可信 CI happy path 写 verified CiRun 并推进 delivery 状态', async () => {
    const { changeset, task } = await createVerifiedChangeset();
    await enqueueCi(changeset.id);
    const claimed = await claim();
    const completed = await request(app)
      .post(`/api/v1/runner-jobs/${claimed.body.id}/complete`)
      .set(runnerAuth)
      .send(signedBody(payloadFor(claimed.body)));
    expect(completed.status).toBe(201);
    expect(completed.body.resultStatus).toBe('passed');
    const taskAfter = (await getPool().query(`SELECT status FROM tasks WHERE id = $1`, [task.id])).rows[0];
    expect(taskAfter.status).toBe('code_reviewing');
  });
});

describe('Acceptance Runner stage gate rechecks', () => {
  it('claim 跳过 development 批准已失效的 Acceptance Job，且不消耗 claim attempt', async () => {
    const fixture = await createQueuedAcceptanceStageGateFixture(`runner-claim-gate-${crypto.randomUUID()}`);
    await invalidateDevelopmentStageEvidence(fixture.changeset.id);
    await getPool().query(
      `UPDATE runner_jobs SET created_at = now() - interval '1 hour' WHERE id = $1`,
      [fixture.job.id],
    );
    await getPool().query(`UPDATE projects SET ci_required = true WHERE id = $1`, [projectId]);
    const laterCiJob = await enqueueCi(fixture.changeset.id);
    if (!laterCiJob) throw new Error('后续 CI Job 未创建');

    const claimed = await claim();
    expect(claimed.status).toBe(200);
    expect(claimed.body).toMatchObject({ id: laterCiJob.id, jobType: 'ci', claimAttempt: 1 });
    const skipped = (
      await getPool().query(
        `SELECT status, claim_attempt, claimed_by_runner_id, nonce_hash, lease_expires_at
           FROM runner_jobs WHERE id = $1`,
        [fixture.job.id],
      )
    ).rows[0];
    expect(skipped).toEqual({
      status: 'queued',
      claim_attempt: 0,
      claimed_by_runner_id: null,
      nonce_hash: null,
      lease_expires_at: null,
    });
  });

  it('environment credentials 在 claim 后重检 development 阶段批准', async () => {
    const fixture = await createQueuedAcceptanceStageGateFixture(`runner-credentials-gate-${crypto.randomUUID()}`);
    const claimed = await claim();
    expect(claimed.status).toBe(200);
    expect(claimed.body.id).toBe(fixture.job.id);
    await invalidateDevelopmentStageEvidence(fixture.changeset.id);

    const credentials = await request(app)
      .get(`/api/v1/runner-jobs/${claimed.body.id}/environment-credentials`)
      .set(runnerAuth)
      .set('X-Runner-Job-Nonce', claimed.body.nonce);
    expect(credentials.status).toBe(409);
    expect(credentials.body.code).toBe('WORKFLOW_STAGE_GATE_BLOCKED');
    const issuances = await getPool().query(
      `SELECT count(*)::int AS count FROM runner_job_credential_issuances WHERE job_id = $1`,
      [claimed.body.id],
    );
    expect(issuances.rows[0].count).toBe(0);
  });

  it('complete 在 claim 后重检 development 阶段批准', async () => {
    const fixture = await createQueuedAcceptanceStageGateFixture(`runner-complete-gate-${crypto.randomUUID()}`);
    const claimed = await claim();
    expect(claimed.status).toBe(200);
    expect(claimed.body.id).toBe(fixture.job.id);
    await invalidateDevelopmentStageEvidence(fixture.changeset.id);

    const completed = await request(app)
      .post(`/api/v1/runner-jobs/${claimed.body.id}/complete`)
      .set(runnerAuth)
      .send(signedBody(acceptancePayloadFor(claimed.body)));
    expect(completed.status).toBe(409);
    expect(completed.body.code).toBe('WORKFLOW_STAGE_GATE_BLOCKED');
    const persisted = (
      await getPool().query(
        `SELECT status, attestation_id FROM runner_jobs WHERE id = $1`,
        [claimed.body.id],
      )
    ).rows[0];
    expect(persisted).toEqual({ status: 'claimed', attestation_id: null });
  });

  it('Acceptance Job claim 后任务已 done，credentials/complete 均拒绝迟到结果且不落证据', async () => {
    const fixture = await createQueuedAcceptanceStageGateFixture(`runner-terminal-${crypto.randomUUID()}`);
    const claimed = await claim();
    expect(claimed.status).toBe(200);
    expect(claimed.body).toMatchObject({ id: fixture.job.id, jobType: 'acceptance' });

    await getPool().query(`UPDATE tasks SET status = 'done', updated_at = now() WHERE id = $1`, [
      fixture.task.id,
    ]);
    const evidenceCounts = async () => (
      await getPool().query(
        `SELECT
           (SELECT count(*)::int FROM test_runs WHERE task_id = $1) AS test_runs,
           (SELECT count(*)::int FROM runner_attestations WHERE job_id = $2) AS attestations,
           (SELECT count(*)::int FROM runner_job_credential_issuances WHERE job_id = $2) AS credential_issuances`,
        [fixture.task.id, claimed.body.id],
      )
    ).rows[0];
    const before = await evidenceCounts();

    const credentials = await request(app)
      .get(`/api/v1/runner-jobs/${claimed.body.id}/environment-credentials`)
      .set(runnerAuth)
      .set('X-Runner-Job-Nonce', claimed.body.nonce);
    expect(credentials.status).toBe(409);
    expect(credentials.body.code).toBe('RUNNER_JOB_TARGET_TERMINAL');

    const completed = await request(app)
      .post(`/api/v1/runner-jobs/${claimed.body.id}/complete`)
      .set(runnerAuth)
      .send(signedBody(acceptancePayloadFor(claimed.body)));
    expect(completed.status).toBe(409);
    expect(completed.body.code).toBe('RUNNER_JOB_TARGET_TERMINAL');

    expect(await evidenceCounts()).toEqual(before);
    const persisted = (
      await getPool().query('SELECT status, attestation_id FROM runner_jobs WHERE id = $1', [claimed.body.id])
    ).rows[0];
    expect(persisted).toEqual({ status: 'claimed', attestation_id: null });
  });
});

describe('Acceptance Attestation', () => {
  it('普通 machineEvidence 是 legacy_untrusted；Acceptance Job 生成的 TestRun 才算机器证据', async () => {
    const { changeset, task, contract, commitSha } = await createVerifiedChangeset({ ciRequired: false });
    await approveWorkflowStage(app, stageReviewer, 'task', task.id, 'development');
    const testCase = await request(app)
      .post(`/api/v1/tasks/${task.id}/test-cases`)
      .set(tester.auth)
      .send({
        title: 'attested acceptance',
        steps: ['run'],
        expectedResult: 'pass',
        executionSpec: {
          calls: [{
            contractId: '00000000-0000-0000-0000-000000000001',
            input: {},
            expect: { status: 200, bodyAssert: [] },
          }],
        },
    });
    // 安全校验优先于落库：阶段已满足后，任意契约调用仍命中具体的 400。
    expect(testCase.status).toBe(400);
    const validCase = await request(app)
      .post(`/api/v1/tasks/${task.id}/test-cases`)
      .set(tester.auth)
      .send({
        title: 'attested acceptance',
        steps: ['run'],
        expectedResult: 'pass',
        executionSpec: {
          calls: [{
            contractId: contract.id,
            input: {},
            expect: { status: 200, bodyAssert: [] },
          }],
        },
      });
    expect(validCase.status).toBe(201);
    const tc = validCase.body;

    const manual = await request(app)
      .post(`/api/v1/tasks/${task.id}/test-runs`)
      .set(tester.auth)
      .send({
        testCaseId: tc.id,
        changesetId: changeset.id,
        status: 'passed',
        executedCommitSha: commitSha,
        machineEvidence: { claimed: true },
      });
    expect(manual.status).toBe(201);
    expect(manual.body.trustStatus).toBe('legacy_untrusted');
    let cases = await requiredCaseLatestRuns(getPool(), task.id, changeset.id);
    expect(cases[0].latest_machine).toBe(false);
    const snapshot = (
      await getPool().query(
        `INSERT INTO test_data_snapshots
           (project_id, test_case_id, task_id, name, datasets, created_by_account_id, created_by_api_key_id)
         VALUES ($1,$2,$3,'runner acceptance snapshot','[]',$4,$5) RETURNING *`,
        [projectId, tc.id, task.id, ownerContext.accountId, ownerContext.apiKeyId],
      )
    ).rows[0];
    const withoutEnvironment = await withTransaction((client) =>
      enqueueAcceptanceJob(client, ownerContext, tc.id, changeset.id));
    expect(withoutEnvironment).toBeNull();
    const environment = (
      await getPool().query(
        `INSERT INTO test_environments
           (project_id, name, env_type, status, connection, current_snapshot_id,
            leased_by_account_id, leased_by_api_key_id, leased_for_task_id, leased_for_test_case_id,
            lease_expires_at, lease_heartbeat_at, lease_duration_seconds,
            provider_name, provider_resource_id, provider_generation, provider_state,
            credential_ciphertext, credential_iv, credential_tag, provisioned_at, last_health_check_at)
         VALUES ($1,$2,'docker','in_use',$3,$4,$5,$6,$7,$8,
                 now() + interval '15 minutes',now(),900,
                 'docker-postgres',$9,1,'{"health":"healthy","credentialRole":"restricted"}',
                 'test-ciphertext','test-iv','test-tag',now(),now()) RETURNING *`,
        [
          projectId,
          `runner-env-${crypto.randomUUID()}`,
          JSON.stringify({ database: { host: '127.0.0.1', port: 5432, database: 'macs_test' } }),
          snapshot.id,
          ownerContext.accountId,
          ownerContext.apiKeyId,
          task.id,
          tc.id,
          `test-resource-${crypto.randomUUID()}`,
        ],
      )
    ).rows[0];
    await withTransaction((client) => enqueueAcceptanceJob(client, ownerContext, tc.id, changeset.id));
    const claimed = await claim();
    expect(claimed.body.jobType).toBe('acceptance');
    expect(claimed.body.environment).toMatchObject({
      id: environment.id,
      generation: 1,
      snapshotId: snapshot.id,
    });
    const acceptancePayload = payloadFor(claimed.body, {
      environment: { id: environment.id, generation: 1 },
      results: {
        exitCode: 0,
        checks: claimed.body.expectedChecks.map((name: string) => ({ name, status: 'passed' })),
        summary: 'managed acceptance passed',
      },
    });
    const withoutCredentials = await request(app)
      .post(`/api/v1/runner-jobs/${claimed.body.id}/complete`)
      .set(runnerAuth)
      .send(signedBody(acceptancePayload));
    expect(withoutCredentials.status).toBe(409);
    expect(withoutCredentials.body.code).toBe('RUNNER_ENVIRONMENT_CREDENTIALS_REQUIRED');
    await getPool().query(
      'UPDATE runner_jobs SET claim_attempt = claim_attempt + 1 WHERE id = $1',
      [claimed.body.id],
    );
    await getPool().query(
      `INSERT INTO runner_job_credential_issuances
         (job_id, runner_id, claim_attempt, nonce_hash, environment_id,
          environment_generation, job_lease_expires_at, environment_lease_expires_at)
       SELECT job.id, job.claimed_by_runner_id, job.claim_attempt - 1, job.nonce_hash,
              env.id, env.provider_generation, job.lease_expires_at, env.lease_expires_at
         FROM runner_jobs job
         JOIN test_environments env ON env.id = job.environment_id
        WHERE job.id = $1`,
      [claimed.body.id],
    );
    const staleIssuance = await request(app)
      .post(`/api/v1/runner-jobs/${claimed.body.id}/complete`)
      .set(runnerAuth)
      .send(signedBody(acceptancePayload));
    expect(staleIssuance.status).toBe(409);
    expect(staleIssuance.body.code).toBe('RUNNER_ENVIRONMENT_CREDENTIALS_REQUIRED');
    await getPool().query(
      `INSERT INTO runner_job_credential_issuances
         (job_id, runner_id, claim_attempt, nonce_hash, environment_id,
          environment_generation, job_lease_expires_at, environment_lease_expires_at)
       SELECT job.id, job.claimed_by_runner_id, job.claim_attempt, job.nonce_hash,
              env.id, env.provider_generation, job.lease_expires_at, env.lease_expires_at
         FROM runner_jobs job
         JOIN test_environments env ON env.id = job.environment_id
        WHERE job.id = $1`,
      [claimed.body.id],
    );
    const missingCheckPayload = payloadFor(claimed.body, {
      environment: { id: environment.id, generation: 1 },
      results: {
        exitCode: 0,
        checks: claimed.body.expectedChecks.slice(1).map((name: string) => ({ name, status: 'passed' })),
      },
    });
    const missingCheck = await request(app)
      .post(`/api/v1/runner-jobs/${claimed.body.id}/complete`)
      .set(runnerAuth)
      .send(signedBody(missingCheckPayload));
    expect(missingCheck.status).toBe(409);
    expect(missingCheck.body.code).toBe('RUNNER_EXPECTED_CHECKS_MISSING');

    await getPool().query('UPDATE test_environments SET current_snapshot_id = NULL WHERE id = $1', [environment.id]);
    const staleEnvironment = await request(app)
      .post(`/api/v1/runner-jobs/${claimed.body.id}/complete`)
      .set(runnerAuth)
      .send(signedBody(acceptancePayload));
    expect(staleEnvironment.status).toBe(409);
    expect(staleEnvironment.body.code).toBe('RUNNER_ENVIRONMENT_STALE');
    await getPool().query('UPDATE test_environments SET current_snapshot_id = $2 WHERE id = $1', [environment.id, snapshot.id]);

    const completed = await request(app)
      .post(`/api/v1/runner-jobs/${claimed.body.id}/complete`)
      .set(runnerAuth)
      .send(signedBody(acceptancePayload));
    expect(completed.status).toBe(201);
    expect(completed.body.testRunId).toBeTruthy();
    const trustedRun = (
      await getPool().query(`SELECT * FROM test_runs WHERE id = $1`, [completed.body.testRunId])
    ).rows[0];
    expect(trustedRun).toEqual(expect.objectContaining({
      trust_status: 'verified', attestation_id: completed.body.attestation.id, executed_commit_sha: commitSha,
    }));
    await getPool().query('UPDATE projects SET machine_acceptance_required = true WHERE id = $1', [projectId]);
    cases = await requiredCaseLatestRuns(getPool(), task.id, changeset.id);
    expect(cases[0].latest_machine).toBe(true);

    const revoked = await request(app)
      .post(`/api/v1/runner-attestations/${completed.body.attestation.id}/revoke-trust`)
      .set(DEV_AUTH)
      .send({ reason: 'Runner 主机事后确认已被攻陷' });
    expect(revoked.status).toBe(201);
    expect(revoked.body.trustStatus).toBe('revoked');
    cases = await requiredCaseLatestRuns(getPool(), task.id, changeset.id);
    expect(cases[0].latest_machine).toBe(false);
    const gate = await request(app).get(`/api/v1/tasks/${task.id}/gates`).set(DEV_AUTH);
    expect(gate.body.completion.missingConditions).toContain('machine_acceptance_passed');
    await expect(
      getPool().query('DELETE FROM runner_attestation_trust_revocations WHERE id = $1', [revoked.body.id]),
    ).rejects.toThrow('append-only');
  });
});
