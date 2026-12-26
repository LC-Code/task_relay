import { WebSocket } from 'ws';
import { backoffBase, EventBuffer, PongTracker, type BufferedTerminal } from './buffer.js';

/**
 * Agent WS 客户端（client-connection §1.3-1.6）。
 * 断线期间任务续跑、事件入缓冲；重连后 hello 申报 + 有序补传 + agent_ready/flush_done 握手。
 * transport 注入点便于测试。
 */

export interface Transport {
  send: (data: string) => void;
  close: (code?: number, reason?: string) => void;
  on: (ev: 'open' | 'message' | 'close' | 'error', cb: (...args: unknown[]) => void) => void;
}

/**
 * WS 握手（TCP+TLS+Upgrade）最长时间（T-130 · 2026-12-27 服务器冻结事故）：ws 库缺省
 * 禁用握手超时——服务器半冻结（内核应答 TCP、用户态挂起）时 TCP 可连但 TLS/Upgrade
 * 永不完成，连接永久卡 CONNECTING：无 open、无 error、无 close → 重连逻辑（挂 close）
 * 永不触发 → agent 静默失联且恢复后不自愈。设超时后 ws 发 error（Opening handshake
 * has timed out）→ close(1006)，既有退避重链接管；已实证覆盖 TCP 无响应 / TLS 挂起 /
 * TCP 连接挂起三段。
 */
export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 15_000;

export interface WsTransportOptions {
  headers?: Record<string, string>;
  /** 握手超时覆盖（测试缩短用）；缺省 DEFAULT_HANDSHAKE_TIMEOUT_MS */
  handshakeTimeoutMs?: number;
}

/** 缺省 transport 工厂：ws WebSocket 薄封装（握手超时在此收口，AgentConnection 注入点不变） */
export function createWsTransport(url: string, options: WsTransportOptions = {}): Transport {
  return new WebSocket(url, {
    headers: options.headers ?? {},
    handshakeTimeout: options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS,
  }) as unknown as Transport;
}

export interface TransportFactory {
  (): Transport;
}

export interface HelloPayload {
  protocol: number;
  hostname: string;
  version: string;
  project_id: number;
  allowed_workdirs: string[];
  max_concurrency: number;
  running_tasks: string[];
  completed_pending: string[];
  /** 能力声明（docs/agent-upgrade.md §5；如 ['upgrade']）；旧 hub 忽略未知可选字段 */
  caps?: string[];
}

export interface ConnectionHandlers {
  onFrame: (frame: Record<string, unknown>) => void;
  getHello: () => HelloPayload;
  /** 重连握手完成后回调（flush 缓冲 + agent_ready 由此触发） */
  onConnected: () => void;
  onDisconnected: () => void;
}

export interface AgentConnectionOptions {
  token: string;
  transportFactory: TransportFactory;
  handlers: ConnectionHandlers;
  pingIntervalMs?: number;
  jitter?: boolean;
  random?: () => number;
  /** 连接生命周期日志（T-130 可观测性：连接尝试/失败原因/重连排程不再排障盲区） */
  log?: (message: string) => void;
}

/** 升级通道帧（docs/agent-upgrade.md §6）：drain 可能跨断线（等待在跑工作数小时），
 *  帧不入任务缓冲（无 task_id）而走独立 outbox——断线期保留最近若干帧，重连握手后按序补传。 */
const UPGRADE_OUTBOX_TYPES = new Set(['upgrade_accepted', 'upgrade_deferred', 'upgrade_done', 'upgrade_failed']);
const UPGRADE_OUTBOX_MAX = 8;

export class AgentConnection {
  private transport: Transport | null = null;
  private open = false;
  private attempt = 0;
  private pong = new PongTracker();
  private pingTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private buffer = new EventBuffer(10_000);
  private stopped = false;
  private awaitingHelloOk = false;
  private upgradeOutbox: Record<string, unknown>[] = [];

  constructor(private opts: AgentConnectionOptions) {}

  start(): void {
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.transport?.close(1000, 'agent_stop');
    this.transport = null;
  }

  /** 发送帧：连接断开时入缓冲（事件/终态/升级通道帧），重连后有序补传 */
  send(frame: Record<string, unknown>): void {
    if (this.open && this.transport) {
      this.transport.send(JSON.stringify(frame));
      return;
    }
    const taskId = String(frame.task_id ?? '');
    if (frame.type === 'event_batch') {
      for (const ev of (frame.events as Array<{ seq: number; type: string; payload: Record<string, unknown> }>) ?? []) {
        this.buffer.append(taskId, ev.seq, ev.type, ev.payload);
      }
    } else if (frame.type === 'complete' || frame.type === 'fail') {
      this.buffer.appendTerminal(taskId, frame as BufferedTerminal);
    } else if (typeof frame.type === 'string' && UPGRADE_OUTBOX_TYPES.has(frame.type)) {
      // 升级通道帧 outbox：容量上限丢最旧（done/failed 为终态帧，保留最近状态有意义）
      this.upgradeOutbox.push(frame);
      if (this.upgradeOutbox.length > UPGRADE_OUTBOX_MAX) this.upgradeOutbox.splice(0, this.upgradeOutbox.length - UPGRADE_OUTBOX_MAX);
    }
  }

