import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type {
  Issue,
  TaskIssueItem,
  WorkItem,
  WorkflowStageReviewSummaryResponse,
} from '../../api/types';
import DetailDrawer from './DetailDrawer';
import {
  filterTaskWorkflowStageIssues,
  filterWorkflowStageWorkItems,
  issueMatchesWorkflowStage,
  shouldDefaultTaskToEvidence,
  WorkflowStageEvidencePanel,
  WorkflowStageTabContent,
  WorkflowStageTabs,
  WorkflowStageWorkItemsView,
  workflowDrawerTabFromTaskTab,
  workflowStageOfDrawerWorkItem,
  WORKFLOW_DRAWER_TABS,
  type WorkflowDrawerTab,
} from './WorkflowStageTabs';

function workItem(input: Partial<WorkItem> & Pick<WorkItem, 'workType'>): WorkItem {
  return {
    ref: { type: 'requirement', id: 'requirement-a', seq: 12 },
    title: '支付需求',
    status: 'available',
    readiness: 'ready',
    claimableByMe: true,
    since: '2026-07-13T00:00:00.000Z',
    ...input,
  };
}

function renderDrawer(
  type: 'requirement' | 'task',
  id: string,
  stage?: 'analysis' | 'development',
): string {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(['entity', type, id], {
    id,
    seq: type === 'task' ? 31 : 9,
    projectId: 'project-a',
    title: type === 'task' ? '实现支付接口' : '支付需求',
    status: 'ready',
    version: 2,
    markdown: '# 内容',
    structuredJson: {},
  });

  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <DetailDrawer
        entityType={type}
        entityId={id}
        workflowStage={stage}
        onClose={vi.fn()}
      />
    </QueryClientProvider>,
  );
}

describe('workflow stage drawer tabs', () => {
  it('defines and renders exactly the fixed six accessible tabs', () => {
    expect(WORKFLOW_DRAWER_TABS.map((item) => item.label)).toEqual([
      '概览',
      'Agent 工作项',
      '对抗评审',
      '证据',
      '问题',
      '时间线',
    ]);

    const markup = renderToStaticMarkup(
      <WorkflowStageTabs
        activeTab="review"
        panelId="stage-panel"
        onSelect={vi.fn()}
      />,
    );
    expect(markup.match(/role="tab"/g)).toHaveLength(6);
    expect(markup).toContain('role="tablist"');
    expect(markup).toContain('id="stage-panel-tab-review"');
    expect(markup).toContain('aria-selected="true"');
    expect(markup).toContain('aria-controls="stage-panel"');
  });

  it('uses the six tabs for both Requirement and Task stages but preserves a non-stage Task', () => {
    const requirement = renderDrawer('requirement', 'requirement-a', 'analysis');
    const task = renderDrawer('task', 'task-a', 'development');
    const legacyTask = renderDrawer('task', 'task-legacy');

    expect(requirement).toContain('aria-label="阶段详情页签"');
    expect(requirement).toContain('Agent 工作项');
    expect(task).toContain('aria-label="阶段详情页签"');
    expect(task).toContain('对抗评审');
    expect(legacyTask).toContain('aria-label="开发任务详情页签"');
    expect(legacyTask).toContain('>历史<');
    expect(legacyTask).not.toContain('Agent 工作项');
  });

  it('renders only the content owned by the selected workflow tab', () => {
    const panels = Object.fromEntries(WORKFLOW_DRAWER_TABS.map(({ key }) => [
      key,
      <span key={key}>{`panel:${key}`}</span>,
    ])) as Record<WorkflowDrawerTab, React.ReactNode>;

    const overview = renderToStaticMarkup(
      <WorkflowStageTabContent activeTab="overview" panels={panels} />,
    );
    const review = renderToStaticMarkup(
      <WorkflowStageTabContent activeTab="review" panels={panels} />,
    );

    expect(overview).toContain('panel:overview');
    expect(overview).not.toContain('panel:review');
    expect(review).toContain('panel:review');
    expect(review).not.toContain('panel:overview');
  });

  it('maps legacy deep links and keeps failed or blocked Task stages evidence-first', () => {
    expect(workflowDrawerTabFromTaskTab('overview')).toBe('overview');
    expect(workflowDrawerTabFromTaskTab('evidence')).toBe('evidence');
    expect(workflowDrawerTabFromTaskTab('history')).toBe('timeline');
    expect(shouldDefaultTaskToEvidence('test_failed')).toBe(true);
    expect(shouldDefaultTaskToEvidence('blocked')).toBe(true);
    expect(shouldDefaultTaskToEvidence('context_stale')).toBe(true);
    expect(shouldDefaultTaskToEvidence('ready')).toBe(false);
  });

  it('keeps the tab strip horizontally scrollable on compact screens', () => {
    const markup = renderToStaticMarkup(
      <WorkflowStageTabs activeTab="overview" panelId="mobile-panel" onSelect={vi.fn()} />,
    );
    expect(markup).toContain('style="overflow-x:auto;overflow-y:hidden"');
    expect(markup).toContain('class="drawer__tab workflow-drawer__tab is-active"');
  });
});

