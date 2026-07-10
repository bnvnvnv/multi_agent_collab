import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createTestApp, destroyTestApp, DEV_AUTH, seedIds } from '../../test/setup.js';
import { getPool } from '../../database/db.js';
import {
  registerMember,
  createRequirement,
  approveRequirement,
  createFeature,
  createDesignDoc,
  approveDesignDoc,
  createTask,
  approveTask,
  prepareInProgressTask,
  submitChangeset,
  createTestCase,
  type Actor,
} from '../../test/helpers.js';

let app: Express;
let projectId: string;
let reviewer: Actor;

/** 同一 dev-key 上不同 Agent 身份（D1：单账号多 Agent 是一等公民）。 */
const asAgent = (name: string) => ({ ...DEV_AUTH, 'X-Agent-Name': name, 'X-Agent-Role': 'developer' });

type QueueItem = {
  workType: string;
  ref: { type: string; id: string; seq: number };
  readiness: string;
  claimableByMe: boolean;
  notClaimableReason?: string;
  blockedBy?: Array<Record<string, unknown>>;
  holder?: { displayName: string; isMe: boolean } | null;
};

async function getQueue(auth: Record<string, string> = DEV_AUTH): Promise<{ counts: Record<string, { ready: number; blocked: number; held: number }>; items: QueueItem[] }> {
  const res = await request(app).get('/api/v1/agent/work-queue').query({ projectId }).set(auth);
  expect(res.status).toBe(200);
  return res.body;
}

const findItem = (items: QueueItem[], workType: string, id: string) =>
  items.find((i) => i.workType === workType && i.ref.id === id);

// 跨用例共享的场景对象
let devReady: Record<string, unknown>;      // ready 可领取任务（medium）
let devBlocked: Record<string, unknown>;    // ready 但硬依赖未完成
let delivering: { task: Record<string, unknown>; changesetId: string }; // code_reviewing 任务 + 活跃变更集
let splitFeatureId: string;                 // design_approved 无任务功能点
let triageIssueId: string;                  // open 无主 Issue

beforeAll(async () => {
  app = await createTestApp();
  projectId = (await seedIds()).projectId;
  reviewer = await registerMember(app, projectId, 'wq-reviewer');

  // dev：一个可领取 + 一个被硬依赖阻塞
  const requirement = await createRequirement(app, projectId, 'wq-需求');
  const feature = await createFeature(app, projectId, [requirement.id], 'wq-功能点');
  await approveRequirement(app, reviewer, requirement.id);
  devReady = await createTask(app, projectId, [feature.id], {
    title: 'wq-可领取任务',
    impactAreas: [{ areaType: 'api', areaKey: 'POST:/api/wq/ready', changeType: 'create' }],
  });
  await approveTask(app, reviewer, devReady.id as string);
  devBlocked = await createTask(app, projectId, [feature.id], {
    title: 'wq-被依赖阻塞任务',
    impactAreas: [{ areaType: 'api', areaKey: 'POST:/api/wq/blocked', changeType: 'create' }],
    dependencies: [{ dependsOnTaskId: devReady.id, dependencyType: 'blocks' }],
  });
  await approveTask(app, reviewer, devBlocked.id as string);

  // review + test：走完 领取→测试用例→提交变更集 → code_reviewing（提交者 = dev-key 裸身份）
  const prepared = await prepareInProgressTask(app, projectId, reviewer, 'wq-交付');
  await createTestCase(app, null, prepared.task.id, { title: '组合校验通过用例' });
  const cs = await submitChangeset(app, prepared.task.id, prepared.contextSnapshotId);
  delivering = { task: prepared.task, changesetId: cs.id as string };

  // split：设计已批、无任务的功能点
  const splitReq = await createRequirement(app, projectId, 'wq-拆分需求');
  const splitFeature = await createFeature(app, projectId, [splitReq.id], 'wq-待拆功能点');
  await approveRequirement(app, reviewer, splitReq.id);
  const design = await createDesignDoc(app, projectId, [splitFeature.id], 'wq-设计');
  await approveDesignDoc(app, reviewer, design.id);
  splitFeatureId = splitFeature.id;

  // triage：无主 Issue
  const issue = await request(app)
    .post('/api/v1/issues')
    .set(DEV_AUTH)
    .send({ projectId, title: 'wq-线上折扣异常反馈', severity: 'high' });
  expect(issue.status).toBe(201);
  triageIssueId = issue.body.id;
});
afterAll(destroyTestApp);

