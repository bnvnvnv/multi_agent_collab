import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createTestApp, destroyTestApp, DEV_AUTH, seedIds } from '../../test/setup.js';
import {
  registerMember,
  createRequirement,
  approveRequirement,
  createFeature,
  createTask,
  approveTask,
  type Actor,
} from '../../test/helpers.js';

let app: Express;
let projectId: string;
let reviewer: Actor;

beforeAll(async () => {
  app = await createTestApp();
  projectId = (await seedIds()).projectId;
  reviewer = await registerMember(app, projectId, 'cf-reviewer');
});
afterAll(destroyTestApp);

async function preparedFeatureId(title: string) {
  const requirement = await createRequirement(app, projectId, `${title}-需求`);
  const feature = await createFeature(app, projectId, [requirement.id], `${title}-功能点`);
  await approveRequirement(app, reviewer, requirement.id);
  return feature.id as string;
}

async function listConflicts(status = 'open') {
  const res = await request(app)
    .get(`/api/v1/graph/projects/${projectId}/conflicts`)
    .query({ status, pageSize: 100 })
    .set(DEV_AUTH);
  expect(res.status).toBe(200);
  return res.body.items as Array<{
    conflictType: string; areaType: string; areaIdentifier: string;
    taskIds: string[]; severity: string; tasks: Array<{ id: string; title: string; status: string }>;
  }>;
}

describe('冲突检测：impact_areas 重叠', () => {
  it('两任务同 API 重叠 → same_api_modify(high)，含双方任务摘要；重复检测不重复建', async () => {
    const featureId = await preparedFeatureId('cf-api');
    const areaKey = 'POST:/api/conflict/pay';
    const taskA = await createTask(app, projectId, [featureId], {
      title: 'cf-api-任务A',
      impactAreas: [{ areaType: 'api', areaKey, changeType: 'modify' }],
    });
    await approveTask(app, reviewer, taskA.id); // ready → 活跃
    const taskB = await createTask(app, projectId, [featureId], {
      title: 'cf-api-任务B',
      impactAreas: [{ areaType: 'api', areaKey, changeType: 'modify' }],
    });

    const conflicts = (await listConflicts()).filter(
      (c) => c.conflictType === 'same_api_modify' && c.taskIds.includes(taskB.id),
    );
    expect(conflicts.length).toBe(1);
    expect(conflicts[0].severity).toBe('high');
    expect(conflicts[0].areaIdentifier).toBe(areaKey);
    expect(conflicts[0].taskIds.sort()).toEqual([taskA.id, taskB.id].sort());
    expect(conflicts[0].tasks.map((t) => t.title).sort()).toEqual(['cf-api-任务A', 'cf-api-任务B']);

    // PATCH 任务 B（再次触发检测）→ 同一对任务同一范围仍只有一条 open
    const patch = await request(app)
      .patch(`/api/v1/tasks/${taskB.id}`)
      .set(DEV_AUTH)
      .send({ expectedVersion: 1, summary: '触发重检' });
    expect(patch.status).toBe(200);
    const again = (await listConflicts()).filter(
      (c) => c.conflictType === 'same_api_modify' && c.taskIds.includes(taskB.id),
    );
    expect(again.length).toBe(1);
  });

  it('path 前缀重叠 → broad_path_overlap；table create+create → migration_conflict(critical)', async () => {
    const featureId = await preparedFeatureId('cf-mix');
    const taskA = await createTask(app, projectId, [featureId], {
      title: 'cf-mix-任务A',
      impactAreas: [
        { areaType: 'path', areaKey: 'src/payment/*', changeType: 'modify' },
        { areaType: 'table', areaKey: 'order_payment', changeType: 'create' },
      ],
    });
    await approveTask(app, reviewer, taskA.id);
    const taskB = await createTask(app, projectId, [featureId], {
      title: 'cf-mix-任务B',
      impactAreas: [
        { areaType: 'path', areaKey: 'src/payment/service/*', changeType: 'modify' },
        { areaType: 'table', areaKey: 'order_payment', changeType: 'create' },
      ],
    });

    const items = await listConflicts();
    const pathConflict = items.filter(
      (c) => c.conflictType === 'broad_path_overlap' && c.taskIds.includes(taskB.id),
    );
    expect(pathConflict.length).toBe(1);
    const migration = items.filter(
      (c) => c.conflictType === 'migration_conflict' && c.taskIds.includes(taskB.id),
    );
    expect(migration.length).toBe(1);
    expect(migration[0].severity).toBe('critical');
  });

  it('change_type=read 双方只读 → 不判冲突；非活跃任务（draft 对 draft）→ 不判冲突', async () => {
    const featureId = await preparedFeatureId('cf-skip');
    const areaKey = 'coupon_readonly';
    const taskA = await createTask(app, projectId, [featureId], {
      title: 'cf-skip-任务A',
      impactAreas: [{ areaType: 'table', areaKey, changeType: 'read' }],
    });
    await approveTask(app, reviewer, taskA.id);
    const taskB = await createTask(app, projectId, [featureId], {
      title: 'cf-skip-任务B',
      impactAreas: [{ areaType: 'table', areaKey, changeType: 'read' }],
    });
    const readConflicts = (await listConflicts()).filter((c) => c.taskIds.includes(taskB.id));
    expect(readConflicts.length).toBe(0);

    // 双 draft：先建 C（draft），再建 D 同 API → C 非活跃不判
    const areaKey2 = 'POST:/api/conflict/draft-only';
    const taskC = await createTask(app, projectId, [featureId], {
      title: 'cf-skip-任务C',
      impactAreas: [{ areaType: 'api', areaKey: areaKey2, changeType: 'modify' }],
    });
    const taskD = await createTask(app, projectId, [featureId], {
      title: 'cf-skip-任务D',
      impactAreas: [{ areaType: 'api', areaKey: areaKey2, changeType: 'modify' }],
    });
    const draftConflicts = (await listConflicts()).filter(
      (c) => c.taskIds.includes(taskC.id) || c.taskIds.includes(taskD.id),
    );
    expect(draftConflicts.length).toBe(0);
  });
});
