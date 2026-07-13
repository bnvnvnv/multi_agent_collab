import crypto from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { getPool } from '../../database/db.js';
import { createTestApp, destroyTestApp, DEV_AUTH, seedIds } from '../../test/setup.js';
import { registerMember, type Actor } from '../../test/helpers.js';

let app: Express;
let projectId: string;
let repositoryId: string;
let ownerAccountId: string;
let ownerApiKeyId: string;
let verifier: Actor;
let trustedRunner: { id: string; signingKeyId: string } | null = null;

function cookiePair(value: string): string {
  return value.split(';', 1)[0];
}

async function ownerBrowserSession(): Promise<{ cookie: string; csrfToken: string }> {
  const response = await request(app).post('/api/v1/sessions').send({ apiKey: 'dev-key' });
  expect(response.status).toBe(201);
  const setCookies = response.headers['set-cookie'] as unknown as string[];
  return {
    cookie: setCookies.map(cookiePair).join('; '),
    csrfToken: response.body.csrfToken,
  };
}

beforeAll(async () => {
  app = await createTestApp();
  ({ projectId, repositoryId, accountId: ownerAccountId, apiKeyId: ownerApiKeyId } = await seedIds());
  verifier = await registerMember(app, projectId, 'issue-verifier');
});
afterAll(destroyTestApp);

async function createIssue(overrides: Record<string, unknown> = {}) {
  const res = await request(app)
    .post('/api/v1/issues')
    .set(DEV_AUTH)
    .send({ projectId, title: '手工 Issue', severity: 'medium', ...overrides });
  expect(res.status).toBe(201);
  return res.body;
}

async function createTrustedChangeset() {
  const pool = getPool();
  const task = (
    await pool.query(
      `INSERT INTO tasks (project_id, title, status, goal, boundary_json, completion_criteria)
       VALUES ($1, 'Issue evidence task', 'in_progress', 'fix issue', '{"inScope":["fix"]}', '["verified"]')
       RETURNING *`,
      [projectId],
    )
  ).rows[0];
  const head = crypto.randomBytes(20).toString('hex');
  const base = crypto.randomBytes(20).toString('hex');
  const tree = crypto.randomBytes(20).toString('hex');
  const diffHash = `sha256:${crypto.randomBytes(32).toString('hex')}`;
  const branch = `fix/issue-${task.seq}`;
  const changedFiles = ['src/fix.ts'];
  const gitVerification = (
    await pool.query(
      `INSERT INTO git_verifications (
         repository_id, ref_name, target_ref_name, requested_base_commit_sha,
         requested_head_commit_sha, base_commit_sha, target_ref_commit_sha,
         head_commit_sha, tree_sha, diff_hash, changed_files, commits_json,
         status, baseline_policy, verifier_version, completed_at
       ) VALUES ($1,$2,'refs/heads/main',$3,$4,$3,$3,$4,$5,$6,$7,$8,
                 'verified','target_ref_merge_base','issue-spec',now()) RETURNING *`,
      [
        repositoryId,
        `refs/heads/${branch}`,
        base,
        head,
        tree,
        diffHash,
        JSON.stringify(changedFiles),
        JSON.stringify([{ sha: head, message: 'fix: issue' }]),
      ],
    )
  ).rows[0];
  const changeset = (
    await pool.query(
      `INSERT INTO changesets (
         project_id, task_id, repository_id, git_verification_id, branch,
         diff_summary, changed_files, status
       ) VALUES ($1,$2,$3,$4,$5,'trusted issue fix',$6,'submitted') RETURNING *`,
      [projectId, task.id, repositoryId, gitVerification.id, branch, JSON.stringify(changedFiles)],
    )
  ).rows[0];
  return { task, changeset, gitVerification };
}

