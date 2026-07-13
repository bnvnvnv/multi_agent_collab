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
  createContract,
  createTask,
  prepareFeatureDesignApproved,
  type Actor,
} from '../../test/helpers.js';

let app: Express;
let projectId: string;
let reviewer: Actor;

beforeAll(async () => {
  app = await createTestApp();
  projectId = (await seedIds()).projectId;
  reviewer = await registerMember(app, projectId, 'split-reviewer');
});
afterAll(destroyTestApp);

async function preparedFeatureId(title: string) {
  const requirement = await createRequirement(app, projectId, `${title}-需求`);
  await approveRequirement(app, reviewer, requirement.id);
  const feature = await createFeature(app, projectId, [requirement.id], `${title}-功能点`);
  return feature.id as string;
}

async function preparedDevelopmentFeatureId(title: string) {
  const prepared = await prepareFeatureDesignApproved(app, projectId, reviewer, title);
  return prepared.feature.id as string;
}

interface Draft {
  taskName: string; goal: string; description: string;
  boundary: { inScope: string[]; outOfScope: string[] };
  completionCriteria: string[]; testRequirements: string[]; estimatedComplexity: string; estimatedHours: number;
  impactAreas: Array<{ areaType: string; areaKey: string; changeType: string }>;
  dependencies: string[]; suggestedDependencies: string[]; reasoning: string;
}

