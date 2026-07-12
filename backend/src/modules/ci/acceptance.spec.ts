import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createTestApp, destroyTestApp, DEV_AUTH, seedIds } from '../../test/setup.js';
import { getPool } from '../../database/db.js';
import {
  registerMember,
  approveFeatureStage,
  prepareFeatureDesignApproved,
  freezeContract,
  createTask,
  approveTask,
  submitChangeset,
  submitReviewDecision,
  type Actor,
} from '../../test/helpers.js';

let app: Express;
let projectId: string;
let reviewer: Actor;
let tester: Actor;

beforeAll(async () => {
  app = await createTestApp();
  projectId = (await seedIds()).projectId;
  reviewer = await registerMember(app, projectId, 'ma-reviewer');
  tester = await registerMember(app, projectId, 'ma-tester', 'tester');
});
afterAll(destroyTestApp);

/** 全要素 api 契约（machineVerifiable）+ 冻结 + 锁定该契约的 in_progress 任务。 */
async function preparedMachineTask(title: string) {
  const prepared = await prepareFeatureDesignApproved(app, projectId, reviewer, title);
  const contract = await request(app).post('/api/v1/contracts').set(DEV_AUTH).send({
    projectId,
    designDocId: prepared.design.id,
    contractType: 'api',
    name: `${title}-契约`,
    schemaJson: {
      method: 'POST',
      path: '/api/orders/{orderId}/pay',
      requestSchema: { type: 'object', required: ['couponId'] },
      responseSchema: { type: 'object', required: ['status'] },
    },
  });
  expect(contract.status).toBe(201);
  const frozen = await freezeContract(app, reviewer, contract.body.id);
  // 新增机器契约会使上一轮设计阶段快照过期，必须基于完整冻结事实重新评审。
  await approveFeatureStage(app, prepared.designStageReviewer, prepared.feature.id, 'design');
  const task = await createTask(app, projectId, [prepared.feature.id], {
    title: `${title}-任务`,
    requirementIds: [prepared.requirement.id],
    designDocIds: [prepared.design.id],
    contractLinks: [{ contractBaselineId: frozen.baseline.id, relationType: 'implements' }],
  });
  await approveTask(app, reviewer, task.id);
  const claimed = await request(app).post(`/api/v1/tasks/${task.id}/claim`).set(DEV_AUTH).send({});
  expect(claimed.status).toBe(200);
  const started = await request(app).post(`/api/v1/tasks/${task.id}/start`).set(DEV_AUTH);
  expect(started.status).toBe(200);
  const contextSnapshotId = claimed.body.contextSnapshotId as string;
  const changeset = await submitChangeset(app, task.id, contextSnapshotId);
  await submitReviewDecision(app, reviewer, changeset.reviewRound.id, 'approved');
  await approveFeatureStage(app, reviewer, prepared.feature.id, 'development');
  return { ...prepared, task, contract: contract.body, changeset, contextSnapshotId };
}

const specFor = (contractId: string) => ({
  calls: [
    {
      contractId,
      input: { pathParams: { orderId: '$orderId' }, body: { couponId: 'c-1' } },
      expect: { status: 200, bodyAssert: [{ path: '$.status', equals: 'paid' }] },
    },
  ],
});