async function createManualTestRun(
  taskId: string,
  changesetId: string,
  actor: Actor,
  status: 'passed' | 'failed' | 'blocked' = 'passed',
) {
  const pool = getPool();
  const apiKey = (
    await pool.query(
      `SELECT id FROM api_keys WHERE account_id = $1 AND status = 'active' ORDER BY created_at DESC LIMIT 1`,
      [actor.accountId],
    )
  ).rows[0];
  const testCase = (
    await pool.query(
      `INSERT INTO test_cases (project_id, task_id, title, expected_result)
       VALUES ($1,$2,'Issue independent verification','fixed') RETURNING *`,
      [projectId, taskId],
    )
  ).rows[0];
  return (
    await pool.query(
      `INSERT INTO test_runs (
         project_id, test_case_id, task_id, changeset_id, status,
         executed_by_account_id, executed_by_api_key_id
       ) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [projectId, testCase.id, taskId, changesetId, status, actor.accountId, apiKey.id],
    )
  ).rows[0];
}

async function ensureTrustedRunner() {
  if (trustedRunner) return trustedRunner;
  const runner = (
    await getPool().query(
      `INSERT INTO trusted_runners (project_id, account_id, name, created_by_account_id)
       VALUES ($1,$2,$3,$2) RETURNING id`,
      [projectId, ownerAccountId, `issue-runner-${crypto.randomUUID()}`],
    )
  ).rows[0];
  const signingKey = (
    await getPool().query(
      `INSERT INTO runner_signing_keys (runner_id, key_id, public_key_pem, fingerprint)
       VALUES ($1,$2,'test-ed25519-public-key',$3) RETURNING id`,
      [runner.id, `issue-key-${crypto.randomUUID()}`, `sha256:${crypto.randomBytes(32).toString('hex')}`],
    )
  ).rows[0];
  trustedRunner = { id: runner.id, signingKeyId: signingKey.id };
  return trustedRunner;
}

async function createRunnerEvidence(
  taskId: string,
  changesetId: string,
  type: 'runner_attestation' | 'ci_run' | 'test_run',
) {
  const runner = await ensureTrustedRunner();
  const commitSha = (
    await getPool().query(
      `SELECT gv.head_commit_sha FROM changesets cs
       JOIN git_verifications gv ON gv.id = cs.git_verification_id WHERE cs.id = $1`,
      [changesetId],
    )
  ).rows[0].head_commit_sha as string;
  const testCase = type === 'test_run'
    ? (
        await getPool().query(
          `INSERT INTO test_cases (project_id, task_id, title, expected_result)
           VALUES ($1,$2,$3,'passed') RETURNING id`,
          [projectId, taskId, `runner evidence ${crypto.randomUUID()}`],
        )
      ).rows[0]
    : null;
  const jobType = type === 'test_run' ? 'acceptance' : 'ci';
  const job = (
    await getPool().query(
      `INSERT INTO runner_jobs (
         project_id, job_type, changeset_id, task_id, test_case_id, commit_sha,
         policy_json, spec_json, spec_digest, status, result_status, completed_at
       ) VALUES ($1,$2,$3,$4,$5,$6,'{}','{}',$7,'completed','passed',clock_timestamp())
       RETURNING *`,
      [
        projectId,
        jobType,
        changesetId,
        taskId,
        testCase?.id ?? null,
        commitSha,
        `sha256:${crypto.randomBytes(32).toString('hex')}`,
      ],
    )
  ).rows[0];
  const attestation = (
    await getPool().query(
      `INSERT INTO runner_attestations (
         job_id, runner_id, signing_key_id, payload_json, payload_hash, signature_base64
       ) VALUES ($1,$2,$3,'{}',$4,$5) RETURNING *`,
      [
        job.id,
        runner.id,
        runner.signingKeyId,
        `sha256:${crypto.randomBytes(32).toString('hex')}`,
        crypto.randomBytes(64).toString('base64'),
      ],
    )
  ).rows[0];
  await getPool().query('UPDATE runner_jobs SET attestation_id = $2 WHERE id = $1', [job.id, attestation.id]);

  if (type === 'ci_run') {
    const run = (
      await getPool().query(
        `INSERT INTO ci_runs (
           project_id, changeset_id, task_id, status, commit_sha, attestation_id, trust_status
         ) VALUES ($1,$2,$3,'passed',$4,$5,'verified') RETURNING id`,
        [projectId, changesetId, taskId, commitSha, attestation.id],
      )
    ).rows[0];
    return { ref: { type, id: run.id }, attestationId: attestation.id };
  }
  if (type === 'test_run') {
    const run = (
      await getPool().query(
        `INSERT INTO test_runs (
           project_id, test_case_id, task_id, changeset_id, status, executed_commit_sha,
           attestation_id, trust_status
         ) VALUES ($1,$2,$3,$4,'passed',$5,$6,'verified') RETURNING id`,
        [projectId, testCase.id, taskId, changesetId, commitSha, attestation.id],
      )
    ).rows[0];
    return { ref: { type, id: run.id }, attestationId: attestation.id };
  }
  return { ref: { type, id: attestation.id }, attestationId: attestation.id };
}

async function revokeAttestation(attestationId: string, reason = 'test trust compromise') {
  return (
    await getPool().query(
      `INSERT INTO runner_attestation_trust_revocations (
         attestation_id, reason, revoked_by_account_id, revoked_by_api_key_id
       ) VALUES ($1,$2,$3,$4) RETURNING *`,
      [attestationId, reason, ownerAccountId, ownerApiKeyId],
    )
  ).rows[0];
}

describe('Issue：可信修复、独立复验与风险接受', () => {
  it('创建、过滤与详情返回结构化证据链', async () => {
    const requirementResponse = await request(app)
      .post('/api/v1/requirements')
      .set(DEV_AUTH)
      .send({ projectId, title: 'Issue list link target', markdown: '# Issue list link target' });
    expect(requirementResponse.status).toBe(201);
    const requirementId = String(requirementResponse.body.id);
    const issue = await createIssue({
      title: '过滤用例',
      severity: 'critical',
      links: [{ targetType: 'requirement', targetId: requirementId, relationType: 'stage:analysis' }],
    });
    const list = await request(app)
      .get('/api/v1/issues')
      .query({ projectId, severity: 'critical', status: 'open' })
      .set(DEV_AUTH);
    expect(list.status).toBe(200);
    expect(list.body.items.find((item: { id: string }) => item.id === issue.id)).toMatchObject({
      links: [{ targetType: 'requirement', targetId: requirementId, relationType: 'stage:analysis' }],
    });

    const detail = await request(app).get(`/api/v1/issues/${issue.id}`).set(DEV_AUTH);
    expect(detail.status).toBe(200);
    expect(detail.body.links).toEqual([
      { targetType: 'requirement', targetId: requirementId, relationType: 'stage:analysis' },
    ]);
    expect(detail.body.currentResolution).toBeNull();
    expect(detail.body.verifications).toEqual([]);
    expect(detail.body.riskAcceptances).toEqual([]);
    expect(detail.body.maxSeverity).toBe('critical');
    expect(detail.body.severityHistory).toEqual([
      expect.objectContaining({ fromSeverity: null, toSeverity: 'critical' }),
    ]);
  });

  it('Issue 来源和链接使用白名单并由应用与数据库双重阻止跨项目关系', async () => {
    const otherProject = await request(app)
      .post('/api/v1/projects')
      .set(DEV_AUTH)
      .send({ name: `issue-scope-${crypto.randomUUID()}` });
    expect(otherProject.status).toBe(201);
    const foreignTask = (
      await getPool().query(
        `INSERT INTO tasks (project_id, title, status, goal, boundary_json, completion_criteria)
         VALUES ($1,'foreign issue task','ready','scope','{"inScope":["scope"]}','["scope"]') RETURNING *`,
        [otherProject.body.id],
      )
    ).rows[0];

    const unknown = await request(app)
      .post('/api/v1/issues')
      .set(DEV_AUTH)
      .send({
        projectId,
        title: 'unknown target',
        severity: 'medium',
        links: [{ targetType: 'arbitrary_table', targetId: foreignTask.id }],
      });
    expect(unknown.status).toBe(400);

    const crossProject = await request(app)
      .post('/api/v1/issues')
      .set(DEV_AUTH)
      .send({
        projectId,
        title: 'cross-project target',
        severity: 'medium',
        links: [{ targetType: 'task', targetId: foreignTask.id }],
      });
    expect(crossProject.status).toBe(400);
    expect(crossProject.body.message).toContain('同一项目');

    const issue = await createIssue({ title: 'database relation guard' });
    await expect(
      getPool().query(
        `INSERT INTO issue_links (issue_id, target_type, target_id) VALUES ($1,'task',$2)`,
        [issue.id, foreignTask.id],
      ),
    ).rejects.toThrow('same project');
  });

  it('high/critical 降级仅允许 human owner/maintainer，历史最高级继续约束 Gate', async () => {
    const task = (
      await getPool().query(
        `INSERT INTO tasks (project_id, title, status, goal, boundary_json, completion_criteria)
         VALUES ($1,'severity gate task','ready','gate','{"inScope":["gate"]}','["gate"]') RETURNING *`,
        [projectId],
      )
    ).rows[0];
    const issue = await createIssue({
      title: 'historical critical',
      severity: 'critical',
      links: [{ targetType: 'task', targetId: task.id }],
    });

    const agentLikeKey = await request(app)
      .post(`/api/v1/issues/${issue.id}/assign`)
      .set(DEV_AUTH)
      .send({ severity: 'medium', note: 'attempted downgrade' });
    expect(agentLikeKey.status).toBe(403);

    const session = await ownerBrowserSession();
    const downgraded = await request(app)
      .post(`/api/v1/issues/${issue.id}/assign`)
      .set('Cookie', session.cookie)
      .set('X-CSRF-Token', session.csrfToken)
      .send({ severity: 'medium', note: 'owner reviewed impact and downgraded current display' });
    expect(downgraded.status).toBe(200);
    expect(downgraded.body).toMatchObject({ severity: 'medium', maxSeverity: 'critical' });

    const gates = await request(app).get(`/api/v1/tasks/${task.id}/gates`).set(DEV_AUTH);
    expect(gates.body.claim.missingConditions).toContain('critical_issues_closed');
    const check = gates.body.claim.checks.find((item: { code: string }) => item.code === 'critical_issues_closed');
    expect(check.details.issues[0]).toMatchObject({ severity: 'medium', maxSeverity: 'critical' });

    const detail = await request(app).get(`/api/v1/issues/${issue.id}`).set(DEV_AUTH);
    expect(detail.body.severityHistory.map((entry: { toSeverity: string }) => entry.toSeverity)).toEqual([
      'critical',
      'medium',
    ]);
    await expect(
      getPool().query('DELETE FROM issue_severity_history WHERE issue_id = $1', [issue.id]),
    ).rejects.toThrow('issue_severity_history is append-only');
  });

  it('无可信证据不能 resolve；verified ChangeSet 可形成不可变修复声明', async () => {
    const { task, changeset } = await createTrustedChangeset();
    const issue = await createIssue({
      title: '修复证据',
      links: [{ targetType: 'task', targetId: task.id }],
    });
    const missing = await request(app)
      .post(`/api/v1/issues/${issue.id}/resolve`)
      .set(DEV_AUTH)
      .send({ resolution: '声称已修复' });
    expect(missing.status).toBe(400);

    const resolved = await request(app)
      .post(`/api/v1/issues/${issue.id}/resolve`)
      .set(DEV_AUTH)
      .send({ resolution: '修正空指针', fixedChangesetId: changeset.id });
    expect(resolved.status).toBe(200);
    expect(resolved.body.status).toBe('resolved');
    expect(resolved.body.metadata.resolution).toBeUndefined();
    expect(resolved.body.currentResolution.fixedChangesetId).toBe(changeset.id);
    expect(resolved.body.currentResolution.trustStatus).toBe('trusted');
  });

  it.each(['runner_attestation', 'ci_run', 'test_run'] as const)(
    '已撤销 Attestation 不能通过 %s 证据重新包装为可信 Resolution',
    async (evidenceType) => {
      const { task, changeset } = await createTrustedChangeset();
      const evidence = await createRunnerEvidence(task.id, changeset.id, evidenceType);
      await revokeAttestation(evidence.attestationId, `${evidenceType} compromised`);
      const issue = await createIssue({
        title: `revoked ${evidenceType}`,
        links: [{ targetType: 'task', targetId: task.id }],
      });

      const response = await request(app)
        .post(`/api/v1/issues/${issue.id}/resolve`)
        .set(DEV_AUTH)
        .send({ resolution: 'attempt to reuse revoked evidence', evidenceRefs: [evidence.ref] });
      expect(response.status).toBe(400);
      expect(response.body.message).toContain('信任已撤销');
      expect(response.body.details).toMatchObject({
        evidenceType,
        evidenceId: evidence.ref.id,
        attestationId: evidence.attestationId,
      });
    },
  );

  it.each(['runner_attestation', 'ci_run', 'test_run'] as const)(
    '已撤销 Attestation 不能通过 %s 证据完成独立复验',
    async (evidenceType) => {
      const { task, changeset } = await createTrustedChangeset();
      const issue = await createIssue({
        title: `revoked verification ${evidenceType}`,
        links: [{ targetType: 'task', targetId: task.id }],
      });
      const resolved = await request(app)
        .post(`/api/v1/issues/${issue.id}/resolve`)
        .set(DEV_AUTH)
        .send({ resolution: 'fixed before independent execution', fixedChangesetId: changeset.id });
      expect(resolved.status).toBe(200);
      const evidence = await createRunnerEvidence(task.id, changeset.id, evidenceType);
      await revokeAttestation(evidence.attestationId, `${evidenceType} revoked before verify`);

      const response = await request(app)
        .post(`/api/v1/issues/${issue.id}/verify`)
        .set(verifier.auth)
        .send({ passed: true, evidenceRefs: [evidence.ref] });
      expect(response.status).toBe(400);
      expect(response.body.message).toContain('信任已撤销');
      expect(response.body.details).toMatchObject({
        evidenceType,
        evidenceId: evidence.ref.id,
        attestationId: evidence.attestationId,
      });
    },
  );

  it('closed Issue 的复验证据事后撤销会立即重新阻断 Claim/Completion Gate', async () => {
    const { task, changeset } = await createTrustedChangeset();
    const issue = await createIssue({
      title: 'revocation propagates to gate',
      severity: 'critical',
      links: [{ targetType: 'task', targetId: task.id }],
    });
    const resolved = await request(app)
      .post(`/api/v1/issues/${issue.id}/resolve`)
      .set(DEV_AUTH)
      .send({ resolution: 'critical fix', fixedChangesetId: changeset.id });
    expect(resolved.status).toBe(200);

    const evidence = await createRunnerEvidence(task.id, changeset.id, 'runner_attestation');
    const verified = await request(app)
      .post(`/api/v1/issues/${issue.id}/verify`)
      .set(verifier.auth)
      .send({ passed: true, evidenceRefs: [evidence.ref] });
    expect(verified.status).toBe(200);
    const closed = await request(app).post(`/api/v1/issues/${issue.id}/close`).set(verifier.auth).send({});
    expect(closed.status).toBe(200);

    const before = await request(app).get(`/api/v1/tasks/${task.id}/gates`).set(DEV_AUTH);
    expect(before.body.claim.missingConditions).not.toContain('critical_issues_closed');
    expect(before.body.completion.missingConditions).not.toContain('critical_high_issues_closed');

    await revokeAttestation(evidence.attestationId, 'post-close runner compromise');
    const after = await request(app).get(`/api/v1/tasks/${task.id}/gates`).set(DEV_AUTH);
    expect(after.body.claim.missingConditions).toContain('critical_issues_closed');
    expect(after.body.completion.missingConditions).toContain('critical_high_issues_closed');
    const blockedIssue = after.body.claim.checks
      .find((check: { code: string }) => check.code === 'critical_issues_closed')
      .details.issues;
    expect(blockedIssue).toEqual([expect.objectContaining({ issueId: issue.id, status: 'closed' })]);
  });

  it('Resolution 的 fixed ChangeSet 与证据不能把 Issue 范围扩到无关任务', async () => {
    const first = await createTrustedChangeset();
    const second = await createTrustedChangeset();
    const issue = await createIssue({
      title: '范围固定',
      links: [{ targetType: 'task', targetId: first.task.id }],
    });

    const expanded = await request(app)
      .post(`/api/v1/issues/${issue.id}/resolve`)
      .set(DEV_AUTH)
      .send({ resolution: '试图借无关 ChangeSet 扩域', fixedChangesetId: second.changeset.id });
    expect(expanded.status).toBe(400);
    expect(expanded.body.message).toContain('超出来源和业务链接');

    const expandedByEvidence = await request(app)
      .post(`/api/v1/issues/${issue.id}/resolve`)
      .set(DEV_AUTH)
      .send({
        resolution: '试图借无关 Resolution 证据扩域',
        evidenceRefs: [{ type: 'changeset', id: second.changeset.id }],
      });
    expect(expandedByEvidence.status).toBe(400);
    expect(expandedByEvidence.body.message).toContain('超出来源和业务链接');

    const resolved = await request(app)
      .post(`/api/v1/issues/${issue.id}/resolve`)
      .set(DEV_AUTH)
      .send({ resolution: '关联任务内修复', fixedChangesetId: first.changeset.id });
    expect(resolved.status).toBe(200);

    const unrelatedRun = await createManualTestRun(second.task.id, second.changeset.id, verifier);
    const verification = await request(app)
      .post(`/api/v1/issues/${issue.id}/verify`)
      .set(verifier.auth)
      .send({ passed: true, evidenceRefs: [{ type: 'test_run', id: unrelatedRun.id }] });
    expect(verification.status).toBe(400);
    expect(verification.body.message).toContain('超出来源和业务链接');
  });

  it('测试失败来源的人工 TestRun 复验优先绑定原 test case', async () => {
    const { task, changeset } = await createTrustedChangeset();
    const originalFailure = await createManualTestRun(task.id, changeset.id, verifier, 'failed');
    const issue = await createIssue({
      title: '原用例绑定',
      sourceType: 'test_run',
      sourceId: originalFailure.id,
      links: [{ targetType: 'task', targetId: task.id }],
    });
    const resolved = await request(app)
      .post(`/api/v1/issues/${issue.id}/resolve`)
      .set(DEV_AUTH)
      .send({ resolution: '修复原失败', fixedChangesetId: changeset.id });
    expect(resolved.status).toBe(200);

    const differentCaseRun = await createManualTestRun(task.id, changeset.id, verifier, 'passed');
    const rejected = await request(app)
      .post(`/api/v1/issues/${issue.id}/verify`)
      .set(verifier.auth)
      .send({ passed: true, evidenceRefs: [{ type: 'test_run', id: differentCaseRun.id }] });
    expect(rejected.status).toBe(400);
    expect(rejected.body.message).toContain('原始失败测试用例');
  });

  it('独立人工 TestRun 可复验中危问题；verify 与 close 是两个显式步骤', async () => {
    const { task, changeset } = await createTrustedChangeset();
    const issue = await createIssue({
      title: '完整复验链路',
      links: [{ targetType: 'task', targetId: task.id }],
    });
    await request(app)
      .post(`/api/v1/issues/${issue.id}/resolve`)
      .set(DEV_AUTH)
      .send({ resolution: '修复完成', fixedChangesetId: changeset.id });
    const run = await createManualTestRun(task.id, changeset.id, verifier);

    const self = await request(app)
      .post(`/api/v1/issues/${issue.id}/verify`)
      .set(DEV_AUTH)
      .send({ passed: true, evidenceRefs: [{ type: 'test_run', id: run.id }] });
    expect(self.status).toBe(403);
    expect(self.body.code).toBe('SELF_REVIEW_FORBIDDEN');

    const verified = await request(app)
      .post(`/api/v1/issues/${issue.id}/verify`)
      .set(verifier.auth)
      .send({ passed: true, note: '复测通过', evidenceRefs: [{ type: 'test_run', id: run.id }] });
    expect(verified.status).toBe(200);
    expect(verified.body.status).toBe('verified');
    expect(verified.body.verification.verdict).toBe('passed');

    const closed = await request(app).post(`/api/v1/issues/${issue.id}/close`).set(verifier.auth).send({});
    expect(closed.status).toBe(200);
    expect(closed.body.status).toBe('closed');
    expect(closed.body.closedAt).toBeTruthy();

    const detail = await request(app).get(`/api/v1/issues/${issue.id}`).set(DEV_AUTH);
    expect(detail.body.currentResolution.fixedChangesetId).toBe(changeset.id);
    expect(detail.body.verifications).toHaveLength(1);
    expect(detail.body.verifications[0].evidenceRefs).toEqual([{ type: 'test_run', id: run.id }]);
  });

  it('验证失败写结构化证据并回到 open', async () => {
    const { task, changeset } = await createTrustedChangeset();
    const issue = await createIssue({ links: [{ targetType: 'task', targetId: task.id }] });
    await request(app)
      .post(`/api/v1/issues/${issue.id}/resolve`)
      .set(DEV_AUTH)
      .send({ resolution: '试修', fixedChangesetId: changeset.id });
    const run = await createManualTestRun(task.id, changeset.id, verifier, 'failed');
    const failed = await request(app)
      .post(`/api/v1/issues/${issue.id}/verify`)
      .set(verifier.auth)
      .send({ passed: false, note: '仍复现', evidenceRefs: [{ type: 'test_run', id: run.id }] });
    expect(failed.status).toBe(200);
    expect(failed.body.status).toBe('open');
    expect(failed.body.verification.verdict).toBe('failed');
  });

  it('high/critical 不接受无 Runner Attestation 的人工复验', async () => {
    const { task, changeset } = await createTrustedChangeset();
    const issue = await createIssue({
      title: '高危问题',
      severity: 'high',
      links: [{ targetType: 'task', targetId: task.id }],
    });
    await request(app)
      .post(`/api/v1/issues/${issue.id}/resolve`)
      .set(DEV_AUTH)
      .send({ resolution: '高危修复', fixedChangesetId: changeset.id });
    const run = await createManualTestRun(task.id, changeset.id, verifier);
    const response = await request(app)
      .post(`/api/v1/issues/${issue.id}/verify`)
      .set(verifier.auth)
      .send({ passed: true, evidenceRefs: [{ type: 'test_run', id: run.id }] });
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({
      code: 'TRUSTED_EXECUTION_EVIDENCE_REQUIRED',
      details: {
        issueId: issue.id,
        resolutionId: expect.any(String),
        effectiveSeverity: 'high',
        requestedVerdict: 'passed',
        providedEvidenceRefs: [{ type: 'test_run', id: run.id }],
        requiredEvidence: {
          acceptedRefTypes: ['runner_attestation', 'ci_run', 'test_run'],
          trustStatus: 'verified',
          attestationStatus: 'verified',
          trustRevoked: false,
          resultStatus: 'passed',
          completedAfter: expect.any(String),
          changesetId: changeset.id,
        },
        nextActions: [
          expect.objectContaining({ action: 'ensure_ci_job', method: 'POST' }),
          expect.objectContaining({ action: 'claim_and_complete_runner_job', claimMethod: 'POST' }),
          expect.objectContaining({ action: 'retry_issue_verification', method: 'POST' }),
        ],
      },
    });
  });

  it('high/critical 在 api_key 隔离下允许同账户不同 Key 结合 Runner 证据复验', async () => {
    const { task, changeset } = await createTrustedChangeset();
    const issue = await createIssue({
      title: '账户级隔离',
      severity: 'high',
      links: [{ targetType: 'task', targetId: task.id }],
    });
    const resolved = await request(app)
      .post(`/api/v1/issues/${issue.id}/resolve`)
      .set(DEV_AUTH)
      .send({ resolution: '同账户修复', fixedChangesetId: changeset.id });
    expect(resolved.status).toBe(200);

    const alternateKey = await request(app)
      .post('/api/v1/api-keys')
      .set(DEV_AUTH)
      .send({
        name: `same-account-verifier-${crypto.randomUUID()}`,
        scopes: ['issue:update'],
        projectIds: [projectId],
        expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      });
    expect(alternateKey.status).toBe(201);
    const sameAccountActor: Actor = {
      accountId: ownerAccountId,
      auth: { Authorization: `Bearer ${alternateKey.body.rawKey}` },
    };
    const run = await createManualTestRun(task.id, changeset.id, sameAccountActor);
    const runnerEvidence = await createRunnerEvidence(task.id, changeset.id, 'runner_attestation');
    const verified = await request(app)
      .post(`/api/v1/issues/${issue.id}/verify`)
      .set(sameAccountActor.auth)
      .send({
        passed: true,
        evidenceRefs: [
          { type: 'test_run', id: run.id },
          runnerEvidence.ref,
        ],
      });
    expect(verified.status, JSON.stringify(verified.body)).toBe(200);
    expect(verified.body.status).toBe('verified');
  });

  it('high/critical 在 account 隔离下仍拒绝同账户不同 Key 复验', async () => {
    await getPool().query(`UPDATE projects SET review_isolation = 'account' WHERE id = $1`, [projectId]);
    try {
      const { task, changeset } = await createTrustedChangeset();
      const issue = await createIssue({
        title: '严格账户隔离',
        severity: 'high',
        links: [{ targetType: 'task', targetId: task.id }],
      });
      const resolved = await request(app)
        .post(`/api/v1/issues/${issue.id}/resolve`)
        .set(DEV_AUTH)
        .send({ resolution: '同账户修复', fixedChangesetId: changeset.id });
      expect(resolved.status).toBe(200);

      const alternateKey = await request(app)
        .post('/api/v1/api-keys')
        .set(DEV_AUTH)
        .send({
          name: `strict-account-verifier-${crypto.randomUUID()}`,
          scopes: ['issue:update'],
          projectIds: [projectId],
          expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        });
      expect(alternateKey.status).toBe(201);
      const sameAccountActor: Actor = {
        accountId: ownerAccountId,
        auth: { Authorization: `Bearer ${alternateKey.body.rawKey}` },
      };
      const run = await createManualTestRun(task.id, changeset.id, sameAccountActor);
      const runnerEvidence = await createRunnerEvidence(task.id, changeset.id, 'runner_attestation');
      const rejected = await request(app)
        .post(`/api/v1/issues/${issue.id}/verify`)
        .set(sameAccountActor.auth)
        .send({
          passed: true,
          evidenceRefs: [
            { type: 'test_run', id: run.id },
            runnerEvidence.ref,
          ],
        });
      expect(rejected.status, JSON.stringify(rejected.body)).toBe(403);
      expect(rejected.body.code).toBe('SELF_REVIEW_FORBIDDEN');
    } finally {
      await getPool().query(`UPDATE projects SET review_isolation = 'api_key' WHERE id = $1`, [projectId]);
    }
  });

  it('风险接受必须由项目管理员执行并填写理由', async () => {
    const issue = await createIssue({ title: '裁决关闭' });
    const missingReason = await request(app)
      .post(`/api/v1/issues/${issue.id}/close`)
      .set(DEV_AUTH)
      .send({ reason: 'wont_fix' });
    expect(missingReason.status).toBe(400);

    const unauthorized = await request(app)
      .post(`/api/v1/issues/${issue.id}/close`)
      .set(verifier.auth)
      .send({ reason: 'wont_fix', note: '收益太低' });
    expect(unauthorized.status).toBe(403);

    const closed = await request(app)
      .post(`/api/v1/issues/${issue.id}/close`)
      .set(DEV_AUTH)
      .send({ reason: 'wont_fix', note: '管理员接受剩余风险' });
    expect(closed.status).toBe(200);
    expect(closed.body.status).toBe('wont_fix');
    expect(closed.body.riskAcceptance.reason).toBe('管理员接受剩余风险');
  });

  it('修复、复验和风险接受记录均为 append-only', async () => {
    const { task, changeset } = await createTrustedChangeset();
    const issue = await createIssue({ links: [{ targetType: 'task', targetId: task.id }] });
    const resolved = await request(app)
      .post(`/api/v1/issues/${issue.id}/resolve`)
      .set(DEV_AUTH)
      .send({ resolution: '不可变修复', fixedChangesetId: changeset.id });
    expect(resolved.status).toBe(200);
    const run = await createManualTestRun(task.id, changeset.id, verifier);
    const verified = await request(app)
      .post(`/api/v1/issues/${issue.id}/verify`)
      .set(verifier.auth)
      .send({ passed: true, evidenceRefs: [{ type: 'test_run', id: run.id }] });
    expect(verified.status).toBe(200);

    await expect(
      getPool().query('UPDATE issue_resolutions SET resolution = $2 WHERE id = $1', [
        resolved.body.currentResolution.id,
        'tampered',
      ]),
    ).rejects.toThrow('issue_resolutions is append-only');
    await expect(
      getPool().query('DELETE FROM issue_verifications WHERE id = $1', [verified.body.verification.id]),
    ).rejects.toThrow('issue_verifications is append-only');
  });
});
