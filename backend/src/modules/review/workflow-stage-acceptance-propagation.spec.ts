import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AuthContext } from '../../common/auth.js';
import { getPool } from '../../database/db.js';
import { createTestApp, destroyTestApp, seedIds } from '../../test/setup.js';
import { applyWorkflowStageReviewDecision } from './workflow-stage-review.js';

interface AcceptanceFixture {
  task: Record<string, unknown>;
  review: Record<string, unknown>;
  reviewRound: Record<string, unknown>;
}

let projectId: string;
let accountId: string;
let apiKeyId: string;
let auth: AuthContext;

beforeAll(async () => {
  await createTestApp();
  ({ projectId, accountId, apiKeyId } = await seedIds());
  auth = {
    accountId,
    accountName: 'acceptance-propagation-test',
    apiKeyId,
    scopes: ['*'],
    projectIds: [projectId],
    agentId: null,
    agentName: null,
    agentRole: null,
    runnerId: null,
    runnerName: null,
    authMethod: 'api_key',
  };
});

afterAll(destroyTestApp);

async function seedAcceptanceParents(input: { taskCount: number; featureStatus?: string }) {
  const requirement = (
    await getPool().query(
      `INSERT INTO requirements
         (project_id, title, status, created_by_account_id, created_by_api_key_id)
       VALUES ($1,$2,'verifying',$3,$4) RETURNING id, status`,
      [projectId, `acceptance-parent-${randomUUID()}`, accountId, apiKeyId],
    )
  ).rows[0];
  const feature = (
    await getPool().query(
      `INSERT INTO features
         (project_id, title, status, created_by_account_id, created_by_api_key_id)
       VALUES ($1,$2,$3,$4,$5) RETURNING id, status`,
      [projectId, `acceptance-feature-${randomUUID()}`, input.featureStatus ?? 'verifying', accountId, apiKeyId],
    )
  ).rows[0];
  await getPool().query(
    `INSERT INTO requirement_features (requirement_id, feature_id) VALUES ($1,$2)`,
    [requirement.id, feature.id],
  );

  const fixtures: AcceptanceFixture[] = [];
  for (let index = 0; index < input.taskCount; index += 1) {
    const task = (
      await getPool().query(
        `INSERT INTO tasks
           (project_id, title, status, created_by_account_id, created_by_api_key_id)
         VALUES ($1,$2,'passed',$3,$4) RETURNING *`,
        [projectId, `acceptance-task-${index}-${randomUUID()}`, accountId, apiKeyId],
      )
    ).rows[0];
    await getPool().query(
      `INSERT INTO feature_tasks (feature_id, task_id) VALUES ($1,$2)`,
      [feature.id, task.id],
    );
    await getPool().query(
      `INSERT INTO task_requirements (task_id, requirement_id) VALUES ($1,$2)`,
      [task.id, requirement.id],
    );
    const revision = (
      await getPool().query(
        `INSERT INTO workflow_stage_revisions
           (project_id, scope_type, scope_id, stage, revision_number, snapshot_json,
            evidence_hash, contributor_principals_json,
            created_by_account_id, created_by_api_key_id)
         VALUES ($1,'task',$2,'acceptance',1,$3,$4,'[]'::jsonb,$5,$6)
         RETURNING id`,
        [
          projectId,
          task.id,
          JSON.stringify({ currentChangeset: null }),
          `sha256:${String(index + 1).repeat(64).slice(0, 64)}`,
          accountId,
          apiKeyId,
        ],
      )
    ).rows[0];
    const reviewRound = (
      await getPool().query(
        `INSERT INTO review_rounds
           (project_id, target_type, target_id, target_stage, revision_id,
            revision_number, round_number, submitted_by_account_id, submitted_by_api_key_id)
         VALUES ($1,'task',$2,'acceptance',$3,1,1,$4,$5) RETURNING *`,
        [projectId, task.id, revision.id, accountId, apiKeyId],
      )
    ).rows[0];
    fixtures.push({ task, review: { id: randomUUID() }, reviewRound });
  }
  return { requirement, feature, fixtures };
}

function shortTaskDoneBarrier() {
  let arrivals = 0;
  let release!: () => void;
  const bothArrived = new Promise<void>((resolve) => { release = resolve; });
  return async () => {
    arrivals += 1;
    if (arrivals >= 2) release();
    await Promise.race([
      bothArrived,
      new Promise<void>((resolve) => setTimeout(resolve, 200)),
    ]);
  };
}

function interceptTaskDone(client: pg.PoolClient, afterTaskDone: () => Promise<void>): pg.PoolClient {
  const query = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
  return new Proxy(client, {
    get(target, property) {
      if (property === 'query') {
        return async (...args: unknown[]) => {
          const result = await query(...args);
          const statement = typeof args[0] === 'string'
            ? args[0]
            : String((args[0] as { text?: unknown } | undefined)?.text ?? '');
          if (statement.includes("UPDATE tasks SET status = 'done'")) await afterTaskDone();
          return result;
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as pg.PoolClient;
}

async function applyAcceptance(
  fixture: AcceptanceFixture,
  afterTaskDone: () => Promise<void> = async () => undefined,
): Promise<void> {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await applyWorkflowStageReviewDecision(interceptTaskDone(client, afterTaskDone), auth, {
      scope: fixture.task,
      review: fixture.review,
      reviewRound: fixture.reviewRound,
      status: 'approved',
    });
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

describe('acceptance completion propagation', () => {
  it('serializes concurrent last-Task approvals so Feature and Requirement cannot miss done propagation', async () => {
    const seeded = await seedAcceptanceParents({ taskCount: 2 });
    const barrier = shortTaskDoneBarrier();

    await Promise.all(seeded.fixtures.map((fixture) => applyAcceptance(fixture, barrier)));

    const [tasks, feature, requirement] = await Promise.all([
      getPool().query(`SELECT status FROM tasks WHERE id = ANY($1::uuid[]) ORDER BY id`, [
        seeded.fixtures.map((fixture) => fixture.task.id),
      ]),
      getPool().query(`SELECT status FROM features WHERE id = $1`, [seeded.feature.id]),
      getPool().query(`SELECT status FROM requirements WHERE id = $1`, [seeded.requirement.id]),
    ]);
    expect(tasks.rows.map((row) => row.status)).toEqual(['done', 'done']);
    expect(feature.rows[0].status).toBe('done');
    expect(requirement.rows[0].status).toBe('done');
  });

  it('keeps a deprecated Feature settled and lets its completed Requirement become done', async () => {
    const seeded = await seedAcceptanceParents({ taskCount: 1, featureStatus: 'deprecated' });

    await applyAcceptance(seeded.fixtures[0]);

    const [feature, requirement] = await Promise.all([
      getPool().query(`SELECT status FROM features WHERE id = $1`, [seeded.feature.id]),
      getPool().query(`SELECT status FROM requirements WHERE id = $1`, [seeded.requirement.id]),
    ]);
    expect(feature.rows[0].status).toBe('deprecated');
    expect(requirement.rows[0].status).toBe('done');
  });
});
