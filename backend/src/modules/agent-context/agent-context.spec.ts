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
  approveWorkflowStage,
  submitChangeset,
  createTestCase,
  type Actor,
} from '../../test/helpers.js';

let app: Express;
let projectId: string;
let reviewer: Actor;
let stageReviewer: Actor;
let tester: Actor;

beforeAll(async () => {
  app = await createTestApp();
  projectId = (await seedIds()).projectId;
  reviewer = await registerMember(app, projectId, 'agent-reviewer');
  stageReviewer = await registerMember(app, projectId, 'agent-stage-reviewer');
  tester = await registerMember(app, projectId, 'agent-tester', 'tester');
});
afterAll(destroyTestApp);

async function preparedFeature(title: string) {
  return prepareFeatureDesignApproved(app, projectId, reviewer, title);
}

describe('GET /agent/tasks/claimable', () => {
  it('只返回 ready 且 Claim Gate 通过的任务；已领取/有未闭环 critical Issue 的任务被过滤', async () => {
    const { feature } = await preparedFeature('claimable');
    const featureId = feature.id as string;
    const taskA = await createTask(app, projectId, [featureId], {
      title: 'claimable-前置任务A',
      impactAreas: [{ areaType: 'api', areaKey: 'POST:/api/claimable/a', changeType: 'create' }],
    });
    await approveTask(app, reviewer, taskA.id);
    const taskB = await createTask(app, projectId, [featureId], {
      title: 'claimable-依赖任务B',
      impactAreas: [{ areaType: 'api', areaKey: 'POST:/api/claimable/b', changeType: 'create' }],
      dependencies: [{ dependsOnTaskId: taskA.id, dependencyType: 'blocks' }],
    });
    await approveTask(app, reviewer, taskB.id);

    const list1 = await request(app).get('/api/v1/agent/tasks/claimable').query({ projectId, pageSize: 100 }).set(DEV_AUTH);
    expect(list1.status).toBe(200);
    let ids = list1.body.items.map((t: { id: string }) => t.id);
    expect(ids).toContain(taskA.id);
    expect(ids).not.toContain(taskB.id); // 硬依赖 A 未 done

    // A 完成后 B 变为可领取
    await getPool().query(`UPDATE tasks SET status = 'done' WHERE id = $1`, [taskA.id]);
    const list2 = await request(app).get('/api/v1/agent/tasks/claimable').query({ projectId, pageSize: 100 }).set(DEV_AUTH);
    ids = list2.body.items.map((t: { id: string }) => t.id);
    expect(ids).toContain(taskB.id);
    expect(ids).not.toContain(taskA.id); // done 不再可领取

    // 领取后有活跃租约 → 不可领取
    const claimed = await request(app).post(`/api/v1/tasks/${taskB.id}/claim`).set(DEV_AUTH).send({});
    expect(claimed.status).toBe(200);
    const list3 = await request(app).get('/api/v1/agent/tasks/claimable').query({ projectId, pageSize: 100 }).set(DEV_AUTH);
    expect(list3.body.items.map((t: { id: string }) => t.id)).not.toContain(taskB.id);

    // ready 但挂着未闭环 critical Issue → 不可领取（与直连 claim 共用同一 Gate）
    const taskC = await createTask(app, projectId, [featureId], {
      title: 'claimable-critical-Issue任务C',
      impactAreas: [{ areaType: 'api', areaKey: 'POST:/api/claimable/c', changeType: 'create' }],
    });
    await approveTask(app, reviewer, taskC.id);
    const issue = await request(app).post('/api/v1/issues').set(DEV_AUTH).send({
      projectId,
      title: 'claimable-critical-阻断Issue',
      severity: 'critical',
      links: [{ targetType: 'task', targetId: taskC.id }],
    });
    expect(issue.status).toBe(201);
    const list4 = await request(app).get('/api/v1/agent/tasks/claimable').query({ projectId, pageSize: 100 }).set(DEV_AUTH);
    expect(list4.body.items.map((t: { id: string }) => t.id)).not.toContain(taskC.id);
  });
});

