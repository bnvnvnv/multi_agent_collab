/**
 * 主工作台：左侧需求列表栏 + 中间无限画布 + 右侧详情抽屉（选中时），
 * 底部状态栏展示 SSE 连接状态与在线 Agent。
 * 点击左侧需求可切换"项目总览画布 / 单需求画布"。
 * 深链：选中实体以 ?e=entityType:entityId 写入 hash（replaceState 不污染历史），
 * 刷新/分享链接可直达该节点的抽屉并在画布上定位。
 */
import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import * as api from '../api/client';
import CanvasWorkspace from '../components/Canvas/CanvasWorkspace';
import DetailDrawer from '../components/DetailDrawer/DetailDrawer';
import StatusBadge from '../components/StatusBadge/StatusBadge';
import AgentAvatar from '../components/AgentAvatar/AgentAvatar';
import { useHashRoute } from '../hooks/useHashRoute';
import { useCanvasStore } from '../state/canvas';
import { useRealtimeStore } from '../state/realtime';
import { useSessionStore } from '../state/session';
import { isFeatureReviewStage } from '../utils/stageReview';

export default function CanvasPage() {
  const projectId = useSessionStore((s) => s.projectId);
  const selected = useCanvasStore((s) => s.selected);
  const drawerMode = useCanvasStore((s) => s.drawerMode);
  const closeDrawer = useCanvasStore((s) => s.closeDrawer);
  const openDrawer = useCanvasStore((s) => s.openDrawer);
  const sseConnected = useRealtimeStore((s) => s.connected);
  const onlineAgents = useRealtimeStore((s) => s.onlineParticipants);
  const route = useHashRoute();
  /** undefined = 项目总览画布；有值 = 单需求画布 */
  const [requirementId, setRequirementId] = useState<string | undefined>(undefined);

  // 深链：?e=entityType:entityId（可选 t=taskId；f/s 保留 synthetic 阶段评审上下文）。
  // 依赖 route 的 e/t 参数而非仅挂载时解析——同页粘贴/点击新深链（hashchange）同样生效；
  // 抽屉自身的写回走 replaceState（不触发 hashchange），不会形成回环。
  const eParam = route.query.get('e');
  const tParam = route.query.get('t');
  const fParam = route.query.get('f');
  const sParam = route.query.get('s');
  const pParam = route.query.get('p');
  useEffect(() => {
    if (!eParam) return;
    const sep = eParam.indexOf(':');
    if (sep <= 0 || sep === eParam.length - 1) return;
    const target = { entityType: eParam.slice(0, sep), entityId: eParam.slice(sep + 1) };
    const state = useCanvasStore.getState();
    const reviewStage = isFeatureReviewStage(sParam) ? sParam : undefined;
    if (state.selected?.entityId === target.entityId
      && state.selected?.featureId === (fParam ?? undefined)
      && state.selected?.reviewStage === reviewStage
      && state.selected?.taskTab === (
        pParam === 'evidence' || pParam === 'history' || pParam === 'overview' ? pParam : undefined
      )) return;
    state.openDrawer({
      entityType: target.entityType,
      entityId: target.entityId,
      taskId: tParam ?? undefined,
      featureId: fParam ?? undefined,
      reviewStage,
      taskTab: pParam === 'evidence' || pParam === 'history' || pParam === 'overview' ? pParam : undefined,
    }, 'view');
    state.requestFocus(target.entityType, target.entityId);
  }, [eParam, tParam, fParam, sParam, pParam]);

  // 选中实体 → 同步到 hash query（replaceState：Esc/关闭不产生历史条目，返回键行为不变）
  useEffect(() => {
    const raw = window.location.hash.replace(/^#/, '') || '/';
    const idx = raw.indexOf('?');
    const path = (idx >= 0 ? raw.slice(0, idx) : raw) || '/';
    if (path !== '/graph') return; // 只维护图谱页的深链
    const query = new URLSearchParams(idx >= 0 ? raw.slice(idx + 1) : '');
    if (selected) {
      query.set('e', `${selected.entityType}:${selected.entityId}`);
      if (selected.taskId) query.set('t', selected.taskId);
      else query.delete('t');
      if (selected.featureId && selected.reviewStage) {
        query.set('f', selected.featureId);
        query.set('s', selected.reviewStage);
      } else {
        query.delete('f');
        query.delete('s');
      }
      if (selected.taskTab) query.set('p', selected.taskTab);
      else query.delete('p');
    } else {
      query.delete('e');
      query.delete('t');
      query.delete('f');
      query.delete('s');
      query.delete('p');
    }
    const qs = query.toString();
    window.history.replaceState(null, '', `#${path}${qs ? `?${qs}` : ''}`);
  }, [selected]);

  const reqQuery = useQuery({
    queryKey: ['requirements', projectId],
    queryFn: () => api.listRequirements(projectId!),
    enabled: !!projectId,
  });

  if (!projectId) {
    return <div className="page-hint">请先在顶部选择或创建一个项目</div>;
  }

  const onlineNames = Object.keys(onlineAgents);

  return (
    <div className="canvas-page">
      {/* 左侧栏：需求列表 + 视图切换 */}
      <aside className="sidebar">
        <div className="sidebar__head">
          <h3>需求</h3>
          <button
            className={`btn btn--sm${requirementId === undefined ? ' btn--active' : ''}`}
            onClick={() => setRequirementId(undefined)}
          >
            项目总览
          </button>
        </div>
        <div className="sidebar__list">
          {reqQuery.isLoading && <div className="sidebar__hint">加载中…</div>}
          {reqQuery.isError && <div className="sidebar__hint">需求列表加载失败</div>}
          {reqQuery.data?.items.map((r) => (
            <div
              key={r.id}
              className={`sidebar__item${requirementId === r.id ? ' is-active' : ''}`}
              onClick={() => setRequirementId(r.id)}
              title="点击切换到单需求画布"
            >
              <div className="sidebar__item-title">{r.title}</div>
              <div className="sidebar__item-meta">
                <StatusBadge status={r.status} size="small" />
                <button
                  className="btn btn--sm"
                  onClick={(e) => {
                    e.stopPropagation();
                    openDrawer({ entityType: 'requirement', entityId: r.id, label: r.title, status: r.status }, 'view');
                  }}
                >
                  详情
                </button>
              </div>
            </div>
          ))}
          {reqQuery.data && reqQuery.data.items.length === 0 && (
            <div className="sidebar__hint">暂无需求，去「需求列表」页创建</div>
          )}
        </div>
      </aside>

      {/* 中间画布 + 底部状态栏 */}
      <main className="canvas-main">
        <CanvasWorkspace
          key={`${projectId}:${requirementId ?? 'project'}`}
          projectId={projectId}
          requirementId={requirementId}
        />
        <footer className="canvas-footer">
          <span className={`sse-dot${sseConnected ? ' is-on' : ''}`} aria-hidden="true" />
          <span>{sseConnected ? '实时同步已连接' : '实时同步未连接（自动重连中）'}</span>
          <span className="canvas-footer__sep" />
          <span data-testid="online-participant-count">在线 Agent：{onlineNames.length}</span>
          <span className="canvas-footer__agents">
            {onlineNames.slice(0, 8).map((name) => (
              <span key={name} className="canvas-footer__agent" title={name}>
                <AgentAvatar state="idle" size={22} name={name} />
              </span>
            ))}
          </span>
        </footer>
      </main>

      {/* 右侧详情抽屉：key 保证切换选中对象时重置内部状态 */}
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
    </div>
  );
}
