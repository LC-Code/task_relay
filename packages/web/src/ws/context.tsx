import { createContext, useContext, type ReactElement, type ReactNode } from 'react';
import type { UserSocketStore } from './socket';

const SocketContext = createContext<UserSocketStore | null>(null);

export interface SocketProviderProps {
  store: UserSocketStore | null;
  children: ReactNode;
}

export function SocketProvider({ store, children }: SocketProviderProps): ReactElement {
  return <SocketContext.Provider value={store}>{children}</SocketContext.Provider>;
}

/** 当前用户 WS store（未认证/测试隔离场景为 null） */
export function useWsStore(): UserSocketStore | null {
  return useContext(SocketContext);
}