describe('GET /agent/tasks/{taskId}/context-package', () => {
  it('组装完整上下文包并写/更新 context_snapshots（同 actor 原位刷新，不产生新快照）', async () => {
    const prepared = await preparedFeature('ctx');
    const requirementId = prepared.requirement.id as string;
    const featureId = prepared.feature.id as string;
    const { design, contract, frozenContract: frozen } = prepared;
    const task = await createTask(app, projectId, [featureId], {
      title: 'ctx-任务',
      requirementIds: [requirementId],
      designDocIds: [design.id],
      contractLinks: [{ contractBaselineId: frozen.baseline.id }],
      impactAreas: [{ areaType: 'api', areaKey: 'POST:/api/ctx/pay', changeType: 'create' }],
    });
    const related = await createTask(app, projectId, [featureId], {
      title: 'ctx-同功能点任务',
      impactAreas: [{ areaType: 'table', areaKey: 'ctx_related', changeType: 'create' }],
    });
    await approveTask(app, reviewer, task.id);
    const claimed = await request(app).post(`/api/v1/tasks/${task.id}/claim`).set(DEV_AUTH).send({});
    expect(claimed.status).toBe(200);
    await request(app).post(`/api/v1/tasks/${task.id}/start`).set(DEV_AUTH);
    // 决策记录：F 组无独立端点，直接落库供上下文包查询
    await getPool().query(
      `INSERT INTO decision_records (project_id, title, decision) VALUES ($1, 'ctx-决策', '采用乐观锁')`,
      [projectId],
    );

    const res = await request(app).get(`/api/v1/agent/tasks/${task.id}/context-package`).set(DEV_AUTH);
    expect(res.status).toBe(200);
    const pkg = res.body;
    // task 契约要素（06 §4.1）
    expect(pkg.task.goal).toBeTruthy();
    expect(pkg.task.boundary.inScope.length).toBeGreaterThan(0);
    expect(pkg.task.completionCriteria.length).toBeGreaterThan(0);
    expect(pkg.task.impactAreas[0].areaKey).toBe('POST:/api/ctx/pay');
    expect(pkg.task.testRequirements.length).toBeGreaterThan(0);
    expect(pkg.task.deliverables.length).toBeGreaterThan(0);
    // 关联对象
    expect(pkg.requirements.map((r: { id: string }) => r.id)).toContain(requirementId);
    expect(pkg.requirements[0].markdown).toBeTruthy();
    expect(pkg.features.map((f: { id: string }) => f.id)).toContain(featureId);
    expect(pkg.designDocs[0].id).toBe(design.id);
    expect(pkg.designDocs[0].frozen).toBe(true);
    const contractPkg = pkg.contracts.find((c: { id: string }) => c.id === contract.id);
    expect(contractPkg.version).toBeGreaterThanOrEqual(1);
    expect(contractPkg).toHaveProperty('markdown');
    expect(pkg.repositories[0].gitUrl).toBeTruthy();
    expect(pkg.repositories[0].branch).toBe('main');
    expect(pkg.relatedTasks.map((t: { id: string }) => t.id)).toContain(related.id);
    expect(pkg.decisions.map((d: { title: string }) => d.title)).toContain('ctx-决策');
    expect(pkg.timeline.length).toBeGreaterThan(0);
    expect(pkg.timeline.length).toBeLessThanOrEqual(20);
    // 约束（06 §4.7 canonical 字段名）
    expect(pkg.constraints.mustPassChecks).toEqual(
      expect.arrayContaining(['required_tests_passed', 'code_review_approved']),
    );
    expect(pkg.constraints.allowedImpactAreas).toContain('api:POST:/api/ctx/pay');
    expect(pkg.constraints.forbiddenChanges).toContain('退款流程');
    const designVersionEntry = pkg.constraints.contextVersions.find(
      (v: { entityType: string; entityId: string }) => v.entityType === 'design_doc' && v.entityId === design.id,
    );
    expect(designVersionEntry.version).toBeGreaterThanOrEqual(1);
    expect(pkg.nextActionHints).toContain('submit_changeset'); // in_progress
    // 快照副作用：claim 已建快照，同 actor GET → 原位刷新同一条
    expect(pkg.contextSnapshotId).toBe(claimed.body.contextSnapshotId);
    const snapCount = (
      await getPool().query(`SELECT count(*)::int AS n FROM context_snapshots WHERE task_id = $1`, [task.id])
    ).rows[0].n;
    expect(snapCount).toBe(1);
    // 可信 Runner 证据链可从 Context Package 直接核对，不必从 CI Run 反查。
    const changeset = await submitChangeset(app, task.id, pkg.contextSnapshotId, {
      changedAreas: ['api:POST:/api/ctx/pay'],
    });
    const runner = (
      await getPool().query(
        `INSERT INTO trusted_runners
           (project_id, account_id, name, capabilities, created_by_account_id)
         VALUES ($1,$2,$3,ARRAY['ci']::text[],$2) RETURNING id`,
        [projectId, reviewer.accountId, `ctx-runner-${task.id}`],
      )
    ).rows[0];
    const signingKey = (
      await getPool().query(
        `INSERT INTO runner_signing_keys
           (runner_id, key_id, public_key_pem, fingerprint)
         VALUES ($1,$2,$3,$4) RETURNING id`,
        [runner.id, 'ctx-key', 'ctx-public-key', `sha256:${'3'.repeat(64)}`],
      )
    ).rows[0];
    const runnerJob = (
      await getPool().query(
        `INSERT INTO runner_jobs
           (project_id, job_type, changeset_id, task_id, commit_sha, policy_json, spec_json,
            spec_digest, status, result_status, completed_at)
         VALUES ($1,'ci',$2,$3,$4,'{}'::jsonb,'{}'::jsonb,$5,'completed','passed',now())
         RETURNING id`,
        [projectId, changeset.id, task.id, changeset.commits[0].sha, `sha256:${'4'.repeat(64)}`],
      )
    ).rows[0];
    const attestation = (
      await getPool().query(
        `INSERT INTO runner_attestations
           (job_id, runner_id, signing_key_id, payload_json, payload_hash, signature_base64)
         VALUES ($1,$2,$3,'{}'::jsonb,$4,$5) RETURNING id`,
        [runnerJob.id, runner.id, signingKey.id, `sha256:${'5'.repeat(64)}`, `ctx-signature-${task.id}`],
      )
    ).rows[0];
    await getPool().query(`UPDATE runner_jobs SET attestation_id = $2 WHERE id = $1`, [runnerJob.id, attestation.id]);
    const ciRun = (
      await getPool().query(
        `INSERT INTO ci_runs
           (project_id, changeset_id, task_id, status, commit_sha, attestation_id, trust_status)
         VALUES ($1,$2,$3,'passed',$4,$5,'verified') RETURNING id`,
        [projectId, changeset.id, task.id, changeset.commits[0].sha, attestation.id],
      )
    ).rows[0];

    // 再次 GET 仍是同一快照 id，并直接返回最小可信链（不暴露签名或公钥）。
    const res2 = await request(app).get(`/api/v1/agent/tasks/${task.id}/context-package`).set(DEV_AUTH);
    expect(res2.body.contextSnapshotId).toBe(pkg.contextSnapshotId);
    expect(res2.body.runnerAttestations).toEqual([
      expect.objectContaining({
        id: attestation.id,
        jobId: runnerJob.id,
        jobType: 'ci',
        trustStatus: 'verified',
        runner: expect.objectContaining({ id: runner.id }),
        signingKey: expect.objectContaining({ keyId: 'ctx-key', fingerprint: `sha256:${'3'.repeat(64)}` }),
        subject: expect.objectContaining({
          taskId: task.id,
          changesetId: changeset.id,
          commitSha: changeset.commits[0].sha,
        }),
        projections: { ciRunId: ciRun.id, testRunId: null },
        revocation: null,
      }),
    ]);
    expect(res2.body.runnerAttestations[0]).not.toHaveProperty('signatureBase64');
    expect(res2.body.runnerAttestations[0].signingKey).not.toHaveProperty('publicKeyPem');
  });
});

