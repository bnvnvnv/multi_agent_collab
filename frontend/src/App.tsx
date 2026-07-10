/**
 * 应用外壳：轻量 hash 路由 + 顶部栏（项目选择/全局搜索/导航/账户）+ 页面分发。
 * 鉴权守卫：无 apiKey 一律渲染登录页；登录后启动全局 SSE 事件流。
 * 新建项目走正式 Modal 表单（替换 window.prompt/alert，P1）；全局 Toast 容器挂载于此。
 */
import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { LucideIcon } from 'lucide-react';
import { FileText, Inbox, LayoutDashboard, Monitor, Moon, Network, Scale, Settings, Sun } from 'lucide-react';
import * as api from './api/client';
import GlobalSearch from './components/Search/GlobalSearch';
import ToastContainer from './components/Toast/Toast';
import { useEventStream } from './hooks/useEventStream';
import { navigate, useHashRoute } from './hooks/useHashRoute';
import AgentActivityPage from './pages/AgentActivityPage';
import ApiKeyManagementPage from './pages/ApiKeyManagementPage';
import CanvasPage from './pages/CanvasPage';
import DashboardPage from './pages/DashboardPage';
import GovernancePage from './pages/GovernancePage';
import LoginPage from './pages/LoginPage';
import RequirementListPage from './pages/RequirementListPage';
import WorkPoolPage from './pages/WorkPoolPage';
import { useSessionStore } from './state/session';
import { useThemeStore, type ThemeMode } from './state/theme';
import { toast, useUiStore } from './state/ui';

/** 顶部导航（UI 重设计 §4 信息架构）：驾驶舱 / 图谱 / 任务池 / 需求 / 治理 / 设置 */
const NAV_ITEMS: Array<{ path: string; label: string; icon: LucideIcon }> = [
  { path: '/', label: '驾驶舱', icon: LayoutDashboard },
  { path: '/graph', label: '图谱', icon: Network },
  { path: '/work', label: '任务池', icon: Inbox },
  { path: '/requirements', label: '需求', icon: FileText },
  { path: '/governance', label: '治理', icon: Scale },
  { path: '/keys', label: '设置', icon: Settings },
];

/** 主题切换按钮：system → light → dark 循环 */
function ThemeToggle() {
  const mode = useThemeStore((s) => s.mode);
  const cycle = useThemeStore((s) => s.cycle);
  const icons: Record<ThemeMode, LucideIcon> = { system: Monitor, light: Sun, dark: Moon };
  const labels: Record<ThemeMode, string> = { system: '跟随系统', light: '浅色', dark: '深色' };
  const IconComp = icons[mode];
  return (
    <button className="btn theme-toggle" title={`主题：${labels[mode]}（点击切换）`} onClick={cycle} aria-label="切换主题">
      <IconComp />
    </button>
  );
}

/** 新建项目 Modal（顶部栏与空状态共用，经 ui store 打开） */
function ProjectCreateModal() {
  const open = useUiStore((s) => s.projectModalOpen);
  const setOpen = useUiStore((s) => s.setProjectModalOpen);
  const setProject = useSessionStore((s) => s.setProject);
  const queryClient = useQueryClient();
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);

  // 打开时聚焦名称输入框并清空上次表单
  useEffect(() => {
    if (open) {
      setName('');
      setDescription('');
      setErrorMsg(null);
      window.setTimeout(() => nameRef.current?.focus(), 0);
    }
  }, [open]);

  if (!open) return null;

  const submit = async () => {
    if (!name.trim() || busy) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const p = await api.createProject(name.trim(), description.trim() || undefined);
      await queryClient.invalidateQueries({ queryKey: ['projects'] });
      setProject(p.id);
      setOpen(false);
      toast(`项目「${p.name}」创建成功`, 'success');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '创建项目失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-mask" onClick={() => !busy && setOpen(false)}>
      <div
        className="modal card"
        role="dialog"
        aria-modal="true"
        aria-label="新建项目"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.key === 'Escape' && !busy && setOpen(false)}
      >
        <h3>新建项目</h3>
        <label className="form-label" htmlFor="proj-name">项目名称 *</label>
        <input
          id="proj-name"
          ref={nameRef}
          className="input modal__input"
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && submit()}
          placeholder="例如：电商中台重构"
        />
        <label className="form-label" htmlFor="proj-desc">项目描述</label>
        <textarea
          id="proj-desc"
          className="input form-textarea modal__textarea"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder="一句话说明这个项目要做什么（可选）"
        />
        {errorMsg && <div className="form-error">{errorMsg}</div>}
        <div className="modal__actions">
          <button className="btn" disabled={busy} onClick={() => setOpen(false)}>取消</button>
          <button className="btn btn--primary" disabled={busy || !name.trim()} onClick={submit}>
            {busy ? '创建中…' : '创建项目'}
          </button>
        </div>
      </div>
    </div>
  );
}