describe('POST /design-docs/{id}/suggest-split', () => {
  it('缺少结构化设计和契约时拒绝生成可创建的占位草案', async () => {
    const featureId = await preparedFeatureId('ss-missing-evidence');
    const design = await createDesignDoc(app, projectId, [featureId], 'ss-无拆分依据设计');

    const res = await request(app).post(`/api/v1/design-docs/${design.id}/suggest-split`).set(DEV_AUTH).send({});

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('WORKFLOW_STAGE_EVIDENCE_INCOMPLETE');
    expect(res.body.message).toContain('结构化设计或契约');
    expect(res.body.details).toMatchObject({
      stage: 'split',
      designDocId: design.id,
      designVersion: design.version,
      missingConditions: ['structured_design_or_contract'],
    });
    expect(res.body.strategies).toBeUndefined();
  });

  it('按契约类型生成可交付任务草案并内嵌测试要求；api 依赖 data', async () => {
    const featureId = await preparedFeatureId('ss-contract');
    const design = await createDesignDoc(app, projectId, [featureId], 'ss-契约设计');
    await createContract(app, projectId, design.id, 'ss-核销接口'); // api 契约
    const dataContract = await request(app).post('/api/v1/contracts').set(DEV_AUTH).send({
      projectId, designDocId: design.id, contractType: 'data', name: 'coupon_inventory', schemaJson: { table: 'coupon_inventory' },
    });
    expect(dataContract.status).toBe(201);

    const res = await request(app).post(`/api/v1/design-docs/${design.id}/suggest-split`).set(DEV_AUTH).send({});
    expect(res.status).toBe(200);
    expect(res.body.designDocId).toBe(design.id);
    expect(res.body.designVersion).toBeGreaterThanOrEqual(1);
    expect(res.body.recommended).toBe('by_api');
    const strategy = res.body.strategies[0];
    expect(strategy.strategy).toBe('by_api');
    expect(strategy.taskCount).toBe(strategy.suggestions.length);
    const drafts = strategy.suggestions as Draft[];
    // api 契约 → 接口任务；data 契约 → 表结构任务；测试要求归属各实现任务。
    const apiDraft = drafts.find((d) => d.impactAreas.some((a) => a.areaType === 'api'))!;
    const dataDraft = drafts.find((d) => d.impactAreas.some((a) => a.areaType === 'table'))!;
    expect(apiDraft).toBeTruthy();
    expect(dataDraft).toBeTruthy();
    expect(drafts).toHaveLength(2);
    expect(drafts.some((d) => d.taskName.startsWith('测试'))).toBe(false);
    // 任务草案字段完整性（可直接用于 POST /tasks 的契约要素）
    for (const d of drafts) {
      expect(d.goal).toBeTruthy();
      expect(d.boundary.inScope.length).toBeGreaterThan(0);
      expect(Array.isArray(d.boundary.outOfScope)).toBe(true);
      expect(d.completionCriteria.length).toBeGreaterThan(0);
      expect(d.testRequirements.length).toBeGreaterThan(0);
      expect(d.impactAreas.length).toBeGreaterThan(0);
      expect(typeof d.estimatedHours).toBe('number');
      expect(['simple', 'medium', 'complex']).toContain(d.estimatedComplexity);
      expect(Array.isArray(d.suggestedDependencies)).toBe(true);
      expect(d.reasoning).toBeTruthy();
    }
    // api 任务依赖表结构任务；每个实现任务携带自己的测试要求。
    expect(apiDraft.suggestedDependencies).toContain(dataDraft.taskName);
    expect(apiDraft.testRequirements.join(' ')).toContain(apiDraft.taskName);
    expect(dataDraft.testRequirements.join(' ')).toContain(dataDraft.taskName);
    expect(apiDraft.impactAreas[0].areaKey).toBe('POST:/api/orders/{orderId}/pay'); // 契约 schema_json 的 method+path
  });

  it('JSON data 与 CLI/local integration 使用本地语义，不误报数据库迁移或外部联调', async () => {
    const featureId = await preparedFeatureId('ss-local-contracts');
    const design = await createDesignDoc(app, projectId, [featureId], 'ss-本地契约设计');
    const jsonData = await request(app).post('/api/v1/contracts').set(DEV_AUTH).send({
      projectId,
      designDocId: design.id,
      contractType: 'data',
      name: 'Handoff manifest v1 data contract',
      schemaJson: {
        version: 1,
        mediaType: 'application/json',
        jsonSchema: {
          $schema: 'https://json-schema.org/draft/2020-12/schema',
          type: 'object',
          required: ['schemaVersion', 'taskId'],
          properties: { schemaVersion: { const: 1 }, taskId: { type: 'string' } },
        },
      },
    });
    expect(jsonData.status).toBe(201);
    const cliIntegration = await request(app).post('/api/v1/contracts').set(DEV_AUTH).send({
      projectId,
      designDocId: design.id,
      contractType: 'integration',
      name: 'Handoff validator CLI v1 integration contract',
      schemaJson: {
        version: 1,
        entrypoint: { argvPrefix: ['python3', '-m', 'handoff_validator'] },
        argv: { accepted: [['--stdin'], ['--file', 'PATH']] },
        stdout: { format: 'canonical JSON' },
        exitCodes: { 0: 'valid', 2: 'manifest invalid', 3: 'input invalid' },
      },
    });
    expect(cliIntegration.status).toBe(201);
    const localIntegration = await request(app).post('/api/v1/contracts').set(DEV_AUTH).send({
      projectId,
      designDocId: design.id,
      contractType: 'integration',
      name: 'Local parser adapter contract',
      schemaJson: { category: 'local', mode: 'in_process', network: false },
    });
    expect(localIntegration.status).toBe(201);

    const res = await request(app).post(`/api/v1/design-docs/${design.id}/suggest-split`).set(DEV_AUTH).send({});
    expect(res.status).toBe(200);
    expect(res.body.recommended).toBe('by_feature');
    const drafts = res.body.strategies[0].suggestions as Draft[];
    const dataDraft = drafts.find((d) => d.taskName.includes('Handoff manifest'))!;
    const cliDraft = drafts.find((d) => d.taskName.includes('Handoff validator CLI'))!;
    const localDraft = drafts.find((d) => d.taskName.includes('Local parser adapter'))!;

    expect(dataDraft.taskName).toContain('实现数据模型');
    expect(dataDraft.description).toContain('解析、校验与序列化');
    expect(dataDraft.impactAreas.some((area) => area.areaType === 'table')).toBe(false);
    expect(cliDraft.taskName).toContain('实现命令行边界');
    expect(cliDraft.impactAreas).toEqual([
      expect.objectContaining({ areaType: 'class', areaKey: expect.stringContaining('Command') }),
    ]);
    expect(localDraft.taskName).toContain('实现本地集成');
    expect(localDraft.impactAreas.some((area) => area.areaType === 'config')).toBe(false);
    expect(drafts.some((draft) => draft.impactAreas.some((area) => area.areaType === 'table'))).toBe(false);
    expect(drafts.some((draft) => draft.impactAreas.some((area) => area.areaType === 'config'))).toBe(false);
  });

  it('显式数据库与远程外部契约仍生成 migration、Client/config 和依赖', async () => {
    const featureId = await preparedFeatureId('ss-remote-contracts');
    const design = await createDesignDoc(app, projectId, [featureId], 'ss-远程契约设计');
    const database = await request(app).post('/api/v1/contracts').set(DEV_AUTH).send({
      projectId,
      designDocId: design.id,
      contractType: 'data',
      name: 'Delivery persistence contract',
      schemaJson: {
        category: 'database',
        dialect: 'postgresql',
        table: 'delivery_record',
        columns: { id: 'uuid', status: 'text' },
        primaryKey: ['id'],
      },
    });
    expect(database.status).toBe(201);
    const external = await request(app).post('/api/v1/contracts').set(DEV_AUTH).send({
      projectId,
      designDocId: design.id,
      contractType: 'integration',
      name: 'Remote delivery gateway',
      schemaJson: {
        protocol: 'https',
        endpoint: 'https://delivery.example.test/v1/deliveries',
      },
    });
    expect(external.status).toBe(201);

    const res = await request(app).post(`/api/v1/design-docs/${design.id}/suggest-split`).set(DEV_AUTH).send({});
    expect(res.status).toBe(200);
    expect(res.body.recommended).toBe('by_data');
    const drafts = res.body.strategies[0].suggestions as Draft[];
    const databaseDraft = drafts.find((d) => d.impactAreas.some((area) => area.areaType === 'table'))!;
    const externalDraft = drafts.find((d) => d.taskName.includes('Remote delivery gateway'))!;

    expect(databaseDraft.taskName).toBe('实现表结构「delivery_record」');
    expect(databaseDraft.description).toContain('迁移脚本');
    expect(databaseDraft.impactAreas).toContainEqual(
      expect.objectContaining({ areaType: 'table', areaKey: 'delivery_record' }),
    );
    expect(externalDraft.taskName).toContain('实现联调');
    expect(externalDraft.impactAreas).toEqual(expect.arrayContaining([
      expect.objectContaining({ areaType: 'class', areaKey: 'Remote delivery gatewayClient' }),
      expect.objectContaining({ areaType: 'config', areaKey: 'application.yml' }),
    ]));
    expect(externalDraft.suggestedDependencies).toContain(databaseDraft.taskName);
  });

  it('structured_json 有 impact 信息时优先使用', async () => {
    const featureId = await preparedFeatureId('ss-structured');
    const design = await request(app).post('/api/v1/design-docs').set(DEV_AUTH).send({
      projectId, featureIds: [featureId], title: 'ss-结构化设计', markdown: '# 设计',
      structuredJson: { apis: ['POST:/api/split/verify'], tables: ['split_record'] },
    });
    expect(design.status).toBe(201);
    const res = await request(app).post(`/api/v1/design-docs/${design.body.id}/suggest-split`).set(DEV_AUTH).send({});
    expect(res.status).toBe(200);
    const drafts = res.body.strategies[0].suggestions as Draft[];
    const apiDraft = drafts.find((d) => d.impactAreas.some((a) => a.areaKey === 'POST:/api/split/verify'))!;
    const tableDraft = drafts.find((d) => d.impactAreas.some((a) => a.areaKey === 'split_record'))!;
    expect(apiDraft).toBeTruthy();
    expect(tableDraft).toBeTruthy();
    expect(apiDraft.suggestedDependencies).toContain(tableDraft.taskName);
  });
});

