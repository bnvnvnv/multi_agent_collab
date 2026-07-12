/** 场景 5：上下文过期（03_E2E_SCENARIOS §5）——Contract 变更后旧 ContextSnapshot 失效。 */
import { describe, it, expect } from 'vitest';
import {
  newProject, call, ok, createRequirement, approveRequirement, createFeature,
  approveFeatureStage, createDesignDoc, approveDesignDoc, freezeDesignDoc,
  createContract, freezeContract,
  createTask, approveTask, claimAndStart, changesetPayload,
} from '../api.js';

describe('场景 5：上下文过期', () => {
  it('Contract 变更使旧快照失效，refresh_context 也不能绕过未冻结的 Baseline', async () => {
    const ctx = await newProject('s5');
    const requirement = await createRequirement(ctx, '上下文过期需求');
    const feature = await createFeature(ctx, [requirement.id], '支付接口 couponId');
    await approveRequirement(ctx, requirement.id);
    await approveFeatureStage(ctx, feature.id, 'feature');
    const design = await createDesignDoc(ctx, [feature.id], '支付设计');
    const contract = await createContract(ctx, design.id, 'api', 'POST /pay', { method: 'POST', path: '/pay' });
    await approveDesignDoc(ctx, design.id);
    const frozenDesign = await freezeDesignDoc(ctx, design.id);
    const frozen = await freezeContract(ctx, contract.id);
    await approveFeatureStage(ctx, feature.id, 'design');

    // 1. Agent 领取任务并获取 ContextSnapshot
    const task = await createTask(ctx, [feature.id], {
      requirementIds: [requirement.id],
      designDocIds: [frozenDesign.id],
      contractLinks: [{ contractBaselineId: frozen.baseline.id }],
    });
    await approveTask(ctx, task.id);
    const { contextSnapshotId } = await claimAndStart(ctx, task.id);

    // 2. 管理员修改冻结契约：必须走 Change Request → analyze → accept（重新进入变更周期）
    // 2. 管理员修改冻结契约：不存在直接修改端点（404），冻结对象变更必须走 Change Request
    const direct = await call('PATCH', `/contracts/${contract.id}`, {
      actor: ctx.architect, body: { expectedVersion: 1, schemaJson: { method: 'POST', path: '/pay', v: 2 } },
    });
    expect([404, 405, 409]).toContain(direct.status); // 冻结契约不可直接修改
    const cr = ok(
      await call('POST', '/change-requests', {
        actor: ctx.dev,
        body: {
          projectId: ctx.projectId,
          title: '支付契约新增 couponId 校验',
          description: '冻结契约变更',
          reason: '需求变更',
          targets: [{ targetType: 'contract', targetId: contract.id }],
        },
      }),
      201, '创建 Change Request',
    );
    const analyzed = ok(await call('POST', `/change-requests/${cr.id}/analyze`, { actor: ctx.dev }), 200, '影响分析');
    expect(analyzed.impactAnalysis.affectedTasks.map((t: any) => t.id)).toContain(task.id);
    const accepted = ok(await call('POST', `/change-requests/${cr.id}/accept`, { actor: ctx.dev }), 200, '接受变更');
    expect(accepted.staleTaskIds).toContain(task.id);

    // 3. 变更先使 design 阶段批准失效；ChangeSet 在更靠前的阶段入口门被拒绝。
    const staleSubmit = await call('POST', `/tasks/${task.id}/changesets`, {
      actor: ctx.dev, body: changesetPayload(ctx, contextSnapshotId),
    });
    expect(staleSubmit.status).toBe(409);
    expect(staleSubmit.body.code).toBe('FEATURE_STAGE_GATE_BLOCKED');

    // 期望：任务显示需重新确认（context_stale）
    const staleTask = ok(await call('GET', `/tasks/${task.id}`, { actor: ctx.dev }));
    expect(staleTask.status).toBe('context_stale');
    expect(staleTask.previousStatus).toBe('in_progress');

    // 仅刷新 Context 不能绕过 Contract Baseline Gate：契约尚未重新评审/冻结，仍不得提交。
    const refreshed = ok(
      await call('POST', `/tasks/${task.id}/context/refresh`, { actor: ctx.dev, body: { note: '已确认新契约' } }),
      200, '刷新上下文',
    );
    expect(refreshed.status).toBe('in_progress');
    expect(refreshed.contextSnapshotId).toBeTruthy();
    expect(refreshed.contextSnapshotId).not.toBe(contextSnapshotId);
    const stillStale = await call('POST', `/tasks/${task.id}/changesets`, {
      actor: ctx.dev,
      body: changesetPayload(ctx, refreshed.contextSnapshotId),
    });
    expect(stillStale.status).toBe(409);
    expect(stillStale.body.code).toBe('FEATURE_STAGE_GATE_BLOCKED');
  });
});
