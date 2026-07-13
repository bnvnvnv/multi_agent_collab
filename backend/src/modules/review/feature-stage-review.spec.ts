import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { getPool } from '../../database/db.js';
import { createTestApp, destroyTestApp, DEV_AUTH, seedIds } from '../../test/setup.js';
import {
  approveRequirement,
  createFeature,
  createRequirement,
  registerMember,
  type Actor,
} from '../../test/helpers.js';

let app: Express;
let projectId: string;
let accountId: string;
let apiKeyId: string;
let reviewer: Actor;
let outsider: Actor;

beforeAll(async () => {
  app = await createTestApp();
  ({ projectId, accountId, apiKeyId } = await seedIds());
  reviewer = await registerMember(app, projectId, 'legacy-feature-stage-auditor');
  const otherProject = await request(app)
    .post('/api/v1/projects')
    .set(DEV_AUTH)
    .send({ name: `legacy-feature-stage-isolation-${Date.now()}` });
  expect(otherProject.status, JSON.stringify(otherProject.body)).toBe(201);
  outsider = await registerMember(app, otherProject.body.id, 'legacy-feature-stage-outsider');
});

afterAll(destroyTestApp);

async function designFeature(title: string) {
  const requirement = await createRequirement(app, projectId, `${title}-requirement`);
  await approveRequirement(app, reviewer, requirement.id);
  return createFeature(app, projectId, [requirement.id], `${title}-feature`);
}

describe('retired Feature-stage compatibility boundary', () => {
  it('keeps only the deprecated audit reads and leaves all former write routes unregistered', async () => {
    const feature = await designFeature('read-only-boundary');

    const summary = await request(app)
      .get(`/api/v1/features/${feature.id}/stages/feature/review-summary`)
      .set(DEV_AUTH);
    expect(summary.status).toBe(200);
    expect(summary.body).toMatchObject({
      featureId: feature.id,
      stage: 'feature',
      review: { rounds: 0, latestReviewRoundId: null },
    });

    const gate = await request(app)
      .get(`/api/v1/features/${feature.id}/stages/feature/gate`)
      .set(DEV_AUTH);
    expect(gate.status).toBe(200);

    const issueId = '00000000-0000-0000-0000-000000000001';
    const remediationId = '00000000-0000-0000-0000-000000000002';
    const retiredWrites = await Promise.all([
      request(app)
        .post(`/api/v1/features/${feature.id}/stages/feature/submit-review`)
        .set(DEV_AUTH)
        .send({}),
      request(app)
        .post(`/api/v1/features/${feature.id}/stages/feature/issues/${issueId}/remediate`)
        .set(DEV_AUTH)
        .send({ note: 'must not be accepted' }),
      request(app)
        .post(`/api/v1/features/${feature.id}/stages/feature/issues/${issueId}/verify-remediation`)
        .set(DEV_AUTH)
        .send({ remediationId, passed: true }),
    ]);
    expect(retiredWrites.map((response) => response.status)).toEqual([404, 404, 404]);
  });

  it('still serializes immutable closed Feature-stage history and rejects decisions with an explicit retired code', async () => {
    const feature = await designFeature('historical-audit');
    const revision = (
      await getPool().query(
        `INSERT INTO feature_stage_revisions
           (project_id, feature_id, stage, revision_number, snapshot_json, evidence_hash,
            contributor_principals_json, created_by_account_id, created_by_api_key_id)
         VALUES ($1,$2,'feature',1,$3,$4,'[]'::jsonb,$5,$6)
         RETURNING id, content_hash`,
        [
          projectId,
          feature.id,
          JSON.stringify({ stage: 'feature', retiredHistoricalSnapshot: true }),
          `sha256:${'1'.repeat(64)}`,
          accountId,
          apiKeyId,
        ],
      )
    ).rows[0];
    const client = await getPool().connect();
    let round: { id: string };
    try {
      await client.query('BEGIN');
      await client.query(
        `ALTER TABLE review_rounds
           DROP CONSTRAINT review_rounds_no_feature_stage_review_check`,
      );
      round = (
        await client.query(
          `INSERT INTO review_rounds
             (project_id, target_type, target_id, target_stage, revision_id, revision_number,
              round_number, status, submitted_by_account_id, submitted_by_api_key_id, closed_at)
           VALUES ($1,'feature',$2,'feature',$3,1,1,'approved',$4,$5,now())
           RETURNING id`,
          [projectId, feature.id, revision.id, accountId, apiKeyId],
        )
      ).rows[0];
      await client.query(
        `ALTER TABLE review_rounds
           ADD CONSTRAINT review_rounds_no_feature_stage_review_check
           CHECK (target_type <> 'feature') NOT VALID`,
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    const review = (
      await getPool().query(
        `INSERT INTO reviews
           (project_id, review_round_id, target_type, target_id, target_stage, target_version,
            status, comments, reviewed_by_account_id, reviewed_by_api_key_id)
         VALUES ($1,$2,'feature',$3,'feature',1,'approved','historical approval',$4,$5)
         RETURNING id`,
        [projectId, round.id, feature.id, accountId, apiKeyId],
      )
    ).rows[0];

    const context = await request(app)
      .get(`/api/v1/review-rounds/${round.id}/feature-stage-context`)
      .set(DEV_AUTH);
    expect(context.status).toBe(200);
    expect(context.body).toMatchObject({
      reviewRoundId: round.id,
      featureId: feature.id,
      stage: 'feature',
      revision: {
        id: revision.id,
        contentHash: revision.content_hash,
        snapshot: { stage: 'feature', retiredHistoricalSnapshot: true },
      },
    });

    const reviews = await request(app)
      .get('/api/v1/reviews')
      .query({ targetType: 'feature', targetId: feature.id, targetStage: 'feature' })
      .set(DEV_AUTH);
    expect(reviews.status).toBe(200);
    expect(reviews.body.items).toContainEqual(expect.objectContaining({
      id: review.id,
      reviewRoundId: round.id,
      targetType: 'feature',
      targetStage: 'feature',
      status: 'approved',
    }));

    const crossProjectDecision = await request(app)
      .post('/api/v1/reviews')
      .set(outsider.auth)
      .send({ reviewRoundId: round.id, status: 'approved' });
    expect(crossProjectDecision.status).toBe(403);
    expect(crossProjectDecision.body.code).toBe('FORBIDDEN');
    expect(JSON.stringify(crossProjectDecision.body)).not.toContain(feature.id);
    expect(JSON.stringify(crossProjectDecision.body)).not.toContain(round.id);

    const closedDecision = await request(app)
      .post('/api/v1/reviews')
      .set(reviewer.auth)
      .send({ reviewRoundId: round.id, status: 'approved' });
    expect(closedDecision.status).toBe(409);
    expect(closedDecision.body).toMatchObject({
      code: 'FEATURE_STAGE_REVIEW_RETIRED',
      details: { featureId: feature.id, reviewRoundId: round.id },
    });
  });
});