  private connect(): void {
    if (this.stopped) return;
    const transport = this.opts.transportFactory();
    this.transport = transport;
    this.awaitingHelloOk = false;

    transport.on('open', () => {
      const failedAttempts = this.attempt;
      this.open = true;
      this.attempt = 0;
      this.opts.log?.(failedAttempts > 0 ? `ws connected (after ${failedAttempts} failed attempts)` : 'ws connected');
      this.pong.notePong();
      this.pingTimer = setInterval(() => {
        this.pong.notePingSent();
        if (this.pong.dead()) {
          // 半开连接：判死 → 关闭触发重连（§1.3）
          this.transport?.close(4001, 'pong_dead');
          return;
        }
        this.transport?.send(JSON.stringify({ type: 'ping' }));
      }, this.opts.pingIntervalMs ?? 30_000);
      transport.send(JSON.stringify({ type: 'hello', ...this.opts.handlers.getHello() }));
      this.awaitingHelloOk = true;
    });

    transport.on('message', (...args: unknown[]) => {
      let frame: Record<string, unknown>;
      try {
        frame = JSON.parse(String(args[0])) as Record<string, unknown>;
      } catch {
        return;
      }
      if (frame.type === 'pong') {
        this.pong.notePong();
        return;
      }
      if (frame.type === 'hello_ok' && this.awaitingHelloOk) {
        this.awaitingHelloOk = false;
        this.flushBuffered();
        this.opts.handlers.onConnected();
        return;
      }
      this.opts.handlers.onFrame(frame);
    });

    transport.on('close', (...args: unknown[]) => {
      this.open = false;
      if (this.pingTimer) clearInterval(this.pingTimer);
      this.pingTimer = null;
      this.opts.handlers.onDisconnected();
      if (this.stopped) return;
      const code = Number(args[0] ?? 1006);
      // 4401/4403 配置错误：停重连（client-connection §1.3）
      if (code === 4401 || code === 4403) {
        this.opts.log?.(`ws closed (code=${code}); reconnect stopped (config error)`);
        return;
      }
      const delay = backoffBase(this.attempt) * (this.opts.jitter === false ? 1 : 0.8 + 0.4 * (this.opts.random?.() ?? 0.5));
      this.attempt += 1;
      // T-130 可观测性：重连尝试排程入日志（事故期间零输出盲区消除）
      this.opts.log?.(`ws disconnected (code=${code}); reconnect #${this.attempt} in ${Math.round(delay)}ms`);
      this.reconnectTimer = setTimeout(() => this.connect(), delay);
    });

    transport.on('error', (...args: unknown[]) => {
      // error 后通常跟随 close（重连由 close 驱动，此处不重复处理）；
      // 失败原因入日志（如握手超时 "Opening handshake has timed out"，T-130）
      const err = args[0];
      this.opts.log?.(`ws error: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  private flushBuffered(): void {
    for (const taskId of this.buffer.runningTaskIds()) {
      const events = this.buffer.drain(taskId);
      if (events.length > 0) {
        this.openSend({ type: 'event_batch', task_id: taskId, events });
      }
    }
    // 终态 flush（缓冲中的 complete/fail）
    for (const taskId of this.buffer.terminalTaskIds()) {
      const term = this.buffer.takeTerminal(taskId);
      if (term) this.openSend(term);
    }
    // 升级通道帧 flush（断线期受理/deferred/done/failed 补传；hub 状态机幂等容忍重放）
    for (const frame of this.upgradeOutbox.splice(0)) {
      this.openSend(frame);
    }
    this.openSend({ type: 'agent_ready' });
  }

  private openSend(frame: Record<string, unknown>): void {
    this.transport?.send(JSON.stringify(frame));
  }

  isOpen(): boolean {
    return this.open;
  }

  /** 缓冲中仍在执行的任务（hello.running_tasks 申报用） */
  bufferedRunningTaskIds(): string[] {
    return this.buffer.runningTaskIds();
  }

  /** 缓冲中待 flush 终态的任务（hello.completed_pending 申报用） */
  bufferedTerminalIds(): string[] {
    return this.buffer.terminalTaskIds();
  }
}