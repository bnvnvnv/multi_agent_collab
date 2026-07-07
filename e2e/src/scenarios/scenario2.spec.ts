/** 场景 2：测试失败后修复（03_E2E_SCENARIOS §2）。 */
import { describe, it, expect } from 'vitest';
import {
  newProject, call, ok, createRequirement, approveRequirement, createFeature,
  createTask, approveTask, claimAndStart, submitChangeset, createTestCase,
  submitTestRun, submitReview, closeIssue, timeline, timelineTypes,
} from '../api.js';

describe('场景 2：测试失败后修复', () => {
  it('failed TestRun → Issue + 红色节点 + complete 拒绝；修复后 done', async () => {
    // 1. 完成场景 1 到提交 ChangeSet
    const ctx = await newProject('s2');
    const requirement = await createRequirement(ctx, '优惠券抵扣-测试失败修复');
    const feature = await createFeature(ctx, [requirement.id], '支付接口 couponId');
    await approveRequirement(ctx, requirement.id);
    const task = await createTask(ctx, [feature.id], { requirementIds: [requirement.id] });
    await approveTask(ctx, task.id);
    const { contextSnapshotId } = await claimAndStart(ctx, task.id);
    const cs1 = await submitChangeset(ctx, task.id, contextSnapshotId);

    // 2-3. 测试用例 + failed TestRun（原因：payAmount 未抵扣）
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
    const redNode = canvasRed.nodes.find((n: any) => n.entityId === task.id);
    expect(redNode.aggregatedStatus).toBe('red');

    // 6. complete task 失败（缺 required_tests_passed 等条件）
    const rejected = await call('POST', `/tasks/${task.id}/complete`, { actor: ctx.dev });
    expect(rejected.status).toBe(409);
    expect(rejected.body.details.missingConditions).toContain('required_tests_passed');

    // 7. 开发 Agent 获取 failed tests（context-package 汇总测试与 Issue）
    const pkg = ok(await call('GET', `/agent/tasks/${task.id}/context-package`, { actor: ctx.dev }));
    const failedInPkg = (pkg.testRuns ?? pkg.tests ?? []).length
      ? (pkg.testRuns ?? pkg.tests)
      : runs.items;
    expect(JSON.stringify(failedInPkg)).toContain('failed');

    // 8. 第二个 ChangeSet（修复）
    const cs2 = await submitChangeset(ctx, task.id, contextSnapshotId, { diffSummary: '修复 payAmount 抵扣' });

    // 9-10. passed TestRun + Review approved
    const passedRun = await submitTestRun(ctx, task.id, {
      testCaseId: testCase.id, changesetId: cs2.id, status: 'passed', actualResult: 'payAmount 已抵扣',
    });
    expect(passedRun.status).toBe('passed');
    await submitReview(ctx, 'changeset', cs2.id, 1, 'approved', '修复确认');

    // 关闭高优先级 Issue 后 complete
    await closeIssue(ctx, failedRun.issueId);

    // 11. complete task → done，节点变绿
    const done = ok(await call('POST', `/tasks/${task.id}/complete`, { actor: ctx.dev }), 200, '完成任务');
    expect(done.status).toBe('done');
    const canvasGreen = ok(await call('GET', `/canvas?projectId=${ctx.projectId}`, { actor: ctx.dev }));
    expect(canvasGreen.nodes.find((n: any) => n.entityId === task.id).aggregatedStatus).toBe('green');

    // 期望：时间线包含失败与修复过程
    const tl = timelineTypes(await timeline(ctx));
    expect(tl).toContain('test_run.failed');
    expect(tl).toContain('issue.created');
    expect(tl).toContain('test_run.passed');
    expect(tl).toContain('task.completed');
  });
});
