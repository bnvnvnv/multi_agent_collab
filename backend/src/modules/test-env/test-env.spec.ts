import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createTestApp, destroyTestApp, DEV_AUTH, seedIds } from '../../test/setup.js';
import { getPool } from '../../database/db.js';
import { recycleExpiredEnvironments } from './test-env.controller.js';
import {
  registerMember,
  createRequirement,
  approveRequirement,
  createFeature,
  createTask,
  createTestCase,
  prepareInProgressTask,
  submitChangeset,
  type Actor,
} from '../../test/helpers.js';

let app: Express;
let projectId: string;
let reviewer: Actor;
let tester: Actor;
let baseTaskId: string;
let baseTestCaseId: string;
let snapshotId: string;

beforeAll(async () => {
  app = await createTestApp();
  projectId = (await seedIds()).projectId;
  reviewer = await registerMember(app, projectId, 'env-reviewer');
  tester = await registerMember(app, projectId, 'env-tester', 'tester');
  // 环境领取/快照关联的基础任务与用例
  const task = await createTask(app, projectId, [await preparedFeatureId('env-base')], {
    title: 'env-基础任务',
    impactAreas: [{ areaType: 'api', areaKey: 'POST:/api/env/base', changeType: 'create' }],
  });
  baseTaskId = task.id;
  const tc = await createTestCase(app, null, baseTaskId, { title: 'env-基础用例' });
  baseTestCaseId = tc.id;
});
afterAll(destroyTestApp);

async function preparedFeatureId(title: string) {
  const requirement = await createRequirement(app, projectId, `${title}-需求`);
  const feature = await createFeature(app, projectId, [requirement.id], `${title}-功能点`);
  await approveRequirement(app, reviewer, requirement.id);
  return feature.id as string;
}

async function claimEnv(overrides: Record<string, unknown> = {}) {
  return request(app).post('/api/v1/test-environments/claim').set(DEV_AUTH).send({ taskId: baseTaskId, ...overrides });
}

async function releaseEnv(environmentId: string) {
  const res = await request(app).post(`/api/v1/test-environments/${environmentId}/release`).set(DEV_AUTH).send({});
  expect(res.status).toBe(200);
  return res.body;
}

describe('数据快照与生成器', () => {
  it('POST/GET /test-cases/{id}/data-snapshots：快照 CRUD', async () => {
    const created = await request(app)
      .post(`/api/v1/test-cases/${baseTestCaseId}/data-snapshots`)
      .set(DEV_AUTH)
      .send({
        name: '并发核销数据',
        description: '库存 100 张券',
        datasets: [
          { table: 'coupons', format: 'sql', data: "INSERT INTO coupons VALUES ('c1','TEST',100,100);", rowCount: 1 },
        ],
        mocks: [{ service: 'payment', endpoint: '/api/pay', method: 'POST', mockResponse: { success: true } }],
      });
    expect(created.status).toBe(201);
    expect(created.body.testCaseId).toBe(baseTestCaseId);
    expect(created.body.datasets.length).toBe(1);
    expect(created.body.mocks[0].service).toBe('payment');
    snapshotId = created.body.id;

    const list = await request(app)
      .get(`/api/v1/test-cases/${baseTestCaseId}/data-snapshots`)
      .query({ pageSize: 50 })
      .set(DEV_AUTH);
    expect(list.status).toBe(200);
    expect(list.body.items.map((s: { id: string }) => s.id)).toContain(snapshotId);
    // 审计留痕
    const audit = (
      await getPool().query(
        `SELECT count(*)::int AS n FROM test_data_audit_logs WHERE snapshot_id = $1 AND action = 'snapshot_created'`,
        [snapshotId],
      )
    ).rows[0].n;
    expect(audit).toBe(1);
  });

  it('POST /test-data/generate：规则引擎生成行数组，saveAsSnapshot 落快照', async () => {
    const res = await request(app).post('/api/v1/test-data/generate').set(DEV_AUTH).send({
      testCaseId: baseTestCaseId,
      generators: [
        {
          table: 'users',
          count: 5,
          rules: [
            { column: 'id', type: 'uuid' },
            { column: 'code', type: 'sequence', config: { prefix: 'user-', start: 1, padding: 3 } },
            { column: 'status', type: 'enum', config: { values: ['active', 'frozen'] } },
            { column: 'amount', type: 'number', config: { min: 1, max: 9 } },
            { column: 'created_at', type: 'date', config: { daysBack: 7 } },
            { column: 'kind', type: 'fixed', config: { value: 'vip' } },
          ],
        },
        {
          table: 'coupons',
          count: 3,
          rules: [
            { column: 'id', type: 'uuid' },
            { column: 'user_id', type: 'reference', config: { table: 'users', column: 'id' } },
          ],
        },
      ],
      saveAsSnapshot: true,
      snapshotName: '压测数据集',
    });
    expect(res.status).toBe(201);
    expect(res.body.generated.length).toBe(2);
    const users = res.body.generated[0];
    expect(users.rowCount).toBe(5);
    expect(users.rows[0].id).toMatch(/^[0-9a-f-]{36}$/);
    expect(users.rows[0].code).toBe('user-001');
    expect(users.rows[1].code).toBe('user-002');
    expect(['active', 'frozen']).toContain(users.rows[0].status);
    expect(users.rows[0].amount).toBeGreaterThanOrEqual(1);
    expect(users.rows[0].kind).toBe('vip');
    // reference 规则引用了 users 的 id
    const userIds = users.rows.map((r: { id: string }) => r.id);
    expect(userIds).toContain(res.body.generated[1].rows[0].user_id);
    expect(res.body.snapshotId).toBeTruthy();
    const stored = (
      await getPool().query(`SELECT * FROM test_data_snapshots WHERE id = $1`, [res.body.snapshotId])
    ).rows[0];
    expect(stored.name).toBe('压测数据集');
  });
});

