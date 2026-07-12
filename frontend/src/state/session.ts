/**
 * 浏览器会话状态：只记录服务端 HttpOnly Session 是否已验证，不保存任何凭证明文。
 * localStorage 仅持久化当前项目偏好；账户信息和登录状态每次启动都由服务端确认。
 */
import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import type { Account } from '../api/types';

const LEGACY_STORAGE_KEY = 'macs-session';

// v0.3 曾把 raw API Key 写入该键。升级后立即删除，避免旧凭证继续留在浏览器存储中。
if (typeof window !== 'undefined') {
  window.localStorage.removeItem(LEGACY_STORAGE_KEY);
}

interface SessionState {
  /** HttpOnly Session 已通过服务端验证。 */
  authenticated: boolean;
  /** 启动时的 Cookie 会话探测已经结束，防止登录页闪烁。 */
  authChecked: boolean;
  /** 当前账户（来自 POST /sessions 或 GET /accounts/me，不持久化）。 */
  account: Account | null;
  /** 当前选中项目 id（非敏感偏好，可持久化）。 */
  projectId: string | null;
  /** 会话失效说明（401 时写入，登录成功后清除）。 */
  authNotice: string | null;
  establishSession: (account: Account) => void;
  finishAuthCheck: () => void;
  setProject: (projectId: string | null) => void;
  setAuthNotice: (notice: string | null) => void;
  /** 清空浏览器内的会话投影；服务端撤销由 API client 负责。 */
  logout: (notice?: string | null) => void;
}

export const useSessionStore = create<SessionState>()(
  persist(
    (set) => ({
      authenticated: false,
      authChecked: false,
      account: null,
      projectId: null,
      authNotice: null,
      establishSession: (account) => set({
        authenticated: true,
        authChecked: true,
        account,
        authNotice: null,
      }),
      finishAuthCheck: () => set({ authChecked: true }),
      setProject: (projectId) => set({ projectId }),
      setAuthNotice: (authNotice) => set({ authNotice }),
      logout: (authNotice = null) => set({
        authenticated: false,
        authChecked: true,
        account: null,
        projectId: null,
        authNotice,
      }),
    }),
    {
      name: 'macs-preferences',
      partialize: (state) => ({ projectId: state.projectId }),
    },
  ),
);
