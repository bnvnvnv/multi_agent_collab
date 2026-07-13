import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createTestApp, destroyTestApp, DEV_AUTH, seedIds } from '../../test/setup.js';
import { getPool } from '../../database/db.js';
import {
  registerMember,
  prepareFeatureDesignApproved,
  createTask,
  approveTask,
  submitReviewDecision,
  taskPayload,
  type Actor,
} from '../../test/helpers.js';
import { assertTransition, RESTORE_PREVIOUS } from '../../common/state-machine.js';

let app: Express;
let projectId: string;
let reviewer: Actor;
let collaborator: Actor;

beforeAll(async () => {
  app = await createTestApp();
  projectId = (await seedIds()).projectId;
  reviewer = await registerMember(app, projectId, 'task-reviewer');
  collaborator = await registerMember(app, projectId, 'task-collaborator', 'developer');
});
afterAll(destroyTestApp);

/** 准备到"设计已通过 + 契约已冻结"的功能点，返回创建任务所需的上下文。 */
async function preparedFeature(title: string) {
  const prepared = await prepareFeatureDesignApproved(app, projectId, reviewer, title);
  return {
    ...prepared,
    contractBaseline: prepared.frozenContract.baseline,
    contractBaselineId: prepared.frozenContract.baseline.id as string,
  };
}

async function getStatus(kind: 'requirements' | 'features' | 'tasks', id: string): Promise<string> {
  const res = await request(app).get(`/api/v1/${kind}/${id}`).set(DEV_AUTH);
  expect(res.status).toBe(200);
  return res.body.status;
}

