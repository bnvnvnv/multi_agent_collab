import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { getPool } from '../../database/db.js';
import { createTestApp, destroyTestApp, DEV_AUTH, seedIds } from '../../test/setup.js';

let app: Express;
let projectId: string;
let otherProjectId: string;
let outsiderAuth: { Authorization: string };
const refs: Array<{ prefix: string; type: string; id: string; seq: number }> = [];

beforeAll(async () => {
  app = await createTestApp();
  projectId = (await seedIds()).projectId;

  const otherProject = await request(app)
    .post('/api/v1/projects')
    .set(DEV_AUTH)
    .send({ name: 'search-isolation-project' });
  expect(otherProject.status).toBe(201);
  otherProjectId = otherProject.body.id;

  const outsider = await request(app).post('/api/v1/accounts').send({ displayName: 'search-outsider' });
  expect(outsider.status).toBe(201);
  outsiderAuth = { Authorization: `Bearer ${outsider.body.apiKey.rawKey}` };

  const pool = getPool();
  await pool.query(
    `INSERT INTO requirements (project_id, title, summary, markdown)
     SELECT $1, '普通需求 ' || n, '不包含目标词', '' FROM generate_series(1, 130) n`,
    [projectId],
  );
  const requirement = (
    await pool.query(
      `INSERT INTO requirements (project_id, title, summary, markdown)
       VALUES ($1, '跨百条唯一目标', '中文协作检索能力', '') RETURNING id, seq`,
      [projectId],
    )
  ).rows[0];
  refs.push({ prefix: 'REQ', type: 'requirement', id: requirement.id, seq: requirement.seq });

  const feature = (
    await pool.query(
      `INSERT INTO features (project_id, title, summary, markdown)
       VALUES ($1, 'Payment orchestration pipeline', 'English feature summary', '') RETURNING id, seq`,
      [projectId],
    )
  ).rows[0];
  refs.push({ prefix: 'FEAT', type: 'feature', id: feature.id, seq: feature.seq });

  const task = (
    await pool.query(
      `INSERT INTO tasks (project_id, title, summary, markdown)
       VALUES ($1, 'Background reconciliation', 'Reliable queue processing', '') RETURNING id, seq`,
      [projectId],
    )
  ).rows[0];
  refs.push({ prefix: 'TASK', type: 'task', id: task.id, seq: task.seq });

  const issue = (
    await pool.query(
      `INSERT INTO issues (project_id, title, description, source_type)
       VALUES ($1, '队列阻塞问题', '故障摘要包含队列阻塞', 'manual') RETURNING id, seq`,
      [projectId],
    )
  ).rows[0];
  refs.push({ prefix: 'ISS', type: 'issue', id: issue.id, seq: issue.seq });

  const changeRequest = (
    await pool.query(
      `INSERT INTO change_requests (project_id, title, description)
       VALUES ($1, 'Retry policy update', 'Change payment retry semantics') RETURNING id, seq`,
      [projectId],
    )
  ).rows[0];
  refs.push({ prefix: 'CR', type: 'change_request', id: changeRequest.id, seq: changeRequest.seq });

  await pool.query(
    `INSERT INTO requirements (project_id, title, summary, markdown)
     VALUES ($1, '项目隔离搜索标记', 'source project', ''),
            ($2, '项目隔离搜索标记', 'other project', '')`,
    [projectId, otherProjectId],
  );
  await pool.query(
    `INSERT INTO requirements (project_id, title, markdown, deleted_at)
     VALUES ($1, '已删除搜索标记', '', now())`,
    [projectId],
  );
  await pool.query(
    `INSERT INTO requirements (project_id, title, summary, markdown)
     SELECT $1, '稳定游标标记', 'cursor fixture ' || n, '' FROM generate_series(1, 7) n`,
    [projectId],
  );
});

afterAll(destroyTestApp);

