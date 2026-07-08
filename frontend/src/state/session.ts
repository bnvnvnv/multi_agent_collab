/**
 * 会话状态（zustand + localStorage 持久化）：API Key、当前账户、当前项目。
 * 只持久化 apiKey 与 projectId；账户信息每次启动经 GET /accounts/me 重新拉取。
 */
import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import type { Account } from '../api/types';

interface SessionState {
  /** 登录页输入或注册返回的裸 API Key（仅存本地，绝不回显到界面日志） */
  apiKey: string | null;
  /** 当前账户（来自 GET /accounts/me，不持久化） */
  account: Account | null;
  /** 当前选中项目 id */
  projectId: string | null;
  /** 会话失效说明（401 被踢出时写入，登录页展示一次，重新登录即清除） */
  authNotice: string | null;
  setApiKey: (key: string | null) => void;
  setAccount: (account: Account | null) => void;
  setProject: (projectId: string | null) => void;
  setAuthNotice: (notice: string | null) => void;
  /** 退出登录：清空会话（含持久化的 key） */
  logout: () => void;
}

export const useSessionStore = create<SessionState>()(
  persist(
    (set) => ({
      apiKey: null,
      account: null,
      projectId: null,
      authNotice: null,
      // 重新登录（写入新 key）即清除失效说明
      setApiKey: (apiKey) => set({ apiKey, authNotice: null }),
      setAccount: (account) => set({ account }),
      setProject: (projectId) => set({ projectId }),
      setAuthNotice: (authNotice) => set({ authNotice }),
      logout: () => set({ apiKey: null, account: null, projectId: null }),
    }),
    {
      name: 'macs-session',
      partialize: (s) => ({ apiKey: s.apiKey, projectId: s.projectId }),
    },
  ),
);
