import { useQuery } from '@tanstack/react-query';
import type { KeyboardEvent, ReactNode } from 'react';
import {
  Bot,
  CheckCircle2,
  CircleAlert,
  CircleDashed,
  Clock3,
} from 'lucide-react';
import * as api from '../../api/client';
import type {
  Issue,
  TaskIssueItem,
  WorkItem,
  WorkflowReviewStage,
  WorkflowScopeType,
  WorkflowStageReviewSummaryResponse,
} from '../../api/types';
import { workflowReviewStageForScope, workflowReviewStageLabel } from '../../utils/stageReview';
import { formatRelative } from '../../utils/time';
import { RefBadge } from '../RefBadge';
import StatusBadge from '../StatusBadge/StatusBadge';

export type WorkflowDrawerTab =
  | 'overview'
  | 'work'
  | 'review'
  | 'evidence'
  | 'issues'
  | 'timeline';

export const WORKFLOW_DRAWER_TABS: ReadonlyArray<{
  key: WorkflowDrawerTab;
  label: string;
}> = [
  { key: 'overview', label: '概览' },
  { key: 'work', label: 'Agent 工作项' },
  { key: 'review', label: '对抗评审' },
  { key: 'evidence', label: '证据' },
  { key: 'issues', label: '问题' },
  { key: 'timeline', label: '时间线' },
];

const EVIDENCE_FIRST_STATUSES = new Set([
  'test_failed',
  'review_failed',
  'blocked',
  'context_stale',
]);

export function workflowDrawerTabFromTaskTab(
  tab: 'overview' | 'evidence' | 'history' | undefined,
): WorkflowDrawerTab {
  if (tab === 'evidence') return 'evidence';
  if (tab === 'history') return 'timeline';
  return 'overview';
}

export function shouldDefaultTaskToEvidence(status: string | null | undefined): boolean {
  return EVIDENCE_FIRST_STATUSES.has((status ?? '').toLowerCase());
}

