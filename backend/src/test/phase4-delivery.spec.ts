import crypto from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createTestApp, destroyTestApp, DEV_AUTH, seedIds } from './setup.js';
import {
  registerMember,
  approveFeatureStage,
  prepareInProgressTask,
  submitChangeset,
  createTestCase,
  submitReviewDecision,
  type Actor,
} from './helpers.js';
import { canonicalJson } from '../modules/runner/runner-jobs.js';
import { getPool } from '../database/db.js';

/**
 * Phase 4 贯穿链路（07 §6~§11）：
 * 领任务 → 提交 ChangeSet → 他人建测试用例 → test run failed → Issue 自动生成 → 任务 test_failed
 * → 重提 ChangeSet（旧的 superseded）→ resolve Issue → 独立 test run + verify + close → review approved
 * → complete 裁决通过 → 任务 done，feature/requirement 全链路推导到 done。
 */

let app: Express;
let projectId: string;
let reviewer: Actor;
let tester: Actor;

beforeAll(async () => {
  app = await createTestApp();
  projectId = (await seedIds()).projectId;
  reviewer = await registerMember(app, projectId, 'e2e-reviewer');
  tester = await registerMember(app, projectId, 'e2e-tester', 'tester');
});
afterAll(destroyTestApp);

async function getStatus(kind: 'requirements' | 'features' | 'tasks', id: string): Promise<string> {
  const res = await request(app).get(`/api/v1/${kind}/${id}`).set(DEV_AUTH);
  expect(res.status).toBe(200);
  return res.body.status;
}

async function resolveTaskConflicts(taskId: string) {
  const conflicts = await getPool().query(
    `SELECT id FROM conflicts WHERE status = 'open' AND task_ids @> ARRAY[$1::uuid] ORDER BY id`,
    [taskId],
  );
  for (const conflict of conflicts.rows) {
    const resolved = await request(app)
      .post(`/api/v1/conflicts/${conflict.id}/resolve`)
      .set(reviewer.auth)
      .send({ note: '完整验收前已完成影响范围协调' });
    expect(resolved.status).toBe(200);
  }
}

async function completeTrustedCi(): Promise<string> {
  const pair = crypto.generateKeyPairSync('ed25519');
  const keyId = `delivery-key-${crypto.randomUUID()}`;
  const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const registered = await request(app)
    .post(`/api/v1/projects/${projectId}/trusted-runners`)
    .set(DEV_AUTH)
    .send({
      name: `delivery-runner-${crypto.randomUUID()}`,
      capabilities: ['ci'],
      signingKey: {
        keyId,
        publicKeyPem: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
        expiresAt,
      },
      apiKey: { name: `delivery-runner-key-${crypto.randomUUID()}`, expiresAt },
    });
  expect(registered.status).toBe(201);
  const runnerAuth = { Authorization: `Bearer ${registered.body.apiKey.rawKey}` };
  const claimed = await request(app)
    .post('/api/v1/runner-jobs/claim')
    .set(runnerAuth)
    .send({ leaseSeconds: 300 });
  expect(claimed.status).toBe(200);
  const payload = {
    version: 1,
    jobId: claimed.body.id,
    nonce: claimed.body.nonce,
    specDigest: claimed.body.specDigest,
    commitSha: claimed.body.commitSha,
    environment: null,
    results: { exitCode: 0, checks: [{ name: 'delivery-e2e', status: 'passed' }] },
    artifactHashes: {
      report: `sha256:${crypto.createHash('sha256').update(claimed.body.id).digest('hex')}`,
    },
  };
  const completed = await request(app)
    .post(`/api/v1/runner-jobs/${claimed.body.id}/complete`)
    .set(runnerAuth)
    .send({
      keyId,
      payload,
      signature: crypto.sign(null, Buffer.from(canonicalJson(payload)), pair.privateKey).toString('base64'),
    });
  expect(completed.status).toBe(201);
  return completed.body.attestation.id as string;
}

