/**
 * 驾驶舱首页（UI 设计系统 §5.1）：回答"现在项目健康吗？哪里堵了？今天需要我做什么？"
 * - 健康度条：5 枚大数字章（等宽数字），点击 → 跳图谱并施加对应过滤（打通"数字→图"）；
 * - 需要处理：统一紧急度排序的人类工作队列（待评审/严重 Issue/冲突/失败·阻塞任务），每行 1-2 个直达动作；
 * - 实时动态：全项目事件流（actor 归因 账户/Agent）。
 * 数据：GET /projects/{id}/stats（SSE 事件到达时由 useEventStream 失效重取）。
 */
import { useQuery } from '@tanstack/react-query';
import { CircleAlert, CircleCheck, Eye, Inbox, ListChecks, Radio, Zap } from 'lucide-react';
import * as api from '../api/client';
import type { AttentionItem } from '../api/types';
import AgentAvatar from '../components/AgentAvatar/AgentAvatar';
import { RefBadge } from '../components/RefBadge';
import StatusBadge from '../components/StatusBadge/StatusBadge';
import TimelinePanel from '../components/Timeline/TimelinePanel';
import { navigate } from '../hooks/useHashRoute';
import { useCanvasStore, type CanvasFilter } from '../state/canvas';
import { useRealtimeStore } from '../state/realtime';
import { useSessionStore } from '../state/session';
import { conflictTypeLabel, statusLabel } from '../utils/status';
import { formatRelative } from '../utils/time';

/** 健康度章定义：值取自 stats.counts，点击跳图谱 + 过滤 */
const TILES: Array<{
  key: 'inProgress' | 'claimable' | 'pendingReview' | 'failedOrBlocked' | 'done7d';
  label: string;
  filter: CanvasFilter;
  variant?: 'alert' | 'ok';
}> = [
  { key: 'inProgress', label: '进行中', filter: 'active' },
  { key: 'claimable', label: '待领取', filter: 'ready' },
  { key: 'pendingReview', label: '待评审', filter: 'review' },
  { key: 'failedOrBlocked', label: '失败 / 阻塞', filter: 'red', variant: 'alert' },
  { key: 'done7d', label: '完成（7 天）', filter: 'all', variant: 'ok' },
];

function AttentionRow({ item }: { item: AttentionItem }) {
  const openDrawer = useCanvasStore((s) => s.openDrawer);

  const goDrawer = (entityType: string, entityId: string, taskId?: string | null) => {
    openDrawer({ entityType, entityId, taskId: taskId ?? undefined }, 'view');
    navigate('/graph');
  };

  if (item.kind === 'review_pending') {
    return (
      <li className="attn-item attn-item--yellow">
        <span className="attn-item__icon"><Eye /></span>
        <div className="attn-item__main">
          <div className="attn-item__title">
            <RefBadge entityType="task" seq={item.taskSeq} />
            变更集等待评审
          </div>
          <div className="attn-item__desc">{item.title}</div>
          <div className="attn-item__meta">等待 {formatRelative(item.since)}</div>
        </div>
        <div className="attn-item__actions">
          <button className="btn btn--sm btn--primary" onClick={() => goDrawer('changeset', item.changesetId!, item.taskId)}>
            去评审
          </button>
        </div>
      </li>
    );
  }
  if (item.kind === 'issue') {
    return (
      <li className={`attn-item ${item.severity === 'critical' ? 'attn-item--red' : 'attn-item--orange'}`}>
        <span className="attn-item__icon"><CircleAlert /></span>
        <div className="attn-item__main">
          <div className="attn-item__title">
            <RefBadge entityType="issue" seq={item.seq} />
            {item.title}
            <StatusBadge status={item.status} size="small" />
          </div>
          <div className="attn-item__meta">严重级 {item.severity === 'critical' ? 'P0（阻断领取）' : 'P1'} · {formatRelative(item.since)}</div>
        </div>
        <div className="attn-item__actions">
          <button className="btn btn--sm" onClick={() => goDrawer('issue', item.issueId!, item.taskId)}>看问题</button>
        </div>
      </li>
    );
  }
  if (item.kind === 'conflict') {
    return (
      <li className="attn-item attn-item--orange">
        <span className="attn-item__icon"><Zap /></span>
        <div className="attn-item__main">
          <div className="attn-item__title">
            冲突 · {conflictTypeLabel(item.conflictType)}
            {item.areaIdentifier && <code className="gov-item__area">{item.areaType}:{item.areaIdentifier}</code>}
          </div>
          <div className="attn-item__desc">
            {(item.tasks ?? []).map((t) => (t.seq != null ? `TASK-${t.seq}` : '任务')).join(' ↔ ')}
            {item.severity === 'critical' ? '（critical：阻断双方领取）' : ''}
          </div>
          <div className="attn-item__meta">发现于 {formatRelative(item.since)}</div>
        </div>
        <div className="attn-item__actions">
          <button className="btn btn--sm btn--primary" onClick={() => navigate('/governance')}>协调</button>
        </div>
      </li>
    );
  }
  // kind === 'task'：失败 / 阻塞 / 上下文过期
  const red = item.status === 'test_failed' || item.status === 'review_failed';
  return (
    <li className={`attn-item ${red ? 'attn-item--red' : 'attn-item--orange'}`}>
      <span className="attn-item__icon"><CircleAlert /></span>
      <div className="attn-item__main">
        <div className="attn-item__title">
          <RefBadge entityType="task" seq={item.seq} />
          {item.title}
          <StatusBadge status={item.status} size="small" />
        </div>
        <div className="attn-item__meta">{statusLabel(item.status)}已持续 {formatRelative(item.since)}</div>
      </div>
      <div className="attn-item__actions">
        <button className="btn btn--sm btn--primary" onClick={() => goDrawer('task', item.taskId!)}>
          {red ? '看失败原因' : '去处理'}
        </button>
      </div>
    </li>
  );
}

