import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createTestApp, destroyTestApp, DEV_AUTH, seedIds } from '../../test/setup.js';
import { getPool } from '../../database/db.js';
import {
  registerMember,
  createRequirement,
  createTask,
  prepareFeatureDesignApproved,
  prepareInProgressTask,
  submitChangeset,
  submitWorkflowStageReview,
  type Actor,
} from '../../test/helpers.js';

let app: Express;
let projectId: string;
let submitterAccountId: string;
let submitterApiKeyId: string;
let reviewer: Actor;

interface ReviewerAgent {
  accountId: string;
  apiKeyId: string;
  agentId: string;
  auth: { Authorization: string };
}

async function createReviewerAgent(name: string): Promise<ReviewerAgent> {
  const identity = await request(app)
    .post('/api/v1/agent-identities')
    .set(DEV_AUTH)
    .send({ name, role: 'reviewer' });
  expect(identity.status, JSON.stringify(identity.body)).toBe(201);
  const role = await request(app)
    .post(`/api/v1/projects/${projectId}/agent-roles`)
    .set(DEV_AUTH)
    .send({ agentId: identity.body.id, role: 'reviewer' });
  expect(role.status, JSON.stringify(role.body)).toBe(201);
  const key = await request(app)
    .post(`/api/v1/agent-identities/${identity.body.id}/api-keys`)
    .set(DEV_AUTH)
    .send({
      name: `${name}-key`,
      scopes: ['review:create'],
      projectIds: [projectId],
      expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    });
  expect(key.status, JSON.stringify(key.body)).toBe(201);
  return {
    accountId: identity.body.accountId,
    apiKeyId: key.body.id,
    agentId: identity.body.id,
    auth: { Authorization: `Bearer ${key.body.rawKey}` },
  };
}

async function openRequirementReview(title: string) {
  const requirement = await createRequirement(app, projectId, title);
  const submitted = await request(app)
    .post(`/api/v1/requirements/${requirement.id}/stages/analysis/submit-review`)
    .set(DEV_AUTH)
    .send({});
  expect(submitted.status, JSON.stringify(submitted.body)).toBe(201);
  return { requirement, reviewRound: submitted.body.reviewRound };
}

async function insertReviewAssignment(
  agent: ReviewerAgent,
  targetId: string,
  reviewRoundId: string,
  expiresAt = new Date(Date.now() + 60 * 60 * 1000),
) {
  return (
    await getPool().query(
      `INSERT INTO work_assignments
         (project_id, work_type, work_key, target_type, target_id,
          account_id, api_key_id, agent_id, expires_at)
       VALUES ($1,'review',$2,'requirement',$3,$4,$5,$6,$7)
       RETURNING id, status`,
      [
        projectId,
        `review:${targetId}:${reviewRoundId}`,
        targetId,
        agent.accountId,
        agent.apiKeyId,
        agent.agentId,
        expiresAt,
      ],
    )
  ).rows[0];
}

beforeAll(async () => {
  app = await createTestApp();
  const seed = await seedIds();
  projectId = seed.projectId;
  submitterAccountId = seed.accountId;
  submitterApiKeyId = seed.apiKeyId;
  reviewer = await registerMember(app, projectId, 'rv-reviewer');
});
afterAll(destroyTestApp);