/** 顶部栏：项目下拉（快捷打开新建 Modal）+ 全局搜索 + 导航 + 账户信息 */
function TopBar({ currentPath }: { currentPath: string }) {
  const account = useSessionStore((s) => s.account);
  const projectId = useSessionStore((s) => s.projectId);
  const setProject = useSessionStore((s) => s.setProject);
  const logout = useSessionStore((s) => s.logout);
  const setProjectModalOpen = useUiStore((s) => s.setProjectModalOpen);

  const projects = useQuery({ queryKey: ['projects'], queryFn: api.listProjects });

  // 无选中项目时默认选第一个；已选项目不在列表中（被移除）时重置
  useEffect(() => {
    const items = projects.data?.items;
    if (!items) return;
    if (items.length === 0) return;
    if (!projectId || !items.some((p) => p.id === projectId)) {
      setProject(items[0].id);
    }
  }, [projects.data, projectId, setProject]);

  const onSelectProject = (value: string) => {
    if (value === '__create__') {
      setProjectModalOpen(true);
      return;
    }
    setProject(value);
  };

  return (
    <header className="topbar">
      <span className="topbar__brand">协作驾驶舱</span>
      <select
        className="input topbar__project"
        value={projectId ?? ''}
        onChange={(e) => onSelectProject(e.target.value)}
        aria-label="选择项目"
      >
        {(projects.data?.items ?? []).map((p) => (
          <option key={p.id} value={p.id}>{p.name}</option>
        ))}
        {projects.data && projects.data.items.length === 0 && <option value="">（暂无项目）</option>}
        <option value="__create__">＋ 新建项目…</option>
      </select>
      {/* 全局搜索（Ctrl+K）：过滤当前项目需求+任务并定位画布节点 */}
      <GlobalSearch />
      <nav className="topbar__nav">
        {NAV_ITEMS.map((item) => (
          <a
            key={item.path}
            href={`#${item.path}`}
            className={`topbar__link${currentPath === item.path ? ' is-active' : ''}`}
          >
            <item.icon />
            {item.label}
          </a>
        ))}
      </nav>
      <div className="topbar__right">
        <ThemeToggle />
        <span className="topbar__user" title={account?.id}>{account?.displayName ?? '…'}</span>
        <button
          className="btn btn--sm"
          onClick={() => {
            logout();
            navigate('/login');
          }}
        >
          退出
        </button>
      </div>
    </header>
  );
}

export default function App() {
  const route = useHashRoute();
  const apiKey = useSessionStore((s) => s.apiKey);
  const account = useSessionStore((s) => s.account);
  const setAccount = useSessionStore((s) => s.setAccount);
  const projectId = useSessionStore((s) => s.projectId);
  const queryClient = useQueryClient();

  // 登录后建立全局 SSE 订阅（画布/时间线实时刷新都依赖它）
  useEventStream(apiKey ? projectId : null);

  // 会话结束（登出/401 踢出）时清空查询缓存：换账号登录不得闪现上一账号数据
  useEffect(() => {
    if (!apiKey) queryClient.clear();
  }, [apiKey, queryClient]);

  // 刷新页面后用持久化的 key 重新拉取账户信息
  useEffect(() => {
    if (apiKey && !account) {
      api.getMe().then(setAccount).catch(() => {
        /* 401 已由 client 统一处理跳登录 */
      });
    }
  }, [apiKey, account, setAccount]);

  // 已登录访问 /login 时回到主界面
  useEffect(() => {
    if (apiKey && route.path === '/login') navigate('/');
  }, [apiKey, route.path]);

  if (!apiKey) {
    return (
      <>
        <LoginPage />
        <ToastContainer />
      </>
    );
  }

  let page: React.ReactNode;
  switch (route.path) {
    case '/graph':
      page = <CanvasPage />;
      break;
    case '/work':
      page = <WorkPoolPage />;
      break;
    case '/requirements':
      page = <RequirementListPage />;
      break;
    case '/governance':
      page = <GovernancePage />;
      break;
    case '/activity':
      // 旧路由保留可达（导航入口已并入驾驶舱）
      page = <AgentActivityPage />;
      break;
    case '/keys':
      page = <ApiKeyManagementPage />;
      break;
    default:
      page = <DashboardPage />;
  }

  return (
    <div className="app-shell">
      <TopBar currentPath={route.path} />
      <div className="app-body">{page}</div>
      <ProjectCreateModal />
      <ToastContainer />
    </div>
  );
}
