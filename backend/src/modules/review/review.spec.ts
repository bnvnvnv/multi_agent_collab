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
  type Actor,
} from '../../test/helpers.js';

let app: Express;
let projectId: string;
let submitterAccountId: string;
let reviewer: Actor;

beforeAll(async () => {
  app = await createTestApp();
  const seed = await seedIds();
  projectId = seed.projectId;
  submitterAccountId = seed.accountId;
  reviewer = await registerMember(app, projectId, 'rv-reviewer');
});
afterAll(destroyTestApp);

describe('Review：交付评审', () => {
  it('提交人自评自己的 ChangeSet → 403 SELF_REVIEW_FORBIDDEN', async () => {
    const { task, contextSnapshotId } = await prepareInProgressTask(app, projectId, reviewer, 'rv-self');
    const cs = await submitChangeset(app, task.id, contextSnapshotId);
    const res = await request(app)
      .post('/api/v1/reviews')
      .set(DEV_AUTH)
      .send({ reviewRoundId: cs.reviewRound.id, status: 'approved' });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('SELF_REVIEW_FORBIDDEN');
  });

  it('changeset approved 且零 required 用例 → 任务停在 testing；GET /reviews 可查', async () => {
    const { task, contextSnapshotId } = await prepareInProgressTask(app, projectId, reviewer, 'rv-ok');
    const cs = await submitChangeset(app, task.id, contextSnapshotId);
    const res = await request(app)
      .post('/api/v1/reviews')
      .set(reviewer.auth)
      .send({ reviewRoundId: cs.reviewRound.id, status: 'approved', comments: 'LGTM' });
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
      .query({ targetType: 'changeset', targetId: cs.id })
      .set(DEV_AUTH);
    expect(reviews.status).toBe(200);
    expect(reviews.body.total).toBe(1);
    expect(reviews.body.items[0].reviewRoundId).toBe(cs.reviewRound.id);

    const duplicate = await request(app)
      .post('/api/v1/reviews')
      .set(reviewer.auth)
      .send({ reviewRoundId: cs.reviewRound.id, status: 'approved' });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.code).toBe('INVALID_STATE');
  });

  it('changes_requested → 任务 review_failed + 自动建 Issue（source=review）', async () => {
    const { task, contextSnapshotId } = await prepareInProgressTask(app, projectId, reviewer, 'rv-cr');
    const cs = await submitChangeset(app, task.id, contextSnapshotId);
    const res = await request(app)
      .post('/api/v1/reviews')
      .set(reviewer.auth)
      .send({ reviewRoundId: cs.reviewRound.id, status: 'changes_requested', comments: '缺少幂等处理' });
    expect(res.status).toBe(201);

    const taskAfter = await request(app).get(`/api/v1/tasks/${task.id}`).set(DEV_AUTH);
    expect(taskAfter.body.status).toBe('review_failed');
    const issues = await request(app)
      .get('/api/v1/issues')
      .query({ projectId, sourceType: 'review', status: 'open' })
      .set(DEV_AUTH);
    expect(issues.body.items.some((i: { title: string }) => i.title.includes('rv-cr-任务'))).toBe(true);
    expect(cs.id).toBeTruthy();
  });

  it('reviewRoundId 为权威：旧 target 字段不匹配 → 400 VALIDATION_ERROR', async () => {
    const { task, contextSnapshotId } = await prepareInProgressTask(app, projectId, reviewer, 'rv-ver');
    const cs = await submitChangeset(app, task.id, contextSnapshotId);
    const res = await request(app)
      .post('/api/v1/reviews')
      .set(reviewer.auth)
      .send({
        reviewRoundId: cs.reviewRound.id,
        targetType: 'task',
        targetId: task.id,
        targetVersion: 99,
        status: 'approved',
      });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
  });

  it('普通版本化对象 changes_requested → 原对象打回并创建关联 Review Issue', async () => {
    const requirement = await createRequirement(app, projectId, 'rv-requirement-需求');
    const submitted = await request(app)
      .post(`/api/v1/requirements/${requirement.id}/submit-review`)
      .set(DEV_AUTH);
    expect(submitted.status).toBe(200);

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
      .post(`/api/v1/requirements/${requirement.id}/submit-review`)
      .set(DEV_AUTH);
    expect(sameRevision.status).toBe(409);
    expect(sameRevision.body.code).toBe('REVIEW_REMEDIATION_REVISION_REQUIRED');

    const revised = await request(app)
      .patch(`/api/v1/requirements/${requirement.id}`)
      .set(DEV_AUTH)
      .send({ expectedVersion: 1, markdown: '# v2\n已明确空白字符和诊断优先级' });
    expect(revised.status).toBe(200);
    expect(revised.body).toMatchObject({ version: 2, status: 'draft' });
    const resubmitted = await request(app)
      .post(`/api/v1/requirements/${requirement.id}/submit-review`)
      .set(DEV_AUTH);
    expect(resubmitted.status).toBe(200);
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
      .post(`/api/v1/requirements/${requirement.id}/submit-review`)
      .set(DEV_AUTH);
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
      .post(`/api/v1/requirements/${requirement.id}/submit-review`)
      .set(DEV_AUTH);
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

  it('契约评审阶段：任务 submitted_for_review + changes_requested → 状态机打回', async () => {
    const prepared = await prepareFeatureDesignApproved(app, projectId, reviewer, 'rv-contract');
    const task = await createTask(app, projectId, [prepared.feature.id], {
      title: 'rv-contract-任务',
      requirementIds: [prepared.requirement.id],
      designDocIds: [prepared.design.id],
      contractLinks: [{ contractBaselineId: prepared.frozenContract.baseline.id, relationType: 'implements' }],
    });
    const submitted = await request(app).post(`/api/v1/tasks/${task.id}/submit-review`).set(DEV_AUTH);

    const res = await request(app)
      .post('/api/v1/reviews')
      .set(reviewer.auth)
      .send({ reviewRoundId: submitted.body.reviewRound.id, status: 'changes_requested', comments: '边界不清' });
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
