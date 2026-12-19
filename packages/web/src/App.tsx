import { useEffect, useState, type ReactElement } from 'react';
import type { ApiClient } from './api/client';
import { AdminPage } from './pages/AdminPage';
import { AgentsPage } from './pages/AgentsPage';
import { BoardPage } from './pages/BoardPage';
import { LoginPage } from './pages/LoginPage';
import { ProjectsPage } from './pages/ProjectsPage';
import { RegisterPage } from './pages/RegisterPage';
import { SchedulesPage } from './pages/SchedulesPage';
import { TaskDetailPage } from './pages/TaskDetailPage';
import { TopNav } from './components/TopNav';
import { AuthProvider, useAuth } from './state/auth';
import { navigate, useHashRoute } from './router';
import { SocketProvider } from './ws/context';
import { UserSocketStore, type SocketStatus } from './ws/socket';

export interface AppProps {
  /** 测试注入；缺省模块单例 */
  client?: ApiClient;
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

  if (status === 'loading') return <p className="hint app-hint">加载中…</p>;

  const isPublicRoute = route.name === 'login' || route.name === 'register';
  if (status === 'anon' && !isPublicRoute) return <p className="hint app-hint">正在跳转登录…</p>;

  return (
    <SocketProvider store={store}>
      <div className="app-shell">
        {user && !isPublicRoute ? <TopNav user={user} wsStatus={wsStatus} onLogout={() => void logout()} /> : null}
        <main className="app-main">
          {route.name === 'login' ? <LoginPage /> : null}
          {route.name === 'register' ? <RegisterPage /> : null}
          {route.name === 'board' ? <BoardPage /> : null}
          {route.name === 'task' ? <TaskDetailPage publicId={route.params.publicId} /> : null}
          {route.name === 'agents' ? <AgentsPage /> : null}
          {route.name === 'projects' ? <ProjectsPage /> : null}
          {route.name === 'schedules' ? <SchedulesPage /> : null}
          {route.name === 'admin' ? (user?.role === 'admin' ? <AdminPage /> : <p role="alert">无权访问管理员工具</p>) : null}
          {route.name === 'notfound' ? <p>页面不存在</p> : null}
        </main>
      </div>
    </SocketProvider>
  );
}