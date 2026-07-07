/**
 * API Key 管理页：列出当前账户的 Key（不含裸 key）、创建新 Key（明文仅展示一次）、
 * 吊销 Key（关键操作需确认）。
 */
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as api from '../api/client';
import type { ApiKeyInfo } from '../api/types';
import StatusBadge from '../components/StatusBadge/StatusBadge';
import { formatDateTime, formatRelative } from '../utils/time';

export default function ApiKeyManagementPage() {
  const queryClient = useQueryClient();
  const [name, setName] = useState('');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  /** 新建成功的 Key（rawKey 仅此一次展示） */
  const [createdKey, setCreatedKey] = useState<ApiKeyInfo | null>(null);
  const [copied, setCopied] = useState(false);

  const query = useQuery({ queryKey: ['api-keys'], queryFn: api.listApiKeys });

  const createMutation = useMutation({
    mutationFn: () => api.createApiKey(name.trim()),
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
        <label className="form-label" htmlFor="key-name">新建 Key 名称</label>
        <div className="form-row">
          <input
            id="key-name"
            className="input"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="例如：dev-agent-key"
            onKeyDown={(e) => e.key === 'Enter' && name.trim() && createMutation.mutate()}
          />
          <button
            className="btn btn--primary"
            disabled={!name.trim() || createMutation.isPending}
            onClick={() => createMutation.mutate()}
          >
            {createMutation.isPending ? '创建中…' : '创建 Key'}
          </button>
        </div>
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
