import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { getPool } from '../../database/db.js';
import { createTestApp, destroyTestApp, DEV_AUTH, seedIds } from '../../test/setup.js';

let app: Express;
let projectId: string;

beforeAll(async () => {
  app = await createTestApp();
  projectId = (await seedIds()).projectId;
});

afterAll(destroyTestApp);

describe('Task Gate：Issue 只能由可信结论解除', () => {
  it('伪造终态不解锁；管理员结构化风险接受才解锁 critical Issue', async () => {
    const task = (
      await getPool().query(
        `INSERT INTO tasks (project_id, title, status, goal, boundary_json, completion_criteria)
         VALUES ($1, 'issue gate task', 'ready', 'gate', '{"inScope":["gate"]}', '["gate"]')
         RETURNING *`,
        [projectId],
      )
    ).rows[0];
    const issue = await request(app)
      .post('/api/v1/issues')
      .set(DEV_AUTH)
      .send({
        projectId,
        title: 'critical gate issue',
        severity: 'critical',
        links: [{ targetType: 'task', targetId: task.id }],
      });
    expect(issue.status).toBe(201);

    await getPool().query("UPDATE issues SET status = 'wont_fix' WHERE id = $1", [issue.body.id]);
    const forged = await request(app).get(`/api/v1/tasks/${task.id}/gates`).set(DEV_AUTH);
    expect(forged.status).toBe(200);
    expect(forged.body.claim.missingConditions).toContain('critical_issues_closed');

    await getPool().query("UPDATE issues SET status = 'open' WHERE id = $1", [issue.body.id]);
    const accepted = await request(app)
      .post(`/api/v1/issues/${issue.body.id}/close`)
      .set(DEV_AUTH)
      .send({ reason: 'wont_fix', note: '项目 owner 接受并记录剩余风险' });
    expect(accepted.status).toBe(200);

    const trusted = await request(app).get(`/api/v1/tasks/${task.id}/gates`).set(DEV_AUTH);
    expect(trusted.status).toBe(200);
    expect(trusted.body.claim.missingConditions).not.toContain('critical_issues_closed');
  });
});
