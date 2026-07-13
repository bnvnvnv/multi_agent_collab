/** 场景 8：多 Agent 并发领取与租约回收（03_E2E_SCENARIOS §8）。 */
import { describe, it, expect } from 'vitest';
import {
  newProject, call, ok, withDb, createRequirement, approveRequirement,
  createFeature, prepareMinimalFeatureDesign, createTask, approveTask,
  timeline,
} from '../api.js';

describe('场景 8：多 Agent 并发领取与租约回收', () => {
  it('并发 claim 一胜一 409；租约过期后任务回 ready、产生 task.lease_expired，B 可重新领取', async () => {
    const ctx = await newProject('s8');

    // 1. 创建 ready 任务
    const requirement = await createRequirement(ctx, '并发领取需求');
    await approveRequirement(ctx, requirement.id);
    const feature = await createFeature(ctx, [requirement.id], '并发领取功能点');
    const design = await prepareMinimalFeatureDesign(ctx, feature.id, '并发领取场景');
    const task = await createTask(ctx, [feature.id], {
      requirementIds: [requirement.id],
      ...design.taskLinks,
    });
    await approveTask(ctx, task.id);
    const agentA = ctx.dev;
    const agentB = ctx.collaborator;

    // 2-3. A、B 同时 claim：先到者成功，后到者 409 TASK_ALREADY_CLAIMED（leaseMinutes 取最小值 1）
    const [resA, resB] = await Promise.all([
      call('POST', `/tasks/${task.id}/claim`, { actor: agentA, body: { leaseMinutes: 1 } }),
      call('POST', `/tasks/${task.id}/claim`, { actor: agentB, body: { leaseMinutes: 1 } }),
    ]);
    const statuses = [resA.status, resB.status].sort();
    expect(statuses).toEqual([200, 409]);
    const winner = resA.status === 200 ? resA : resB;
    const loserRes = resA.status === 200 ? resB : resA;
    const loserActor = resA.status === 200 ? agentB : agentA;
    expect(loserRes.body.code).toBe('TASK_ALREADY_CLAIMED');
    const firstLeaseId = winner.body.leaseId as string;
    const firstSnapshotId = winner.body.contextSnapshotId as string;
    expect(firstLeaseId).toBeTruthy();

    // 期望：同一时刻只有一个有效租约，数据未被覆盖
    const claimed = ok(await call('GET', `/tasks/${task.id}`, { actor: ctx.dev }));
    expect(claimed.status).toBe('claimed');

    // 4-5. 持有者停止心跳，租约到期（直连 PG 时间快进：expires_at 置为过去）
    await withDb((db) =>
      db.query(`UPDATE task_leases SET expires_at = now() - interval '1 minute' WHERE id = $1`, [firstLeaseId]),
    );

    // 6. 系统回收：任务状态回 ready，产生 task.lease_expired 事件
    const afterExpire = ok(await call('GET', `/tasks/${task.id}`, { actor: ctx.dev }));
    expect(afterExpire.status).toBe('ready');
    expect(afterExpire.assigneeAccountId).toBeNull();
    const tl = await timeline(ctx, { targetType: 'task', targetId: task.id });
    const expiredEvent = tl.items.find((e: any) => e.eventType === 'task.lease_expired');
    expect(expiredEvent, '应有 task.lease_expired 时间线事件').toBeTruthy();
    expect(expiredEvent.payload.leaseId).toBe(firstLeaseId);

    // 7. B 再次 claim → 成功，生成新 lease 和新 ContextSnapshot
    const reclaim = ok(
      await call('POST', `/tasks/${task.id}/claim`, { actor: loserActor, body: { leaseMinutes: 30 } }),
      200, 'B 重新领取',
    );
    expect(reclaim.leaseId).toBeTruthy();
    expect(reclaim.leaseId).not.toBe(firstLeaseId);
    expect(reclaim.contextSnapshotId).not.toBe(firstSnapshotId);
    const reclaimed = ok(await call('GET', `/tasks/${task.id}`, { actor: loserActor }));
    expect(reclaimed.status).toBe('claimed');
    expect(reclaimed.assigneeAccountId).toBe(loserActor.accountId);
  });
});