describe('任务：全链路 happy path', () => {
  it('功能点工作项分页在相同创建时间下保持稳定且不重复', async () => {
    const { feature } = await preparedFeature('稳定分页');
    const tasks = await Promise.all([
      createTask(app, projectId, [feature.id], { title: '分页工作项 A' }),
      createTask(app, projectId, [feature.id], { title: '分页工作项 B' }),
      createTask(app, projectId, [feature.id], { title: '分页工作项 C' }),
    ]);
    await getPool().query(
      `UPDATE tasks SET created_at = '2026-07-13T00:00:00.000Z' WHERE id = ANY($1::uuid[])`,
      [tasks.map((task) => task.id)],
    );

    const first = await request(app)
      .get('/api/v1/tasks')
      .query({ projectId, featureId: feature.id, page: 1, pageSize: 2 })
      .set(DEV_AUTH);
    const second = await request(app)
      .get('/api/v1/tasks')
      .query({ projectId, featureId: feature.id, page: 2, pageSize: 2 })
      .set(DEV_AUTH);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    expect(first.body.total).toBe(3);
    expect([...first.body.items, ...second.body.items].map((task: { id: string }) => task.id)).toEqual(
      tasks.map((task) => task.id).sort((left, right) => right.localeCompare(left)),
    );
  });

  it('详情返回完整任务契约关系与不可变 Contract Baseline 元数据', async () => {
    const { requirement, feature, design, contract, contractBaseline } = await preparedFeature('详情');
    const upstream = await createTask(app, projectId, [feature.id], { title: '详情-上游任务' });
    const task = await createTask(app, projectId, [feature.id], {
      title: '详情-目标任务',
      requirementIds: [requirement.id],
      designDocIds: [design.id],
      contractLinks: [{ contractBaselineId: contractBaseline.id, relationType: 'implements' }],
      impactAreas: [
        {
          areaType: 'api',
          areaKey: 'POST:/api/task-detail',
          changeType: 'create',
          description: '新增任务详情接口投影',
        },
      ],
      dependencies: [
        {
          dependsOnTaskId: upstream.id,
          dependencyType: 'prefers',
          description: '优先复用上游实现',
        },
      ],
    });

    const detail = await request(app).get(`/api/v1/tasks/${task.id}`).set(DEV_AUTH);
    expect(detail.status).toBe(200);
    expect(detail.body.featureIds).toEqual([feature.id]);
    expect(detail.body.requirementIds).toEqual([requirement.id]);
    expect(detail.body.designDocIds).toEqual([design.id]);
    expect(detail.body.contractLinks).toEqual([
      {
        contractId: contract.id,
        contractBaselineId: contractBaseline.id,
        contractVersionId: contractBaseline.contractVersionId,
        revisionNumber: 1,
        baselineNumber: contractBaseline.baselineNumber,
        relationType: 'implements',
        name: contract.name,
        contractType: contract.contractType,
        contractStatus: 'frozen',
        contentHash: contractBaseline.contentHash,
        status: contractBaseline.status,
        frozenAt: contractBaseline.frozenAt,
      },
    ]);
    expect(detail.body.impactAreas).toEqual([
      {
        id: expect.any(String),
        areaType: 'api',
        areaKey: 'POST:/api/task-detail',
        changeType: 'create',
        description: '新增任务详情接口投影',
      },
      {
        id: expect.any(String),
        areaType: 'path',
        areaKey: 'src/**',
        changeType: 'modify',
        description: null,
      },
    ]);
    expect(detail.body.dependencies).toEqual([
      {
        id: expect.any(String),
        dependsOnTaskId: upstream.id,
        dependencyType: 'prefers',
        description: '优先复用上游实现',
      },
    ]);
  });

  it('需求→功能点→设计→契约 freeze→任务→submit→approve→claim→start，上游状态随之推导', async () => {
    const { requirement, feature, design, contractBaselineId } = await preparedFeature('主链路');

    const task = await createTask(app, projectId, [feature.id], {
      requirementIds: [requirement.id],
      designDocIds: [design.id],
      contractLinks: [{ contractBaselineId }],
    });
    expect(task.status).toBe('draft');
    // 设计已通过且开始建任务 → task_splitting；需求 → ready_for_dev
    expect(await getStatus('features', feature.id)).toBe('task_splitting');
    expect(await getStatus('requirements', requirement.id)).toBe('ready_for_dev');

    // impact_areas / task_dependencies 已落库
    const areas = await getPool().query(`SELECT * FROM impact_areas WHERE task_id = $1`, [task.id]);
    expect(areas.rows.length).toBe(2);
    const versions = await getPool().query(`SELECT version FROM task_versions WHERE task_id = $1`, [task.id]);
    expect(versions.rows.map((v) => v.version)).toEqual([1]);

    const ready = await approveTask(app, reviewer, task.id);
    expect(ready.status).toBe('ready');

    const claimed = await request(app).post(`/api/v1/tasks/${task.id}/claim`).set(DEV_AUTH).send({ leaseMinutes: 30 });
    expect(claimed.status).toBe(200);
    expect(claimed.body.task.status).toBe('claimed');
    expect(claimed.body.leaseId).toBeTruthy();
    expect(claimed.body.contextSnapshotId).toBeTruthy();

    const started = await request(app).post(`/api/v1/tasks/${task.id}/start`).set(DEV_AUTH);
    expect(started.status).toBe(200);
    expect(started.body.status).toBe('in_progress');

    // 上游推导：开发中
    expect(await getStatus('features', feature.id)).toBe('developing');
    expect(await getStatus('requirements', requirement.id)).toBe('developing');
  });
});

