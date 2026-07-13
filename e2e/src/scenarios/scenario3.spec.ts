/** 场景 3：代码编写节点评审打回后由新 Agent 返工（03_E2E_SCENARIOS §3）。 */
import { describe, it, expect } from 'vitest';
import {
  newProject, call, ok, createRequirement, approveRequirement, createFeature,
  prepareMinimalFeatureDesign, createTask, approveTask, claimAndStart, submitChangeset,
  createTestCase, submitTestRun, submitWorkflowStage,
  decideSubmittedWorkflowStage, approveTaskDevelopment, claimTaskTestWork,
  approveClaimedTaskVerification, completeTaskThroughAcceptance,
} from '../api.js';

describe('场景 3：评审打回后修复', () => {
  it('代码编写 changes_requested 留在原节点；新 Agent 领取并提交新证据后通过', async () => {
    const ctx = await newProject('s3');
    const requirement = await createRequirement(ctx, '优惠券抵扣-评审打回');
    await approveRequirement(ctx, requirement.id);
    const feature = await createFeature(ctx, [requirement.id], '支付接口 couponId');
    const design = await prepareMinimalFeatureDesign(ctx, feature.id, '评审打回场景');
    const task = await createTask(ctx, [feature.id], {
      requirementIds: [requirement.id],
      ...design.taskLinks,
    });
    await approveTask(ctx, task.id);
    const firstClaim = await claimAndStart(ctx, task.id);

    const changeset1 = await submitChangeset(ctx, task.id, firstClaim.contextSnapshotId);
    const firstDevelopment = await submitWorkflowStage(ctx, task.id, 'development', ctx.dev);
    const rejected = await decideSubmittedWorkflowStage(
      ctx,
      firstDevelopment,
      'changes_requested',
      '边界条件未处理：优惠券过期未校验',
    );
    expect(rejected.decision).toMatchObject({
      targetType: 'task',
      targetId: task.id,
      targetStage: 'development',
      status: 'changes_requested',
    });

    const issues = ok(await call('GET', `/tasks/${task.id}/issues`, { actor: ctx.dev }));
    const reviewIssue = issues.items.find(
      (issue: any) => issue.sourceType === 'review' && issue.relationType === 'stage:development',
    );
    expect(reviewIssue).toBeTruthy();
    expect(reviewIssue.description).toContain('优惠券过期未校验');

    const returnedTask = ok(await call('GET', `/tasks/${task.id}`, { actor: ctx.dev }));
    expect(returnedTask).toMatchObject({
      status: 'ready',
      assigneeAccountId: null,
      assigneeAgentId: null,
    });
    const canvasRejected = ok(
      await call('GET', `/canvas?projectId=${ctx.projectId}&requirementId=${requirement.id}`, { actor: ctx.dev }),
    );
    const developmentNode = canvasRejected.nodes.find(
      (node: any) => node.entityType === 'task' && node.entityId === task.id,
    );
    expect(developmentNode.workflow.review.latestStatus).toBe('changes_requested');

    // 打回没有派生返工节点；另一开发 Agent 领取同一 Task，得到全新的 ContextSnapshot。
    const secondClaim = await claimAndStart(ctx, task.id, ctx.collaborator);
    expect(secondClaim.contextSnapshotId).not.toBe(firstClaim.contextSnapshotId);
    const changeset2 = await submitChangeset(
      ctx,
      task.id,
      secondClaim.contextSnapshotId,
      { diffSummary: '补充优惠券过期校验' },
      ctx.collaborator,
    );
    await approveTaskDevelopment(ctx, task.id, ctx.collaborator);

    const closedIssue = ok(await call('GET', `/issues/${reviewIssue.id}`, { actor: ctx.dev }));
    expect(closedIssue.status).toBe('closed');

    const testAssignment = await claimTaskTestWork(ctx, task.id);
    const testCase = await createTestCase(ctx, task.id, { title: '过期优惠券校验' });
    await submitTestRun(ctx, task.id, {
      testCaseId: testCase.id,
      changesetId: changeset2.id,
      status: 'passed',
      actualResult: '校验生效',
    });
    await approveClaimedTaskVerification(ctx, task.id, testAssignment);

    const delivery = await completeTaskThroughAcceptance(ctx, task.id);
    expect(delivery.task.status).toBe('done');

    const finalCanvas = ok(
      await call('GET', `/canvas?projectId=${ctx.projectId}&requirementId=${requirement.id}`, { actor: ctx.dev }),
    );
    expect(finalCanvas.nodes).toHaveLength(6);
    expect(finalCanvas.nodes.filter(
      (node: any) => node.entityType === 'task' && node.entityId === task.id,
    )).toHaveLength(1);
  });
});
