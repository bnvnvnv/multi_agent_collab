import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createTestApp, destroyTestApp, DEV_AUTH, seedIds } from '../../test/setup.js';
import { getPool } from '../../database/db.js';
import {
  prepareInProgressTask,
  registerMember,
  submitChangeset,
  type Actor,
} from '../../test/helpers.js';

let app: Express;
let projectId: string;
let reviewer: Actor;

beforeAll(async () => {
  app = await createTestApp();
  projectId = (await seedIds()).projectId;
  reviewer = await registerMember(app, projectId, 'ci-config-reviewer');
});
afterAll(destroyTestApp);

describe('CI trusted execution configuration', () => {
  it('ci-config 需要 admin；owner 可独立配置 CI 与机器验收门', async () => {
    const denied = await request(app)
      .post(`/api/v1/projects/${projectId}/ci-config`)
      .set(reviewer.auth)
      .send({ ciRequired: true });
    expect(denied.status).toBe(403);

    const enabled = await request(app)
      .post(`/api/v1/projects/${projectId}/ci-config`)
      .set(DEV_AUTH)
      .send({ ciRequired: true, machineAcceptanceRequired: true });
    expect(enabled.status).toBe(200);
    expect(enabled.body).toEqual(expect.objectContaining({
      ciRequired: true,
      machineAcceptanceRequired: true,
    }));
  });

  it('旧 ci-runs 自报入口拒绝普通凭证，结果只能来自 Runner Attestation', async () => {
    const response = await request(app)
      .post('/api/v1/changesets/00000000-0000-4000-8000-000000000000/ci-runs')
      .set(DEV_AUTH)
      .send({ status: 'passed', commitSha: 'deadbeef' });
    expect(response.status).toBe(403);
    expect(response.body.code).toBe('FORBIDDEN');
    expect(response.body.message).toContain('Runner Job Attestation');
  });

  it('对已有 ChangeSet 开启 CI 会幂等补建 Job、重算状态，并支持关闭后重新启用', async () => {
    await request(app)
      .post(`/api/v1/projects/${projectId}/ci-config`)
      .set(DEV_AUTH)
      .send({ ciRequired: false });
    const prepared = await prepareInProgressTask(app, projectId, reviewer, 'ci-policy-reconcile');
    const changeset = await submitChangeset(app, prepared.task.id, prepared.contextSnapshotId);
    expect(changeset.taskStatus).toBe('code_reviewing');
    expect((
      await getPool().query('SELECT count(*)::int AS n FROM runner_jobs WHERE changeset_id = $1', [changeset.id])
    ).rows[0].n).toBe(0);

    const enableKey = '00000000-0000-4000-8000-000000000101';
    const enabled = await request(app)
      .post(`/api/v1/projects/${projectId}/ci-config`)
      .set(DEV_AUTH)
      .set('Idempotency-Key', enableKey)
      .send({ ciRequired: true });
    expect(enabled.status).toBe(200);
    expect((
      await getPool().query(
        `SELECT status FROM runner_jobs WHERE changeset_id = $1 AND job_type = 'ci'`,
        [changeset.id],
      )
    ).rows).toEqual([{ status: 'queued' }]);
    expect((await getPool().query('SELECT ci_status FROM changesets WHERE id = $1', [changeset.id])).rows[0].ci_status)
      .toBe('pending');
    expect((await getPool().query('SELECT status FROM tasks WHERE id = $1', [prepared.task.id])).rows[0].status)
      .toBe('ci_running');

    const replay = await request(app)
      .post(`/api/v1/projects/${projectId}/ci-config`)
      .set(DEV_AUTH)
      .set('Idempotency-Key', enableKey)
      .send({ ciRequired: true });
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(enabled.body);
    const reused = await request(app)
      .post(`/api/v1/projects/${projectId}/ci-config`)
      .set(DEV_AUTH)
      .set('Idempotency-Key', enableKey)
      .send({ ciRequired: false });
    expect(reused.status).toBe(409);
    expect(reused.body.code).toBe('IDEMPOTENCY_KEY_REUSED');

    const repeated = await request(app)
      .post(`/api/v1/projects/${projectId}/ci-config`)
      .set(DEV_AUTH)
      .set('Idempotency-Key', '00000000-0000-4000-8000-000000000102')
      .send({ ciRequired: true });
    expect(repeated.status).toBe(200);
    expect((
      await getPool().query('SELECT count(*)::int AS n FROM runner_jobs WHERE changeset_id = $1', [changeset.id])
    ).rows[0].n).toBe(1);

    const disabled = await request(app)
      .patch(`/api/v1/projects/${projectId}/settings`)
      .set(DEV_AUTH)
      .send({ ciRequired: false });
    expect(disabled.status).toBe(200);
    expect((
      await getPool().query('SELECT status FROM runner_jobs WHERE changeset_id = $1', [changeset.id])
    ).rows[0].status).toBe('cancelled');
    expect((await getPool().query('SELECT ci_status FROM changesets WHERE id = $1', [changeset.id])).rows[0].ci_status)
      .toBeNull();
    expect((await getPool().query('SELECT status FROM tasks WHERE id = $1', [prepared.task.id])).rows[0].status)
      .toBe('code_reviewing');

    const reenabled = await request(app)
      .patch(`/api/v1/projects/${projectId}/settings`)
      .set(DEV_AUTH)
      .send({ ciRequired: true });
    expect(reenabled.status).toBe(200);
    const jobs = (
      await getPool().query(
        `SELECT id, status, spec_json->>'ciPolicyRevision' AS policy_revision
           FROM runner_jobs WHERE changeset_id = $1 ORDER BY created_at`,
        [changeset.id],
      )
    ).rows;
    expect(jobs).toHaveLength(2);
    expect(jobs.map((job) => job.status)).toEqual(['cancelled', 'queued']);
    expect(jobs[0].id).not.toBe(jobs[1].id);
    expect(Number(jobs[1].policy_revision)).toBeGreaterThan(Number(jobs[0].policy_revision));
    expect((await getPool().query('SELECT ci_status FROM changesets WHERE id = $1', [changeset.id])).rows[0].ci_status)
      .toBe('pending');
    expect((await getPool().query('SELECT status FROM tasks WHERE id = $1', [prepared.task.id])).rows[0].status)
      .toBe('ci_running');
  });
});
