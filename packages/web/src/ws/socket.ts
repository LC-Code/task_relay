export type SocketStatus = 'idle' | 'connecting' | 'open' | 'closed';

export interface UserSocketOptions {
  /** POST /api/ws/ticket → ticket（Bearer 认证由 client 注入） */
  fetchTicket: () => Promise<string>;
  /** 测试注入 MockWebSocket；缺省用全局 WebSocket 构造器 */
  socketFactory?: (url: string) => WebSocket;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
}

type FrameListener = (frame: unknown) => void;
type StatusListener = (status: SocketStatus) => void;
type ReconnectListener = () => void;

/** wss/ws URL 推导：https 页面 → wss；ticket URL 编码 */
export function buildWsUrl(ticket: string, protocol?: string, host?: string): string {
  const proto = protocol ?? (typeof location !== 'undefined' ? location.protocol : 'http:');
  const hostPart = host ?? (typeof location !== 'undefined' ? location.host : 'localhost');
  const wsProto = proto === 'https:' ? 'wss:' : 'ws:';
  return `${wsProto}//${hostPart}/api/ws?ticket=${encodeURIComponent(ticket)}`;
}

/**
 * 用户 WS 通道 store（框架无关，可单测）：
 * ticket 建连 → 帧分发 → 异常断开指数退避重连 → 重连成功发 onReconnect（校准信号）。
 * 校准语义：重连后页面应 REST 全量刷新 + GET events?after_seq=<lastSeq> 补传。
 */
export class UserSocketStore {
  private readonly opts: Required<Pick<UserSocketOptions, 'fetchTicket' | 'backoffBaseMs' | 'backoffMaxMs'>> & {
    socketFactory: (url: string) => WebSocket;
  };

  private ws: WebSocket | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private attempt = 0;
  private stopped = false;
  private everConnected = false;
  private status: SocketStatus = 'idle';

  private statusListeners: StatusListener[] = [];
  private frameListeners: FrameListener[] = [];
  private reconnectListeners: ReconnectListener[] = [];

  constructor(opts: UserSocketOptions) {
    this.opts = {
      fetchTicket: opts.fetchTicket,
      socketFactory: opts.socketFactory ?? ((url: string) => new WebSocket(url)),
      backoffBaseMs: opts.backoffBaseMs ?? 1000,
      backoffMaxMs: opts.backoffMaxMs ?? 30_000,
    };
  }

  getStatus(): SocketStatus {
    return this.status;
  }

  connect(): void {
    if (this.stopped || this.status === 'open' || this.status === 'connecting') return;
    this.stopped = false;
    this.setStatus('connecting');
    void this.openOnce();
  }

  disconnect(): void {
    this.stopped = true;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.ws) {
      this.ws.onclose = null;
      this.ws.close();
      this.ws = null;
    }
    this.setStatus('idle');
  }

  onFrame(listener: FrameListener): () => void {
    this.frameListeners.push(listener);
    return () => {
      this.frameListeners = this.frameListeners.filter((l) => l !== listener);
    };
  }

  onStatusChange(listener: StatusListener): () => void {
    this.statusListeners.push(listener);
    return () => {
      this.statusListeners = this.statusListeners.filter((l) => l !== listener);
    };
  }

  /** 重连成功（非首次建连）回调：调用方做 REST 校准 */
  onReconnect(listener: ReconnectListener): () => void {
    this.reconnectListeners.push(listener);
    return () => {
      this.reconnectListeners = this.reconnectListeners.filter((l) => l !== listener);
    };
  }

  private setStatus(next: SocketStatus): void {
    if (this.status === next) return;
    this.status = next;
    for (const listener of [...this.statusListeners]) listener(next);
  }

  private async openOnce(): Promise<void> {
    let ticket: string;
    try {
      ticket = await this.opts.fetchTicket();
    } catch {
      if (this.stopped) return;
      this.setStatus('closed');
      this.scheduleReconnect();
      return;
    }
    if (this.stopped) return;
    try {
      const ws = this.opts.socketFactory(buildWsUrl(ticket));
      this.ws = ws;
      ws.onopen = () => {
        this.setStatus('open');
        if (this.everConnected) {
          for (const listener of [...this.reconnectListeners]) listener();
        }
        this.everConnected = true;
      };
      ws.onmessage = (ev: MessageEvent) => {
        try {
          const frame = JSON.parse(String(ev.data)) as unknown;
          if (frame && typeof frame === 'object') {
            for (const listener of [...this.frameListeners]) listener(frame);
          }
        } catch {
          /* 非法帧静默丢弃 */
        }
      };
      ws.onclose = () => {
        this.ws = null;
        if (this.stopped) return;
        this.setStatus('closed');
        this.scheduleReconnect();
      };
      ws.onerror = () => {
        /* close 事件随后到达，统一在 onclose 处理 */
      };
    } catch {
      if (this.stopped) return;
      this.setStatus('closed');
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.timer !== null) return;
    const delay = Math.min(this.opts.backoffMaxMs, this.opts.backoffBaseMs * 2 ** this.attempt);
    this.attempt += 1;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.stopped) return;
      this.setStatus('connecting');
      void this.openOnce();
    }, delay);
  }
}