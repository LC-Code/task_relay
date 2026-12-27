import { useState, type ReactElement } from 'react';
import { Icon } from './Icon';
import { ProjectTree, buildDefaultProjectTree } from './ProjectTree';
import { UserPanel } from './UserPanel';
import { WsStatusIndicator } from './WsStatusIndicator';
import { getDefaultClient, type ApiClient } from '../api/client';
import type { SocketStatus } from '../ws/socket';
import type { AuthUser, Project } from '../api/types';

export interface SideNavProps {
  user: AuthUser;
  wsStatus: SocketStatus;
  /** 当前路由名（task 详情归看板高亮，由调用方折算） */
  active: 'board' | 'notifications' | 'archive' | 'stats' | 'reports' | 'chats' | 'agents' | 'projects' | 'schedules' | 'admin';
  /** 系统通知未读数（通知中心模块；挂在用户区铃铛按钮右上角，0/缺省 → 不显示角标） */
  unreadCount?: number;
  /** 会话未读数之和（T-115：各会话未读 Agent 回复数求和；0/缺省 → 不显示角标） */
  chatsUnreadCount?: number;
  onLogout: () => void;
  /** 中部项目过滤区：用户所属项目列表（null = 加载中） */
  projects?: Project[] | null;
  /** 中部项目过滤区：当前选中项目 id（null = 全部） */
  selectedProjectId?: number | null;
  /** 中部项目过滤区：选择回调（null = 全部） */
  onSelectProject?: (id: number | null) => void;
  /** 用户面板客户端（缺省模块单例） */
  client?: ApiClient;
}

interface NavItem {
  key: SideNavProps['active'];
  href: string;
  label: string;
  testid: string;
  icon: () => ReactElement;
}

const NAV_ITEMS: NavItem[] = [
  { key: 'board', href: '#/board', label: '看板', testid: 'nav-board', icon: BoardIcon },
  { key: 'archive', href: '#/archive', label: '归档', testid: 'nav-archive', icon: ArchiveIcon },
  // 工作报告（T-138）：独立菜单项 → #/reports（定稿线框：归档与统计之间）
  { key: 'reports', href: '#/reports', label: '工作报告', testid: 'nav-reports', icon: () => <Icon name="file-text" size={18} /> },
  { key: 'stats', href: '#/stats', label: '统计', testid: 'nav-stats', icon: StatsIcon },
  { key: 'chats', href: '#/chats', label: '会话', testid: 'nav-chats', icon: ChatsIcon },
  { key: 'agents', href: '#/agents', label: 'Agents', testid: 'nav-agents', icon: AgentsIcon },
  { key: 'projects', href: '#/projects', label: '项目', testid: 'nav-projects', icon: ProjectsIcon },
  { key: 'schedules', href: '#/schedules', label: '调度', testid: 'nav-schedules', icon: SchedulesIcon },
];

const ADMIN_ITEM: NavItem = { key: 'admin', href: '#/admin', label: '管理', testid: 'nav-admin', icon: AdminIcon };

/** 项目区折叠状态持久化键（'1' 折叠 / '0' 展开；缺省展开） */
const PROJECTS_COLLAPSED_KEY = 'taskrelay.sidenav.projectsCollapsed';

function readProjectsCollapsed(): boolean {
  try {
    return window.localStorage.getItem(PROJECTS_COLLAPSED_KEY) === '1';
  } catch {
    return false;
  }
}

/**
 * 全局侧边导航三段结构（T-39；T-122 通知入口迁至用户区铃铛）：
 * 上＝品牌 + 页面菜单；中＝用户所属项目过滤区；
 * 下＝用户操作区（用户信息行＝头像/姓名/邮箱点击展开用户面板 + 右端铃铛通知入口挂未读角标）+ 登出。
 * 管理入口仅 role=admin。
 */
