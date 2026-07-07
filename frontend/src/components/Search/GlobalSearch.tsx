/**
 * 全局搜索框（顶部栏，P0-9）：Ctrl+K 聚焦；输入时前端内存过滤当前项目的
 * 需求 + 任务（GET /requirements、GET /tasks?projectId 已加载列表）；
 * 命中项点击 → 发出画布定位请求（若不在画布页先跳画布页），
 * 由 CanvasWorkspace 消费：setCenter 定位节点 + 2s 高亮描边。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import * as api from '../../api/client';
import { navigate, useHashRoute } from '../../hooks/useHashRoute';
import { useCanvasStore } from '../../state/canvas';
import { useSessionStore } from '../../state/session';
import StatusBadge from '../StatusBadge/StatusBadge';
import { entityIcon, entityLabel } from '../Canvas/canvasMapping';

interface SearchHit {
  entityType: 'requirement' | 'task';
  entityId: string;
  title: string;
  status: string;
}

export default function GlobalSearch() {
  const projectId = useSessionStore((s) => s.projectId);
  const requestFocus = useCanvasStore((s) => s.requestFocus);
  const route = useHashRoute();
  const inputRef = useRef<HTMLInputElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const [keyword, setKeyword] = useState('');
  const [open, setOpen] = useState(false);

  // Ctrl+K / Cmd+K 聚焦搜索框
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        inputRef.current?.focus();
        setOpen(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // 点击外部收起下拉
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, []);

  const reqQuery = useQuery({
    queryKey: ['requirements', projectId],
    queryFn: () => api.listRequirements(projectId!),
    enabled: !!projectId,
  });
  const taskQuery = useQuery({
    queryKey: ['tasks', projectId],
    queryFn: () => api.listTasks(projectId!),
    enabled: !!projectId,
  });

  // 前端内存过滤（标题/概述包含关键字，不分大小写）
  const hits = useMemo<SearchHit[]>(() => {
    const kw = keyword.trim().toLowerCase();
    if (!kw) return [];
    const match = (s?: string | null) => !!s && s.toLowerCase().includes(kw);
    const reqs: SearchHit[] = (reqQuery.data?.items ?? [])
      .filter((r) => match(r.title) || match(r.summary))
      .map((r) => ({ entityType: 'requirement', entityId: r.id, title: r.title, status: r.status }));
    const tasks: SearchHit[] = (taskQuery.data?.items ?? [])
      .filter((t) => match(t.title) || match(t.summary))
      .map((t) => ({ entityType: 'task', entityId: t.id, title: t.title, status: t.status }));
    return [...reqs, ...tasks].slice(0, 12);
  }, [keyword, reqQuery.data, taskQuery.data]);

  const onSelect = (hit: SearchHit) => {
    setOpen(false);
    setKeyword('');
    // 发出定位请求；不在画布页时先跳画布页，画布加载完成后消费该请求
    requestFocus(hit.entityType, hit.entityId);
    if (route.path !== '/') navigate('/');
  };

  if (!projectId) return null;

  return (
    <div className="global-search" ref={rootRef}>
      <input
        ref={inputRef}
        className="input global-search__input"
        placeholder="搜索需求 / 任务（Ctrl+K）"
        value={keyword}
        onChange={(e) => {
          setKeyword(e.target.value);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            setOpen(false);
            inputRef.current?.blur();
          }
          if (e.key === 'Enter' && hits.length > 0) onSelect(hits[0]);
        }}
        aria-label="全局搜索"
      />
      {open && keyword.trim() && (
        <div className="global-search__dropdown">
          {hits.length === 0 && <div className="global-search__empty">无匹配的需求或任务</div>}
          {hits.map((h) => (
            <button
              key={`${h.entityType}:${h.entityId}`}
              className="global-search__item"
              onClick={() => onSelect(h)}
            >
              <span aria-hidden="true">{entityIcon(h.entityType)}</span>
              <span className="global-search__item-type">{entityLabel(h.entityType)}</span>
              <span className="global-search__item-title">{h.title}</span>
              <StatusBadge status={h.status} size="small" />
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