export function WorkflowStageTabs({
  activeTab,
  panelId,
  onSelect,
}: {
  activeTab: WorkflowDrawerTab;
  panelId: string;
  onSelect: (tab: WorkflowDrawerTab) => void;
}) {
  const moveFocus = (
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => {
    let nextIndex: number | null = null;
    if (event.key === 'ArrowRight') nextIndex = (index + 1) % WORKFLOW_DRAWER_TABS.length;
    if (event.key === 'ArrowLeft') {
      nextIndex = (index - 1 + WORKFLOW_DRAWER_TABS.length) % WORKFLOW_DRAWER_TABS.length;
    }
    if (event.key === 'Home') nextIndex = 0;
    if (event.key === 'End') nextIndex = WORKFLOW_DRAWER_TABS.length - 1;
    if (nextIndex === null) return;

    event.preventDefault();
    const parent = event.currentTarget.parentElement;
    const nextTab = WORKFLOW_DRAWER_TABS[nextIndex];
    onSelect(nextTab.key);
    parent?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[nextIndex]?.focus();
  };

  return (
    <nav
      className="drawer__tabs workflow-drawer__tabs"
      role="tablist"
      aria-label="阶段详情页签"
      style={{ overflowX: 'auto', overflowY: 'hidden' }}
    >
      {WORKFLOW_DRAWER_TABS.map((item, index) => (
        <button
          key={item.key}
          id={`${panelId}-tab-${item.key}`}
          type="button"
          className={`drawer__tab workflow-drawer__tab${activeTab === item.key ? ' is-active' : ''}`}
          style={{ flex: '0 0 auto', whiteSpace: 'nowrap' }}
          role="tab"
          aria-controls={panelId}
          aria-selected={activeTab === item.key}
          tabIndex={activeTab === item.key ? 0 : -1}
          onClick={() => onSelect(item.key)}
          onKeyDown={(event) => moveFocus(event, index)}
        >
          {item.label}
        </button>
      ))}
    </nav>
  );
}

export function WorkflowStageTabContent({
  activeTab,
  panels,
}: {
  activeTab: WorkflowDrawerTab;
  panels: Record<WorkflowDrawerTab, ReactNode>;
}) {
  return <>{panels[activeTab]}</>;
}

const ASSIGNMENT_STAGE: Readonly<Record<string, WorkflowReviewStage>> = {
  requirement_analysis: 'analysis',
  requirement_design: 'design',
  requirement_split: 'split',
  task_development: 'development',
  task_verification: 'verification',
  task_acceptance: 'acceptance',
};

export function workflowStageOfDrawerWorkItem(
  item: WorkItem,
): WorkflowReviewStage | undefined {
  const explicit = workflowReviewStageForScope(item.ref.type, item.extra?.targetStage);
  if (explicit) return explicit;

  const assignmentStage = item.extra?.assignmentKind
    ? ASSIGNMENT_STAGE[item.extra.assignmentKind]
    : undefined;
  const fromAssignment = workflowReviewStageForScope(item.ref.type, assignmentStage);
  if (fromAssignment) return fromAssignment;

  if (item.workType === 'review') {
    return item.ref.type === 'requirement' && item.extra?.targetStage == null
      ? 'analysis'
      : undefined;
  }

  const workTypeStage = item.workType === 'analysis' ? 'analysis'
    : item.workType === 'design' ? 'design'
      : item.workType === 'split' ? 'split'
        : item.workType === 'dev' ? 'development'
          : item.workType === 'test' ? 'verification'
            : item.workType === 'acceptance' ? 'acceptance'
              : undefined;
  return workflowReviewStageForScope(item.ref.type, workTypeStage);
}

export function filterWorkflowStageWorkItems(
  items: WorkItem[],
  scopeType: WorkflowScopeType,
  scopeId: string,
  stage: WorkflowReviewStage,
): WorkItem[] {
  return items.filter((item) => (
    item.ref.type === scopeType
    && item.ref.id === scopeId
    && workflowStageOfDrawerWorkItem(item) === stage
  ));
}

const WORK_TYPE_LABELS: Readonly<Record<WorkItem['workType'], string>> = {
  analysis: '需求分析',
  design: '需求设计',
  dev: '代码编写',
  review: '对抗评审',
  test: '测试执行',
  acceptance: '验收执行',
  split: '任务拆分',
  triage: '问题分诊',
};

const READINESS_LABELS: Readonly<Record<WorkItem['readiness'], string>> = {
  ready: '待领取',
  held: '执行中',
  blocked: '被阻塞',
};

function WorkReadinessIcon({ readiness }: { readiness: WorkItem['readiness'] }) {
  if (readiness === 'ready') return <CircleDashed aria-hidden="true" />;
  if (readiness === 'held') return <Clock3 aria-hidden="true" />;
  return <CircleAlert aria-hidden="true" />;
}

export function workItemBlockerLabels(item: WorkItem): string[] {
  return (item.blockedBy ?? []).map((blocker) => String(
    blocker.title
    ?? blocker.message
    ?? blocker.reason
    ?? blocker.code
    ?? blocker.type
    ?? '存在未完成的前序工作',
  ));
}

export function WorkflowStageWorkItemsView({
  items,
  loading = false,
  error,
  onRetry,
}: {
  items: WorkItem[];
  loading?: boolean;
  error?: Error | null;
  onRetry?: () => void;
}) {
  return (
    <section className="drawer__section workflow-stage-panel" data-testid="workflow-stage-work-items">
      <div className="drawer__section-head workflow-stage-panel__head">
        <div>
          <h4>Agent 工作项</h4>
          {!loading && !error && <span className="num">当前 {items.length} 项</span>}
        </div>
      </div>

      {loading && <div className="drawer__hint workflow-stage-panel__state">Agent 工作项加载中…</div>}
      {error && (
        <div className="drawer__hint workflow-stage-panel__state" role="alert">
          <span>Agent 工作项加载失败：{error.message}</span>
          {onRetry && <button type="button" className="btn btn--sm" onClick={onRetry}>重试</button>}
        </div>
      )}
      {!loading && !error && items.length === 0 && (
        <div className="drawer__hint workflow-stage-panel__state">当前阶段没有待领取或执行中的 Agent 工作项</div>
      )}
      {!loading && !error && items.length > 0 && (
        <ul className="drawer__related-list workflow-work-list">
          {items.map((item) => {
            const blockers = workItemBlockerLabels(item);
            return (
              <li
                key={`${item.workType}:${item.ref.type}:${item.ref.id}:${item.assignmentId ?? item.extra?.reviewRoundId ?? ''}`}
                className="evi-group workflow-work-item"
                data-readiness={item.readiness}
              >
                <div className="workflow-work-item__main">
                  <div className="drawer__kv workflow-work-item__title-row">
                    <strong>{WORK_TYPE_LABELS[item.workType]}</strong>
                    <RefBadge entityType={item.ref.type} seq={item.ref.seq} />
                    <StatusBadge status={item.status} size="small" />
                  </div>
                  <div
                    className="drawer__summary workflow-work-item__title"
                    title={item.title}
                    style={{ overflowWrap: 'anywhere' }}
                  >
                    {item.title}
                  </div>
                </div>
                <div
                  className={`wq-readiness workflow-work-item__readiness${
                    item.readiness === 'ready'
                      ? ' wq-readiness--ok'
                      : item.readiness === 'blocked'
                        ? ' wq-readiness--blocked'
                        : ''
                  }`}
                  style={{ marginTop: 6 }}
                  data-readiness={item.readiness}
                >
                  <WorkReadinessIcon readiness={item.readiness} />
                  <span>{READINESS_LABELS[item.readiness]}</span>
                </div>
                {item.holder && (
                  <div className="wq-holder workflow-work-item__holder">
                    <Bot aria-hidden="true" />
                    <span>{item.holder.isMe ? '我' : item.holder.displayName}</span>
                    {item.holdExpiresAt && <time title={item.holdExpiresAt}>至 {formatRelative(item.holdExpiresAt)}</time>}
                  </div>
                )}
                {blockers.length > 0 && (
                  <ul className="drawer__list wq-readiness--blocked workflow-work-item__blockers">
                    {blockers.map((blocker, index) => <li key={`${blocker}:${index}`}>{blocker}</li>)}
                  </ul>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

export function WorkflowStageWorkItemsPanel({
  projectId,
  scopeType,
  scopeId,
  stage,
}: {
  projectId: string;
  scopeType: WorkflowScopeType;
  scopeId: string;
  stage: WorkflowReviewStage;
}) {
  const query = useQuery({
    queryKey: ['work-queue', projectId],
    queryFn: () => api.getWorkQueue(projectId),
    enabled: Boolean(projectId),
  });
  const items = filterWorkflowStageWorkItems(
    query.data?.items ?? [],
    scopeType,
    scopeId,
    stage,
  );

  return (
    <WorkflowStageWorkItemsView
      items={items}
      loading={query.isLoading}
      error={query.error instanceof Error ? query.error : null}
      onRetry={() => void query.refetch()}
    />
  );
}

const EVIDENCE_CHECK_LABELS: Readonly<Record<string, string>> = {
  immutable_revision_present: '阶段 Revision 已固化',
  features_present: '功能点已产出',
  feature_acceptance_criteria_present: '功能点验收标准完整',
  designs_frozen: '设计文档已冻结',
  contracts_frozen_with_active_baseline: '契约已冻结并存在有效基线',
  tasks_present: '开发任务已产出',
  task_contracts_complete: '任务契约信息完整',
  feature_coverage_complete: '功能点覆盖完整',
  current_changeset_present: '当前 ChangeSet 已提交',
  git_verification_passed: 'Git 证据已核验',
  ci_passed: 'CI 已通过',
  required_tests_present: '必需测试用例已建立',
  required_tests_passed: '必需测试均已通过',
  machine_tests_trusted: '机器测试证据可信',
  completion_gate_passed: '任务完成门禁已满足',
};

export function evidenceCheckLabel(code: string): string {
  return EVIDENCE_CHECK_LABELS[code] ?? code.replaceAll('_', ' ');
}

export function WorkflowStageEvidencePanel({
  stage,
  data,
  loading = false,
  error,
  onRetry,
}: {
  stage: WorkflowReviewStage;
  data?: WorkflowStageReviewSummaryResponse;
  loading?: boolean;
  error?: Error | null;
  onRetry?: () => void;
}) {
  const entryGate = data?.entryGate;
  const evidenceGate = data?.evidenceGate;
  const blockers = [
    ...(entryGate?.blockers ?? []),
    ...(evidenceGate?.blockers ?? []),
  ];
  const allAllowed = entryGate?.allowed === true && evidenceGate?.allowed === true;

  return (
    <section className="drawer__section workflow-stage-panel" data-testid="workflow-stage-evidence">
      <div className="drawer__section-head workflow-stage-panel__head">
        <div>
          <h4>{workflowReviewStageLabel(stage)}证据门禁</h4>
          <span>以前序批准与当前结构化事实为准</span>
        </div>
        {!loading && !error && entryGate && evidenceGate && (
          <StatusBadge
            status={allAllowed ? 'passed' : 'blocked'}
            label={allAllowed ? '证据齐备' : '证据未满足'}
            size="small"
          />
        )}
      </div>

      {loading && <div className="drawer__hint workflow-stage-panel__state">阶段证据加载中…</div>}
      {error && (
        <div className="drawer__hint workflow-stage-panel__state" role="alert">
          <span>阶段证据加载失败：{error.message}</span>
          {onRetry && <button type="button" className="btn btn--sm" onClick={onRetry}>重试</button>}
        </div>
      )}
      {!loading && !error && !entryGate && !evidenceGate && (
        <div className="drawer__hint workflow-stage-panel__state">暂无阶段证据门禁数据</div>
      )}
      {!loading && !error && evidenceGate && evidenceGate.checks.length > 0 && (
        <ul className="drawer__related-list workflow-evidence-checks">
          {evidenceGate.checks.map((check) => (
            <li
              key={check.code}
              className={`evi-line ${check.passed ? 'wq-readiness--ok' : 'wq-readiness--blocked'}`}
              data-passed={check.passed}
            >
              {check.passed
                ? <CheckCircle2 aria-hidden="true" />
                : <CircleAlert aria-hidden="true" />}
              <span>{evidenceCheckLabel(check.code)}</span>
            </li>
          ))}
        </ul>
      )}
      {!loading && !error && blockers.length > 0 && (
        <div className="drawer__section workflow-evidence-blockers">
          <h5>当前阻塞</h5>
          <ul className="drawer__list">
            {blockers.map((blocker, index) => (
              <li className="evi-line wq-readiness--blocked" key={`${blocker.code}:${index}`}>
                <CircleAlert aria-hidden="true" />
                <span>{blocker.message}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {!loading && !error && allAllowed && blockers.length === 0 && (
        <div className="done-basis evi-line workflow-stage-panel__success">
          <CheckCircle2 aria-hidden="true" />
          当前阶段的前序批准与事实证据均已满足
        </div>
      )}
    </section>
  );
}

export interface WorkflowStageIssueSummary {
  id: string;
  seq?: number | null;
  title: string;
  description?: string | null;
  severity: string;
  status: string;
  createdAt?: string;
}

export interface WorkflowStageIssueResult {
  items: WorkflowStageIssueSummary[];
  loadedCandidates: number;
  totalCandidates: number;
}

function issueSummary(issue: Issue | TaskIssueItem): WorkflowStageIssueSummary {
  return {
    id: issue.id,
    seq: issue.seq,
    title: issue.title,
    description: issue.description,
    severity: issue.severity,
    status: issue.status,
    createdAt: issue.createdAt,
  };
}

export function issueMatchesWorkflowStage(
  issue: Pick<Issue, 'links'>,
  scopeType: WorkflowScopeType,
  scopeId: string,
  stage: WorkflowReviewStage,
): boolean {
  return (issue.links ?? []).some((link) => (
    link.targetType === scopeType
    && link.targetId === scopeId
    && link.relationType === `stage:${stage}`
  ));
}

export function filterTaskWorkflowStageIssues(
  issues: TaskIssueItem[],
  stage: WorkflowReviewStage,
): WorkflowStageIssueSummary[] {
  return issues
    .filter((issue) => issue.relationType === `stage:${stage}`)
    .map(issueSummary);
}

async function loadRequirementStageIssues(
  projectId: string,
  scopeId: string,
  stage: WorkflowReviewStage,
): Promise<WorkflowStageIssueResult> {
  const candidates = await api.listIssues({ projectId, pageSize: 200 });
  return {
    items: candidates.items
      .filter((issue) => issueMatchesWorkflowStage(issue, 'requirement', scopeId, stage))
      .map(issueSummary),
    loadedCandidates: candidates.items.length,
    totalCandidates: candidates.total,
  };
}

async function loadTaskStageIssues(
  scopeId: string,
  stage: WorkflowReviewStage,
): Promise<WorkflowStageIssueResult> {
  const response = await api.listTaskIssues(scopeId);
  return {
    items: filterTaskWorkflowStageIssues(response.items, stage),
    loadedCandidates: response.items.length,
    totalCandidates: response.items.length,
  };
}

export async function loadWorkflowStageIssues(
  projectId: string,
  scopeType: WorkflowScopeType,
  scopeId: string,
  stage: WorkflowReviewStage,
): Promise<WorkflowStageIssueResult> {
  return scopeType === 'task'
    ? loadTaskStageIssues(scopeId, stage)
    : loadRequirementStageIssues(projectId, scopeId, stage);
}

export function WorkflowStageIssuesView({
  result,
  loading = false,
  error,
  onRetry,
  onOpenIssue,
}: {
  result?: WorkflowStageIssueResult;
  loading?: boolean;
  error?: Error | null;
  onRetry?: () => void;
  onOpenIssue: (issue: WorkflowStageIssueSummary) => void;
}) {
  const items = result?.items ?? [];
  const truncated = Boolean(
    result && result.loadedCandidates < result.totalCandidates,
  );

  return (
    <section className="drawer__section workflow-stage-panel" data-testid="workflow-stage-issues">
      <div className="drawer__section-head workflow-stage-panel__head">
        <div>
          <h4>本阶段问题</h4>
          {!loading && !error && <span className="num">共 {items.length} 项</span>}
        </div>
      </div>

      {loading && <div className="drawer__hint workflow-stage-panel__state">问题加载中…</div>}
      {error && (
        <div className="drawer__hint workflow-stage-panel__state" role="alert">
          <span>问题加载失败：{error.message}</span>
          {onRetry && <button type="button" className="btn btn--sm" onClick={onRetry}>重试</button>}
        </div>
      )}
      {!loading && !error && items.length === 0 && (
        <div className="drawer__hint workflow-stage-panel__state">当前阶段暂无关联问题</div>
      )}
      {!loading && !error && items.length > 0 && (
        <ul className="drawer__related-list workflow-issue-list">
          {items.map((issue) => (
            <li key={issue.id} className="workflow-issue-item" data-severity={issue.severity}>
              <button
                className="drawer__related-item"
                type="button"
                style={{
                  alignItems: 'flex-start',
                  flexDirection: 'column',
                  ...(issue.severity === 'high' || issue.severity === 'critical'
                    ? { borderColor: 'var(--c-red)' }
                    : {}),
                }}
                onClick={() => onOpenIssue(issue)}
              >
                <span className="drawer__kv workflow-issue-item__head">
                  <RefBadge entityType="issue" seq={issue.seq} />
                  <span className="wq-readiness--blocked workflow-issue-item__severity">{issue.severity}</span>
                  <StatusBadge status={issue.status} size="small" />
                </span>
                <strong style={{ overflowWrap: 'anywhere' }}>{issue.title}</strong>
                {issue.description && (
                  <span
                    className="drawer__summary workflow-issue-item__description"
                    style={{ overflowWrap: 'anywhere' }}
                  >
                    {issue.description}
                  </span>
                )}
                {issue.createdAt && <time className="drawer__related-time">{formatRelative(issue.createdAt)}</time>}
              </button>
            </li>
          ))}
        </ul>
      )}
      {!loading && !error && truncated && (
        <div className="drawer__hint workflow-stage-panel__state" role="status">
          已检查最近 {result?.loadedCandidates} / 共 {result?.totalCandidates} 个项目问题；更早记录请前往治理视图。
        </div>
      )}
    </section>
  );
}

export function WorkflowStageIssuesPanel({
  projectId,
  scopeType,
  scopeId,
  stage,
  onOpenIssue,
}: {
  projectId: string;
  scopeType: WorkflowScopeType;
  scopeId: string;
  stage: WorkflowReviewStage;
  onOpenIssue: (issue: WorkflowStageIssueSummary) => void;
}) {
  const query = useQuery({
    queryKey: ['workflow-stage-issues', projectId, scopeType, scopeId, stage],
    queryFn: () => loadWorkflowStageIssues(projectId, scopeType, scopeId, stage),
    enabled: Boolean(projectId),
  });

  return (
    <WorkflowStageIssuesView
      result={query.data}
      loading={query.isLoading}
      error={query.error instanceof Error ? query.error : null}
      onRetry={() => void query.refetch()}
      onOpenIssue={onOpenIssue}
    />
  );
}