describe('POST /tasks/assess-complexity', () => {
  it('小任务 → small；多影响面+复杂关键词+高工时 → epic（trivial~epic 五档）', async () => {
    const small = await request(app).post('/api/v1/tasks/assess-complexity').set(DEV_AUTH).send({
      description: '简单查询接口',
      impactAreas: [{ areaType: 'api', areaKey: 'GET:/api/simple', changeType: 'create' }],
    });
    expect(small.status).toBe(200);
    expect(['trivial', 'small']).toContain(small.body.overall);
    expect(small.body.score).toBeLessThan(30);
    expect(small.body.dimensions.apiCount).toBe(1);

    const epic = await request(app).post('/api/v1/tasks/assess-complexity').set(DEV_AUTH).send({
      description: '并发核销，涉及分布式事务、幂等与超时回滚',
      estimatedHours: 40,
      impactAreas: [
        { areaType: 'api', areaKey: 'POST:/api/a', changeType: 'create' },
        { areaType: 'api', areaKey: 'POST:/api/b', changeType: 'create' },
        { areaType: 'api', areaKey: 'POST:/api/c', changeType: 'create' },
        { areaType: 'table', areaKey: 't1', changeType: 'create' },
        { areaType: 'table', areaKey: 't2', changeType: 'modify' },
        { areaType: 'job', areaKey: 'settle-job', changeType: 'create' },
        { areaType: 'config', areaKey: 'application.yml', changeType: 'modify' },
      ],
    });
    expect(epic.status).toBe(200);
    expect(epic.body.overall).toBe('epic');
    expect(epic.body.score).toBeGreaterThanOrEqual(80);
    expect(epic.body.recommendedAgentType).toBe('specialist');
    expect(epic.body.risks.length).toBeGreaterThan(0);
    expect(epic.body.estimatedHours).toBe(40);
  });
});