describe('workflow stage work-item scope', () => {
  it('resolves assignment kinds, work types, and the native analysis review with targetStage=null', () => {
    const analysis = workItem({ workType: 'analysis' });
    const analysisReview = workItem({
      workType: 'review',
      extra: { targetStage: null, reviewRoundId: 'round-analysis' },
    });
    const design = workItem({
      workType: 'review',
      extra: { targetStage: 'design', reviewRoundId: 'round-design' },
    });
    const development = workItem({
      workType: 'dev',
      ref: { type: 'task', id: 'task-a', seq: 31 },
      extra: { assignmentKind: 'task_development' },
    });
    const verification = workItem({
      workType: 'test',
      ref: { type: 'task', id: 'task-a', seq: 31 },
    });

    expect(workflowStageOfDrawerWorkItem(analysis)).toBe('analysis');
    expect(workflowStageOfDrawerWorkItem(analysisReview)).toBe('analysis');
    expect(workflowStageOfDrawerWorkItem(design)).toBe('design');
    expect(workflowStageOfDrawerWorkItem(development)).toBe('development');
    expect(workflowStageOfDrawerWorkItem(verification)).toBe('verification');
  });

  it('requires an exact real scope type, scope id, and workflow stage match', () => {
    const expectedExecution = workItem({ workType: 'analysis' });
    const expectedReview = workItem({
      workType: 'review',
      extra: { targetStage: null, reviewRoundId: 'round-analysis' },
    });
    const wrongRequirement = workItem({
      workType: 'analysis',
      ref: { type: 'requirement', id: 'requirement-b', seq: 13 },
    });
    const wrongStage = workItem({
      workType: 'design',
      extra: { assignmentKind: 'requirement_design' },
    });
    const wrongScope = workItem({
      workType: 'dev',
      ref: { type: 'task', id: 'requirement-a', seq: 31 },
    });

    expect(filterWorkflowStageWorkItems([
      expectedExecution,
      expectedReview,
      wrongRequirement,
      wrongStage,
      wrongScope,
    ], 'requirement', 'requirement-a', 'analysis')).toEqual([
      expectedExecution,
      expectedReview,
    ]);
  });

  it('renders loading, errors, readiness, holder and blockers without shifting semantics', () => {
    const held = workItem({
      workType: 'analysis',
      readiness: 'held',
      claimableByMe: false,
      assignmentId: 'assignment-a',
      holder: { displayName: '分析 Agent', agentName: 'analyst', isMe: false },
      holdExpiresAt: '2026-07-14T00:00:00.000Z',
    });
    const blocked = workItem({
      workType: 'review',
      readiness: 'blocked',
      claimableByMe: false,
      extra: { targetStage: null, reviewRoundId: 'round-a' },
      blockedBy: [{ code: 'PRIOR_WORK_ASSIGNMENT_ACTIVE', title: '前序工作仍被占用' }],
    });
    const markup = renderToStaticMarkup(
      <WorkflowStageWorkItemsView items={[held, blocked]} />,
    );
    expect(markup).toContain('当前 2 项');
    expect(markup).toContain('执行中');
    expect(markup).toContain('分析 Agent');
    expect(markup).toContain('被阻塞');
    expect(markup).toContain('前序工作仍被占用');
    expect(markup).toContain('data-readiness="held"');
    expect(markup).toContain('data-readiness="blocked"');

    const loading = renderToStaticMarkup(
      <WorkflowStageWorkItemsView items={[]} loading />,
    );
    expect(loading).toContain('Agent 工作项加载中');

    const failed = renderToStaticMarkup(
      <WorkflowStageWorkItemsView
        items={[]}
        error={new Error('queue unavailable')}
        onRetry={vi.fn()}
      />,
    );
    expect(failed).toContain('queue unavailable');
    expect(failed).toContain('>重试<');
  });
});