describe('任务：状态机与租约约束', () => {
  it('draft 直接 claim → 409 INVALID_STATE；乐观锁冲突 → 409 VERSION_CONFLICT', async () => {
    const { feature } = await preparedFeature('约束');
    const invalidPath = await request(app)
      .post('/api/v1/tasks')
      .set(DEV_AUTH)
      .send(taskPayload(projectId, [feature.id], {
        title: '非法 path scope',
        impactAreas: [{ areaType: 'path', areaKey: 'src/*/*', changeType: 'modify' }],
      }));
    expect(invalidPath.status).toBe(400);
    expect(invalidPath.body.code).toBe('VALIDATION_ERROR');

    const apiOnlyPayload = taskPayload(projectId, [feature.id], { title: 'API-only 任务' });
    const apiOnly = await request(app)
      .post('/api/v1/tasks')
      .set(DEV_AUTH)
      .send({
        ...apiOnlyPayload,
        impactAreas: [{ areaType: 'api', areaKey: 'POST:/api/task/api-only', changeType: 'create' }],
      });
    expect(apiOnly.status).toBe(201);
    const gatedReview = await request(app)
      .post(`/api/v1/tasks/${apiOnly.body.id}/submit-review`)
      .set(DEV_AUTH);
    expect(gatedReview.status).toBe(400);
    expect(gatedReview.body.details.missing).toContain('writable_path_scope_present');
    const supplemented = await request(app)
      .patch(`/api/v1/tasks/${apiOnly.body.id}`)
      .set(DEV_AUTH)
      .send({
        expectedVersion: 1,
        impactAreas: [
          { areaType: 'api', areaKey: 'POST:/api/task/api-only', changeType: 'create' },
          { areaType: 'path', areaKey: 'src/task/api-only/**', changeType: 'modify' },
        ],
      });
    expect(supplemented.status).toBe(200);
    expect(supplemented.body.version).toBe(2);
    const submittedReview = await request(app)
      .post(`/api/v1/tasks/${apiOnly.body.id}/submit-review`)
      .set(DEV_AUTH);
    expect(submittedReview.status).toBe(200);

    const task = await createTask(app, projectId, [feature.id]);

    const claim = await request(app).post(`/api/v1/tasks/${task.id}/claim`).set(DEV_AUTH);
    expect(claim.status).toBe(409);
    expect(claim.body.code).toBe('INVALID_STATE');
    expect(claim.body.details.allowedCommands).toContain('submit_review');

    const ok = await request(app)
      .patch(`/api/v1/tasks/${task.id}`)
      .set(DEV_AUTH)
      .send({ expectedVersion: 1, summary: '补充边界' });
    expect(ok.status).toBe(200);
    expect(ok.body.version).toBe(2);
    const stale = await request(app)
      .patch(`/api/v1/tasks/${task.id}`)
      .set(DEV_AUTH)
      .send({ expectedVersion: 1, summary: '并发写' });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('VERSION_CONFLICT');
  });

  it('任务 ReviewRound 自评审 → 403；他人评审通过 → ready', async () => {
    const { feature } = await preparedFeature('自评审');
    const task = await createTask(app, projectId, [feature.id]);
    const submitted = await request(app).post(`/api/v1/tasks/${task.id}/submit-review`).set(DEV_AUTH);
    const self = await request(app)
      .post('/api/v1/reviews')
      .set(DEV_AUTH)
      .send({ reviewRoundId: submitted.body.reviewRound.id, status: 'approved' });
    expect(self.status).toBe(403);
    expect(self.body.code).toBe('SELF_REVIEW_FORBIDDEN');
    const other = await submitReviewDecision(app, reviewer, submitted.body.reviewRound.id);
    expect(other.reviewRound.status).toBe('approved');
    const ready = await request(app).get(`/api/v1/tasks/${task.id}`).set(DEV_AUTH);
    expect(ready.body.status).toBe('ready');
  });

  it('二次 claim → 409 TASK_ALREADY_CLAIMED；release 后可重新 claim', async () => {
    const { feature } = await preparedFeature('并发领取');
    const task = await createTask(app, projectId, [feature.id]);
    await approveTask(app, reviewer, task.id);

    const first = await request(app).post(`/api/v1/tasks/${task.id}/claim`).set(DEV_AUTH);
    expect(first.status).toBe(200);
    const second = await request(app).post(`/api/v1/tasks/${task.id}/claim`).set(reviewer.auth);
    expect(second.status).toBe(409);
    expect(second.body.code).toBe('TASK_ALREADY_CLAIMED');

    // 非持有者不能 start / release
    const stolenStart = await request(app).post(`/api/v1/tasks/${task.id}/start`).set(reviewer.auth);
    expect(stolenStart.status).toBe(403);
    const stolenRelease = await request(app).post(`/api/v1/tasks/${task.id}/release`).set(reviewer.auth);
    expect(stolenRelease.status).toBe(403);

    const released = await request(app).post(`/api/v1/tasks/${task.id}/release`).set(DEV_AUTH).send({ reason: '换人' });
    expect(released.status).toBe(200);
    expect(released.body.status).toBe('ready');
    expect(released.body.assigneeAccountId).toBeNull();

    const reclaimed = await request(app).post(`/api/v1/tasks/${task.id}/claim`).set(collaborator.auth);
    expect(reclaimed.status).toBe(200);
    expect(reclaimed.body.task.assigneeAccountId).toBe(collaborator.accountId);
  });

  it('依赖任务未 done 时 claim 被拒（INVALID_STATE），依赖 done 后可领取', async () => {
    const { feature } = await preparedFeature('依赖');
    const upstream = await createTask(app, projectId, [feature.id], { title: '上游任务' });
    const downstream = await createTask(app, projectId, [feature.id], {
      title: '下游任务',
      dependencies: [{ dependsOnTaskId: upstream.id, dependencyType: 'blocks' }],
    });
    await approveTask(app, reviewer, downstream.id);

    const rejected = await request(app).post(`/api/v1/tasks/${downstream.id}/claim`).set(DEV_AUTH);
    expect(rejected.status).toBe(409);
    expect(rejected.body.code).toBe('INVALID_STATE');
    expect(rejected.body.details.missingConditions).toContain('hard_dependencies_done');
    const dependencyCheck = rejected.body.details.checks.find(
      (check: { code: string }) => check.code === 'hard_dependencies_done',
    );
    expect(dependencyCheck.details.blockingTasks[0].taskId).toBe(upstream.id);

    // 上游完成后（Phase 3 无 complete 端点，直接置 done）可领取
    await getPool().query(`UPDATE tasks SET status = 'done' WHERE id = $1`, [upstream.id]);
    const ok = await request(app).post(`/api/v1/tasks/${downstream.id}/claim`).set(DEV_AUTH);
    expect(ok.status).toBe(200);
  });

  it('POST /tasks/{id}/dependencies：新增、重复 409、自依赖 400', async () => {
    const { feature } = await preparedFeature('加依赖');
    const a = await createTask(app, projectId, [feature.id], { title: '任务A' });
    const b = await createTask(app, projectId, [feature.id], { title: '任务B' });

    const added = await request(app)
      .post(`/api/v1/tasks/${a.id}/dependencies`)
      .set(DEV_AUTH)
      .send({ dependsOnTaskId: b.id, dependencyType: 'data_flow' });
    expect(added.status).toBe(201);
    expect(added.body.dependsOnTaskId).toBe(b.id);

    const dup = await request(app)
      .post(`/api/v1/tasks/${a.id}/dependencies`)
      .set(DEV_AUTH)
      .send({ dependsOnTaskId: b.id, dependencyType: 'data_flow' });
    expect(dup.status).toBe(409);

    const self = await request(app)
      .post(`/api/v1/tasks/${a.id}/dependencies`)
      .set(DEV_AUTH)
      .send({ dependsOnTaskId: a.id, dependencyType: 'blocks' });
    expect(self.status).toBe(400);
  });

  it('租约心跳续期；过期后心跳/start 返回 LEASE_EXPIRED', async () => {
    const { feature } = await preparedFeature('租约');
    const task = await createTask(app, projectId, [feature.id]);
    await approveTask(app, reviewer, task.id);
    const claimed = await request(app).post(`/api/v1/tasks/${task.id}/claim`).set(DEV_AUTH);
    expect(claimed.status).toBe(200);

    const beat = await request(app).post(`/api/v1/tasks/${task.id}/lease/heartbeat`).set(DEV_AUTH);
    expect(beat.status).toBe(200);
    expect(beat.body.leaseId).toBe(claimed.body.leaseId);

    // 非持有者心跳 → 403
    const stolen = await request(app).post(`/api/v1/tasks/${task.id}/lease/heartbeat`).set(reviewer.auth);
    expect(stolen.status).toBe(403);

    // 人为把租约置为已过期
    await getPool().query(`UPDATE task_leases SET expires_at = now() - interval '1 minute' WHERE id = $1`, [
      claimed.body.leaseId,
    ]);
    const expired = await request(app).post(`/api/v1/tasks/${task.id}/lease/heartbeat`).set(DEV_AUTH);
    expect(expired.status).toBe(409);
    expect(expired.body.code).toBe('LEASE_EXPIRED');

    const start = await request(app).post(`/api/v1/tasks/${task.id}/start`).set(DEV_AUTH);
    expect(start.status).toBe(409);
    expect(start.body.code).toBe('LEASE_EXPIRED');
  });

  it('reopen：done → ready，assignee 清空，需重新 claim', async () => {
    const { feature } = await preparedFeature('重开');
    const task = await createTask(app, projectId, [feature.id]);
    await approveTask(app, reviewer, task.id);
    await getPool().query(`UPDATE tasks SET status = 'done' WHERE id = $1`, [task.id]);

    const reopened = await request(app).post(`/api/v1/tasks/${task.id}/reopen`).set(DEV_AUTH).send({ reason: '验收退回' });
    expect(reopened.status).toBe(200);
    expect(reopened.body.status).toBe('ready');
    expect(reopened.body.assigneeAccountId).toBeNull();

    const claim = await request(app).post(`/api/v1/tasks/${task.id}/claim`).set(DEV_AUTH);
    expect(claim.status).toBe(200);
  });

  it('契约不完整的任务不能 submit-review（400 VALIDATION_ERROR）', async () => {
    const { feature } = await preparedFeature('不完整');
    const bad = await request(app)
      .post('/api/v1/tasks')
      .set(DEV_AUTH)
      .send({ ...taskPayload(projectId, [feature.id]), goal: undefined });
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe('VALIDATION_ERROR');
  });

  it('非项目成员创建/读取任务返回 403', async () => {
    const { feature } = await preparedFeature('越权');
    const outsider = await request(app).post('/api/v1/accounts').send({ displayName: 'task-outsider' });
    const auth = { Authorization: `Bearer ${outsider.body.apiKey.rawKey}` };
    const create = await request(app).post('/api/v1/tasks').set(auth).send(taskPayload(projectId, [feature.id]));
    expect(create.status).toBe(403);
    const list = await request(app).get('/api/v1/tasks').query({ projectId }).set(auth);
    expect(list.status).toBe(403);
  });
});

describe('状态机引擎：blocked / context_stale 与 previous_status 支持', () => {
  it('活跃状态可 block / mark_context_stale，解除时返回 RESTORE_PREVIOUS', () => {
    expect(assertTransition('task', 'in_progress', 'block')).toBe('blocked');
    expect(assertTransition('task', 'ready', 'mark_context_stale')).toBe('context_stale');
    expect(assertTransition('task', 'blocked', 'unblock')).toBe(RESTORE_PREVIOUS);
    expect(assertTransition('task', 'context_stale', 'refresh_context')).toBe(RESTORE_PREVIOUS);
    expect(assertTransition('requirement', 'developing', 'block')).toBe('blocked');
    expect(assertTransition('requirement', 'blocked', 'unblock')).toBe(RESTORE_PREVIOUS);
    // done 不是活跃状态，不能 block
    expect(() => assertTransition('task', 'done', 'block')).toThrowError(/done/);
  });
});
