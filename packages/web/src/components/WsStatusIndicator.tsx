import type { ReactElement } from 'react';
import type { SocketStatus } from '../ws/socket';

const LABELS: Record<SocketStatus, string> = {
  idle: '未连接',
  connecting: '连接中',
  open: '在线',
  closed: '重连中',
};

export interface WsStatusIndicatorProps {
  status: SocketStatus;
}

/** 全局 WS 断线指示（client-connection §6：断线须可见 + 自动重连） */
export function WsStatusIndicator({ status }: WsStatusIndicatorProps): ReactElement {
  return (
    <span className={`ws-indicator ws-${status}`} data-testid="ws-status" data-status={status} role="status">
      {LABELS[status]}
    </span>
  );
}