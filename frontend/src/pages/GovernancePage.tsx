/**
 * 冲突与变更治理页（R2 三梯队：人类"看得见、管不了"补全）：
 * - 冲突列表：按状态过滤；acknowledge（已知晓在协调）/ resolve（已消除）；
 *   open critical 冲突会硬阻断双方任务的 claim，人类协调者在此解除；
 * - 变更请求审批：created → 影响分析 / 拒绝；analyzing → 接受 / 拒绝；
 *   accepted → 执行变更；implemented → 关闭。接受会把受影响任务标记 context_stale。
 */
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as api from '../api/client';
import type { ChangeRequest, Conflict } from '../api/types';
import StatusBadge from '../components/StatusBadge/StatusBadge';
import { useCanvasStore } from '../state/canvas';
import { useSessionStore } from '../state/session';
import { toast, toastApiError } from '../state/ui';
import { navigate } from '../hooks/useHashRoute';
import { formatRelative } from '../utils/time';

/** 冲突类型 → 中文（08_CONFLICT_DETECTION 分类） */
const CONFLICT_TYPE_LABELS: Record<string, string> = {
  same_api_modify: '同接口并行修改',
  same_table_modify: '同数据表并行修改',
  same_class_modify: '同类/共享代码修改',
  same_page_modify: '同页面并行修改',
  migration_conflict: '迁移顺序冲突',
  broad_path_overlap: '目录范围重叠',
  out_of_scope: '超出任务声明范围',
  contract_changed: '契约已变更',
  dependency_not_done: '依赖未完成',
};

const CONFLICT_STATUS_TABS: Array<{ value: string; label: string }> = [
  { value: 'open', label: '待处理' },
  { value: 'acknowledged', label: '协调中' },
  { value: 'resolved', label: '已解决' },
];

