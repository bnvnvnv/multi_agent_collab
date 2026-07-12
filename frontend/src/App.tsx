/**
 * 应用外壳：轻量 hash 路由 + 顶部栏（项目选择/全局搜索/导航/账户）+ 页面分发。
 * 鉴权守卫：启动时验证 HttpOnly Cookie Session；登录后启动全局 SSE 事件流。
 * 新建项目走正式 Modal 表单（替换 window.prompt/alert，P1）；全局 Toast 容器挂载于此。
 */
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { LucideIcon } from 'lucide-react';
import { FileText, Inbox, LayoutDashboard, Monitor, Moon, Network, Scale, Settings, Sun, Workflow } from 'lucide-react';
import * as api from './api/client';
import GlobalSearch from './components/Search/GlobalSearch';
import ToastContainer from './components/Toast/Toast';
import { useEventStream } from './hooks/useEventStream';
import { useFocusContainment } from './hooks/useFocusContainment';
import { navigate, useHashRoute } from './hooks/useHashRoute';
import LoginPage from './pages/LoginPage';
import { useSessionStore } from './state/session';
import { useThemeStore, type ThemeMode } from './state/theme';
import { toast, useUiStore } from './state/ui';

const ApiKeyManagementPage = lazy(() => import('./pages/ApiKeyManagementPage'));
const CanvasPage = lazy(() => import('./pages/CanvasPage'));
const DashboardPage = lazy(() => import('./pages/DashboardPage'));
const GovernancePage = lazy(() => import('./pages/GovernancePage'));
const PlanningPage = lazy(() => import('./pages/PlanningPage'));
const RequirementListPage = lazy(() => import('./pages/RequirementListPage'));
const WorkPoolPage = lazy(() => import('./pages/WorkPoolPage'));

/** 顶部导航（UI 设计系统 §4 信息架构）：驾驶舱 / 图谱 / Agent 工作池 / 需求 / 治理 / 设置 */
const NAV_ITEMS: Array<{ path: string; label: string; icon: LucideIcon }> = [
  { path: '/', label: '驾驶舱', icon: LayoutDashboard },
  { path: '/graph', label: '图谱', icon: Network },
  { path: '/work', label: 'Agent 工作池', icon: Inbox },
  { path: '/requirements', label: '需求', icon: FileText },
  { path: '/planning', label: '编排', icon: Workflow },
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
  const modalRef = useRef<HTMLDivElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);

  useFocusContainment({
    active: open,
    containerRef: modalRef,
    initialFocusRef: nameRef,
    onEscape: () => {
      if (!busy) setOpen(false);
    },
  });

  // 打开时清空上次表单；焦点初始化、约束和归还由统一 hook 负责。
  useEffect(() => {
    if (open) {
      setName('');
      setDescription('');
      setErrorMsg(null);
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
        ref={modalRef}
        className="modal card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="project-create-title"
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
      >
        <h3 id="project-create-title">新建项目</h3>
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
  const [loggingOut, setLoggingOut] = useState(false);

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

  const onLogout = async () => {
    if (loggingOut) return;
    setLoggingOut(true);
    try {
      await api.revokeBrowserSession();
      logout();
      navigate('/login');
    } catch (err) {
      // 401 已由 client 清理本地状态；网络失败时保留当前会话，允许用户重试撤销。
      if (!useSessionStore.getState().authenticated) {
        navigate('/login');
      } else {
        toast(err instanceof Error ? `退出失败：${err.message}` : '退出失败，请重试', 'error');
      }
    } finally {
      setLoggingOut(false);
    }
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
      <nav className="topbar__nav" aria-label="主导航">
        {NAV_ITEMS.map((item) => (
          <a
            key={item.path}
            href={`#${item.path}`}
            className={`topbar__link${currentPath === item.path ? ' is-active' : ''}`}
            aria-current={currentPath === item.path ? 'page' : undefined}
            title={item.label}
          >
            <item.icon />
            <span className="topbar__link-label">{item.label}</span>
          </a>
        ))}
      </nav>
      <div className="topbar__right">
        <ThemeToggle />
        <span className="topbar__user" title={account?.id}>{account?.displayName ?? '…'}</span>
        <button
          className="btn btn--sm"
          disabled={loggingOut}
          onClick={onLogout}
        >
          {loggingOut ? '退出中…' : '退出'}
        </button>
      </div>
    </header>
  );
}

export default function App() {
  const route = useHashRoute();
  const authenticated = useSessionStore((s) => s.authenticated);
  const authChecked = useSessionStore((s) => s.authChecked);
  const establishSession = useSessionStore((s) => s.establishSession);
  const finishAuthCheck = useSessionStore((s) => s.finishAuthCheck);
  const setAuthNotice = useSessionStore((s) => s.setAuthNotice);
  const projectId = useSessionStore((s) => s.projectId);
  const queryClient = useQueryClient();

  // 登录后建立全局 SSE 订阅（画布/时间线实时刷新都依赖它）
  useEventStream(authenticated ? projectId : null);

  // 会话结束（登出/401 踢出）时清空查询缓存：换账号登录不得闪现上一账号数据
  useEffect(() => {
    if (authChecked && !authenticated) queryClient.clear();
  }, [authenticated, authChecked, queryClient]);

  // 刷新页面后只凭 HttpOnly Cookie 恢复会话；前端无法也不应读取 Session Token。
  useEffect(() => {
    if (authChecked) return;
    let active = true;
    api.getMe(true)
      .then((currentAccount) => {
        if (active) establishSession(currentAccount);
      })
      .catch((err) => {
        if (!active) return;
        finishAuthCheck();
        if (!(err instanceof api.ApiError) || err.status !== 401) {
          setAuthNotice(err instanceof Error ? `无法验证登录会话：${err.message}` : '无法验证登录会话');
        }
      });
    return () => {
      active = false;
    };
  }, [authChecked, establishSession, finishAuthCheck, setAuthNotice]);

  // 已登录访问 /login 时回到主界面
  useEffect(() => {
    if (authenticated && route.path === '/login') navigate('/');
  }, [authenticated, route.path]);

  if (!authChecked) {
    return (
      <div className="login-page">
        <div className="login-card card">正在验证会话…</div>
      </div>
    );
  }

  if (!authenticated) {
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
    case '/planning':
      page = <PlanningPage />;
      break;
    case '/governance':
      page = <GovernancePage />;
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
      <div className="app-body">
        <Suspense fallback={<div className="page-hint" role="status" aria-live="polite">页面加载中…</div>}>
          {page}
        </Suspense>
      </div>
      <ProjectCreateModal />
      <ToastContainer />
    </div>
  );
}
