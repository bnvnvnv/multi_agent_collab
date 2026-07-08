/**
 * 登录页：两种方式进入系统——
 * 1. 输入已有 API Key（经 GET /accounts/me 校验有效性）；
 * 2. 注册新账户（POST /accounts），rawKey 仅展示一次并提示保存。
 */
import { useState } from 'react';
import * as api from '../api/client';
import type { RegisterResponse } from '../api/types';
import { navigate } from '../hooks/useHashRoute';
import { useSessionStore } from '../state/session';

type Mode = 'key' | 'register';

export default function LoginPage() {
  const setApiKey = useSessionStore((s) => s.setApiKey);
  const setAccount = useSessionStore((s) => s.setAccount);
  const authNotice = useSessionStore((s) => s.authNotice);
  const [mode, setMode] = useState<Mode>('key');
  const [keyInput, setKeyInput] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  /** 注册成功结果：rawKey 仅此一次展示 */
  const [registered, setRegistered] = useState<RegisterResponse | null>(null);
  const [copied, setCopied] = useState(false);

  /** 用输入的 key 校验并登录 */
  const loginWithKey = async () => {
    const key = keyInput.trim();
    if (!key) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const account = await api.getMe(key); // 校验通过才写入会话
      setApiKey(key);
      setAccount(account);
      navigate('/');
    } catch (err) {
      setErrorMsg(err instanceof Error ? `Key 校验失败：${err.message}` : 'Key 校验失败');
    } finally {
      setBusy(false);
    }
  };

  const register = async () => {
    const name = displayName.trim();
    if (!name) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      setRegistered(await api.registerAccount(name));
    } catch (err) {
      setErrorMsg(err instanceof Error ? `注册失败：${err.message}` : '注册失败');
    } finally {
      setBusy(false);
    }
  };

  /** 用户确认已保存 rawKey 后进入系统 */
  const enterWithNewKey = () => {
    if (!registered?.apiKey.rawKey) return;
    setApiKey(registered.apiKey.rawKey);
    setAccount(registered.account);
    navigate('/');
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
              <button className="btn btn--primary" onClick={enterWithNewKey}>我已保存，进入系统</button>
            </div>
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
