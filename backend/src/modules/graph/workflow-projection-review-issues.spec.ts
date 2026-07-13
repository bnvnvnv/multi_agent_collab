import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createTestApp, destroyTestApp, DEV_AUTH, seedIds } from '../../test/setup.js';
import {
  approveFeatureStage,
  approveRequirement,
  createContract,
  createDesignDoc,
  createFeature,
  createRequirement,
  registerMember,
  submitReviewDecision,
  type Actor,
} from '../../test/helpers.js';
import { getPool } from '../../database/db.js';
import { buildGraphProjection } from './projection.js';
import { workflowCanvasProjection } from './workflow-projection.js';

type IssueItem = { id: string; seq: unknown; severity: unknown; status: string | null };
type WorkflowView = {
  issues: IssueItem[];
  designGates?: Array<{ featureId: string; issues: IssueItem[] }>;
};

let app: Express;
let projectId: string;
let reviewer: Actor;

beforeAll(async () => {
  app = await createTestApp();
  projectId = (await seedIds()).projectId;
  reviewer = await registerMember(app, projectId, 'projection-review-issue-reviewer');
});

afterAll(destroyTestApp);

function workflowOf(
  projection: ReturnType<typeof workflowCanvasProjection>,
  type: string,
  id: string,
): WorkflowView {
  const node = projection.nodes.find((candidate) => candidate.type === type && candidate.id === id);
  expect(node, `${type}:${id}`).toBeTruthy();
  return node!.data.workflow as WorkflowView;
}

async function rejectReview(path: string, status: 'changes_requested' | 'rejected' = 'changes_requested') {
  const submitted = await request(app).post(path).set(DEV_AUTH);
  expect(submitted.status).toBe(200);
  return submitReviewDecision(app, reviewer, submitted.body.reviewRound.id, status, '定向投影评审打回');
}

describe('workflow Review Issue canonical ownership (PostgreSQL)', () => {
  it('keeps a Requirement Review Issue visible on a taskless root', async () => {
    const requirement = await createRequirement(app, projectId, '投影-无任务需求');
    const decision = await rejectReview(`/api/v1/requirements/${requirement.id}/submit-review`);

    const canonical = await buildGraphProjection(getPool(), projectId);
    const workflow = workflowCanvasProjection(canonical);
    const issue = canonical.nodes.find((candidate) => (
      candidate.type === 'issue'
      && candidate.data.source_type === 'review'
      && candidate.data.source_id === decision.id
    ));
    expect(issue).toBeTruthy();
    expect(workflowOf(workflow, 'requirement', requirement.id).issues.map((item) => item.id)).toEqual([issue!.id]);
  });

  it('projects shared DesignDoc and Contract Review Issues into both real Feature design Gates', async () => {
    const requirement = await createRequirement(app, projectId, '投影-共享设计需求');
    await approveRequirement(app, reviewer, requirement.id);
    const featureA = await createFeature(app, projectId, [requirement.id], '投影-共享设计功能点A');
    const featureB = await createFeature(app, projectId, [requirement.id], '投影-共享设计功能点B');
    await approveFeatureStage(app, reviewer, featureA.id, 'feature');
    await approveFeatureStage(app, reviewer, featureB.id, 'feature');
    const design = await createDesignDoc(app, projectId, [featureA.id, featureB.id], '投影-共享设计');
    const contract = await createContract(app, projectId, design.id, '投影-共享契约');
    const designDecision = await rejectReview(`/api/v1/design-docs/${design.id}/submit-review`);
    const contractDecision = await rejectReview(`/api/v1/contracts/${contract.id}/submit-review`, 'rejected');

    const canonical = await buildGraphProjection(getPool(), projectId);
    const workflow = workflowCanvasProjection(canonical);
    const issueIds = canonical.nodes.filter((candidate) => (
      candidate.type === 'issue'
      && candidate.data.source_type === 'review'
      && [designDecision.id, contractDecision.id].includes(String(candidate.data.source_id))
    )).map((candidate) => candidate.id).sort();
    expect(issueIds).toHaveLength(2);

    const root = workflowOf(workflow, 'requirement', requirement.id);
    expect(root.issues.map((item) => item.id).sort()).toEqual(issueIds);
    for (const featureId of [featureA.id, featureB.id]) {
      expect(root.designGates?.find((gate) => gate.featureId === featureId)?.issues
        .map((item) => item.id).sort()).toEqual(issueIds);
      for (const stage of ['feature', 'development_phase', 'verification_phase', 'acceptance_phase']) {
        expect(workflowOf(workflow, stage, featureId).issues).toEqual([]);
      }
    }
  });
});
