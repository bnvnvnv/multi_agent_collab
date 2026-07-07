/**
 * 应用外壳：轻量 hash 路由 + 顶部栏（项目选择/导航/账户）+ 页面分发。
 * 鉴权守卫：无 apiKey 一律渲染登录页；登录后启动全局 SSE 事件流。
 */
import { useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import * as api from './api/client';
import { useEventStream } from './hooks/useEventStream';
import { navigate, useHashRoute } from './hooks/useHashRoute';
import AgentActivityPage from './pages/AgentActivityPage';
import ApiKeyManagementPage from './pages/ApiKeyManagementPage';
import CanvasPage from './pages/CanvasPage';
import LoginPage from './pages/LoginPage';
import RequirementListPage from './pages/RequirementListPage';
import { useSessionStore } from './state/session';

/** 顶部导航项 */
const NAV_ITEMS: Array<{ path: string; label: string }> = [
  { path: '/', label: '画布' },
  { path: '/requirements', label: '需求列表' },
  { path: '/activity', label: 'Agent 活动' },
  { path: '/keys', label: 'Key 管理' },
];

/** 顶部栏：项目下拉（支持快捷创建）+ 导航 + 账户信息 */
function TopBar({ currentPath }: { currentPath: string }) {
  const account = useSessionStore((s) => s.account);
  const projectId = useSessionStore((s) => s.projectId);
  const setProject = useSessionStore((s) => s.setProject);
  const logout = useSessionStore((s) => s.logout);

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

  const onSelectProject = async (value: string) => {
    if (value === '__create__') {
      const name = window.prompt('输入新项目名称：');
      if (!name || !name.trim()) return;
      try {
        const p = await api.createProject(name.trim());
        await projects.refetch();
        setProject(p.id);
      } catch (err) {
        window.alert(err instanceof Error ? `创建项目失败：${err.message}` : '创建项目失败');
      }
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
      <nav className="topbar__nav">
        {NAV_ITEMS.map((item) => (
          <a
            key={item.path}
            href={`#${item.path}`}
            className={`topbar__link${currentPath === item.path ? ' is-active' : ''}`}
          >
            {item.label}
          </a>
        ))}
      </nav>
      <div className="topbar__right">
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

  // 登录后建立全局 SSE 订阅（画布/时间线实时刷新都依赖它）
  useEventStream(apiKey ? projectId : null);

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

  if (!apiKey) return <LoginPage />;

  let page: React.ReactNode;
  switch (route.path) {
    case '/requirements':
      page = <RequirementListPage />;
      break;
    case '/activity':
      page = <AgentActivityPage />;
      break;
    case '/keys':
      page = <ApiKeyManagementPage />;
      break;
    default:
      page = <CanvasPage />;
  }

  return (
    <div className="app-shell">
      <TopBar currentPath={route.path} />
      <div className="app-body">{page}</div>
    </div>
  );
}
