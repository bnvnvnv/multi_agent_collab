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
import type { ClaimNextResponse, WorkItem, WorkType } from '../api/types';
import AgentAvatar from '../components/AgentAvatar/AgentAvatar';
import DetailDrawer from '../components/DetailDrawer/DetailDrawer';
import { PrioBadge, RefBadge } from '../components/RefBadge';
import StatusBadge from '../components/StatusBadge/StatusBadge';
import { useFocusContainment } from '../hooks/useFocusContainment';
import { useCanvasStore } from '../state/canvas';
import { useSessionStore } from '../state/session';
import { toast, toastApiError } from '../state/ui';
import { formatDateTime, formatRelative } from '../utils/time';
import { featureReviewStageLabel, isFeatureReviewStage } from '../utils/stageReview';

const WORK_TYPE_META: Record<WorkType, { label: string; icon: LucideIcon; claimLabel: string }> = {
  analysis: { label: '需求分析', icon: ClipboardList, claimLabel: '领取分析' },
  design: { label: '方案设计', icon: PenTool, claimLabel: '领取设计' },
  dev: { label: '开发', icon: Hammer, claimLabel: '领取' },
  review: { label: '评审', icon: Eye, claimLabel: '领取并评审' },
  test: { label: '测试', icon: FlaskConical, claimLabel: '领取' },
  acceptance: { label: '完整验收', icon: FileCheck, claimLabel: '领取验收' },
  split: { label: '拆分', icon: Scissors, claimLabel: '领取' },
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

/** 工作项 → 真实事实抽屉；review 可指向多类版本化对象，不能一律假设为 ChangeSet。 */
export function drawerTargetOf(item: WorkItem) {
  if (item.workType === 'review') {
    const targetStage = item.extra?.targetStage;
    const reviewStage = isFeatureReviewStage(targetStage) ? targetStage : undefined;
    return {
      entityType: item.ref.type,
      entityId: item.ref.id,
      taskId: item.task?.id,
      label: item.title,
      status: item.status,
      ...(item.ref.type === 'feature' && reviewStage
        ? { featureId: item.ref.id, reviewStage }
        : {}),
    };
  }
  const targetStage = item.extra?.targetStage;
  if (item.ref.type === 'feature' && isFeatureReviewStage(targetStage)) {
    return {
      entityType: 'feature',
      entityId: item.ref.id,
      featureId: item.ref.id,
      reviewStage: targetStage,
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

/** held Review receipt 的 target.status 是底层实体状态，不是阶段批准有效性。 */
export function workItemDisplayStatus(item: WorkItem): string {
  if (item.workType !== 'review' || item.readiness !== 'held') return item.status;
  if (item.extra?.effectiveStatus === 'stale') return 'stale_review';
  if (item.extra?.effectiveStatus === 'approved') {
    return item.extra.isCurrent === true ? 'approved' : 'approval_unknown';
  }
  return item.extra?.effectiveStatus ?? item.extra?.reviewStatus ?? 'reviewing';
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
              <span>{onlyClaimable || typeFilter !== 'all' ? '当前筛选下没有工作项' : 'Agent 工作池为空，请先创建需求和功能点，或等待流程生成可领取工作'}</span>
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
                  <th>上下文</th>
                  <th>事实状态</th>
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
                  const reviewStageLabel = featureReviewStageLabel(item.extra?.targetStage);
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
                              ? `功能点阶段 · ${reviewStageLabel} · Revision v${item.extra?.revisionNumber ?? '?'}`
                              : item.task
                                ? `TASK-${item.task.seq} · ${item.extra?.commitsCount ?? 0} commits`
                                : item.extra?.revisionNumber != null
                                  ? `版本化评审 · Revision v${item.extra.revisionNumber}`
                                  : '评审占用 · 等待完成确认'}
                          </span>
                        )}
                        {item.workType === 'test' && (
                          <span className="wq-table__sub">
                            {item.extra?.assignmentKind === 'verification_stage_close'
                              ? '功能点测试阶段收口 · 聚合全部开发工作项'
                              : `Task 测试执行 · required 用例待执行 ${item.extra?.pendingCases?.length ?? 0} 条`}
                          </span>
                        )}
                        {item.workType === 'acceptance' && (
                          <span className="wq-table__sub">
                            {item.extra?.assignmentKind === 'acceptance_stage_close'
                              ? '功能点完整验收阶段收口'
                              : 'Task 最终完成 · 已通过功能点完整验收'}
                          </span>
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
                        <span title={item.extra?.invalidReason?.message}>
                          <StatusBadge status={workItemDisplayStatus(item)} size="small" />
                        </span>
                        {item.readiness === 'held' && item.holder && (
                          <span className="wq-holder" title={`占用至 ${formatDateTime(item.holdExpiresAt ?? undefined)}`}>
                            <AgentAvatar state="busy" size={18} name={item.holder.displayName} />
                            {item.holder.isMe ? '我' : item.holder.displayName} · <span className="num">{remainText(item.holdExpiresAt, now)}</span>
                          </span>
                        )}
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
          key={`${selected.entityType}:${selected.entityId}:${selected.reviewStage ?? ''}`}
          entityType={selected.entityType}
          entityId={selected.entityId}
          initialMode={drawerMode}
          fallbackLabel={selected.label}
          fallbackStatus={selected.status}
          taskId={selected.taskId}
          featureId={selected.featureId}
          reviewStage={selected.reviewStage}
          designGates={selected.designGates}
          initialTaskTab={selected.taskTab}
          onClose={closeDrawer}
        />
      )}

      {credential && <ClaimCredentialCard claim={credential} onClose={() => setCredential(null)} />}
    </div>
  );
}
