/**
 * API Key 管理页：列出当前账户的 Key（不含裸 key）、创建新 Key（明文仅展示一次）、
 * 吊销 Key（关键操作需确认）。
 */
import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as api from '../api/client';
import type { ApiKeyInfo } from '../api/types';
import StatusBadge from '../components/StatusBadge/StatusBadge';
import { formatDateTime, formatRelative } from '../utils/time';
import { useSessionStore } from '../state/session';

const KEY_PRESETS = {
  developer: {
    label: '开发 Agent',
    scopes: [
      'project:read', 'repository:read', 'requirement:read', 'feature:read', 'design:read', 'contract:read',
      'task:read', 'task:claim', 'task:update', 'changeset:read', 'changeset:create', 'issue:read', 'issue:update',
    ],
  },
  reviewer: {
    label: '评审 Agent',
    scopes: [
      'project:read', 'requirement:read', 'feature:read', 'design:read', 'contract:read', 'task:read',
      'changeset:read', 'test_case:read', 'test_run:read', 'review:read', 'review:create',
      'issue:read', 'issue:create', 'issue:update',
    ],
  },
  tester: {
    label: '测试 Agent',
    scopes: [
      'project:read', 'requirement:read', 'feature:read', 'design:read', 'contract:read', 'task:read',
      'changeset:read', 'test_case:read', 'test_case:create', 'test_run:read', 'test_run:create', 'test_run:update',
      'issue:read', 'issue:create',
    ],
  },
  ci: {
    label: 'CI Runner',
    scopes: ['project:read', 'repository:read', 'task:read', 'changeset:read', 'test_case:read', 'ci_run:create', 'test_run:create'],
  },
} as const;

type KeyPreset = keyof typeof KEY_PRESETS;

function defaultExpiryDate(): string {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + 30);
  return date.toISOString().slice(0, 10);
}

