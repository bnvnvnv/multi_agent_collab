/**
 * 全局轻量 UI 状态（zustand）：Toast 队列 + 新建项目 Modal 开关。
 * 组件外也可直接调用 toast()/toastApiError() 便捷函数（如 mutation onError）。
 */
import { create } from 'zustand';
import { ApiError } from '../api/client';

export type ToastTone = 'info' | 'success' | 'error';

export interface ToastItem {
  id: number;
  tone: ToastTone;
  message: string;
}

interface UiState {
  toasts: ToastItem[];
  /** 新建项目 Modal（顶部栏与空状态共用） */
  projectModalOpen: boolean;
  pushToast: (message: string, tone?: ToastTone) => void;
  dismissToast: (id: number) => void;
  setProjectModalOpen: (open: boolean) => void;
}

let toastSeq = 0;

export const useUiStore = create<UiState>()((set) => ({
  toasts: [],
  projectModalOpen: false,
  pushToast: (message, tone = 'info') => {
    const id = ++toastSeq;
    set((s) => ({ toasts: [...s.toasts, { id, tone, message }].slice(-5) }));
    // 5s 后自动消失
    window.setTimeout(() => {
      set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
    }, 5000);
  },
  dismissToast: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),
  setProjectModalOpen: (projectModalOpen) => set({ projectModalOpen }),
}));

/** 便捷函数：组件外直接弹 toast */
export function toast(message: string, tone: ToastTone = 'info'): void {
  useUiStore.getState().pushToast(message, tone);
}

/** 统一错误 toast：ApiError 展示 code + message */
export function toastApiError(err: unknown, prefix?: string): void {
  const head = prefix ? `${prefix}：` : '';
  if (err instanceof ApiError) {
    toast(`${head}[${err.code}] ${err.message}`, 'error');
  } else {
    toast(`${head}${err instanceof Error ? err.message : '未知错误'}`, 'error');
  }
}