describe('GET /agent/work-queue（五工种派生）', () => {
  it('dev/review/test/split/triage 各自出现，且就绪度与自评排除正确', async () => {
    const { items, counts } = await getQueue();

    const ready = findItem(items, 'dev', devReady.id as string);
    expect(ready?.readiness).toBe('ready');
    expect(ready?.claimableByMe).toBe(true);

    const blocked = findItem(items, 'dev', devBlocked.id as string);
    expect(blocked?.readiness).toBe('blocked');
    expect(blocked?.blockedBy?.[0]).toMatchObject({ type: 'task', reason: '硬依赖未完成' });

    // 交付中任务被 dev-key 持有（活跃租约）→ dev held
    const held = findItem(items, 'dev', delivering.task.id as string);
    expect(held?.readiness).toBe('held');
    expect(held?.holder?.isMe).toBe(true);

    // review：同 Key 裸身份提交 → 对裸身份自评排除（agent 隔离级的退化比较）
    const review = findItem(items, 'review', delivering.changesetId);
    expect(review?.readiness).toBe('ready');
    expect(review?.claimableByMe).toBe(false);
    expect(review?.notClaimableReason).toBe('self');

    // 同 Key 的另一个 Agent 身份可评（D1 agent 级默认）
    const asRev = await getQueue(asAgent('rev-01'));
    expect(findItem(asRev.items, 'review', delivering.changesetId)?.claimableByMe).toBe(true);

    const test = findItem(items, 'test', delivering.task.id as string);
    expect(test?.readiness).toBe('ready');
    expect(test?.claimableByMe).toBe(false); // 提交者不得自测

    expect(findItem(items, 'split', splitFeatureId)?.readiness).toBe('ready');
    expect(findItem(items, 'triage', triageIssueId)?.readiness).toBe('ready');

    expect(counts.dev.ready).toBeGreaterThanOrEqual(1);
    expect(counts.dev.blocked).toBeGreaterThanOrEqual(1);
    expect(counts.review.ready + counts.review.held).toBeGreaterThanOrEqual(1);
  });
});