describe('workflow stage evidence and issues', () => {
  it('shows structured Requirement evidence checks and blockers in the evidence tab', () => {
    const data: WorkflowStageReviewSummaryResponse = {
      scopeType: 'requirement',
      scopeId: 'requirement-a',
      stage: 'design',
      review: {
        rounds: 0,
        latestReviewRoundId: null,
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
      },
      entryGate: {
        scopeType: 'requirement', scopeId: 'requirement-a', stage: 'design',
        allowed: true, approvedReviewRoundIds: ['round-analysis'], blockers: [],
      },
      evidenceGate: {
        scopeType: 'requirement', scopeId: 'requirement-a', stage: 'design',
        allowed: false,
        checks: [
          { code: 'features_present', passed: true },
          { code: 'designs_frozen', passed: false },
        ],
        blockers: [{ code: 'designs_frozen', message: '仍有设计文档未冻结' }],
      },
    };
    const markup = renderToStaticMarkup(
      <WorkflowStageEvidencePanel stage="design" data={data} />,
    );
    expect(markup).toContain('需求设计证据门禁');
    expect(markup).toContain('功能点已产出');
    expect(markup).toContain('设计文档已冻结');
    expect(markup).toContain('仍有设计文档未冻结');
    expect(markup).toContain('证据未满足');
  });

  it('matches issues only through the exact stage relation', () => {
    const requirementIssue = {
      links: [
        { targetType: 'requirement', targetId: 'requirement-a', relationType: 'stage:design' },
        { targetType: 'task', targetId: 'task-a', relationType: 'stage:development' },
      ],
    } satisfies Pick<Issue, 'links'>;
    expect(issueMatchesWorkflowStage(requirementIssue, 'requirement', 'requirement-a', 'design')).toBe(true);
    expect(issueMatchesWorkflowStage(requirementIssue, 'requirement', 'requirement-a', 'analysis')).toBe(false);
    expect(issueMatchesWorkflowStage(requirementIssue, 'requirement', 'requirement-b', 'design')).toBe(false);

    const taskIssues: TaskIssueItem[] = [
      {
        id: 'issue-dev', seq: 71, title: '开发问题', severity: 'high', status: 'open',
        relationType: 'stage:development',
      },
      {
        id: 'issue-test', seq: 72, title: '测试问题', severity: 'medium', status: 'open',
        relationType: 'stage:verification',
      },
      {
        id: 'issue-legacy', seq: 73, title: '历史问题', severity: 'low', status: 'closed',
        relationType: 'relates_to',
      },
    ];
    expect(filterTaskWorkflowStageIssues(taskIssues, 'development').map((issue) => issue.id))
      .toEqual(['issue-dev']);
  });
});
