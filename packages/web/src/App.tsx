import { useEffect, useState, type ReactElement } from 'react';
import type { ApiClient } from './api/client';
import { AdminPage } from './pages/AdminPage';
import { AgentsPage } from './pages/AgentsPage';
import { ArchivePage } from './pages/ArchivePage';
import { BoardPage } from './pages/BoardPage';
import { ChatsPage } from './pages/ChatsPage';
import { LoginPage } from './pages/LoginPage';
import { NotificationsPage } from './pages/NotificationsPage';
import { ProjectsPage } from './pages/ProjectsPage';
import { RegisterPage } from './pages/RegisterPage';
import { SchedulesPage } from './pages/SchedulesPage';
import { TaskDetailPage } from './pages/TaskDetailPage';
import { NotificationToasts } from './components/NotificationToasts';
import { SideNav, type SideNavProps } from './components/SideNav';
import { AuthProvider, useAuth } from './state/auth';
import { useNotificationCenter } from './state/notifications';
import { useProjectFilter } from './state/projectFilter';
import { navigate, useHashRoute, type Route } from './router';
import { SocketProvider } from './ws/context';
import { UserSocketStore, type SocketStatus } from './ws/socket';

export interface AppProps {
  /** 测试注入；缺省模块单例 */
  client?: ApiClient;
}

/** 路由 → 侧边栏高亮项（task 详情归看板） */
function activeNavOf(route: Route): SideNavProps['active'] {
  switch (route.name) {
    case 'agents':
    case 'projects':
    case 'schedules':
    case 'archive':
    case 'chats':
    case 'notifications':
    case 'admin':
      return route.name;
    default:
      return 'board';
  }
}

export function App({ client }: AppProps): ReactElement {
  return (
    <AuthProvider client={client}>
      <Shell />
    </AuthProvider>
  );
}

function Shell(): ReactElement {
  const { user, status, logout, client } = useAuth();
  const route = useHashRoute();
  const [store, setStore] = useState<UserSocketStore | null>(null);
  const [wsStatus, setWsStatus] = useState<SocketStatus>('idle');

  // 路由守卫：未认证 → 登录页；已认证访问登录/注册 → 看板；空 hash 规范化为 #/board
  useEffect(() => {
    if (status === 'anon' && route.name !== 'login' && route.name !== 'register') {
      navigate('#/login');
    } else if (status === 'authed') {
      if (route.name === 'login' || route.name === 'register') navigate('#/board');
      else if (window.location.hash === '' || window.location.hash === '#') navigate('#/board');
    }
  }, [status, route.name]);

  // 用户 WS 通道生命周期：认证期间保持连接（断线自动重连 + 重连校准信号）
  useEffect(() => {
    if (status !== 'authed') {
      setStore(null);
      setWsStatus('idle');
      return;
    }
    const socket = new UserSocketStore({
      fetchTicket: async () => (await client.wsTicket()).ticket,
    });
    setStore(socket);
    setWsStatus(socket.getStatus());
    const off = socket.onStatusChange(setWsStatus);
    socket.connect();
    return () => {
      off();
      socket.disconnect();
    };
  }, [status, client]);

  // 系统通知中心（单例状态：侧边栏角标 + 通知页同源；仅认证期激活）
  const notifications = useNotificationCenter(status === 'authed' ? client : null, store);

  // 侧栏中部项目过滤区（T-39）：项目列表 + 看板/归档页过滤选择单点持有
  const projectFilter = useProjectFilter();

  if (status === 'loading') return <p className="hint app-hint">加载中…</p>;

  const isPublicRoute = route.name === 'login' || route.name === 'register';
  if (status === 'anon' && !isPublicRoute) return <p className="hint app-hint">正在跳转登录…</p>;

  // 公开路由（登录/注册）为全屏品牌布局，不包裹 app-shell：
  // 否则侧栏卸载后 .app-main 落入 232px 首列，把认证页挤成窄条（登出后崩溃现场）。
  if (isPublicRoute) {
    return (
      <SocketProvider store={store}>{route.name === 'login' ? <LoginPage /> : <RegisterPage />}</SocketProvider>
    );
  }

  return (
    <SocketProvider store={store}>
      <div className="app-shell">
        {user ? (
          <SideNav
            user={user}
            wsStatus={wsStatus}
            active={activeNavOf(route)}
            unreadCount={notifications.unreadCount}
            onLogout={() => void logout()}
            projects={projectFilter.projects}
            selectedProjectId={projectFilter.selectedId}
            onSelectProject={projectFilter.selectProject}
          />
        ) : null}
        <main className="app-main">
          {route.name === 'board' ? <BoardPage selectedProjectId={projectFilter.selectedId} /> : null}
          {route.name === 'task' ? <TaskDetailPage publicId={route.params.publicId} /> : null}
          {route.name === 'notifications' ? <NotificationsPage center={notifications} /> : null}
          {route.name === 'archive' ? <ArchivePage selectedProjectId={projectFilter.selectedId} /> : null}
          {route.name === 'chats' ? <ChatsPage selectedProjectId={projectFilter.selectedId} /> : null}
          {route.name === 'agents' ? <AgentsPage /> : null}
          {route.name === 'projects' ? <ProjectsPage onProjectsChanged={projectFilter.refresh} /> : null}
          {route.name === 'schedules' ? <SchedulesPage /> : null}
          {route.name === 'admin' ? (user?.role === 'admin' ? <AdminPage /> : <p role="alert">无权访问管理员工具</p>) : null}
          {route.name === 'notfound' ? <p>页面不存在</p> : null}
        </main>
        {/* 悬浮通知 toast（与通知中心同源；未认证 items=null → 不渲染） */}
        <NotificationToasts center={notifications} />
      </div>
    </SocketProvider>
  );
}