describe('POST /tasks/prioritize', () => {
  it('v0.2 归一化公式：critical(>=80) 可达；返回并行分组并持久化 priority_score', async () => {
    const featureId = await preparedDevelopmentFeatureId('prio');
    const t1 = await createTask(app, projectId, [featureId], {
      title: 'prio-基础任务', priority: 'critical',
      impactAreas: [{ areaType: 'table', areaKey: 'prio_base', changeType: 'create' }],
    });
    const t2 = await createTask(app, projectId, [featureId], {
      title: 'prio-下游任务2',
      impactAreas: [{ areaType: 'api', areaKey: 'POST:/api/prio/2', changeType: 'create' }],
      dependencies: [{ dependsOnTaskId: t1.id, dependencyType: 'blocks' }],
    });
    const t3 = await createTask(app, projectId, [featureId], {
      title: 'prio-下游任务3',
      impactAreas: [{ areaType: 'api', areaKey: 'POST:/api/prio/3', changeType: 'create' }],
      dependencies: [{ dependsOnTaskId: t1.id, dependencyType: 'blocks' }],
    });

    const res = await request(app).post('/api/v1/tasks/prioritize').set(DEV_AUTH).send({
      taskIds: [t1.id, t2.id, t3.id],
    });
    expect(res.status).toBe(200);
    const top = res.body.prioritized[0];
    // t1：businessValue 10、urgency 10、阻塞 2 个下游 → 30+25+20+6+5-0.4 = 85.6 → critical
    expect(top.taskId).toBe(t1.id);
    expect(top.priority.level).toBe('critical');
    expect(top.priority.score).toBeGreaterThanOrEqual(80);
    expect(top.priority.factors.blockingOthers).toBe(true);
    expect(top.priority.factors.dependencyCount).toBe(2);
    expect(top.priority.suggestedOrder).toBe(1);
    expect(top.priority.reasoning).toContain('归一化加权');
    // 并行分组：t1 先行，t2/t3 同层可并行
    const groups = res.body.parallelGroups as string[][];
    expect(groups[0]).toEqual([t1.id]);
    expect(groups[1].sort()).toEqual([t2.id, t3.id].sort());
    // priority_score 落库
    const stored = (
      await getPool().query(`SELECT priority_score FROM tasks WHERE id = $1`, [t1.id])
    ).rows[0];
    expect(Number(stored.priority_score)).toBe(top.priority.score);
  });
});