export default function DashboardPage() {
  const projectId = useSessionStore((s) => s.projectId);
  const setStatusFilter = useCanvasStore((s) => s.setStatusFilter);
  const sseConnected = useRealtimeStore((s) => s.connected);
  const onlineAgents = useRealtimeStore((s) => s.onlineParticipants);

  const stats = useQuery({
    queryKey: ['project-stats', projectId],
    queryFn: () => api.getProjectStats(projectId!),
    enabled: !!projectId,
  });

  if (!projectId) return <div className="page-hint">请先在顶部选择或创建一个项目</div>;

  const counts = stats.data?.counts;
  const attention = stats.data?.attention ?? [];
  const onlineNames = Object.keys(onlineAgents);

  return (
    <div className="page page--wide dash">
      <div className="dash__topline">
        <h2>驾驶舱</h2>
        <span className={`sse-dot${sseConnected ? ' is-on' : ''}`} aria-hidden="true" />
        <span style={{ fontSize: 12, color: 'var(--text-sub)' }}>
          {sseConnected ? '实时已连接' : '实时未连接（自动重连中）'}
        </span>
        <span className="chip">
          {onlineNames.length} 个 Agent 在线
          {onlineNames.slice(0, 5).map((name) => (
            <span key={name} title={name} style={{ display: 'inline-flex' }}>
              <AgentAvatar state="busy" size={20} name={name} />
            </span>
          ))}
        </span>
      </div>

      {/* 健康度条：点击任意章 → 图谱 + 对应过滤 */}
      <div className="dash__tiles">
        {TILES.map((t) => {
          const value = counts ? counts[t.key] : null;
          const variant = t.variant === 'alert' && (value ?? 0) > 0 ? ' stat-tile--alert' : t.variant === 'ok' ? ' stat-tile--ok' : '';
          return (
            <button
              key={t.key}
              className={`stat-tile${variant}`}
              onClick={() => {
                setStatusFilter(t.filter);
                navigate('/graph');
              }}
              title="点击在图谱中查看"
            >
              <span className="stat-tile__value">{stats.isLoading ? '…' : value ?? '—'}</span>
              <span className="stat-tile__label">{t.label}</span>
            </button>
          );
        })}
      </div>

      <div className="dash__grid">
        <div className="dash__col">
          <section className="card">
            <div className="dash__section-title">
              <ListChecks />
              <h3 style={{ margin: 0 }}>需要处理</h3>
              <span className="chip num">{attention.length}</span>
            </div>
            {stats.isError && (
              <div className="attn-empty">
                统计加载失败
                <button className="btn btn--sm" onClick={() => stats.refetch()}>重试</button>
              </div>
            )}
            {stats.data && attention.length === 0 && (
              <div className="attn-empty">
                <AgentAvatar state="idle" size={52} name="一切正常" />
                <span>暂时没有需要人工介入的事项，Agent 们正常推进中</span>
              </div>
            )}
            <ul className="attn-list">
              {attention.slice(0, 12).map((item, i) => (
                <AttentionRow key={`${item.kind}-${i}`} item={item} />
              ))}
            </ul>
          </section>
        </div>

        <div className="dash__col">
          <section className="card">
            <div className="dash__section-title">
              <Radio />
              <h3 style={{ margin: 0 }}>实时动态</h3>
            </div>
            <TimelinePanel projectId={projectId} pageSize={20} />
          </section>
        </div>
      </div>

      {/* Agent 工作池速览（§10-6 驾驶舱联动）：待领取/完成计数 + 直达工作池 */}
      <section className="card" style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
        <Inbox style={{ width: 18, height: 18, color: 'var(--text-sub)' }} />
        <span style={{ flex: 1, fontSize: 13, color: 'var(--text-sub)' }}>
          待领取任务 <strong className="num">{counts?.claimable ?? '—'}</strong> 项 ·
          最近 7 天完成 <strong className="num">{counts?.done7d ?? '—'}</strong> 项
        </span>
        <button className="btn btn--sm btn--primary" onClick={() => navigate('/work')}>
          <CircleCheck /> 去 Agent 工作池
        </button>
      </section>
    </div>
  );
}
