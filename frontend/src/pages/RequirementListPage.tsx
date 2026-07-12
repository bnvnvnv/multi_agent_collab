/**
 * 需求列表页：查看/创建需求；点击"在画布中查看"跳回主工作台并打开详情抽屉
 * （列表页与画布页可互相跳转）。
 */
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as api from '../api/client';
import { PrioBadge, RefBadge } from '../components/RefBadge';
import StatusBadge from '../components/StatusBadge/StatusBadge';
import { navigate } from '../hooks/useHashRoute';
import { useCanvasStore } from '../state/canvas';
import { useSessionStore } from '../state/session';
import { formatRelative } from '../utils/time';

export default function RequirementListPage() {
  const projectId = useSessionStore((s) => s.projectId);
  const openDrawer = useCanvasStore((s) => s.openDrawer);
  const queryClient = useQueryClient();
  const [showForm, setShowForm] = useState(false);
  const [title, setTitle] = useState('');
  const [summary, setSummary] = useState('');
  const [markdown, setMarkdown] = useState('');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const query = useQuery({
    queryKey: ['requirements', projectId],
    queryFn: () => api.listRequirements(projectId!),
    enabled: !!projectId,
  });

  const createMutation = useMutation({
    mutationFn: () =>
      api.createRequirement({
        projectId: projectId!,
        title: title.trim(),
        summary: summary.trim() || undefined,
        // markdown 为必填：为空时用标题生成最小文档
        markdown: markdown.trim() || `# ${title.trim()}\n\n（待补充）`,
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['requirements'] });
      queryClient.invalidateQueries({ queryKey: ['canvas'] });
      setTitle('');
      setSummary('');
      setMarkdown('');
      setShowForm(false);
      setErrorMsg(null);
    },
    onError: (err) => setErrorMsg(err instanceof Error ? err.message : '创建失败'),
  });

  if (!projectId) return <div className="page-hint">请先在顶部选择或创建一个项目</div>;

  return (
    <div className="page">
      <div className="page__head">
        <h2>需求列表</h2>
        <button className="btn btn--primary" onClick={() => setShowForm((v) => !v)}>
          {showForm ? '收起' : '新建需求'}
        </button>
      </div>

      {showForm && (
        <div className="card form-card">
          <label className="form-label" htmlFor="req-title">标题 *</label>
          <input id="req-title" className="input" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="需求标题" />
          <label className="form-label" htmlFor="req-summary">概述</label>
          <input id="req-summary" className="input" value={summary} onChange={(e) => setSummary(e.target.value)} placeholder="一句话概述（可选）" />
          <label className="form-label" htmlFor="req-md">Markdown 内容</label>
          <textarea
            id="req-md"
            className="input form-textarea"
            value={markdown}
            onChange={(e) => setMarkdown(e.target.value)}
            placeholder="# 需求背景&#10;&#10;## 验收标准&#10;- ..."
            spellCheck={false}
          />
          {errorMsg && <div className="form-error">{errorMsg}</div>}
          <div className="form-card__actions">
            <button
              className="btn btn--primary"
              disabled={!title.trim() || createMutation.isPending}
              onClick={() => createMutation.mutate()}
            >
              {createMutation.isPending ? '创建中…' : '创建'}
            </button>
          </div>
        </div>
      )}

      {query.isLoading && <div className="page-hint">加载中…</div>}
      {query.isError && (
        <div className="page-hint">
          加载失败：{query.error instanceof Error ? query.error.message : '未知错误'}
          <button className="btn btn--sm" onClick={() => query.refetch()}>重试</button>
        </div>
      )}

      {query.data && (
        <div className="req-list">
          {query.data.items.length === 0 && <div className="page-hint">暂无需求，点击右上角「新建需求」创建第一条</div>}
          {query.data.items.map((r) => (
            <div key={r.id} className="card req-item">
              <div className="req-item__main">
                <div className="req-item__title">
                  <RefBadge entityType="requirement" seq={r.seq} />
                  {r.title}
                </div>
                {r.summary && <div className="req-item__summary">{r.summary}</div>}
                <div className="req-item__meta">
                  <StatusBadge status={r.status} size="small" />
                  <PrioBadge priority={r.priority} />
                  <span className="chip num">v{r.version}</span>
                  {r.updatedAt && <span className="req-item__time">更新于 {formatRelative(r.updatedAt)}</span>}
                </div>
              </div>
              <div className="req-item__actions">
                <button
                  className="btn btn--sm btn--primary"
                  onClick={() => navigate(`/planning?requirement=${encodeURIComponent(r.id)}`)}
                >
                  继续编排
                </button>
                <button
                  className="btn btn--sm"
                  onClick={() => {
                    // 跳到图谱页并直接打开该需求详情抽屉
                    openDrawer({ entityType: 'requirement', entityId: r.id, label: r.title, status: r.status }, 'view');
                    navigate('/graph');
                  }}
                >
                  在图谱中查看
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
