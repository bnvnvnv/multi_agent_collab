import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Express } from 'express';
import request from 'supertest';
import { getPool } from './db.js';
import { createTestApp, destroyTestApp, DEV_AUTH, seedIds } from '../test/setup.js';

let app: Express;
let firstProjectId: string;
let secondProjectId: string;
let firstRequirementId: string;
let secondRequirementId: string;
let firstFeatureId: string;
let secondFeatureId: string;
let firstTaskId: string;
let secondTaskId: string;

beforeAll(async () => {
  app = await createTestApp();
  firstProjectId = (await seedIds()).projectId;
  const project = await request(app)
    .post('/api/v1/projects')
    .set(DEV_AUTH)
    .send({ name: 'relation-scope-second-project' });
  expect(project.status).toBe(201);
  secondProjectId = project.body.id;

  firstRequirementId = (
    await getPool().query(
      `INSERT INTO requirements (project_id, title) VALUES ($1, 'scope requirement') RETURNING id`,
      [firstProjectId],
    )
  ).rows[0].id;
  secondRequirementId = (
    await getPool().query(
      `INSERT INTO requirements (project_id, title) VALUES ($1, 'scope requirement two') RETURNING id`,
      [secondProjectId],
    )
  ).rows[0].id;
  firstFeatureId = (
    await getPool().query(
      `INSERT INTO features (project_id, title) VALUES ($1, 'scope feature one') RETURNING id`,
      [firstProjectId],
    )
  ).rows[0].id;
  secondFeatureId = (
    await getPool().query(
      `INSERT INTO features (project_id, title) VALUES ($1, 'scope feature two') RETURNING id`,
      [secondProjectId],
    )
  ).rows[0].id;
  firstTaskId = (
    await getPool().query(
      `INSERT INTO tasks (project_id, title) VALUES ($1, 'scope task one') RETURNING id`,
      [firstProjectId],
    )
  ).rows[0].id;
  secondTaskId = (
    await getPool().query(
      `INSERT INTO tasks (project_id, title) VALUES ($1, 'scope task two') RETURNING id`,
      [secondProjectId],
    )
  ).rows[0].id;
});

afterAll(destroyTestApp);

describe('workflow relation database scope', () => {
  it('allows same-project graph links and rejects cross-project links', async () => {
    await expect(getPool().query(
      `INSERT INTO requirement_features (requirement_id, feature_id) VALUES ($1,$2)`,
      [firstRequirementId, firstFeatureId],
    )).resolves.toBeTruthy();
    await expect(getPool().query(
      `INSERT INTO feature_tasks (feature_id, task_id) VALUES ($1,$2)`,
      [firstFeatureId, firstTaskId],
    )).resolves.toBeTruthy();

    await expect(getPool().query(
      `INSERT INTO requirement_features (requirement_id, feature_id) VALUES ($1,$2)`,
      [firstRequirementId, secondFeatureId],
    )).rejects.toThrow(/different projects/i);
    await expect(getPool().query(
      `INSERT INTO feature_tasks (feature_id, task_id) VALUES ($1,$2)`,
      [firstFeatureId, secondTaskId],
    )).rejects.toThrow(/different projects/i);
  });

  it('rejects project labels that disagree with the referenced task', async () => {
    await expect(getPool().query(
      `INSERT INTO context_snapshots (project_id, task_id, snapshot_json) VALUES ($1,$2,'{}')`,
      [firstProjectId, secondTaskId],
    )).rejects.toThrow(/does not belong to project/i);
    await expect(getPool().query(
      `INSERT INTO impact_areas (project_id, task_id, area_type, area_key) VALUES ($1,$2,'path','src\/**')`,
      [firstProjectId, secondTaskId],
    )).rejects.toThrow(/does not belong to project/i);
  });

  it('rejects a work assignment whose target belongs to another project', async () => {
    const ids = await seedIds();
    await expect(getPool().query(
      `INSERT INTO work_assignments
         (project_id, work_type, work_key, target_type, target_id, account_id, api_key_id, expires_at)
       VALUES ($1,'analysis',$2,'requirement',$3,$4,$5,now() + interval '5 minutes')`,
      [firstProjectId, `analysis:${secondRequirementId}`, secondRequirementId, ids.accountId, ids.apiKeyId],
    )).rejects.toThrow(/does not belong to project/i);
  });
});
