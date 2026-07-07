/**
 * 主工作台：左侧需求列表栏 + 中间无限画布 + 右侧详情抽屉（选中时），
 * 底部状态栏展示 SSE 连接状态与在线 Agent。
 * 点击左侧需求可切换"项目总览画布 / 单需求画布"。
 */
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import * as api from '../api/client';
import CanvasWorkspace from '../components/Canvas/CanvasWorkspace';
import DetailDrawer from '../components/DetailDrawer/DetailDrawer';
import StatusBadge from '../components/StatusBadge/StatusBadge';
import AgentAvatar from '../components/AgentAvatar/AgentAvatar';
import { useCanvasStore } from '../state/canvas';
import { useSessionStore } from '../state/session';

export default function CanvasPage() {
  const projectId = useSessionStore((s) => s.projectId);
  const selected = useCanvasStore((s) => s.selected);
  const drawerMode = useCanvasStore((s) => s.drawerMode);
  const closeDrawer = useCanvasStore((s) => s.closeDrawer);
  const openDrawer = useCanvasStore((s) => s.openDrawer);
  const sseConnected = useCanvasStore((s) => s.sseConnected);
  const onlineAgents = useCanvasStore((s) => s.onlineAgents);
  /** undefined = 项目总览画布；有值 = 单需求画布 */
  const [requirementId, setRequirementId] = useState<string | undefined>(undefined);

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
        <CanvasWorkspace projectId={projectId} requirementId={requirementId} />
        <footer className="canvas-footer">
          <span className={`sse-dot${sseConnected ? ' is-on' : ''}`} aria-hidden="true" />
          <span>{sseConnected ? '实时同步已连接' : '实时同步未连接（自动重连中）'}</span>
          <span className="canvas-footer__sep" />
          <span>在线 Agent：{onlineNames.length}</span>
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
          key={`${selected.entityType}:${selected.entityId}`}
          entityType={selected.entityType}
          entityId={selected.entityId}
          initialMode={drawerMode}
          fallbackLabel={selected.label}
          fallbackStatus={selected.status}
          onClose={closeDrawer}
        />
      )}
    </div>
  );
}
