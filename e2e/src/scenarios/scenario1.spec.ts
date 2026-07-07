/** 场景 1：正常开发完成 —— 需求到任务完成的完整闭环（03_E2E_SCENARIOS §1）。 */
import { describe, it, expect } from 'vitest';
import {
  newProject, call, ok, createRequirement, approveRequirement, createFeature,
  createDesignDoc, approveDesignDoc, createContract, freezeContract,
  createTask, approveTask, claimAndStart, submitChangeset, createTestCase,
  submitTestRun, submitReview, timeline, timelineTypes,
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

    // 5-7. 设计文档 + API Contract + Data Contract
    const design = await createDesignDoc(ctx, [feature.id], '支付优惠券设计');
    const apiContract = await createContract(ctx, design.id, 'api', 'POST /pay', {
      method: 'POST', path: '/pay', request: { couponId: 'string' },
    });
    const dataContract = await createContract(ctx, design.id, 'data', 'orders 表新增 coupon_id', {
      table: 'orders', columns: [{ name: 'coupon_id', type: 'uuid' }],
    });
    await approveDesignDoc(ctx, design.id);

    // 8. 冻结 Contract
    const frozenApi = await freezeContract(ctx, apiContract.id);
    expect(frozenApi.status).toBe('frozen');
    const frozenData = await freezeContract(ctx, dataContract.id);
    expect(frozenData.status).toBe('frozen');

    // 9-10. 任务契约 → 评审 approved（ready）
    const task = await createTask(ctx, [feature.id], {
      title: '改造订单支付接口',
      requirementIds: [requirement.id],
      designDocIds: [design.id],
      contractLinks: [{ contractId: apiContract.id }, { contractId: dataContract.id }],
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

    // 14-15. 测试 Agent（第二账户）创建用例并提交 passed TestRun
    const testCase = await createTestCase(ctx, task.id);
    const run = await submitTestRun(ctx, task.id, {
      testCaseId: testCase.id, changesetId: cs.id, status: 'passed', actualResult: 'payAmount 已抵扣',
    });
    expect(run.status).toBe('passed');

    // 16. 评审 Agent 提交 ChangeSet approved Review
    const review = await submitReview(ctx, 'changeset', cs.id, 1, 'approved', '实现正确');
    expect(review.status).toBe('approved');

    // 17-18. complete task → done
    const done = ok(await call('POST', `/tasks/${task.id}/complete`, { actor: ctx.dev }), 200, '完成任务');
    expect(done.status).toBe('done');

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

    // 期望：画布任务/需求节点绿色
    const canvas = ok(
      await call('GET', `/canvas?projectId=${ctx.projectId}&requirementId=${requirement.id}`, { actor: ctx.dev }),
      200, '需求画布',
    );
    const taskNode = canvas.nodes.find((n: any) => n.entityId === task.id);
    expect(taskNode).toBeTruthy();
    expect(taskNode.aggregatedStatus).toBe('green');
    const reqNode = canvas.nodes.find((n: any) => n.entityId === requirement.id);
    expect(reqNode.aggregatedStatus).toBe('green');
  });
});