export function SideNav({
  user,
  wsStatus,
  active,
  unreadCount,
  chatsUnreadCount,
  onLogout,
  projects,
  selectedProjectId,
  onSelectProject,
  client,
}: SideNavProps): ReactElement {
  const items = user.role === 'admin' ? [...NAV_ITEMS, ADMIN_ITEM] : NAV_ITEMS;
  const initial = (user.name || user.email).charAt(0).toUpperCase();
  const [panelOpen, setPanelOpen] = useState(false);
  const [projectsCollapsed, setProjectsCollapsed] = useState(readProjectsCollapsed);
  const showAllSelected = (selectedProjectId ?? null) === null;
  const selectedProject = projects?.find((p) => p.id === (selectedProjectId ?? null));

  /** 折叠/展开项目组并记住上次状态（localStorage） */
  const toggleProjects = (): void => {
    setProjectsCollapsed((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(PROJECTS_COLLAPSED_KEY, next ? '1' : '0');
      } catch {
        /* 私隐模式等场景下静默降级：本次会话内仍可折叠 */
      }
      return next;
    });
  };

  return (
    <aside className="sidenav" data-testid="sidenav" aria-label="主导航">
      <div className="sidenav-brand">
        <BrandMark />
        <span>TaskRelay</span>
      </div>

      <nav className="sidenav-menu">
        {items.map((item) => {
          const Icon = item.icon;
          return (
            <a
              key={item.key}
              data-testid={item.testid}
              className={item.key === active ? 'sidenav-item active' : 'sidenav-item'}
              href={item.href}
              aria-current={item.key === active ? 'page' : undefined}
            >
              <Icon />
              <span className="sidenav-label">{item.label}</span>
              {item.key === 'notifications' && unreadCount !== undefined && unreadCount > 0 ? (
                <span className="nav-badge" data-testid="notifications-badge" aria-label={`${unreadCount} 条未读通知`}>
                  {unreadCount > 99 ? '99+' : unreadCount}
                </span>
              ) : null}
              {item.key === 'chats' && chatsUnreadCount !== undefined && chatsUnreadCount > 0 ? (
                <span className="nav-badge" data-testid="chats-badge" aria-label={`${chatsUnreadCount} 条未读会话消息`}>
                  {chatsUnreadCount > 99 ? '99+' : chatsUnreadCount}
                </span>
              ) : null}
            </a>
          );
        })}
      </nav>

      <div className="sidenav-projects" data-testid="sidenav-projects" aria-label="项目过滤">
        <button
          type="button"
          className="sidenav-projects-toggle"
          data-testid="sidenav-projects-toggle"
          aria-expanded={!projectsCollapsed}
          aria-controls="sidenav-projects-list"
          onClick={toggleProjects}
        >
          <Icon name="chevron-down" size={12} />
          <span className="sidenav-section-label sidenav-projects-toggle-text">项目</span>
          {projectsCollapsed ? (
            <span className="sidenav-projects-current" data-testid="sidenav-projects-current">
              · {selectedProject ? selectedProject.name : '全部'}
            </span>
          ) : projects && projects.length > 0 ? (
            <span className="sidenav-projects-count">{projects.length}</span>
          ) : null}
        </button>
        {!projectsCollapsed ? (
          <div className="sidenav-projects-list" id="sidenav-projects-list" role="group" aria-label="项目列表">
            {projects === null || projects === undefined ? (
              <p className="hint sidenav-projects-hint">加载项目…</p>
            ) : (
              <>
                {/* 父子树（T-95 方案 B）：「全部项目」组父节点（下箭头+文字、无头像）→ 项目叶子行 */}
                <ProjectTree
                  nodes={buildDefaultProjectTree(projects, {
                    onSelectLabel: () => onSelectProject?.(null),
                    labelActive: showAllSelected,
                  })}
                  selectedProjectId={selectedProjectId ?? null}
                  onSelectProject={onSelectProject}
                />
                {projects.length === 0 ? <p className="hint sidenav-projects-hint">暂无项目</p> : null}
              </>
            )}
          </div>
        ) : null}
      </div>

      <div className="sidenav-foot">
        <WsStatusIndicator status={wsStatus} />
        {/* 用户行：用户信息（开用户面板）+ 铃铛通知入口（T-122，并列元素避免嵌套可点击） */}
        <div className="sidenav-user-row">
          <button
            type="button"
            className="sidenav-user sidenav-user-button"
            data-testid="user-panel-button"
            aria-haspopup="dialog"
            aria-label="打开用户面板"
            onClick={() => setPanelOpen(true)}
          >
            <span className="sidenav-avatar" aria-hidden="true">
              {initial}
            </span>
            <span className="sidenav-user-text">
              <strong>{user.name || user.email}</strong>
              <small>{user.email}</small>
            </span>
          </button>
          <a
            className={active === 'notifications' ? 'sidenav-bell active' : 'sidenav-bell'}
            data-testid="notifications-bell"
            href="#/notifications"
            aria-label="通知中心"
            aria-current={active === 'notifications' ? 'page' : undefined}
          >
            <BellIcon />
            {unreadCount !== undefined && unreadCount > 0 ? (
              <span className="nav-badge" data-testid="notifications-badge" aria-label={`${unreadCount} 条未读通知`}>
                {unreadCount > 99 ? '99+' : unreadCount}
              </span>
            ) : null}
          </a>
        </div>
        <button type="button" data-testid="logout-button" onClick={onLogout}>
          <Icon name="log-out" />
          登出
        </button>
        {panelOpen ? (
          <UserPanel
            user={user}
            wsStatus={wsStatus}
            client={client ?? getDefaultClient()}
            onClose={() => setPanelOpen(false)}
            onLogout={onLogout}
          />
        ) : null}
      </div>
    </aside>
  );
}

