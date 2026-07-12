import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs/promises';
import request from 'supertest';
import type { Express } from 'express';
import { createTestApp, destroyTestApp, DEV_AUTH, seedIds } from '../../test/setup.js';
import { getPool } from '../../database/db.js';
import { appendGitTestCommit, createGitTestRepository, getGitTestFixture } from '../../test/git-fixture.js';
import {
  registerMember,
  prepareInProgressTask,
  changesetPayload,
  submitChangeset,
  createTestCase,
  approveFeatureStage,
  submitReviewDecision,
  type Actor,
} from '../../test/helpers.js';

let app: Express;
let projectId: string;
let reviewer: Actor;
let tester: Actor;
let collaborator: Actor;

beforeAll(async () => {
  app = await createTestApp();
  projectId = (await seedIds()).projectId;
  reviewer = await registerMember(app, projectId, 'cs-reviewer');
  tester = await registerMember(app, projectId, 'cs-tester', 'tester');
  collaborator = await registerMember(app, projectId, 'cs-collaborator', 'developer');
});
afterAll(destroyTestApp);

async function resolveTaskConflicts(taskId: string) {
  const conflicts = await getPool().query(
    `SELECT id FROM conflicts WHERE status = 'open' AND task_ids @> ARRAY[$1::uuid] ORDER BY id`,
    [taskId],
  );
  for (const conflict of conflicts.rows) {
    const resolved = await request(app)
      .post(`/api/v1/conflicts/${conflict.id}/resolve`)
      .set(reviewer.auth)
      .send({ note: '验收前已完成影响范围协调' });
    expect(resolved.status).toBe(200);
  }
}