describe('环境领取与一次性凭证', () => {
  it('claim：响应不含凭证只给 credentialsEndpoint；无可用 → 409 ENVIRONMENT_NOT_AVAILABLE', async () => {
    // seed 共 3 个环境，全部领完
    const first = await claimEnv({ requiredSnapshotId: snapshotId });
    expect(first.status).toBe(200);
    expect(first.body.environmentId).toBeTruthy();
    expect(first.body.credentialsEndpoint).toBe(`/api/v1/test-environments/${first.body.environmentId}/credentials`);
    expect(first.body.leaseExpiresAt).toBeTruthy();
    expect(first.body.snapshotApplied).toBe(true);
    expect(JSON.stringify(first.body)).not.toContain('password');

    const second = await claimEnv();
    const third = await claimEnv();
    expect(second.status).toBe(200);
    expect(third.status).toBe(200);
    const fourth = await claimEnv();
    expect(fourth.status).toBe(409);
    expect(fourth.body.code).toBe('ENVIRONMENT_NOT_AVAILABLE');

    // 状态过滤列表
    const inUse = await request(app)
      .get('/api/v1/test-environments')
      .query({ projectId, status: 'in_use', pageSize: 50 })
      .set(DEV_AUTH);
    expect(inUse.body.total).toBe(3);
    expect(inUse.body.items[0].claimedBy).toBe('demo-owner');
    expect(JSON.stringify(inUse.body)).not.toContain('password');

    // 一次性凭证：首次 200，再次 409 CREDENTIALS_ALREADY_ISSUED，非持有者 403
    const envId = first.body.environmentId as string;
    const cred1 = await request(app).get(`/api/v1/test-environments/${envId}/credentials`).set(DEV_AUTH);
    expect(cred1.status).toBe(200);
    expect(cred1.body.database.username).toMatch(/^tu_/);
    expect(cred1.body.database.password).toBeTruthy();
    expect(cred1.body.issuedAt).toBeTruthy();
    const cred2 = await request(app).get(`/api/v1/test-environments/${envId}/credentials`).set(DEV_AUTH);
    expect(cred2.status).toBe(409);
    expect(cred2.body.code).toBe('CREDENTIALS_ALREADY_ISSUED');
    const credOther = await request(app).get(`/api/v1/test-environments/${envId}/credentials`).set(reviewer.auth);
    expect(credOther.status).toBe(403);
    // 审计
    const audit = (
      await getPool().query(
        `SELECT count(*)::int AS n FROM test_data_audit_logs WHERE environment_id = $1 AND action = 'credentials_issued'`,
        [envId],
      )
    ).rows[0].n;
    expect(audit).toBe(1);

    // 释放：凭证轮换（重新生成、issued_at 置 NULL），环境回 available
    const beforeRelease = (
      await getPool().query(`SELECT credentials FROM test_environments WHERE id = $1`, [envId])
    ).rows[0];
    const released = await releaseEnv(envId);
    expect(released.status).toBe('available');
    expect(released.claimedBy).toBeNull();
    const afterRelease = (
      await getPool().query(`SELECT credentials, credentials_issued_at, leased_by_account_id FROM test_environments WHERE id = $1`, [envId])
    ).rows[0];
    expect(afterRelease.credentials.password).not.toBe(beforeRelease.credentials.password);
    expect(afterRelease.credentials_issued_at).toBeNull();
    expect(afterRelease.leased_by_account_id).toBeNull();
    await releaseEnv(second.body.environmentId);
    await releaseEnv(third.body.environmentId);
  });

  it('claim 优先匹配 tags', async () => {
    const tagged = (
      await getPool().query(
        `UPDATE test_environments SET tags = ARRAY['mysql','integration'] WHERE project_id = $1 AND status = 'available'
         AND id = (SELECT id FROM test_environments WHERE project_id = $1 AND status = 'available' ORDER BY name DESC LIMIT 1)
         RETURNING id`,
        [projectId],
      )
    ).rows[0];
    const res = await claimEnv({ tags: ['mysql'] });
    expect(res.status).toBe(200);
    expect(res.body.environmentId).toBe(tagged.id);
    await releaseEnv(tagged.id);
    await getPool().query(`UPDATE test_environments SET tags = '{}' WHERE id = $1`, [tagged.id]);
  });
});

