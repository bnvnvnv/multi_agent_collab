import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ReviewRound, WorkflowStageReviewSummaryResponse } from '../../api/types';
import { WorkflowStageReviewPanel, workflowDrawerReviewState } from './DetailDrawer';

function response(): WorkflowStageReviewSummaryResponse {
  return {
    scopeType: 'task',
    scopeId: 'task-a',
    stage: 'development',
    review: {
      rounds: 4,
      latestReviewRoundId: 'round-4',
      latestRound: 4,
      latestStatus: 'approved',
      effectiveStatus: 'stale',
      isCurrent: false,
      invalidReason: { code: 'STAGE_REVIEW_BASIS_STALE', message: '前序批准轮次已变化' },
      revisionId: 'revision-a',
      revisionNumber: 4,
      evidenceHash: 'sha256:a',
      contentHash: 'sha256:b',
      basisReviewRoundIds: ['round-old'],
      submittedAt: '2026-07-12T00:00:00.000Z',
      closedAt: '2026-07-12T00:01:00.000Z',
    },
    entryGate: {
      scopeType: 'task',
      scopeId: 'task-a',
      stage: 'development',
      allowed: false,
      approvedReviewRoundIds: [],
      blockers: [{ code: 'STAGE_REVIEW_BASIS_STALE', message: '任务拆分批准已失效' }],
    },
    evidenceGate: {
      scopeType: 'task',
      scopeId: 'task-a',
      stage: 'development',
      allowed: false,
      checks: [{ code: 'current_changeset_present', passed: false }],
      blockers: [{
        code: 'current_changeset_present',
        message: '开发任务必须提交当前变更集',
        details: {
          tasks: [{ taskId: 'task-a', taskSeq: 41, missingConditions: ['has_valid_changeset'] }],
          issues: [{
            issueId: 'issue-a', issueSeq: 9, status: 'open', severity: 'medium', maxSeverity: 'critical',
          }],
          conflicts: [{ conflictId: 'conflict-a', areaType: 'api', areaIdentifier: 'POST:/payments' }],
        },
      }],
    },
  };
}

