import type { ReactElement } from 'react';
import { WsStatusIndicator } from './WsStatusIndicator';
import type { SocketStatus } from '../ws/socket';
import type { AuthUser } from '../api/types';

export interface TopNavProps {
  user: AuthUser;
  wsStatus: SocketStatus;
  onLogout: () => void;
}

/** 全局导航：页面入口 + WS 断线指示 + 登出（管理入口仅 role=admin） */
export function TopNav({ user, wsStatus, onLogout }: TopNavProps): ReactElement {
  return (
    <nav className="topnav" data-testid="topnav" aria-label="主导航">
      <span className="brand">TaskRelay</span>
      <a data-testid="nav-board" href="#/board">
        看板
      </a>
      <a data-testid="nav-agents" href="#/agents">
        Agents
      </a>
      <a data-testid="nav-projects" href="#/projects">
        项目
      </a>
      <a data-testid="nav-schedules" href="#/schedules">
        调度
      </a>
      {user.role === 'admin' ? (
        <a data-testid="nav-admin" href="#/admin">
          管理
        </a>
      ) : null}
      <span className="nav-spacer" />
      <WsStatusIndicator status={wsStatus} />
      <span className="nav-user">{user.email}</span>
      <button type="button" data-testid="logout-button" onClick={onLogout}>
        登出
      </button>
    </nav>
  );
}