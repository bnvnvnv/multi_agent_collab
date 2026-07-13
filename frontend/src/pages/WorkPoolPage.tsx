/**
 * Agent 工作池（UI 设计系统 §5.3，产品决策 D3 的界面化）：
 * 八工种（分析/设计/开发/评审/测试/验收/拆分/分诊）统一队列——本页就是 GET /agent/work-queue 的可视化，
 * 行级 [领取] 与页级 [领取下一件] 都走 POST /agent/work-queue/claim-next（人与 Agent 同一 API）。
 * 领取成功弹"领取凭据卡"：短编号 + 租约倒计时 + 上下文包引用 + 可复制的工种提示词——
 * 人类给自己的 Agent 派活就是复制这张卡。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { LucideIcon } from 'lucide-react';
import {
  CircleCheck,
  ClipboardList,
  Copy,
  Eye,
  FileCheck,
  FlaskConical,
  Hammer,
  Inbox,
  LogOut,
  PenTool,
  Scissors,
  Stethoscope,
  Zap,
} from 'lucide-react';
import * as api from '../api/client';
import { ApiError } from '../api/client';
import type { ClaimNextResponse, WorkItem, WorkType, WorkflowReviewStage } from '../api/types';
import AgentAvatar from '../components/AgentAvatar/AgentAvatar';
import DetailDrawer from '../components/DetailDrawer/DetailDrawer';
import { PrioBadge, RefBadge } from '../components/RefBadge';
import StatusBadge from '../components/StatusBadge/StatusBadge';
import { useFocusContainment } from '../hooks/useFocusContainment';
import { useCanvasStore, type DrawerTarget } from '../state/canvas';
import { useSessionStore } from '../state/session';
import { toast, toastApiError } from '../state/ui';
import { STATUS_TEXT_COLORS, statusTone } from '../utils/status';
import { formatDateTime, formatRelative } from '../utils/time';
import {
  workflowStageReviewState,
  workflowStageReviewStateLabel,
  type WorkflowStageReviewState,
  workflowReviewStageForScope,
  workflowReviewStageLabel,
} from '../utils/stageReview';

const WORK_TYPE_META: Record<WorkType, { label: string; icon: LucideIcon; claimLabel: string }> = {
  analysis: { label: '需求分析', icon: ClipboardList, claimLabel: '领取分析' },
  design: { label: '需求设计', icon: PenTool, claimLabel: '领取设计' },
  dev: { label: '代码编写', icon: Hammer, claimLabel: '领取开发' },
  review: { label: '评审', icon: Eye, claimLabel: '领取并评审' },
  test: { label: '测试', icon: FlaskConical, claimLabel: '领取' },
  acceptance: { label: '验收', icon: FileCheck, claimLabel: '领取验收' },
  split: { label: '任务拆分', icon: Scissors, claimLabel: '领取拆分' },
  triage: { label: '分诊', icon: Stethoscope, claimLabel: '领取' },
};
const WORK_TYPES: WorkType[] = ['analysis', 'design', 'dev', 'review', 'test', 'acceptance', 'split', 'triage'];

/** 每秒滴答（租约倒计时；页面卸载自动停） */
function useNow(intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(t);
  }, [intervalMs]);
  return now;
}

/** 行内租约剩余：92min / 3h05m / 45s / 已过期 */
function remainText(expiresAt: string | null | undefined, now: number): string {
  if (!expiresAt) return '';
  const ms = new Date(expiresAt).getTime() - now;
  if (ms <= 0) return '已过期';
  const min = Math.floor(ms / 60_000);
  if (min >= 60) return `${Math.floor(min / 60)}h${String(min % 60).padStart(2, '0')}m`;
  if (min >= 1) return `${min}min`;
  return `${Math.floor(ms / 1000)}s`;
}

