import { memo, useContext, useEffect, useRef, useState } from 'react';
import { Handle, Position, type NodeProps } from '@xyflow/react';
import { CircleAlert, ShieldCheck } from 'lucide-react';
import type { CanvasWorkflowPhase, CanvasWorkflowWorker } from '../../api/types';
import {
  aggregatedTone,
  avatarStateFor,
  STATUS_TEXT_COLORS,
  statusLabel,
  statusTone,
  type StatusTone,
} from '../../utils/status';
import {
  stageReviewPresentation,
  workflowStageReviewState,
  workflowStageReviewStateLabel,
  type StageReviewPresentation,
  type WorkflowStageReviewState,
} from '../../utils/stageReview';
import EntityIcon from '../EntityIcon';
import { PrioBadge, RefBadge } from '../RefBadge';
import StatusBadge from '../StatusBadge/StatusBadge';
import { entityRef } from '../../utils/refs';
import OfficeWorkstation, { workerPresentationState } from './OfficeWorkstation';
import { CanvasNodeActivationContext, isCanvasNodeActivationKey } from './canvasActivation';
import { entityLabel, type EntityFlowNode } from './canvasMapping';

const PHASE_STEP: Record<CanvasWorkflowPhase, string> = {
  analysis: '01',
  design: '02',
  split: '03',
  development: '04',
  verification: '05',
  acceptance: '06',
};

/** Main-canvas lifecycle wording is deliberately narrower than generic entity status wording. */
export function workflowStatusLabel(status: string | null | undefined): string {
  const normalized = (status ?? '').toLowerCase();
  if (normalized === 'approved') return workflowStageReviewStateLabel('approved');
  if (normalized === 'changes_requested' || normalized === 'rejected') {
    return workflowStageReviewStateLabel('changes_requested');
  }
  if (normalized === 'pending_review' || normalized === 'open' || normalized === 'submitted_for_review') {
    return workflowStageReviewStateLabel('pending_review');
  }
  return workflowStageReviewStateLabel('available');
}

function borderClass(status: string | undefined): string {
  const s = (status ?? '').toLowerCase();
  if (['test_failed', 'review_failed', 'changes_requested', 'problem', 'failed', 'ci_failed', 'rejected'].includes(s)) {
    return 'st-fail';
  }
  if (s === 'context_stale' || s === 'lease_expired' || s === 'stale_review') return 'st-stale';
  if (s === 'frozen') return 'st-frozen';
  if (s === 'blocked') return 'st-blocked';
  return '';
}

interface WorkflowQualifier {
  status: string;
  label: string;
  title: string;
}

const WORKFLOW_STATUS_QUALIFIERS: Readonly<Record<string, string>> = {
  claimed: '执行：已领取',
  in_progress: '执行：进行中',
  developing: '执行：开发中',
  testing: '执行：测试中',
  verifying: '执行：验证中',
  ci_running: '执行：CI 运行中',
  code_reviewing: '执行：代码编写审核中',
  reviewing: '执行：审核中',
  test_failed: '证据：测试失败',
  review_failed: '证据：评审未通过',
  ci_failed: '证据：CI 失败',
  passed: '证据：已通过',
  blocked: '门禁：被阻塞',
  context_stale: '门禁：上下文过期',
  lease_expired: '执行：租约过期',
};

function workflowQualifier(
  status: string | undefined,
  reviewTruth: StageReviewPresentation,
  workers: CanvasWorkflowWorker[],
): WorkflowQualifier | null {
  if (reviewTruth.validity === 'stale') {
    return { status: 'stale_review', label: '批准已失效', title: reviewTruth.title };
  }
  if (reviewTruth.validity === 'unknown') {
    return { status: 'approval_unknown', label: '批准有效性未知', title: reviewTruth.title };
  }
  const normalized = (status ?? '').toLowerCase();
  const label = WORKFLOW_STATUS_QUALIFIERS[normalized];
  const busyWorkers = workers.filter((worker) => worker.state === 'busy');
  if (busyWorkers.length > 0) {
    const executionLabel = label?.startsWith('执行：')
      ? label
      : busyWorkers.length === 1
        ? '执行：Agent 工作中'
        : `执行：${busyWorkers.length} 位 Agent`;
    return {
      status: 'in_progress',
      label: executionLabel,
      title: `执行中：${busyWorkers.map((worker) => worker.name).join('、')}`,
    };
  }
  return label ? { status: normalized, label, title: label } : null;
}

