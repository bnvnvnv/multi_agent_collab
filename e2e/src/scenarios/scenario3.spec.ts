/** 场景 3：评审打回后修复（03_E2E_SCENARIOS §3）。 */
import { describe, it, expect } from 'vitest';
import {
  newProject, call, ok, createRequirement, approveRequirement, createFeature,
  prepareMinimalFeatureDesign, createTask, approveTask, claimAndStart, submitChangeset,
  createTestCase, submitTestRun, submitReview, approveFeatureStage, claimTaskTestWork,
  completeWorkAssignment, completeTaskThroughAcceptance, enableTrustedCi,
  resolveIssue, runTrustedCi, verifyAndCloseIssue,
} from '../api.js';

describe('场景 3：评审打回后修复', () => {
  it('changes_requested → Issue + review_failed；新 ChangeSet + approved + 测试通过后 complete', async () => {
    const ctx = await newProject('s3');
    const requirement = await createRequirement(ctx, '优惠券抵扣-评审打回');
    const feature = await createFeature(ctx, [requirement.id], '支付接口 couponId');
    await approveRequirement(ctx, requirement.id);
    const design = await prepareMinimalFeatureDesign(ctx, feature.id, '评审打回场景');
    const task = await createTask(ctx, [feature.id], {
      requirementIds: [requirement.id],
      ...design.taskLinks,
    });
    await approveTask(ctx, task.id);
    const { contextSnapshotId } = await claimAndStart(ctx, task.id);

    // 1. 提交 ChangeSet
    const cs1 = await submitChangeset(ctx, task.id, contextSnapshotId);

    // 2. 评审 Agent 提交 changes_requested（期望：评审必须绑定 ChangeSet id/版本）
    const review = await submitReview(
      ctx,
      cs1.reviewRound.id,
      'changes_requested',
      '边界条件未处理：优惠券过期未校验',
    );
    expect(review.targetType).toBe('changeset');
    expect(review.targetId).toBe(cs1.id);
    expect(review.targetVersion).toBe(1);

    // 3. Issue 自动生成（打回原因可查看）
    const issues = ok(await call('GET', `/issues?projectId=${ctx.projectId}&status=open`, { actor: ctx.dev }));
    const reviewIssue = issues.items.find((i: any) => i.sourceType === 'review');
    expect(reviewIssue).toBeTruthy();
    expect(reviewIssue.description).toContain('优惠券过期未校验');

    // 4. 任务状态 review_failed
    const failedTask = ok(await call('GET', `/tasks/${task.id}`, { actor: ctx.dev }));
    expect(failedTask.status).toBe('review_failed');

    // 5. 开发 Agent 提交新 ChangeSet
    await enableTrustedCi(ctx);
    const cs2 = await submitChangeset(ctx, task.id, contextSnapshotId, { diffSummary: '补充优惠券过期校验' });
    await resolveIssue(ctx, reviewIssue.id, cs2.id);
    const trustedAttestationId = await runTrustedCi(ctx);

    // 6-7. 评审和 development 阶段通过后，测试 Agent 领取 Task 测试工作并提交证据。
    await submitReview(ctx, cs2.reviewRound.id, 'approved', '修复确认');
    await approveFeatureStage(ctx, feature.id, 'development');
    const testAssignment = await claimTaskTestWork(ctx, task.id);
    const testCase = await createTestCase(ctx, task.id);
    await submitTestRun(ctx, task.id, {
      testCaseId: testCase.id, changesetId: cs2.id, status: 'passed', actualResult: '校验生效',
    });
    await completeWorkAssignment(ctx.tester, testAssignment.claim.assignmentId);

    // 期望：任务完成前必须关闭高优先级 Issue
    const blocked = await call('POST', `/tasks/${task.id}/complete`, { actor: ctx.owner });
    expect(blocked.status).toBe(409);
    expect(blocked.body.details.missingConditions).toContain('critical_high_issues_closed');
    await verifyAndCloseIssue(ctx, reviewIssue.id, trustedAttestationId);

    // 8. verification / acceptance 评审后通过工作队列执行 task_complete 和回执。
    const delivery = await completeTaskThroughAcceptance(ctx, feature.id, task.id);
    const done = delivery.task;
    expect(done.status).toBe('done');
    expect(delivery.receipt.status).toBe('completed');
  });
});