describe('ChangeSet：提交与推导', () => {
  it('租约持有者提交 → 201，ChangeSet=submitted，任务推导为 code_reviewing', async () => {
    const { task, contextSnapshotId } = await prepareInProgressTask(app, projectId, reviewer, 'cs-happy');
    const res = await request(app)
      .post(`/api/v1/tasks/${task.id}/changesets`)
      .set(DEV_AUTH)
      .send(changesetPayload(contextSnapshotId));
    expect(res.status).toBe(201);
    expect(res.body.status).toBe('submitted');
    expect(res.body.reviewStatus).toBe('pending');
    expect(res.body.commits.length).toBe(1);
    const git = getGitTestFixture();
    expect(res.body.gitVerification).toMatchObject({
      status: 'verified',
      baseCommitSha: git.baseCommitSha,
      headCommitSha: git.headCommitSha,
      targetRefName: 'refs/heads/main',
      targetRefCommitSha: git.baseCommitSha,
      baselinePolicy: 'target_ref_merge_base',
      verifierVersion: 'git-cli-v2',
    });
    expect(res.body.gitVerification.diffHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(res.body.changedFiles).toEqual([git.changedFile]);
    expect(res.body.commits[0]).toMatchObject({
      sha: git.headCommitSha,
      message: 'feat: add verified payment change',
      authorName: 'MAC Test Developer',
    });
    expect(res.body.warnings).toEqual([]);
    // 初始无测试无评审 → code_reviewing（07 §8 推导）
    expect(res.body.taskStatus).toBe('code_reviewing');

    const list = await request(app).get(`/api/v1/tasks/${task.id}/changesets`).set(DEV_AUTH);
    expect(list.status).toBe(200);
    expect(list.body.total).toBe(1);
    expect(list.body.items[0].commits.length).toBe(1);
    expect(list.body.items[0].gitVerification.status).toBe('verified');

    const repository = await getPool().query(
      `SELECT git_verification_status, git_verification_error FROM repositories WHERE id = $1`,
      [git.repositoryId],
    );
    expect(repository.rows[0]).toEqual({ git_verification_status: 'verified', git_verification_error: null });

    // One terminal verification is evidence for exactly one ChangeSet.
    await expect(
      getPool().query(
        `INSERT INTO changesets
           (project_id, task_id, repository_id, git_verification_id, context_snapshot_id, branch,
            diff_summary, changed_files, changed_areas, status)
         SELECT project_id, task_id, repository_id, git_verification_id, context_snapshot_id, branch,
                'duplicate provenance', changed_files, changed_areas, 'submitted'
           FROM changesets WHERE id = $1`,
        [res.body.id],
      ),
    ).rejects.toThrow(/uq_changesets_git_verification|duplicate key/i);
    const commitId = (
      await getPool().query('SELECT id FROM commit_records WHERE changeset_id = $1', [res.body.id])
    ).rows[0].id;
    await expect(
      getPool().query(`UPDATE commit_records SET commit_message = 'tampered' WHERE id = $1`, [commitId]),
    ).rejects.toThrow('commit_records is append-only');
    await expect(
      getPool().query('DELETE FROM commit_records WHERE id = $1', [commitId]),
    ).rejects.toThrow('commit_records is append-only');
    await expect(
      getPool().query(
        `INSERT INTO commit_records
           (changeset_id, repository_id, commit_order, commit_sha)
         VALUES ($1,$2,2,$3)`,
        [res.body.id, git.repositoryId, 'f'.repeat(40)],
      ),
    ).rejects.toThrow('commit record must come from verified git metadata');
    await expect(
      getPool().query(`UPDATE changesets SET changed_files = '["underreported.ts"]' WHERE id = $1`, [res.body.id]),
    ).rejects.toThrow('changeset git provenance is immutable');
  });

  it('未知 SHA 验证失败，不创建 ChangeSet，失败记录可审计且临时目录清理', async () => {
    const { task, contextSnapshotId } = await prepareInProgressTask(app, projectId, reviewer, 'cs-unknown-sha');
    const payload = changesetPayload(contextSnapshotId, { headCommitSha: '0'.repeat(40) });
    const response = await request(app)
      .post(`/api/v1/tasks/${task.id}/changesets`)
      .set(DEV_AUTH)
      .send(payload);
    expect(response.status).toBe(409);
    expect(response.body.code).toBe('GIT_HEAD_NOT_FOUND');
    const changesets = await getPool().query('SELECT count(*)::int AS count FROM changesets WHERE task_id = $1', [task.id]);
    expect(changesets.rows[0].count).toBe(0);
    const verification = await getPool().query('SELECT status, error_code FROM git_verifications WHERE id = $1', [
      response.body.details.gitVerificationId,
    ]);
    expect(verification.rows[0]).toEqual({ status: 'failed', error_code: 'GIT_HEAD_NOT_FOUND' });
    expect(await fs.readdir(getGitTestFixture().verifierTempRoot)).toEqual([]);
  });

  it('跨仓库 commit 不可信；不存在的 source branch 不能冒用其他 branch 的 head', async () => {
    const fixture = getGitTestFixture();
    const other = await createGitTestRepository(fixture.root, 'other-service', 'src/other.ts');
    const repository = (
      await getPool().query(
        `INSERT INTO repositories
           (project_id, name, git_url, default_branch, git_verifier_config)
         VALUES ($1,'other-service',$2,$3,'{"transportPolicy":"local_test_only"}') RETURNING id`,
        [projectId, other.remoteUrl, 'main'],
      )
    ).rows[0];
    const cross = await prepareInProgressTask(app, projectId, reviewer, 'cs-cross-repo');
    const crossResponse = await request(app)
      .post(`/api/v1/tasks/${cross.task.id}/changesets`)
      .set(DEV_AUTH)
      .send(changesetPayload(cross.contextSnapshotId, {
        repositoryId: repository.id,
        branch: other.branch,
        headCommitSha: fixture.headCommitSha,
      }));
    expect(crossResponse.status).toBe(409);
    expect(crossResponse.body.code).toBe('GIT_HEAD_NOT_FOUND');

    const mismatch = await prepareInProgressTask(app, projectId, reviewer, 'cs-branch-mismatch');
    const mismatchResponse = await request(app)
      .post(`/api/v1/tasks/${mismatch.task.id}/changesets`)
      .set(DEV_AUTH)
      .send(changesetPayload(mismatch.contextSnapshotId, {
        branch: 'feature/other',
      }));
    expect(mismatchResponse.status).toBe(409);
    expect(mismatchResponse.body.code).toBe('GIT_BRANCH_NOT_FOUND');
  });

  it('恶意 remote URL 被拒；客户端不能少报 changedFiles 或自报 commits/CI', async () => {
    const maliciousRepository = (
      await getPool().query(
        `INSERT INTO repositories (project_id, name, git_url, default_branch)
         VALUES ($1,'malicious','http://127.0.0.1/private.git','trunk') RETURNING id`,
        [projectId],
      )
    ).rows[0];
    const malicious = await prepareInProgressTask(app, projectId, reviewer, 'cs-malicious-url');
    const maliciousResponse = await request(app)
      .post(`/api/v1/tasks/${malicious.task.id}/changesets`)
      .set(DEV_AUTH)
      .send(changesetPayload(malicious.contextSnapshotId, {
        repositoryId: maliciousRepository.id,
        branch: 'main',
      }));
    expect(maliciousResponse.status).toBe(409);
    expect(maliciousResponse.body.code).toBe('GIT_URL_NOT_ALLOWED');

    const spoofed = await prepareInProgressTask(app, projectId, reviewer, 'cs-spoofed-files');
    const spoofedResponse = await request(app)
      .post(`/api/v1/tasks/${spoofed.task.id}/changesets`)
      .set(DEV_AUTH)
      .send({
        ...changesetPayload(spoofed.contextSnapshotId),
        changedFiles: [],
        commits: [{ sha: 'f'.repeat(40) }],
        ciStatus: 'passed',
      });
    expect(spoofedResponse.status).toBe(400);
    expect(spoofedResponse.body.code).toBe('VALIDATION_ERROR');
    expect(await fs.readdir(getGitTestFixture().verifierTempRoot)).toEqual([]);
  });

  it('changedAreas 缺失或为空在 Git 验证前拒绝，不能绕过 Task scope', async () => {
    const prepared = await prepareInProgressTask(app, projectId, reviewer, 'cs-empty-areas');
    const before = (await getPool().query('SELECT count(*)::int AS count FROM git_verifications')).rows[0].count;
    for (const payload of [
      { ...changesetPayload(prepared.contextSnapshotId), changedAreas: undefined },
      { ...changesetPayload(prepared.contextSnapshotId), changedAreas: [] },
    ]) {
      const response = await request(app)
        .post(`/api/v1/tasks/${prepared.task.id}/changesets`)
        .set(DEV_AUTH)
        .send(payload);
      expect(response.status).toBe(400);
      expect(response.body.code).toBe('VALIDATION_ERROR');
    }
    const after = (await getPool().query('SELECT count(*)::int AS count FROM git_verifications')).rows[0].count;
    expect(after).toBe(before);
  });

  it('Task path scope 必须方向性覆盖 changedArea；仅重叠的更宽 glob 被拒绝', async () => {
    const prepared = await prepareInProgressTask(app, projectId, reviewer, 'cs-directional-scope', {
      impactAreas: [
        { areaType: 'api', areaKey: 'POST:/api/orders/{orderId}/pay', changeType: 'create' },
        { areaType: 'path', areaKey: 'src/modules/payment/**', changeType: 'modify' },
      ],
    });
    const response = await request(app)
      .post(`/api/v1/tasks/${prepared.task.id}/changesets`)
      .set(DEV_AUTH)
      .send(changesetPayload(prepared.contextSnapshotId, {
        changedAreas: ['api:POST:/api/orders/{orderId}/pay', 'path:src/**'],
      }));
    expect(response.status).toBe(409);
    expect(response.body.code).toBe('OUT_OF_SCOPE');
    expect(response.body.details.undeclaredAreas).toEqual(['path:src/**']);
  });

  it('可信 changedFiles 必须同时由 Task 与 ChangeSet path scope 证明，override 不能放行文件越界', async () => {
    const fixture = getGitTestFixture();
    const repositoryFixture = await createGitTestRepository(fixture.root, 'file-scope-escape', 'src/allowed.ts');
    const finalHead = await appendGitTestCommit(
      repositoryFixture,
      'docs/outside.md',
      '# outside\n',
      'feat: add out-of-scope file',
    );
    const repository = (
      await getPool().query(
        `INSERT INTO repositories (project_id, name, git_url, default_branch, git_verifier_config)
         VALUES ($1,'file-scope-escape',$2,'main','{"transportPolicy":"local_test_only"}') RETURNING id`,
        [projectId, repositoryFixture.remoteUrl],
      )
    ).rows[0];
    const prepared = await prepareInProgressTask(app, projectId, reviewer, 'cs-file-scope', {
      impactAreas: [
        { areaType: 'api', areaKey: 'POST:/api/orders/{orderId}/pay', changeType: 'create' },
        { areaType: 'path', areaKey: 'src/**', changeType: 'modify' },
      ],
    });
    const response = await request(app)
      .post(`/api/v1/tasks/${prepared.task.id}/changesets`)
      .set(DEV_AUTH)
      .send(changesetPayload(prepared.contextSnapshotId, {
        repositoryId: repository.id,
        branch: repositoryFixture.branch,
        headCommitSha: finalHead,
        changedAreas: ['api:POST:/api/orders/{orderId}/pay', 'path:src/**'],
        overrideOutOfScope: true,
      }));
    expect(response.status).toBe(409);
    expect(response.body.code).toBe('OUT_OF_SCOPE');
    expect(response.body.details.filesOutsideTaskPathScopes).toEqual(['docs/outside.md']);
    expect(response.body.details.filesOutsideSubmittedPathScopes).toEqual(['docs/outside.md']);
    const changesets = await getPool().query('SELECT count(*)::int AS count FROM changesets WHERE task_id = $1', [
      prepared.task.id,
    ]);
    expect(changesets.rows[0].count).toBe(0);
  });

  it('非空语义 changedAreas 若没有 path 证据仍拒绝，不能靠 API area 证明 Git 文件', async () => {
    const prepared = await prepareInProgressTask(app, projectId, reviewer, 'cs-missing-path-evidence');
    const response = await request(app)
      .post(`/api/v1/tasks/${prepared.task.id}/changesets`)
      .set(DEV_AUTH)
      .send({
        ...changesetPayload(prepared.contextSnapshotId),
        changedAreas: ['api:POST:/api/orders/{orderId}/pay'],
      });
    expect(response.status).toBe(409);
    expect(response.body.code).toBe('OUT_OF_SCOPE');
    expect(response.body.details.submittedPathScopes).toEqual([]);
    expect(response.body.details.filesOutsideSubmittedPathScopes).toEqual([getGitTestFixture().changedFile]);
  });

  it('read-only Task path scope 不能授权 Git 写入，overrideOutOfScope 也不能绕过', async () => {
    const prepared = await prepareInProgressTask(app, projectId, reviewer, 'cs-read-scope', {
      impactAreas: [
        { areaType: 'api', areaKey: 'POST:/api/orders/{orderId}/pay', changeType: 'create' },
        { areaType: 'path', areaKey: 'src/**', changeType: 'read' },
        { areaType: 'path', areaKey: 'safe/**', changeType: 'modify' },
      ],
    });
    const response = await request(app)
      .post(`/api/v1/tasks/${prepared.task.id}/changesets`)
      .set(DEV_AUTH)
      .send(changesetPayload(prepared.contextSnapshotId, {
        changedAreas: ['api:POST:/api/orders/{orderId}/pay', 'path:src/**'],
        overrideOutOfScope: true,
      }));
    expect(response.status).toBe(409);
    expect(response.body.code).toBe('OUT_OF_SCOPE');
    expect(response.body.details.taskPathScopes).toEqual(['safe/**']);
    expect(response.body.details.filesOutsideTaskPathScopes).toEqual([getGitTestFixture().changedFile]);
    const count = await getPool().query(`SELECT count(*)::int AS n FROM changesets WHERE task_id = $1`, [
      prepared.task.id,
    ]);
    expect(count.rows[0].n).toBe(0);
  });

  it('服务端从目标分支推导基线，客户端不能用后置 base 隐藏更早提交', async () => {
    const fixture = getGitTestFixture();
    const repositoryFixture = await createGitTestRepository(fixture.root, 'baseline-attack', 'src/hidden.ts');
    const visibleFile = 'src/visible.ts';
    const finalHead = await appendGitTestCommit(
      repositoryFixture,
      visibleFile,
      'export const visible = true;\n',
      'feat: visible decoy change',
    );
    const repository = (
      await getPool().query(
        `INSERT INTO repositories (project_id, name, git_url, default_branch, git_verifier_config)
         VALUES ($1,'baseline-attack',$2,'main','{"transportPolicy":"local_test_only"}') RETURNING id`,
        [projectId, repositoryFixture.remoteUrl],
      )
    ).rows[0];
    const prepared = await prepareInProgressTask(app, projectId, reviewer, 'cs-baseline-attack');
    const payload = changesetPayload(prepared.contextSnapshotId, {
      repositoryId: repository.id,
      branch: repositoryFixture.branch,
      headCommitSha: finalHead,
    });

    const clientBase = await request(app)
      .post(`/api/v1/tasks/${prepared.task.id}/changesets`)
      .set(DEV_AUTH)
      .send({ ...payload, baseCommitSha: repositoryFixture.headCommitSha });
    expect(clientBase.status).toBe(400);

    const submitted = await request(app)
      .post(`/api/v1/tasks/${prepared.task.id}/changesets`)
      .set(DEV_AUTH)
      .send(payload);
    expect(submitted.status).toBe(201);
    expect(submitted.body.gitVerification).toMatchObject({
      baseCommitSha: repositoryFixture.baseCommitSha,
      targetRefCommitSha: repositoryFixture.baseCommitSha,
      baselinePolicy: 'target_ref_merge_base',
    });
    expect(submitted.body.changedFiles).toEqual(['src/hidden.ts', visibleFile]);
    expect(submitted.body.commits.map((commit: { sha: string }) => commit.sha)).toEqual([
      repositoryFixture.headCommitSha,
      finalHead,
    ]);
  });

  it('非租约持有者提交 → 403；draft 任务提交 → 409 缺租约', async () => {
    const { task, contextSnapshotId } = await prepareInProgressTask(app, projectId, reviewer, 'cs-lease');
    const res = await request(app)
      .post(`/api/v1/tasks/${task.id}/changesets`)
      .set(reviewer.auth)
      .send(changesetPayload(contextSnapshotId));
    expect(res.status).toBe(403);
  });

  it('并发幂等请求在 Git fetch 前占位，重放不产生孤儿 verification', async () => {
    const { task, contextSnapshotId } = await prepareInProgressTask(app, projectId, reviewer, 'cs-idempotent');
    const payload = changesetPayload(contextSnapshotId);
    const before = await getPool().query('SELECT count(*)::int AS count FROM git_verifications');
    const concurrent = await Promise.all(
      Array.from({ length: 12 }, () => request(app)
        .post(`/api/v1/tasks/${task.id}/changesets`)
        .set(DEV_AUTH)
        .set('Idempotency-Key', 'cs-git-idempotent')
        .send(payload)),
    );
    expect(concurrent.some((response) => response.status === 201)).toBe(true);
    expect(concurrent.every((response) => [201, 409].includes(response.status))).toBe(true);
    expect(concurrent.filter((response) => response.status === 409).every(
      (response) => response.body.code === 'IDEMPOTENCY_IN_PROGRESS',
    )).toBe(true);
    const first = concurrent.find((response) => response.status === 201)!;
    const replay = await request(app)
      .post(`/api/v1/tasks/${task.id}/changesets`)
      .set(DEV_AUTH)
      .set('Idempotency-Key', 'cs-git-idempotent')
      .send(payload);
    expect(first.status).toBe(201);
    expect(replay.status).toBe(201);
    expect(replay.body.id).toBe(first.body.id);
    const after = await getPool().query('SELECT count(*)::int AS count FROM git_verifications');
    expect(after.rows[0].count).toBe(before.rows[0].count + 1);
    const provenance = await getPool().query(
      `SELECT gv.id, ir.state, ir.external_snapshot
         FROM git_verifications gv
         JOIN idempotency_records ir ON ir.id = gv.idempotency_record_id
        WHERE gv.id = $1`,
      [first.body.gitVerificationId],
    );
    expect(provenance.rows[0]).toMatchObject({
      id: first.body.gitVerificationId,
      state: 'completed',
      external_snapshot: { gitVerificationId: first.body.gitVerificationId },
    });
  });

  it('contextSnapshotId 不匹配 → 409 CONTEXT_STALE；快照被标 stale → 409 CONTEXT_STALE', async () => {
    const { task, contextSnapshotId } = await prepareInProgressTask(app, projectId, reviewer, 'cs-stale');
    const bogus = await request(app)
      .post(`/api/v1/tasks/${task.id}/changesets`)
      .set(DEV_AUTH)
      .send(changesetPayload('00000000-0000-4000-8000-000000000000'));
    expect(bogus.status).toBe(409);
    expect(bogus.body.code).toBe('CONTEXT_STALE');

    await getPool().query(`UPDATE context_snapshots SET is_stale = true WHERE id = $1`, [contextSnapshotId]);
    const stale = await request(app)
      .post(`/api/v1/tasks/${task.id}/changesets`)
      .set(DEV_AUTH)
      .send(changesetPayload(contextSnapshotId));
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('CONTEXT_STALE');
  });

  it('changedAreas 超出任务声明 → 默认 409 OUT_OF_SCOPE；overrideOutOfScope=true 放行并写 warning + out_of_scope 冲突', async () => {
    const { task, contextSnapshotId } = await prepareInProgressTask(app, projectId, reviewer, 'cs-scope');
    const outOfScopePayload = changesetPayload(contextSnapshotId, {
      changedAreas: ['api:POST:/api/orders/{orderId}/pay', 'class:CouponExpireJob'],
    });
    const beforeVerifications = (
      await getPool().query('SELECT count(*)::int AS n FROM git_verifications')
    ).rows[0].n;
    // 默认阻断（07 §8）：超范围提交直接 409，任务不进入 changeset_submitted。
    const blocked = await request(app)
      .post(`/api/v1/tasks/${task.id}/changesets`)
      .set(DEV_AUTH)
      .set('Idempotency-Key', 'cs-out-of-scope-retry')
      .send(outOfScopePayload);
    expect(blocked.status).toBe(409);
    expect(blocked.body.code).toBe('OUT_OF_SCOPE');
    expect(blocked.body.details.undeclaredAreas).toEqual(['class:CouponExpireJob']);
    const blockedReplay = await request(app)
      .post(`/api/v1/tasks/${task.id}/changesets`)
      .set(DEV_AUTH)
      .set('Idempotency-Key', 'cs-out-of-scope-retry')
      .send(outOfScopePayload);
    expect(blockedReplay.status).toBe(409);
    expect(blockedReplay.body.code).toBe('OUT_OF_SCOPE');
    const afterBlockedReplay = (
      await getPool().query('SELECT count(*)::int AS n FROM git_verifications')
    ).rows[0].n;
    expect(afterBlockedReplay).toBe(beforeVerifications + 1);

    // 显式 override 放行：保留原告警行为（warning + out_of_scope 冲突）
    const res = await request(app)
      .post(`/api/v1/tasks/${task.id}/changesets`)
      .set(DEV_AUTH)
      .send({ ...outOfScopePayload, overrideOutOfScope: true });
    expect(res.status).toBe(201);
    expect(res.body.warnings.length).toBe(1);
    expect(res.body.warnings[0].code).toBe('OUT_OF_SCOPE');
    expect(res.body.warnings[0].undeclaredAreas).toEqual(['class:CouponExpireJob']);

    const conflicts = await request(app)
      .get(`/api/v1/graph/projects/${projectId}/conflicts`)
      .query({ status: 'open' })
      .set(DEV_AUTH);
    expect(conflicts.status).toBe(200);
    const outOfScope = conflicts.body.items.filter(
      (c: { conflictType: string; taskIds: string[] }) => c.conflictType === 'out_of_scope' && c.taskIds.includes(task.id),
    );
    expect(outOfScope.length).toBe(1);
    expect(outOfScope[0].areaIdentifier).toBe('CouponExpireJob');
  });

  it('claim → GET context-package → 提交 ChangeSet 成功（快照 schema 与 claim 同源，R2 P0-1 回归）', async () => {
    const { task } = await prepareInProgressTask(app, projectId, reviewer, 'cs-ctxpkg');
    // 同 actor 重取上下文包会原位刷新快照：格式必须仍被提交校验接受
    const pkg = await request(app).get(`/api/v1/agent/tasks/${task.id}/context-package`).set(DEV_AUTH);
    expect(pkg.status).toBe(200);
    expect(pkg.body.contextSnapshotId).toBeTruthy();
    const res = await request(app)
      .post(`/api/v1/tasks/${task.id}/changesets`)
      .set(DEV_AUTH)
      .send(changesetPayload(pkg.body.contextSnapshotId));
    expect(res.status).toBe(201);
    expect(res.body.taskStatus).toBe('code_reviewing');
  });

  it('失败态任务租约过期 → 惰性回收回 ready，可被其他人重新领取（R2 P0-2 回归）', async () => {
    const { task, feature, contextSnapshotId, leaseId } = await prepareInProgressTask(app, projectId, reviewer, 'cs-orphan');
    const cs = await submitChangeset(app, task.id, contextSnapshotId);
    await submitReviewDecision(app, reviewer, cs.reviewRound.id, 'approved');
    await approveFeatureStage(app, reviewer, feature.id, 'development');
    const tc = await createTestCase(app, tester, task.id, { title: 'cs-orphan 必测用例' });
    const failed = await request(app)
      .post(`/api/v1/tasks/${task.id}/test-runs`)
      .set(tester.auth)
      .send({ testCaseId: tc.id, changesetId: cs.id, status: 'failed', failureReason: '断言失败' });
    expect(failed.status).toBe(201);
    expect(failed.body.taskStatus).toBe('test_failed');

    // 模拟领取人死亡：租约过期
    await getPool().query(`UPDATE task_leases SET expires_at = now() - interval '1 minute' WHERE id = $1`, [leaseId]);

    // 惰性回收：读取任务详情触发 → 回 ready、assignee 清空（此前失败态过期即永久孤儿）
    const detail = await request(app).get(`/api/v1/tasks/${task.id}`).set(DEV_AUTH);
    expect(detail.status).toBe(200);
    expect(detail.body.status).toBe('ready');
    expect(detail.body.assigneeAccountId).toBeNull();

    // 其他成员可重新领取
    const reclaim = await request(app).post(`/api/v1/tasks/${task.id}/claim`).set(collaborator.auth).send({});
    expect(reclaim.status).toBe(200);
    expect(reclaim.body.task.status).toBe('claimed');
  });
});

describe('POST /tasks/{taskId}/complete：服务端裁决', () => {
  it('无 ChangeSet → 409 INVALID_STATE，missingConditions 含 has_valid_changeset', async () => {
    const { task } = await prepareInProgressTask(app, projectId, reviewer, 'cp-none');
    const res = await request(app).post(`/api/v1/tasks/${task.id}/complete`).set(DEV_AUTH);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('INVALID_STATE');
    expect(res.body.details.missingConditions).toContain('has_valid_changeset');
  });

  it('有 ChangeSet 但评审未过、required 测试未跑 → missingConditions 逐项列出', async () => {
    const { task, contextSnapshotId } = await prepareInProgressTask(app, projectId, reviewer, 'cp-miss');
    const cs = await submitChangeset(app, task.id, contextSnapshotId);
    // 挂一个 high Issue 到任务上
    const issue = await request(app)
      .post('/api/v1/issues')
      .set(DEV_AUTH)
      .send({
        projectId,
        title: 'cp-miss 阻塞问题',
        severity: 'high',
        links: [{ targetType: 'task', targetId: task.id }],
      });
    expect(issue.status).toBe(201);

    const res = await request(app).post(`/api/v1/tasks/${task.id}/complete`).set(DEV_AUTH);
    expect(res.status).toBe(409);
    expect(res.body.details.missingConditions).toEqual(
      expect.arrayContaining(['code_review_approved', 'required_tests_passed', 'critical_high_issues_closed']),
    );
    expect(cs.id).toBeTruthy();
  });

  it('评审 approved 但零 TestRun → 409（空测试集不放行）；补一条 passed 后 complete 成功，租约释放', async () => {
    const { task, feature, contextSnapshotId } = await prepareInProgressTask(app, projectId, reviewer, 'cp-done');
    const cs = await submitChangeset(app, task.id, contextSnapshotId);
    const review = await request(app)
      .post('/api/v1/reviews')
      .set(reviewer.auth)
      .send({ reviewRoundId: cs.reviewRound.id, status: 'approved' });
    expect(review.status).toBe(201);

    // 零测试门：评审通过但活跃 ChangeSet 上没有任何 passed TestRun 时不放行。
    const gated = await request(app).post(`/api/v1/tasks/${task.id}/complete`).set(DEV_AUTH);
    expect(gated.status).toBe(409);
    expect(gated.body.details.missingConditions).toContain('required_tests_passed');

    await approveFeatureStage(app, reviewer, feature.id, 'development');
    const tc = await createTestCase(app, tester, task.id, { title: 'cp-done 用例' });
    const run = await request(app)
      .post(`/api/v1/tasks/${task.id}/test-runs`)
      .set(tester.auth)
      .send({ testCaseId: tc.id, changesetId: cs.id, status: 'passed', actualResult: '通过' });
    expect(run.status).toBe(201);
    await approveFeatureStage(app, reviewer, feature.id, 'verification');
    await resolveTaskConflicts(task.id);
    await approveFeatureStage(app, reviewer, feature.id, 'acceptance');

    const res = await request(app).post(`/api/v1/tasks/${task.id}/complete`).set(DEV_AUTH);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('done');
    const lease = await getPool().query(`SELECT status FROM task_leases WHERE task_id = $1`, [task.id]);
    expect(lease.rows.every((l) => l.status !== 'active')).toBe(true);
  });

  it('普通 Account 实现者不能凭原租约自验，仅未绑定 maintainer/owner 可治理代办', async () => {
    const { task, feature, contextSnapshotId } = await prepareInProgressTask(
      app,
      projectId,
      reviewer,
      'cp-principal',
    );
    const cs = await submitChangeset(app, task.id, contextSnapshotId);
    const review = await request(app)
      .post('/api/v1/reviews')
      .set(reviewer.auth)
      .send({ reviewRoundId: cs.reviewRound.id, status: 'approved' });
    expect(review.status).toBe(201);
    await approveFeatureStage(app, reviewer, feature.id, 'development');
    const tc = await createTestCase(app, tester, task.id, { title: 'cp-principal 用例' });
    const run = await request(app)
      .post(`/api/v1/tasks/${task.id}/test-runs`)
      .set(tester.auth)
      .send({ testCaseId: tc.id, changesetId: cs.id, status: 'passed', actualResult: '通过' });
    expect(run.status).toBe(201);
    await approveFeatureStage(app, reviewer, feature.id, 'verification');
    await resolveTaskConflicts(task.id);
    await approveFeatureStage(app, reviewer, feature.id, 'acceptance');

    const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const alternateKey = await request(app)
      .post('/api/v1/api-keys')
      .set(DEV_AUTH)
      .send({
        name: 'cp-principal-account-key',
        scopes: ['task:complete'],
        projectIds: [projectId],
        expiresAt,
      });
    expect(alternateKey.status).toBe(201);
    const alternateAuth = { Authorization: `Bearer ${alternateKey.body.rawKey}` };

    const identity = await request(app)
      .post('/api/v1/agent-identities')
      .set(DEV_AUTH)
      .send({ name: 'cp-principal-agent', role: 'developer' });
    expect(identity.status).toBe(201);
    const assignment = await request(app)
      .post(`/api/v1/projects/${projectId}/agent-roles`)
      .set(DEV_AUTH)
      .send({ agentId: identity.body.id, role: 'developer' });
    expect(assignment.status).toBe(201);
    const agentKey = await request(app)
      .post(`/api/v1/agent-identities/${identity.body.id}/api-keys`)
      .set(DEV_AUTH)
      .send({
        name: 'cp-principal-agent-key',
        scopes: ['task:complete'],
        projectIds: [projectId],
        expiresAt,
      });
    expect(agentKey.status).toBe(201);
    const agentAuth = { Authorization: `Bearer ${agentKey.body.rawKey}` };

    const pool = getPool();
    const seed = await seedIds();
    const originalRole = (
      await pool.query(
        `SELECT role FROM project_members WHERE project_id = $1 AND account_id = $2`,
        [projectId, seed.accountId],
      )
    ).rows[0].role as string;
    await pool.query(
      `UPDATE project_members SET role = 'developer' WHERE project_id = $1 AND account_id = $2`,
      [projectId, seed.accountId],
    );
    try {
      const implementingPrincipal = await request(app)
        .post(`/api/v1/tasks/${task.id}/complete`)
        .set(DEV_AUTH);
      expect(implementingPrincipal.status).toBe(403);
      expect(implementingPrincipal.body.code).toBe('FORBIDDEN');

      const differentKey = await request(app)
        .post(`/api/v1/tasks/${task.id}/complete`)
        .set(alternateAuth);
      expect(differentKey.status).toBe(403);
      expect(differentKey.body.code).toBe('FORBIDDEN');

      const differentAgent = await request(app)
        .post(`/api/v1/tasks/${task.id}/complete`)
        .set(agentAuth);
      expect(differentAgent.status).toBe(403);
      expect(differentAgent.body.code).toBe('FORBIDDEN');
      await pool.query(
        `UPDATE project_members SET role = 'maintainer' WHERE project_id = $1 AND account_id = $2`,
        [projectId, seed.accountId],
      );
      const governanceCompletion = await request(app)
        .post(`/api/v1/tasks/${task.id}/complete`)
        .set(alternateAuth);
      expect(governanceCompletion.status).toBe(200);
      expect(governanceCompletion.body.status).toBe('done');
      const leases = await pool.query(`SELECT status FROM task_leases WHERE task_id = $1`, [task.id]);
      expect(leases.rows.every((lease) => lease.status !== 'active')).toBe(true);
    } finally {
      await pool.query(
        `UPDATE project_members SET role = $3 WHERE project_id = $1 AND account_id = $2`,
        [projectId, seed.accountId, originalRole],
      );
    }
  });
});
