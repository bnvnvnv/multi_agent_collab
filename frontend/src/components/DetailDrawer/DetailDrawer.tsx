/**
 * 详情抽屉：按 entityType + entityId 拉取详情，渲染完整 Markdown（react-markdown）；
 * 支持进入编辑态（画布双击直达）；底部为"版本历史/提交记录"区块。
 * "为什么红"链路（P0-8）：
 * - test_run：结果 + 失败原因/复现命令 + logs（经 GET /tasks/{taskId}/test-runs 取单条）；
 * - review：结论 + 意见（经 GET /reviews?targetType&targetId 取单条）；
 * - issue：severity / 描述 / reproduceCommand / 解决记录（GET /issues/{id}）；
 * - changeset：分支 / 变更文件 / CI 与评审状态（经 GET /tasks/{taskId}/changesets 取单条）；
 * - 任务抽屉附"关联问题 / 最近测试 / 最近评审"三个区块，红色项置顶、点击切换抽屉目标。
 * 键盘（P1）：Esc 关闭；打开时焦点落在关闭按钮。
 */
import { useEffect, useRef, useState } from 'react';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import Markdown from 'react-markdown';
import { CircleCheck, CircleSlash, X } from 'lucide-react';
import * as api from '../../api/client';
import type {
  CanvasData,
  CanvasDesignGateSummary,
  Feature,
  Issue,
  IssueEvidenceRef,
  ListResponse,
  Review,
  ReviewRound,
  Task,
  TestRun,
  WorkflowReviewStage,
  WorkflowScopeType,
  WorkflowStageSubmissionEvidence,
  WorkflowStageReviewSummaryResponse,
} from '../../api/types';
import { useFocusContainment } from '../../hooks/useFocusContainment';
import {
  useCanvasStore,
  type DrawerMode,
  type DrawerTarget,
  type DrawerTaskTab,
} from '../../state/canvas';
import { useRealtimeStore, type DocumentEditorPresence } from '../../state/realtime';
import { toast, toastApiError } from '../../state/ui';
import { statusLabel, statusTone } from '../../utils/status';
import { entityRef } from '../../utils/refs';
import {
  stageReviewActionMode,
  stageReviewPresentation,
  workflowStageReviewState,
  workflowStageReviewStateLabel,
  workflowReviewStageForScope,
  workflowReviewStageLabel,
} from '../../utils/stageReview';
import { formatRelative } from '../../utils/time';
import { entityLabel } from '../Canvas/canvasMapping';
import { DEFAULT_CANVAS_NODE_LIMIT } from '../Canvas/canvasWindow';
import EntityIcon from '../EntityIcon';
import { PrioBadge, RefBadge } from '../RefBadge';
import StatusBadge from '../StatusBadge/StatusBadge';
import TimelinePanel from '../Timeline/TimelinePanel';
import ActionBar from './ActionBar';
import EvidenceChain from './EvidenceChain';
import MarkdownEditor from './MarkdownEditor';
import {
  shouldDefaultTaskToEvidence,
  WorkflowStageEvidencePanel,
  WorkflowStageIssuesPanel,
  WorkflowStageTabContent,
  WorkflowStageTabs,
  WorkflowStageWorkItemsPanel,
  workflowDrawerTabFromTaskTab,
  type WorkflowDrawerTab,
} from './WorkflowStageTabs';

const NO_EDITORS: DocumentEditorPresence[] = [];

export interface DetailDrawerProps {
  entityType: string;
  entityId: string;
  /** 画布节点双击时传 'edit' 直接进入编辑态 */
  initialMode?: DrawerMode;
  /** 无详情接口实体的兜底展示信息（来自画布节点数据） */
  fallbackLabel?: string;
  fallbackStatus?: string;
  /** 关联任务 id（test_run/review/changeset 经任务列表接口取单条） */
  taskId?: string;
  /** Requirement/Task 六阶段评审上下文。 */
  workflowStage?: WorkflowReviewStage;
  /** 需求设计阶段的功能点、设计文档和契约产物摘要。 */
  designArtifacts?: CanvasDesignGateSummary[];
  /** 从功能点工作项列表进入时默认打开完整证据链。 */
  initialTaskTab?: DrawerTaskTab;
  onClose: () => void;
}

export function workflowDrawerReviewState(
  review: WorkflowStageReviewSummaryResponse['review'] | undefined,
  underlyingStatus: string | null | undefined,
) {
  return workflowStageReviewState(review, underlyingStatus);
}

/** 状态行说明（P0-7 定位声明） */
const STATUS_TOOLTIP = '状态主要由协作 Agent 通过 API 推进，界面提供人工干预入口';

/* ------------------------- 交付链路对象详情区块 ------------------------- */

function TestRunDetail({ run }: { run: TestRun }) {
  return (
    <>
      <section className="drawer__section">
        <h4>执行结果</h4>
        <div className="drawer__kv">
          <StatusBadge status={run.status} />
          {run.environment && <span className="drawer__meta-item">环境：{run.environment}</span>}
          {run.executedAt && <span className="drawer__meta-item">执行于 {formatRelative(run.executedAt)}</span>}
        </div>
        {run.actualResult && <p className="drawer__summary">实际结果：{run.actualResult}</p>}
      </section>
      {run.failureReason && (
        <section className="drawer__section">
          <h4>失败原因</h4>
          <pre className="drawer__code drawer__code--danger">{run.failureReason}</pre>
        </section>
      )}
      {run.reproduceCommand && (
        <section className="drawer__section">
          <h4>复现命令</h4>
          <pre className="drawer__code">{run.reproduceCommand}</pre>
        </section>
      )}
      {run.logs && (
        <section className="drawer__section">
          <h4>执行日志</h4>
          <pre className="drawer__code drawer__code--logs">{run.logs}</pre>
        </section>
      )}
    </>
  );
}

function ReviewDetail({ review }: { review: Review }) {
  return (
    <section className="drawer__section">
      <h4>评审结论</h4>
      <div className="drawer__kv">
        <StatusBadge status={review.status} />
        {review.targetVersion != null && <span className="drawer__meta-item">目标版本 v{review.targetVersion}</span>}
        {review.createdAt && <span className="drawer__meta-item">{formatRelative(review.createdAt)}</span>}
      </div>
      {review.comments ? (
        <div className="markdown-body"><Markdown>{review.comments}</Markdown></div>
      ) : (
        <p className="drawer__summary">（无评审意见）</p>
      )}
    </section>
  );
}

export function evidenceBlockerDetails(blocker: { details?: Record<string, unknown> }): string[] {
  const details = blocker.details;
  if (!details) return [];
  const tasks = Array.isArray(details.tasks) ? details.tasks : [];
  const issues = Array.isArray(details.issues) ? details.issues : [];
  const conflicts = Array.isArray(details.conflicts) ? details.conflicts : [];
  return [
    ...tasks.map((value) => {
      const item = value as Record<string, unknown>;
      const ref = entityRef('task', typeof item.taskSeq === 'number' ? item.taskSeq : null)
        ?? String(item.taskId ?? '').slice(0, 8);
      const missing = Array.isArray(item.missingConditions) ? item.missingConditions.join(', ') : '';
      return `${ref}${missing ? `：${missing}` : ''}`;
    }),
    ...issues.map((value) => {
      const item = value as Record<string, unknown>;
      const ref = entityRef('issue', typeof item.issueSeq === 'number' ? item.issueSeq : null)
        ?? String(item.issueId ?? '').slice(0, 8);
      const severity = String(item.severity ?? 'unknown');
      const maxSeverity = String(item.maxSeverity ?? severity);
      return `${ref}：${String(item.status ?? 'unknown')}，严重度 ${severity}，历史最高 ${maxSeverity}`;
    }),
    ...conflicts.map((value) => {
      const item = value as Record<string, unknown>;
      const area = [item.areaType, item.areaIdentifier].filter(Boolean).join(':');
      return `冲突 ${String(item.conflictId ?? '').slice(0, 8)}${area ? `：${area}` : ''}`;
    }),
  ];
}

