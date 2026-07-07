/**
 * 时间线面板：GET /timeline 分页懒加载（useInfiniteQuery），
 * 展示 actorDisplayName + 事件类型中文 + summary + 相对时间；
 * target 可点击 → 打开对应详情抽屉；SSE 到新事件时由
 * useEventStream 统一 invalidate ['timeline'] 触发刷新。
 */
import { useInfiniteQuery } from '@tanstack/react-query';
import * as api from '../../api/client';
import { useCanvasStore } from '../../state/canvas';
import { eventTypeLabel } from '../../utils/status';
import { formatDateTime, formatRelative } from '../../utils/time';
import { entityLabel } from '../Canvas/canvasMapping';

export interface TimelinePanelProps {
  projectId?: string;
  targetType?: string;
  targetId?: string;
  pageSize?: number;
}

export default function TimelinePanel({ projectId, targetType, targetId, pageSize = 20 }: TimelinePanelProps) {
  const openDrawer = useCanvasStore((s) => s.openDrawer);
  const query = useInfiniteQuery({
    queryKey: ['timeline', { projectId: projectId ?? null, targetType: targetType ?? null, targetId: targetId ?? null }],
    queryFn: ({ pageParam }) =>
      api.getTimeline({ projectId, targetType, targetId, page: pageParam, pageSize }),
    initialPageParam: 1,
    getNextPageParam: (last, all) => {
      const loaded = all.reduce((n, p) => n + p.items.length, 0);
      return loaded < last.total ? all.length + 1 : undefined;
    },
  });

  if (query.isLoading) return <div className="timeline-empty">时间线加载中…</div>;
  if (query.isError) {
    return (
      <div className="timeline-empty">
        时间线加载失败：{query.error instanceof Error ? query.error.message : '未知错误'}
        <button className="btn btn--sm" onClick={() => query.refetch()}>重试</button>
      </div>
    );
  }

  const items = query.data?.pages.flatMap((p) => p.items) ?? [];
  if (items.length === 0) return <div className="timeline-empty">暂无事件记录</div>;

  return (
    <div className="timeline">
      <ul className="timeline__list">
        {items.map((ev, i) => (
          <li className="timeline__item" key={ev.id ?? `${ev.eventType}-${ev.createdAt}-${i}`}>
            <span className="timeline__dot" aria-hidden="true" />
            <div className="timeline__body">
              <div className="timeline__meta">
                {/* 展示名来自后端解析后的身份对象，永不展示裸 API Key */}
                <span className="timeline__actor">{ev.actorDisplayName || '系统'}</span>
                <span className="timeline__type" title={ev.eventType}>{eventTypeLabel(ev.eventType)}</span>
                <time className="timeline__time" title={formatDateTime(ev.createdAt)}>
                  {formatRelative(ev.createdAt)}
                </time>
              </div>
              <div className="timeline__summary">{ev.summary}</div>
              {/* target 可点击 → 打开对应详情抽屉（当前对象自身的时间线不重复展示入口） */}
              {ev.targetType && ev.targetId && !(ev.targetType === targetType && ev.targetId === targetId) && (
                <button
                  className="timeline__target"
                  onClick={() =>
                    openDrawer({
                      entityType: ev.targetType!,
                      entityId: ev.targetId!,
                      taskId: typeof ev.payload?.taskId === 'string' ? ev.payload.taskId : undefined,
                    })
                  }
                >
                  查看{entityLabel(ev.targetType)} →
                </button>
              )}
            </div>
          </li>
        ))}
      </ul>
      {query.hasNextPage && (
        <button
          className="btn btn--sm timeline__more"
          disabled={query.isFetchingNextPage}
          onClick={() => query.fetchNextPage()}
        >
          {query.isFetchingNextPage ? '加载中…' : '加载更多'}
        </button>
      )}
    </div>
  );
}
