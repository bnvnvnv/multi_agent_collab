/**
 * 登录页：API Key 仅用于 POST /sessions 换取 HttpOnly Cookie，不进入全局状态或持久化存储。
 * 首次部署可携带 Bootstrap Token 注册账户；注册返回的 rawKey 仍只展示一次。
 */
import { useState } from 'react';
import * as api from '../api/client';
import type { RegisterResponse } from '../api/types';
import { navigate } from '../hooks/useHashRoute';
import { useSessionStore } from '../state/session';

type Mode = 'key' | 'register';

export default function LoginPage() {
  const establishSession = useSessionStore((s) => s.establishSession);
  const authNotice = useSessionStore((s) => s.authNotice);
  const [mode, setMode] = useState<Mode>('key');
  const [keyInput, setKeyInput] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [bootstrapToken, setBootstrapToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  /** 注册成功结果：rawKey 仅此一次展示 */
  const [registered, setRegistered] = useState<RegisterResponse | null>(null);
  const [copied, setCopied] = useState(false);

  /** raw Key 只存在于此组件内，服务端响应后立即从输入状态清除。 */
  const loginWithKey = async () => {
    const key = keyInput.trim();
    if (!key || busy) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const session = await api.createBrowserSession(key);
      setKeyInput('');
      establishSession(session.account);
      navigate('/');
    } catch (err) {
      setErrorMsg(err instanceof Error ? `登录失败：${err.message}` : '登录失败');
    } finally {
      setBusy(false);
    }
  };

  const register = async () => {
    const name = displayName.trim();
    if (!name || busy) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const result = await api.registerAccount(name, bootstrapToken.trim() || undefined);
      if (!result.apiKey.rawKey) throw new Error('服务端未返回初始 API Key，请使用新的请求重试');
      setBootstrapToken('');
      setRegistered(result);
    } catch (err) {
      setErrorMsg(err instanceof Error ? `注册失败：${err.message}` : '注册失败');
    } finally {
      setBusy(false);
    }
  };

  /** 用户确认已保存 rawKey 后，用它换取 Cookie 会话并立即卸载本页。 */
  const enterWithNewKey = async () => {
    const rawKey = registered?.apiKey.rawKey;
    if (!rawKey || busy) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const session = await api.createBrowserSession(rawKey);
      establishSession(session.account);
      navigate('/');
    } catch (err) {
      setErrorMsg(err instanceof Error ? `登录失败：${err.message}` : '登录失败');
    } finally {
      setBusy(false);
    }
  };

  const copyKey = async () => {
    if (!registered?.apiKey.rawKey) return;
    try {
      await navigator.clipboard.writeText(registered.apiKey.rawKey);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      /* 剪贴板不可用时用户可手动选择复制 */
    }
  };

  return (
    <div className="login-page">
      <div className="login-card card">
        <h1 className="login-card__title">多 Agent 协作开发系统</h1>
        <p className="login-card__sub">研发协作驾驶舱 · 无限画布</p>

        {/* 401 被踢出的原因说明（重新登录即清除），避免"静默回到登录页"没人知道发生了什么 */}
        {authNotice && <div className="form-error">{authNotice}</div>}

        {registered ? (
          // 注册成功：展示 rawKey 一次
          <div className="login-rawkey">
            <p className="login-rawkey__warn">
              账户「{registered.account.displayName}」创建成功。以下是你的 API Key 明文，
              <strong>仅此一次展示</strong>，请立即复制并妥善保存（服务端只保存哈希，丢失无法找回）。
            </p>
            <code className="login-rawkey__code">{registered.apiKey.rawKey}</code>
            <div className="login-card__actions">
              <button className="btn" onClick={copyKey}>{copied ? '已复制' : '复制 Key'}</button>
              <button className="btn btn--primary" disabled={busy} onClick={enterWithNewKey}>
                {busy ? '正在登录…' : '我已保存，进入系统'}
              </button>
            </div>
            {errorMsg && <div className="form-error">{errorMsg}</div>}
          </div>
        ) : (
          <>
            <div className="login-tabs">
              <button className={`login-tab${mode === 'key' ? ' is-active' : ''}`} onClick={() => setMode('key')}>
                使用 API Key
              </button>
              <button className={`login-tab${mode === 'register' ? ' is-active' : ''}`} onClick={() => setMode('register')}>
                注册新账户
              </button>
            </div>

            {mode === 'key' ? (
              <div className="login-form">
                <label className="form-label" htmlFor="login-key">API Key</label>
                <input
                  id="login-key"
                  className="input"
                  type="password"
                  placeholder="mac_..."
                  value={keyInput}
                  onChange={(e) => setKeyInput(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && loginWithKey()}
                  autoComplete="off"
                />
                <button className="btn btn--primary" disabled={busy || !keyInput.trim()} onClick={loginWithKey}>
                  {busy ? '校验中…' : '进入系统'}
                </button>
              </div>
            ) : (
              <div className="login-form">
                <label className="form-label" htmlFor="login-name">账户展示名</label>
                <input
                  id="login-name"
                  className="input"
                  placeholder="例如：pengfei / dev-agent-1"
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && register()}
                />
                <label className="form-label" htmlFor="bootstrap-token">Bootstrap Token</label>
                <input
                  id="bootstrap-token"
                  className="input"
                  type="password"
                  placeholder="首次部署时填写"
                  value={bootstrapToken}
                  onChange={(e) => setBootstrapToken(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && register()}
                  autoComplete="off"
                />
                <button className="btn btn--primary" disabled={busy || !displayName.trim()} onClick={register}>
                  {busy ? '创建中…' : '创建账户并签发 Key'}
                </button>
              </div>
            )}
            {errorMsg && <div className="form-error">{errorMsg}</div>}
          </>
        )}
      </div>
    </div>
  );
}