/** 凭据卡倒计时：HH:MM:SS */
function countdownText(expiresAt: string, now: number): string {
  const ms = Math.max(0, new Date(expiresAt).getTime() - now);
  const s = Math.floor(ms / 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(Math.floor(s / 3600))}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`;
}

const ASSIGNMENT_STAGE: Readonly<Record<string, WorkflowReviewStage>> = {
  requirement_analysis: 'analysis',
  requirement_design: 'design',
  requirement_split: 'split',
  task_development: 'development',
  task_verification: 'verification',
  task_acceptance: 'acceptance',
};

export function workflowStageOfWorkItem(item: WorkItem): WorkflowReviewStage | undefined {
  const explicit = workflowReviewStageForScope(item.ref.type, item.extra?.targetStage);
  if (explicit) return explicit;
  const byAssignment = item.extra?.assignmentKind
    ? ASSIGNMENT_STAGE[item.extra.assignmentKind]
    : undefined;
  const assignmentStage = workflowReviewStageForScope(item.ref.type, byAssignment);
  if (assignmentStage) return assignmentStage;
  if (item.workType === 'review') {
    // Requirement analysis is the native revision review and stores target_stage = NULL.
    return item.ref.type === 'requirement' && item.extra?.targetStage == null ? 'analysis' : undefined;
  }
  const byWorkType = item.workType === 'analysis' ? 'analysis'
    : item.workType === 'design' ? 'design'
      : item.workType === 'split' ? 'split'
        : item.workType === 'dev' ? 'development'
          : item.workType === 'test' ? 'verification'
            : item.workType === 'acceptance' ? 'acceptance'
              : undefined;
  return workflowReviewStageForScope(item.ref.type, byWorkType);
}

/** 工作项 → 真实事实抽屉；Agent 工作类型与产品阶段通过 workflowStage 分离。 */
export function drawerTargetOf(item: WorkItem): DrawerTarget {
  const workflowStage = workflowStageOfWorkItem(item);
  if (workflowStage) {
    return {
      entityType: item.ref.type,
      entityId: item.ref.id,
      ...(item.ref.type === 'task' ? { taskId: item.ref.id } : {}),
      workflowStage,
      label: item.title,
      status: item.status,
    };
  }
  if (item.workType === 'review') {
    return {
      entityType: item.ref.type,
      entityId: item.ref.id,
      taskId: item.task?.id,
      label: item.title,
      status: item.status,
    };
  }
  if (item.workType === 'test') {
    return { entityType: 'task', entityId: item.task?.id ?? item.ref.id, label: item.title, status: item.status };
  }
  const typeOf: Record<string, string> = {
    requirement: 'requirement',
    feature: 'feature',
    design_doc: 'design_doc',
    contract: 'contract',
    task: 'task',
    issue: 'issue',
    changeset: 'changeset',
  };
  return { entityType: typeOf[item.ref.type] ?? item.ref.type, entityId: item.ref.id, label: item.title, status: item.status };
}

export function assignmentActionsOf(item: WorkItem) {
  const manageable = item.readiness === 'held' && item.holder?.isMe === true && Boolean(item.assignmentId);
  return { canComplete: manageable && item.workType !== 'dev', canRelease: manageable && item.workType !== 'dev' };
}

/**
 * WorkItem.status may be a Task/evidence state. The visible lifecycle is always
 * the same strict four-state review model used by the main canvas.
 */
export function workItemDisplayStatus(item: WorkItem): WorkflowStageReviewState {
  const fallbackStatus = item.workType === 'review'
    ? 'pending_review'
    : item.workType === 'triage'
      ? 'available'
      : item.status;
  return workflowStageReviewState({
    latestStatus: item.extra?.reviewStatus,
    effectiveStatus: item.extra?.effectiveStatus,
    isCurrent: item.extra?.isCurrent,
  }, fallbackStatus);
}

export interface WorkItemQualifier {
  status: string;
  label: string;
  title: string;
}

const WORK_ITEM_QUALIFIERS: Readonly<Record<string, string>> = {
  test_failed: '测试证据失败',
  review_failed: '评审证据未通过',
  ci_failed: 'CI 证据失败',
  passed: '证据已通过',
  blocked: '前序门禁阻塞',
  context_stale: '上下文已失效',
  lease_expired: '执行租约已过期',
};

/** Evidence/blocker detail stays visible without becoming a fifth review state. */
export function workItemQualifier(item: WorkItem): WorkItemQualifier | null {
  const effectiveStatus = String(item.extra?.effectiveStatus ?? '').toLowerCase();
  if (effectiveStatus === 'stale') {
    return {
      status: 'context_stale',
      label: '批准已失效',
      title: item.extra?.invalidReason?.message ?? '评审依据已变化，需要重新领取并提交当前版本',
    };
  }
  if (
    (effectiveStatus === 'approved' && item.extra?.isCurrent !== true)
    || item.status === 'approval_unknown'
  ) {
    return {
      status: 'approval_unknown',
      label: '批准有效性未知',
      title: item.extra?.invalidReason?.message ?? '历史批准不能作为当前版本的审核结论',
    };
  }
  if (item.readiness === 'blocked') {
    return {
      status: 'blocked',
      label: `阻塞 ${item.blockedBy?.length ?? 0} 项`,
      title: (item.blockedBy ?? [])
        .map((blocker) => String(blocker.message ?? blocker.reason ?? blocker.code ?? '存在未完成前置工作'))
        .join('；'),
    };
  }
  const evidenceStatus = item.status.toLowerCase();
  const label = WORK_ITEM_QUALIFIERS[evidenceStatus];
  return label ? { status: evidenceStatus, label, title: label } : null;
}

export function workItemExecutionState(item: WorkItem): 'idle' | 'busy' {
  return item.readiness === 'held' ? 'busy' : 'idle';
}

/* ------------------------------ 领取凭据卡 ------------------------------ */

function ClaimCredentialCard({ claim, onClose }: { claim: ClaimNextResponse; onClose: () => void }) {
  const now = useNow(1000);
  const [prompt, setPrompt] = useState(claim.prompt);
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const meta = WORK_TYPE_META[claim.workType];
  const expired = new Date(claim.claim.expiresAt).getTime() <= now;

  useFocusContainment({
    active: true,
    containerRef: dialogRef,
    initialFocusRef: closeRef,
    onEscape: onClose,
  });

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(prompt);
      toast('提示词已复制，交给你的 Agent 即可开工', 'success');
    } catch {
      toast('复制失败，请手动选择文本复制', 'error');
    }
  };

  return (
    <div className="modal-mask" onClick={onClose}>
      <div
        ref={dialogRef}
        className="modal card claim-card"
        role="dialog"
        aria-modal="true"
        aria-label="领取凭据"
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="claim-card__head">
          <span className="claim-card__ok"><CircleCheck /></span>
          <div className="claim-card__head-main">
            <div className="claim-card__kicker">已领取{meta.label}工作</div>
            <div className="claim-card__title">
              <RefBadge entityType={claim.item.ref.type} seq={claim.item.ref.seq} />
              <span title={claim.item.title}>{claim.item.title}</span>
            </div>
          </div>
        </div>

        <div className="claim-card__grid">
          <div className="claim-card__cell">
            <span className="claim-card__k">{claim.claim.kind === 'lease' ? '租约剩余' : '占用剩余'}</span>
            <span className={`claim-card__v num${expired ? ' is-expired' : ''}`}>{countdownText(claim.claim.expiresAt, now)}</span>
            <span className="claim-card__sub" title={formatDateTime(claim.claim.expiresAt)}>
              至 {formatDateTime(claim.claim.expiresAt)}
            </span>
          </div>
          {claim.claim.contextSnapshotId && (
            <div className="claim-card__cell">
              <span className="claim-card__k">上下文包已生成</span>
              <span className="claim-card__v"><code>{claim.claim.contextSnapshotId.slice(0, 8)}</code></span>
              <span className="claim-card__sub">提交变更集时须携带该快照</span>
            </div>
          )}
          {claim.contextRef && (
            <div className="claim-card__cell claim-card__cell--wide">
              <span className="claim-card__k">上下文引用</span>
              <code className="claim-card__code">{claim.contextRef}</code>
            </div>
          )}
        </div>

        <label className="form-label" htmlFor="claim-prompt">
          {meta.label}提示词（可编辑后复制，交给你的 Agent 即可开工）
        </label>
        <textarea
          id="claim-prompt"
          className="input form-textarea claim-card__prompt"
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          spellCheck={false}
        />
        <div className="modal__actions">
          <button ref={closeRef} className="btn" onClick={onClose}>关闭</button>
          <button className="btn btn--primary" onClick={copy}><Copy /> 复制提示词</button>
        </div>
      </div>
    </div>
  );
}

/* -------------------------------- 主页面 -------------------------------- */

export default function WorkPoolPage() {
  const projectId = useSessionStore((s) => s.projectId);
  const selected = useCanvasStore((s) => s.selected);
  const drawerMode = useCanvasStore((s) => s.drawerMode);
  const openDrawer = useCanvasStore((s) => s.openDrawer);
  const closeDrawer = useCanvasStore((s) => s.closeDrawer);
  const queryClient = useQueryClient();
  const now = useNow(1000);

  const [typeFilter, setTypeFilter] = useState<'all' | WorkType>('all');
  const [onlyClaimable, setOnlyClaimable] = useState(false);
  const [credential, setCredential] = useState<ClaimNextResponse | null>(null);

  const queue = useQuery({
    queryKey: ['work-queue', projectId],
    queryFn: () => api.getWorkQueue(projectId!),
    enabled: !!projectId,
    // SSE 会失效重取；这里兜底轮询触发服务端惰性回收（租约/占用过期回池）
    refetchInterval: 60_000,
  });

  const claim = useMutation({
    mutationFn: api.claimNextWork,
    onSuccess: (resp) => {
      setCredential(resp);
      queryClient.invalidateQueries({ queryKey: ['work-queue'] });
      queryClient.invalidateQueries({ queryKey: ['project-stats'] });
      queryClient.invalidateQueries({ queryKey: ['canvas'] });
      queryClient.invalidateQueries({ queryKey: ['tasks'] });
    },
    onError: (err) => {
      if (err instanceof ApiError && err.status === 404) {
        toast('当前没有可领取的工作项（可能刚被他人领走）', 'info');
        queryClient.invalidateQueries({ queryKey: ['work-queue'] });
        return;
      }
      toastApiError(err, '领取失败');
    },
  });

  const refreshWorkPool = () => {
    queryClient.invalidateQueries({ queryKey: ['work-queue'] });
    queryClient.invalidateQueries({ queryKey: ['project-stats'] });
    queryClient.invalidateQueries({ queryKey: ['canvas'] });
    queryClient.invalidateQueries({ queryKey: ['tasks'] });
  };

  const completeAssignment = useMutation({
    mutationFn: api.completeWorkAssignment,
    onSuccess: () => {
      toast('工作完成事实已确认', 'success');
      refreshWorkPool();
    },
    onError: (error) => toastApiError(error, '尚不能确认完成'),
  });

  const releaseAssignment = useMutation({
    mutationFn: api.releaseWorkAssignment,
    onSuccess: () => {
      toast('工作占用已释放', 'success');
      refreshWorkPool();
    },
    onError: (error) => toastApiError(error, '释放失败'),
  });

  const items = useMemo(() => {
    const all = queue.data?.items ?? [];
    return all.filter(
      (it) =>
        (typeFilter === 'all' || it.workType === typeFilter) &&
        (!onlyClaimable || (it.readiness === 'ready' && it.claimableByMe)),
    );
  }, [queue.data, typeFilter, onlyClaimable]);

  if (!projectId) return <div className="page-hint">请先在顶部选择或创建一个项目</div>;

  const counts = queue.data?.counts;
  const totalOf = (t: WorkType) => (counts ? counts[t].ready + counts[t].blocked + counts[t].held : 0);
  const grandTotal = WORK_TYPES.reduce((n, t) => n + totalOf(t), 0);

  const claimItem = (item: WorkItem) =>
    claim.mutate({ projectId, workTypes: [item.workType], targetId: item.ref.id });

  return (
    <div className="workpool-page">
      <div className="page page--wide workpool">
        <div className="page__head">
          <h2 style={{ margin: 0 }}>Agent 工作池</h2>
          <button
            className="btn btn--primary"
            disabled={claim.isPending}
            title="按优先级领取当前筛选工种的下一件可领取工作"
            onClick={() =>
              claim.mutate({ projectId, ...(typeFilter === 'all' ? {} : { workTypes: [typeFilter] }) })
            }
          >
            <Inbox /> {claim.isPending ? '领取中…' : '领取下一件'}
          </button>
        </div>

        {/* 工种 tabs + 仅看可领取 */}
        <div className="wq-tabs">
          <button
            className={`wq-tab${typeFilter === 'all' ? ' is-active' : ''}`}
            onClick={() => setTypeFilter('all')}
          >
            全部 <span className="num">{grandTotal}</span>
          </button>
          {WORK_TYPES.map((t) => {
            const Icon = WORK_TYPE_META[t].icon;
            return (
              <button
                key={t}
                className={`wq-tab${typeFilter === t ? ' is-active' : ''}`}
                onClick={() => setTypeFilter(t)}
              >
                <Icon /> {WORK_TYPE_META[t].label} <span className="num">{totalOf(t)}</span>
              </button>
            );
          })}
          <label className="wq-only-claimable">
            <input type="checkbox" checked={onlyClaimable} onChange={(e) => setOnlyClaimable(e.target.checked)} />
            仅看可领取
          </label>
        </div>

        <section className="card workpool__card">
          {queue.isLoading && <div className="page-hint">Agent 工作池加载中…</div>}
          {queue.isError && (
            <div className="page-hint">
              Agent 工作池加载失败 <button className="btn btn--sm" onClick={() => queue.refetch()}>重试</button>
            </div>
          )}
          {queue.data && items.length === 0 && (
            <div className="attn-empty">
              <AgentAvatar state="idle" size={52} name="Agent 工作池" />
              <span>{onlyClaimable || typeFilter !== 'all' ? '当前筛选下没有工作项' : 'Agent 工作池为空，请先创建并提交需求，后续工作会按审核门禁逐步生成'}</span>
            </div>
          )}
          {items.length > 0 && (
            <table className="wq-table">
              <thead>
                <tr>
                  <th>Agent 工作类型</th>
                  <th>编号</th>
                  <th>标题</th>
                  <th>优先级</th>
                  <th>领取条件</th>
                  <th>审核状态</th>
                  <th>执行占用</th>
                  <th className="wq-table__actions">动作</th>
                </tr>
              </thead>
              <tbody>
                {items.map((item) => {
                  const meta = WORK_TYPE_META[item.workType];
                  const Icon = meta.icon;
                  const blockReasons = (item.blockedBy ?? [])
                    .map((b) => {
                      const reason = b.message ?? b.reason ?? b.code ?? '存在未完成前置工作';
                      return `${String(reason)}${b.title ? `：${b.title}` : ''}`;
                    })
                    .join('\n');
                  const assignmentActions = assignmentActionsOf(item);
                  const reviewState = workItemDisplayStatus(item);
                  const qualifier = workItemQualifier(item);
                  const executionState = workItemExecutionState(item);
                  const workflowStage = workflowStageOfWorkItem(item);
                  const reviewStageLabel = workflowReviewStageLabel(workflowStage);
                  const reviewStageScope = item.ref.type === 'requirement' ? '需求' : '开发任务';
                  return (
                    <tr key={`${item.workType}:${item.ref.id}`} className={item.readiness === 'held' ? 'is-held' : ''}>
                      <td className="wq-table__type"><Icon /> {meta.label}</td>
                      <td><RefBadge entityType={item.ref.type} seq={item.ref.seq} /></td>
                      <td className="wq-table__title">
                        <button className="wq-title-btn" title={item.title} onClick={() => openDrawer(drawerTargetOf(item))}>
                          {item.title}
                        </button>
                        {item.workType === 'review' && (
                          <span className="wq-table__sub">
                            {reviewStageLabel
                              ? `${reviewStageScope}阶段 · ${reviewStageLabel} · Revision v${item.extra?.revisionNumber ?? '?'}`
                              : item.task
                                ? `TASK-${item.task.seq} · ${item.extra?.commitsCount ?? 0} commits`
                                : item.extra?.revisionNumber != null
                                  ? `版本化评审 · Revision v${item.extra.revisionNumber}`
                                  : '评审占用 · 等待完成确认'}
                          </span>
                        )}
                        {item.workType === 'test' && (
                          <span className="wq-table__sub">
                            开发任务测试 · required 用例待执行 {item.extra?.pendingCases?.length ?? 0} 条
                          </span>
                        )}
                        {item.workType === 'acceptance' && (
                          <span className="wq-table__sub">开发任务验收</span>
                        )}
                      </td>
                      <td><PrioBadge priority={item.priority} /></td>
                      <td>
                        {item.readiness === 'ready' && <span className="wq-readiness wq-readiness--ok">● 就绪</span>}
                        {item.readiness === 'blocked' && (
                          <span className="wq-readiness wq-readiness--blocked" title={blockReasons}>
                            <Zap /> 有阻塞（{item.blockedBy?.length ?? 0}）
                          </span>
                        )}
                        {item.readiness === 'held' && <span className="wq-readiness">—</span>}
                      </td>
                      <td>
                        <StatusBadge
                          status={reviewState}
                          label={workflowStageReviewStateLabel(reviewState)}
                          size="small"
                        />
                        {qualifier && (
                          <span
                            className="wq-table__sub"
                            data-tone={statusTone(qualifier.status)}
                            title={qualifier.title}
                            style={{ color: STATUS_TEXT_COLORS[statusTone(qualifier.status)] }}
                          >
                            {qualifier.label}
                          </span>
                        )}
                      </td>
                      <td>
                        {item.readiness === 'held' && item.holder && (
                          <span className="wq-holder" title={`占用至 ${formatDateTime(item.holdExpiresAt ?? undefined)}`}>
                            <AgentAvatar state="busy" size={18} name={item.holder.displayName} />
                            {item.holder.isMe ? '我' : item.holder.displayName} · <span className="num">{remainText(item.holdExpiresAt, now)}</span>
                          </span>
                        )}
                        {executionState === 'busy' && !item.holder && (
                          <span className="wq-readiness" style={{ color: STATUS_TEXT_COLORS.yellow }}>Agent 工作中</span>
                        )}
                        {executionState === 'idle' && <span className="wq-muted">未占用</span>}
                      </td>
                      <td className="wq-table__actions">
                        {item.readiness === 'ready' && item.claimableByMe && (
                          <button className="btn btn--sm btn--primary" disabled={claim.isPending} onClick={() => claimItem(item)}>
                            {meta.claimLabel}
                          </button>
                        )}
                        {item.readiness === 'ready' && !item.claimableByMe && item.notClaimableReason === 'self' && (
                          <span className="wq-muted" title="不能评审、测试或验收自己提交的内容（按项目隔离粒度判定）">本人提交</span>
                        )}
                        {item.readiness === 'ready' && !item.claimableByMe && item.notClaimableReason === 'forbidden' && (
                          <span className="wq-muted" title="当前 API Key scope 或项目 AgentRole 不允许领取该工种">无领取权限</span>
                        )}
                        {item.readiness === 'blocked' && (
                          <button className="btn btn--sm" onClick={() => openDrawer(drawerTargetOf(item))}>看阻塞原因</button>
                        )}
                        {item.readiness === 'held' && !assignmentActions.canComplete && (
                          <span className="wq-muted" title={`等待 ${formatRelative(item.since)}开始`}>进行中</span>
                        )}
                        {assignmentActions.canComplete && item.assignmentId && (
                          <>
                            <button
                              className="btn btn--sm btn--primary"
                              disabled={completeAssignment.isPending || releaseAssignment.isPending}
                              onClick={() => completeAssignment.mutate(item.assignmentId!)}
                            >
                              <CircleCheck /> 确认完成
                            </button>
                            <button
                              className="btn btn--sm"
                              disabled={completeAssignment.isPending || releaseAssignment.isPending}
                              onClick={() => releaseAssignment.mutate(item.assignmentId!)}
                            >
                              <LogOut /> 释放
                            </button>
                          </>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </section>
      </div>

      {/* 右侧详情抽屉（与图谱页同一套） */}
      {selected && (
        <DetailDrawer
          key={`${selected.entityType}:${selected.entityId}:${selected.workflowStage ?? ''}`}
          entityType={selected.entityType}
          entityId={selected.entityId}
          initialMode={drawerMode}
          fallbackLabel={selected.label}
          fallbackStatus={selected.status}
          taskId={selected.taskId}
          workflowStage={selected.workflowStage}
          designArtifacts={selected.designArtifacts}
          initialTaskTab={selected.taskTab}
          onClose={closeDrawer}
        />
      )}

      {credential && <ClaimCredentialCard claim={credential} onClose={() => setCredential(null)} />}
    </div>
  );
}
