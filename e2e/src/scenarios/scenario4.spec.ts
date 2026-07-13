/** 场景 4：版本冲突（03_E2E_SCENARIOS §4）——乐观锁保护数据不被覆盖。 */
import { describe, it, expect } from 'vitest';
import {
  newProject, call, ok, createRequirement, approveRequirement, createFeature,
  prepareMinimalFeatureDesign, createTask,
} from '../api.js';

describe('场景 4：版本冲突', () => {
  it('两个 Agent 基于同一版本更新：后写者收到 VERSION_CONFLICT，数据未被覆盖', async () => {
    const ctx = await newProject('s4');
    const requirement = await createRequirement(ctx, '版本冲突需求');
    await approveRequirement(ctx, requirement.id);
    const feature = await createFeature(ctx, [requirement.id], '版本冲突功能点');
    const design = await prepareMinimalFeatureDesign(ctx, feature.id, '版本冲突场景');
    const task = await createTask(ctx, [feature.id], design.taskLinks);

    // 1-2. Agent A / Agent B 各自获取 task v1
    const forA = ok(await call('GET', `/tasks/${task.id}`, { actor: ctx.dev }));
    const forB = ok(await call('GET', `/tasks/${task.id}`, { actor: ctx.collaborator }));
    expect(forA.version).toBe(1);
    expect(forB.version).toBe(1);

    // 3. Agent A 用 v1 更新成功 → v2
    const updatedByA = ok(
      await call('PATCH', `/tasks/${task.id}`, {
        actor: ctx.dev,
        body: { expectedVersion: forA.version, title: 'A 修改后的任务标题' },
      }),
      200, 'A 更新任务',
    );
    expect(updatedByA.version).toBe(2);

    // 4. Agent B 仍用 v1 更新 → 409 VERSION_CONFLICT
    const conflict = await call('PATCH', `/tasks/${task.id}`, {
      actor: ctx.collaborator,
      body: { expectedVersion: forB.version, title: 'B 试图覆盖的标题' },
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe('VERSION_CONFLICT');
    expect(conflict.body.details).toMatchObject({ expected: 1, actual: 2 });

    // 期望：数据未被覆盖
    const finalTask = ok(await call('GET', `/tasks/${task.id}`, { actor: ctx.dev }));
    expect(finalTask.title).toBe('A 修改后的任务标题');
    expect(finalTask.version).toBe(2);
  });
});
