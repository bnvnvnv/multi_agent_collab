import { Router } from 'express';
import { z } from 'zod';
import { assertProjectRole } from '../../common/auth.js';
import { Errors } from '../../common/errors.js';
import { h, parseBody, pathParam } from '../../common/http.js';
import { getPool } from '../../database/db.js';
import {
  FEATURE_REVIEW_STAGES,
  evaluateFeatureStageEvidenceGate,
  evaluateFeatureStageEntryGate,
  getFeatureStageReviewSummary,
  getFeatureStageReviewContext,
  type FeatureReviewStage,
} from './feature-stage-review.js';

export const featureStageReviewRouter = Router();

const stageSchema = z.enum(FEATURE_REVIEW_STAGES);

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
