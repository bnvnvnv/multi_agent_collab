/**
 * 主题状态（UI 设计系统 §8）：跟随系统 + 顶栏手动切换，存 localStorage。
 * 解析后的 light/dark 恒定写在 <html data-theme>，CSS 只需 [data-theme="dark"] 覆盖。
 */
import { create } from 'zustand';

export type ThemeMode = 'system' | 'light' | 'dark';
export type ResolvedTheme = 'light' | 'dark';

const STORAGE_KEY = 'collab-theme';
const media = window.matchMedia('(prefers-color-scheme: dark)');

function systemTheme(): ResolvedTheme {
  return media.matches ? 'dark' : 'light';
}

function resolve(mode: ThemeMode): ResolvedTheme {
  return mode === 'system' ? systemTheme() : mode;
}

function apply(mode: ThemeMode): ResolvedTheme {
  const resolved = resolve(mode);
  document.documentElement.dataset.theme = resolved;
  return resolved;
}

interface ThemeState {
  mode: ThemeMode;
  resolved: ResolvedTheme;
  /** 循环切换：system → light → dark → system */
  cycle: () => void;
  setMode: (mode: ThemeMode) => void;
}

const initialMode = ((): ThemeMode => {
  const saved = localStorage.getItem(STORAGE_KEY);
  return saved === 'light' || saved === 'dark' || saved === 'system' ? saved : 'system';
})();

export const useThemeStore = create<ThemeState>()((set, get) => ({
  mode: initialMode,
  resolved: apply(initialMode),
  cycle: () => {
    const order: ThemeMode[] = ['system', 'light', 'dark'];
    const next = order[(order.indexOf(get().mode) + 1) % order.length];
    get().setMode(next);
  },
  setMode: (mode) => {
    localStorage.setItem(STORAGE_KEY, mode);
    set({ mode, resolved: apply(mode) });
  },
}));

// 跟随系统：mode=system 时响应系统主题变化
media.addEventListener('change', () => {
  const { mode } = useThemeStore.getState();
  if (mode === 'system') useThemeStore.setState({ resolved: apply('system') });
});
