/**
 * 全局搜索框（顶部栏，P0-9 / §10-8 全对象扩展）：Ctrl+K 聚焦；
 * 前端内存过滤当前项目的 需求/功能点/任务/问题/变更请求，支持短编号直达
 * （REQ-12 / FEAT-3 / TASK-47 / ISS-9 / CR-5）。
 * 命中项点击：画布实体（需求/功能点/任务）→ 图谱定位 + 抽屉；
 * 问题 → 直接开抽屉；变更请求 → 治理页。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import * as api from '../../api/client';
import { navigate, useHashRoute } from '../../hooks/useHashRoute';
import { useCanvasStore } from '../../state/canvas';
import { useSessionStore } from '../../state/session';
import StatusBadge from '../StatusBadge/StatusBadge';
import EntityIcon from '../EntityIcon';
import { entityLabel } from '../Canvas/canvasMapping';
import { entityRef, parseRefQuery } from '../../utils/refs';

interface SearchHit {
  entityType: 'requirement' | 'feature' | 'task' | 'issue' | 'change_request';
  entityId: string;
  title: string;
  status: string;
  seq?: number | null;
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
  // 功能点/问题/变更请求：仅在开始输入后才拉取（顶栏常驻组件不做冷加载）
  const searching = keyword.trim().length > 0;
  const featQuery = useQuery({
    queryKey: ['features', projectId],
    queryFn: () => api.listFeatures(projectId!),
    enabled: !!projectId && searching,
  });
  const issueQuery = useQuery({
    queryKey: ['issues', projectId, 'search'],
    queryFn: () => api.listIssues({ projectId: projectId!, pageSize: 100 }),
    enabled: !!projectId && searching,
  });
  const crQuery = useQuery({
    queryKey: ['change-requests', projectId, 'search'],
    queryFn: () => api.listChangeRequests(projectId!),
    enabled: !!projectId && searching,
  });

  // 前端内存过滤：标题/概述关键字 + 短编号直达（TASK-47 / iss9 / cr-2）
  const hits = useMemo<SearchHit[]>(() => {
    const kw = keyword.trim().toLowerCase();
    if (!kw) return [];
    const refQuery = parseRefQuery(kw);
    const match = (s?: string | null) => !!s && s.toLowerCase().includes(kw);
    const matchRef = (entityType: string, seq?: number | null) =>
      !!refQuery && refQuery.entityType === entityType && refQuery.seq === seq;
    const collect = <T,>(
      items: T[] | undefined,
      entityType: SearchHit['entityType'],
      pick: (x: T) => { id: string; title: string; status: string; seq?: number | null; summary?: string | null },
    ): SearchHit[] =>
      (items ?? [])
        .map(pick)
        .filter((x) => match(x.title) || match(x.summary) || matchRef(entityType, x.seq))
        .map((x) => ({ entityType, entityId: x.id, title: x.title, status: x.status, seq: x.seq }));

    return [
      ...collect(reqQuery.data?.items, 'requirement', (r) => r),
      ...collect(featQuery.data?.items, 'feature', (f) => f),
      ...collect(taskQuery.data?.items, 'task', (t) => t),
      ...collect(issueQuery.data?.items, 'issue', (i) => ({ id: i.id, title: i.title, status: i.status, seq: i.seq })),
      ...collect(crQuery.data?.items, 'change_request', (c) => ({ id: c.id, title: c.title, status: c.status, seq: c.seq })),
    ].slice(0, 12);
  }, [keyword, reqQuery.data, taskQuery.data, featQuery.data, issueQuery.data, crQuery.data]);

  const openDrawer = useCanvasStore((s) => s.openDrawer);
  const onSelect = (hit: SearchHit) => {
    setOpen(false);
    setKeyword('');
    if (hit.entityType === 'change_request') {
      navigate('/governance');
      return;
    }
    if (hit.entityType === 'issue') {
      // Issue 不在画布上：直接开抽屉（抽屉挂在图谱/任务池页）
      openDrawer({ entityType: 'issue', entityId: hit.entityId, label: hit.title, status: hit.status });
      if (route.path !== '/graph' && route.path !== '/work') navigate('/graph');
      return;
    }
    // 画布实体：发出定位请求；不在图谱页时先跳图谱页，画布加载完成后消费该请求
    requestFocus(hit.entityType, hit.entityId);
    if (route.path !== '/graph') navigate('/graph');
  };

  if (!projectId) return null;

  return (
    <div className="global-search" ref={rootRef}>
      <input
        ref={inputRef}
        className="input global-search__input"
        placeholder="搜索需求 / 任务 / 问题 / TASK-47（Ctrl+K）"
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
          {hits.length === 0 && <div className="global-search__empty">无匹配对象（支持 REQ / FEAT / TASK / ISS / CR 短编号直达）</div>}
          {hits.map((h) => (
            <button
              key={`${h.entityType}:${h.entityId}`}
              className="global-search__item"
              onClick={() => onSelect(h)}
            >
              <EntityIcon entityType={h.entityType} />
              {h.seq != null ? (
                <span className="ref-badge">{entityRef(h.entityType, h.seq)}</span>
              ) : (
                <span className="global-search__item-type">{entityLabel(h.entityType)}</span>
              )}
              <span className="global-search__item-title">{h.title}</span>
              <StatusBadge status={h.status} size="small" />
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
