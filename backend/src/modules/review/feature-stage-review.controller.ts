import { Router } from 'express';
import { z } from 'zod';
import { assertProjectCapability, assertProjectRole, requireScope } from '../../common/auth.js';
import { Errors } from '../../common/errors.js';
import { h, parseBody, pathParam } from '../../common/http.js';
import { withIdempotency } from '../../common/infra.js';
import { getPool } from '../../database/db.js';
import {
  FEATURE_REVIEW_STAGES,
  assertFeatureStageEntryAllowed,
  declareFeatureStageIssueRemediation,
  evaluateFeatureStageEvidenceGate,
  evaluateFeatureStageEntryGate,
  getFeatureStageReviewSummary,
  getFeatureStageReviewContext,
  submitFeatureStageReview,
  verifyFeatureStageIssueRemediation,
  type FeatureReviewStage,
} from './feature-stage-review.js';

export const featureStageReviewRouter = Router();

const stageSchema = z.enum(FEATURE_REVIEW_STAGES);

const STAGE_SUBMIT_PERMISSION: Readonly<Record<FeatureReviewStage, {
  resource: string;
  action: string;
  capability: string;
}>> = {
  feature: { resource: 'feature', action: 'update', capability: 'feature:update' },
  design: { resource: 'design', action: 'submit', capability: 'design:submit' },
  development: { resource: 'task', action: 'submit', capability: 'task:submit' },
  verification: { resource: 'test_run', action: 'create', capability: 'test_run:create' },
  acceptance: { resource: 'task', action: 'complete', capability: 'task:complete' },
};

function stageParam(value: string): FeatureReviewStage {
  return parseBody(stageSchema, value);
}

async function featureProject(featureId: string): Promise<string> {
  const feature = (
    await getPool().query(
      `SELECT project_id FROM features WHERE id = $1 AND deleted_at IS NULL`,
      [featureId],
    )
  ).rows[0];
  if (!feature) throw Errors.notFound('功能点', featureId);
  return feature.project_id as string;
}

featureStageReviewRouter.post(
  '/features/:featureId/stages/:stage/submit-review',
  h(async (req, res) => {
    const featureId = pathParam(req, 'featureId');
    const stage = stageParam(pathParam(req, 'stage'));
    const permission = STAGE_SUBMIT_PERMISSION[stage];
    requireScope(req.auth, permission.resource, permission.action);
    const projectId = await featureProject(featureId);
    await assertProjectRole(getPool(), req.auth, projectId, 'write');
    await assertProjectCapability(getPool(), req.auth, projectId, permission.capability);
    const { result } = await withIdempotency(req, `feature-stage:${featureId}:${stage}:submit-review`, async (client) => (
      submitFeatureStageReview(client, req.auth, featureId, stage)
    ));
    res.status(201).json(result);
  }),
);

featureStageReviewRouter.get(
  '/features/:featureId/stages/:stage/review-summary',
  h(async (req, res) => {
    const featureId = pathParam(req, 'featureId');
    const stage = stageParam(pathParam(req, 'stage'));
    const projectId = await featureProject(featureId);
    await assertProjectRole(getPool(), req.auth, projectId, 'read');
    const [review, entryGate, evidenceGate] = await Promise.all([
      getFeatureStageReviewSummary(getPool(), featureId, stage),
      evaluateFeatureStageEntryGate(getPool(), featureId, stage),
      evaluateFeatureStageEvidenceGate(getPool(), featureId, stage),
    ]);
    res.json({ featureId, stage, review, entryGate, evidenceGate });
  }),
);

featureStageReviewRouter.get(
  '/review-rounds/:reviewRoundId/feature-stage-context',
  h(async (req, res) => {
    const context = await getFeatureStageReviewContext(getPool(), pathParam(req, 'reviewRoundId'));
    await assertProjectRole(getPool(), req.auth, context.projectId, 'read');
    res.json(context);
  }),
);

featureStageReviewRouter.post(
  '/features/:featureId/stages/:stage/issues/:issueId/remediate',
  h(async (req, res) => {
    const featureId = pathParam(req, 'featureId');
    const stage = stageParam(pathParam(req, 'stage'));
    const issueId = pathParam(req, 'issueId');
    const permission = STAGE_SUBMIT_PERMISSION[stage];
    requireScope(req.auth, permission.resource, permission.action);
    const body = parseBody(z.object({ note: z.string().trim().min(1).max(10_000) }), req.body);
    const projectId = await featureProject(featureId);
    await assertProjectRole(getPool(), req.auth, projectId, 'write');
    await assertProjectCapability(getPool(), req.auth, projectId, permission.capability);
    const { result } = await withIdempotency(req, `feature-stage:${featureId}:${stage}:issue-remediate`, (client) => (
      declareFeatureStageIssueRemediation(client, req.auth, featureId, stage, issueId, body.note)
    ));
    res.status(201).json(result);
  }),
);

featureStageReviewRouter.post(
  '/features/:featureId/stages/:stage/issues/:issueId/verify-remediation',
  h(async (req, res) => {
    const featureId = pathParam(req, 'featureId');
    const stage = stageParam(pathParam(req, 'stage'));
    const issueId = pathParam(req, 'issueId');
    requireScope(req.auth, 'review', 'create');
    const body = parseBody(
      z.object({
        remediationId: z.string().uuid(),
        passed: z.boolean(),
        note: z.string().trim().max(10_000).optional(),
      }),
      req.body,
    );
    const projectId = await featureProject(featureId);
    await assertProjectRole(getPool(), req.auth, projectId, 'write');
    await assertProjectCapability(getPool(), req.auth, projectId, 'review:create');
    const { result } = await withIdempotency(req, `feature-stage:${featureId}:${stage}:issue-verify`, (client) => (
      verifyFeatureStageIssueRemediation(client, req.auth, featureId, stage, issueId, body)
    ));
    res.status(201).json(result);
  }),
);

featureStageReviewRouter.get(
  '/features/:featureId/stages/:stage/gate',
  h(async (req, res) => {
    const featureId = pathParam(req, 'featureId');
    const stage = stageParam(pathParam(req, 'stage'));
    const projectId = await featureProject(featureId);
    await assertProjectRole(getPool(), req.auth, projectId, 'read');
    res.json(await evaluateFeatureStageEntryGate(getPool(), featureId, stage));
  }),
);

// Exported for command controllers that need a hard transition guard without an HTTP round trip.
export { assertFeatureStageEntryAllowed };
