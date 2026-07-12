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
  createTask,
  approveTask,
  prepareFeatureDesignApproved,
  prepareInProgressTask,
  submitChangeset,
  submitReviewDecision,
  createTestCase,
  type Actor,
} from '../../test/helpers.js';

let app: Express;
let projectId: string;
let reviewer: Actor;
let reviewer2: Actor;
let tester: Actor;

/** 同一 dev-key 上不同 Agent 身份（D1：单账号多 Agent 是一等公民）。 */
const asAgent = (name: string) => ({ ...DEV_AUTH, 'X-Agent-Name': name, 'X-Agent-Role': 'developer' });

type QueueItem = {
  workType: string;
  ref: { type: string; id: string; seq: number };
  status: string;
  readiness: string;
  claimableByMe: boolean;
  notClaimableReason?: string;
  blockedBy?: Array<Record<string, unknown>>;
  holder?: { displayName: string; isMe: boolean } | null;
  assignmentId?: string;
  extra?: Record<string, unknown>;
};

async function createBoundWorkAgent(
  owner: Actor,
  name: string,
  role: 'analyst' | 'architect' | 'acceptor' | 'developer' | 'coordinator',
  scopes: string[],
): Promise<Actor> {
  const identity = await request(app)
    .post('/api/v1/agent-identities')
    .set(owner.auth)
    .send({ name, role });
  expect(identity.status).toBe(201);
  const assigned = await request(app)
    .post(`/api/v1/projects/${projectId}/agent-roles`)
    .set(DEV_AUTH)
    .send({ agentId: identity.body.id, role });
  expect(assigned.status).toBe(201);
  const key = await request(app)
    .post(`/api/v1/agent-identities/${identity.body.id}/api-keys`)
    .set(owner.auth)
    .send({
      name: `${name}-key`,
      scopes,
      projectIds: [projectId],
      expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    });
  expect(key.status).toBe(201);
  return { accountId: owner.accountId, auth: { Authorization: `Bearer ${key.body.rawKey}` } };
}

async function getQueue(auth: Record<string, string> = DEV_AUTH): Promise<{ counts: Record<string, { ready: number; blocked: number; held: number }>; items: QueueItem[] }> {
  const res = await request(app).get('/api/v1/agent/work-queue').query({ projectId }).set(auth);
  expect(res.status).toBe(200);
  return res.body;
}

const findItem = (items: QueueItem[], workType: string, id: string) =>
  items.find((i) => i.workType === workType && i.ref.id === id);

type FeatureStage = 'feature' | 'design' | 'development' | 'verification' | 'acceptance';

async function submitFeatureStage(featureId: string, stage: FeatureStage, actor: Actor) {
  const submitted = await request(app)
    .post(`/api/v1/features/${featureId}/stages/${stage}/submit-review`)
    .set(actor.auth)
    .send({});
  expect(submitted.status, JSON.stringify(submitted.body)).toBe(201);
  return submitted.body;
}

async function approveFeatureStage(featureId: string, stage: FeatureStage, actor: Actor) {
  const submitted = await submitFeatureStage(featureId, stage, actor);
  const approved = await request(app)
    .post('/api/v1/reviews')
    .set(reviewer2.auth)
    .send({ reviewRoundId: submitted.reviewRound.id, status: 'approved' });
  expect(approved.status, JSON.stringify(approved.body)).toBe(201);
  return submitted;
}

// 跨用例共享的场景对象
let devReady: Record<string, unknown>;      // ready 可领取任务（medium）
let devBlocked: Record<string, unknown>;    // ready 但硬依赖未完成
let reviewing: { task: Record<string, unknown>; changesetId: string }; // 等待代码评审
let delivering: { task: Record<string, unknown>; changesetId: string; featureId: string }; // development 已批、零用例
let splitFeatureId: string;                 // design_approved 无任务功能点
let triageIssueId: string;                  // open 无主 Issue
let testAssignmentId: string;