export default function ApiKeyManagementPage() {
  const queryClient = useQueryClient();
  const currentProjectId = useSessionStore((state) => state.projectId);
  const [name, setName] = useState('');
  const [preset, setPreset] = useState<KeyPreset>('developer');
  const [expiresOn, setExpiresOn] = useState(defaultExpiryDate);
  const [projectIds, setProjectIds] = useState<string[]>(currentProjectId ? [currentProjectId] : []);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  /** 新建成功的 Key（rawKey 仅此一次展示） */
  const [createdKey, setCreatedKey] = useState<ApiKeyInfo | null>(null);
  const [copied, setCopied] = useState(false);

  const query = useQuery({ queryKey: ['api-keys'], queryFn: api.listApiKeys });
  const projectsQuery = useQuery({ queryKey: ['projects'], queryFn: api.listProjects });
  const projectNames = useMemo(
    () => new Map((projectsQuery.data?.items ?? []).map((project) => [project.id, project.name])),
    [projectsQuery.data],
  );

  useEffect(() => {
    if (projectIds.length === 0 && currentProjectId) setProjectIds([currentProjectId]);
  }, [currentProjectId, projectIds.length]);

  const createMutation = useMutation({
    mutationFn: () => api.createApiKey({
      name: name.trim(),
      scopes: [...KEY_PRESETS[preset].scopes],
      projectIds,
      expiresAt: new Date(`${expiresOn}T23:59:59.999Z`).toISOString(),
    }),
    onSuccess: (key) => {
      setCreatedKey(key);
      setName('');
      setErrorMsg(null);
      queryClient.invalidateQueries({ queryKey: ['api-keys'] });
    },
    onError: (err) => setErrorMsg(err instanceof Error ? err.message : '创建失败'),
  });

  const revokeMutation = useMutation({
    mutationFn: (id: string) => api.revokeApiKey(id),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['api-keys'] }),
    onError: (err) => setErrorMsg(err instanceof Error ? err.message : '吊销失败'),
  });

  const copyRawKey = async () => {
    if (!createdKey?.rawKey) return;
    try {
      await navigator.clipboard.writeText(createdKey.rawKey);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      /* 剪贴板不可用时可手动复制 */
    }
  };

  return (
    <div className="page">
      <div className="page__head">
        <h2>API Key 管理</h2>
      </div>

      <div className="card form-card">
        <label className="form-label" htmlFor="key-name">新建 Key</label>
        <div className="form-row">
          <input
            id="key-name"
            className="input"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="例如：dev-agent-key"
            onKeyDown={(e) => e.key === 'Enter' && name.trim() && expiresOn && projectIds.length > 0 && createMutation.mutate()}
          />
          <select
            className="input key-preset-select"
            aria-label="权限预设"
            value={preset}
            onChange={(event) => setPreset(event.target.value as KeyPreset)}
          >
            {Object.entries(KEY_PRESETS).map(([value, item]) => (
              <option key={value} value={value}>{item.label}</option>
            ))}
          </select>
          <input
            className="input key-expiry-input"
            type="date"
            aria-label="过期日期"
            min={new Date().toISOString().slice(0, 10)}
            value={expiresOn}
            onChange={(event) => setExpiresOn(event.target.value)}
          />
          <button
            className="btn btn--primary"
            disabled={!name.trim() || !expiresOn || projectIds.length === 0 || createMutation.isPending}
            onClick={() => createMutation.mutate()}
          >
            {createMutation.isPending ? '创建中…' : '创建 Key'}
          </button>
        </div>
        <fieldset className="key-projects" disabled={projectsQuery.isLoading || createMutation.isPending}>
          <legend>可访问项目</legend>
          {(projectsQuery.data?.items ?? []).map((project) => (
            <label key={project.id} className="key-projects__item">
              <input
                type="checkbox"
                checked={projectIds.includes(project.id)}
                onChange={(event) => setProjectIds((selected) => (
                  event.target.checked
                    ? [...new Set([...selected, project.id])]
                    : selected.filter((id) => id !== project.id)
                ))}
              />
              <span>{project.name}</span>
            </label>
          ))}
          {!projectsQuery.isLoading && (projectsQuery.data?.items.length ?? 0) === 0 && (
            <span className="page-hint">当前账户没有可授权项目</span>
          )}
        </fieldset>
        <div className="key-scope-preview">{KEY_PRESETS[preset].scopes.join('  ·  ')}</div>
        {errorMsg && <div className="form-error">{errorMsg}</div>}
        {createdKey?.rawKey && (
          <div className="login-rawkey">
            <p className="login-rawkey__warn">
              Key「{createdKey.name}」已创建。明文 <strong>仅此一次展示</strong>，请立即保存：
            </p>
            <code className="login-rawkey__code">{createdKey.rawKey}</code>
            <div className="form-row">
              <button className="btn" onClick={copyRawKey}>{copied ? '已复制' : '复制'}</button>
              <button className="btn" onClick={() => setCreatedKey(null)}>我已保存，关闭</button>
            </div>
          </div>
        )}
      </div>

      {query.isLoading && <div className="page-hint">加载中…</div>}
      {query.isError && (
        <div className="page-hint">
          加载失败：{query.error instanceof Error ? query.error.message : '未知错误'}
          <button className="btn btn--sm" onClick={() => query.refetch()}>重试</button>
        </div>
      )}
      {query.data && (
        <table className="table">
          <thead>
            <tr>
              <th>名称</th>
              <th>状态</th>
              <th>权限范围</th>
              <th>项目</th>
              <th>创建时间</th>
              <th>最近使用</th>
              <th>过期时间</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {query.data.items.map((k) => (
              <tr key={k.id}>
                <td>{k.name}</td>
                <td><StatusBadge status={k.status} size="small" /></td>
                <td>{(k.scopes ?? []).join(', ') || '-'}</td>
                <td>{(k.projectIds ?? []).map((id) => projectNames.get(id) ?? id.slice(0, 8)).join(', ') || '-'}</td>
                <td>{formatDateTime(k.createdAt)}</td>
                <td>{k.lastUsedAt ? formatRelative(k.lastUsedAt) : '从未使用'}</td>
                <td>{k.expiresAt ? formatDateTime(k.expiresAt) : '永不过期'}</td>
                <td>
                  {k.status === 'active' && (
                    <button
                      className="btn btn--sm btn--danger"
                      disabled={revokeMutation.isPending}
                      onClick={() => {
                        // 关键操作确认（不可恢复）
                        if (window.confirm(`确定吊销 Key「${k.name}」吗？使用该 Key 的 Agent 将立即失去访问权限。`)) {
                          revokeMutation.mutate(k.id);
                        }
                      }}
                    >
                      吊销
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