/* ---------- 图标（内联 SVG，stroke 继承 currentColor） ---------- */

function BrandMark(): ReactElement {
  return (
    <svg viewBox="0 0 32 32" aria-hidden="true">
      <path d="M9 15 L23 9 M9 17 L23 23" stroke="#38bdf8" strokeWidth="1.6" opacity="0.7" fill="none" />
      <circle cx="6" cy="16" r="3.5" fill="#38bdf8" />
      <circle cx="26" cy="8" r="3" fill="#818cf8" />
      <circle cx="26" cy="24" r="3" fill="#4ade80" />
    </svg>
  );
}

function BoardIcon(): ReactElement {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
      <rect x="4" y="4" width="4.5" height="16" rx="1.5" />
      <rect x="10" y="4" width="4.5" height="11" rx="1.5" />
      <rect x="16" y="4" width="4.5" height="7" rx="1.5" />
    </svg>
  );
}

function BellIcon(): ReactElement {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M18 8a6 6 0 1 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" />
      <path d="M13.7 21a2 2 0 0 1-3.4 0" />
    </svg>
  );
}

function ArchiveIcon(): ReactElement {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3.5" y="4.5" width="17" height="4.5" rx="1" />
      <path d="M5.5 9v9.5a1.5 1.5 0 0 0 1.5 1.5h10a1.5 1.5 0 0 0 1.5-1.5V9" />
      <path d="M10 13h4" />
    </svg>
  );
}

function ChatsIcon(): ReactElement {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M21 11.5a8.5 8.5 0 0 1-8.5 8.5c-1.4 0-2.8-.3-4-.9L3 21l1.9-5.5a8.5 8.5 0 1 1 16.1-4Z" />
      <path d="M8.5 10.5h7M8.5 13.5h4" />
    </svg>
  );
}

function AgentsIcon(): ReactElement {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="7" y="7" width="10" height="10" rx="2" />
      <path d="M10 3v4 M14 3v4 M10 17v4 M14 17v4 M3 10h4 M3 14h4 M17 10h4 M17 14h4" />
    </svg>
  );
}

function ProjectsIcon(): ReactElement {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 7a2 2 0 0 1 2-2h4l2 2.5h8a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
    </svg>
  );
}

function SchedulesIcon(): ReactElement {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.5V12l3 2.5" />
    </svg>
  );
}

/** 统计入口（T-110）：柱状图 glyph（与侧栏其余内联图标同风格） */
function StatsIcon(): ReactElement {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 4v16h16" />
      <path d="M8.5 16.5v-4" />
      <path d="M13 16.5V8.5" />
      <path d="M17.5 16.5v-6" />
    </svg>
  );
}

function AdminIcon(): ReactElement {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 3.5 5 6v5c0 4.5 3 8.5 7 9.5 4-1 7-5 7-9.5V6Z" />
      <path d="m9.5 12 1.8 1.8 3.2-3.6" />
    </svg>
  );
}