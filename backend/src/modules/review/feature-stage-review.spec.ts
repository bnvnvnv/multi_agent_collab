import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { getPool } from '../../database/db.js';
import { buildGraphProjection } from '../graph/projection.js';
import { workflowCanvasProjection } from '../graph/workflow-projection.js';
import { createTestApp, destroyTestApp, DEV_AUTH, seedIds } from '../../test/setup.js';
import {
  approveRequirement,
  approveDesignDoc,
  approveTask,
  createContract,
  createDesignDoc,
  createFeature,
  createRequirement,
  createTask,
  createTestCase,
  registerMember,
  submitChangeset,
  type Actor,
} from '../../test/helpers.js';
import {
  buildFeatureStageSnapshot,
  evaluateFeatureStageEvidenceGate,
  latestApprovedFeatureStage,
  type FeatureReviewStage,
} from './feature-stage-review.js';

let app: Express;
let projectId: string;
let reviewer: Actor;
let tester: Actor;

function cookiePair(value: string): string {
  return value.split(';', 1)[0];
}

async function ownerBrowserSession(): Promise<{ cookie: string; csrfToken: string }> {
  const response = await request(app).post('/api/v1/sessions').send({ apiKey: 'dev-key' });
  expect(response.status).toBe(201);
  const setCookies = response.headers['set-cookie'] as unknown as string[];
  return {
    cookie: setCookies.map(cookiePair).join('; '),
    csrfToken: response.body.csrfToken,
  };
}

beforeAll(async () => {
  app = await createTestApp();
  projectId = (await seedIds()).projectId;
  reviewer = await registerMember(app, projectId, 'stage-reviewer');
  tester = await registerMember(app, projectId, 'stage-tester', 'tester');
});

afterAll(destroyTestApp);

async function submitStage(featureId: string, stage: FeatureReviewStage) {
  return request(app)
    .post(`/api/v1/features/${featureId}/stages/${stage}/submit-review`)
    .set(DEV_AUTH)
    .send({});
}

async function decide(reviewRoundId: string, status: 'approved' | 'changes_requested' | 'rejected', comments?: string) {
  return request(app)
    .post('/api/v1/reviews')
    .set(reviewer.auth)
    .send({ reviewRoundId, status, ...(comments ? { comments } : {}) });
}

async function approveStage(featureId: string, stage: FeatureReviewStage) {
  const submitted = await submitStage(featureId, stage);
  expect(submitted.status).toBe(201);
  const reviewed = await decide(submitted.body.reviewRound.id, 'approved');
  expect(reviewed.status).toBe(201);
  return submitted.body;
}

async function reviewedFeature(title: string) {
  const requirement = await createRequirement(app, projectId, `${title}-需求`);
  const feature = await createFeature(app, projectId, [requirement.id], `${title}-功能点`);
  await approveRequirement(app, reviewer, requirement.id);
  return feature;
}

