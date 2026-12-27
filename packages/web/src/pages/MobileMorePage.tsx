import { useState, type ReactElement } from 'react';
import { Icon } from '../components/Icon';
import { UserPanel } from '../components/UserPanel';
import { WsStatusIndicator } from '../components/WsStatusIndicator';
import { getDefaultClient, type ApiClient } from '../api/client';
import type { SocketStatus } from '../ws/socket';
import type { AuthUser } from '../api/types';

export interface MobileMorePageProps {
  user: AuthUser;
  wsStatus: SocketStatus;
  onLogout: () => void;
  /** 用户面板客户端（缺省模块单例） */
  client?: ApiClient;
}

interface MoreEntry {
  href: string;
  label: string;
  testid: string;
  icon: () => ReactElement;
}

const ENTRIES: MoreEntry[] = [
  { href: '#/agents', label: 'Agents', testid: 'more-agents', icon: () => <Icon name="plug" size={16} /> },
  { href: '#/projects', label: '项目', testid: 'more-projects', icon: () => <Icon name="git-branch" size={16} /> },
  { href: '#/schedules', label: '调度', testid: 'more-schedules', icon: () => <Icon name="clock" size={16} /> },
  { href: '#/archive', label: '归档', testid: 'more-archive', icon: () => <Icon name="archive" size={16} /> },
  { href: '#/reports', label: '工作报告', testid: 'more-reports', icon: () => <Icon name="file-text" size={16} /> },
  { href: '#/stats', label: '统计', testid: 'more-stats', icon: () => <Icon name="chart-column" size={16} /> },
];

const ADMIN_ENTRY: MoreEntry = { href: '#/admin', label: '管理', testid: 'more-admin', icon: () => <Icon name="shield-check" size={16} /> };

/**
 * 移动端「我的」页（设计稿⑥）：低频入口全收拢——用户卡（连接状态 + 用户面板）、
 * Agents/项目/调度/归档/管理（admin）、登出。PC 端这些入口在侧边栏，移动端侧栏退场。
 */
export function MobileMorePage({ user, wsStatus, onLogout, client }: MobileMorePageProps): ReactElement {
  const [panelOpen, setPanelOpen] = useState(false);
  const entries = user.role === 'admin' ? [...ENTRIES, ADMIN_ENTRY] : ENTRIES;
  const initial = (user.name || user.email).charAt(0).toUpperCase();

  return (
    <div className="more-page page" data-testid="more-page">
      <header className="page-head">
        <h1>我的</h1>
      </header>
      <div className="page-body">
        <button
          type="button"
          className="more-user-card"
          data-testid="more-user-card"
          aria-haspopup="dialog"
          aria-label="打开用户面板"
          onClick={() => setPanelOpen(true)}
        >
          <span className="sidenav-avatar" aria-hidden="true">
            {initial}
          </span>
          <span className="more-user-text">
            <strong>{user.name || user.email}</strong>
            <small>{user.email}</small>
          </span>
          <WsStatusIndicator status={wsStatus} />
        </button>

        <nav className="more-entries" aria-label="更多功能">
          {entries.map((e) => (
            <a key={e.href} href={e.href} data-testid={e.testid} className="more-entry">
              {e.icon()}
              <span>{e.label}</span>
              {e.label === 'Agents' ? <span className="more-entry-note hint">执行机管理</span> : null}
              <span className="more-chevron" aria-hidden="true">›</span>
            </a>
          ))}
        </nav>

        <button type="button" className="more-logout" data-testid="more-logout" onClick={onLogout}>
          <Icon name="log-out" />
          登出
        </button>
      </div>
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
  );
}