describe('Review：交付评审', () => {
  it('Agent 评审必须持有精确且未过期的 assignment；结论后由 receipt 显式完成', async () => {
    const agent = await createReviewerAgent('rv-assignment-agent');
    const otherAgent = await createReviewerAgent('rv-assignment-other-agent');

    const unclaimed = await openRequirementReview('rv-agent-unclaimed');
    const noAssignment = await request(app)
      .post('/api/v1/reviews')
      .set(agent.auth)
      .send({ reviewRoundId: unclaimed.reviewRound.id, status: 'approved' });
    expect(noAssignment.status).toBe(403);
    expect(noAssignment.body).toMatchObject({ code: 'FORBIDDEN' });
    expect(noAssignment.body.message).toContain('先领取');

    const wrongPrincipal = await openRequirementReview('rv-agent-wrong-principal');
    await insertReviewAssignment(otherAgent, wrongPrincipal.requirement.id, wrongPrincipal.reviewRound.id);
    const wrongAssignment = await request(app)
      .post('/api/v1/reviews')
      .set(agent.auth)
      .send({ reviewRoundId: wrongPrincipal.reviewRound.id, status: 'approved' });
    expect(wrongAssignment.status).toBe(403);
    expect(wrongAssignment.body.code).toBe('FORBIDDEN');

    const expired = await openRequirementReview('rv-agent-expired');
    await insertReviewAssignment(
      agent,
      expired.requirement.id,
      expired.reviewRound.id,
      new Date(Date.now() - 1000),
    );
    const expiredAssignment = await request(app)
      .post('/api/v1/reviews')
      .set(agent.auth)
      .send({ reviewRoundId: expired.reviewRound.id, status: 'approved' });
    expect(expiredAssignment.status).toBe(403);
    expect(expiredAssignment.body.code).toBe('FORBIDDEN');

    const claimed = await openRequirementReview('rv-agent-claimed');
    const assignment = await insertReviewAssignment(agent, claimed.requirement.id, claimed.reviewRound.id);
    const decision = await request(app)
      .post('/api/v1/reviews')
      .set(agent.auth)
      .send({ reviewRoundId: claimed.reviewRound.id, status: 'approved' });
    expect(decision.status, JSON.stringify(decision.body)).toBe(201);
    expect((await getPool().query(
      `SELECT status FROM work_assignments WHERE id = $1`,
      [assignment.id],
    )).rows[0].status).toBe('active');

    const receipt = await request(app)
      .post(`/api/v1/agent/work-queue/assignments/${assignment.id}/complete`)
      .set(agent.auth)
      .send({});
    expect(receipt.status, JSON.stringify(receipt.body)).toBe(200);
    expect(receipt.body.status).toBe('completed');

    const agentOccupied = await openRequirementReview('rv-human-cannot-steal-agent-assignment');
    const agentAssignment = await insertReviewAssignment(
      agent,
      agentOccupied.requirement.id,
      agentOccupied.reviewRound.id,
    );
    const stolenDecision = await request(app)
      .post('/api/v1/reviews')
      .set(reviewer.auth)
      .send({ reviewRoundId: agentOccupied.reviewRound.id, status: 'approved' });
    expect(stolenDecision.status).toBe(403);
    expect(stolenDecision.body).toMatchObject({ code: 'FORBIDDEN' });
    expect((await getPool().query(
      `SELECT status FROM work_assignments WHERE id = $1`,
      [agentAssignment.id],
    )).rows[0].status).toBe('active');

    const holderDecision = await request(app)
      .post('/api/v1/reviews')
      .set(agent.auth)
      .send({ reviewRoundId: agentOccupied.reviewRound.id, status: 'approved' });
    expect(holderDecision.status, JSON.stringify(holderDecision.body)).toBe(201);
    const holderReceipt = await request(app)
      .post(`/api/v1/agent/work-queue/assignments/${agentAssignment.id}/complete`)
      .set(agent.auth)
      .send({});
    expect(holderReceipt.status, JSON.stringify(holderReceipt.body)).toBe(200);

    const humanGoverned = await openRequirementReview('rv-human-governance');
    const humanDecision = await request(app)
      .post('/api/v1/reviews')
      .set(reviewer.auth)
      .send({ reviewRoundId: humanGoverned.reviewRound.id, status: 'approved' });
    expect(humanDecision.status, JSON.stringify(humanDecision.body)).toBe(201);
  });

  it('checks project authorization before exposing a retired ChangeSet review target', async () => {
    const otherProject = await request(app)
      .post('/api/v1/projects')
      .set(DEV_AUTH)
      .send({ name: `rv-retired-isolation-${Date.now()}` });
    expect(otherProject.status, JSON.stringify(otherProject.body)).toBe(201);
    const outsider = await registerMember(app, otherProject.body.id, 'rv-retired-outsider');
    const prepared = await prepareInProgressTask(app, projectId, reviewer, 'rv-retired-changeset');
    const changeset = await submitChangeset(app, prepared.task.id, prepared.contextSnapshotId);

    const client = await getPool().connect();
    let reviewRound: { id: string };
    try {
      await client.query('BEGIN');
      await client.query(
        `ALTER TABLE review_rounds
           DROP CONSTRAINT review_rounds_no_changeset_review_check`,
      );
      reviewRound = (
        await client.query(
          `INSERT INTO review_rounds
             (project_id, target_type, target_id, revision_id, revision_number, round_number,
              status, submitted_by_account_id, submitted_by_api_key_id, closed_at)
           VALUES ($1,'changeset',$2,$2,1,1,'approved',$3,$4,now())
           RETURNING id`,
          [projectId, changeset.id, submitterAccountId, submitterApiKeyId],
        )
      ).rows[0];
      await client.query(
        `ALTER TABLE review_rounds
           ADD CONSTRAINT review_rounds_no_changeset_review_check
           CHECK (target_type <> 'changeset') NOT VALID`,
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }

    const crossProject = await request(app)
      .post('/api/v1/reviews')
      .set(outsider.auth)
      .send({ reviewRoundId: reviewRound.id, status: 'approved' });
    expect(crossProject.status).toBe(403);
    expect(crossProject.body.code).toBe('FORBIDDEN');
    expect(JSON.stringify(crossProject.body)).not.toContain(changeset.id);
    expect(JSON.stringify(crossProject.body)).not.toContain(reviewRound.id);

    const unknown = await request(app)
      .post('/api/v1/reviews')
      .set(outsider.auth)
      .send({ reviewRoundId: '00000000-0000-4000-8000-000000000099', status: 'approved' });
    expect(unknown.status).toBe(404);
    expect(unknown.body.code).not.toBe('CHANGESET_REVIEW_RETIRED');

    const authorized = await request(app)
      .post('/api/v1/reviews')
      .set(reviewer.auth)
      .send({ reviewRoundId: reviewRound.id, status: 'approved' });
    expect(authorized.status).toBe(409);
    expect(authorized.body).toMatchObject({
      code: 'CHANGESET_REVIEW_RETIRED',
      details: { changesetId: changeset.id, reviewRoundId: reviewRound.id },
    });
  });

  it('代码提交人自评自己的 development Revision → 403 SELF_REVIEW_FORBIDDEN', async () => {
    const { task, contextSnapshotId } = await prepareInProgressTask(app, projectId, reviewer, 'rv-self');
    await submitChangeset(app, task.id, contextSnapshotId);
    const submitted = await submitWorkflowStageReview(app, 'task', task.id, 'development');
    const res = await request(app)
      .post('/api/v1/reviews')
      .set(DEV_AUTH)
      .send({ reviewRoundId: submitted.reviewRound.id, status: 'approved' });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('SELF_REVIEW_FORBIDDEN');
  });

  it('development approved 同步 ChangeSet 且零 required 用例 → 任务停在 testing；GET /reviews 可查', async () => {
    const { task, contextSnapshotId } = await prepareInProgressTask(app, projectId, reviewer, 'rv-ok');
    const cs = await submitChangeset(app, task.id, contextSnapshotId);
    expect(cs).not.toHaveProperty('reviewRound');
    const submitted = await submitWorkflowStageReview(app, 'task', task.id, 'development');
    const res = await request(app)
      .post('/api/v1/reviews')
      .set(reviewer.auth)
      .send({ reviewRoundId: submitted.reviewRound.id, status: 'approved', comments: 'LGTM' });
    expect(res.status).toBe(201);
    expect(res.body.status).toBe('approved');
    expect(res.body.reviewRound.status).toBe('approved');

    const taskAfter = await request(app).get(`/api/v1/tasks/${task.id}`).set(DEV_AUTH);
    expect(taskAfter.body.status).toBe('testing');
    const csList = await request(app).get(`/api/v1/tasks/${task.id}/changesets`).set(DEV_AUTH);
    expect(csList.body.items[0].reviewStatus).toBe('approved');
    expect(csList.body.items[0].status).toBe('approved');

    const reviews = await request(app)
      .get('/api/v1/reviews')
      .query({ targetType: 'task', targetId: task.id, targetStage: 'development' })
      .set(DEV_AUTH);
    expect(reviews.status).toBe(200);
    expect(reviews.body.total).toBe(1);
    expect(reviews.body.items[0].reviewRoundId).toBe(submitted.reviewRound.id);

    const retiredReviews = await request(app)
      .get('/api/v1/reviews')
      .query({ targetType: 'changeset', targetId: cs.id })
      .set(DEV_AUTH);
    expect(retiredReviews.status).toBe(200);
    expect(retiredReviews.body.total).toBe(0);

    const duplicate = await request(app)
      .post('/api/v1/reviews')
      .set(reviewer.auth)
      .send({ reviewRoundId: submitted.reviewRound.id, status: 'approved' });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.code).toBe('INVALID_STATE');
  });

  it('development changes_requested → 原任务节点重新开放 + ChangeSet 同步 + 自动建 Issue', async () => {
    const { task, contextSnapshotId } = await prepareInProgressTask(app, projectId, reviewer, 'rv-cr');
    const cs = await submitChangeset(app, task.id, contextSnapshotId);
    const submitted = await submitWorkflowStageReview(app, 'task', task.id, 'development');
    const res = await request(app)
      .post('/api/v1/reviews')
      .set(reviewer.auth)
      .send({ reviewRoundId: submitted.reviewRound.id, status: 'changes_requested', comments: '缺少幂等处理' });
    expect(res.status).toBe(201);

    const taskAfter = await request(app).get(`/api/v1/tasks/${task.id}`).set(DEV_AUTH);
    expect(taskAfter.body.status).toBe('ready');
    const changesets = await request(app).get(`/api/v1/tasks/${task.id}/changesets`).set(DEV_AUTH);
    expect(changesets.body.items[0]).toMatchObject({
      id: cs.id,
      status: 'changes_requested',
      reviewStatus: 'changes_requested',
    });
    const issues = await request(app)
      .get('/api/v1/issues')
      .query({ projectId, sourceType: 'review', status: 'open' })
      .set(DEV_AUTH);
    expect(issues.body.items.some((i: { title: string }) => i.title.includes('rv-cr-任务'))).toBe(true);
    expect(cs.id).toBeTruthy();
  });

  it('reviewRoundId 为权威：旧 target 字段不匹配 → 400 VALIDATION_ERROR', async () => {
    const { task, contextSnapshotId } = await prepareInProgressTask(app, projectId, reviewer, 'rv-ver');
    await submitChangeset(app, task.id, contextSnapshotId);
    const submitted = await submitWorkflowStageReview(app, 'task', task.id, 'development');
    const res = await request(app)
      .post('/api/v1/reviews')
      .set(reviewer.auth)
      .send({
        reviewRoundId: submitted.reviewRound.id,
        targetType: 'changeset',
        targetId: '00000000-0000-4000-8000-000000000000',
        targetVersion: 99,
        status: 'approved',
      });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
  });

  it('普通版本化对象 changes_requested → 原对象打回并创建关联 Review Issue', async () => {
    const requirement = await createRequirement(app, projectId, 'rv-requirement-需求');
    const submitted = await request(app)
      .post(`/api/v1/requirements/${requirement.id}/stages/analysis/submit-review`)
      .set(DEV_AUTH)
      .send({});
    expect(submitted.status).toBe(201);

    const decision = await request(app)
      .post('/api/v1/reviews')
      .set(reviewer.auth)
      .send({
        reviewRoundId: submitted.body.reviewRound.id,
        status: 'changes_requested',
        comments: '空白字符与诊断优先级需要明确',
      });
    expect(decision.status).toBe(201);

    const after = await request(app).get(`/api/v1/requirements/${requirement.id}`).set(DEV_AUTH);
    expect(after.body.status).toBe('changes_requested');
    const issues = await request(app)
      .get('/api/v1/issues')
      .query({ projectId, sourceType: 'review', status: 'open' })
      .set(DEV_AUTH);
    const issue = issues.body.items.find((item: { sourceId: string }) => item.sourceId === decision.body.id);
    expect(issue).toMatchObject({
      severity: 'medium',
      title: expect.stringContaining('rv-requirement-需求'),
    });

    const detail = await request(app).get(`/api/v1/issues/${issue.id}`).set(DEV_AUTH);
    expect(detail.status).toBe(200);
    expect(detail.body.links).toEqual(expect.arrayContaining([
      expect.objectContaining({ targetType: 'requirement', targetId: requirement.id }),
      expect.objectContaining({ targetType: 'review', targetId: decision.body.id }),
    ]));

    const sameRevision = await request(app)
      .post(`/api/v1/requirements/${requirement.id}/stages/analysis/submit-review`)
      .set(DEV_AUTH)
      .send({});
    expect(sameRevision.status).toBe(409);
    expect(sameRevision.body.code).toBe('REVIEW_REMEDIATION_REVISION_REQUIRED');

    const revised = await request(app)
      .patch(`/api/v1/requirements/${requirement.id}`)
      .set(DEV_AUTH)
      .send({ expectedVersion: 1, markdown: '# v2\n已明确空白字符和诊断优先级' });
    expect(revised.status).toBe(200);
    expect(revised.body).toMatchObject({ version: 2, status: 'draft' });
    const resubmitted = await request(app)
      .post(`/api/v1/requirements/${requirement.id}/stages/analysis/submit-review`)
      .set(DEV_AUTH)
      .send({});
    expect(resubmitted.status).toBe(201);
    expect(resubmitted.body.reviewRound).toMatchObject({
      revisionNumber: 2,
      remediationIssueIds: [issue.id],
      remediationIssueCount: 1,
      pendingRemediationCount: 1,
    });
    await expect(getPool().query(
      `UPDATE review_round_issue_remediations SET remediation_revision_number = 99
        WHERE review_round_id = $1`,
      [resubmitted.body.reviewRound.id],
    )).rejects.toThrow('append-only');

    const approved = await request(app)
      .post('/api/v1/reviews')
      .set(reviewer.auth)
      .send({ reviewRoundId: resubmitted.body.reviewRound.id, status: 'approved', comments: '整改已覆盖' });
    expect(approved.status).toBe(201);
    expect(approved.body.reviewRound).toMatchObject({
      remediationIssueIds: [issue.id],
      remediationIssueCount: 1,
      pendingRemediationCount: 0,
    });
    const closed = await request(app).get(`/api/v1/issues/${issue.id}`).set(DEV_AUTH);
    expect(closed.body).toMatchObject({
      status: 'closed',
      currentResolution: {
        trustStatus: 'trusted',
        fixedChangesetId: null,
        resolvedByAccountId: submitterAccountId,
      },
      verifications: [expect.objectContaining({
        verdict: 'passed',
        trustStatus: 'trusted',
        verifiedByAccountId: reviewer.accountId,
      })],
    });
    expect(closed.body.currentResolution.resolvedByAccountId).not.toBe(
      closed.body.verifications[0].verifiedByAccountId,
    );
    expect(closed.body.currentResolution.evidenceRefs).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'review', id: approved.body.id }),
    ]));
    expect(closed.body.verifications[0].evidenceRefs).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'review', id: approved.body.id }),
    ]));
    const evidence = await getPool().query(
      `SELECT evidence.evidence_type, evidence.evidence_id, evidence.evidence_hash
         FROM issue_verification_evidences evidence
         JOIN issue_verifications verification ON verification.id = evidence.verification_id
        WHERE verification.issue_id = $1`,
      [issue.id],
    );
    expect(evidence.rows).toEqual([
      expect.objectContaining({
        evidence_type: 'review',
        evidence_id: approved.body.id,
        evidence_hash: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
      }),
    ]);
    const timeline = await getPool().query(
      `SELECT event_type, payload FROM timeline_events
        WHERE target_type = 'issue' AND target_id = $1
          AND event_type IN ('issue.resolved','issue.verified','issue.closed')`,
      [issue.id],
    );
    expect(timeline.rows.map((event) => [event.event_type, event.payload.transitionOrder]).sort(
      (left, right) => Number(left[1]) - Number(right[1]),
    )).toEqual([
      ['issue.resolved', 1],
      ['issue.verified', 2],
      ['issue.closed', 3],
    ]);
  });

  it('整改 Revision 新一轮仍被打回 → 旧 Issue 保持 open，并为当前负面 Review 新建 Issue', async () => {
    const requirement = await createRequirement(app, projectId, 'rv-remediation-rejected-需求');
    const firstRound = await request(app)
      .post(`/api/v1/requirements/${requirement.id}/stages/analysis/submit-review`)
      .set(DEV_AUTH)
      .send({});
    expect(firstRound.status).toBe(201);
    const firstDecision = await request(app)
      .post('/api/v1/reviews')
      .set(reviewer.auth)
      .send({ reviewRoundId: firstRound.body.reviewRound.id, status: 'changes_requested', comments: '第一轮意见' });
    expect(firstDecision.status).toBe(201);
    const firstIssues = await request(app)
      .get('/api/v1/issues')
      .query({ projectId, sourceType: 'review', status: 'open' })
      .set(DEV_AUTH);
    const firstIssue = firstIssues.body.items.find(
      (item: { sourceId: string }) => item.sourceId === firstDecision.body.id,
    );
    expect(firstIssue).toBeTruthy();

    const revised = await request(app)
      .patch(`/api/v1/requirements/${requirement.id}`)
      .set(DEV_AUTH)
      .send({ expectedVersion: 1, markdown: '# v2\n第一轮整改' });
    expect(revised.status).toBe(200);
    const secondRound = await request(app)
      .post(`/api/v1/requirements/${requirement.id}/stages/analysis/submit-review`)
      .set(DEV_AUTH)
      .send({});
    expect(secondRound.status).toBe(201);
    expect(secondRound.body.reviewRound.remediationIssueIds).toEqual([firstIssue.id]);
    const secondDecision = await request(app)
      .post('/api/v1/reviews')
      .set(reviewer.auth)
      .send({ reviewRoundId: secondRound.body.reviewRound.id, status: 'rejected', comments: '整改仍不完整' });
    expect(secondDecision.status).toBe(201);
    expect(secondDecision.body.reviewRound).toMatchObject({
      status: 'rejected',
      remediationIssueIds: [firstIssue.id],
      pendingRemediationCount: 1,
    });

    const oldIssue = await request(app).get(`/api/v1/issues/${firstIssue.id}`).set(DEV_AUTH);
    expect(oldIssue.body).toMatchObject({ status: 'open', currentResolution: null, verifications: [] });
    const openIssues = await request(app)
      .get('/api/v1/issues')
      .query({ projectId, sourceType: 'review', status: 'open' })
      .set(DEV_AUTH);
    expect(openIssues.body.items.some(
      (item: { sourceId: string }) => item.sourceId === secondDecision.body.id,
    )).toBe(true);
  });

  it('历史 TaskContract ReviewRound 仍可由通用评审命令完成打回', async () => {
    const prepared = await prepareFeatureDesignApproved(app, projectId, reviewer, 'rv-contract');
    const task = await createTask(app, projectId, [prepared.feature.id], {
      title: 'rv-contract-任务',
      requirementIds: [prepared.requirement.id],
      designDocIds: [prepared.design.id],
      contractLinks: [{ contractBaselineId: prepared.frozenContract.baseline.id, relationType: 'implements' }],
    });
    await getPool().query(`UPDATE tasks SET status = 'submitted_for_review' WHERE id = $1`, [task.id]);
    const legacyRound = (
      await getPool().query(
        `INSERT INTO review_rounds
           (project_id, target_type, target_id, revision_id, revision_number, round_number,
            submitted_by_account_id)
         SELECT $2, 'task', task.id, revision.id, task.version, 1, $3
           FROM tasks task
           JOIN task_versions revision ON revision.task_id = task.id AND revision.version = task.version
          WHERE task.id = $1
         RETURNING id`,
        [task.id, projectId, submitterAccountId],
      )
    ).rows[0];

    const res = await request(app)
      .post('/api/v1/reviews')
      .set(reviewer.auth)
      .send({ reviewRoundId: legacyRound.id, status: 'changes_requested', comments: '边界不清' });
    expect(res.status).toBe(201);
    const after = await request(app).get(`/api/v1/tasks/${task.id}`).set(DEV_AUTH);
    expect(after.body.status).toBe('changes_requested');
    const issues = await request(app)
      .get('/api/v1/issues')
      .query({ projectId, sourceType: 'review', status: 'open' })
      .set(DEV_AUTH);
    expect(issues.body.items.some((issue: { sourceId: string }) => issue.sourceId === res.body.id)).toBe(true);
  });
});
