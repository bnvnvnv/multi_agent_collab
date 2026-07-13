/** 场景 1：正常开发完成 —— 需求到任务完成的完整闭环（03_E2E_SCENARIOS §1）。 */
import { describe, it, expect } from 'vitest';
import {
  newProject, call, ok, createRequirement, approveRequirement, createFeature,
  createDesignDoc, approveDesignDoc, freezeDesignDoc, createContract, freezeContract,
  createTask, approveTask, claimAndStart, submitChangeset, createTestCase,
  submitTestRun, submitReview, approveFeatureStage, claimTaskTestWork,
  completeWorkAssignment, completeTaskThroughAcceptance, timeline, timelineTypes,
} from '../api.js';

describe('场景 1：正常开发完成', () => {
  it('需求 → 契约 → 任务 → ChangeSet → 测试 → 评审 → done，画布节点绿色', async () => {
    // 1-2. 项目 + 仓库 order-service
    const ctx = await newProject('s1');

    // 3. 需求
    const requirement = await createRequirement(ctx, '订单支付支持优惠券抵扣');
    expect(requirement.version).toBe(1);
    await approveRequirement(ctx, requirement.id);

    // 4. 功能点
    const feature = await createFeature(ctx, [requirement.id], '支付接口支持 couponId');
    await approveFeatureStage(ctx, feature.id, 'feature');

    // 5-7. 设计文档 + API Contract + Data Contract
    const design = await createDesignDoc(ctx, [feature.id], '支付优惠券设计');
    const apiContract = await createContract(ctx, design.id, 'api', 'POST /pay', {
      method: 'POST', path: '/pay', request: { couponId: 'string' },
    });
    const dataContract = await createContract(ctx, design.id, 'data', 'orders 表新增 coupon_id', {
      table: 'orders', columns: [{ name: 'coupon_id', type: 'uuid' }],
    });
    await approveDesignDoc(ctx, design.id);
    const frozenDesign = await freezeDesignDoc(ctx, design.id);

    // 8. 冻结 Contract
    const frozenApi = await freezeContract(ctx, apiContract.id);
    expect(frozenApi.status).toBe('frozen');
    const frozenData = await freezeContract(ctx, dataContract.id);
    expect(frozenData.status).toBe('frozen');
    await approveFeatureStage(ctx, feature.id, 'design');

    // 9-10. 任务契约 → 评审 approved（ready）
    const task = await createTask(ctx, [feature.id], {
      title: '改造订单支付接口',
      requirementIds: [requirement.id],
      designDocIds: [frozenDesign.id],
      contractLinks: [
        { contractBaselineId: frozenApi.baseline.id },
        { contractBaselineId: frozenData.baseline.id },
      ],
    });
    const readyTask = await approveTask(ctx, task.id);
    expect(readyTask.status).toBe('ready');

    // 11. Agent 领取任务（生成租约 + ContextSnapshot）
    const { leaseId, contextSnapshotId } = await claimAndStart(ctx, task.id);
    expect(leaseId).toBeTruthy();
    expect(contextSnapshotId).toBeTruthy();

    // 12. Context Package：完整上下文 + contextSnapshotId
    const pkg = ok(await call('GET', `/agent/tasks/${task.id}/context-package`, { actor: ctx.dev }), 200, 'Context Package');
    expect(pkg.contextSnapshotId).toBeTruthy();
    expect(pkg.task.id).toBe(task.id);
    expect(pkg.requirements.map((r: any) => r.id)).toContain(requirement.id);
    expect(pkg.features.map((f: any) => f.id)).toContain(feature.id);
    expect(pkg.contracts.map((c: any) => c.id)).toEqual(expect.arrayContaining([apiContract.id, dataContract.id]));

    // 13. 提交 ChangeSet + commit
    const cs = await submitChangeset(ctx, task.id, contextSnapshotId);
    expect(cs.commits.length).toBeGreaterThan(0);
    expect(cs.gitVerification).toMatchObject({
      status: 'verified',
      headCommitSha: ctx.git.headCommitSha,
    });
    expect(cs.changedFiles).toEqual([ctx.git.changedFile]);

    // 14. 独立 Reviewer 先批准代码变更，再收口“编码实现”阶段。
    const review = await submitReview(ctx, cs.reviewRound.id, 'approved', '实现正确');
    expect(review.status).toBe('approved');
    await approveFeatureStage(ctx, feature.id, 'development');

    // 15-16. 测试 Agent 领取 Task 测试工作，提交用例/执行后显式完成回执。
    const testAssignment = await claimTaskTestWork(ctx, task.id);
    const testCase = await createTestCase(ctx, task.id);
    const run = await submitTestRun(ctx, task.id, {
      testCaseId: testCase.id, changesetId: cs.id, status: 'passed', actualResult: 'payAmount 已抵扣',
    });
    expect(run.status).toBe('passed');
    const testReceipt = await completeWorkAssignment(ctx.tester, testAssignment.claim.assignmentId);
    expect(testReceipt.status).toBe('completed');

    // 17-20. verification / acceptance 各自唯一阶段评审通过后，领取 task_complete 再完成并回执。
    const delivery = await completeTaskThroughAcceptance(ctx, feature.id, task.id);
    const done = delivery.task;
    expect(done.status).toBe('done');
    expect(delivery.claimed.item.extra.assignmentKind).toBe('task_complete');
    expect(delivery.receipt).toMatchObject({ status: 'completed', outcome: { status: 'done' } });

    // 19. 需求 done（或 progressing to done）
    const reqAfter = ok(await call('GET', `/requirements/${requirement.id}`, { actor: ctx.dev }));
    expect(['done', 'verifying']).toContain(reqAfter.status);

    // 期望：关键步骤都有 Timeline
    const tl = timelineTypes(await timeline(ctx));
    for (const evt of [
      'requirement.created', 'requirement.approved', 'feature.created', 'design.created',
      'contract.created', 'contract.frozen', 'task.created', 'task.approved', 'task.claimed',
      'task.started', 'changeset.submitted', 'test_run.passed', 'review.approved', 'task.completed',
    ]) {
      expect(tl, `缺少时间线事件 ${evt}`).toContain(evt);
    }

    // 单功能点严格为：需求与方案 -> 功能点 -> 编码 -> 测试 -> 验收。
    const canvas = ok(
      await call('GET', `/canvas?projectId=${ctx.projectId}&requirementId=${requirement.id}`, { actor: ctx.dev }),
      200, '需求画布',
    );
    const acceptanceNode = canvas.nodes.find(
      (n: any) => n.entityType === 'acceptance_phase' && n.entityId === feature.id,
    );
    expect(acceptanceNode).toBeTruthy();
    expect(acceptanceNode.aggregatedStatus).toBe('green');
    expect(acceptanceNode.workflow.detailTarget).toMatchObject({ entityType: 'feature', entityId: feature.id });
    expect(canvas.nodes.some((n: any) => n.entityType === 'task')).toBe(false);
    expect(canvas.nodes.some((n: any) => n.entityType === 'design_phase')).toBe(false);
    expect(canvas.nodes).toHaveLength(5);
    expect(canvas.edges.filter((e: any) => e.relationType === 'workflow_next')).toHaveLength(4);
    const reqNode = canvas.nodes.find(
      (n: any) => n.entityType === 'requirement' && n.entityId === requirement.id,
    );
    expect(reqNode.aggregatedStatus).toBe('green');
  });
});
