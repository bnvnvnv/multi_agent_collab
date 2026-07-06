import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createTestApp, destroyTestApp, DEV_AUTH, seedIds } from '../../test/setup.js';
import {
  registerMember,
  createRequirement,
  createFeature,
  approveRequirement,
  createTask,
  prepareInProgressTask,
  submitChangeset,
  type Actor,
} from '../../test/helpers.js';

let app: Express;
let projectId: string;
let reviewer: Actor;

beforeAll(async () => {
  app = await createTestApp();
  projectId = (await seedIds()).projectId;
  reviewer = await registerMember(app, projectId, 'rv-reviewer');
});
afterAll(destroyTestApp);

describe('Review：交付评审', () => {
  it('提交人自评自己的 ChangeSet → 403 SELF_REVIEW_FORBIDDEN', async () => {
    const { task, contextSnapshotId } = await prepareInProgressTask(app, projectId, reviewer, 'rv-self');
    const cs = await submitChangeset(app, task.id, contextSnapshotId);
    const res = await request(app)
      .post('/api/v1/reviews')
      .set(DEV_AUTH)
      .send({ targetType: 'changeset', targetId: cs.id, targetVersion: 1, status: 'approved' });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('SELF_REVIEW_FORBIDDEN');
  });

  it('changeset approved → 任务推导 passed；GET /reviews 可查', async () => {
    const { task, contextSnapshotId } = await prepareInProgressTask(app, projectId, reviewer, 'rv-ok');
    const cs = await submitChangeset(app, task.id, contextSnapshotId);
    const res = await request(app)
      .post('/api/v1/reviews')
      .set(reviewer.auth)
      .send({ targetType: 'changeset', targetId: cs.id, targetVersion: 1, status: 'approved', comments: 'LGTM' });
    expect(res.status).toBe(201);
    expect(res.body.status).toBe('approved');

    const taskAfter = await request(app).get(`/api/v1/tasks/${task.id}`).set(DEV_AUTH);
    expect(taskAfter.body.status).toBe('passed');
    const csList = await request(app).get(`/api/v1/tasks/${task.id}/changesets`).set(DEV_AUTH);
    expect(csList.body.items[0].reviewStatus).toBe('approved');
    expect(csList.body.items[0].status).toBe('approved');

    const reviews = await request(app)
      .get('/api/v1/reviews')
      .query({ targetType: 'changeset', targetId: cs.id })
      .set(DEV_AUTH);
    expect(reviews.status).toBe(200);
    expect(reviews.body.total).toBe(1);
  });

  it('changes_requested → 任务 review_failed + 自动建 Issue（source=review）', async () => {
    const { task, contextSnapshotId } = await prepareInProgressTask(app, projectId, reviewer, 'rv-cr');
    const cs = await submitChangeset(app, task.id, contextSnapshotId);
    // 用 targetType=task 作用于活跃 ChangeSet
    const res = await request(app)
      .post('/api/v1/reviews')
      .set(reviewer.auth)
      .send({ targetType: 'task', targetId: task.id, targetVersion: task.version, status: 'changes_requested', comments: '缺少幂等处理' });
    expect(res.status).toBe(201);

    const taskAfter = await request(app).get(`/api/v1/tasks/${task.id}`).set(DEV_AUTH);
    expect(taskAfter.body.status).toBe('review_failed');
    const issues = await request(app)
      .get('/api/v1/issues')
      .query({ projectId, sourceType: 'review', status: 'open' })
      .set(DEV_AUTH);
    expect(issues.body.items.some((i: { title: string }) => i.title.includes('rv-cr-任务'))).toBe(true);
    expect(cs.id).toBeTruthy();
  });

  it('targetVersion 不匹配 → 409 VERSION_CONFLICT', async () => {
    const { task, contextSnapshotId } = await prepareInProgressTask(app, projectId, reviewer, 'rv-ver');
    await submitChangeset(app, task.id, contextSnapshotId);
    const res = await request(app)
      .post('/api/v1/reviews')
      .set(reviewer.auth)
      .send({ targetType: 'task', targetId: task.id, targetVersion: 99, status: 'approved' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('VERSION_CONFLICT');
  });

  it('契约评审阶段：任务 submitted_for_review + changes_requested → 状态机打回', async () => {
    const requirement = await createRequirement(app, projectId, 'rv-contract-需求');
    const feature = await createFeature(app, projectId, [requirement.id], 'rv-contract-功能点');
    await approveRequirement(app, reviewer, requirement.id);
    const task = await createTask(app, projectId, [feature.id], { title: 'rv-contract-任务' });
    await request(app).post(`/api/v1/tasks/${task.id}/submit-review`).set(DEV_AUTH);

    const res = await request(app)
      .post('/api/v1/reviews')
      .set(reviewer.auth)
      .send({ targetType: 'task', targetId: task.id, targetVersion: 1, status: 'changes_requested', comments: '边界不清' });
    expect(res.status).toBe(201);
    const after = await request(app).get(`/api/v1/tasks/${task.id}`).set(DEV_AUTH);
    expect(after.body.status).toBe('changes_requested');
  });
});