export function WorkflowStageReviewPanel({
  scopeType,
  stage,
  data,
  loading = false,
  error,
  onRetry,
  openRound,
  openRoundLoading = false,
  openRoundError,
  onRetryOpenRound,
  actionPending = false,
  currentVersion,
  onEditAnalysis,
  onSubmitReview,
  onApprove,
  onRequestChanges,
}: {
  scopeType: WorkflowScopeType;
  stage: WorkflowReviewStage;
  data?: WorkflowStageReviewSummaryResponse;
  loading?: boolean;
  error?: Error | null;
  onRetry?: () => void;
  openRound?: ReviewRound;
  openRoundLoading?: boolean;
  openRoundError?: Error | null;
  onRetryOpenRound?: () => void;
  actionPending?: boolean;
  currentVersion?: number;
  onEditAnalysis?: () => void;
  onSubmitReview?: (evidence: WorkflowStageSubmissionEvidence) => void;
  onApprove?: () => void;
  onRequestChanges?: (comments: string) => void;
}) {
  const label = workflowReviewStageLabel(stage);
  const presentation = stageReviewPresentation(data?.review);
  const review = data?.review;
  const reviewState = workflowStageReviewState(review);
  const actionMode = stageReviewActionMode(review);
  const [rejecting, setRejecting] = useState(false);
  const [comments, setComments] = useState('');
  const [completionSummary, setCompletionSummary] = useState('');
  const isResubmission = actionMode === 'submit' && (review?.rounds ?? 0) > 0;
  const analysisRevisionUpdated = stage === 'analysis'
    && currentVersion != null
    && review?.revisionNumber != null
    && currentVersion > review.revisionNumber;
  const analysisMustBeEdited = isResubmission && stage === 'analysis' && !analysisRevisionUpdated;
  const remediationSummaryRequired = isResubmission && stage !== 'analysis';

  useEffect(() => {
    setRejecting(false);
    setComments('');
    setCompletionSummary('');
  }, [review?.latestRound, review?.effectiveStatus]);
  return (
    <section
      className="drawer__section stage-review"
      data-review-validity={presentation.validity}
      data-review-scope={scopeType}
    >
      <div className="drawer__section-head">
        <h4>阶段对抗评审 · {label}</h4>
        {review && <span className="drawer__meta-item num">共 {review.rounds} 轮</span>}
      </div>
      {loading && <div className="drawer__hint">阶段评审有效性加载中…</div>}
      {error && (
        <div className="drawer__hint">
          阶段评审有效性加载失败：{error.message}
          {onRetry && <button className="btn btn--sm" onClick={onRetry}>重试</button>}
        </div>
      )}
      {!loading && !error && review && (
        <>
          <div className="drawer__kv">
            {presentation.status
              ? <StatusBadge status={reviewState} label={workflowStageReviewStateLabel(reviewState)} />
              : <span className="drawer__meta-item">尚未提交评审</span>}
            {review.latestRound != null && <span className="drawer__meta-item num">最新第 {review.latestRound} 轮</span>}
            {review.revisionNumber != null && <span className="drawer__meta-item num">Revision v{review.revisionNumber}</span>}
          </div>
          {(presentation.validity === 'stale' || presentation.validity === 'unknown') && (
            <div className="drawer__actions-hint">
              <div><strong>{presentation.title}</strong></div>
              {review.latestStatus && (
                <div>历史结论：{statusLabel(review.latestStatus)}，不作为当前阶段门禁依据</div>
              )}
              {review.invalidReason?.code && <div><code>{review.invalidReason.code}</code></div>}
            </div>
          )}
          {presentation.validity === 'current' && presentation.status && (
            <p className="drawer__summary">{presentation.title}</p>
          )}
          <div className="drawer__summary">
            <strong>{data.entryGate.allowed ? '前序门禁已满足' : '前序门禁未满足'}</strong>
            {!data.entryGate.allowed && data.entryGate.blockers.length > 0 && (
              <ul className="drawer__list">
                {data.entryGate.blockers.map((blocker, index) => (
                  <li key={`${blocker.code}:${index}`}>
                    {blocker.message} <code>{blocker.code}</code>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div className="drawer__summary" data-testid="workflow-stage-evidence-gate">
            <strong>{data.evidenceGate.allowed ? '当前事实证据已满足' : '当前事实证据未满足'}</strong>
            {!data.evidenceGate.allowed && data.evidenceGate.blockers.length > 0 && (
              <ul className="drawer__list">
                {data.evidenceGate.blockers.map((blocker, index) => (
                  <li key={`${blocker.code}:${index}`}>
                    {blocker.message} <code>{blocker.code}</code>
                    {evidenceBlockerDetails(blocker).map((detail) => (
                      <div key={detail} className="drawer__meta-item">{detail}</div>
                    ))}
                  </li>
                ))}
              </ul>
            )}
          </div>
          {analysisMustBeEdited && (
            <div className="drawer__actions-form" data-testid="analysis-revision-required">
              <p className="drawer__actions-hint">
                需求分析被打回或已失效，请先编辑 Requirement 形成新版本，再提交原节点复审。
              </p>
              {onEditAnalysis && (
                <div className="drawer__actions-row">
                  <button type="button" className="btn btn--sm btn--primary" onClick={onEditAnalysis}>
                    编辑需求分析
                  </button>
                </div>
              )}
            </div>
          )}
          {actionMode === 'submit' && onSubmitReview && !analysisMustBeEdited && (
            <div className="drawer__actions-form">
              {remediationSummaryRequired && (
                <label className="drawer__actions-field">
                  <span>整改完成说明</span>
                  <textarea
                    className="input drawer__actions-textarea"
                    data-testid="workflow-stage-remediation-summary"
                    aria-label="整改完成说明"
                    value={completionSummary}
                    disabled={actionPending}
                    maxLength={20_000}
                    onChange={(event) => setCompletionSummary(event.target.value)}
                  />
                </label>
              )}
              <div className="drawer__actions-row">
                <button
                  type="button"
                  className="btn btn--sm btn--primary"
                  data-testid="workflow-stage-review-submit"
                  aria-label="提交阶段评审"
                  disabled={
                    actionPending
                    || !data.entryGate.allowed
                    || !data.evidenceGate.allowed
                    || (remediationSummaryRequired && completionSummary.trim().length === 0)
                  }
                  title={
                    !data.entryGate.allowed
                      ? '前序门禁未满足'
                      : !data.evidenceGate.allowed
                        ? '当前事实证据未满足'
                        : undefined
                  }
                  onClick={() => onSubmitReview(
                    remediationSummaryRequired
                      ? { completionSummary: completionSummary.trim() }
                      : {},
                  )}
                >
                  {review.rounds > 0 ? '提交下一轮评审' : '提交阶段评审'}
                </button>
              </div>
            </div>
          )}
          {actionMode === 'none' && presentation.validity === 'current' && (
            <p className="drawer__actions-hint">当前阶段评审已生效</p>
          )}
          {actionMode === 'review' && (
            <div className="drawer__actions-form">
              {openRoundLoading && <div className="drawer__hint">当前评审轮次加载中…</div>}
              {openRoundError && (
                <div className="drawer__hint">
                  当前评审轮次加载失败：{openRoundError.message}
                  {onRetryOpenRound && (
                    <button type="button" className="btn btn--sm" onClick={onRetryOpenRound}>重试</button>
                  )}
                </div>
              )}
              {openRound && (
                <>
                  <div className="drawer__kv">
                    <span className="drawer__meta-item num">评审轮次 #{openRound.roundNumber}</span>
                    <span className="drawer__meta-item num">Revision v{openRound.revisionNumber}</span>
                  </div>
                  <div className="drawer__actions-row">
                    {onApprove && (
                      <button
                        type="button"
                        className="btn btn--sm btn--primary"
                        data-testid="workflow-stage-review-approve"
                        disabled={actionPending}
                        onClick={onApprove}
                      >
                        通过本轮评审
                      </button>
                    )}
                    {onRequestChanges && (
                      <button
                        type="button"
                        className="btn btn--sm btn--danger"
                        data-testid="workflow-stage-review-reject"
                        aria-expanded={rejecting}
                        disabled={actionPending}
                        onClick={() => setRejecting((value) => !value)}
                      >
                        打回本轮评审
                      </button>
                    )}
                  </div>
                  {onRequestChanges && (
                    <div className="drawer__actions-form" hidden={!rejecting}>
                      <label className="drawer__actions-field">
                        <span>打回意见</span>
                        <textarea
                          className="input drawer__actions-textarea"
                          data-testid="workflow-stage-review-comments"
                          aria-label="评审打回意见"
                          value={comments}
                          disabled={actionPending}
                          maxLength={10_000}
                          onChange={(event) => setComments(event.target.value)}
                        />
                      </label>
                      <div className="drawer__actions-row">
                        <button
                          type="button"
                          className="btn btn--sm btn--danger"
                          data-testid="workflow-stage-review-confirm-reject"
                          disabled={actionPending || comments.trim().length === 0}
                          onClick={() => onRequestChanges(comments.trim())}
                        >
                          确认打回
                        </button>
                        <button
                          type="button"
                          className="btn btn--sm"
                          disabled={actionPending}
                          onClick={() => setRejecting(false)}
                        >
                          取消
                        </button>
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}

const ISSUE_EVIDENCE_LABEL: Record<IssueEvidenceRef['type'], string> = {
  git_verification: 'Git 验证',
  runner_attestation: 'Runner 签名',
  ci_run: 'CI 执行',
  test_run: '测试执行',
  changeset: '变更集',
};

function IssueEvidenceRefs({ refs }: { refs: IssueEvidenceRef[] }) {
  if (refs.length === 0) return null;
  return (
    <ul className="drawer__list">
      {refs.map((ref) => (
        <li key={`${ref.type}:${ref.id}`}>
          {ISSUE_EVIDENCE_LABEL[ref.type]} <code>{ref.id}</code>
        </li>
      ))}
    </ul>
  );
}

function IssueDetail({ issue, onOpenTarget }: { issue: Issue; onOpenTarget: (t: string, id: string) => void }) {
  return (
    <>
      <section className="drawer__section">
        <h4>问题信息</h4>
        <div className="drawer__kv">
          <StatusBadge status={issue.status} />
          <PrioBadge priority={issue.severity} />
          {issue.createdAt && <span className="drawer__meta-item">创建于 {formatRelative(issue.createdAt)}</span>}
        </div>
        {issue.description && <pre className="drawer__code drawer__code--danger">{issue.description}</pre>}
      </section>
      {typeof issue.metadata?.reproduceCommand === 'string' && issue.metadata.reproduceCommand && (
        <section className="drawer__section">
          <h4>复现命令</h4>
          <pre className="drawer__code">{String(issue.metadata.reproduceCommand)}</pre>
        </section>
      )}
      {issue.currentResolution && (
        <section className="drawer__section">
          <h4>当前解决声明</h4>
          <div className="drawer__kv">
            <span className="chip">第 {issue.currentResolution.resolutionNumber} 次</span>
            <span className="chip">{issue.currentResolution.trustStatus === 'trusted' ? '可信' : '历史未验证'}</span>
            <span className="drawer__meta-item">{formatRelative(issue.currentResolution.createdAt)}</span>
          </div>
          <div className="markdown-body"><Markdown>{issue.currentResolution.resolution}</Markdown></div>
          {issue.currentResolution.fixedChangesetId && (
            <p className="drawer__summary">修复 ChangeSet：<code>{issue.currentResolution.fixedChangesetId}</code></p>
          )}
          <IssueEvidenceRefs refs={issue.currentResolution.evidenceRefs ?? []} />
        </section>
      )}
      {!issue.currentResolution && typeof issue.metadata?.resolution === 'string' && issue.metadata.resolution && (
        <section className="drawer__section">
          <h4>历史解决记录</h4>
          <div className="markdown-body"><Markdown>{String(issue.metadata.resolution)}</Markdown></div>
        </section>
      )}
      {issue.verifications && issue.verifications.length > 0 && (
        <section className="drawer__section">
          <h4>独立复验</h4>
          {issue.verifications.map((verification) => (
            <div key={verification.id} className="drawer__evidence-entry">
              <div className="drawer__kv">
                <StatusBadge status={verification.verdict === 'passed' ? 'passed' : 'failed'} />
                <span className="chip">{verification.trustStatus === 'trusted' ? '可信' : '历史未验证'}</span>
                <span className="drawer__meta-item">{formatRelative(verification.createdAt)}</span>
              </div>
              {verification.note && <p className="drawer__summary">{verification.note}</p>}
              <IssueEvidenceRefs refs={verification.evidenceRefs ?? []} />
            </div>
          ))}
        </section>
      )}
      {issue.riskAcceptances && issue.riskAcceptances.length > 0 && (
        <section className="drawer__section">
          <h4>风险接受</h4>
          {issue.riskAcceptances.map((acceptance) => (
            <div key={acceptance.id} className="drawer__evidence-entry">
              <div className="drawer__kv">
                <StatusBadge status={acceptance.verdict} />
                <span className="drawer__meta-item">{formatRelative(acceptance.createdAt)}</span>
              </div>
              <p className="drawer__summary">{acceptance.reason}</p>
            </div>
          ))}
        </section>
      )}
      {issue.links && issue.links.length > 0 && (
        <section className="drawer__section">
          <h4>关联对象</h4>
          <ul className="drawer__list">
            {issue.links.map((l, i) => (
              <li key={i}>
                <button className="drawer__link" onClick={() => onOpenTarget(l.targetType, l.targetId)}>
                  {entityLabel(l.targetType)} {l.targetId.slice(0, 8)}…
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}

/* ------------------------- 任务边界（chips 化渲染） ------------------------- */

/**
 * 边界产品化渲染（UI 设计系统 §5.4）：范围内/范围外双列 chips，原始 JSON 收进折叠。
 * boundary 形状：{ inScope?: string[]; outOfScope?: string[] }（task boundarySchema）。
 */
function BoundaryView({ boundary }: { boundary: Record<string, unknown> }) {
  const toList = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  const inScope = toList(boundary.inScope ?? boundary.in_scope);
  const outOfScope = toList(boundary.outOfScope ?? boundary.out_of_scope);
  const hasStructured = inScope.length > 0 || outOfScope.length > 0;
  return (
    <>
      {hasStructured ? (
        <div className="boundary-grid">
          <div>
            <div className="boundary-col__title"><CircleCheck /> 范围内</div>
            <div className="boundary-chips">
              {inScope.map((s, i) => <span key={i} className="boundary-chip boundary-chip--in">{s}</span>)}
              {inScope.length === 0 && <span className="drawer__meta-item">（未声明）</span>}
            </div>
          </div>
          <div>
            <div className="boundary-col__title"><CircleSlash /> 范围外</div>
            <div className="boundary-chips">
              {outOfScope.map((s, i) => <span key={i} className="boundary-chip boundary-chip--out">{s}</span>)}
              {outOfScope.length === 0 && <span className="drawer__meta-item">（未声明）</span>}
            </div>
          </div>
        </div>
      ) : (
        <pre className="drawer__code">{JSON.stringify(boundary, null, 2)}</pre>
      )}
      {hasStructured && (
        <details className="boundary-raw">
          <summary>查看原始数据</summary>
          <pre className="drawer__code">{JSON.stringify(boundary, null, 2)}</pre>
        </details>
      )}
    </>
  );
}

/* ---------------------- 任务契约 / 需求设计产物 ---------------------- */

export type TaskContractDetail = Task & {
  featureIds?: string[];
  requirementIds?: string[];
};

function stringItems(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0) : [];
}

export function TaskContractFacts({
  task,
  features,
}: {
  task: TaskContractDetail;
  features: Feature[];
}) {
  const featureById = new Map(features.map((feature) => [feature.id, feature]));
  const featureIds = [...new Set(task.featureIds ?? [])];
  const acceptanceCriteria = stringItems(task.completionCriteria);
  const testRequirements = stringItems(task.testRequirements);
  return (
    <div className="task-contract-facts" data-testid={`task-contract-facts-${task.id}`}>
      <section className="drawer__section">
        <h4>覆盖功能点（{featureIds.length}）</h4>
        {featureIds.length > 0 ? (
          <ul className="drawer__list">
            {featureIds.map((featureId) => {
              const feature = featureById.get(featureId);
              return (
                <li key={featureId}>
                  {feature && <RefBadge entityType="feature" seq={feature.seq} />}
                  {' '}{feature?.title ?? featureId}
                </li>
              );
            })}
          </ul>
        ) : <p className="drawer__hint">未声明覆盖功能点</p>}
      </section>
      <section className="drawer__section">
        <h4>验收标准</h4>
        {acceptanceCriteria.length > 0 ? (
          <ul className="drawer__list">
            {acceptanceCriteria.map((criterion, index) => <li key={index}>{criterion}</li>)}
          </ul>
        ) : <p className="drawer__hint">未声明验收标准</p>}
      </section>
      <section className="drawer__section">
        <h4>测试要求</h4>
        {testRequirements.length > 0 ? (
          <ul className="drawer__list">
            {testRequirements.map((requirement, index) => <li key={index}>{requirement}</li>)}
          </ul>
        ) : <p className="drawer__hint">未声明测试要求</p>}
      </section>
    </div>
  );
}

export function RequirementSplitTaskContracts({
  tasks,
  features,
}: {
  tasks: TaskContractDetail[];
  features: Feature[];
}) {
  return (
    <section className="drawer__section" data-testid="requirement-split-task-contracts">
      <h4>任务拆分产物（{tasks.length} 个开发任务）</h4>
      {tasks.length === 0 ? <p className="drawer__hint">尚未拆分开发任务</p> : (
        <ul className="drawer__related-list">
          {tasks.map((task) => (
            <li key={task.id}>
              <article className="drawer__evidence-entry">
                <div className="drawer__section-head">
                  <h4><RefBadge entityType="task" seq={task.seq} /> {task.title}</h4>
                  <StatusBadge status={task.status} size="small" />
                </div>
                <TaskContractFacts task={task} features={features} />
              </article>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function designArtifactDrawerTarget(artifact: CanvasDesignGateSummary): DrawerTarget {
  return {
    entityType: 'feature',
    entityId: artifact.featureId,
    label: artifact.featureTitle,
    status: artifact.status,
  };
}

export function taskEvidenceDrawerTarget(task: Task): DrawerTarget {
  return {
    entityType: 'task',
    entityId: task.id,
    taskId: task.id,
    taskTab: 'evidence',
    label: task.title,
    status: task.status,
  };
}

export const FEATURE_WORK_ITEM_PAGE_SIZE = 100;

async function loadTaskSummaries(
  projectId: string,
  filters: { requirementId?: string; featureId?: string },
): Promise<Task[]> {
  const summaries = new Map<string, Task>();
  let page = 1;
  let total = 0;
  do {
    const response = await api.listTasks(projectId, {
      ...filters,
      page,
      pageSize: FEATURE_WORK_ITEM_PAGE_SIZE,
    });
    total = Math.max(total, response.total);
    for (const task of response.items) summaries.set(task.id, task);
    if (response.items.length === 0 || summaries.size >= total) break;
    page += 1;
  } while (page <= Math.ceil(total / FEATURE_WORK_ITEM_PAGE_SIZE) + 1);

  return [...summaries.values()];
}

async function loadRequirementTaskContracts(
  projectId: string,
  requirementId: string,
): Promise<TaskContractDetail[]> {
  const [directTasks, requirementFeatures] = await Promise.all([
    loadTaskSummaries(projectId, { requirementId }),
    api.listFeatures(projectId, requirementId),
  ]);
  const featureTaskGroups = await Promise.all(
    requirementFeatures.items.map((feature) => loadTaskSummaries(projectId, { featureId: feature.id })),
  );
  const summaries = new Map(
    [...directTasks, ...featureTaskGroups.flat()].map((task) => [task.id, task]),
  );

  return Promise.all([...summaries.keys()].map(async (id) => (
    await api.getTask(id) as TaskContractDetail
  )));
}

export function nextFeatureWorkItemPage(
  lastPage: ListResponse<Task>,
  pages: Array<ListResponse<Task>>,
): number | undefined {
  const returned = mergeFeatureWorkItemPages(pages).length;
  const snapshotTotal = pages[0]?.total ?? lastPage.total;
  if (returned >= snapshotTotal || lastPage.items.length === 0) return undefined;
  return lastPage.page + 1;
}

export function mergeFeatureWorkItemPages(pages: Array<ListResponse<Task>>): Task[] {
  const tasks = new Map<string, Task>();
  for (const page of pages) {
    for (const task of page.items) tasks.set(task.id, task);
  }
  return [...tasks.values()];
}

export function featureWorkItemSnapshotTotal(pages: Array<ListResponse<Task>>, loaded: number): number {
  return Math.max(loaded, pages[0]?.total ?? 0);
}

export function requirementDesignArtifactsFromCanvas(
  canvas: CanvasData | undefined,
  requirementId: string,
): CanvasDesignGateSummary[] | undefined {
  const nodes = canvas?.nodes ?? [];
  const designNode = nodes.find((node) => {
    const target = node.detailTarget ?? node.workflow?.detailTarget;
    const phase = node.phase ?? node.workflow?.phase;
    return phase === 'design'
      && api.normalizeEntityType(target?.entityType ?? '') === 'requirement'
      && target?.entityId === requirementId;
  });
  if (designNode?.workflow?.designGates) return designNode.workflow.designGates;
  return nodes.find((node) => (
    api.normalizeEntityType(node.entityType) === 'requirement'
    && node.entityId === requirementId
  ))?.workflow?.designGates;
}

export function RequirementDesignArtifactList({
  artifacts,
  onOpenFeature,
}: {
  artifacts: CanvasDesignGateSummary[];
  onOpenFeature: (artifact: CanvasDesignGateSummary) => void;
}) {
  if (artifacts.length === 0) return null;
  return (
    <section className="drawer__section" data-testid="requirement-design-artifacts">
      <h4>需求设计产物（{artifacts.length} 个功能点）</h4>
      <ul className="drawer__related-list">
        {artifacts.map((artifact) => {
          const ready = artifact.designs > 0 && artifact.contracts > 0;
          return (
            <li key={artifact.featureId}>
              <button
                type="button"
                className="drawer__related-item"
                aria-label={`打开${artifact.featureTitle}的功能点详情`}
                title={`${artifact.featureTitle}：设计文档 ${artifact.designs}，契约 ${artifact.contracts}`}
                onClick={() => onOpenFeature(artifact)}
              >
                <RefBadge entityType="feature" seq={artifact.featureSeq} />
                <span className="drawer__related-title">{artifact.featureTitle}</span>
                <span className="drawer__related-time">
                  设计文档 {artifact.designs} · 契约 {artifact.contracts} · {ready ? '产物已就绪' : '待补充产物'}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function FeatureWorkItemList({
  tasks,
  total,
  loading,
  error,
  onRetry,
  hasMore,
  loadingMore,
  onLoadMore,
  onOpenTask,
}: {
  tasks: Task[];
  total: number;
  loading?: boolean;
  error?: Error | null;
  onRetry?: () => void;
  hasMore?: boolean;
  loadingMore?: boolean;
  onLoadMore?: () => void;
  onOpenTask: (task: Task) => void;
}) {
  const remaining = Math.max(0, total - tasks.length);
  return (
    <section className="drawer__section" data-testid="feature-work-items">
      <h4>开发任务（已加载 {tasks.length} / 共 {total}）</h4>
      {loading && <div className="drawer__hint">工作项加载中…</div>}
      {error && (
        <div className="drawer__hint">
          工作项加载失败：{error.message}
          {onRetry && <button type="button" className="btn btn--sm" onClick={onRetry}>重试</button>}
        </div>
      )}
      {!loading && !error && tasks.length === 0 && (
        <div className="drawer__hint">该功能点尚无开发任务</div>
      )}
      {tasks.length > 0 && (
        <ul className="drawer__related-list">
          {tasks.map((task) => (
            <li key={task.id}>
              <button
                type="button"
                className={`drawer__related-item${statusTone(task.status) === 'red' ? ' is-red' : ''}`}
                aria-label={`打开${task.title}的完整证据链`}
                onClick={() => onOpenTask(task)}
              >
                <RefBadge entityType="task" seq={task.seq} />
                <StatusBadge status={task.status} size="small" />
                <span className="drawer__related-title">{task.title}</span>
                <span className="drawer__related-time">完整证据链</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {hasMore && onLoadMore && (
        <div className="drawer__hint" aria-live="polite">
          <button
            type="button"
            className="btn btn--sm"
            data-testid="feature-work-items-load-more"
            disabled={loadingMore}
            onClick={onLoadMore}
          >
            {loadingMore ? '加载中…' : `加载更多（剩余 ${remaining}）`}
          </button>
        </div>
      )}
    </section>
  );
}

/* -------------------------------- 主组件 -------------------------------- */

/** 任务抽屉三页签（§5.4）：概览（契约）/ 证据（D2 交付链）/ 历史（时间线） */
type DrawerTab = DrawerTaskTab;

export default function DetailDrawer({
  entityType,
  entityId,
  fallbackLabel,
  fallbackStatus,
  taskId,
  workflowStage,
  designArtifacts,
  initialTaskTab,
  onClose,
}: DetailDrawerProps) {
  const queryClient = useQueryClient();
  const mode = useCanvasStore((s) => s.drawerMode);
  const setMode = useCanvasStore((s) => s.setDrawerMode);
  const setDrawerTaskTab = useCanvasStore((s) => s.setDrawerTaskTab);
  const openDrawer = useCanvasStore((s) => s.openDrawer);
  const drawerRef = useRef<HTMLElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);

  const type = api.normalizeEntityType(entityType);
  const resolvedWorkflowStage = workflowReviewStageForScope(type, workflowStage);
  const editable = api.isEditableEntity(entityType);
  const documentType = type === 'design' ? 'design_doc' : type;
  const editors = useRealtimeStore((state) =>
    state.documentEditors[`${documentType}:${entityId}`] ?? NO_EDITORS,
  ).filter((editor) => new Date(editor.expiresAt).getTime() > Date.now());
  const otherEditors = editors.filter((editor) => !editor.isMe);

  // 任务三页签（组件按 entityId 作 key 重挂，状态天然按对象隔离）
  const [tab, setTab] = useState<DrawerTab>(initialTaskTab ?? 'overview');
  const [workflowTab, setWorkflowTab] = useState<WorkflowDrawerTab>(() => (
    workflowDrawerTabFromTaskTab(initialTaskTab)
  ));
  const tabDefaulted = useRef(Boolean(initialTaskTab));
  const workflowPanelId = `workflow-stage-panel-${entityId}`;

  useEffect(() => {
    setTab(initialTaskTab ?? 'overview');
    setWorkflowTab(workflowDrawerTabFromTaskTab(initialTaskTab));
  }, [initialTaskTab]);

  useFocusContainment({
    active: true,
    containerRef: drawerRef,
    initialFocusRef: closeBtnRef,
    onEscape: onClose,
    trapFocus: false,
  });

  const { data: detail, isLoading, isError, error, refetch } = useQuery({
    queryKey: ['entity', type, entityId],
    queryFn: () => api.getEntityDetail(entityType, entityId),
    enabled: editable,
  });

  const featureTasksQuery = useInfiniteQuery({
    queryKey: ['tasks', detail?.projectId ?? '', 'feature', entityId],
    queryFn: ({ pageParam }) => api.listTasks(detail!.projectId, {
      featureId: entityId,
      page: pageParam,
      pageSize: FEATURE_WORK_ITEM_PAGE_SIZE,
    }),
    initialPageParam: 1,
    getNextPageParam: nextFeatureWorkItemPage,
    enabled: type === 'feature' && !!detail?.projectId,
  });
  const featureTaskPages = featureTasksQuery.data?.pages ?? [];
  const featureTasks = mergeFeatureWorkItemPages(featureTaskPages);
  const featureTaskTotal = featureWorkItemSnapshotTotal(featureTaskPages, featureTasks.length);

  // 侧栏“详情”和刷新/分享深链没有画布节点 data；从同一 canvas 投影补齐需求设计产物摘要。
  // key 与 CanvasWorkspace 的单需求默认窗口一致，命中已有缓存时不会产生第二份状态真源。
  const shouldLoadDesignArtifacts = type === 'requirement'
    && (resolvedWorkflowStage === undefined || resolvedWorkflowStage === 'design');
  const requirementCanvasQuery = useQuery({
    queryKey: [
      'canvas',
      detail?.projectId ?? '',
      entityId,
      DEFAULT_CANVAS_NODE_LIMIT,
      null,
      null,
    ],
    queryFn: ({ signal }) => api.getCanvas(detail!.projectId, entityId, {
      nodeLimit: DEFAULT_CANVAS_NODE_LIMIT,
      signal,
    }),
    enabled: shouldLoadDesignArtifacts && designArtifacts === undefined && !!detail?.projectId,
  });
  const resolvedDesignArtifacts = shouldLoadDesignArtifacts
    ? designArtifacts ?? requirementDesignArtifactsFromCanvas(requirementCanvasQuery.data, entityId)
    : undefined;

  const splitTaskContractsQuery = useQuery({
    queryKey: ['task-contracts', 'requirement', detail?.projectId ?? '', entityId],
    queryFn: () => loadRequirementTaskContracts(detail!.projectId, entityId),
    enabled: type === 'requirement' && resolvedWorkflowStage === 'split' && !!detail?.projectId,
  });
  const currentTaskContract = type === 'task' && detail
    ? detail as unknown as TaskContractDetail
    : undefined;
  const visibleTaskContracts = currentTaskContract
    ? [currentTaskContract]
    : splitTaskContractsQuery.data ?? [];
  const visibleTaskFeatureIds = [...new Set(
    visibleTaskContracts.flatMap((task) => task.featureIds ?? []),
  )].sort();
  const taskContractFeaturesQuery = useQuery({
    queryKey: ['task-contract-features', ...visibleTaskFeatureIds],
    queryFn: () => Promise.all(visibleTaskFeatureIds.map((featureId) => api.getFeature(featureId))),
    enabled: visibleTaskFeatureIds.length > 0,
  });
  const taskContractFeatures = taskContractFeaturesQuery.data ?? [];

  // issue：独立详情接口（含 links）
  const issueQuery = useQuery({
    queryKey: ['issue', entityId],
    queryFn: () => api.getIssue(entityId),
    enabled: type === 'issue',
  });

  // test_run / changeset：经任务列表接口取单条（需关联 taskId）
  const runsQuery = useQuery({
    queryKey: ['task-related', taskId ?? '', 'test-runs'],
    queryFn: () => api.listTestRuns(taskId!),
    enabled: type === 'test_run' && !!taskId,
  });
  const changesetsQuery = useQuery({
    queryKey: ['task-related', taskId ?? '', 'changesets'],
    queryFn: () => api.listChangesets(taskId!),
    enabled: type === 'changeset' && !!taskId,
  });
  // review：先查历史 Task Review，未命中再查该任务变更集的评审
  const reviewsQuery = useQuery({
    queryKey: ['task-related', taskId ?? '', 'review-lookup', entityId],
    queryFn: async () => {
      const taskReviews = await api.listReviews('task', taskId!);
      if (taskReviews.items.some((r) => r.id === entityId)) return taskReviews.items;
      const changesets = await api.listChangesets(taskId!, 5);
      const nested = await Promise.all(changesets.items.map((cs) => api.listReviews('changeset', cs.id)));
      return [...taskReviews.items, ...nested.flatMap((n) => n.items)];
    },
    enabled: type === 'review' && !!taskId,
  });

  const stageReviewTarget: {
    scopeType: WorkflowScopeType; id: string; stage: WorkflowReviewStage;
  } | null = resolvedWorkflowStage && (type === 'requirement' || type === 'task')
    ? { scopeType: type, id: entityId, stage: resolvedWorkflowStage }
    : null;

  const stageReviewQuery = useQuery<WorkflowStageReviewSummaryResponse>({
    queryKey: [
      'stage-review',
      stageReviewTarget?.scopeType ?? '',
      stageReviewTarget?.id ?? '',
      stageReviewTarget?.stage ?? '',
    ],
    queryFn: async () => {
      if (!stageReviewTarget) throw new api.ApiError('STAGE_REVIEW_TARGET_REQUIRED', '缺少阶段评审目标');
      return api.getWorkflowStageReviewSummary(
        stageReviewTarget.scopeType,
        stageReviewTarget.id,
        stageReviewTarget.stage,
      );
    },
    enabled: !!stageReviewTarget,
  });
  const stageReviewIsOpen = (
    stageReviewQuery.data?.review.effectiveStatus
    ?? stageReviewQuery.data?.review.latestStatus
  ) === 'open';
  const stageReviewRoundQuery = useQuery({
    queryKey: [
      'stage-review-round',
      stageReviewTarget?.scopeType ?? '',
      stageReviewTarget?.id ?? '',
      stageReviewTarget?.stage ?? '',
    ],
    queryFn: () => {
      if (!stageReviewTarget) throw new api.ApiError('STAGE_REVIEW_TARGET_REQUIRED', '缺少阶段评审目标');
      return api.getCurrentWorkflowStageReviewRound(
        stageReviewTarget.scopeType,
        stageReviewTarget.id,
        stageReviewTarget.stage,
      );
    },
    enabled: !!stageReviewTarget && stageReviewIsOpen,
    retry: false,
  });

  const stageReviewAction = useMutation({
    mutationFn: async (input: {
      kind: 'submit' | 'approve' | 'request_changes';
      comments?: string;
      evidence?: WorkflowStageSubmissionEvidence;
    }) => {
      if (!stageReviewTarget) {
        throw new api.ApiError('STAGE_REVIEW_TARGET_REQUIRED', '缺少阶段评审目标');
      }
      if (input.kind === 'submit') {
        return api.submitWorkflowStageReview(
          stageReviewTarget.scopeType,
          stageReviewTarget.id,
          stageReviewTarget.stage,
          input.evidence,
        );
      }
      const round = stageReviewRoundQuery.data;
      if (!round) {
        throw new api.ApiError('REVIEW_ROUND_NOT_READY', '当前评审轮次尚未加载完成');
      }
      return api.decideReview(
        round.id,
        input.kind === 'approve' ? 'approved' : 'changes_requested',
        input.comments,
      );
    },
    onSuccess: async (_result, input) => {
      toast(
        input.kind === 'submit'
          ? '阶段评审已提交'
          : input.kind === 'approve'
            ? '本轮评审已通过'
            : '本轮评审已打回',
        'success',
      );
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['stage-review'] }),
        queryClient.invalidateQueries({ queryKey: ['stage-review-round'] }),
        queryClient.invalidateQueries({ queryKey: ['canvas'] }),
        queryClient.invalidateQueries({ queryKey: ['work-queue'] }),
        queryClient.invalidateQueries({ queryKey: ['timeline'] }),
        queryClient.invalidateQueries({ queryKey: ['entity'] }),
        queryClient.invalidateQueries({ queryKey: ['requirements'] }),
        queryClient.invalidateQueries({ queryKey: ['project-stats'] }),
      ]);
    },
    onError: (mutationError) => toastApiError(mutationError),
  });

  const testRun = type === 'test_run' ? runsQuery.data?.items.find((r) => r.id === entityId) : undefined;
  const review = type === 'review' ? reviewsQuery.data?.find((r) => r.id === entityId) : undefined;
  const changeset = type === 'changeset' ? changesetsQuery.data?.items.find((c) => c.id === entityId) : undefined;
  const issue = issueQuery.data;

  const title = detail?.title ?? issue?.title ?? fallbackLabel ?? entityId;
  const status =
    detail?.status ?? issue?.status ?? testRun?.status ?? review?.status ?? changeset?.status ?? fallbackStatus;
  const workflowHeaderState = stageReviewTarget
    ? workflowDrawerReviewState(stageReviewQuery.data?.review, status)
    : null;

  // 详情首载后一次性决定默认页签：失败/阻塞态直接落在"证据"（为什么红即刻可见）
  useEffect(() => {
    if (type !== 'task' || tabDefaulted.current || !detail?.status) return;
    tabDefaulted.current = true;
    if (!shouldDefaultTaskToEvidence(detail.status)) return;
    if (stageReviewTarget) setWorkflowTab('evidence');
    else setTab('evidence');
  }, [type, detail?.status, stageReviewTarget]);

  return (
    <aside
      ref={drawerRef}
      className="drawer"
      role="dialog"
      aria-label="详情抽屉"
      tabIndex={-1}
    >
      <header className="drawer__header">
        <span className="drawer__icon"><EntityIcon entityType={entityType} /></span>
        <div className="drawer__head-main">
          <div className="drawer__type">
            {entityLabel(entityType)}
            <RefBadge entityType={type} seq={detail?.seq ?? issue?.seq} />
          </div>
          <h3 className="drawer__title" title={title}>{title}</h3>
        </div>
        <button ref={closeBtnRef} className="btn btn--sm drawer__close" onClick={onClose} aria-label="关闭抽屉">
          <X />
        </button>
      </header>

      <div className="drawer__meta">
        {/* 状态定位说明 tooltip：状态由 Agent 推进，界面是人工干预入口 */}
        <span title={STATUS_TOOLTIP} className="drawer__status-wrap">
          <StatusBadge
            status={workflowHeaderState ?? status}
            label={workflowHeaderState ? workflowStageReviewStateLabel(workflowHeaderState) : undefined}
          />
          <span className="drawer__status-help" aria-label={STATUS_TOOLTIP}>?</span>
        </span>
        {detail && <span className="drawer__meta-item num" data-testid="document-version">版本 v{detail.version}</span>}
        <PrioBadge priority={detail?.priority} />
        {editors.length > 0 && (
          <span
            className="editor-presence"
            data-testid="document-editors"
            title={editors.map((editor) => editor.displayName).join('、')}
          >
            {otherEditors.length > 0 ? `${otherEditors.length} 位协作者正在编辑` : '正在编辑'}
          </span>
        )}
        {detail?.updatedAt && <span className="drawer__meta-item">更新于 {formatRelative(detail.updatedAt)}</span>}
      </div>

      {/* 合法动作按钮（P0-7）：requirement/design/task/issue */}
      {status && !stageReviewTarget && (
        <ActionBar entityType={type} entityId={entityId} status={status} version={detail?.version} />
      )}

      {stageReviewTarget && mode === 'view' && (
        <WorkflowStageTabs
          activeTab={workflowTab}
          panelId={workflowPanelId}
          onSelect={setWorkflowTab}
        />
      )}

      {/* 非阶段 Task 保留原三页签；阶段节点统一使用上方六页签。 */}
      {type === 'task' && !stageReviewTarget && mode === 'view' && (
        <nav className="drawer__tabs" role="tablist" aria-label="开发任务详情页签">
          {([['overview', '概览'], ['evidence', '证据'], ['history', '历史']] as Array<[DrawerTab, string]>).map(([key, label]) => (
            <button
              key={key}
              type="button"
              className={`drawer__tab${tab === key ? ' is-active' : ''}`}
              role="tab"
              aria-selected={tab === key}
              onClick={() => {
                setTab(key);
                setDrawerTaskTab(key);
              }}
            >
              {label}
            </button>
          ))}
        </nav>
      )}

      <div
        id={stageReviewTarget ? workflowPanelId : undefined}
        className="drawer__body"
        role={stageReviewTarget && mode === 'view' ? 'tabpanel' : undefined}
        aria-labelledby={stageReviewTarget && mode === 'view'
          ? `${workflowPanelId}-tab-${workflowTab}`
          : undefined}
      >
        {mode === 'view'
          && (!stageReviewTarget || workflowTab === 'overview')
          && type === 'requirement'
          && resolvedDesignArtifacts && (
          <RequirementDesignArtifactList
            artifacts={resolvedDesignArtifacts}
            onOpenFeature={(artifact) => openDrawer(designArtifactDrawerTarget(artifact))}
          />
        )}
        {mode === 'view'
          && (!stageReviewTarget || workflowTab === 'overview')
          && shouldLoadDesignArtifacts
          && designArtifacts === undefined
          && detail
          && requirementCanvasQuery.isLoading && (
          <div className="drawer__hint">需求设计产物加载中…</div>
        )}
        {mode === 'view'
          && (!stageReviewTarget || workflowTab === 'overview')
          && shouldLoadDesignArtifacts
          && designArtifacts === undefined
          && requirementCanvasQuery.isError && (
          <div className="drawer__hint">
            需求设计产物加载失败：
            {requirementCanvasQuery.error instanceof Error ? requirementCanvasQuery.error.message : '未知错误'}
            <button type="button" className="btn btn--sm" onClick={() => void requirementCanvasQuery.refetch()}>
              重试
            </button>
          </div>
        )}
        {stageReviewTarget && mode === 'view' && (
          <WorkflowStageTabContent
            activeTab={workflowTab}
            panels={{
              overview: null,
              work: detail?.projectId ? (
                <WorkflowStageWorkItemsPanel
                  projectId={detail.projectId}
                  scopeType={stageReviewTarget.scopeType}
                  scopeId={stageReviewTarget.id}
                  stage={stageReviewTarget.stage}
                />
              ) : null,
              review: (
                <WorkflowStageReviewPanel
                  scopeType={stageReviewTarget.scopeType}
                  stage={stageReviewTarget.stage}
                  data={stageReviewQuery.data}
                  loading={stageReviewQuery.isLoading}
                  error={stageReviewQuery.error instanceof Error ? stageReviewQuery.error : null}
                  onRetry={() => void stageReviewQuery.refetch()}
                  openRound={stageReviewRoundQuery.data}
                  openRoundLoading={stageReviewRoundQuery.isLoading && stageReviewIsOpen}
                  openRoundError={stageReviewRoundQuery.error instanceof Error ? stageReviewRoundQuery.error : null}
                  onRetryOpenRound={() => void stageReviewRoundQuery.refetch()}
                  actionPending={stageReviewAction.isPending}
                  currentVersion={detail?.version}
                  onEditAnalysis={() => setMode('edit')}
                  onSubmitReview={(evidence) => stageReviewAction.mutate({ kind: 'submit', evidence })}
                  onApprove={() => stageReviewAction.mutate({ kind: 'approve' })}
                  onRequestChanges={(comments) => stageReviewAction.mutate({
                    kind: 'request_changes',
                    comments,
                  })}
                />
              ),
              evidence: stageReviewTarget.scopeType === 'requirement' ? (
                <WorkflowStageEvidencePanel
                  stage={stageReviewTarget.stage}
                  data={stageReviewQuery.data}
                  loading={stageReviewQuery.isLoading}
                  error={stageReviewQuery.error instanceof Error ? stageReviewQuery.error : null}
                  onRetry={() => void stageReviewQuery.refetch()}
                />
              ) : detail ? (
                <EvidenceChain taskId={stageReviewTarget.id} taskStatus={detail.status} />
              ) : null,
              issues: detail?.projectId ? (
                <WorkflowStageIssuesPanel
                  projectId={detail.projectId}
                  scopeType={stageReviewTarget.scopeType}
                  scopeId={stageReviewTarget.id}
                  stage={stageReviewTarget.stage}
                  onOpenIssue={(stageIssue) => openDrawer({
                    entityType: 'issue',
                    entityId: stageIssue.id,
                    label: stageIssue.title,
                    status: stageIssue.status,
                    ...(stageReviewTarget.scopeType === 'task'
                      ? { taskId: stageReviewTarget.id }
                      : {}),
                  })}
                />
              ) : null,
              timeline: (
                <section className="drawer__section">
                  <h4>版本历史 / 提交记录</h4>
                  <TimelinePanel
                    projectId={detail?.projectId}
                    targetType={stageReviewTarget.scopeType}
                    targetId={stageReviewTarget.id}
                    pageSize={15}
                  />
                </section>
              ),
            }}
          />
        )}
        {mode === 'view'
          && workflowTab === 'overview'
          && stageReviewTarget?.scopeType === 'requirement'
          && stageReviewTarget.stage === 'split' && (
          <>
            {splitTaskContractsQuery.isLoading && <div className="drawer__hint">任务契约加载中…</div>}
            {splitTaskContractsQuery.isError && (
              <div className="drawer__hint">
                任务契约加载失败：
                {splitTaskContractsQuery.error instanceof Error ? splitTaskContractsQuery.error.message : '未知错误'}
                <button type="button" className="btn btn--sm" onClick={() => void splitTaskContractsQuery.refetch()}>
                  重试
                </button>
              </div>
            )}
            {splitTaskContractsQuery.data && (
              <RequirementSplitTaskContracts
                tasks={splitTaskContractsQuery.data}
                features={taskContractFeatures}
              />
            )}
          </>
        )}
        {type === 'feature' && mode === 'view' && detail && (
          <FeatureWorkItemList
            tasks={featureTasks}
            total={featureTaskTotal}
            loading={featureTasksQuery.isPending}
            error={featureTasksQuery.error instanceof Error ? featureTasksQuery.error : null}
            onRetry={() => void featureTasksQuery.refetch()}
            hasMore={featureTasksQuery.hasNextPage}
            loadingMore={featureTasksQuery.isFetchingNextPage}
            onLoadMore={() => void featureTasksQuery.fetchNextPage()}
            onOpenTask={(task) => openDrawer(taskEvidenceDrawerTarget(task))}
          />
        )}
        {editable ? (
          <>
            {isLoading && <div className="drawer__hint">详情加载中…</div>}
            {isError && (
              <div className="drawer__hint">
                详情加载失败：{error instanceof Error ? error.message : '未知错误'}
                <button className="btn btn--sm" onClick={() => refetch()}>重试</button>
              </div>
            )}
            {/* 不以 version 为 key（R2 P0-6）：编辑期间服务端出新版会触发 refetch，
                若按版本重挂会静默清掉草稿、并让 409 冲突面板永远没机会出场；
                content/version 仅作挂载初始值，版本冲突统一由保存路径处理 */}
            {detail && mode === 'edit' && (
              <MarkdownEditor
                key={entityId}
                entityType={entityType}
                entityId={entityId}
                content={detail.markdown ?? ''}
                version={detail.version}
                onSaved={() => setMode('view')}
                onCancel={() => setMode('view')}
              />
            )}
            {detail && mode === 'view' && (
              stageReviewTarget
                ? workflowTab === 'overview'
                : type !== 'task' || tab === 'overview'
            ) && (
              <>
                <div className="drawer__section-head">
                  <h4>内容</h4>
                  <button className="btn btn--sm" onClick={() => setMode('edit')}>编辑</button>
                </div>
                {detail.summary && <p className="drawer__summary">{detail.summary}</p>}
                {/* 完整 Markdown 只在抽屉内渲染（画布节点只显示摘要） */}
                <div className="markdown-body" data-testid="document-content" onDoubleClick={() => setMode('edit')} title="双击进入编辑">
                  <Markdown>{detail.markdown || '（暂无内容，双击此处开始编辑）'}</Markdown>
                </div>
                {/* 任务专属结构化字段 */}
                {detail.goal && (
                  <section className="drawer__section">
                    <h4>开发任务目标</h4>
                    <p>{detail.goal}</p>
                  </section>
                )}
                {type === 'task' && currentTaskContract && (
                  <TaskContractFacts task={currentTaskContract} features={taskContractFeatures} />
                )}
                {detail.boundary && Object.keys(detail.boundary).length > 0 && (
                  <section className="drawer__section">
                    <h4>开发任务边界</h4>
                    <BoundaryView boundary={detail.boundary} />
                  </section>
                )}
              </>
            )}
            {/* 证据页签（§5.4，D2）：变更集 → CI → 测试 → 评审 → Issue 的交付证据链 */}
            {detail && mode === 'view' && type === 'task' && !stageReviewTarget && tab === 'evidence' && (
              <EvidenceChain taskId={entityId} taskStatus={detail.status} />
            )}
            {/* 历史页签：对象时间线（版本快照 diff 走时间线事件） */}
            {detail && mode === 'view' && type === 'task' && !stageReviewTarget && tab === 'history' && (
              <section className="drawer__section">
                <h4>版本历史 / 提交记录</h4>
                <TimelinePanel targetType={entityType} targetId={entityId} pageSize={15} />
              </section>
            )}
          </>
        ) : type === 'issue' ? (
          <>
            {issueQuery.isLoading && <div className="drawer__hint">问题详情加载中…</div>}
            {issueQuery.isError && (
              <div className="drawer__hint">
                问题详情加载失败：{issueQuery.error instanceof Error ? issueQuery.error.message : '未知错误'}
                <button className="btn btn--sm" onClick={() => issueQuery.refetch()}>重试</button>
              </div>
            )}
            {issue && (
              <IssueDetail
                issue={issue}
                onOpenTarget={(t, id) =>
                  openDrawer({ entityType: t, entityId: id, taskId: t === 'task' ? id : taskId })
                }
              />
            )}
          </>
        ) : type === 'test_run' ? (
          testRun ? <TestRunDetail run={testRun} /> : (
            <div className="drawer__hint">
              {taskId ? (runsQuery.isLoading ? '测试执行加载中…' : '未找到该测试执行记录') : '缺少关联开发任务，无法拉取测试执行详情'}
            </div>
          )
        ) : type === 'review' ? (
          review ? <ReviewDetail review={review} /> : (
            <div className="drawer__hint">
              {taskId ? (reviewsQuery.isLoading ? '评审详情加载中…' : '未找到该评审记录') : '缺少关联开发任务，无法拉取评审详情'}
            </div>
          )
        ) : type === 'changeset' ? (
          changeset ? (
            <>
              <section className="drawer__section">
                <h4>变更集</h4>
                <div className="drawer__kv">
                  <StatusBadge status={changeset.status} />
                  {changeset.reviewStatus && <span className="drawer__meta-item">历史 ChangeSet 评审：{statusLabel(changeset.reviewStatus)}</span>}
                  {changeset.ciStatus && <span className="drawer__meta-item">CI：{statusLabel(changeset.ciStatus)}</span>}
                </div>
                {changeset.branch && <p className="drawer__summary">分支：{changeset.branch}</p>}
                {changeset.diffSummary && <pre className="drawer__code">{changeset.diffSummary}</pre>}
              </section>
              {changeset.changedFiles && changeset.changedFiles.length > 0 && (
                <section className="drawer__section">
                  <h4>变更文件（{changeset.changedFiles.length}）</h4>
                  <pre className="drawer__code">{changeset.changedFiles.join('\n')}</pre>
                </section>
              )}
            </>
          ) : (
            <div className="drawer__hint">
              {taskId ? (changesetsQuery.isLoading ? '变更集加载中…' : '未找到该变更集') : '缺少关联开发任务，无法拉取变更集详情'}
            </div>
          )
        ) : (
          <div className="drawer__hint">
            该实体类型（{entityLabel(entityType)}）暂未接入详情接口，以下为其相关时间线。
          </div>
        )}

        {/* 版本历史 / 提交记录（非任务类型的通用区块；任务在"历史"页签内呈现） */}
        {type !== 'task' && !stageReviewTarget && (
          <section className="drawer__section">
            <h4>版本历史 / 提交记录</h4>
            <TimelinePanel targetType={entityType} targetId={entityId} pageSize={10} />
          </section>
        )}
      </div>
    </aside>
  );
}
