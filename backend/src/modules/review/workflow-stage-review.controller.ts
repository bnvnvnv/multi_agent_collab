import { Router, type Request } from 'express';
import { z } from 'zod';
import { assertProjectCapability, assertProjectRole, requireScope } from '../../common/auth.js';
import { Errors } from '../../common/errors.js';
import { h, parseBody, pathParam } from '../../common/http.js';
import { withIdempotency } from '../../common/infra.js';
import { getPool } from '../../database/db.js';
import {
  REQUIREMENT_WORKFLOW_STAGES,
  TASK_WORKFLOW_STAGES,
  evaluateWorkflowStageEntryGate,
  evaluateWorkflowStageEvidenceGate,
  getWorkflowStageReviewSummary,
  getWorkflowStageReviewContext,
  submitWorkflowStageReview,
  type WorkflowReviewStage,
  type WorkflowScopeType,
} from './workflow-stage-review.js';

export const workflowStageReviewRouter = Router();

const requirementStageSchema = z.enum(REQUIREMENT_WORKFLOW_STAGES);
const taskStageSchema = z.enum(TASK_WORKFLOW_STAGES);
const stageSubmissionSchema = z.object({
  completionSummary: z.string().trim().min(1).max(20_000).optional(),
  checklist: z.array(z.string().trim().min(1).max(1_000)).max(100).optional(),
  evidenceRefs: z.array(z.object({
    type: z.string().trim().min(1).max(100),
    id: z.string().trim().min(1).max(500),
    note: z.string().trim().min(1).max(2_000).optional(),
  })).max(100).optional(),
  structuredEvidence: z.record(z.unknown()).optional(),
}).strict();

const PERMISSIONS: Readonly<Record<WorkflowReviewStage, {
  resource: string; action: string; capability: string;
}>> = {
  analysis: { resource: 'requirement', action: 'submit', capability: 'requirement:submit' },
  design: { resource: 'design', action: 'submit', capability: 'design:submit' },
  split: { resource: 'task', action: 'create', capability: 'task:create' },
  development: { resource: 'task', action: 'submit', capability: 'task:submit' },
  verification: { resource: 'test_run', action: 'create', capability: 'test_run:create' },
  acceptance: { resource: 'task', action: 'complete', capability: 'task:complete' },
};

function stageParam(scopeType: WorkflowScopeType, value: string): WorkflowReviewStage {
  return parseBody(scopeType === 'requirement' ? requirementStageSchema : taskStageSchema, value);
}

async function scopeProject(scopeType: WorkflowScopeType, scopeId: string): Promise<string> {
  const table = scopeType === 'requirement' ? 'requirements' : 'tasks';
  const row = (await getPool().query(
    `SELECT project_id FROM ${table} WHERE id = $1 AND deleted_at IS NULL`,
    [scopeId],
  )).rows[0];
  if (!row) throw Errors.notFound(scopeType === 'requirement' ? '需求' : '任务', scopeId);
  return String(row.project_id);
}

function scopeParams(req: Request, scopeType: WorkflowScopeType) {
  const scopeId = pathParam(req, scopeType === 'requirement' ? 'requirementId' : 'taskId');
  return { scopeId, stage: stageParam(scopeType, pathParam(req, 'stage')) };
}

function registerScopeRoutes(scopeType: WorkflowScopeType): void {
  const prefix = scopeType === 'requirement'
    ? '/requirements/:requirementId/stages/:stage'
    : '/tasks/:taskId/stages/:stage';

  workflowStageReviewRouter.post(
    `${prefix}/submit-review`,
    h(async (req, res) => {
      const { scopeId, stage } = scopeParams(req, scopeType);
      const permission = PERMISSIONS[stage];
      requireScope(req.auth, permission.resource, permission.action);
      const projectId = await scopeProject(scopeType, scopeId);
      await assertProjectRole(getPool(), req.auth, projectId, 'write');
      await assertProjectCapability(getPool(), req.auth, projectId, permission.capability);
      const stageSubmission = parseBody(stageSubmissionSchema, req.body ?? {});
      const { result } = await withIdempotency(
        req,
        `workflow-stage:${scopeType}:${scopeId}:${stage}:submit-review`,
        (client) => submitWorkflowStageReview(
          client, req.auth, scopeType, scopeId, stage, stageSubmission,
        ),
      );
      res.status(201).json(result);
    }),
  );

  workflowStageReviewRouter.get(
    `${prefix}/gate`,
    h(async (req, res) => {
      const { scopeId, stage } = scopeParams(req, scopeType);
      const projectId = await scopeProject(scopeType, scopeId);
      await assertProjectRole(getPool(), req.auth, projectId, 'read');
      res.json(await evaluateWorkflowStageEntryGate(getPool(), scopeType, scopeId, stage));
    }),
  );

  workflowStageReviewRouter.get(
    `${prefix}/review-summary`,
    h(async (req, res) => {
      const { scopeId, stage } = scopeParams(req, scopeType);
      const projectId = await scopeProject(scopeType, scopeId);
      await assertProjectRole(getPool(), req.auth, projectId, 'read');
      const [review, entryGate, evidenceGate] = await Promise.all([
        getWorkflowStageReviewSummary(getPool(), scopeType, scopeId, stage),
        evaluateWorkflowStageEntryGate(getPool(), scopeType, scopeId, stage),
        evaluateWorkflowStageEvidenceGate(getPool(), scopeType, scopeId, stage),
      ]);
      res.json({ scopeType, scopeId, stage, review, entryGate, evidenceGate });
    }),
  );
}

registerScopeRoutes('requirement');
registerScopeRoutes('task');

workflowStageReviewRouter.get(
  '/review-rounds/:reviewRoundId/workflow-stage-context',
  h(async (req, res) => {
    const context = await getWorkflowStageReviewContext(getPool(), pathParam(req, 'reviewRoundId'));
    await assertProjectRole(getPool(), req.auth, context.projectId, 'read');
    res.json(context);
  }),
);
