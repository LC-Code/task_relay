import type { ReactElement } from 'react';
import { Icon } from './Icon';
import { WsStatusIndicator } from './WsStatusIndicator';
import type { SocketStatus } from '../ws/socket';
import type { AuthUser } from '../api/types';

export interface SideNavProps {
  user: AuthUser;
  wsStatus: SocketStatus;
  /** 当前路由名（task 详情归看板高亮，由调用方折算） */
  active: 'board' | 'notifications' | 'archive' | 'agents' | 'projects' | 'schedules' | 'admin';
  /** 系统通知未读数（通知中心模块；0/缺省 → 不显示角标） */
  unreadCount?: number;
  onLogout: () => void;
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
  { key: 'notifications', href: '#/notifications', label: '通知', testid: 'nav-notifications', icon: BellIcon },
  { key: 'archive', href: '#/archive', label: '归档', testid: 'nav-archive', icon: ArchiveIcon },
  { key: 'agents', href: '#/agents', label: 'Agents', testid: 'nav-agents', icon: AgentsIcon },
  { key: 'projects', href: '#/projects', label: '项目', testid: 'nav-projects', icon: ProjectsIcon },
  { key: 'schedules', href: '#/schedules', label: '调度', testid: 'nav-schedules', icon: SchedulesIcon },
];

const ADMIN_ITEM: NavItem = { key: 'admin', href: '#/admin', label: '管理', testid: 'nav-admin', icon: AdminIcon };

/** 全局侧边导航：品牌 + 页面菜单（含通知入口/未读角标）+ WS 指示 + 用户信息/登出（管理入口仅 role=admin） */
export function SideNav({ user, wsStatus, active, unreadCount, onLogout }: SideNavProps): ReactElement {
  const items = user.role === 'admin' ? [...NAV_ITEMS, ADMIN_ITEM] : NAV_ITEMS;
  const initial = (user.name || user.email).charAt(0).toUpperCase();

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
            </a>
          );
        })}
      </nav>

      <div className="sidenav-foot">
        <WsStatusIndicator status={wsStatus} />
        <div className="sidenav-user">
          <span className="sidenav-avatar" aria-hidden="true">
            {initial}
          </span>
          <span className="sidenav-user-text">
            <strong>{user.name || user.email}</strong>
            <small>{user.email}</small>
          </span>
        </div>
        <button type="button" data-testid="logout-button" onClick={onLogout}>
          <Icon name="log-out" />
          登出
        </button>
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

function AdminIcon(): ReactElement {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 3.5 5 6v5c0 4.5 3 8.5 7 9.5 4-1 7-5 7-9.5V6Z" />
      <path d="m9.5 12 1.8 1.8 3.2-3.6" />
    </svg>
  );
}