describe('Feature stage review truth', () => {
  it('stores immutable multi-round stage evidence, keeps rejection on the Feature, and never counts TestRuns as rounds', async () => {
    const feature = await reviewedFeature('stage-truth');

    const first = await submitStage(feature.id, 'feature');
    expect(first.status).toBe(201);
    expect(first.body.reviewRound).toMatchObject({
      targetType: 'feature',
      targetId: feature.id,
      targetStage: 'feature',
      roundNumber: 1,
      status: 'open',
    });
    expect(first.body.revision.evidenceHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(first.body.revision.contentHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(first.body.revision.snapshot.requirements).toHaveLength(1);
    expect(first.body.revision.submittedBy.accountId).toBeTruthy();
    expect(first.body.revision.submittedBy.apiKeyId).toBeTruthy();

    const selfReview = await request(app)
      .post('/api/v1/reviews')
      .set(DEV_AUTH)
      .send({ reviewRoundId: first.body.reviewRound.id, status: 'approved' });
    expect(selfReview.status).toBe(403);
    expect(selfReview.body.code).toBe('SELF_REVIEW_FORBIDDEN');

    const rejected = await decide(first.body.reviewRound.id, 'changes_requested', '验收边界不清');
    expect(rejected.status).toBe(201);
    expect(rejected.body.targetStage).toBe('feature');

    const featureAfterRejection = await request(app).get(`/api/v1/features/${feature.id}`).set(DEV_AUTH);
    expect(featureAfterRejection.body.status).toBe('ready_for_design');
    const issues = await request(app)
      .get('/api/v1/issues')
      .query({ projectId, sourceType: 'review', status: 'open' })
      .set(DEV_AUTH);
    expect(issues.body.items.some((issue: { title: string }) => issue.title.includes('功能点评审打回'))).toBe(true);
    const rejectedIssue = issues.body.items.find((issue: { title: string }) => issue.title.includes('功能点评审打回'));
    const featureBeforeFix = await request(app).get(`/api/v1/features/${feature.id}`).set(DEV_AUTH);
    expect((await request(app)
      .patch(`/api/v1/features/${feature.id}`)
      .set(DEV_AUTH)
      .send({
        expectedVersion: featureBeforeFix.body.version,
        summary: '补充清晰验收边界',
        changeSummary: '修复阶段评审 Issue',
      })).status).toBe(200);
    const remediation = await request(app)
      .post(`/api/v1/features/${feature.id}/stages/feature/issues/${rejectedIssue.id}/remediate`)
      .set(DEV_AUTH)
      .send({ note: '已补充验收边界并更新 Feature Revision' });
    expect(remediation.status, JSON.stringify(remediation.body)).toBe(201);
    const verifiedRemediation = await request(app)
      .post(`/api/v1/features/${feature.id}/stages/feature/issues/${rejectedIssue.id}/verify-remediation`)
      .set(reviewer.auth)
      .send({ remediationId: remediation.body.id, passed: true, note: '边界已清晰' });
    expect(verifiedRemediation.status, JSON.stringify(verifiedRemediation.body)).toBe(201);

    const second = await approveStage(feature.id, 'feature');
    expect(second.reviewRound.roundNumber).toBe(2);
    const featureSummary = await request(app)
      .get(`/api/v1/features/${feature.id}/stages/feature/review-summary`)
      .set(DEV_AUTH);
    expect(featureSummary.body.review).toMatchObject({
      rounds: 2,
      latestReviewRoundId: second.reviewRound.id,
      latestRound: 2,
      latestStatus: 'approved',
    });
    expect(featureSummary.body.entryGate.allowed).toBe(true);

    await expect(
      getPool().query(`UPDATE feature_stage_revisions SET snapshot_json = '{}'::jsonb WHERE id = $1`, [
        first.body.revision.id,
      ]),
    ).rejects.toThrow(/append-only/);

    const design = await createDesignDoc(app, projectId, [feature.id], '阶段真实性设计');
    const contract = await createContract(app, projectId, design.id, '阶段真实性契约');
    await approveDesignDoc(app, reviewer, design.id);
    expect((await request(app).post(`/api/v1/design-docs/${design.id}/freeze`).set(DEV_AUTH)).status).toBe(200);
    const contractSubmitted = await request(app).post(`/api/v1/contracts/${contract.id}/submit-review`).set(DEV_AUTH);
    expect(contractSubmitted.status).toBe(200);
    expect((await decide(contractSubmitted.body.reviewRound.id, 'approved')).status).toBe(201);
    const frozenContract = await request(app).post(`/api/v1/contracts/${contract.id}/freeze`).set(DEV_AUTH);
    expect(frozenContract.status, JSON.stringify(frozenContract.body)).toBe(200);
    const prematureTask = await request(app)
      .post('/api/v1/tasks')
      .set(DEV_AUTH)
      .send({
        projectId,
        title: '越级任务',
        featureIds: [feature.id],
        goal: '不得创建',
        boundary: { inScope: ['src'] },
        completionCriteria: ['blocked'],
        impactAreas: [{ areaType: 'path', areaKey: 'src/**', changeType: 'modify' }],
      });
    expect(prematureTask.status).toBe(409);
    expect(prematureTask.body.code).toBe('FEATURE_STAGE_GATE_BLOCKED');
    await approveStage(feature.id, 'design');

    const task = await createTask(app, projectId, [feature.id], {
      requirementIds: [],
      designDocIds: [design.id],
      contractLinks: [{ contractBaselineId: frozenContract.body.baseline.id, relationType: 'implements' }],
      title: '阶段真实性任务',
    });
    await approveTask(app, reviewer, task.id);
    const prematureTestCase = await request(app)
      .post(`/api/v1/tasks/${task.id}/test-cases`)
      .set(tester.auth)
      .send({ title: '越级用例', steps: ['不得执行'], expectedResult: 'blocked' });
    expect(prematureTestCase.status).toBe(409);
    expect(prematureTestCase.body.code).toBe('FEATURE_STAGE_GATE_BLOCKED');
    const claimed = await request(app).post(`/api/v1/tasks/${task.id}/claim`).set(DEV_AUTH).send({});
    expect(claimed.status, JSON.stringify(claimed.body)).toBe(200);
    expect((await request(app).post(`/api/v1/tasks/${task.id}/start`).set(DEV_AUTH)).status).toBe(200);
    const changeset = await submitChangeset(app, task.id, claimed.body.contextSnapshotId);
    expect((await decide(changeset.reviewRound.id, 'approved')).status).toBe(201);
    await approveStage(feature.id, 'development');

    const foreignProject = (await getPool().query(
      `INSERT INTO projects (name) VALUES ('foreign-stage-scope') RETURNING id`,
    )).rows[0];
    const foreignFeature = (await getPool().query(
      `INSERT INTO features (project_id, title, status) VALUES ($1,'foreign feature','ready_for_design') RETURNING id`,
      [foreignProject.id],
    )).rows[0];
    const crossProjectCase = await request(app)
      .post(`/api/v1/tasks/${task.id}/test-cases`)
      .set(tester.auth)
      .send({
        title: '跨项目污染用例',
        steps: ['污染'],
        expectedResult: '不得写入',
        featureId: foreignFeature.id,
      });
    expect(crossProjectCase.status).toBe(400);
    await expect(getPool().query(
      `INSERT INTO test_cases (project_id, task_id, feature_id, title)
       VALUES ($1,$2,$3,'db cross-project contamination')`,
      [projectId, task.id, foreignFeature.id],
    )).rejects.toThrow(/feature does not belong to project|feature is not linked to task/);

    const testCase = await createTestCase(app, tester, task.id, { featureId: feature.id, title: '阶段聚合用例' });
    await expect(getPool().query(
      `INSERT INTO test_runs (project_id, test_case_id, task_id, changeset_id, status)
       VALUES ($1,$2,$3,$4,'passed')`,
      [foreignProject.id, testCase.id, task.id, changeset.id],
    )).rejects.toThrow(/test case does not belong to project|task does not belong to project/);
    for (const actualResult of ['run-1', 'run-2']) {
      const run = await request(app)
        .post(`/api/v1/tasks/${task.id}/test-runs`)
        .set(tester.auth)
        .send({ testCaseId: testCase.id, changesetId: changeset.id, status: 'passed', actualResult });
      expect(run.status, JSON.stringify(run.body)).toBe(201);
    }
    expect(await latestApprovedFeatureStage(getPool(), feature.id, 'development')).toMatchObject({
      stage: 'development',
    });

    await buildFeatureStageSnapshot(getPool(), feature.id, 'verification');
    const verification = await submitStage(feature.id, 'verification');
    expect(verification.status, JSON.stringify(verification.body)).toBe(201);
    expect(verification.body.revision.snapshot.testCases).toHaveLength(1);
    expect(verification.body.revision.snapshot.testCases[0].latestRun.status).toBe('passed');
    const reviewContext = await request(app)
      .get(`/api/v1/review-rounds/${verification.body.reviewRound.id}/feature-stage-context`)
      .set(reviewer.auth);
    expect(reviewContext.status).toBe(200);
    expect(reviewContext.body.revision).toMatchObject({
      evidenceHash: verification.body.revision.evidenceHash,
      snapshot: { stage: 'verification' },
    });
    expect(reviewContext.body.revision.contributors.length).toBeGreaterThan(0);
    expect((await decide(verification.body.reviewRound.id, 'approved')).status).toBe(201);

    const projection = workflowCanvasProjection(await buildGraphProjection(getPool(), projectId));
    const verificationNode = projection.nodes.find(
      (node) => node.type === 'verification_phase' && node.id === feature.id,
    );
    expect(verificationNode?.data.workflow).toMatchObject({
      review: { rounds: 1, latestRound: 1, latestStatus: 'approved' },
    });
    expect(projection.nodes.some((node) => node.type === 'review' && node.id === verification.body.reviewRound.id)).toBe(false);

    const acceptanceFirst = await submitStage(feature.id, 'acceptance');
    expect(acceptanceFirst.status).toBe(201);
    expect((await decide(acceptanceFirst.body.reviewRound.id, 'rejected', '完整验收证据不足')).status).toBe(201);
    const acceptanceIssues = await request(app)
      .get('/api/v1/issues')
      .query({ projectId, sourceType: 'review', status: 'open' })
      .set(DEV_AUTH);
    const acceptanceIssue = acceptanceIssues.body.items.find(
      (issue: { title: string }) => issue.title.includes('完整验收评审打回'),
    );
    const acceptanceRemediation = await request(app)
      .post(`/api/v1/features/${feature.id}/stages/acceptance/issues/${acceptanceIssue.id}/remediate`)
      .set(DEV_AUTH)
      .send({ note: '重新核对全部完成证据' });
    expect(acceptanceRemediation.status, JSON.stringify(acceptanceRemediation.body)).toBe(201);
    expect((await request(app)
      .post(`/api/v1/features/${feature.id}/stages/acceptance/issues/${acceptanceIssue.id}/verify-remediation`)
      .set(reviewer.auth)
      .send({ remediationId: acceptanceRemediation.body.id, passed: true, note: '证据完整' })).status).toBe(201);
    const acceptanceSecond = await approveStage(feature.id, 'acceptance');
    expect(acceptanceSecond.reviewRound.roundNumber).toBe(2);

    const acceptanceSummary = await request(app)
      .get(`/api/v1/features/${feature.id}/stages/acceptance/review-summary`)
      .set(DEV_AUTH);
    expect(acceptanceSummary.body.review).toMatchObject({
      rounds: 2,
      latestReviewRoundId: acceptanceSecond.reviewRound.id,
      latestRound: 2,
      latestStatus: 'approved',
    });
    expect(await latestApprovedFeatureStage(getPool(), feature.id, 'acceptance')).toMatchObject({
      featureId: feature.id,
      stage: 'acceptance',
      reviewRoundId: acceptanceSecond.reviewRound.id,
    });
    const completed = await request(app).post(`/api/v1/tasks/${task.id}/complete`).set(DEV_AUTH);
    expect(completed.status, JSON.stringify(completed.body)).toBe(200);
    expect(await latestApprovedFeatureStage(getPool(), feature.id, 'acceptance')).toMatchObject({
      reviewRoundId: acceptanceSecond.reviewRound.id,
    });
    const completedFeature = await request(app).get(`/api/v1/features/${feature.id}`).set(DEV_AUTH);
    expect(completedFeature.body.status).toBe('done');

    const acceptanceWithoutReview = async () => {
      const canonical = await buildGraphProjection(getPool(), projectId);
      const canonicalFeature = canonical.nodes.find((node) => node.type === 'feature' && node.id === feature.id)!;
      const summaries = {
        ...canonicalFeature.data.stage_review_summaries as Record<string, unknown>,
      };
      delete summaries.acceptance;
      canonicalFeature.data.stage_review_summaries = summaries;
      const acceptanceNode = workflowCanvasProjection(canonical).nodes.find(
        (node) => node.type === 'acceptance_phase' && node.id === feature.id,
      );
      return { canonicalFeature, acceptanceNode };
    };
    expect((await acceptanceWithoutReview()).canonicalFeature.data.acceptance_evidence_ready).toBe(true);
    expect((await acceptanceWithoutReview()).acceptanceNode?.status).toBe('ready');

    const lateIssue = await request(app).post('/api/v1/issues').set(DEV_AUTH).send({
      projectId,
      title: '任务完成后发现高危问题',
      severity: 'high',
      sourceType: 'manual',
      links: [{ targetType: 'task', targetId: task.id, relationType: 'relates_to' }],
    });
    expect(lateIssue.status, JSON.stringify(lateIssue.body)).toBe(201);
    const issueGate = await evaluateFeatureStageEvidenceGate(getPool(), feature.id, 'acceptance');
    expect(issueGate.allowed).toBe(false);
    expect(issueGate.blockers.map((blocker) => blocker.code)).toEqual(expect.arrayContaining([
      'completion_evidence_passed',
      'high_critical_issues_settled',
    ]));
    const blockedSummary = await request(app)
      .get(`/api/v1/features/${feature.id}/stages/acceptance/review-summary`)
      .set(DEV_AUTH);
    expect(blockedSummary.status, JSON.stringify(blockedSummary.body)).toBe(200);
    expect(blockedSummary.body.evidenceGate).toMatchObject({
      featureId: feature.id,
      stage: 'acceptance',
      allowed: false,
    });
    expect(blockedSummary.body.evidenceGate.blockers.map((blocker: { code: string }) => blocker.code)).toEqual(
      expect.arrayContaining(['completion_evidence_passed', 'high_critical_issues_settled']),
    );
    const completionBlocker = blockedSummary.body.evidenceGate.blockers.find(
      (blocker: { code: string }) => blocker.code === 'completion_evidence_passed',
    );
    expect(completionBlocker.details.tasks).toEqual(expect.arrayContaining([
      expect.objectContaining({ taskId: task.id, taskSeq: task.seq }),
    ]));
    const issueBlocked = await acceptanceWithoutReview();
    expect(issueBlocked.canonicalFeature.data.acceptance_evidence_ready).toBe(false);
    expect(issueBlocked.canonicalFeature.data.acceptance_evidence_passed_tasks).toBe(0);
    expect(issueBlocked.acceptanceNode?.status).toBe('problem');
    await getPool().query(`UPDATE issue_links SET deleted_at = now() WHERE issue_id = $1`, [lateIssue.body.id]);

    const lateConflict = (
      await getPool().query(
        `INSERT INTO conflicts
           (project_id, conflict_type, area_type, area_identifier, task_ids, severity, status, detail)
         VALUES ($1, 'same_api_modify', 'api', 'POST:/late-acceptance', ARRAY[$2::uuid], 'medium', 'open', '{}')
         RETURNING id`,
        [projectId, task.id],
      )
    ).rows[0];
    const conflictGate = await evaluateFeatureStageEvidenceGate(getPool(), feature.id, 'acceptance');
    expect(conflictGate.allowed).toBe(false);
    expect(conflictGate.blockers.map((blocker) => blocker.code)).toContain('conflicts_resolved');
    expect(conflictGate.blockers.map((blocker) => blocker.code)).not.toContain('completion_evidence_passed');
    const conflictBlocked = await acceptanceWithoutReview();
    expect(conflictBlocked.canonicalFeature.data.acceptance_evidence_ready).toBe(false);
    expect(conflictBlocked.canonicalFeature.data.acceptance_evidence_passed_tasks).toBe(1);
    expect(conflictBlocked.acceptanceNode?.status).toBe('problem');
    await getPool().query(`UPDATE conflicts SET status = 'resolved', resolved_at = now() WHERE id = $1`, [lateConflict.id]);

    const historicalCritical = await request(app).post('/api/v1/issues').set(DEV_AUTH).send({
      projectId,
      title: '功能点历史最高严重度不可绕过',
      severity: 'critical',
      sourceType: 'manual',
      links: [{ targetType: 'feature', targetId: feature.id, relationType: 'relates_to' }],
    });
    expect(historicalCritical.status, JSON.stringify(historicalCritical.body)).toBe(201);
    const session = await ownerBrowserSession();
    const downgraded = await request(app)
      .post(`/api/v1/issues/${historicalCritical.body.id}/assign`)
      .set('Cookie', session.cookie)
      .set('X-CSRF-Token', session.csrfToken)
      .send({ severity: 'medium', note: '仅调整当前展示级别，不取消历史最高级门禁' });
    expect(downgraded.status, JSON.stringify(downgraded.body)).toBe(200);
    expect(downgraded.body).toMatchObject({ severity: 'medium', maxSeverity: 'critical' });

    const featureIssueGate = await evaluateFeatureStageEvidenceGate(getPool(), feature.id, 'acceptance');
    expect(featureIssueGate.allowed).toBe(false);
    expect(featureIssueGate.blockers.find((blocker) => blocker.code === 'high_critical_issues_settled')).toMatchObject({
      details: {
        issues: [{
          issueId: historicalCritical.body.id,
          status: 'open',
          severity: 'medium',
          maxSeverity: 'critical',
        }],
      },
    });
    const featureIssueSnapshot = await buildFeatureStageSnapshot(getPool(), feature.id, 'acceptance');
    expect(featureIssueSnapshot.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({
        issueId: historicalCritical.body.id,
        severity: 'medium',
        maxSeverity: 'critical',
      }),
    ]));
    const featureIssueBlocked = await acceptanceWithoutReview();
    expect(featureIssueBlocked.canonicalFeature.data.acceptance_evidence_ready).toBe(false);
    expect(featureIssueBlocked.canonicalFeature.data.acceptance_evidence_passed_tasks).toBe(1);
    expect(featureIssueBlocked.acceptanceNode?.status).toBe('problem');
  });

  it('rejects empty stage evidence before opening a review round', async () => {
    const feature = await reviewedFeature('empty-stage-evidence');
    const prematureDesign = await request(app)
      .post('/api/v1/design-docs')
      .set(DEV_AUTH)
      .send({ projectId, title: '越级设计', featureIds: [feature.id], markdown: '# blocked' });
    expect(prematureDesign.status).toBe(409);
    expect(prematureDesign.body.code).toBe('FEATURE_STAGE_GATE_BLOCKED');
    await approveStage(feature.id, 'feature');
    const emptyDesign = await submitStage(feature.id, 'design');
    expect(emptyDesign.status).toBe(409);
    expect(emptyDesign.body.code).toBe('FEATURE_STAGE_EVIDENCE_INCOMPLETE');
    expect(emptyDesign.body.details.blockers.map((item: { code: string }) => item.code)).toEqual(
      expect.arrayContaining(['designs_present', 'contracts_present']),
    );
    const openRounds = await getPool().query(
      `SELECT count(*)::int AS count FROM review_rounds
        WHERE target_type = 'feature' AND target_id = $1 AND target_stage = 'design'`,
      [feature.id],
    );
    expect(openRounds.rows[0].count).toBe(0);
  });

  it('refuses a terminal decision when facts drift during an open round', async () => {
    const feature = await reviewedFeature('open-round-drift');
    const submitted = await submitStage(feature.id, 'feature');
    expect(submitted.status).toBe(201);
    const updated = await request(app)
      .patch(`/api/v1/features/${feature.id}`)
      .set(DEV_AUTH)
      .send({ expectedVersion: feature.version, summary: 'open round drift', changeSummary: 'adversarial drift' });
    expect(updated.status).toBe(200);
    const decision = await decide(submitted.body.reviewRound.id, 'approved');
    expect(decision.status).toBe(409);
    expect(decision.body.code).toBe('FEATURE_STAGE_REVIEW_STALE');
    const round = await getPool().query(`SELECT status FROM review_rounds WHERE id = $1`, [submitted.body.reviewRound.id]);
    expect(round.rows[0].status).toBe('open');
    const terminalReviews = await getPool().query(
      `SELECT count(*)::int AS count FROM reviews WHERE review_round_id = $1 AND status = 'approved'`,
      [submitted.body.reviewRound.id],
    );
    expect(terminalReviews.rows[0].count).toBe(0);

    const closed = await decide(submitted.body.reviewRound.id, 'changes_requested', '证据已变化，请按当前事实重提');
    expect(closed.status).toBe(201);
    const closedRound = await getPool().query(`SELECT status FROM review_rounds WHERE id = $1`, [submitted.body.reviewRound.id]);
    expect(closedRound.rows[0].status).toBe('changes_requested');
  });

  it('prevents an evidence author from approving a round submitted by another principal', async () => {
    const feature = await reviewedFeature('contributor-self-review');
    const coordinator = await registerMember(app, projectId, 'stage-coordinator', 'maintainer');
    const submitted = await request(app)
      .post(`/api/v1/features/${feature.id}/stages/feature/submit-review`)
      .set(coordinator.auth)
      .send({});
    expect(submitted.status).toBe(201);
    const authorDecision = await request(app)
      .post('/api/v1/reviews')
      .set(DEV_AUTH)
      .send({ reviewRoundId: submitted.body.reviewRound.id, status: 'approved' });
    expect(authorDecision.status).toBe(403);
    expect(authorDecision.body.code).toBe('SELF_REVIEW_FORBIDDEN');
  });

  it('invalidates the next-stage gate when reviewed Feature evidence changes', async () => {
    const feature = await reviewedFeature('stage-stale');
    await approveStage(feature.id, 'feature');

    const updated = await request(app)
      .patch(`/api/v1/features/${feature.id}`)
      .set(DEV_AUTH)
      .send({ expectedVersion: feature.version, summary: '评审后变化', changeSummary: '使阶段快照过期' });
    expect(updated.status).toBe(200);

    const gate = await request(app).get(`/api/v1/features/${feature.id}/stages/design/gate`).set(DEV_AUTH);
    expect(gate.status).toBe(200);
    expect(gate.body.allowed).toBe(false);
    expect(gate.body.blockers[0].code).toBe('STAGE_REVIEW_STALE');

    const blocked = await submitStage(feature.id, 'design');
    expect(blocked.status).toBe(409);
    expect(blocked.body.code).toBe('FEATURE_STAGE_GATE_BLOCKED');
  });
});