describe('机器验收（10_MACHINE_ACCEPTANCE）', () => {
  it('freeze 标记 machineVerifiable；executionSpec 引用未锁定契约 → 400（A5 防任意调用）', async () => {
    const { task, contract } = await preparedMachineTask('ma-spec');
    const mv = await getPool().query(`SELECT machine_verifiable FROM contracts WHERE id = $1`, [contract.id]);
    expect(mv.rows[0].machine_verifiable).toBe(true);

    const bad = await request(app).post(`/api/v1/tasks/${task.id}/test-cases`).set(DEV_AUTH).send({
      title: 'ma-spec 非法用例', steps: ['调用支付'], expectedResult: 'paid',
      executionSpec: specFor('00000000-0000-4000-8000-000000000000'),
    });
    expect(bad.status).toBe(400);
    expect(bad.body.details.illegalContractIds.length).toBe(1);

    const ok = await request(app).post(`/api/v1/tasks/${task.id}/test-cases`).set(DEV_AUTH).send({
      title: 'ma-spec 用例', steps: ['调用支付'], expectedResult: 'paid',
      executionSpec: specFor(contract.id),
    });
    expect(ok.status).toBe(201);
    expect(ok.body.executionSpec.calls.length).toBe(1);
  });

  it('机器验收门：普通凭证提交 machineEvidence 仍是 legacy_untrusted，不能放行', async () => {
    const cfg = await request(app)
      .post(`/api/v1/projects/${projectId}/ci-config`)
      .set(DEV_AUTH)
      .send({ machineAcceptanceRequired: true });
    expect(cfg.status).toBe(200);
    expect(cfg.body.machineAcceptanceRequired).toBe(true);
    expect(cfg.body.ciRequired).toBe(false); // 两门独立配置

    const { task, contract, changeset: cs } = await preparedMachineTask('ma-gate');
    const tc = await request(app).post(`/api/v1/tasks/${task.id}/test-cases`).set(tester.auth).send({
      title: 'ma-gate 必测', steps: ['调用支付'], expectedResult: 'paid',
      executionSpec: specFor(contract.id),
    });
    expect(tc.status).toBe(201);

    // 人工声明 passed（无机器证据）：required_tests_passed 满足，但机器验收门拦下
    const declared = await request(app)
      .post(`/api/v1/tasks/${task.id}/test-runs`)
      .set(tester.auth)
      .send({ testCaseId: tc.body.id, changesetId: cs.id, status: 'passed', actualResult: '人工声明' });
    expect(declared.status).toBe(201);
    const gated = await request(app).post(`/api/v1/tasks/${task.id}/complete`).set(DEV_AUTH);
    expect(gated.status).toBe(409);
    expect(gated.body.details.missingConditions).toContain('machine_acceptance_passed');

    // 执行 commit 不属于该 ChangeSet → 409（环境版本脱锚防线）
    const mismatch = await request(app)
      .post(`/api/v1/tasks/${task.id}/test-runs`)
      .set(tester.auth)
      .send({
        testCaseId: tc.body.id, changesetId: cs.id, status: 'passed',
        executedCommitSha: 'deadbeef-not-here', machineEvidence: { calls: [] },
      });
    expect(mismatch.status).toBe(409);
    expect(mismatch.body.code).toBe('EXECUTION_COMMIT_MISMATCH');

    // 即使普通凭证同时提供 commit 与 machineEvidence，也不能伪装成可信 Runner。
    const machine = await request(app)
      .post(`/api/v1/tasks/${task.id}/test-runs`)
      .set(tester.auth)
      .send({
        testCaseId: tc.body.id, changesetId: cs.id, status: 'passed',
        executedCommitSha: cs.commits[0].sha,
        machineEvidence: { calls: [{ status: 200, body: { status: 'paid' } }] },
        environment: 'acceptance-runner',
      });
    expect(machine.status).toBe(201);
    expect(machine.body.executedCommitSha).toBe(cs.commits[0].sha);
    expect(machine.body.trustStatus).toBe('legacy_untrusted');

    const stillGated = await request(app).post(`/api/v1/tasks/${task.id}/complete`).set(DEV_AUTH);
    expect(stillGated.status).toBe(409);
    expect(stillGated.body.details.missingConditions).toContain('machine_acceptance_passed');
  });

  it('acceptance/pending 兼容视图：普通 machineEvidence 不会把可信 Job 标成完成', async () => {
    const { task, contract, changeset: cs } = await preparedMachineTask('ma-queue');
    const tc = await request(app).post(`/api/v1/tasks/${task.id}/test-cases`).set(tester.auth).send({
      title: 'ma-queue 必测', steps: ['调用支付'], expectedResult: 'paid',
      executionSpec: specFor(contract.id),
    });
    const pending = await request(app).get('/api/v1/acceptance/pending').query({ projectId }).set(tester.auth);
    expect(pending.status).toBe(200);
    const job = pending.body.items.find((j: { taskId: string }) => j.taskId === task.id);
    expect(job).toBeTruthy();
    expect(job.changesetId).toBe(cs.id);
    expect(job.commitShas).toContain(cs.commits[0].sha);
    expect(job.machineCases.some((c: { testCaseId: string }) => c.testCaseId === tc.body.id)).toBe(true);

    const machine = await request(app)
      .post(`/api/v1/tasks/${task.id}/test-runs`)
      .set(tester.auth)
      .send({
        testCaseId: tc.body.id, changesetId: cs.id, status: 'passed',
        executedCommitSha: cs.commits[0].sha, machineEvidence: { calls: [] },
      });
    expect(machine.status).toBe(201);
    const after = await request(app).get('/api/v1/acceptance/pending').query({ projectId }).set(tester.auth);
    expect(after.body.items.some((j: { taskId: string }) => j.taskId === task.id)).toBe(true);
  });
});