function workflowVisualTone(
  reviewState: WorkflowStageReviewState,
  evidenceStatus: string,
  aggregatedStatus: string | undefined,
  reviewTruth: StageReviewPresentation,
): StatusTone {
  if (reviewTruth.validity === 'stale') return 'orange';
  if (reviewTruth.validity === 'unknown') return 'gray';
  if (reviewState === 'changes_requested') return 'red';

  const evidenceTone = aggregatedTone(aggregatedStatus, evidenceStatus);
  if (evidenceTone === 'red' || evidenceTone === 'orange') return evidenceTone;
  if (reviewState === 'approved') return 'green';
  if (reviewState === 'pending_review' || evidenceTone === 'yellow') return 'yellow';
  // Passing evidence without a current approval is still available, not completed.
  return 'gray';
}

function ProgressRing({ done, total }: { done: number; total: number }) {
  const r = 7;
  const c = 2 * Math.PI * r;
  const ratio = total > 0 ? done / total : 0;
  return (
    <span className="gnode__progress" title={`功能点完成 ${done}/${total}`}>
      <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
        <circle cx="9" cy="9" r={r} fill="none" stroke="var(--border)" strokeWidth="2.5" />
        <circle
          cx="9"
          cy="9"
          r={r}
          fill="none"
          stroke="var(--c-green)"
          strokeWidth="2.5"
          strokeLinecap="round"
          strokeDasharray={`${c * ratio} ${c}`}
          transform="rotate(-90 9 9)"
        />
      </svg>
      <span className="num">{done}/{total}</span>
    </span>
  );
}

function fallbackWorker(
  phase: CanvasWorkflowPhase | undefined,
  state: CanvasWorkflowWorker['state'],
  assignee?: { agentId: string; name: string } | null,
): CanvasWorkflowWorker {
  if (assignee) return { ...assignee, role: 'dev', state };
  const role: CanvasWorkflowWorker['role'] = phase === 'verification'
    ? 'test'
    : phase === 'acceptance'
      ? 'review'
      : phase === 'design'
        ? 'design'
        : phase === 'analysis' || phase === 'split'
          ? 'analyst'
          : 'dev';
  return { agentId: null, name: '等待 Agent', role, state };
}