describe('GET /features/{featureId}/dependency-graph', () => {
  it('返回任务节点、依赖边、关键路径与可并行分组', async () => {
    const featureId = await preparedDevelopmentFeatureId('dg');
    const a = await createTask(app, projectId, [featureId], {
      title: 'dg-A',
      impactAreas: [{ areaType: 'table', areaKey: 'dg_a', changeType: 'create' }],
    });
    const b = await createTask(app, projectId, [featureId], {
      title: 'dg-B',
      impactAreas: [{ areaType: 'api', areaKey: 'POST:/api/dg/b', changeType: 'create' }],
      dependencies: [{ dependsOnTaskId: a.id, dependencyType: 'blocks' }],
    });
    const c = await createTask(app, projectId, [featureId], {
      title: 'dg-C',
      impactAreas: [{ areaType: 'page', areaKey: 'dg-page', changeType: 'create' }],
      dependencies: [{ dependsOnTaskId: b.id, dependencyType: 'blocks' }],
    });
    const d = await createTask(app, projectId, [featureId], {
      title: 'dg-D-独立',
      impactAreas: [{ areaType: 'job', areaKey: 'dg-job', changeType: 'create' }],
    });

    const res = await request(app).get(`/api/v1/features/${featureId}/dependency-graph`).set(DEV_AUTH);
    expect(res.status).toBe(200);
    expect(res.body.nodes.length).toBe(4);
    const edges = res.body.edges as Array<{ from: string; to: string; type: string }>;
    expect(edges).toContainEqual(expect.objectContaining({ from: a.id, to: b.id, type: 'blocks' }));
    expect(edges).toContainEqual(expect.objectContaining({ from: b.id, to: c.id, type: 'blocks' }));
    // 关键路径 = 最长链 A→B→C
    expect(res.body.criticalPath).toEqual([a.id, b.id, c.id]);
    // 并行分组：第一层 A 与 D 可并行
    const groups = res.body.parallelizable as string[][];
    expect(groups[0].sort()).toEqual([a.id, d.id].sort());
    expect(groups[1]).toEqual([b.id]);
    expect(groups[2]).toEqual([c.id]);
  });
});

