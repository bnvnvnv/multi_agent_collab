/**
 * 详情抽屉：按 entityType + entityId 拉取详情，渲染完整 Markdown（react-markdown）；
 * 支持进入编辑态（画布双击直达）；底部为"版本历史/提交记录"区块
 * （GET /timeline 按 targetType+targetId 过滤）。
 * 不支持详情接口的实体类型（如 test_run/review/issue 等）降级为基础信息 + 时间线。
 */
import { useQuery } from '@tanstack/react-query';
import Markdown from 'react-markdown';
import * as api from '../../api/client';
import { useCanvasStore, type DrawerMode } from '../../state/canvas';
import { formatRelative } from '../../utils/time';
import { entityIcon, entityLabel } from '../Canvas/canvasMapping';
import StatusBadge from '../StatusBadge/StatusBadge';
import TimelinePanel from '../Timeline/TimelinePanel';
import MarkdownEditor from './MarkdownEditor';

export interface DetailDrawerProps {
  entityType: string;
  entityId: string;
  /** 画布节点双击时传 'edit' 直接进入编辑态 */
  initialMode?: DrawerMode;
  /** 无详情接口实体的兜底展示信息（来自画布节点数据） */
  fallbackLabel?: string;
  fallbackStatus?: string;
  onClose: () => void;
}

export default function DetailDrawer({
  entityType,
  entityId,
  fallbackLabel,
  fallbackStatus,
  onClose,
}: DetailDrawerProps) {
  const mode = useCanvasStore((s) => s.drawerMode);
  const setMode = useCanvasStore((s) => s.setDrawerMode);
  const editable = api.isEditableEntity(entityType);

  const { data: detail, isLoading, isError, error, refetch } = useQuery({
    queryKey: ['entity', entityType, entityId],
    queryFn: () => api.getEntityDetail(entityType, entityId),
    enabled: editable,
  });

  const title = detail?.title ?? fallbackLabel ?? entityId;
  const status = detail?.status ?? fallbackStatus;

  return (
    <aside className="drawer" aria-label="详情抽屉">
      <header className="drawer__header">
        <span className="drawer__icon" aria-hidden="true">{entityIcon(entityType)}</span>
        <div className="drawer__head-main">
          <div className="drawer__type">{entityLabel(entityType)}</div>
          <h3 className="drawer__title" title={title}>{title}</h3>
        </div>
        <button className="btn btn--sm drawer__close" onClick={onClose} aria-label="关闭抽屉">✕</button>
      </header>

      <div className="drawer__meta">
        <StatusBadge status={status} />
        {detail && <span className="drawer__meta-item">版本 v{detail.version}</span>}
        {detail?.priority && <span className="drawer__meta-item">优先级：{detail.priority}</span>}
        {detail?.updatedAt && <span className="drawer__meta-item">更新于 {formatRelative(detail.updatedAt)}</span>}
      </div>

      <div className="drawer__body">
        {editable ? (
          <>
            {isLoading && <div className="drawer__hint">详情加载中…</div>}
            {isError && (
              <div className="drawer__hint">
                详情加载失败：{error instanceof Error ? error.message : '未知错误'}
                <button className="btn btn--sm" onClick={() => refetch()}>重试</button>
              </div>
            )}
            {detail && mode === 'edit' && (
              <MarkdownEditor
                key={`${entityId}-v${detail.version}`}
                entityType={entityType}
                entityId={entityId}
                content={detail.markdown ?? ''}
                version={detail.version}
                onSaved={() => setMode('view')}
                onCancel={() => setMode('view')}
              />
            )}
            {detail && mode === 'view' && (
              <>
                <div className="drawer__section-head">
                  <h4>内容</h4>
                  <button className="btn btn--sm" onClick={() => setMode('edit')}>编辑</button>
                </div>
                {detail.summary && <p className="drawer__summary">{detail.summary}</p>}
                {/* 完整 Markdown 只在抽屉内渲染（画布节点只显示摘要） */}
                <div className="markdown-body" onDoubleClick={() => setMode('edit')} title="双击进入编辑">
                  <Markdown>{detail.markdown || '（暂无内容，双击此处开始编辑）'}</Markdown>
                </div>
                {/* 任务专属结构化字段 */}
                {detail.goal && (
                  <section className="drawer__section">
                    <h4>任务目标</h4>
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
                    <h4>任务边界</h4>
                    <pre className="drawer__code">{JSON.stringify(detail.boundary, null, 2)}</pre>
                  </section>
                )}
              </>
            )}
          </>
        ) : (
          <div className="drawer__hint">
            该实体类型（{entityLabel(entityType)}）暂未接入详情接口，以下为其相关时间线。
          </div>
        )}

        {/* 版本历史 / 提交记录（所有详情抽屉通用区块，按对象过滤时间线） */}
        <section className="drawer__section">
          <h4>版本历史 / 提交记录</h4>
          <TimelinePanel targetType={entityType} targetId={entityId} pageSize={10} />
        </section>
      </div>
    </aside>
  );
}
