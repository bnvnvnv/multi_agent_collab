import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createTestApp, destroyTestApp, DEV_AUTH, seedIds } from '../../test/setup.js';
import { getPool, withTransaction } from '../../database/db.js';
import { hashApiKey } from '../../common/auth.js';
import { writeTimeline } from '../../common/infra.js';

let app: Express;
let projectId: string;
let accountId: string;
let apiKeyId: string;

beforeAll(async () => {
  app = await createTestApp();
  ({ projectId, accountId, apiKeyId } = await seedIds());
});

afterAll(destroyTestApp);

describe('事务审计与查询', () => {
  it('writeTimeline 在同一事务写成功 Audit，并传播 request/idempotency 信息', async () => {
    const requestId = 'audit-request-0001';
    const created = await request(app)
      .post('/api/v1/projects')
      .set(DEV_AUTH)
      .set('X-Request-Id', requestId)
      .set('Idempotency-Key', 'audit-project-create-0001')
      .send({ name: 'audit-project' });
    expect(created.status).toBe(201);
    expect(created.headers['x-request-id']).toBe(requestId);

    const timeline = (
      await getPool().query(
        `SELECT id, request_id, idempotency_key FROM timeline_events
          WHERE event_type = 'project.created' AND target_id = $1`,
        [created.body.id],
      )
    ).rows[0];
    const audit = (
      await getPool().query(
        `SELECT * FROM audit_logs WHERE timeline_event_id = $1`,
        [timeline.id],
      )
    ).rows[0];
    expect(timeline).toMatchObject({ request_id: requestId, idempotency_key: 'audit-project-create-0001' });
    expect(audit).toMatchObject({
      project_id: created.body.id,
      action: 'project.created',
      target_type: 'project',
      target_id: created.body.id,
      request_id: requestId,
      idempotency_key: 'audit-project-create-0001',
      request_method: 'POST',
      success: true,
    });
  });

  it('owner 可分页查询项目 Audit，非管理员被拒且拒绝本身写 Audit', async () => {
    const listed = await request(app)
      .get(`/api/v1/projects/${projectId}/audit-logs`)
      .query({ page: 1, pageSize: 1 })
      .set(DEV_AUTH);
    expect(listed.status).toBe(200);
    expect(listed.body.page).toBe(1);
    expect(listed.body.pageSize).toBe(1);
    expect(Array.isArray(listed.body.items)).toBe(true);

    const rawKey = 'audit-viewer-key';
    const viewer = (
      await getPool().query(`INSERT INTO accounts (display_name) VALUES ('audit-viewer') RETURNING id`)
    ).rows[0];
    const key = (
      await getPool().query(
        `INSERT INTO api_keys (account_id, name, key_hash, scopes)
         VALUES ($1,'audit-viewer-key',$2,$3) RETURNING id`,
        [viewer.id, hashApiKey(rawKey), ['project:read']],
      )
    ).rows[0];
    await getPool().query(
      `INSERT INTO project_members (project_id, account_id, role) VALUES ($1,$2,'viewer')`,
      [projectId, viewer.id],
    );
    await getPool().query(
      `INSERT INTO api_key_project_scopes (api_key_id, project_id) VALUES ($1,$2)`,
      [key.id, projectId],
    );

    const deniedRequestId = 'audit-denied-0001';
    const denied = await request(app)
      .get(`/api/v1/projects/${projectId}/audit-logs`)
      .set('Authorization', `Bearer ${rawKey}`)
      .set('X-Request-Id', deniedRequestId);
    expect(denied.status).toBe(403);
    const failure = (
      await getPool().query(`SELECT * FROM audit_logs WHERE request_id = $1`, [deniedRequestId])
    ).rows[0];
    expect(failure).toMatchObject({
      project_id: projectId,
      account_id: viewer.id,
      api_key_id: key.id,
      action: 'authorization.denied',
      success: false,
      error_code: 'FORBIDDEN',
    });
  });

  it('Audit 表拒绝 UPDATE、DELETE 和 TRUNCATE', async () => {
    const id = (
      await getPool().query(`SELECT id FROM audit_logs ORDER BY created_at LIMIT 1`)
    ).rows[0].id;
    await expect(getPool().query(`UPDATE audit_logs SET action = 'tampered' WHERE id = $1`, [id])).rejects.toThrow(
      'audit_logs is append-only',
    );
    await expect(getPool().query(`DELETE FROM audit_logs WHERE id = $1`, [id])).rejects.toThrow(
      'audit_logs is append-only',
    );
    await expect(getPool().query(`TRUNCATE audit_logs`)).rejects.toThrow('audit_logs is append-only');
  });

  it('业务事务回滚时 Timeline 与成功 Audit 一起回滚', async () => {
    const eventType = 'test.transaction_rollback';
    await expect(
      withTransaction(async (client) => {
        await writeTimeline(
          client,
          {
            accountId,
            accountName: 'demo-owner',
            apiKeyId,
            agentId: null,
            agentName: null,
          },
          {
            projectId,
            eventType,
            targetType: 'project',
            targetId: projectId,
            summary: '该事件必须回滚',
          },
        );
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    const timelineCount = (
      await getPool().query(`SELECT count(*)::int AS n FROM timeline_events WHERE event_type = $1`, [eventType])
    ).rows[0].n;
    const auditCount = (
      await getPool().query(`SELECT count(*)::int AS n FROM audit_logs WHERE action = $1`, [eventType])
    ).rows[0].n;
    expect(timelineCount).toBe(0);
    expect(auditCount).toBe(0);
  });
});