describe('apply-snapshot / heartbeat / 过期回收', () => {
  it('apply-snapshot：校验持有者与快照存在，更新 current_snapshot_id 并写审计', async () => {
    const claimed = await claimEnv();
    const envId = claimed.body.environmentId as string;

    const applied = await request(app)
      .post(`/api/v1/test-environments/${envId}/apply-snapshot`)
      .set(DEV_AUTH)
      .send({ snapshotId });
    expect(applied.status).toBe(200);
    expect(applied.body.snapshotId).toBe(snapshotId);
    expect(applied.body.validated).toBe(true);
    const stored = (
      await getPool().query(`SELECT current_snapshot_id FROM test_environments WHERE id = $1`, [envId])
    ).rows[0];
    expect(stored.current_snapshot_id).toBe(snapshotId);
    const audit = (
      await getPool().query(
        `SELECT count(*)::int AS n FROM test_data_audit_logs WHERE environment_id = $1 AND action = 'snapshot_applied'`,
        [envId],
      )
    ).rows[0].n;
    expect(audit).toBe(1);

    // 非持有者 → 403；快照不存在 → 404
    const other = await request(app)
      .post(`/api/v1/test-environments/${envId}/apply-snapshot`)
      .set(reviewer.auth)
      .send({ snapshotId });
    expect(other.status).toBe(403);
    const missing = await request(app)
      .post(`/api/v1/test-environments/${envId}/apply-snapshot`)
      .set(DEV_AUTH)
      .send({ snapshotId: '00000000-0000-0000-0000-000000000003' });
    expect(missing.status).toBe(404);
    await releaseEnv(envId);
  });

  it('heartbeat 续租；租约过期 → 409 ENVIRONMENT_LEASE_EXPIRED 且环境被回收为 available', async () => {
    const claimed = await claimEnv({ leaseDuration: 3600 });
    const envId = claimed.body.environmentId as string;

    const beat = await request(app)
      .post(`/api/v1/test-environments/${envId}/lease/heartbeat`)
      .set(DEV_AUTH)
      .send({ leaseDuration: 7200 });
    expect(beat.status).toBe(200);
    expect(beat.body.environmentId).toBe(envId);
    expect(beat.body.taskId).toBe(baseTaskId);
    expect(new Date(beat.body.leaseExpiresAt).getTime()).toBeGreaterThan(
      new Date(claimed.body.leaseExpiresAt).getTime(),
    );

    // 模拟过期 → 心跳拒绝并回收
    await getPool().query(`UPDATE test_environments SET lease_expires_at = now() - interval '1 minute' WHERE id = $1`, [envId]);
    const expired = await request(app)
      .post(`/api/v1/test-environments/${envId}/lease/heartbeat`)
      .set(DEV_AUTH)
      .send({});
    expect(expired.status).toBe(409);
    expect(expired.body.code).toBe('ENVIRONMENT_LEASE_EXPIRED');
    const env = (
      await getPool().query(`SELECT status, leased_by_account_id FROM test_environments WHERE id = $1`, [envId])
    ).rows[0];
    expect(env.status).toBe('available');
    expect(env.leased_by_account_id).toBeNull();
  });

  it('recycleExpiredEnvironments()：list/claim 前惰性回收过期租约并写审计', async () => {
    const claimed = await claimEnv();
    const envId = claimed.body.environmentId as string;
    const auditBefore = (
      await getPool().query(
        `SELECT count(*)::int AS n FROM test_data_audit_logs WHERE environment_id = $1 AND action = 'lease_expired_recycled'`,
        [envId],
      )
    ).rows[0].n;
    await getPool().query(`UPDATE test_environments SET lease_expires_at = now() - interval '5 minutes' WHERE id = $1`, [envId]);

    const recycled = await recycleExpiredEnvironments(projectId);
    expect(recycled).toBe(1);
    const auditAfter = (
      await getPool().query(
        `SELECT count(*)::int AS n FROM test_data_audit_logs WHERE environment_id = $1 AND action = 'lease_expired_recycled'`,
        [envId],
      )
    ).rows[0].n;
    expect(auditAfter).toBe(auditBefore + 1);

    // 再次过期后走 GET 列表触发惰性回收
    const again = await claimEnv();
    await getPool().query(`UPDATE test_environments SET lease_expires_at = now() - interval '5 minutes' WHERE id = $1`, [
      again.body.environmentId,
    ]);
    const list = await request(app)
      .get('/api/v1/test-environments')
      .query({ projectId, status: 'available', pageSize: 50 })
      .set(DEV_AUTH);
    expect(list.status).toBe(200);
    expect(list.body.items.map((e: { id: string }) => e.id)).toContain(again.body.environmentId);
  });
});

