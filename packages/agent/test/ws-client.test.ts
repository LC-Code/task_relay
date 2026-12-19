import { describe, expect, it, vi } from 'vitest';
import { AgentConnection, type Transport } from '../src/ws-client.js';

class FakeTransport implements Transport {
  sent: string[] = [];
  closedWith: [number | undefined, string | undefined] | null = null;
  private handlers: Record<string, Array<(...args: unknown[]) => void>> = {};
  openState = false;

  send = (data: string): void => {
    this.sent.push(data);
  };
  close = (code?: number, reason?: string): void => {
    this.closedWith = [code, reason];
    this.openState = false;
    this.emit('close', code, reason);
  };
  on = (ev: string, cb: (...args: unknown[]) => void): void => {
    (this.handlers[ev] ??= []).push(cb);
  };
  emit = (ev: string, ...args: unknown[]): void => {
    for (const cb of this.handlers[ev] ?? []) cb(...args);
  };
  openNow(): void {
    this.openState = true;
    this.emit('open');
  }
  messageNow(obj: unknown): void {
    this.emit('message', JSON.stringify(obj));
  }
}

function makeConn(overrides: Partial<Parameters<typeof AgentConnection.prototype.constructor>[0]> = {}) {
  const transports: FakeTransport[] = [];
  const frames: Record<string, unknown>[] = [];
  const events: string[] = [];
  const conn = new AgentConnection({
    token: 'tr_x',
    transportFactory: () => {
      const t = new FakeTransport();
      transports.push(t);
      return t;
    },
    handlers: {
      onFrame: (f) => frames.push(f),
      getHello: () => ({ protocol: 1, hostname: 'h', version: '0.1.0', project_id: 1, allowed_workdirs: [], max_concurrency: 1, running_tasks: [], completed_pending: [] }),
      onConnected: () => events.push('connected'),
      onDisconnected: () => events.push('disconnected'),
    },
    pingIntervalMs: 100,
    jitter: false,
    ...overrides,
  });
  return { conn, transports, frames, events };
}

describe('AgentConnection（连接生命周期）', () => {
  it('open 即发 hello（含申报字段）；hello_ok 触发 onConnected', () => {
    const { conn, transports, events } = makeConn();
    conn.start();
    const t = transports[0];
    t.openNow();
    const hello = JSON.parse(t.sent[0]);
    expect(hello.type).toBe('hello');
    expect(hello.running_tasks).toEqual([]);
    t.messageNow({ type: 'hello_ok', agent_id: '1' });
    expect(events).toContain('connected');
    conn.stop();
  });

  it('断线期间 send 入缓冲；重连 hello_ok 后有序补传 + agent_ready', async () => {
    const { conn, transports } = makeConn();
    conn.start();
    const t1 = transports[0];
    t1.openNow();
    t1.messageNow({ type: 'hello_ok' });
    vi.useFakeTimers();
    t1.close(1006); // 退避定时器须在 fake timer 下创建
    await vi.advanceTimersByTimeAsync(1000);
    // 断线期间（open=false）事件入缓冲（含终态）
    conn.send({ type: 'event_batch', task_id: 'T-1', events: [{ seq: 1, type: 'text', payload: {} }, { seq: 0, type: 'text', payload: {} }] });
    conn.send({ type: 'complete', task_id: 'T-1', session_id: 's', result: 'r' });
    const t2 = transports[1];
    t2.openNow();
    t2.messageNow({ type: 'hello_ok' });
    const flushed = t2.sent.map((s) => JSON.parse(s));
    const batch = flushed.find((f) => f.type === 'event_batch');
    expect(batch.events.map((e: { seq: number }) => e.seq)).toEqual([0, 1]); // 有序
    expect(flushed.some((f) => f.type === 'complete')).toBe(true);
    expect(flushed.some((f) => f.type === 'agent_ready')).toBe(true);
    conn.stop();
  });

  it('4401/4403 关闭停重连；其他码退避重连', async () => {
    const { conn, transports } = makeConn();
    conn.start();
    transports[0].openNow();
    vi.useFakeTimers();
    transports[0].close(4401);
    await vi.advanceTimersByTimeAsync(120_000);
    vi.useRealTimers();
    expect(transports.length).toBe(1); // 配置错误停重连

    const second = makeConn();
    second.conn.start();
    second.transports[0].openNow();
    vi.useFakeTimers();
    second.transports[0].close(1006);
    await vi.advanceTimersByTimeAsync(1000);
    vi.useRealTimers();
    expect(second.transports.length).toBe(2);
    second.conn.stop();
  });

  it('pong 缺失 3 周期判死 → close 触发重连', () => {
    const { conn, transports } = makeConn({ pingIntervalMs: 10 });
    conn.start();
    const t = transports[0];
    t.openNow();
    // 不回 pong：3 个 ping 周期后判死
    const deadClose = vi.spyOn(t, 'close');
    return new Promise<void>((resolve) => {
      setTimeout(() => {
        expect(deadClose).toHaveBeenCalled();
        conn.stop();
        resolve();
      }, 60);
    });
  });

  it('帧路由：非 pong/hello_ok 帧交 handlers.onFrame', () => {
    const { conn, transports, frames } = makeConn();
    conn.start();
    const t = transports[0];
    t.openNow();
    t.messageNow({ type: 'assign', task_id: 'T-1' });
    expect(frames[0]).toMatchObject({ type: 'assign', task_id: 'T-1' });
    conn.stop();
  });
});