describe('GET /agent/tasks/{taskId}/next-actions', () => {
  it('draft Task 等待 Requirement split，且不再暴露独立契约评审动作或 Gate', async () => {
    const prepared = await preparedFeature('na-split');
    const task = await createTask(app, projectId, [prepared.feature.id], {
      title: 'na-split-任务',
      requirementIds: [prepared.requirement.id],
      designDocIds: [prepared.design.id],
      contractLinks: [{ contractBaselineId: prepared.frozenContract.baseline.id }],
    });

    const next = await request(app).get(`/api/v1/agent/tasks/${task.id}/next-actions`).set(DEV_AUTH);
    expect(next.status).toBe(200);
    expect(next.body).toMatchObject({
      currentStatus: 'draft',
      recommendedAction: 'get_requirement_split_status',
    });
    expect(next.body.allowedActions).not.toContain('submit_review');
    expect(next.body.gates).not.toHaveProperty('review');

    const gates = await request(app).get(`/api/v1/tasks/${task.id}/gates`).set(DEV_AUTH);
    expect(gates.status).toBe(200);
    expect(gates.body).toHaveProperty('claim');
    expect(gates.body).toHaveProperty('completion');
    expect(gates.body).not.toHaveProperty('review');
  });

  it('按状态给动作数组，missingConditions 复用 complete 裁决且不改状态', async () => {
    const prepared = await preparedFeature('na');
    const requirementId = prepared.requirement.id as string;
    const featureId = prepared.feature.id as string;
    const task = await createTask(app, projectId, [featureId], {
      title: 'na-任务',
      requirementIds: [requirementId],
      impactAreas: [{ areaType: 'api', areaKey: 'POST:/api/na/pay', changeType: 'create' }],
    });
    await approveTask(app, reviewer, task.id);
    const claimed = await request(app).post(`/api/v1/tasks/${task.id}/claim`).set(DEV_AUTH).send({});
    await request(app).post(`/api/v1/tasks/${task.id}/start`).set(DEV_AUTH);

    // in_progress：推荐拿上下文/提交 ChangeSet，缺 has_valid_changeset
    const na1 = await request(app).get(`/api/v1/agent/tasks/${task.id}/next-actions`).set(DEV_AUTH);
    expect(na1.status).toBe(200);
    expect(na1.body.currentStatus).toBe('in_progress');
    expect(na1.body.allowedActions).toContain('submit_changeset');
    expect(na1.body.missingConditions).toContain('has_valid_changeset');
    expect(na1.body.recommendedAction).toBe(na1.body.allowedActions[0]);

    // 提交 ChangeSet → code_reviewing：wait_review + get_test_runs；缺 code_review_approved
    const cs = await submitChangeset(app, task.id, claimed.body.contextSnapshotId, {
      changedAreas: ['api:POST:/api/na/pay'],
    });
    const na2 = await request(app).get(`/api/v1/agent/tasks/${task.id}/next-actions`).set(DEV_AUTH);
    expect(na2.body.currentStatus).toBe('code_reviewing');
    expect(na2.body.allowedActions).toEqual(expect.arrayContaining(['wait_review', 'get_test_runs']));
    expect(na2.body.missingConditions).toContain('code_review_approved');

    // development 阶段是唯一代码评审，通过后才允许进入测试事实链。
    await approveWorkflowStage(app, stageReviewer, 'task', task.id, 'development');

    // 建 required 用例并跑失败 → test_failed：get_open_issues + submit_changeset
    const tc = await createTestCase(app, tester, task.id, { title: 'na-必测用例' });
    const failed = await request(app)
      .post(`/api/v1/tasks/${task.id}/test-runs`)
      .set(tester.auth)
      .send({ testCaseId: tc.id, changesetId: cs.id, status: 'failed', failureReason: '断言失败' });
    expect(failed.status).toBe(201);
    const na3 = await request(app).get(`/api/v1/agent/tasks/${task.id}/next-actions`).set(DEV_AUTH);
    expect(na3.body.currentStatus).toBe('test_failed');
    expect(na3.body.allowedActions).toEqual(expect.arrayContaining(['get_open_issues', 'submit_changeset']));
    expect(na3.body.missingConditions).toEqual(
      expect.arrayContaining(['required_tests_passed', 'critical_high_issues_closed']),
    );
    // 只读：next-actions 不改任务状态
    const after = await request(app).get(`/api/v1/tasks/${task.id}`).set(DEV_AUTH);
    expect(after.body.status).toBe('test_failed');
  });
});