describe('复现包与复现指引', () => {
  it('失败 test run → 复现包（快照/commit/命令/步骤）；reproduce 返回指引不真执行', async () => {
    const prepared = await prepareInProgressTask(app, projectId, reviewer, 'env-repro', {
      impactAreas: [{ areaType: 'api', areaKey: 'POST:/api/env/repro', changeType: 'create' }],
    });
    const cs = await submitChangeset(app, prepared.task.id, prepared.contextSnapshotId, {
      changedAreas: ['api:POST:/api/env/repro'],
    });
    const tc = await createTestCase(app, tester, prepared.task.id, { title: 'env-repro-用例' });
    await request(app)
      .post(`/api/v1/test-cases/${tc.id}/data-snapshots`)
      .set(DEV_AUTH)
      .send({ name: 'repro-快照', datasets: [{ table: 't', format: 'json', data: '[]', rowCount: 0 }] });
    const run = await request(app)
      .post(`/api/v1/tasks/${prepared.task.id}/test-runs`)
      .set(tester.auth)
      .send({
        testCaseId: tc.id, changesetId: cs.id, status: 'failed',
        failureReason: '库存扣减为负', reproduceCommand: 'npm test -- coupon.spec.ts',
      });
    expect(run.status).toBe(201);

    const created = await request(app)
      .post(`/api/v1/test-runs/${run.body.id}/reproduction-package`)
      .set(DEV_AUTH)
      .send({});
    expect(created.status).toBe(201);
    expect(created.body.testRunId).toBe(run.body.id);
    expect(created.body.changesetId).toBe(cs.id);
    expect(created.body.commitSha).toBeTruthy();
    expect(created.body.snapshotId).toBeTruthy();
    expect(created.body.reproduceCommand).toBe('npm test -- coupon.spec.ts');
    expect(created.body.failure.errorMessage).toBe('库存扣减为负');
    expect(created.body.reproductionSteps.length).toBeGreaterThanOrEqual(4);

    // 幂等：同 test run 再建 → 返回已有包（200）
    const repeat = await request(app)
      .post(`/api/v1/test-runs/${run.body.id}/reproduction-package`)
      .set(DEV_AUTH)
      .send({});
    expect(repeat.status).toBe(200);
    expect(repeat.body.id).toBe(created.body.id);

    const fetched = await request(app)
      .get(`/api/v1/test-runs/${run.body.id}/reproduction-package`)
      .set(DEV_AUTH);
    expect(fetched.status).toBe(200);
    expect(fetched.body.id).toBe(created.body.id);

    const reproduced = await request(app)
      .post('/api/v1/test-runs/reproduce')
      .set(DEV_AUTH)
      .send({ testRunId: run.body.id });
    expect(reproduced.status).toBe(201);
    expect(reproduced.body.reproduced).toBe(true);
    expect(reproduced.body.newTestRunId).toBeNull();
    expect(reproduced.body.instructions.length).toBeGreaterThan(0);
    expect(reproduced.body.instructions.join('\n')).toContain('npm test -- coupon.spec.ts');
  });
});