describe('POST /agent/work-queue/claim-next', () => {
  it('dev：按优先级领取，走租约事务并返回快照与提示词', async () => {
    const critical = await createTask(app, projectId, [(await getPool().query(
      `SELECT ft.feature_id FROM feature_tasks ft WHERE ft.task_id = $1`, [devReady.id],
    )).rows[0].feature_id], {
      title: 'wq-紧急任务',
      priority: 'critical',
      impactAreas: [{ areaType: 'api', areaKey: 'POST:/api/wq/critical', changeType: 'create' }],
    });
    await approveTask(app, reviewer, critical.id);

    const res = await request(app)
      .post('/api/v1/agent/work-queue/claim-next')
      .set(asAgent('dev-01'))
      .send({ projectId, workTypes: ['dev'] });
    expect(res.status).toBe(200);
    expect(res.body.workType).toBe('dev');
    // critical 优先于更早创建的 medium
    expect(res.body.item.ref.id).toBe(critical.id);
    expect(res.body.claim.kind).toBe('lease');
    expect(res.body.claim.contextSnapshotId).toBeTruthy();
    expect(res.body.prompt).toContain(`TASK-${res.body.item.ref.seq}`);
    expect(res.body.prompt).toContain('/context-package');
    expect(res.body.task.status).toBe('claimed');

    // 已领取任务不再可领；下一次拿到 medium 的 ready 任务
    const second = await request(app)
      .post('/api/v1/agent/work-queue/claim-next')
      .set(asAgent('dev-02'))
      .send({ projectId, workTypes: ['dev'] });
    expect(second.status).toBe(200);
    expect(second.body.item.ref.id).toBe(devReady.id);
  });

  it('review：占用唯一、TTL 过期回池、release 主动释放', async () => {
    // 提交者裸身份自领 → 无可领取项
    const self = await request(app)
      .post('/api/v1/agent/work-queue/claim-next')
      .set(DEV_AUTH)
      .send({ projectId, workTypes: ['review'] });
    expect(self.status).toBe(404);

    const claimed = await request(app)
      .post('/api/v1/agent/work-queue/claim-next')
      .set(asAgent('rev-01'))
      .send({ projectId, workTypes: ['review'] });
    expect(claimed.status).toBe(200);
    expect(claimed.body.claim.kind).toBe('assignment');
    expect(claimed.body.item.ref.id).toBe(delivering.changesetId);
    expect(claimed.body.prompt).toContain('POST /api/v1/reviews');
    expect(claimed.body.contextRef).toContain(`/agent/tasks/${delivering.task.id}/context-package`);

    // 已被 rev-01 占用 → rev-02 无可领取；队列显示持有者
    const dup = await request(app)
      .post('/api/v1/agent/work-queue/claim-next')
      .set(asAgent('rev-02'))
      .send({ projectId, workTypes: ['review'] });
    expect(dup.status).toBe(404);
    const q = await getQueue(asAgent('rev-02'));
    const heldReview = findItem(q.items, 'review', delivering.changesetId);
    expect(heldReview?.readiness).toBe('held');
    expect(heldReview?.holder?.displayName).toBe('demo-owner/rev-01');

    // TTL 过期 → 惰性回池，可再领
    await getPool().query(
      `UPDATE work_assignments SET expires_at = now() - interval '1 minute' WHERE id = $1`,
      [claimed.body.claim.assignmentId],
    );
    const reclaimed = await request(app)
      .post('/api/v1/agent/work-queue/claim-next')
      .set(asAgent('rev-02'))
      .send({ projectId, workTypes: ['review'] });
    expect(reclaimed.status).toBe(200);
    expect(reclaimed.body.item.ref.id).toBe(delivering.changesetId);

    // 非占用者不能释放；占用者释放后回到可领取
    const wrongActor = await request(app)
      .post(`/api/v1/agent/work-queue/assignments/${reclaimed.body.claim.assignmentId}/release`)
      .set(asAgent('rev-01'))
      .send({});
    expect(wrongActor.status).toBe(403);
    const released = await request(app)
      .post(`/api/v1/agent/work-queue/assignments/${reclaimed.body.claim.assignmentId}/release`)
      .set(asAgent('rev-02'))
      .send({});
    expect(released.status).toBe(200);
    const afterRelease = await getQueue(asAgent('rev-02'));
    expect(findItem(afterRelease.items, 'review', delivering.changesetId)?.readiness).toBe('ready');
  });

  it('test：提示词携带待执行用例清单', async () => {
    const res = await request(app)
      .post('/api/v1/agent/work-queue/claim-next')
      .set(asAgent('qa-01'))
      .send({ projectId, workTypes: ['test'] });
    expect(res.status).toBe(200);
    expect(res.body.item.ref.id).toBe(delivering.task.id);
    expect(res.body.item.extra.pendingCases.length).toBeGreaterThanOrEqual(1);
    expect(res.body.prompt).toContain('组合校验通过用例');
    expect(res.body.prompt).toContain('/test-runs');
  });
});

describe('reopen / block（D2 可重做 + 人工暂停）', () => {
  it('requirement done → reopen → ready_for_dev；feature done → reopen → task_splitting 并回到拆分队列', async () => {
    const req2 = await createRequirement(app, projectId, 'wq-重开需求');
    const feat2 = await createFeature(app, projectId, [req2.id], 'wq-重开功能点');
    await approveRequirement(app, reviewer, req2.id);
    await getPool().query(`UPDATE requirements SET status = 'done' WHERE id = $1`, [req2.id]);
    await getPool().query(`UPDATE features SET status = 'done' WHERE id = $1`, [feat2.id]);

    // 非 done 不允许 reopen
    const invalid = await request(app).post(`/api/v1/requirements/${devReady.id}/reopen`).set(DEV_AUTH).send({});
    expect(invalid.status).toBe(404); // devReady 是任务 id，不是需求

    const reopenedReq = await request(app)
      .post(`/api/v1/requirements/${req2.id}/reopen`).set(DEV_AUTH).send({ reason: '验收后发现规则漏配' });
    expect(reopenedReq.status).toBe(200);
    expect(reopenedReq.body.status).toBe('ready_for_dev');

    const reopenedFeat = await request(app)
      .post(`/api/v1/features/${feat2.id}/reopen`).set(DEV_AUTH).send({ reason: '需要补拆规则配置任务' });
    expect(reopenedFeat.status).toBe(200);
    expect(reopenedFeat.body.status).toBe('task_splitting');

    // 二次 reopen（已非 done）→ 409
    const again = await request(app).post(`/api/v1/features/${feat2.id}/reopen`).set(DEV_AUTH).send({});
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('INVALID_STATE');

    // 重开的功能点（无未完成任务）回到拆分队列
    const q = await getQueue();
    expect(findItem(q.items, 'split', feat2.id)?.readiness).toBe('ready');

    const ev = await getPool().query(
      `SELECT event_type FROM timeline_events WHERE target_id = $1 AND event_type = 'feature.reopened'`,
      [feat2.id],
    );
    expect(ev.rows.length).toBe(1);
  });

  it('task block：活跃状态 → blocked（记录 previous_status），unblock 恢复', async () => {
    const prepared = await prepareInProgressTask(app, projectId, reviewer, 'wq-暂停');
    const blocked = await request(app)
      .post(`/api/v1/tasks/${prepared.task.id}/block`).set(DEV_AUTH).send({ reason: '等待合规确认' });
    expect(blocked.status).toBe(200);
    expect(blocked.body.status).toBe('blocked');
    expect(blocked.body.previousStatus).toBe('in_progress');

    const unblocked = await request(app).post(`/api/v1/tasks/${prepared.task.id}/unblock`).set(DEV_AUTH).send({});
    expect(unblocked.status).toBe(200);
    expect(unblocked.body.status).toBe('in_progress');
  });
});

