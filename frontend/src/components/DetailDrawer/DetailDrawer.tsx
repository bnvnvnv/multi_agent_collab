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
  FeatureReviewStage,
  FeatureStageReviewSummaryResponse,
  Issue,
  IssueEvidenceRef,
  ListResponse,
  Review,
  ReviewRound,
  Task,
  TestRun,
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
  featureReviewStageLabel,
  stageReviewActionMode,
  stageReviewPresentation,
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
  /** synthetic 阶段节点对应的真实 Feature 子资源。 */
  featureId?: string;
  reviewStage?: FeatureReviewStage;
  /** 需求根节点内折叠的逐功能点方案 Gate。 */
  designGates?: CanvasDesignGateSummary[];
  /** 从功能点工作项列表进入时默认打开完整证据链。 */
  initialTaskTab?: DrawerTaskTab;
  onClose: () => void;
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

export function FeatureStageReviewPanel({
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
  onSubmitReview,
  onApprove,
  onRequestChanges,
}: {
  stage: FeatureReviewStage;
  data?: FeatureStageReviewSummaryResponse;
  loading?: boolean;
  error?: Error | null;
  onRetry?: () => void;
  openRound?: ReviewRound;
  openRoundLoading?: boolean;
  openRoundError?: Error | null;
  onRetryOpenRound?: () => void;
  actionPending?: boolean;
  onSubmitReview?: () => void;
  onApprove?: () => void;
  onRequestChanges?: (comments: string) => void;
}) {
  const label = featureReviewStageLabel(stage) ?? stage;
  const presentation = stageReviewPresentation(data?.review);
  const review = data?.review;
  const actionMode = stageReviewActionMode(review);
  const [rejecting, setRejecting] = useState(false);
  const [comments, setComments] = useState('');

  useEffect(() => {
    setRejecting(false);
    setComments('');
  }, [review?.latestRound, review?.effectiveStatus]);
  return (
    <section className="drawer__section stage-review" data-review-validity={presentation.validity}>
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
              ? <StatusBadge status={presentation.status} />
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
          <div className="drawer__summary" data-testid="feature-stage-evidence-gate">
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
          {actionMode === 'submit' && onSubmitReview && (
            <div className="drawer__actions-form">
              <div className="drawer__actions-row">
                <button
                  type="button"
                  className="btn btn--sm btn--primary"
                  data-testid="feature-stage-review-submit"
                  aria-label="提交阶段评审"
                  disabled={actionPending || !data.entryGate.allowed || !data.evidenceGate.allowed}
                  title={
                    !data.entryGate.allowed
                      ? '前序门禁未满足'
                      : !data.evidenceGate.allowed
                        ? '当前事实证据未满足'
                        : undefined
                  }
                  onClick={onSubmitReview}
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
                        data-testid="feature-stage-review-approve"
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
                        data-testid="feature-stage-review-reject"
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
                          data-testid="feature-stage-review-comments"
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
                          data-testid="feature-stage-review-confirm-reject"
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

/* ---------------------- 需求方案 Gate / 功能点工作项 ---------------------- */

export function designGateDrawerTarget(gate: CanvasDesignGateSummary): DrawerTarget {
  return {
    entityType: 'feature',
    entityId: gate.featureId,
    featureId: gate.featureId,
    reviewStage: 'design',
    label: gate.featureTitle,
    status: gate.status,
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

export function requirementDesignGatesFromCanvas(
  canvas: CanvasData | undefined,
  requirementId: string,
): CanvasDesignGateSummary[] | undefined {
  return canvas?.nodes.find((node) => (
    api.normalizeEntityType(node.entityType) === 'requirement'
    && node.entityId === requirementId
  ))?.workflow?.designGates;
}

export function RequirementDesignGateList({
  gates,
  onOpenFeature,
}: {
  gates: CanvasDesignGateSummary[];
  onOpenFeature: (gate: CanvasDesignGateSummary) => void;
}) {
  if (gates.length === 0) return null;
  return (
    <section className="drawer__section" data-testid="requirement-design-gates">
      <h4>功能点方案 Gate（{gates.length}）</h4>
      <ul className="drawer__related-list">
        {gates.map((gate) => {
          const presentation = stageReviewPresentation(gate.review);
          const reviewStatus = presentation.status ?? gate.status ?? 'draft';
          const round = gate.review.latestRound ?? gate.review.rounds;
          const issues = gate.issues ?? [];
          const firstIssueRef = issues[0]
            ? entityRef('issue', issues[0].seq) ?? issues[0].id.slice(0, 8)
            : null;
          const issueRefs = issues.map((issue) => entityRef('issue', issue.seq) ?? issue.id).join('、');
          return (
            <li key={gate.featureId}>
              <button
                type="button"
                className={`drawer__related-item${statusTone(reviewStatus) === 'red' ? ' is-red' : ''}`}
                aria-label={`打开${gate.featureTitle}的方案设计评审`}
                title={`${presentation.title}${issueRefs ? `；关联问题：${issueRefs}` : ''}`}
                onClick={() => onOpenFeature(gate)}
              >
                <RefBadge entityType="feature" seq={gate.featureSeq} />
                <StatusBadge status={reviewStatus} size="small" />
                <span className="drawer__related-title">{gate.featureTitle}</span>
                <span className="drawer__related-time">
                  {round > 0 ? `第 ${round} 轮` : '未发起'} · 文档 {gate.designs} / 契约 {gate.contracts}
                  {firstIssueRef ? ` · 问题 ${issues.length}（${firstIssueRef}${issues.length > 1 ? ' 等' : ''}）` : ''}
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
      <h4>Agent 工作项（已加载 {tasks.length} / 共 {total}）</h4>
      {loading && <div className="drawer__hint">工作项加载中…</div>}
      {error && (
        <div className="drawer__hint">
          工作项加载失败：{error.message}
          {onRetry && <button type="button" className="btn btn--sm" onClick={onRetry}>重试</button>}
        </div>
      )}
      {!loading && !error && tasks.length === 0 && (
        <div className="drawer__hint">该功能点尚无 Agent 工作项</div>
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

/** 打开即需要看证据的状态：红/阻塞类默认落在证据页签（验收：红色对象 ≤2 次点击到失败原因） */
const EVIDENCE_FIRST_STATUSES = new Set(['test_failed', 'review_failed', 'blocked', 'context_stale']);

export default function DetailDrawer({
  entityType,
  entityId,
  fallbackLabel,
  fallbackStatus,
  taskId,
  featureId,
  reviewStage,
  designGates,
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
  const editable = api.isEditableEntity(entityType);
  const documentType = type === 'design' ? 'design_doc' : type;
  const editors = useRealtimeStore((state) =>
    state.documentEditors[`${documentType}:${entityId}`] ?? NO_EDITORS,
  ).filter((editor) => new Date(editor.expiresAt).getTime() > Date.now());
  const otherEditors = editors.filter((editor) => !editor.isMe);

  // 任务三页签（组件按 entityId 作 key 重挂，状态天然按对象隔离）
  const [tab, setTab] = useState<DrawerTab>(initialTaskTab ?? 'overview');
  const tabDefaulted = useRef(Boolean(initialTaskTab));

  useEffect(() => setTab(initialTaskTab ?? 'overview'), [initialTaskTab]);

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

  // 侧栏“详情”和刷新/分享深链没有画布节点 data；仅此时从同一 canvas 投影补齐 Gate。
  // key 与 CanvasWorkspace 的单需求默认窗口一致，命中已有缓存时不会产生第二份状态真源。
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
    enabled: type === 'requirement' && designGates === undefined && !!detail?.projectId,
  });
  const resolvedDesignGates = designGates
    ?? requirementDesignGatesFromCanvas(requirementCanvasQuery.data, entityId);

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
  // review：先查任务评审，未命中再查该任务变更集的评审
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

  const stageReviewQuery = useQuery({
    queryKey: ['feature-stage-review', featureId ?? '', reviewStage ?? ''],
    queryFn: () => api.getFeatureStageReviewSummary(featureId!, reviewStage!),
    enabled: !!featureId && !!reviewStage,
  });
  const stageReviewIsOpen = (
    stageReviewQuery.data?.review.effectiveStatus
    ?? stageReviewQuery.data?.review.latestStatus
  ) === 'open';
  const stageReviewRoundQuery = useQuery({
    queryKey: ['feature-stage-review-round', featureId ?? '', reviewStage ?? ''],
    queryFn: () => api.getCurrentFeatureStageReviewRound(featureId!, reviewStage!),
    enabled: !!featureId && !!reviewStage && stageReviewIsOpen,
    retry: false,
  });

  const stageReviewAction = useMutation({
    mutationFn: async (input: {
      kind: 'submit' | 'approve' | 'request_changes';
      comments?: string;
    }) => {
      if (!featureId || !reviewStage) {
        throw new api.ApiError('FEATURE_STAGE_REQUIRED', '缺少功能点阶段评审目标');
      }
      if (input.kind === 'submit') {
        return api.submitFeatureStageReview(featureId, reviewStage);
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
        queryClient.invalidateQueries({ queryKey: ['feature-stage-review'] }),
        queryClient.invalidateQueries({ queryKey: ['feature-stage-review-round'] }),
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

  // 详情首载后一次性决定默认页签：失败/阻塞态直接落在"证据"（为什么红即刻可见）
  useEffect(() => {
    if (type !== 'task' || tabDefaulted.current || !detail?.status) return;
    tabDefaulted.current = true;
    if (EVIDENCE_FIRST_STATUSES.has(detail.status)) setTab('evidence');
  }, [type, detail?.status]);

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
          <StatusBadge status={status} />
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
      {status && (
        <ActionBar entityType={type} entityId={entityId} status={status} version={detail?.version} />
      )}

      {/* 任务三页签（§5.4）：概览 / 证据 / 历史；编辑态占据全部空间不显示页签 */}
      {type === 'task' && mode === 'view' && (
        <nav className="drawer__tabs" aria-label="Agent 工作项详情页签">
          {([['overview', '概览'], ['evidence', '证据'], ['history', '历史']] as Array<[DrawerTab, string]>).map(([key, label]) => (
            <button
              key={key}
              className={`drawer__tab${tab === key ? ' is-active' : ''}`}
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

      <div className="drawer__body">
        {type === 'requirement' && resolvedDesignGates && (
          <RequirementDesignGateList
            gates={resolvedDesignGates}
            onOpenFeature={(gate) => openDrawer(designGateDrawerTarget(gate))}
          />
        )}
        {type === 'requirement' && designGates === undefined && detail && requirementCanvasQuery.isLoading && (
          <div className="drawer__hint">功能点方案 Gate 加载中…</div>
        )}
        {type === 'requirement' && designGates === undefined && requirementCanvasQuery.isError && (
          <div className="drawer__hint">
            功能点方案 Gate 加载失败：
            {requirementCanvasQuery.error instanceof Error ? requirementCanvasQuery.error.message : '未知错误'}
            <button type="button" className="btn btn--sm" onClick={() => void requirementCanvasQuery.refetch()}>
              重试
            </button>
          </div>
        )}
        {featureId && reviewStage && (
          <FeatureStageReviewPanel
            stage={reviewStage}
            data={stageReviewQuery.data}
            loading={stageReviewQuery.isLoading}
            error={stageReviewQuery.error instanceof Error ? stageReviewQuery.error : null}
            onRetry={() => void stageReviewQuery.refetch()}
            openRound={stageReviewRoundQuery.data}
            openRoundLoading={stageReviewRoundQuery.isLoading && stageReviewIsOpen}
            openRoundError={stageReviewRoundQuery.error instanceof Error ? stageReviewRoundQuery.error : null}
            onRetryOpenRound={() => void stageReviewRoundQuery.refetch()}
            actionPending={stageReviewAction.isPending}
            onSubmitReview={() => stageReviewAction.mutate({ kind: 'submit' })}
            onApprove={() => stageReviewAction.mutate({ kind: 'approve' })}
            onRequestChanges={(comments) => stageReviewAction.mutate({
              kind: 'request_changes',
              comments,
            })}
          />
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
            {detail && mode === 'view' && (type !== 'task' || tab === 'overview') && (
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
                    <h4>工作项目标</h4>
                    <p>{detail.goal}</p>
                  </section>
                )}
                {detail.completionCriteria && detail.completionCriteria.length > 0 && (
                  <section className="drawer__section">
                    <h4>完成标准</h4>
                    <ul className="drawer__list">
                      {detail.completionCriteria.map((c, i) => <li key={i}>{c}</li>)}
                    </ul>
                  </section>
                )}
                {detail.boundary && Object.keys(detail.boundary).length > 0 && (
                  <section className="drawer__section">
                    <h4>工作项边界</h4>
                    <BoundaryView boundary={detail.boundary} />
                  </section>
                )}
              </>
            )}
            {/* 证据页签（§5.4，D2）：变更集 → CI → 测试 → 评审 → Issue 的交付证据链 */}
            {detail && mode === 'view' && type === 'task' && tab === 'evidence' && (
              <EvidenceChain taskId={entityId} taskStatus={detail.status} />
            )}
            {/* 历史页签：对象时间线（版本快照 diff 走时间线事件） */}
            {detail && mode === 'view' && type === 'task' && tab === 'history' && (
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
              {taskId ? (runsQuery.isLoading ? '测试执行加载中…' : '未找到该测试执行记录') : '缺少关联 Agent 工作项，无法拉取测试执行详情'}
            </div>
          )
        ) : type === 'review' ? (
          review ? <ReviewDetail review={review} /> : (
            <div className="drawer__hint">
              {taskId ? (reviewsQuery.isLoading ? '评审详情加载中…' : '未找到该评审记录') : '缺少关联 Agent 工作项，无法拉取评审详情'}
            </div>
          )
        ) : type === 'changeset' ? (
          changeset ? (
            <>
              <section className="drawer__section">
                <h4>变更集</h4>
                <div className="drawer__kv">
                  <StatusBadge status={changeset.status} />
                  {changeset.reviewStatus && <span className="drawer__meta-item">评审：{statusLabel(changeset.reviewStatus)}</span>}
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
              {taskId ? (changesetsQuery.isLoading ? '变更集加载中…' : '未找到该变更集') : '缺少关联 Agent 工作项，无法拉取变更集详情'}
            </div>
          )
        ) : (
          <div className="drawer__hint">
            该实体类型（{entityLabel(entityType)}）暂未接入详情接口，以下为其相关时间线。
          </div>
        )}

        {/* 版本历史 / 提交记录（非任务类型的通用区块；任务在"历史"页签内呈现） */}
        {type !== 'task' && (
          <section className="drawer__section">
            <h4>版本历史 / 提交记录</h4>
            <TimelinePanel targetType={entityType} targetId={entityId} pageSize={10} />
          </section>
        )}
      </div>
    </aside>
  );
}
