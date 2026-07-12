import { useEffect, useId, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import * as api from '../../api/client';
import type { SearchEntityType, SearchResultItem } from '../../api/types';
import { navigate, useHashRoute } from '../../hooks/useHashRoute';
import { useCanvasStore } from '../../state/canvas';
import { useSessionStore } from '../../state/session';
import StatusBadge from '../StatusBadge/StatusBadge';
import EntityIcon from '../EntityIcon';
import { entityLabel } from '../Canvas/canvasMapping';
import { entityRef } from '../../utils/refs';

const SEARCH_TYPES: SearchEntityType[] = ['requirement', 'feature', 'task', 'issue', 'change_request'];
const SEARCH_DEBOUNCE_MS = 250;

export type SearchKeyboardAction =
  | { type: 'activate'; index: number }
  | { type: 'select'; index: number }
  | { type: 'close' }
  | null;

export function searchKeyboardAction(
  key: string,
  activeIndex: number,
  resultCount: number,
): SearchKeyboardAction {
  if (key === 'Escape') return { type: 'close' };
  if (resultCount === 0) return null;
  if (key === 'ArrowDown') {
    return { type: 'activate', index: activeIndex < resultCount - 1 ? activeIndex + 1 : 0 };
  }
  if (key === 'ArrowUp') {
    return { type: 'activate', index: activeIndex > 0 ? activeIndex - 1 : resultCount - 1 };
  }
  if (key === 'Enter') return { type: 'select', index: activeIndex >= 0 ? activeIndex : 0 };
  return null;
}

export default function GlobalSearch() {
  const projectId = useSessionStore((state) => state.projectId);
  const requestFocus = useCanvasStore((state) => state.requestFocus);
  const openDrawer = useCanvasStore((state) => state.openDrawer);
  const route = useHashRoute();
  const inputRef = useRef<HTMLInputElement>(null);
  const activeOptionRef = useRef<HTMLButtonElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const generatedId = useId().replace(/:/g, '');
  const listboxId = `global-search-${generatedId}`;
  const [keyword, setKeyword] = useState('');
  const [debouncedKeyword, setDebouncedKeyword] = useState('');
  const [activeIndex, setActiveIndex] = useState(-1);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const trimmed = keyword.trim();
    if (!trimmed) {
      setDebouncedKeyword('');
      return;
    }
    const timer = window.setTimeout(() => setDebouncedKeyword(trimmed), SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [keyword]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        inputRef.current?.focus();
        setOpen(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    const onPointerDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false);
        setActiveIndex(-1);
      }
    };
    window.addEventListener('mousedown', onPointerDown);
    return () => window.removeEventListener('mousedown', onPointerDown);
  }, []);

  useEffect(() => setActiveIndex(-1), [debouncedKeyword, projectId]);

  const trimmedKeyword = keyword.trim();
  const isDebouncing = trimmedKeyword !== debouncedKeyword;
  const searchQuery = useQuery({
    queryKey: ['global-search', projectId, debouncedKeyword, SEARCH_TYPES],
    queryFn: ({ signal }) => api.searchEntities({
      projectId: projectId!,
      q: debouncedKeyword,
      types: SEARCH_TYPES,
      limit: 12,
    }, signal),
    enabled: Boolean(projectId && debouncedKeyword),
    retry: false,
  });

  const hits = !isDebouncing ? (searchQuery.data?.items ?? []) : [];
  const loading = Boolean(trimmedKeyword) && (
    isDebouncing || searchQuery.isPending || (searchQuery.isFetching && !searchQuery.data)
  );
  const failed = !isDebouncing && searchQuery.isError;
  const panelOpen = open && Boolean(trimmedKeyword);

  useEffect(() => {
    if (!panelOpen || activeIndex < 0) return;
    activeOptionRef.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [activeIndex, panelOpen]);

  const onSelect = (hit: SearchResultItem) => {
    setOpen(false);
    setKeyword('');
    setDebouncedKeyword('');
    setActiveIndex(-1);
    if (hit.entityType === 'change_request') {
      navigate(`/governance?cr=${encodeURIComponent(hit.entityId)}`);
      return;
    }
    if (hit.entityType === 'issue') {
      openDrawer({ entityType: 'issue', entityId: hit.entityId, label: hit.title, status: hit.status });
      if (route.path !== '/graph' && route.path !== '/work') navigate('/graph');
      return;
    }
    requestFocus(hit.entityType, hit.entityId);
    if (route.path !== '/graph') navigate('/graph');
  };

  if (!projectId) return null;

  const activeOptionId = activeIndex >= 0 && hits[activeIndex]
    ? `${listboxId}-option-${activeIndex}`
    : undefined;

  return (
    <div className="global-search" ref={rootRef}>
      <input
        ref={inputRef}
        className="input global-search__input"
        placeholder="搜索需求、任务、问题或短编号"
        value={keyword}
        role="combobox"
        aria-label="全局搜索"
        aria-autocomplete="list"
        aria-expanded={panelOpen}
        aria-controls={panelOpen ? listboxId : undefined}
        aria-activedescendant={activeOptionId}
        aria-busy={loading}
        onChange={(event) => {
          setKeyword(event.target.value);
          setActiveIndex(-1);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onKeyDown={(event) => {
          const action = searchKeyboardAction(event.key, activeIndex, hits.length);
          if (!action) return;
          event.preventDefault();
          if (action.type === 'close') {
            setOpen(false);
            setActiveIndex(-1);
          } else if (action.type === 'activate') {
            setOpen(true);
            setActiveIndex(action.index);
          } else {
            onSelect(hits[action.index]);
          }
        }}
      />
      {panelOpen && (
        <div className="global-search__dropdown">
          {loading && (
            <div className="global-search__empty" role="status" aria-live="polite">搜索中...</div>
          )}
          {!loading && failed && (
            <div className="global-search__empty" role="alert">搜索暂时不可用</div>
          )}
          {!loading && !failed && hits.length === 0 && (
            <div className="global-search__empty" role="status" aria-live="polite">未找到匹配结果</div>
          )}
          <div id={listboxId} role="listbox" aria-label="搜索结果" aria-busy={loading}>
            {!loading && !failed && hits.map((hit, index) => {
              const ref = entityRef(hit.entityType, hit.seq);
              const active = index === activeIndex;
              return (
                <button
                  ref={active ? activeOptionRef : undefined}
                  key={`${hit.entityType}:${hit.entityId}`}
                  id={`${listboxId}-option-${index}`}
                  className="global-search__item"
                  role="option"
                  aria-selected={active}
                  aria-label={`${ref ?? entityLabel(hit.entityType)} ${hit.title}`}
                  tabIndex={-1}
                  data-active={active || undefined}
                  onMouseDown={(event) => event.preventDefault()}
                  onMouseEnter={() => setActiveIndex(index)}
                  onClick={() => onSelect(hit)}
                >
                  <EntityIcon entityType={hit.entityType} />
                  {ref ? (
                    <span className="ref-badge">{ref}</span>
                  ) : (
                    <span className="global-search__item-type">{entityLabel(hit.entityType)}</span>
                  )}
                  <span className="global-search__item-title">{hit.title}</span>
                  <StatusBadge status={hit.status} size="small" />
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