beforeAll(async () => {
  app = await createTestApp();
  const ids = await seedIds();
  projectId = ids.projectId;
  for (const name of ['dev-01', 'dev-02', 'splitter-01', 'triager-01']) {
    await getPool().query(
      `INSERT INTO agent_identities (account_id, api_key_id, name, role)
       VALUES ($1, $2, $3, 'developer')`,
      [ids.accountId, ids.apiKeyId, name],
    );
  }
  reviewer = await registerMember(app, projectId, 'wq-reviewer');
  reviewer2 = await registerMember(app, projectId, 'wq-reviewer-2');
  tester = await registerMember(app, projectId, 'wq-tester', 'tester');

  // dev：一个可领取 + 一个被硬依赖阻塞
  const devPrepared = await prepareFeatureDesignApproved(app, projectId, reviewer, 'wq-dev');
  devReady = await createTask(app, projectId, [devPrepared.feature.id], {
    title: 'wq-可领取任务',
    impactAreas: [{ areaType: 'api', areaKey: 'POST:/api/wq/ready', changeType: 'create' }],
  });
  await approveTask(app, reviewer, devReady.id as string);
  devBlocked = await createTask(app, projectId, [devPrepared.feature.id], {
    title: 'wq-被依赖阻塞任务',
    impactAreas: [{ areaType: 'api', areaKey: 'POST:/api/wq/blocked', changeType: 'create' }],
    dependencies: [{ dependsOnTaskId: devReady.id, dependencyType: 'blocks' }],
  });
  await approveTask(app, reviewer, devBlocked.id as string);

  // review 与 test 是互斥证据阶段，使用两个任务分别建模。
  const reviewPrepared = await prepareInProgressTask(app, projectId, reviewer, 'wq-待代码评审');
  const reviewChangeset = await submitChangeset(
    app,
    reviewPrepared.task.id,
    reviewPrepared.contextSnapshotId,
  );
  reviewing = { task: reviewPrepared.task, changesetId: reviewChangeset.id as string };

  const testPrepared = await prepareInProgressTask(app, projectId, reviewer, 'wq-待测试');
  const testChangeset = await submitChangeset(app, testPrepared.task.id, testPrepared.contextSnapshotId);
  await submitReviewDecision(app, reviewer, testChangeset.reviewRound.id, 'approved');
  const owner = { accountId: ids.accountId, auth: DEV_AUTH };
  await approveFeatureStage(testPrepared.feature.id, 'development', owner);
  delivering = {
    task: testPrepared.task,
    changesetId: testChangeset.id as string,
    featureId: testPrepared.feature.id as string,
  };

  // split：设计已批、无任务的功能点
  const splitPrepared = await prepareFeatureDesignApproved(app, projectId, reviewer, 'wq-拆分');
  splitFeatureId = splitPrepared.feature.id;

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
    expect(blocked?.blockedBy?.[0]).toMatchObject({
      code: 'hard_dependencies_done',
      blockingTasks: [expect.objectContaining({ taskId: devReady.id })],
    });

    // 交付中任务被 dev-key 持有（活跃租约）→ dev held
    const held = findItem(items, 'dev', delivering.task.id as string);
    expect(held?.readiness).toBe('held');
    expect(held?.holder?.isMe).toBe(true);

    // review：同 Key 裸身份提交 → 对裸身份自评排除（agent 隔离级的退化比较）
    const review = findItem(items, 'review', reviewing.changesetId);
    expect(review?.readiness).toBe('ready');
    expect(review?.claimableByMe).toBe(false);
    expect(review?.notClaimableReason).toBe('self');

    // 不同 reviewer 账户可评；同 Key 换 Header 名称仍被隔离。
    const asRev = await getQueue(reviewer.auth);
    expect(findItem(asRev.items, 'review', reviewing.changesetId)?.claimableByMe).toBe(true);

    const test = findItem(items, 'test', delivering.task.id as string);
    expect(test?.readiness).toBe('ready');
    expect(test?.status).toBe('testing');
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

  it('省略 workTypes 时只在当前 Principal 可用工种中选取，显式越权仍返回 403', async () => {
    const featureId = (await getPool().query(
      `SELECT feature_id FROM feature_tasks WHERE task_id = $1 AND deleted_at IS NULL LIMIT 1`,
      [devBlocked.id],
    )).rows[0].feature_id as string;
    const task = await createTask(app, projectId, [featureId], {
      title: 'wq-最小权限默认领取',
      priority: 'critical',
      impactAreas: [{ areaType: 'api', areaKey: 'POST:/api/wq/minimal-default', changeType: 'create' }],
    });
    await approveTask(app, reviewer, task.id);
    const owner = await registerMember(app, projectId, 'wq-minimal-dev-owner', 'developer');
    const developer = await createBoundWorkAgent(owner, 'wq-minimal-dev', 'developer', [
      'task:read', 'task:claim',
    ]);

    const queue = await getQueue(developer.auth);
    expect(queue.items.every((item) => item.ref.type === 'task')).toBe(true);
    expect(queue.counts.analysis.ready + queue.counts.analysis.blocked + queue.counts.analysis.held).toBe(0);

    const claimed = await request(app)
      .post('/api/v1/agent/work-queue/claim-next')
      .set(developer.auth)
      .send({ projectId, targetId: task.id });
    expect(claimed.status).toBe(200);
    expect(claimed.body.workType).toBe('dev');
    expect(claimed.body.item.ref.id).toBe(task.id);

    const forbidden = await request(app)
      .post('/api/v1/agent/work-queue/claim-next')
      .set(developer.auth)
      .send({ projectId, workTypes: ['analysis'] });
    expect(forbidden.status).toBe(403);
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
      .set(reviewer.auth)
      .send({ projectId, workTypes: ['review'], targetId: reviewing.changesetId });
    expect(claimed.status).toBe(200);
    expect(claimed.body.claim.kind).toBe('assignment');
    expect(claimed.body.item.ref.id).toBe(reviewing.changesetId);
    expect(claimed.body.prompt).toContain('POST /api/v1/reviews');
    expect(claimed.body.prompt).toContain(claimed.body.claim.assignmentId);
    expect(claimed.body.prompt).toContain(`/assignments/${claimed.body.claim.assignmentId}/complete`);
    expect(claimed.body.contextRef).toContain(`/agent/tasks/${reviewing.task.id}/context-package`);

    // 已被 reviewer-1 占用 → reviewer-2 无可领取；队列显示持有者
    const dup = await request(app)
      .post('/api/v1/agent/work-queue/claim-next')
      .set(reviewer2.auth)
      .send({ projectId, workTypes: ['review'], targetId: reviewing.changesetId });
    expect(dup.status).toBe(404);
    const q = await getQueue(reviewer2.auth);
    const heldReview = findItem(q.items, 'review', reviewing.changesetId);
    expect(heldReview?.readiness).toBe('held');
    expect(heldReview?.holder?.displayName).toBe('wq-reviewer');
    const ownHeldReview = findItem((await getQueue(reviewer.auth)).items, 'review', reviewing.changesetId);
    expect(ownHeldReview?.assignmentId).toBe(claimed.body.claim.assignmentId);

    // TTL 过期 → 惰性回池，可再领
    await getPool().query(
      `UPDATE work_assignments SET expires_at = now() - interval '1 minute' WHERE id = $1`,
      [claimed.body.claim.assignmentId],
    );
    const reclaimed = await request(app)
      .post('/api/v1/agent/work-queue/claim-next')
      .set(reviewer2.auth)
      .send({ projectId, workTypes: ['review'], targetId: reviewing.changesetId });
    expect(reclaimed.status).toBe(200);
    expect(reclaimed.body.item.ref.id).toBe(reviewing.changesetId);

    // 普通非占用者不能释放；未绑定 owner 可治理释放，避免角色撤销后毒占。
    const wrongActor = await request(app)
      .post(`/api/v1/agent/work-queue/assignments/${reclaimed.body.claim.assignmentId}/release`)
      .set(reviewer.auth)
      .send({});
    expect(wrongActor.status).toBe(403);
    const released = await request(app)
      .post(`/api/v1/agent/work-queue/assignments/${reclaimed.body.claim.assignmentId}/release`)
      .set(DEV_AUTH)
      .send({});
    expect(released.status).toBe(200);
    const afterRelease = await getQueue(reviewer2.auth);
    expect(findItem(afterRelease.items, 'review', reviewing.changesetId)?.readiness).toBe('ready');

    // 领域评审关闭后派生源消失，但 holder 仍能看到 stale held receipt 并显式完成。
    const finalClaim = await request(app)
      .post('/api/v1/agent/work-queue/claim-next')
      .set(reviewer.auth)
      .send({ projectId, workTypes: ['review'], targetId: reviewing.changesetId });
    expect(finalClaim.status).toBe(200);
    const round = await request(app)
      .get('/api/v1/review-rounds/current')
      .query({ targetType: 'changeset', targetId: reviewing.changesetId })
      .set(reviewer.auth);
    await submitReviewDecision(app, reviewer, round.body.id, 'approved');
    const staleReceipt = findItem((await getQueue(reviewer.auth)).items, 'review', reviewing.changesetId);
    expect(staleReceipt).toMatchObject({
      readiness: 'held',
      assignmentId: finalClaim.body.claim.assignmentId,
      extra: { reviewStatus: 'approved' },
    });
    const completed = await request(app)
      .post(`/api/v1/agent/work-queue/assignments/${finalClaim.body.claim.assignmentId}/complete`)
      .set(reviewer.auth);
    expect(completed.status).toBe(200);
  });

  it('test：零 TestCase 仍可领取并提示先创建首批用例', async () => {
    const customPrompt = await request(app)
      .patch(`/api/v1/projects/${projectId}/settings`)
      .set(DEV_AUTH)
      .send({ workPrompts: { test: '自定义测试提示 {{ref}}' } });
    expect(customPrompt.status).toBe(200);
    const res = await request(app)
      .post('/api/v1/agent/work-queue/claim-next')
      .set(tester.auth)
      .send({ projectId, workTypes: ['test'] });
    expect(res.status).toBe(200);
    expect(res.body.item.ref.id).toBe(delivering.task.id);
    expect(res.body.item.status).toBe('testing');
    expect(res.body.item.extra.pendingCases).toEqual([]);
    expect(res.body.prompt).toContain('/test-cases');
    expect(res.body.prompt).toContain('当前没有 required TestCase');
    expect(res.body.prompt).toContain('/test-runs');
    expect(res.body.prompt).toContain('本工作只负责 Task 测试');
    expect(res.body.prompt).toContain('自定义测试提示 TASK-');
    expect(res.body.prompt).toContain('系统强制执行步骤');
    testAssignmentId = res.body.claim.assignmentId;
    const resetPrompt = await request(app)
      .patch(`/api/v1/projects/${projectId}/settings`)
      .set(DEV_AUTH)
      .send({ workPrompts: { test: null } });
    expect(resetPrompt.status).toBe(200);
  });
});