describe('GET /agent/requirements/{requirementId}/context', () => {
  it('需求级只读聚合，不产生 ContextSnapshot', async () => {
    const prepared = await preparedFeature('rctx');
    const requirementId = prepared.requirement.id as string;
    const featureId = prepared.feature.id as string;
    const task = await createTask(app, projectId, [featureId], {
      title: 'rctx-任务',
      requirementIds: [requirementId],
      impactAreas: [{ areaType: 'api', areaKey: 'POST:/api/rctx/x', changeType: 'create' }],
    });
    const before = (await getPool().query(`SELECT count(*)::int AS n FROM context_snapshots`)).rows[0].n;
    const res = await request(app).get(`/api/v1/agent/requirements/${requirementId}/context`).set(DEV_AUTH);
    expect(res.status).toBe(200);
    expect(res.body.requirement.id).toBe(requirementId);
    expect(res.body.requirement.markdown).toBeTruthy();
    expect(res.body.features.map((f: { id: string }) => f.id)).toContain(featureId);
    expect(res.body.tasks.map((t: { id: string }) => t.id)).toContain(task.id);
    expect(res.body).toHaveProperty('designDocs');
    expect(res.body).toHaveProperty('openIssues');
    expect(res.body).toHaveProperty('decisions');
    const after = (await getPool().query(`SELECT count(*)::int AS n FROM context_snapshots`)).rows[0].n;
    expect(after).toBe(before); // 只读，不建快照
  });
});