export function WorkflowNodeBody({
  data,
  celebrating,
  reviewState: reviewStateProp,
}: {
  data: EntityFlowNode['data'];
  celebrating: boolean;
  reviewState?: WorkflowStageReviewState;
}) {
  const {
    entityType,
    label,
    status,
    phase,
    phaseLabel,
    review,
    metrics = [],
    workers = [],
    issues = [],
    assignee,
    seq,
  } = data;
  const derivedState = celebrating ? 'celebrate' : avatarStateFor(status);
  const allOfficeWorkers = (workers.length > 0
    ? workers
    : [fallbackWorker(phase, derivedState, assignee)]);
  const officeWorkers = allOfficeWorkers
    .slice(0, 3)
    .map((worker) => ({ ...worker, state: workerPresentationState(worker.state, celebrating) }));
  const hiddenWorkerCount = Math.max(0, allOfficeWorkers.length - officeWorkers.length);
  const reviewStatus = review?.latestStatus ?? null;
  const reviewTruth = stageReviewPresentation(review);
  const reviewState = reviewStateProp ?? workflowStageReviewState(review, status);
  const qualifier = workflowQualifier(status, reviewTruth, workers);
  const baseReviewTitle = reviewStatus && reviewTruth.validity !== 'current'
    ? `历史结论：${statusLabel(reviewStatus)}。${reviewTruth.title}`
    : reviewTruth.title;
  const reviewTitle = baseReviewTitle;
  const issueTitle = issues
    .map((issue) => entityRef('issue', issue.seq) ?? issue.id)
    .join('、');

  return (
    <>
      <div className="gnode__head gnode__head--workflow">
        <span className="gnode__phase-step num">{phase ? PHASE_STEP[phase] : '--'}</span>
        <EntityIcon entityType={entityType} />
        <span className="gnode__phase-label">{phaseLabel ?? entityLabel(entityType)}</span>
        <span className="gnode__spacer" />
        <StatusBadge status={reviewState} label={workflowStageReviewStateLabel(reviewState)} size="small" />
      </div>

      <div className="gnode__title-row">
        {seq != null && (
          <RefBadge
            entityType={phase === 'analysis' || phase === 'design' || phase === 'split' ? 'requirement' : 'task'}
            seq={seq}
          />
        )}
        <div className="gnode__title gnode__title--workflow" title={label}>{label}</div>
      </div>

      <div
        className="gnode__review"
        data-review-validity={reviewTruth.validity}
        title={reviewTitle}
      >
        <ShieldCheck aria-hidden="true" />
        <span className="gnode__review-label">
          {review && review.rounds > 0 ? `对抗评审 ${review.rounds} 轮` : '对抗评审待发起'}
        </span>
        {review?.latestRound != null && <span className="num">第 {review.latestRound} 轮</span>}
        {qualifier && (
          <span
            className="gnode__review-status"
            data-tone={statusTone(qualifier.status)}
            title={qualifier.title}
            style={{ color: STATUS_TEXT_COLORS[statusTone(qualifier.status)] }}
          >
            {qualifier.label}
          </span>
        )}
        {issues.length > 0 && (
          <span className="gnode__issue-count" title={issueTitle}>
            <CircleAlert aria-hidden="true" />
            <span className="num">{issues.length}</span>
          </span>
        )}
      </div>

      <div className="gnode__metrics" aria-label="阶段关键计数">
        {metrics.slice(0, 3).map((metric) => (
          <span className="gnode__metric" key={metric.key} title={metric.label}>
            <strong className="num">
              {metric.value}{metric.total != null ? `/${metric.total}` : ''}
            </strong>
            <span>{metric.label}</span>
          </span>
        ))}
      </div>

      <div
        className="gnode__office"
        data-worker-count={officeWorkers.length}
        data-worker-total={allOfficeWorkers.length}
        aria-label={`当前阶段共 ${allOfficeWorkers.length} 个 Agent 工位`}
      >
        {officeWorkers.map((worker, index) => (
          <OfficeWorkstation
            key={`${worker.agentId ?? worker.name}:${index}`}
            worker={worker}
            state={worker.state}
            celebrating={celebrating}
          />
        ))}
        {hiddenWorkerCount > 0 && (
          <span
            className="gnode__office-overflow num"
            title={`另有 ${hiddenWorkerCount} 个 Agent：${allOfficeWorkers.slice(3).map((worker) => worker.name).join('、')}`}
            aria-label={`另有 ${hiddenWorkerCount} 个 Agent 工位`}
          >
            +{hiddenWorkerCount}
          </span>
        )}
      </div>
    </>
  );
}

function LegacyNodeBody({ data }: { data: EntityFlowNode['data'] }) {
  const { entityType, label, status, seq, priority, issues = [], progress } = data;
  const type = (entityType ?? '').toLowerCase();
  return (
    <>
      <div className="gnode__head">
        <EntityIcon entityType={entityType} />
        {seq != null
          ? <RefBadge entityType={type} seq={seq} />
          : <span className="gnode__type">{entityLabel(entityType)}</span>}
        <span className="gnode__spacer" />
        {type === 'requirement' && progress && progress.total > 0 && (
          <ProgressRing done={progress.done} total={progress.total} />
        )}
        {type === 'feature' && progress && (
          <span className="gnode__progress num" title="开发任务完成数">{progress.done}/{progress.total} 开发任务</span>
        )}
      </div>
      <div className="gnode__title" title={label}>{label}</div>
      <div className="gnode__foot">
        <StatusBadge status={status} size="small" />
        {priority && type !== 'feature' && <PrioBadge priority={priority} />}
        {issues.length > 0 && (
          <span className="gnode__issues" title="未了结的关联问题">
            {issues.slice(0, 2).map((issue) => (
              <span key={issue.id} className="gnode__issue-ref">
                {entityRef('issue', issue.seq) ?? 'ISS'}
              </span>
            ))}
          </span>
        )}
      </div>
    </>
  );
}

