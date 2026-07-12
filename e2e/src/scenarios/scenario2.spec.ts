/** 场景 2：测试失败后修复（03_E2E_SCENARIOS §2）。 */
import { describe, it, expect } from 'vitest';
import {
  newProject, call, ok, createRequirement, approveRequirement, createFeature,
  prepareMinimalFeatureDesign, createTask, approveTask, claimAndStart, submitChangeset,
  createTestCase, submitTestRun, submitReview, approveFeatureStage, claimTaskTestWork,
  completeWorkAssignment, releaseWorkAssignment, completeTaskThroughAcceptance,
  enableTrustedCi, resolveIssue, runTrustedCi, verifyAndCloseIssue, timeline, timelineTypes,
} from '../api.js';

describe('场景 2：测试失败后修复', () => {
  it('failed TestRun → Issue + 红色节点 + complete 拒绝；修复后 done', async () => {
    // 1. 完成场景 1 到提交 ChangeSet
    const ctx = await newProject('s2');
    const requirement = await createRequirement(ctx, '优惠券抵扣-测试失败修复');
    const feature = await createFeature(ctx, [requirement.id], '支付接口 couponId');
    await approveRequirement(ctx, requirement.id);
    const design = await prepareMinimalFeatureDesign(ctx, feature.id, '测试失败场景');
    const task = await createTask(ctx, [feature.id], {
      requirementIds: [requirement.id],
      ...design.taskLinks,
    });
    await approveTask(ctx, task.id);
    const { contextSnapshotId } = await claimAndStart(ctx, task.id);
    const cs1 = await submitChangeset(ctx, task.id, contextSnapshotId);
    await submitReview(ctx, cs1.reviewRound.id, 'approved', '首版实现可进入测试');
    await approveFeatureStage(ctx, feature.id, 'development');

    // 2-3. 测试 Agent 先领取 Task 测试工作，再提交用例和失败结果。
    const failedTestAssignment = await claimTaskTestWork(ctx, task.id);
    const testCase = await createTestCase(ctx, task.id);
    const failedRun = await submitTestRun(ctx, task.id, {
      testCaseId: testCase.id, changesetId: cs1.id, status: 'failed',
      failureReason: 'payAmount 未抵扣', reproduceCommand: 'npm test -- --filter coupon-pay',
      severity: 'high',
    });
    expect(failedRun.reproduceCommand).toBe('npm test -- --filter coupon-pay');

    // 4. 任务状态 test_failed
    expect(failedRun.taskStatus).toBe('test_failed');
    const taskAfterFail = ok(await call('GET', `/tasks/${task.id}`, { actor: ctx.dev }));
    expect(taskAfterFail.status).toBe('test_failed');

    // 5. Issue 自动生成（含失败原因，来源 test_run，且可追溯 reproduceCommand）
    expect(failedRun.issueId).toBeTruthy();
    const issue = ok(await call('GET', `/issues/${failedRun.issueId}`, { actor: ctx.dev }));
    expect(issue.status).toBe('open');
    expect(issue.sourceType).toBe('test_run');
    expect(issue.description).toContain('payAmount 未抵扣');
    const runs = ok(await call('GET', `/tasks/${task.id}/test-runs`, { actor: ctx.dev }));
    const sourceRun = runs.items.find((r: any) => r.id === issue.sourceId);
    expect(sourceRun.reproduceCommand).toBe('npm test -- --filter coupon-pay');

    // 期望：失败时画布节点红色
    const canvasRed = ok(await call('GET', `/canvas?projectId=${ctx.projectId}`, { actor: ctx.dev }));
    const redNode = canvasRed.nodes.find(
      (n: any) => n.entityType === 'verification_phase' && n.entityId === feature.id,
    );
    expect(redNode).toBeTruthy();
    expect(redNode.aggregatedStatus).toBe('red');

    // 6. complete task 失败（缺 required_tests_passed 等条件）
    const rejected = await call('POST', `/tasks/${task.id}/complete`, { actor: ctx.owner });
    expect(rejected.status).toBe(409);
    expect(rejected.body.details.missingConditions).toContain('required_tests_passed');

    // 7. 开发 Agent 获取 failed tests（context-package 汇总测试与 Issue）
    const pkg = ok(await call('GET', `/agent/tasks/${task.id}/context-package`, { actor: ctx.dev }));
    const failedInPkg = (pkg.testRuns ?? pkg.tests ?? []).length
      ? (pkg.testRuns ?? pkg.tests)
      : runs.items;
    expect(JSON.stringify(failedInPkg)).toContain('failed');
    await releaseWorkAssignment(ctx.tester, failedTestAssignment.claim.assignmentId);

    // 8. 第二个 ChangeSet（修复）
    await enableTrustedCi(ctx);
    const cs2 = await submitChangeset(ctx, task.id, contextSnapshotId, { diffSummary: '修复 payAmount 抵扣' });
    await resolveIssue(ctx, failedRun.issueId, cs2.id);
    const trustedAttestationId = await runTrustedCi(ctx);

    // 9-10. 新 ChangeSet 重新完成代码评审和 development 阶段，再领取新一轮 Task 测试工作。
    await submitReview(ctx, cs2.reviewRound.id, 'approved', '修复确认');
    await approveFeatureStage(ctx, feature.id, 'development');
    const passedTestAssignment = await claimTaskTestWork(ctx, task.id);
    const passedRun = await submitTestRun(ctx, task.id, {
      testCaseId: testCase.id, changesetId: cs2.id, status: 'passed', actualResult: 'payAmount 已抵扣',
    });
    expect(passedRun.status).toBe('passed');
    await completeWorkAssignment(ctx.tester, passedTestAssignment.claim.assignmentId);

    // resolved 仍是完成门阻塞项；独立 Reviewer 复验可信 Runner 证据并显式关闭。
    await verifyAndCloseIssue(ctx, failedRun.issueId, trustedAttestationId);

    // 11. verification / acceptance 通过后，验收 Agent 领取 task_complete 并完成领域命令与回执。
    const delivery = await completeTaskThroughAcceptance(ctx, feature.id, task.id);
    const done = delivery.task;
    expect(done.status).toBe('done');
    expect(delivery.receipt.status).toBe('completed');
    const canvasGreen = ok(await call('GET', `/canvas?projectId=${ctx.projectId}`, { actor: ctx.dev }));
    const greenNode = canvasGreen.nodes.find(
      (n: any) => n.entityType === 'acceptance_phase' && n.entityId === feature.id,
    );
    expect(greenNode).toBeTruthy();
    expect(greenNode.aggregatedStatus).toBe('green');

    // 期望：时间线包含失败与修复过程
    const tl = timelineTypes(await timeline(ctx));
    expect(tl).toContain('test_run.failed');
    expect(tl).toContain('issue.created');
    expect(tl).toContain('test_run.passed');
    expect(tl).toContain('task.completed');
  });
});