describe('POST /features/{featureId}/validate-split', () => {
  it('too_large/too_small/unclear_boundary/missing_dependency/duplicate_impact 全量检查', async () => {
    const featureId = await preparedDevelopmentFeatureId('vs');
    const big = await createTask(app, projectId, [featureId], {
      title: 'vs-超大任务',
      impactAreas: [{ areaType: 'api', areaKey: 'POST:/api/vs/big', changeType: 'create' }],
    });
    const small = await createTask(app, projectId, [featureId], {
      title: 'vs-过小任务',
      impactAreas: [{ areaType: 'class', areaKey: 'VsSmall', changeType: 'modify' }],
    });
    const noBoundary = await createTask(app, projectId, [featureId], {
      title: 'vs-无边界任务',
      boundary: { inScope: ['某模块'], outOfScope: [] },
      impactAreas: [{ areaType: 'class', areaKey: 'VsNoBoundary', changeType: 'modify' }],
    });
    // 同表 create+create、无依赖声明 → missing_dependency + duplicate_impact
    const dup1 = await createTask(app, projectId, [featureId], {
      title: 'vs-同表任务1',
      impactAreas: [{ areaType: 'table', areaKey: 'vs_shared', changeType: 'create' }],
    });
    const dup2 = await createTask(app, projectId, [featureId], {
      title: 'vs-同表任务2',
      impactAreas: [{ areaType: 'table', areaKey: 'vs_shared', changeType: 'create' }],
    });
    await getPool().query(`UPDATE tasks SET estimated_hours = 24 WHERE id = $1`, [big.id]);
    await getPool().query(`UPDATE tasks SET estimated_hours = 1 WHERE id = $1`, [small.id]);

    const res = await request(app).post(`/api/v1/features/${featureId}/validate-split`).set(DEV_AUTH);
    expect(res.status).toBe(200);
    const issues = res.body.issues as Array<{ type: string; taskId: string; severity: string }>;
    const types = (type: string) => issues.filter((i) => i.type === type);
    expect(types('too_large').map((i) => i.taskId)).toContain(big.id);
    expect(types('too_small').map((i) => i.taskId)).toContain(small.id);
    expect(types('unclear_boundary').map((i) => i.taskId)).toContain(noBoundary.id);
    const missing = types('missing_dependency');
    expect(missing.length).toBeGreaterThanOrEqual(1);
    expect(missing[0].severity).toBe('error');
    expect([dup1.id, dup2.id]).toContain(missing[0].taskId);
    expect(types('duplicate_impact').length).toBeGreaterThanOrEqual(1);
    expect(res.body.overallQuality).toBe('poor'); // 存在 error
    expect(res.body.metrics.maxTaskSize).toBe(24);
  });
});

describe('任务模板', () => {
  it('GET /task-templates 列出 seed 的 3 个模板；POST /tasks/from-template 按变量实例化', async () => {
    const list = await request(app).get('/api/v1/task-templates').query({ pageSize: 50 }).set(DEV_AUTH);
    expect(list.status).toBe(200);
    const keys = list.body.items.map((t: { key: string }) => t.key);
    expect(keys).toEqual(expect.arrayContaining(['api-endpoint', 'data-migration', 'page-component']));
    const apiTemplate = list.body.items.find((t: { key: string }) => t.key === 'api-endpoint');
    expect(apiTemplate.goalTemplate).toContain('{endpoint}');
    expect(apiTemplate.estimatedHours).toBe(4);

    const featureId = await preparedDevelopmentFeatureId('tpl');
    const created = await request(app).post('/api/v1/tasks/from-template').set(DEV_AUTH).send({
      templateId: apiTemplate.id,
      featureId,
      variables: { method: 'POST', endpoint: '/api/coupons', entity: 'Coupon' },
    });
    expect(created.status).toBe(201);
    expect(created.body.goal).toBe('实现接口 POST /api/coupons');
    expect(created.body.boundary.inScope).toContain('/api/coupons 接口实现');
    expect(created.body.impactAreas).toContainEqual(
      expect.objectContaining({ areaType: 'api', areaKey: 'POST:/api/coupons' }),
    );
    expect(created.body.impactAreas).toContainEqual(
      expect.objectContaining({ areaType: 'class', areaKey: 'CouponController' }),
    );
    expect(created.body.estimatedHours).toBe(4);
    expect(created.body.createdFromTemplate).toBe('api-endpoint');
    // 任务真实落库且可读
    const fetched = await request(app).get(`/api/v1/tasks/${created.body.id}`).set(DEV_AUTH);
    expect(fetched.status).toBe(200);
    expect(fetched.body.status).toBe('draft');
    expect(fetched.body.completionCriteria).toContain('接口通过全部必测用例');

    // 模板不存在 → 404
    const missing = await request(app).post('/api/v1/tasks/from-template').set(DEV_AUTH).send({
      templateId: 'no-such-template', featureId, variables: {},
    });
    expect(missing.status).toBe(404);
  });
});
