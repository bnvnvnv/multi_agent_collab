/**
 * 画布 UI 状态（zustand）：选中节点 / 详情抽屉 / 在线 Agent / SSE 连接状态。
 * 业务数据一律走 React Query，此处只放轻量交互态。
 */
import { create } from 'zustand';

/** 抽屉目标：来自画布节点或列表页点击 */
export interface DrawerTarget {
  entityType: string;
  entityId: string;
  label?: string;
  status?: string;
}

export type DrawerMode = 'view' | 'edit';

interface CanvasUIState {
  /** 当前选中（抽屉打开时非空） */
  selected: DrawerTarget | null;
  drawerMode: DrawerMode;
  /** 在线 Agent：展示名 -> 上线时间 ISO（由 agent.online/offline 事件维护） */
  onlineAgents: Record<string, string>;
  /** SSE 连接状态（底部状态栏展示） */
  sseConnected: boolean;
  openDrawer: (target: DrawerTarget, mode?: DrawerMode) => void;
  closeDrawer: () => void;
  setDrawerMode: (mode: DrawerMode) => void;
  agentOnline: (name: string) => void;
  agentOffline: (name: string) => void;
  setSseConnected: (connected: boolean) => void;
}

export const useCanvasStore = create<CanvasUIState>()((set) => ({
  selected: null,
  drawerMode: 'view',
  onlineAgents: {},
  sseConnected: false,
  openDrawer: (target, mode = 'view') => set({ selected: target, drawerMode: mode }),
  closeDrawer: () => set({ selected: null, drawerMode: 'view' }),
  setDrawerMode: (drawerMode) => set({ drawerMode }),
  agentOnline: (name) =>
    set((s) => ({ onlineAgents: { ...s.onlineAgents, [name]: new Date().toISOString() } })),
  agentOffline: (name) =>
    set((s) => {
      const next = { ...s.onlineAgents };
      delete next[name];
      return { onlineAgents: next };
    }),
  setSseConnected: (sseConnected) => set({ sseConnected }),
}));