function NodeCardInner({ id, data, selected }: NodeProps<EntityFlowNode>) {
  const { entityType, entityId, label, status, pulse, branchRelated } = data;
  const activateNode = useContext(CanvasNodeActivationContext);
  const nodeReview = data.review ?? data.workflow?.review;
  const reviewTruth = stageReviewPresentation(nodeReview);
  const reviewState = workflowStageReviewState(nodeReview, status);
  const [celebrating, setCelebrating] = useState(false);
  const [doneFlash, setDoneFlash] = useState(false);
  const prevReviewStateRef = useRef(reviewState);

  useEffect(() => {
    const prev = prevReviewStateRef.current;
    prevReviewStateRef.current = reviewState;
    if (prev !== 'approved' && reviewState === 'approved') {
      setCelebrating(true);
      setDoneFlash(true);
      const t1 = window.setTimeout(() => setCelebrating(false), 2000);
      const t2 = window.setTimeout(() => setDoneFlash(false), 1300);
      return () => {
        window.clearTimeout(t1);
        window.clearTimeout(t2);
      };
    }
    setCelebrating(false);
    setDoneFlash(false);
  }, [reviewState]);

  const type = (entityType ?? '').toLowerCase();
  const isWorkflow = Boolean(data.workflow || data.phase || type.endsWith('_phase'));
  const tier = isWorkflow ? 'workflow' : type === 'requirement' || type === 'feature' || type === 'task' ? type : 'generic';
  const aggTone = isWorkflow
    ? workflowVisualTone(reviewState, status, data.aggregatedStatus, reviewTruth)
    : aggregatedTone(data.aggregatedStatus, status);
  const borderStatus = reviewState === 'changes_requested'
    ? 'changes_requested'
    : reviewTruth.validity === 'stale' || reviewTruth.validity === 'unknown'
      ? 'stale_review'
      : status;
  const classes = [
    'gnode',
    `gnode--${tier}`,
    borderClass(borderStatus),
    pulse ? 'is-pulse' : '',
    doneFlash ? 'is-done-flash' : '',
    selected || branchRelated ? 'is-selected' : '',
  ].filter(Boolean).join(' ');

  return (
    <div
      className={classes}
      data-testid={`canvas-node-${entityType}-${entityId}`}
      data-phase={data.phase}
      data-review-state={isWorkflow ? reviewState : undefined}
      data-evidence-status={isWorkflow ? status : undefined}
      tabIndex={0}
      role="button"
      aria-label={`${data.phaseLabel ?? entityLabel(entityType)}：${label}`}
      title={isWorkflow
        ? `${data.phaseLabel ?? entityLabel(entityType)}：${label}；审核状态：${workflowStageReviewStateLabel(reviewState)}`
        : undefined}
      onKeyDown={(event) => {
        if (isCanvasNodeActivationKey(event.key)) {
          event.preventDefault();
          event.stopPropagation();
          activateNode?.({ id, data }, 'view');
        }
      }}
    >
      <span className="gnode__bar" data-tone={aggTone} aria-hidden="true" />
      <Handle type="target" position={Position.Left} className="node-handle" isConnectable={false} />
      {isWorkflow
        ? <WorkflowNodeBody data={data} celebrating={celebrating} reviewState={reviewState} />
        : <LegacyNodeBody data={data} />}
      <Handle type="source" position={Position.Right} className="node-handle" isConnectable={false} />
    </div>
  );
}

const NodeCard = memo(NodeCardInner);
export default NodeCard;