describe('GET /agent/issues/open', () => {
  it('列出开放 Issue；assignee=me 按鉴权身份过滤', async () => {
    const created = await request(app).post('/api/v1/issues').set(DEV_AUTH).send({
      projectId, title: 'open-我的Issue', severity: 'medium',
    });
    expect(created.status).toBe(201);
    await getPool().query(`UPDATE issues SET owner_account_id = $2 WHERE id = $1`, [created.body.id, reviewer.accountId]);

    const all = await request(app).get('/api/v1/agent/issues/open').query({ projectId, pageSize: 100 }).set(DEV_AUTH);
    expect(all.status).toBe(200);
    expect(all.body.items.map((i: { id: string }) => i.id)).toContain(created.body.id);
    expect(all.body.items.every((i: { status: string }) => ['open', 'fixing'].includes(i.status))).toBe(true);

    const mineAsReviewer = await request(app)
      .get('/api/v1/agent/issues/open')
      .query({ projectId, assignee: 'me', pageSize: 100 })
      .set(reviewer.auth);
    expect(mineAsReviewer.body.items.map((i: { id: string }) => i.id)).toContain(created.body.id);
    const mineAsOwner = await request(app)
      .get('/api/v1/agent/issues/open')
      .query({ projectId, assignee: 'me', pageSize: 100 })
      .set(DEV_AUTH);
    expect(mineAsOwner.body.items.map((i: { id: string }) => i.id)).not.toContain(created.body.id);
  });
});

describe('GET /agent/recommended-tasks', () => {
  it('按 priority_score 降序返回可领取任务，被依赖阻塞的不出现', async () => {
    const { feature } = await preparedFeature('rec');
    const featureId = feature.id as string;
    const low = await createTask(app, projectId, [featureId], {
      title: 'rec-低分任务',
      impactAreas: [{ areaType: 'api', areaKey: 'POST:/api/rec/low', changeType: 'create' }],
    });
    await approveTask(app, reviewer, low.id);
    const high = await createTask(app, projectId, [featureId], {
      title: 'rec-高分任务',
      priority: 'critical',
      impactAreas: [{ areaType: 'api', areaKey: 'POST:/api/rec/high', changeType: 'create' }],
    });
    await approveTask(app, reviewer, high.id);
    const blocked = await createTask(app, projectId, [featureId], {
      title: 'rec-被阻塞任务',
      impactAreas: [{ areaType: 'api', areaKey: 'POST:/api/rec/blocked', changeType: 'create' }],
      dependencies: [{ dependsOnTaskId: high.id, dependencyType: 'blocks' }],
    });
    await approveTask(app, reviewer, blocked.id);
    await getPool().query(`UPDATE tasks SET priority_score = 90 WHERE id = $1`, [high.id]);
    await getPool().query(`UPDATE tasks SET priority_score = 40 WHERE id = $1`, [low.id]);

    const res = await request(app).get('/api/v1/agent/recommended-tasks').query({ projectId, pageSize: 100 }).set(DEV_AUTH);
    expect(res.status).toBe(200);
    const ids = res.body.items.map((t: { taskId: string }) => t.taskId);
    expect(ids).not.toContain(blocked.id);
    expect(ids.indexOf(high.id)).toBeLessThan(ids.indexOf(low.id));
    const first = res.body.items.find((t: { taskId: string }) => t.taskId === high.id);
    expect(first.matchScore).toBe(90);
    expect(first.matchReasons.length).toBeGreaterThan(0);
  });
});
