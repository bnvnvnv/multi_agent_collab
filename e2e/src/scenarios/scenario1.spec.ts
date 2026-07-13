/** 场景 1：正常开发完成 —— 六阶段需求到任务完成闭环（03_E2E_SCENARIOS §1）。 */
import { describe, it, expect } from 'vitest';
import {
  newProject, call, ok, createRequirement, approveRequirement, createFeature,
  createDesignDoc, approveDesignDoc, freezeDesignDoc, createContract, freezeContract,
  approveRequirementStage, createTask, approveTask, claimAndStart, submitChangeset,
  createTestCase, submitTestRun, approveTaskDevelopment,
  claimTaskTestWork, approveClaimedTaskVerification, completeTaskThroughAcceptance,
  timeline, timelineTypes,
} from '../api.js';

describe('场景 1：正常开发完成', () => {
  it('需求分析 → 需求设计 → 任务拆分 → 代码编写 → 测试 → 验收 → done', async () => {
    const ctx = await newProject('s1');

    const requirement = await createRequirement(ctx, '订单支付支持优惠券抵扣');
    expect(requirement.version).toBe(1);
    const initialCanvas = ok(
      await call('GET', `/canvas?projectId=${ctx.projectId}&requirementId=${requirement.id}`, { actor: ctx.dev }),
      200,
      '初始需求画布',
    );
    expect(initialCanvas.nodes).toHaveLength(1);
    expect(initialCanvas.nodes[0]).toMatchObject({
      entityType: 'requirement_analysis_phase',
      entityId: requirement.id,
    });

    await approveRequirement(ctx, requirement.id);

    // Feature 是需求设计阶段的版本化产物，不是主画布节点。
    const feature = await createFeature(ctx, [requirement.id], '支付接口支持 couponId');
    const design = await createDesignDoc(ctx, [feature.id], '支付优惠券设计');
    const apiContract = await createContract(ctx, design.id, 'api', 'POST /pay', {
      method: 'POST', path: '/pay', request: { couponId: 'string' },
    });
    const dataContract = await createContract(ctx, design.id, 'data', 'orders 表新增 coupon_id', {
      table: 'orders', columns: [{ name: 'coupon_id', type: 'uuid' }],
    });
    await approveDesignDoc(ctx, design.id);
    const frozenDesign = await freezeDesignDoc(ctx, design.id);
    const frozenApi = await freezeContract(ctx, apiContract.id);
    const frozenData = await freezeContract(ctx, dataContract.id);
    expect(frozenApi.status).toBe('frozen');
    expect(frozenData.status).toBe('frozen');
    await approveRequirementStage(ctx, requirement.id, 'design');

    const task = await createTask(ctx, [feature.id], {
      title: '改造订单支付接口',
      requirementIds: [requirement.id],
      designDocIds: [frozenDesign.id],
      contractLinks: [
        { contractBaselineId: frozenApi.baseline.id },
        { contractBaselineId: frozenData.baseline.id },
      ],
    });
    expect(task.status).toBe('draft');
    const beforeSplitApproval = ok(
      await call('GET', `/canvas?projectId=${ctx.projectId}&requirementId=${requirement.id}`, { actor: ctx.dev }),
      200,
      '拆分待评审画布',
    );
    expect(beforeSplitApproval.nodes).toHaveLength(3);
    expect(new Set(beforeSplitApproval.nodes.map((node: any) => node.entityType))).toEqual(new Set([
      'requirement_analysis_phase', 'requirement_design_phase', 'task_split_phase',
    ]));

    const readyTask = await approveTask(ctx, task.id);
    expect(readyTask.status).toBe('ready');
    const { leaseId, contextSnapshotId } = await claimAndStart(ctx, task.id);
    expect(leaseId).toBeTruthy();

    const pkg = ok(
      await call('GET', `/agent/tasks/${task.id}/context-package`, { actor: ctx.dev }),
      200,
      'Context Package',
    );
    expect(pkg.contextSnapshotId).toBe(contextSnapshotId);
    expect(pkg.task.id).toBe(task.id);
    expect(pkg.requirements.map((item: any) => item.id)).toContain(requirement.id);
    expect(pkg.features.map((item: any) => item.id)).toContain(feature.id);
    expect(pkg.contracts.map((item: any) => item.id)).toEqual(
      expect.arrayContaining([apiContract.id, dataContract.id]),
    );

    const changeset = await submitChangeset(ctx, task.id, contextSnapshotId);
    expect(changeset.commits.length).toBeGreaterThan(0);
    expect(changeset.gitVerification).toMatchObject({
      status: 'verified',
      headCommitSha: ctx.git.headCommitSha,
    });
    expect(changeset.changedFiles).toEqual([ctx.git.changedFile]);
    await approveTaskDevelopment(ctx, task.id);

    // 一个测试节点聚合多个 TestCase，而不是每条用例派生节点。
    const testAssignment = await claimTaskTestWork(ctx, task.id);
    const testCases = await Promise.all([
      createTestCase(ctx, task.id, { title: '优惠券支付成功' }),
      createTestCase(ctx, task.id, {
        title: '过期优惠券被拒绝',
        steps: ['创建过期优惠券', '带 couponId 发起支付'],
        expectedResult: '返回优惠券过期错误',
      }),
    ]);
    for (const testCase of testCases) {
      const run = await submitTestRun(ctx, task.id, {
        testCaseId: testCase.id,
        changesetId: changeset.id,
        status: 'passed',
        actualResult: `${testCase.title} 通过`,
      });
      expect(run.status).toBe('passed');
    }
    await approveClaimedTaskVerification(ctx, task.id, testAssignment);

    const delivery = await completeTaskThroughAcceptance(ctx, task.id);
    expect(delivery.task.status).toBe('done');
    expect(delivery.claimed.item.extra.assignmentKind).toBe('task_acceptance');

    const reqAfter = ok(await call('GET', `/requirements/${requirement.id}`, { actor: ctx.dev }));
    expect(reqAfter.status).toBe('done');

    const events = timelineTypes(await timeline(ctx));
    for (const eventType of [
      'requirement.created', 'requirement.approved', 'feature.created', 'design.created',
      'contract.created', 'contract.frozen', 'task.created', 'task.approved', 'task.claimed',
      'task.started', 'changeset.submitted', 'test_run.passed', 'review.approved', 'task.completed',
    ]) {
      expect(events, `缺少时间线事件 ${eventType}`).toContain(eventType);
    }

    const canvas = ok(
      await call('GET', `/canvas?projectId=${ctx.projectId}&requirementId=${requirement.id}`, { actor: ctx.dev }),
      200,
      '完成态需求画布',
    );
    expect(canvas.nodes).toHaveLength(6); // 3 + 3N, N=1
    expect(canvas.edges.filter((edge: any) => edge.relationType === 'workflow_next')).toHaveLength(5);
    expect(canvas.nodes.some((node: any) => node.entityType === 'feature')).toBe(false);
    expect(canvas.nodes.some((node: any) => node.entityType === 'test_case')).toBe(false);
    for (const entityType of ['task', 'verification_phase', 'acceptance_phase']) {
      expect(canvas.nodes).toContainEqual(expect.objectContaining({ entityType, entityId: task.id }));
    }
    const testNode = canvas.nodes.find(
      (node: any) => node.entityType === 'verification_phase' && node.entityId === task.id,
    );
    expect(testNode.workflow.metrics).toContainEqual(
      expect.objectContaining({ key: 'testCases', value: 2 }),
    );
    const acceptanceNode = canvas.nodes.find(
      (node: any) => node.entityType === 'acceptance_phase' && node.entityId === task.id,
    );
    expect(acceptanceNode.aggregatedStatus).toBe('green');
    expect(acceptanceNode.workflow.detailTarget).toMatchObject({ entityType: 'task', entityId: task.id });

    const nodeId = (entityType: string, entityId: string) => canvas.nodes.find(
      (node: any) => node.entityType === entityType && node.entityId === entityId,
    )?.id;
    for (const [sourceType, sourceId, targetType, targetId] of [
      ['requirement_analysis_phase', requirement.id, 'requirement_design_phase', requirement.id],
      ['requirement_design_phase', requirement.id, 'task_split_phase', requirement.id],
      ['task_split_phase', requirement.id, 'task', task.id],
      ['task', task.id, 'verification_phase', task.id],
      ['verification_phase', task.id, 'acceptance_phase', task.id],
    ]) {
      expect(canvas.edges).toContainEqual(expect.objectContaining({
        sourceNodeId: nodeId(sourceType, sourceId),
        targetNodeId: nodeId(targetType, targetId),
        relationType: 'workflow_next',
      }));
    }
  });
});