describe('WorkflowStageReviewPanel', () => {
  it('separates a historical approval from the current invalid gate conclusion', () => {
    const markup = renderToStaticMarkup(
      <WorkflowStageReviewPanel scopeType="task" stage="development" data={response()} />,
    );

    expect(markup).toContain('data-review-scope="task"');
    expect(markup).toContain('阶段对抗评审 · 代码编写');
    expect(markup).toContain('data-review-validity="stale"');
    expect(markup).toContain('批准已失效');
    expect(markup).toContain('历史结论：已批准，不作为当前阶段门禁依据');
    expect(markup).toContain('前序批准轮次已变化');
    expect(markup).toContain('前序门禁未满足');
    expect(markup).toContain('当前事实证据未满足');
    expect(markup).toContain('TASK-41：has_valid_changeset');
    expect(markup).toContain('ISS-9：open，严重度 medium，历史最高 critical');
    expect(markup).toContain('冲突 conflict：api:POST:/payments');
  });

  it('renders one open Task round with independent decisions and a required rejection comment', () => {
    const data = response();
    data.stage = 'verification';
    data.entryGate.stage = 'verification';
    data.evidenceGate.stage = 'verification';
    data.review = {
      ...data.review,
      rounds: 2,
      latestRound: 2,
      latestStatus: 'open',
      effectiveStatus: 'open',
      isCurrent: true,
      invalidReason: null,
      revisionNumber: 2,
      closedAt: null,
    };
    data.entryGate = { ...data.entryGate, allowed: true, blockers: [] };
    data.evidenceGate = { ...data.evidenceGate, allowed: true, blockers: [] };
    const openRound: ReviewRound = {
      id: 'round-open',
      projectId: 'project-a',
      targetType: 'task',
      targetId: 'task-a',
      targetStage: 'verification',
      revisionId: 'revision-a',
      revisionNumber: 2,
      roundNumber: 2,
      status: 'open',
      submittedAt: '2026-07-12T00:00:00.000Z',
      closedAt: null,
    };

    const markup = renderToStaticMarkup(
      <WorkflowStageReviewPanel
        scopeType="task"
        stage="verification"
        data={data}
        openRound={openRound}
        onApprove={() => undefined}
        onRequestChanges={() => undefined}
      />,
    );

    expect(markup).toContain('阶段对抗评审 · 测试');
    expect(markup).toContain('data-testid="workflow-stage-review-approve"');
    expect(markup).toContain('data-testid="workflow-stage-review-reject"');
    expect(markup).toContain('aria-label="评审打回意见"');
    expect(markup).toContain('data-testid="workflow-stage-review-confirm-reject"');
    expect(markup).toContain('评审轮次 #2');
    expect(markup).not.toContain('workflow-stage-review-submit');
  });

  it('offers the first Requirement design submission only when both gates are satisfied', () => {
    const data = response();
    data.scopeType = 'requirement';
    data.scopeId = 'requirement-a';
    data.stage = 'design';
    data.review = {
      ...data.review,
      rounds: 0,
      latestRound: null,
      latestStatus: null,
      effectiveStatus: null,
      isCurrent: false,
      invalidReason: null,
      revisionId: null,
      revisionNumber: null,
      evidenceHash: null,
      contentHash: null,
      basisReviewRoundIds: [],
      submittedAt: null,
      closedAt: null,
    };
    data.entryGate = {
      ...data.entryGate,
      scopeType: 'requirement',
      scopeId: 'requirement-a',
      stage: 'design',
      allowed: true,
      blockers: [],
    };
    data.evidenceGate = {
      ...data.evidenceGate,
      scopeType: 'requirement',
      scopeId: 'requirement-a',
      stage: 'design',
      allowed: true,
      blockers: [],
    };

    const markup = renderToStaticMarkup(
      <WorkflowStageReviewPanel
        scopeType="requirement"
        stage="design"
        data={data}
        onSubmitReview={() => undefined}
      />,
    );

    expect(markup).toContain('阶段对抗评审 · 需求设计');
    expect(markup).toContain('data-testid="workflow-stage-review-submit"');
    expect(markup).not.toContain('disabled=""');
  });

  it('blocks submission on missing evidence and never resubmits a current approval', () => {
    const blocked = response();
    blocked.review = {
      ...blocked.review,
      rounds: 0,
      latestRound: null,
      latestStatus: null,
      effectiveStatus: null,
      isCurrent: false,
      invalidReason: null,
    };
    blocked.entryGate = { ...blocked.entryGate, allowed: true, blockers: [] };
    const blockedMarkup = renderToStaticMarkup(
      <WorkflowStageReviewPanel
        scopeType="task"
        stage="development"
        data={blocked}
        onSubmitReview={() => undefined}
      />,
    );
    expect(blockedMarkup).toContain('data-testid="workflow-stage-review-submit"');
    expect(blockedMarkup).toContain('disabled=""');
    expect(blockedMarkup).toContain('title="当前事实证据未满足"');

    const approved = response();
    approved.review = {
      ...approved.review,
      effectiveStatus: 'approved',
      isCurrent: true,
      invalidReason: null,
    };
    approved.entryGate = { ...approved.entryGate, allowed: true, blockers: [] };
    approved.evidenceGate = { ...approved.evidenceGate, allowed: true, blockers: [] };
    const approvedMarkup = renderToStaticMarkup(
      <WorkflowStageReviewPanel
        scopeType="task"
        stage="development"
        data={approved}
        onSubmitReview={() => undefined}
      />,
    );
    expect(approvedMarkup).toContain('当前阶段评审已生效');
    expect(approvedMarkup).toContain('审核通过');
    expect(approvedMarkup).not.toContain('workflow-stage-review-submit');
    expect(approvedMarkup).not.toContain('workflow-stage-review-approve');
  });

  it('requires a completion summary when the original node is resubmitted after rejection', () => {
    const rejected = response();
    rejected.review = {
      ...rejected.review,
      latestStatus: 'changes_requested',
      effectiveStatus: 'changes_requested',
      isCurrent: false,
      invalidReason: null,
    };
    rejected.entryGate = { ...rejected.entryGate, allowed: true, blockers: [] };
    rejected.evidenceGate = { ...rejected.evidenceGate, allowed: true, blockers: [] };

    const markup = renderToStaticMarkup(
      <WorkflowStageReviewPanel
        scopeType="task"
        stage="development"
        data={rejected}
        onSubmitReview={() => undefined}
      />,
    );

    expect(markup).toContain('aria-label="整改完成说明"');
    expect(markup).toContain('data-testid="workflow-stage-remediation-summary"');
    expect(markup).toContain('data-testid="workflow-stage-review-submit"');
    expect(markup).toContain('disabled=""');
    expect(markup).toContain('提交下一轮评审');
    expect(markup).toContain('审核不通过');
  });

  it('keeps raw Task execution states out of the workflow drawer header lifecycle', () => {
    const approved = response().review;
    approved.effectiveStatus = 'approved';
    approved.isCurrent = true;
    approved.invalidReason = null;

    expect(workflowDrawerReviewState(approved, 'done')).toBe('approved');
    expect(workflowDrawerReviewState(undefined, 'ready')).toBe('available');
    expect(workflowDrawerReviewState({
      ...approved,
      latestStatus: 'changes_requested',
      effectiveStatus: 'changes_requested',
      isCurrent: false,
    }, 'in_progress')).toBe('changes_requested');
  });

  it('requires a new Requirement revision before resubmitting rejected analysis', () => {
    const rejected = response();
    rejected.scopeType = 'requirement';
    rejected.scopeId = 'requirement-a';
    rejected.stage = 'analysis';
    rejected.review = {
      ...rejected.review,
      latestStatus: 'changes_requested',
      effectiveStatus: 'changes_requested',
      isCurrent: false,
      invalidReason: null,
      revisionNumber: 4,
    };
    rejected.entryGate = {
      ...rejected.entryGate,
      scopeType: 'requirement',
      scopeId: 'requirement-a',
      stage: 'analysis',
      allowed: true,
      blockers: [],
    };
    rejected.evidenceGate = {
      ...rejected.evidenceGate,
      scopeType: 'requirement',
      scopeId: 'requirement-a',
      stage: 'analysis',
      allowed: true,
      blockers: [],
    };

    const unchanged = renderToStaticMarkup(
      <WorkflowStageReviewPanel
        scopeType="requirement"
        stage="analysis"
        data={rejected}
        currentVersion={4}
        onEditAnalysis={() => undefined}
        onSubmitReview={() => undefined}
      />,
    );
    expect(unchanged).toContain('data-testid="analysis-revision-required"');
    expect(unchanged).toContain('编辑需求分析');
    expect(unchanged).not.toContain('workflow-stage-review-submit');
    expect(unchanged).not.toContain('整改完成说明');

    const revised = renderToStaticMarkup(
      <WorkflowStageReviewPanel
        scopeType="requirement"
        stage="analysis"
        data={rejected}
        currentVersion={5}
        onSubmitReview={() => undefined}
      />,
    );
    expect(revised).not.toContain('analysis-revision-required');
    expect(revised).toContain('data-testid="workflow-stage-review-submit"');
    expect(revised).not.toContain('整改完成说明');
  });
});