describe('GET /search', () => {
  it('requires project membership and isolates results by project', async () => {
    const denied = await request(app)
      .get('/api/v1/search')
      .set(outsiderAuth)
      .query({ projectId, q: '项目隔离搜索标记' });
    expect(denied.status).toBe(403);

    const response = await request(app)
      .get('/api/v1/search')
      .set(DEV_AUTH)
      .query({ projectId, q: '项目隔离搜索标记' });
    expect(response.status).toBe(200);
    expect(response.body.items).toHaveLength(1);
    expect(response.body.items[0].projectId).toBe(projectId);
  });

  it('finds a row beyond the first 100 records in PostgreSQL', async () => {
    const response = await request(app)
      .get('/api/v1/search')
      .set(DEV_AUTH)
      .query({ projectId, q: '跨百条唯一目标', types: 'requirement' });
    expect(response.status).toBe(200);
    expect(response.body.items[0]).toMatchObject({ entityId: refs[0].id, entityType: 'requirement' });
    expect(refs[0].seq).toBeGreaterThan(100);
  });

  it('resolves exact REQ/FEAT/TASK/ISS/CR short references', async () => {
    expect(refs.map((ref) => ref.prefix)).toEqual(['REQ', 'FEAT', 'TASK', 'ISS', 'CR']);
    for (const { prefix, type, id, seq } of refs) {
      const response = await request(app)
        .get('/api/v1/search')
        .set(DEV_AUTH)
        .query({ projectId, q: `${prefix.toLowerCase()}-${seq}` });
      expect(response.status).toBe(200);
      expect(response.body.items[0]).toMatchObject({ entityId: id, entityType: type, seq });
    }
  });

  it('searches Chinese and English title/summary fields and excludes soft-deleted rows', async () => {
    const chinese = await request(app)
      .get('/api/v1/search')
      .set(DEV_AUTH)
      .query({ projectId, q: '协作检索', types: 'requirement' });
    expect(chinese.status).toBe(200);
    expect(chinese.body.items.map((item: { entityId: string }) => item.entityId)).toContain(refs[0].id);

    const english = await request(app)
      .get('/api/v1/search')
      .set(DEV_AUTH)
      .query({ projectId, q: 'payment orcestration', types: 'feature' });
    expect(english.status).toBe(200);
    expect(english.body.items.map((item: { entityId: string }) => item.entityId)).toContain(refs[1].id);

    const deleted = await request(app)
      .get('/api/v1/search')
      .set(DEV_AUTH)
      .query({ projectId, q: '已删除搜索标记', types: 'requirement' });
    expect(deleted.status).toBe(200);
    expect(deleted.body.items).toEqual([]);
  });

  it('uses deterministic keyset pagination without duplicates', async () => {
    const first = await request(app)
      .get('/api/v1/search')
      .set(DEV_AUTH)
      .query({ projectId, q: '稳定游标标记', types: 'requirement', limit: 2 });
    const repeated = await request(app)
      .get('/api/v1/search')
      .set(DEV_AUTH)
      .query({ projectId, q: '稳定游标标记', types: 'requirement', limit: 2 });
    expect(first.status).toBe(200);
    expect(repeated.body).toEqual(first.body);

    const items = [...first.body.items];
    let cursor: string | null = first.body.nextCursor;
    while (cursor) {
      const page = await request(app)
        .get('/api/v1/search')
        .set(DEV_AUTH)
        .query({ projectId, q: '稳定游标标记', types: 'requirement', limit: 2, cursor });
      expect(page.status).toBe(200);
      items.push(...page.body.items);
      cursor = page.body.nextCursor;
    }
    expect(items).toHaveLength(7);
    expect(new Set(items.map((item: { entityId: string }) => item.entityId)).size).toBe(7);
    expect(items.map((item: { seq: number }) => item.seq)).toEqual(
      [...items].map((item: { seq: number }) => item.seq).sort((a, b) => a - b),
    );
  });

  it('strictly validates types, limits, unknown parameters, and cursor binding', async () => {
    for (const query of [
      { projectId, q: 'x', types: 'requirement,unknown' },
      { projectId, q: 'x', types: 'requirement,requirement' },
      { projectId, q: 'x', limit: 0 },
      { projectId, q: 'x', page: 1 },
    ]) {
      const response = await request(app).get('/api/v1/search').set(DEV_AUTH).query(query);
      expect(response.status).toBe(400);
      expect(response.body.code).toBe('VALIDATION_ERROR');
    }

    const page = await request(app)
      .get('/api/v1/search')
      .set(DEV_AUTH)
      .query({ projectId, q: '稳定游标标记', types: 'requirement', limit: 1 });
    const mismatched = await request(app)
      .get('/api/v1/search')
      .set(DEV_AUTH)
      .query({ projectId, q: '其他查询', types: 'requirement', limit: 1, cursor: page.body.nextCursor });
    expect(mismatched.status).toBe(400);
    expect(mismatched.body.code).toBe('VALIDATION_ERROR');
  });
});
