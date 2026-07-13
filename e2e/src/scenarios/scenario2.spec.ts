/** 场景 2：测试失败后修复（03_E2E_SCENARIOS §2）。 */
import { describe, it, expect } from 'vitest';
import {
  newProject, call, ok, createRequirement, approveRequirement, createFeature,
  prepareMinimalFeatureDesign, createTask, approveTask, claimAndStart, submitChangeset,
  createTestCase, submitTestRun, approveTaskDevelopment, claimTaskTestWork,
  approveClaimedTaskVerification, releaseWorkAssignment, completeTaskThroughAcceptance,
  enableTrustedCi, resolveIssue, runTrustedCi, verifyAndCloseIssue, timeline, timelineTypes,
} from '../api.js';

describe('场景 2：测试失败后修复', () => {
  it('failed TestRun 留在原测试节点；开发重新领取新快照并修复后完成', async () => {
    const ctx = await newProject('s2');
    const requirement = await createRequirement(ctx, '优惠券抵扣-测试失败修复');
    await approveRequirement(ctx, requirement.id);
    const feature = await createFeature(ctx, [requirement.id], '支付接口 couponId');
    const design = await prepareMinimalFeatureDesign(ctx, feature.id, '测试失败场景');
    const task = await createTask(ctx, [feature.id], {
      requirementIds: [requirement.id],
      ...design.taskLinks,
    });
    await approveTask(ctx, task.id);
    const firstClaim = await claimAndStart(ctx, task.id);
    const changeset1 = await submitChangeset(ctx, task.id, firstClaim.contextSnapshotId);
    await approveTaskDevelopment(ctx, task.id);

    const failedTestAssignment = await claimTaskTestWork(ctx, task.id);
    const testCase = await createTestCase(ctx, task.id);
    const failedRun = await submitTestRun(ctx, task.id, {
      testCaseId: testCase.id,
      changesetId: changeset1.id,
      status: 'failed',
      failureReason: 'payAmount 未抵扣',
      reproduceCommand: 'npm test -- --filter coupon-pay',
      severity: 'high',
    });
    expect(failedRun.taskStatus).toBe('test_failed');
    expect(failedRun.reproduceCommand).toBe('npm test -- --filter coupon-pay');
    expect((await call('GET', `/tasks/${task.id}`, { actor: ctx.dev })).body.status).toBe('test_failed');

    const issue = ok(await call('GET', `/issues/${failedRun.issueId}`, { actor: ctx.dev }));
    expect(issue).toMatchObject({ status: 'open', sourceType: 'test_run' });
    expect(issue.description).toContain('payAmount 未抵扣');
    const runs = ok(await call('GET', `/tasks/${task.id}/test-runs`, { actor: ctx.dev }));
    expect(runs.items.find((run: any) => run.id === issue.sourceId).reproduceCommand)
      .toBe('npm test -- --filter coupon-pay');

    const canvasRed = ok(await call('GET', `/canvas?projectId=${ctx.projectId}`, { actor: ctx.dev }));
    const redNode = canvasRed.nodes.find(
      (node: any) => node.entityType === 'verification_phase' && node.entityId === task.id,
    );
    expect(redNode).toBeTruthy();
    expect(redNode.aggregatedStatus).toBe('red');

    const prematureVerification = await call(
      'POST',
      `/tasks/${task.id}/stages/verification/submit-review`,
      { actor: ctx.tester },
    );
    expect(prematureVerification.status).toBe(409);
    expect(prematureVerification.body.code).toBe('WORKFLOW_STAGE_EVIDENCE_INCOMPLETE');

    const pkg = ok(await call('GET', `/agent/tasks/${task.id}/context-package`, { actor: ctx.dev }));
    expect(JSON.stringify(pkg.testRuns ?? pkg.tests ?? runs.items)).toContain('failed');
    await releaseWorkAssignment(ctx.tester, failedTestAssignment.claim.assignmentId);

    // 失败后的开发返工必须重新领取 Task，不能复用首轮 ContextSnapshot。
    await enableTrustedCi(ctx);
    const secondClaim = await claimAndStart(ctx, task.id);
    expect(secondClaim.contextSnapshotId).not.toBe(firstClaim.contextSnapshotId);
    const changeset2 = await submitChangeset(
      ctx,
      task.id,
      secondClaim.contextSnapshotId,
      { diffSummary: '修复 payAmount 抵扣' },
    );
    await resolveIssue(ctx, failedRun.issueId, changeset2.id);
    const trustedAttestationId = await runTrustedCi(ctx);
    await approveTaskDevelopment(ctx, task.id);

    const passedTestAssignment = await claimTaskTestWork(ctx, task.id);
    const passedRun = await submitTestRun(ctx, task.id, {
      testCaseId: testCase.id,
      changesetId: changeset2.id,
      status: 'passed',
      actualResult: 'payAmount 已抵扣',
    });
    expect(passedRun.status).toBe('passed');
    await approveClaimedTaskVerification(ctx, task.id, passedTestAssignment);

    await verifyAndCloseIssue(ctx, failedRun.issueId, trustedAttestationId);
    const delivery = await completeTaskThroughAcceptance(ctx, task.id);
    expect(delivery.task.status).toBe('done');

    const canvasGreen = ok(await call('GET', `/canvas?projectId=${ctx.projectId}`, { actor: ctx.dev }));
    const greenNode = canvasGreen.nodes.find(
      (node: any) => node.entityType === 'acceptance_phase' && node.entityId === task.id,
    );
    expect(greenNode).toBeTruthy();
    expect(greenNode.aggregatedStatus).toBe('green');

    const events = timelineTypes(await timeline(ctx));
    expect(events).toContain('test_run.failed');
    expect(events).toContain('issue.created');
    expect(events).toContain('test_run.passed');
    expect(events).toContain('task.completed');
  });
});