describe('issue assign（分诊落地动作）', () => {
  it('指派 owner 后离开分诊队列；清空后 claim-next(triage) 无可领取', async () => {
    const agentRow = (
      await getPool().query(`SELECT id FROM agent_identities WHERE name = 'dev-01' LIMIT 1`)
    ).rows[0];
    const assigned = await request(app)
      .post(`/api/v1/issues/${triageIssueId}/assign`)
      .set(DEV_AUTH)
      .send({ ownerAgentId: agentRow.id, severity: 'critical' });
    expect(assigned.status).toBe(200);
    expect(assigned.body.ownerAgentId).toBe(agentRow.id);
    expect(assigned.body.severity).toBe('critical');

    const q = await getQueue();
    expect(findItem(q.items, 'triage', triageIssueId)).toBeUndefined();

    const empty = await request(app)
      .post('/api/v1/agent/work-queue/claim-next')
      .set(asAgent('triager-01'))
      .send({ projectId, workTypes: ['triage'] });
    expect(empty.status).toBe(404);
  });
});

describe('项目设置（§9.7：隔离粒度 + 提示词模板）', () => {
  it('默认 agent 级；收紧为 account 后同账号任何身份都不可评审；自定义提示词生效并可重置', async () => {
    const before = await request(app).get(`/api/v1/projects/${projectId}/settings`).set(DEV_AUTH);
    expect(before.status).toBe(200);
    expect(before.body.reviewIsolation).toBe('agent');
    expect(before.body.workPrompts.split.isDefault).toBe(true);

    const patched = await request(app)
      .patch(`/api/v1/projects/${projectId}/settings`)
      .set(DEV_AUTH)
      .send({ reviewIsolation: 'account', workPrompts: { split: '自定义拆分指令 {{ref}}「{{title}}」' } });
    expect(patched.status).toBe(200);
    expect(patched.body.reviewIsolation).toBe('account');
    expect(patched.body.workPrompts.split.isDefault).toBe(false);

    // account 级：同账号（哪怕换 Agent 身份）不能领取评审
    const sameAccount = await request(app)
      .post('/api/v1/agent/work-queue/claim-next')
      .set(asAgent('rev-99'))
      .send({ projectId, workTypes: ['review'] });
    expect(sameAccount.status).toBe(404);
    // 其他账号可领取
    const otherAccount = await request(app)
      .post('/api/v1/agent/work-queue/claim-next')
      .set(reviewer.auth)
      .send({ projectId, workTypes: ['review'] });
    expect(otherAccount.status).toBe(200);

    // 自定义 split 模板渲染
    const split = await request(app)
      .post('/api/v1/agent/work-queue/claim-next')
      .set(asAgent('splitter-01'))
      .send({ projectId, workTypes: ['split'] });
    expect(split.status).toBe(200);
    expect(split.body.prompt).toMatch(/^自定义拆分指令 FEAT-\d+「/);

    // 重置为默认
    const reset = await request(app)
      .patch(`/api/v1/projects/${projectId}/settings`)
      .set(DEV_AUTH)
      .send({ workPrompts: { split: null } });
    expect(reset.body.workPrompts.split.isDefault).toBe(true);
  });
});