describe('Phase 4 贯穿：失败恢复到 complete', () => {
  it('完整交付链路 happy path（含失败恢复）', async () => {
    // 1. 完整设计事实链→任务 ready→claim→start
    const prepared = await prepareInProgressTask(app, projectId, reviewer, 'e2e');
    const { requirement, feature, task, contextSnapshotId } = prepared;

    // 2. 提交 ChangeSet → 推导 code_reviewing
    const cs1 = await submitChangeset(app, task.id, contextSnapshotId);
    expect(cs1.taskStatus).toBe('code_reviewing');

    await submitReviewDecision(app, reviewer, cs1.reviewRound.id, 'approved', '首轮实现可进入测试');
    await approveFeatureStage(app, reviewer, feature.id, 'development');

    // 3. 他人创建 required 测试用例并执行 failed → Issue 自动生成，任务 test_failed
    const tc = await createTestCase(app, tester, task.id, { title: 'e2e-必测用例' });
    const failedRun = await request(app)
      .post(`/api/v1/tasks/${task.id}/test-runs`)
      .set(tester.auth)
      .send({ testCaseId: tc.id, changesetId: cs1.id, status: 'failed', failureReason: '支付回调 500' });
    expect(failedRun.status).toBe(201);
    expect(failedRun.body.taskStatus).toBe('test_failed');
    const issueId = failedRun.body.issueId as string;
    expect(issueId).toBeTruthy();
    // 上游联动：feature/requirement → problem
    expect(await getStatus('features', feature.id)).toBe('problem');
    expect(await getStatus('requirements', requirement.id)).toBe('problem');

    // 4. complete 被拒：逐项列出缺失条件
    const rejected = await request(app).post(`/api/v1/tasks/${task.id}/complete`).set(DEV_AUTH);
    expect(rejected.status).toBe(409);
    expect(rejected.body.code).toBe('INVALID_STATE');
    expect(rejected.body.details.missingConditions).toEqual(
      expect.arrayContaining(['required_tests_passed', 'critical_high_issues_closed']),
    );

    // 5. 修复 ChangeSet 开启可信 CI；test_failed 状态下持租约者可直接重提，旧的置 superseded
    const settings = await request(app)
      .patch(`/api/v1/projects/${projectId}/settings`)
      .set(DEV_AUTH)
      .send({ ciRequired: true });
    expect(settings.status).toBe(200);
    const cs2 = await submitChangeset(app, task.id, contextSnapshotId);
    expect(cs2.taskStatus).toBe('ci_running');
    const csList = await request(app).get(`/api/v1/tasks/${task.id}/changesets`).set(DEV_AUTH);
    expect(csList.body.total).toBe(2);
    const first = csList.body.items.find((c: { id: string }) => c.id === cs1.id);
    expect(first.status).toBe('superseded');

    // 6. Issue 修复闭环：声明绑定 verified ChangeSet，独立测试证据必须晚于修复声明
    const resolved = await request(app)
      .post(`/api/v1/issues/${issueId}/resolve`)
      .set(DEV_AUTH)
      .send({ resolution: '修复回调空指针，重提 ChangeSet', fixedChangesetId: cs2.id });
    expect(resolved.status).toBe(200);

    await submitReviewDecision(app, reviewer, cs2.reviewRound.id, 'approved', '修复实现评审通过');
    await approveFeatureStage(app, reviewer, feature.id, 'development');

    const passedRun = await request(app)
      .post(`/api/v1/tasks/${task.id}/test-runs`)
      .set(tester.auth)
      .send({ testCaseId: tc.id, changesetId: cs2.id, status: 'passed', actualResult: '支付成功' });
    expect(passedRun.status).toBe(201);
    expect(passedRun.body.taskStatus).toBe('ci_running');

    const manualVerification = await request(app)
      .post(`/api/v1/issues/${issueId}/verify`)
      .set(tester.auth)
      .send({
        passed: true,
        note: '独立复测通过',
        evidenceRefs: [{ type: 'test_run', id: passedRun.body.id }],
      });
    expect(manualVerification.status).toBe(409);
    expect(manualVerification.body).toMatchObject({
      code: 'TRUSTED_EXECUTION_EVIDENCE_REQUIRED',
      details: {
        issueId,
        effectiveSeverity: 'high',
        requiredEvidence: {
          trustStatus: 'verified',
          attestationStatus: 'verified',
          trustRevoked: false,
          changesetId: cs2.id,
        },
      },
    });

    const attestationId = await completeTrustedCi();
    const verified = await request(app)
      .post(`/api/v1/issues/${issueId}/verify`)
      .set(tester.auth)
      .send({
        passed: true,
        note: '可信 Runner 复测通过',
        evidenceRefs: [{ type: 'runner_attestation', id: attestationId }],
      });
    expect(verified.status).toBe(200);
    expect(verified.body.status).toBe('verified');
    const closed = await request(app)
      .post(`/api/v1/issues/${issueId}/close`)
      .set(tester.auth)
      .send({});
    expect(closed.status).toBe(200);
    expect(closed.body.status).toBe('closed');

    // 7. 测试阶段与完整验收阶段均形成当前有效的独立批准。
    await approveFeatureStage(app, reviewer, feature.id, 'verification');
    await resolveTaskConflicts(task.id);
    await approveFeatureStage(app, reviewer, feature.id, 'acceptance');
    expect(await getStatus('tasks', task.id)).toBe('passed');
    expect(await getStatus('features', feature.id)).toBe('verifying');
    expect(await getStatus('requirements', requirement.id)).toBe('verifying');

    // 8. complete 裁决通过 → done；feature/requirement 推导 done
    const completed = await request(app).post(`/api/v1/tasks/${task.id}/complete`).set(DEV_AUTH);
    expect(completed.status).toBe(200);
    expect(completed.body.status).toBe('done');
    expect(await getStatus('features', feature.id)).toBe('done');
    expect(await getStatus('requirements', requirement.id)).toBe('done');
  });
});
