import { memo, useContext, useEffect, useRef, useState } from 'react';
import { Handle, Position, type NodeProps } from '@xyflow/react';
import { CircleAlert, ShieldCheck } from 'lucide-react';
import type { CanvasWorkflowPhase, CanvasWorkflowWorker } from '../../api/types';
import { aggregatedTone, avatarStateFor, STATUS_TEXT_COLORS, statusLabel, statusTone } from '../../utils/status';
import { stageReviewPresentation } from '../../utils/stageReview';
import EntityIcon from '../EntityIcon';
import { PrioBadge, RefBadge } from '../RefBadge';
import StatusBadge from '../StatusBadge/StatusBadge';
import { entityRef } from '../../utils/refs';
import OfficeWorkstation, { workerPresentationState } from './OfficeWorkstation';
import { CanvasNodeActivationContext, isCanvasNodeActivationKey } from './canvasActivation';
import { entityLabel, type EntityFlowNode } from './canvasMapping';

const PHASE_STEP: Record<CanvasWorkflowPhase, string> = {
  requirement: '01',
  feature: '02',
  development: '03',
  verification: '04',
  acceptance: '05',
};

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
      : phase === 'requirement' || phase === 'feature'
          ? 'analyst'
          : 'dev';
  return { agentId: null, name: '等待 Agent', role, state };
}

export function WorkflowNodeBody({
  data,
  celebrating,
}: {
  data: EntityFlowNode['data'];
  celebrating: boolean;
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
  } = data;
  const derivedState = celebrating ? 'celebrate' : avatarStateFor(status);
  const officeWorkers = (workers.length > 0
    ? workers
    : [fallbackWorker(phase, derivedState, assignee)])
    .slice(0, 3)
    .map((worker) => ({ ...worker, state: workerPresentationState(worker.state, celebrating) }));
  const reviewStatus = review?.latestStatus ?? null;
  const designGates = data.workflow?.designGates ?? [];
  const approvedDesignGates = designGates.filter((gate) => (
    gate.review.effectiveStatus === 'approved' && gate.review.isCurrent === true
  )).length;
  const designReviewTruth = data.workflow?.designReview
    ? stageReviewPresentation(data.workflow.designReview)
    : null;
  const designReviewTone = statusTone(designReviewTruth?.status);
  const reviewTruth = phase === 'requirement'
    ? { status: reviewStatus, validity: 'current' as const, title: '需求当前评审结论' }
    : stageReviewPresentation(review);
  const reviewTone = statusTone(reviewTruth.status);
  const displayStatus = reviewTruth.validity === 'stale' || reviewTruth.validity === 'unknown'
    ? reviewTruth.status
    : status;
  const baseReviewTitle = reviewStatus && reviewTruth.validity !== 'current'
    ? `历史结论：${statusLabel(reviewStatus)}。${reviewTruth.title}`
    : reviewTruth.title;
  const reviewTitle = phase === 'requirement' && designGates.length > 0
    ? `${baseReviewTitle}；方案评审通过 ${approvedDesignGates}/${designGates.length}`
    : baseReviewTitle;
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
        <StatusBadge status={displayStatus} size="small" />
      </div>

      <div className="gnode__title gnode__title--workflow" title={label}>{label}</div>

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
        {reviewTruth.status && (
          <span className="gnode__review-status" data-tone={reviewTone}>{statusLabel(reviewTruth.status)}</span>
        )}
        {phase === 'requirement' && designGates.length > 0 && (
          <span
            className="gnode__gate"
            style={{
              flex: 'none',
              marginLeft: 'auto',
              color: STATUS_TEXT_COLORS[approvedDesignGates === designGates.length ? 'green' : 'gray'],
              fontWeight: 650,
            }}
          >
            方案 <span className="num">{approvedDesignGates}/{designGates.length}</span>
          </span>
        )}
        {phase === 'development' && designReviewTruth && (
          <span
            className="gnode__gate"
            style={{ flex: 'none', marginLeft: 'auto', color: STATUS_TEXT_COLORS[designReviewTone], fontWeight: 650 }}
            title={`前置方案 Gate：${designReviewTruth.title}`}
          >
            方案 {statusLabel(designReviewTruth.status)}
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
        aria-label={`当前阶段共 ${officeWorkers.length} 个 Agent 工位`}
      >
        {officeWorkers.map((worker, index) => (
          <OfficeWorkstation
            key={`${worker.agentId ?? worker.name}:${index}`}
            worker={worker}
            state={worker.state}
            celebrating={celebrating}
          />
        ))}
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
          <span className="gnode__progress num" title="Agent 工作项完成数">{progress.done}/{progress.total} 工作项</span>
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
  const [celebrating, setCelebrating] = useState(false);
  const [doneFlash, setDoneFlash] = useState(false);
  const prevStatusRef = useRef(status);

  useEffect(() => {
    const prev = prevStatusRef.current;
    prevStatusRef.current = status;
    if (prev !== status && statusTone(status) === 'green' && statusTone(prev) !== 'green') {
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
  }, [status]);

  const type = (entityType ?? '').toLowerCase();
  const isWorkflow = Boolean(data.workflow || data.phase || type.endsWith('_phase'));
  const tier = isWorkflow ? 'workflow' : type === 'requirement' || type === 'feature' || type === 'task' ? type : 'generic';
  const nodeReview = data.review ?? data.workflow?.review;
  const reviewTruth = data.phase === 'requirement'
    ? { status: nodeReview?.latestStatus ?? null, validity: 'current' as const, title: '需求当前评审结论' }
    : stageReviewPresentation(nodeReview);
  const aggTone = reviewTruth.validity === 'stale'
    ? 'orange'
    : reviewTruth.validity === 'unknown'
      ? 'gray'
      : aggregatedTone(data.aggregatedStatus, status);
  const displayStatus = reviewTruth.validity === 'stale' || reviewTruth.validity === 'unknown'
    ? reviewTruth.status ?? status
    : status;
  const classes = [
    'gnode',
    `gnode--${tier}`,
    borderClass(displayStatus),
    pulse ? 'is-pulse' : '',
    doneFlash ? 'is-done-flash' : '',
    selected || branchRelated ? 'is-selected' : '',
  ].filter(Boolean).join(' ');

  return (
    <div
      className={classes}
      data-testid={`canvas-node-${entityType}-${entityId}`}
      data-phase={data.phase}
      tabIndex={0}
      role="button"
      aria-label={`${data.phaseLabel ?? entityLabel(entityType)}：${label}`}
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
        ? <WorkflowNodeBody data={data} celebrating={celebrating} />
        : <LegacyNodeBody data={data} />}
      <Handle type="source" position={Position.Right} className="node-handle" isConnectable={false} />
    </div>
  );
}

const NodeCard = memo(NodeCardInner);
export default NodeCard;
