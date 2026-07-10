/**
 * 画布 UI 状态（zustand）：选中节点 / 详情抽屉 / 在线 Agent / SSE 连接状态 /
 * 状态过滤 chips / 全局搜索的"定位到节点"请求。
 * 业务数据一律走 React Query，此处只放轻量交互态。
 */
import { create } from 'zustand';

/** 抽屉目标：来自画布节点或列表页点击 */
export interface DrawerTarget {
  entityType: string;
  entityId: string;
  label?: string;
  status?: string;
  /** 关联上下文（test_run/review/changeset 等需借助 taskId 经列表接口取单条） */
  taskId?: string;
}

export type DrawerMode = 'view' | 'edit';

/** 图谱状态过滤档位（工具栏 chips 与驾驶舱健康度章共用一套） */
export type CanvasFilter = 'all' | 'red' | 'active' | 'review' | 'ready';

/** 全局搜索的定位请求（画布加载完成后消费：setCenter + 2s 高亮） */
export interface FocusRequest {
  entityType: string;
  entityId: string;
  /** 时间戳保证同一目标可重复触发 */
  ts: number;
}

interface CanvasUIState {
  /** 当前选中（抽屉打开时非空） */
  selected: DrawerTarget | null;
  drawerMode: DrawerMode;
  /** 编辑器脏标记：抽屉内有未保存草稿（R2 P0-6：关闭/切换抽屉前必须确认） */
  editorDirty: boolean;
  /** 在线 Agent：展示名 -> 上线时间 ISO（由 agent.online/offline 事件维护） */
  onlineAgents: Record<string, string>;
  /** SSE 连接状态（底部状态栏展示） */
  sseConnected: boolean;
  /** 状态过滤（不匹配节点降透明度） */
  statusFilter: CanvasFilter;
  /** 待消费的节点定位请求 */
  focusRequest: FocusRequest | null;
  openDrawer: (target: DrawerTarget, mode?: DrawerMode) => void;
  closeDrawer: () => void;
  setDrawerMode: (mode: DrawerMode) => void;
  setEditorDirty: (dirty: boolean) => void;
  agentOnline: (name: string) => void;
  agentOffline: (name: string) => void;
  /** presence.snapshot：全量替换在线列表（连接/重连时校准） */
  setOnlineAgents: (names: string[]) => void;
  setSseConnected: (connected: boolean) => void;
  setStatusFilter: (filter: CanvasFilter) => void;
  requestFocus: (entityType: string, entityId: string) => void;
  clearFocusRequest: () => void;
}

const UNSAVED_PROMPT = '编辑器中有未保存的修改，离开将丢失草稿。确定离开吗？';

/** 脏保护统一入口：所有会卸载编辑器的动作（关闭/切换目标/退出编辑态）先经确认 */
function confirmDiscard(dirty: boolean): boolean {
  return !dirty || window.confirm(UNSAVED_PROMPT);
}

export const useCanvasStore = create<CanvasUIState>()((set) => ({
  selected: null,
  drawerMode: 'view',
  editorDirty: false,
  onlineAgents: {},
  sseConnected: false,
  statusFilter: 'all',
  focusRequest: null,
  openDrawer: (target, mode = 'view') =>
    set((s) => {
      // 打开同一目标且不改模式 = 无副作用；其余情况会卸载编辑器，需过脏保护
      const sameTarget = s.selected?.entityType === target.entityType && s.selected?.entityId === target.entityId;
      if (sameTarget && mode === s.drawerMode) return s;
      if (!confirmDiscard(s.editorDirty)) return s;
      return { selected: target, drawerMode: mode, editorDirty: false };
    }),
  closeDrawer: () =>
    set((s) => (confirmDiscard(s.editorDirty) ? { selected: null, drawerMode: 'view', editorDirty: false } : s)),
  setDrawerMode: (drawerMode) =>
    set((s) => {
      // 进入编辑态无损；退出编辑态（取消按钮）若有脏草稿需确认。保存成功路径由编辑器先清脏标记。
      if (drawerMode === 'view' && !confirmDiscard(s.editorDirty)) return s;
      return { drawerMode, editorDirty: drawerMode === 'edit' ? s.editorDirty : false };
    }),
  setEditorDirty: (editorDirty) => set({ editorDirty }),
  agentOnline: (name) =>
    set((s) => ({ onlineAgents: { ...s.onlineAgents, [name]: new Date().toISOString() } })),
  agentOffline: (name) =>
    set((s) => {
      const next = { ...s.onlineAgents };
      delete next[name];
      return { onlineAgents: next };
    }),
  setOnlineAgents: (names) =>
    set({ onlineAgents: Object.fromEntries(names.map((n) => [n, new Date().toISOString()])) }),
  setSseConnected: (sseConnected) => set({ sseConnected }),
  setStatusFilter: (statusFilter) => set({ statusFilter }),
  requestFocus: (entityType, entityId) =>
    set({ focusRequest: { entityType, entityId, ts: Date.now() } }),
  clearFocusRequest: () => set({ focusRequest: null }),
}));
