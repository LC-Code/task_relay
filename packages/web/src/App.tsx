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
import { ReportPage } from './pages/ReportPage';
import { SchedulesPage } from './pages/SchedulesPage';
import { StatsPage } from './pages/StatsPage';
import { TaskDetailPage } from './pages/TaskDetailPage';
import { MobileMorePage } from './pages/MobileMorePage';
import { NotificationToasts } from './components/NotificationToasts';
import { ChatToasts } from './components/ChatToasts';
import { SideNav, type SideNavProps } from './components/SideNav';
import { NewTaskDialog } from './components/NewTaskDialog';
import { BottomTabs, type MobileTab } from './components/mobile/BottomTabs';
import { useIsMobile } from './hooks/useIsMobile';
import { AuthProvider, useAuth } from './state/auth';
import { useChatUnread } from './state/chatUnread';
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
    case 'stats':
    case 'reports':
    case 'admin':
      return route.name;
    default:
      return 'board';
  }
}

/** 路由 → 移动端底部 Tab 高亮项（低频页从「我的」进入，归 more） */
function mobileTabOf(route: Route): MobileTab {
  switch (route.name) {
    case 'chats':
      return 'chats';
    case 'notifications':
      return 'notifications';
    case 'more':
    case 'agents':
    case 'projects':
    case 'schedules':
    case 'archive':
    case 'stats':
    case 'reports':
    case 'admin':
      return 'more';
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
  // 会话未读与回复提醒（T-115，独立于通知中心）：侧栏/Tab「会话」角标 + 非正打开会话回复 toast；
  // 正打开会话 = 路由在 #/chats/:id（route.sessionId），停留期回复即时上报已读不弹 toast
  const chats = useChatUnread(status === 'authed' ? client : null, store, route.name === 'chats' ? (route.sessionId ?? null) : null);
  const chatToasts = (
    <ChatToasts toasts={chats.toasts} onDismiss={chats.dismissToast} />
  );

  // 侧栏中部项目过滤区（T-39）：项目列表 + 看板/归档页过滤选择单点持有
  const projectFilter = useProjectFilter();
  // 移动端 App 壳（≤640px）：侧边栏退场，底部 Tab + 中央＋建任务（设计稿 mobile-app-shell-mockup-v1）
  const isMobile = useIsMobile();
  const [addOpen, setAddOpen] = useState(false);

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

  // 路由 → 页面（PC/移动共用；移动端由各页 isMobile 分支自适配形态）
  const pageContent = (
    <>
      {route.name === 'board' ? (
        <BoardPage selectedProjectId={projectFilter.selectedId} onSelectProject={projectFilter.selectProject} />
      ) : null}
      {route.name === 'task' ? <TaskDetailPage publicId={route.params.publicId} /> : null}
      {route.name === 'notifications' ? <NotificationsPage center={notifications} /> : null}
      {route.name === 'archive' ? <ArchivePage selectedProjectId={projectFilter.selectedId} /> : null}
      {route.name === 'chats' ? (
        <ChatsPage
          selectedProjectId={projectFilter.selectedId}
          onSelectProject={projectFilter.selectProject}
          sessionId={route.sessionId}
          newSessionProjectId={route.newSessionProjectId}
          chatUnread={chats}
        />
      ) : null}
      {route.name === 'stats' ? <StatsPage /> : null}
      {route.name === 'reports' ? <ReportPage /> : null}
      {route.name === 'agents' ? <AgentsPage /> : null}
      {route.name === 'projects' ? <ProjectsPage onProjectsChanged={projectFilter.refresh} /> : null}
      {route.name === 'schedules' ? <SchedulesPage /> : null}
      {route.name === 'admin' ? (user?.role === 'admin' ? <AdminPage /> : <p role="alert">无权访问管理员工具</p>) : null}
      {route.name === 'more' && user ? (
        <MobileMorePage user={user} wsStatus={wsStatus} onLogout={() => void logout()} client={client} />
      ) : null}
      {route.name === 'notfound' ? <p>页面不存在</p> : null}
    </>
  );

  // 移动端 App 壳：底部五槽 Tab（任务/会话/＋/通知/我的），中央＋任意页直达建任务（全屏表单）
  if (isMobile) {
    return (
      <SocketProvider store={store}>
        <div className="mobile-shell" data-testid="mobile-shell">
          <main className="mobile-main">{pageContent}</main>
          <BottomTabs
            active={mobileTabOf(route)}
            unreadCount={notifications.unreadCount}
            chatsUnreadCount={chats.totalUnread}
            onAdd={() => setAddOpen(true)}
          />
          {addOpen && projectFilter.projects ? (
            <NewTaskDialog
              projects={projectFilter.projects}
              defaultProjectId={projectFilter.selectedId ?? undefined}
              client={client}
              onClose={() => setAddOpen(false)}
              onCreated={(publicId) => {
                setAddOpen(false);
                navigate(`#/task/${publicId}`);
              }}
            />
          ) : null}
          {/* 悬浮通知 toast（与通知中心同源；未认证 items=null → 不渲染；children=会话回复 toast 同栈堆叠） */}
          <NotificationToasts center={notifications}>{chatToasts}</NotificationToasts>
        </div>
      </SocketProvider>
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
            chatsUnreadCount={chats.totalUnread}
            onLogout={() => void logout()}
            projects={projectFilter.projects}
            selectedProjectId={projectFilter.selectedId}
            onSelectProject={projectFilter.selectProject}
          />
        ) : null}
        <main className="app-main">{pageContent}</main>
        {/* 悬浮通知 toast（与通知中心同源；未认证 items=null → 不渲染；children=会话回复 toast 同栈堆叠） */}
        <NotificationToasts center={notifications}>{chatToasts}</NotificationToasts>
      </div>
    </SocketProvider>
  );
}