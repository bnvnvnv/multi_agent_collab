import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createTestApp, destroyTestApp, DEV_AUTH, seedIds } from '../../test/setup.js';
import { getPool } from '../../database/db.js';
import { recycleExpiredEnvironments } from './test-env.controller.js';
import {
  registerMember,
  createTestCase,
  approveFeatureStage,
  prepareInProgressTask,
  submitChangeset,
  submitReviewDecision,
  type Actor,
} from '../../test/helpers.js';

let app: Express;
let projectId: string;
let reviewer: Actor;
let tester: Actor;
let baseTaskId: string;
let baseTestCaseId: string;
let snapshotId: string;
const originalTestEnvProvider = process.env.TEST_ENV_PROVIDER;

beforeAll(async () => {
  delete process.env.TEST_ENV_PROVIDER;
  app = await createTestApp();
  projectId = (await seedIds()).projectId;
  reviewer = await registerMember(app, projectId, 'env-reviewer');
  tester = await registerMember(app, projectId, 'env-tester', 'tester');
  // 环境领取/快照关联的基础任务与用例也必须经过真实 development 阶段门禁。
  const prepared = await prepareDevelopmentApproved(
    'env-base',
    { impactAreas: [{ areaType: 'api', areaKey: 'POST:/api/env/base', changeType: 'create' }] },
    ['api:POST:/api/env/base'],
  );
  baseTaskId = prepared.task.id;
  const tc = await createTestCase(app, tester, baseTaskId, { title: 'env-基础用例' });
  baseTestCaseId = tc.id;
});
afterAll(async () => {
  if (originalTestEnvProvider === undefined) delete process.env.TEST_ENV_PROVIDER;
  else process.env.TEST_ENV_PROVIDER = originalTestEnvProvider;
  await destroyTestApp();
});

async function prepareDevelopmentApproved(
  title: string,
  overrides: Record<string, unknown> = {},
  changedAreas?: string[],
) {
  const prepared = await prepareInProgressTask(app, projectId, reviewer, title, overrides);
  const changeset = await submitChangeset(
    app,
    prepared.task.id,
    prepared.contextSnapshotId,
    changedAreas ? { changedAreas } : {},
  );
  await submitReviewDecision(app, reviewer, changeset.reviewRound.id, 'approved');
  await approveFeatureStage(app, reviewer, prepared.feature.id, 'development');
  return { ...prepared, changeset };
}

async function claimEnv(overrides: Record<string, unknown> = {}) {
  return request(app).post('/api/v1/test-environments/claim').set(DEV_AUTH).send({ taskId: baseTaskId, ...overrides });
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

describe('未配置真实 provider 时诚实降级', () => {
  it('所有环境操作返回 501，且不修改环境元数据', async () => {
    const env = (
      await getPool().query(`SELECT * FROM test_environments WHERE project_id = $1 ORDER BY name LIMIT 1`, [projectId])
    ).rows[0];
    const responses = [
      await claimEnv({ requiredSnapshotId: snapshotId }),
      await request(app).get(`/api/v1/test-environments/${env.id}/credentials`).set(DEV_AUTH),
      await request(app)
        .post(`/api/v1/test-environments/${env.id}/apply-snapshot`)
        .set(DEV_AUTH)
        .send({ snapshotId }),
      await request(app).post(`/api/v1/test-environments/${env.id}/release`).set(DEV_AUTH).send({}),
      await request(app).post(`/api/v1/test-environments/${env.id}/lease/heartbeat`).set(DEV_AUTH).send({}),
    ];
    for (const response of responses) {
      expect(response.status).toBe(501);
      expect(response.body.code).toBe('CAPABILITY_NOT_CONFIGURED');
      expect(response.body.details).toMatchObject({
        capability: 'test_environment_operations',
        configurationKey: 'TEST_ENV_PROVIDER',
        configured: false,
        reason: 'provider_not_configured',
      });
    }
    const stored = (await getPool().query(`SELECT * FROM test_environments WHERE id = $1`, [env.id])).rows[0];
    expect(stored.status).toBe(env.status);
    expect(stored.current_snapshot_id).toBe(env.current_snapshot_id);
    expect(stored.leased_by_account_id).toBe(env.leased_by_account_id);
    expect(stored.credentials).toEqual(env.credentials);
  });

  it('环境列表保持可读，数据库拒绝无真实 Provider 资源的伪 in_use 状态', async () => {
    const env = (
      await getPool().query(
        `SELECT id FROM test_environments WHERE project_id = $1 ORDER BY name LIMIT 1`,
        [projectId],
      )
    ).rows[0];
    await expect(
      getPool().query(
        `UPDATE test_environments SET status = 'in_use', lease_expires_at = now() - interval '1 minute'
          WHERE id = $1`,
        [env.id],
      ),
    ).rejects.toThrow('test_environments_real_in_use_shape');
    const list = await request(app)
      .get('/api/v1/test-environments')
      .query({ projectId, pageSize: 50 })
      .set(DEV_AUTH);
    expect(list.status).toBe(200);
    expect(list.body.items.map((item: { id: string }) => item.id)).toContain(env.id);
    const stored = (await getPool().query(`SELECT status FROM test_environments WHERE id = $1`, [env.id])).rows[0];
    expect(stored.status).toBe('available');
  });

  it('显式 recycle 同样 fail closed', async () => {
    await expect(recycleExpiredEnvironments(projectId)).rejects.toMatchObject({
      code: 'CAPABILITY_NOT_CONFIGURED',
      httpStatus: 501,
      details: expect.objectContaining({ reason: 'provider_not_configured' }),
    });
  });

  it('未知 TEST_ENV_PROVIDER 仍返回 501，不会重新启用旧模拟路径', async () => {
    process.env.TEST_ENV_PROVIDER = 'docker';
    try {
      const response = await claimEnv();
      expect(response.status).toBe(501);
      expect(response.body.code).toBe('CAPABILITY_NOT_CONFIGURED');
      expect(response.body.details).toMatchObject({
        requestedProvider: 'docker',
        configured: true,
        reason: 'provider_not_implemented',
      });
    } finally {
      delete process.env.TEST_ENV_PROVIDER;
    }
  });
});

describe('复现包与执行能力', () => {
  it('复现包元数据可创建和读取；reproduce 未接 provider 时返回 501', async () => {
    const prepared = await prepareDevelopmentApproved(
      'env-repro',
      { impactAreas: [{ areaType: 'api', areaKey: 'POST:/api/env/repro', changeType: 'create' }] },
      ['api:POST:/api/env/repro'],
    );
    const cs = prepared.changeset;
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
    expect(reproduced.status).toBe(501);
    expect(reproduced.body.code).toBe('CAPABILITY_NOT_CONFIGURED');
    expect(reproduced.body).not.toHaveProperty('reproduced');
  });
});
