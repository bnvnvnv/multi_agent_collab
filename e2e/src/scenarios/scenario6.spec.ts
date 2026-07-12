/** 场景 6：影响范围冲突（03_E2E_SCENARIOS §6）——两个 active 任务修改同一 API。 */
import { describe, it, expect } from 'vitest';
import {
  newProject, call, ok, createRequirement, approveRequirement, createFeature,
  prepareMinimalFeatureDesign, createTask, approveTask, timeline, timelineTypes,
} from '../api.js';

describe('场景 6：影响范围冲突', () => {
  it('两个任务均声明 api:POST:/pay 且进入 active，系统检测冲突并可在画布冲突视图查看', async () => {
    const ctx = await newProject('s6');
    const requirement = await createRequirement(ctx, '冲突检测需求');
    const feature = await createFeature(ctx, [requirement.id], '支付接口');
    await approveRequirement(ctx, requirement.id);
    const design = await prepareMinimalFeatureDesign(ctx, feature.id, '冲突检测场景');

    // 1. 任务 A：影响 api:POST:/pay，approve → ready（active）
    const taskA = await createTask(ctx, [feature.id], {
      ...design.taskLinks,
      title: '任务A-改支付接口',
      impactAreas: [{ areaType: 'api', areaKey: 'POST:/pay', changeType: 'modify' }],
    });
    await approveTask(ctx, taskA.id);

    // 2-3. 任务 B：同一影响范围，approve → ready（两任务均 active）
    const taskB = await createTask(ctx, [feature.id], {
      ...design.taskLinks,
      title: '任务B-也改支付接口',
      impactAreas: [{ areaType: 'api', areaKey: 'POST:/pay', changeType: 'modify' }],
    });
    await approveTask(ctx, taskB.id);

    // 期望：系统检测到 same_api_modify 冲突（severity=high 相当于 warning/Issue 级提示）
    const conflicts = ok(
      await call('GET', `/graph/projects/${ctx.projectId}/conflicts?status=open`, { actor: ctx.dev }),
      200, '冲突列表',
    );
    const conflict = conflicts.items.find(
      (c: any) => c.conflictType === 'same_api_modify' && c.areaIdentifier === 'POST:/pay',
    );
    expect(conflict, '应检测到 same_api_modify 冲突').toBeTruthy();
    expect(conflict.taskIds.sort()).toEqual([taskA.id, taskB.id].sort());
    expect(conflict.severity).toBe('high');
    // 冲突视图附带双方任务摘要（供画布橙/红冲突边展示）
    expect(conflict.tasks.map((t: any) => t.id).sort()).toEqual([taskA.id, taskB.id].sort());

    // 期望：conflict.detected 进时间线（画布/任务可见 warning）
    const tl = timelineTypes(await timeline(ctx, { targetType: 'conflict' }));
    expect(tl).toContain('conflict.detected');
  });
});