export default function GovernancePage() {
  const projectId = useSessionStore((s) => s.projectId);
  const openDrawer = useCanvasStore((s) => s.openDrawer);
  const queryClient = useQueryClient();
  const [conflictStatus, setConflictStatus] = useState('open');

  const conflictsQuery = useQuery({
    queryKey: ['conflicts', projectId, conflictStatus],
    queryFn: () => api.listConflicts(projectId!, conflictStatus),
    enabled: !!projectId,
  });
  const crQuery = useQuery({
    queryKey: ['change-requests', projectId],
    queryFn: () => api.listChangeRequests(projectId!),
    enabled: !!projectId,
  });

  const action = useMutation({
    mutationFn: (input: { label: string; run: () => Promise<unknown> }) => input.run(),
    onSuccess: (_data, input) => {
      toast(`「${input.label}」已执行`, 'success');
      queryClient.invalidateQueries({ queryKey: ['conflicts'] });
      queryClient.invalidateQueries({ queryKey: ['change-requests'] });
      // 接受 CR 会联动任务 context_stale / 契约 change_pending，相关视图一并刷新
      queryClient.invalidateQueries({ queryKey: ['canvas'] });
      queryClient.invalidateQueries({ queryKey: ['entity'] });
      queryClient.invalidateQueries({ queryKey: ['timeline'] });
    },
    onError: (err, input) => toastApiError(err, `${input.label}失败`),
  });
  const busy = action.isPending;
  const run = (label: string, fn: () => Promise<unknown>) => action.mutate({ label, run: fn });

  if (!projectId) return <div className="page-hint">请先在顶部选择或创建一个项目</div>;

  const openTaskDrawer = (t: { id: string; title: string; status: string }) => {
    openDrawer({ entityType: 'task', entityId: t.id, label: t.title, status: t.status }, 'view');
    navigate('/');
  };

  const conflictButtons = (c: Conflict) => {
    const buttons: React.ReactNode[] = [];
    if (c.status === 'open') {
      buttons.push(
        <button key="ack" className="btn btn--sm" disabled={busy}
          onClick={() => run('确认冲突', () => api.acknowledgeConflict(c.id))}>
          确认（协调中）
        </button>,
      );
    }
    if (c.status === 'open' || c.status === 'acknowledged') {
      buttons.push(
        <button key="resolve" className="btn btn--sm btn--primary" disabled={busy}
          onClick={() => run('解决冲突', () => api.resolveConflict(c.id))}>
          标记已解决
        </button>,
      );
    }
    return buttons;
  };

  const crButtons = (cr: ChangeRequest) => {
    const buttons: React.ReactNode[] = [];
    if (cr.status === 'created') {
      buttons.push(
        <button key="analyze" className="btn btn--sm btn--primary" disabled={busy}
          onClick={() => run('影响分析', () => api.analyzeChangeRequest(cr.id))}>
          影响分析
        </button>,
      );
    }
    if (cr.status === 'analyzing') {
      buttons.push(
        <button key="accept" className="btn btn--sm btn--primary" disabled={busy}
          onClick={() => {
            if (window.confirm('接受变更请求将把受影响的冻结契约/设计置为待变更，相关任务标记为上下文过期。确定接受吗？')) {
              run('接受变更', () => api.acceptChangeRequest(cr.id));
            }
          }}>
          接受
        </button>,
      );
    }
    if (cr.status === 'created' || cr.status === 'analyzing') {
      buttons.push(
        <button key="reject" className="btn btn--sm btn--danger" disabled={busy}
          onClick={() => run('拒绝变更', () => api.rejectChangeRequest(cr.id))}>
          拒绝
        </button>,
      );
    }
    if (cr.status === 'accepted') {
      buttons.push(
        <button key="implement" className="btn btn--sm btn--primary" disabled={busy}
          onClick={() => run('执行变更', () => api.implementChangeRequest(cr.id))}>
          执行变更
        </button>,
      );
    }
    if (cr.status === 'implemented') {
      buttons.push(
        <button key="close" className="btn btn--sm" disabled={busy}
          onClick={() => run('关闭变更请求', () => api.closeChangeRequest(cr.id))}>
          关闭
        </button>,
      );
    }
    return buttons;
  };

  return (
    <div className="page">
      <section className="card">
        <div className="page__head">
          <h3>并行冲突（{conflictsQuery.data?.total ?? 0}）</h3>
          <div className="gov-tabs">
            {CONFLICT_STATUS_TABS.map((t) => (
              <button
                key={t.value}
                className={`btn btn--sm${conflictStatus === t.value ? ' btn--active' : ''}`}
                onClick={() => setConflictStatus(t.value)}
              >
                {t.label}
              </button>
            ))}
          </div>
        </div>
        {conflictsQuery.isLoading && <div className="gov-hint">冲突列表加载中…</div>}
        {conflictsQuery.isError && <div className="form-error">冲突列表加载失败，请刷新重试</div>}
        {conflictsQuery.data && conflictsQuery.data.items.length === 0 && (
          <div className="gov-hint">当前没有{CONFLICT_STATUS_TABS.find((t) => t.value === conflictStatus)?.label}的冲突</div>
        )}
        <ul className="gov-list">
          {(conflictsQuery.data?.items ?? []).map((c) => (
            <li key={c.id} className="gov-item">
              <div className="gov-item__main">
                <div className="gov-item__head">
                  <StatusBadge status={c.severity} size="small" />
                  <span className="gov-item__title">{CONFLICT_TYPE_LABELS[c.conflictType] ?? c.conflictType}</span>
                  {c.areaIdentifier && (
                    <code className="gov-item__area">{c.areaType}:{c.areaIdentifier}</code>
                  )}
                </div>
                <div className="gov-item__meta">
                  {(c.tasks ?? []).map((t) => (
                    <button key={t.id} className="drawer__link" onClick={() => openTaskDrawer(t)}>
                      任务「{t.title}」（{t.status}）
                    </button>
                  ))}
                  {c.detectedAt && <span className="gov-item__time">发现于 {formatRelative(c.detectedAt)}</span>}
                </div>
                {c.severity === 'critical' && c.status === 'open' && (
                  <div className="gov-item__warn">critical 冲突会阻断双方任务的领取，请尽快协调</div>
                )}
              </div>
              <div className="gov-item__actions">{conflictButtons(c)}</div>
            </li>
          ))}
        </ul>
      </section>

      <section className="card">
        <div className="page__head">
          <h3>变更请求审批（{crQuery.data?.total ?? 0}）</h3>
        </div>
        {crQuery.isLoading && <div className="gov-hint">变更请求加载中…</div>}
        {crQuery.isError && <div className="form-error">变更请求加载失败，请刷新重试</div>}
        {crQuery.data && crQuery.data.items.length === 0 && <div className="gov-hint">暂无变更请求</div>}
        <ul className="gov-list">
          {(crQuery.data?.items ?? []).map((cr) => (
            <li key={cr.id} className="gov-item">
              <div className="gov-item__main">
                <div className="gov-item__head">
                  <StatusBadge status={cr.status} size="small" />
                  <span className="gov-item__title">{cr.title}</span>
                </div>
                {(cr.reason || cr.description) && (
                  <div className="gov-item__desc">{cr.reason ?? cr.description}</div>
                )}
                <div className="gov-item__meta">
                  {cr.impactAnalysis && (
                    <span className="chip">
                      影响：{cr.impactAnalysis.affectedTasks?.length ?? 0} 任务 /
                      {' '}{cr.impactAnalysis.affectedDesignDocs?.length ?? 0} 设计 /
                      {' '}{cr.impactAnalysis.affectedContractIds?.length ?? 0} 契约
                    </span>
                  )}
                  {cr.createdAt && <span className="gov-item__time">创建于 {formatRelative(cr.createdAt)}</span>}
                </div>
              </div>
              <div className="gov-item__actions">{crButtons(cr)}</div>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