describe('POST /agent/work-queue/assignments/:assignmentId/heartbeat', () => {
  it('精确持有人可幂等续期并留下单一 Timeline/Audit；越权和过期占用不能续期', async () => {
    const prepared = await prepareFeatureDesignApproved(app, projectId, reviewer, 'wq-assignment-heartbeat');
    const claimed = await request(app)
      .post('/api/v1/agent/work-queue/claim-next')
      .set(DEV_AUTH)
      .send({ projectId, workTypes: ['split'], targetId: prepared.feature.id, leaseMinutes: 2 });
    expect(claimed.status).toBe(200);
    expect(claimed.body.claim.kind).toBe('assignment');
    const assignmentId = claimed.body.claim.assignmentId as string;
    expect(claimed.body.prompt).toContain(`/assignments/${assignmentId}/heartbeat`);
    expect(claimed.body.prompt).toContain('已过期的 assignment 不能复活');
    const initialExpiry = new Date(claimed.body.claim.expiresAt).getTime();
    const idempotencyKey = `work-heartbeat-${assignmentId}`;

    const heartbeat = await request(app)
      .post(`/api/v1/agent/work-queue/assignments/${assignmentId}/heartbeat`)
      .set(DEV_AUTH)
      .set('Idempotency-Key', idempotencyKey)
      .send({ leaseMinutes: 30 });
    expect(heartbeat.status).toBe(200);
    expect(heartbeat.body).toMatchObject({ id: assignmentId, status: 'active', workType: 'split' });
    expect(new Date(heartbeat.body.expiresAt).getTime()).toBeGreaterThan(initialExpiry);
    expect(new Date(heartbeat.body.heartbeatAt).getTime()).toBeLessThan(
      new Date(heartbeat.body.expiresAt).getTime(),
    );

    const replay = await request(app)
      .post(`/api/v1/agent/work-queue/assignments/${assignmentId}/heartbeat`)
      .set(DEV_AUTH)
      .set('Idempotency-Key', idempotencyKey)
      .send({ leaseMinutes: 30 });
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(heartbeat.body);

    const siblingKey = await request(app)
      .post('/api/v1/api-keys')
      .set(DEV_AUTH)
      .send({
        name: `wq-heartbeat-sibling-${assignmentId}`,
        scopes: ['feature:read', 'task:create'],
        projectIds: [projectId],
        expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      });
    expect(siblingKey.status).toBe(201);
    const crossKeyReplay = await request(app)
      .post(`/api/v1/agent/work-queue/assignments/${assignmentId}/heartbeat`)
      .set('Authorization', `Bearer ${siblingKey.body.rawKey}`)
      .set('Idempotency-Key', idempotencyKey)
      .send({ leaseMinutes: 30 });
    expect(crossKeyReplay.status).toBe(403);

    const timeline = await getPool().query(
      `SELECT id, idempotency_key, payload FROM timeline_events
        WHERE event_type = 'work.heartbeat' AND payload->>'assignmentId' = $1`,
      [assignmentId],
    );
    expect(timeline.rows).toHaveLength(1);
    expect(timeline.rows[0].idempotency_key).toBe(idempotencyKey);
    expect(timeline.rows[0].payload).toMatchObject({ assignmentId, leaseMinutes: 30 });
    const audit = await getPool().query(
      `SELECT timeline_event_id, idempotency_key, success FROM audit_logs
        WHERE action = 'work.heartbeat' AND target_id = $1`,
      [prepared.feature.id],
    );
    expect(audit.rows).toEqual([
      expect.objectContaining({
        timeline_event_id: timeline.rows[0].id,
        idempotency_key: idempotencyKey,
        success: true,
      }),
    ]);

    const otherDeveloper = await registerMember(app, projectId, `wq-heartbeat-other-${assignmentId}`, 'developer');
    const stolen = await request(app)
      .post(`/api/v1/agent/work-queue/assignments/${assignmentId}/heartbeat`)
      .set(otherDeveloper.auth)
      .set('Idempotency-Key', `work-heartbeat-stolen-${assignmentId}`)
      .send({ leaseMinutes: 30 });
    expect(stolen.status).toBe(403);

    await getPool().query(
      `UPDATE work_assignments SET expires_at = now() - interval '1 minute' WHERE id = $1`,
      [assignmentId],
    );
    const expired = await request(app)
      .post(`/api/v1/agent/work-queue/assignments/${assignmentId}/heartbeat`)
      .set(DEV_AUTH)
      .set('Idempotency-Key', `work-heartbeat-expired-${assignmentId}`)
      .send({ leaseMinutes: 30 });
    expect(expired.status).toBe(409);
    expect(expired.body).toMatchObject({
      code: 'WORK_ASSIGNMENT_LEASE_EXPIRED',
      details: { assignmentId },
    });

    const queue = await getQueue(otherDeveloper.auth);
    expect(findItem(queue.items, 'split', prepared.feature.id)?.readiness).toBe('ready');
    const stored = (
      await getPool().query(`SELECT status FROM work_assignments WHERE id = $1`, [assignmentId])
    ).rows[0];
    expect(stored.status).toBe('expired');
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
  it('默认 api_key 级；收紧为 account 后同账号任何身份都不可评审；自定义提示词生效并可重置', async () => {
    const settingsPrepared = await prepareInProgressTask(app, projectId, reviewer, 'wq-设置评审');
    const settingsChangeset = await submitChangeset(
      app,
      settingsPrepared.task.id,
      settingsPrepared.contextSnapshotId,
    );
    const before = await request(app).get(`/api/v1/projects/${projectId}/settings`).set(DEV_AUTH);
    expect(before.status).toBe(200);
    expect(before.body.reviewIsolation).toBe('api_key');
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
      .send({ projectId, workTypes: ['review'], targetId: settingsChangeset.id });
    expect(sameAccount.status).toBe(404);
    // 其他账号可领取
    const otherAccount = await request(app)
      .post('/api/v1/agent/work-queue/claim-next')
      .set(reviewer.auth)
      .send({ projectId, workTypes: ['review'], targetId: settingsChangeset.id });
    expect(otherAccount.status).toBe(200);

    // 自定义 split 模板渲染
    const split = await request(app)
      .post('/api/v1/agent/work-queue/claim-next')
      .set(asAgent('splitter-01'))
      .send({ projectId, workTypes: ['split'], targetId: splitFeatureId });
    expect(split.status).toBe(200);
    expect(split.body.prompt).toMatch(/^自定义拆分指令 FEAT-\d+「/);

    // 重置为默认
    const reset = await request(app)
      .patch(`/api/v1/projects/${projectId}/settings`)
      .set(DEV_AUTH)
      .send({ workPrompts: { split: null } });
    expect(reset.body.workPrompts.split.isDefault).toBe(true);
    const released = await request(app)
      .post(`/api/v1/agent/work-queue/assignments/${otherAccount.body.claim.assignmentId}/release`)
      .set(reviewer.auth);
    expect(released.status).toBe(200);
  });
});

describe('analysis / design / acceptance 执行工作闭环', () => {
  it('analysis 与 design 只能在对应领域命令已推进后确认 assignment 完成', async () => {
    // 普通 developer ProjectMember 提供 write 基线，具体上游能力由可信 AgentRole 决定。
    const owner = await registerMember(app, projectId, 'wq-upstream-owner', 'developer');
    const analyst = await createBoundWorkAgent(owner, 'wq-analyst', 'analyst', [
      'requirement:read', 'requirement:update', 'requirement:submit', 'feature:read', 'feature:update',
    ]);
    const otherAnalyst = await createBoundWorkAgent(owner, 'wq-other-analyst', 'analyst', [
      'requirement:read', 'requirement:update', 'requirement:submit',
    ]);
    const architect = await createBoundWorkAgent(owner, 'wq-architect', 'architect', [
      'feature:read', 'design:read', 'design:create', 'design:update', 'design:submit', 'design:freeze',
      'contract:read', 'contract:create', 'contract:update', 'contract:submit', 'contract:freeze',
    ]);

    const otherRequirement = await createRequirement(app, projectId, 'wq-他人推进的分析');
    const ownedClaim = await request(app)
      .post('/api/v1/agent/work-queue/claim-next')
      .set(analyst.auth)
      .send({ projectId, workTypes: ['analysis'], targetId: otherRequirement.id });
    expect(ownedClaim.status).toBe(200);
    const submittedByOther = await request(app)
      .post(`/api/v1/requirements/${otherRequirement.id}/submit-review`)
      .set(otherAnalyst.auth);
    expect(submittedByOther.status).toBe(200);
    const stolenReceipt = await request(app)
      .post(`/api/v1/agent/work-queue/assignments/${ownedClaim.body.claim.assignmentId}/complete`)
      .set(analyst.auth);
    expect(stolenReceipt.status).toBe(409);
    expect(stolenReceipt.body.details.outcome.submittedByHolder).toBe(false);

    const requirement = await createRequirement(app, projectId, 'wq-待分析需求');
    const analysisClaim = await request(app)
      .post('/api/v1/agent/work-queue/claim-next')
      .set(analyst.auth)
      .send({ projectId, workTypes: ['analysis'], targetId: requirement.id });
    expect(analysisClaim.status).toBe(200);
    expect(analysisClaim.body.item.ref.type).toBe('requirement');
    const prematureAnalysis = await request(app)
      .post(`/api/v1/agent/work-queue/assignments/${analysisClaim.body.claim.assignmentId}/complete`)
      .set(analyst.auth);
    expect(prematureAnalysis.status).toBe(409);
    const submittedRequirement = await request(app)
      .post(`/api/v1/requirements/${requirement.id}/submit-review`)
      .set(analyst.auth);
    expect(submittedRequirement.status).toBe(200);
    const heldReceipt = findItem((await getQueue(analyst.auth)).items, 'analysis', requirement.id);
    expect(heldReceipt).toMatchObject({
      readiness: 'held',
      assignmentId: analysisClaim.body.claim.assignmentId,
      holder: { isMe: true },
    });
    const completedAnalysis = await request(app)
      .post(`/api/v1/agent/work-queue/assignments/${analysisClaim.body.claim.assignmentId}/complete`)
      .set(analyst.auth);
    expect(completedAnalysis.status).toBe(200);
    expect(completedAnalysis.body.status).toBe('completed');

    const requirementApproved = await request(app)
      .post('/api/v1/reviews')
      .set(reviewer2.auth)
      .send({ reviewRoundId: submittedRequirement.body.reviewRound.id, status: 'approved' });
    expect(requirementApproved.status).toBe(201);
    const feature = await createFeature(app, projectId, [requirement.id], 'wq-待设计功能点');
    const featureAnalysisClaim = await request(app)
      .post('/api/v1/agent/work-queue/claim-next')
      .set(analyst.auth)
      .send({ projectId, workTypes: ['analysis'], targetId: feature.id });
    expect(featureAnalysisClaim.status).toBe(200);
    expect(featureAnalysisClaim.body.item.ref).toMatchObject({ type: 'feature', id: feature.id });
    expect(featureAnalysisClaim.body.prompt).toContain(`/features/${feature.id}/stages/feature/submit-review`);
    const updatedFeature = await request(app)
      .patch(`/api/v1/features/${feature.id}`)
      .set(analyst.auth)
      .send({
        expectedVersion: feature.version,
        summary: '明确功能点边界和验收口径',
        structuredJson: { inScope: ['方案设计'], outOfScope: ['实现'] },
      });
    expect(updatedFeature.status).toBe(200);
    const submittedFeatureStage = await submitFeatureStage(feature.id, 'feature', analyst);
    const completedFeatureAnalysis = await request(app)
      .post(`/api/v1/agent/work-queue/assignments/${featureAnalysisClaim.body.claim.assignmentId}/complete`)
      .set(analyst.auth);
    expect(completedFeatureAnalysis.status).toBe(200);
    const featureApproved = await request(app)
      .post('/api/v1/reviews')
      .set(reviewer2.auth)
      .send({ reviewRoundId: submittedFeatureStage.reviewRound.id, status: 'approved' });
    expect(featureApproved.status).toBe(201);

    const designClaim = await request(app)
      .post('/api/v1/agent/work-queue/claim-next')
      .set(architect.auth)
      .send({ projectId, workTypes: ['design'], targetId: feature.id });
    expect(designClaim.status).toBe(200);
    expect(designClaim.body.item.ref.type).toBe('feature');
    expect(designClaim.body.prompt).toContain('freeze');
    expect(designClaim.body.prompt).toContain(`/features/${feature.id}/stages/design/submit-review`);
    const design = await request(app)
      .post('/api/v1/design-docs')
      .set(architect.auth)
      .send({ projectId, featureIds: [feature.id], title: 'wq-方案设计', markdown: '# 方案设计' });
    expect(design.status).toBe(201);
    const submittedDesign = await request(app)
      .post(`/api/v1/design-docs/${design.body.id}/submit-review`)
      .set(architect.auth);
    expect(submittedDesign.status).toBe(200);
    const contract = await request(app)
      .post('/api/v1/contracts')
      .set(architect.auth)
      .send({
        projectId,
        designDocId: design.body.id,
        contractType: 'api',
        name: 'wq-方案契约',
        schemaJson: { method: 'POST', path: '/api/wq/design' },
      });
    expect(contract.status).toBe(201);
    const submittedContract = await request(app)
      .post(`/api/v1/contracts/${contract.body.id}/submit-review`)
      .set(architect.auth);
    expect(submittedContract.status).toBe(200);
    for (const reviewRoundId of [submittedDesign.body.reviewRound.id, submittedContract.body.reviewRound.id]) {
      const decision = await request(app)
        .post('/api/v1/reviews')
        .set(reviewer2.auth)
        .send({ reviewRoundId, status: 'approved' });
      expect(decision.status).toBe(201);
    }
    const frozenDesign = await request(app)
      .post(`/api/v1/design-docs/${design.body.id}/freeze`)
      .set(architect.auth);
    expect(frozenDesign.status).toBe(200);
    const frozenContract = await request(app)
      .post(`/api/v1/contracts/${contract.body.id}/freeze`)
      .set(architect.auth);
    expect(frozenContract.status).toBe(200);
    expect(frozenContract.body.baseline.id).toBeTruthy();
    const submittedDesignStage = await submitFeatureStage(feature.id, 'design', architect);
    expect(submittedDesignStage.reviewRound.targetStage).toBe('design');
    const completedDesign = await request(app)
      .post(`/api/v1/agent/work-queue/assignments/${designClaim.body.claim.assignmentId}/complete`)
      .set(architect.auth);
    expect(completedDesign.status).toBe(200);
    expect(completedDesign.body.outcome.pendingDesignCount).toBe(0);
    expect(completedDesign.body.outcome.holderCurrentRoundCount).toBeGreaterThan(0);
    expect(completedDesign.body.outcome.holderStageRoundCount).toBeGreaterThan(0);
    const approvedDesignStage = await request(app)
      .post('/api/v1/reviews')
      .set(reviewer2.auth)
      .send({ reviewRoundId: submittedDesignStage.reviewRound.id, status: 'approved' });
    expect(approvedDesignStage.status).toBe(201);
  });

  it('Task 测试 → Feature verification → Feature acceptance → Task complete 四类工作逐级收口', async () => {
    const testCase = await createTestCase(app, tester, delivering.task.id as string, {
      title: '组合校验通过用例',
    });
    const run = await request(app)
      .post(`/api/v1/tasks/${delivering.task.id}/test-runs`)
      .set(tester.auth)
      .send({
        testCaseId: testCase.id,
        changesetId: delivering.changesetId,
        status: 'passed',
        actualResult: '完整验收前置测试通过',
    });
    expect(run.status).toBe(201);

    const blockedVerification = findItem(
      (await getQueue(tester.auth)).items,
      'test',
      delivering.featureId,
    );
    expect(blockedVerification?.readiness).toBe('blocked');
    expect(blockedVerification?.blockedBy).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'PRIOR_WORK_ASSIGNMENT_ACTIVE' })]),
    );

    const testReceipt = await request(app)
      .post(`/api/v1/agent/work-queue/assignments/${testAssignmentId}/complete`)
      .set(tester.auth);
    expect(testReceipt.status).toBe(200);
    expect(testReceipt.body.outcome).toMatchObject({
      requiredCount: 1,
      passedCount: 1,
      holderContributed: true,
    });

    const verificationClaim = await request(app)
      .post('/api/v1/agent/work-queue/claim-next')
      .set(tester.auth)
      .send({ projectId, workTypes: ['test'], targetId: delivering.featureId });
    expect(verificationClaim.status).toBe(200);
    expect(verificationClaim.body.item).toMatchObject({
      ref: { type: 'feature', id: delivering.featureId },
      extra: { assignmentKind: 'verification_stage_close', targetStage: 'verification' },
    });
    expect(verificationClaim.body.prompt).toContain('/stages/verification/submit-review');
    const verificationStage = await submitFeatureStage(delivering.featureId, 'verification', tester);
    const verificationReviewClaim = await request(app)
      .post('/api/v1/agent/work-queue/claim-next')
      .set(reviewer2.auth)
      .send({ projectId, workTypes: ['review'], targetId: delivering.featureId });
    expect(verificationReviewClaim.status).toBe(200);
    expect(verificationReviewClaim.body.contextRef).toBe(
      `/api/v1/review-rounds/${verificationStage.reviewRound.id}/feature-stage-context`,
    );
    expect(verificationReviewClaim.body.prompt).toContain(verificationReviewClaim.body.contextRef);
    const releasedVerificationReview = await request(app)
      .post(`/api/v1/agent/work-queue/assignments/${verificationReviewClaim.body.claim.assignmentId}/release`)
      .set(reviewer2.auth);
    expect(releasedVerificationReview.status).toBe(200);
    const verificationApproved = await request(app)
      .post('/api/v1/reviews')
      .set(reviewer2.auth)
      .send({ reviewRoundId: verificationStage.reviewRound.id, status: 'approved' });
    expect(verificationApproved.status).toBe(201);
    const blockedAcceptanceStage = findItem(
      (await getQueue()).items,
      'acceptance',
      delivering.featureId,
    );
    expect(blockedAcceptanceStage?.readiness).toBe('blocked');
    expect(blockedAcceptanceStage?.blockedBy).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'PRIOR_WORK_ASSIGNMENT_ACTIVE' })]),
    );
    const verificationReceipt = await request(app)
      .post(`/api/v1/agent/work-queue/assignments/${verificationClaim.body.claim.assignmentId}/complete`)
      .set(tester.auth);
    expect(verificationReceipt.status).toBe(200);
    expect(verificationReceipt.body.outcome.submittedByHolder).toBe(true);

    // 其他 fixture 与同一 Git 文件 scope 形成的真实冲突必须先由治理动作确认，不能绕过验收门。
    const openConflicts = await request(app)
      .get(`/api/v1/graph/projects/${projectId}/conflicts`)
      .query({ status: 'open', pageSize: 100 })
      .set(reviewer2.auth);
    expect(openConflicts.status).toBe(200);
    const relatedConflicts = openConflicts.body.items.filter(
      (conflict: { taskIds: string[] }) => conflict.taskIds.includes(delivering.task.id as string),
    );
    for (const conflict of relatedConflicts) {
      const acknowledged = await request(app)
        .post(`/api/v1/conflicts/${conflict.id}/acknowledge`)
        .set(reviewer2.auth)
        .send({ note: '测试夹具中的共享 Git scope 已人工协调' });
      expect(acknowledged.status).toBe(200);
    }

    const acceptorOwner = await registerMember(app, projectId, 'wq-acceptor-owner', 'developer');
    const acceptor = await createBoundWorkAgent(acceptorOwner, 'wq-acceptor', 'acceptor', [
      'feature:read', 'task:read', 'task:complete',
    ]);
    const poisoner = await createBoundWorkAgent(acceptorOwner, 'wq-acceptance-poisoner', 'developer', [
      'task:read', 'task:complete',
    ]);

    const acceptanceStageClaim = await request(app)
      .post('/api/v1/agent/work-queue/claim-next')
      .set(acceptor.auth)
      .send({ projectId, workTypes: ['acceptance'], targetId: delivering.featureId });
    expect(acceptanceStageClaim.status).toBe(200);
    expect(acceptanceStageClaim.body.item).toMatchObject({
      ref: { type: 'feature', id: delivering.featureId },
      extra: { assignmentKind: 'acceptance_stage_close', targetStage: 'acceptance' },
    });
    expect(acceptanceStageClaim.body.prompt).toContain('effectiveStatus=approved 且 isCurrent=true');
    expect(acceptanceStageClaim.body.prompt).toContain('/stages/acceptance/submit-review');
    const acceptanceStage = await submitFeatureStage(delivering.featureId, 'acceptance', acceptor);
    const acceptanceApproved = await request(app)
      .post('/api/v1/reviews')
      .set(reviewer2.auth)
      .send({ reviewRoundId: acceptanceStage.reviewRound.id, status: 'approved' });
    expect(acceptanceApproved.status).toBe(201);
    const blockedTaskComplete = findItem(
      (await getQueue(acceptor.auth)).items,
      'acceptance',
      delivering.task.id as string,
    );
    expect(blockedTaskComplete?.readiness).toBe('blocked');
    expect(blockedTaskComplete?.blockedBy).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'PRIOR_WORK_ASSIGNMENT_ACTIVE' })]),
    );
    const acceptanceStageReceipt = await request(app)
      .post(`/api/v1/agent/work-queue/assignments/${acceptanceStageClaim.body.claim.assignmentId}/complete`)
      .set(acceptor.auth);
    expect(acceptanceStageReceipt.status).toBe(200);
    expect(acceptanceStageReceipt.body.outcome.submittedByHolder).toBe(true);

    const selfQueue = await getQueue();
    const selfComplete = findItem(selfQueue.items, 'acceptance', delivering.task.id as string);
    expect(selfComplete).toMatchObject({
      notClaimableReason: 'self',
      extra: { assignmentKind: 'task_complete' },
    });
    const poisoned = await request(app)
      .post('/api/v1/agent/work-queue/claim-next')
      .set(poisoner.auth)
      .send({ projectId, workTypes: ['acceptance'], targetId: delivering.task.id });
    expect(poisoned.status).toBe(403);
    const accountReviewerClaim = await request(app)
      .post('/api/v1/agent/work-queue/claim-next')
      .set(reviewer2.auth)
      .send({ projectId, workTypes: ['acceptance'], targetId: delivering.task.id });
    expect(accountReviewerClaim.status).toBe(200);
    const accountReviewerRelease = await request(app)
      .post(`/api/v1/agent/work-queue/assignments/${accountReviewerClaim.body.claim.assignmentId}/release`)
      .set(reviewer2.auth)
      .send({});
    expect(accountReviewerRelease.status).toBe(200);
    const acceptanceClaim = await request(app)
      .post('/api/v1/agent/work-queue/claim-next')
      .set(acceptor.auth)
      .send({ projectId, workTypes: ['acceptance'], targetId: delivering.task.id });
    expect(acceptanceClaim.status).toBe(200);
    expect(acceptanceClaim.body.item.extra.assignmentKind).toBe('task_complete');
    expect(acceptanceClaim.body.prompt).toContain(`/tasks/${delivering.task.id}/complete`);
    expect(acceptanceClaim.body.prompt).toContain('业务命令成功后');

    const prematureReceipt = await request(app)
      .post(`/api/v1/agent/work-queue/assignments/${acceptanceClaim.body.claim.assignmentId}/complete`)
      .set(acceptor.auth);
    expect(prematureReceipt.status).toBe(409);
    const wrongPrincipal = await request(app)
      .post(`/api/v1/tasks/${delivering.task.id}/complete`)
      .set(acceptorOwner.auth);
    expect(wrongPrincipal.status).toBe(403);
    const completed = await request(app)
      .post(`/api/v1/tasks/${delivering.task.id}/complete`)
      .set(acceptor.auth);
    expect(completed.status).toBe(200);
    expect(completed.body.status).toBe('done');
    const activeAssignment = (
      await getPool().query(`SELECT status FROM work_assignments WHERE id = $1`, [
        acceptanceClaim.body.claim.assignmentId,
      ])
    ).rows[0];
    expect(activeAssignment.status).toBe('active');
    const completedReceipt = await request(app)
      .post(`/api/v1/agent/work-queue/assignments/${acceptanceClaim.body.claim.assignmentId}/complete`)
      .set(acceptor.auth);
    expect(completedReceipt.status).toBe(200);
    expect(completedReceipt.body.outcome.status).toBe('done');
    const assignment = (
      await getPool().query(`SELECT status FROM work_assignments WHERE id = $1`, [
        acceptanceClaim.body.claim.assignmentId,
      ])
    ).rows[0];
    expect(assignment.status).toBe('completed');
  });
});
