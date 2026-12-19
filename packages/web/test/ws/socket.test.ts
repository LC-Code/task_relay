import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UserSocketStore, buildWsUrl, type SocketStatus } from '../../src/ws/socket';
import { MockWebSocket, lastSocket } from '../helpers/mockSocket';

function makeStore(opts: { ticketFails?: boolean } = {}) {
  const fetchTicket = vi.fn(async () => {
    if (opts.ticketFails) throw new Error('ticket failed');
    return 'tk-123';
  });
  const store = new UserSocketStore({
    fetchTicket,
    socketFactory: (url) => new MockWebSocket(url) as unknown as WebSocket,
    backoffBaseMs: 1000,
    backoffMaxMs: 8000,
  });
  return { store, fetchTicket };
}

function statusOf(store: UserSocketStore): SocketStatus {
  return store.getStatus();
}

describe('buildWsUrl', () => {
  it('http 页面 → ws://；https → wss://；携带 ticket', () => {
    expect(buildWsUrl('tk 1', 'http:', 'hub.example.com')).toBe('ws://hub.example.com/api/ws?ticket=tk%201');
    expect(buildWsUrl('tk', 'https:', 'hub.example.com')).toBe('wss://hub.example.com/api/ws?ticket=tk');
  });
});

describe('UserSocketStore 连接生命周期', () => {
  beforeEach(() => {
    MockWebSocket.reset();
    vi.useFakeTimers();
  });

  it('connect：取 ticket → 建连 → open 后状态为 open', async () => {
    const { store, fetchTicket } = makeStore();
    store.connect();
    await vi.waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    expect(fetchTicket).toHaveBeenCalled();
    expect(lastSocket().url).toContain('/api/ws?ticket=tk-123');
    expect(statusOf(store)).toBe('connecting');
    lastSocket().simulateOpen();
    expect(statusOf(store)).toBe('open');
  });

  it('open 后分发解析帧给 onFrame 监听者；非法 JSON 静默忽略', async () => {
    const { store } = makeStore();
    const frames: unknown[] = [];
    store.onFrame((f) => frames.push(f));
    store.connect();
    await vi.waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    lastSocket().simulateOpen();
    lastSocket().simulateMessage({ type: 'task.status', task_id: 'T-1', status: 'running' });
    lastSocket().simulateRawMessage('{not json');
    expect(frames).toEqual([{ type: 'task.status', task_id: 'T-1', status: 'running' }]);
  });

  it('异常断开 → closed，退避后自动重连；重连成功 open 触发 onReconnect（校准信号），首次 open 不触发', async () => {
    const { store } = makeStore();
    const reconnects: number[] = [];
    store.onReconnect(() => reconnects.push(Date.now()));
    store.connect();
    await vi.waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    lastSocket().simulateOpen();
    expect(reconnects).toHaveLength(0);

    lastSocket().simulateClose(1006);
    expect(statusOf(store)).toBe('closed');

    // 退避 base*2^0 = 1000ms 内不重连
    await vi.advanceTimersByTimeAsync(999);
    expect(MockWebSocket.instances).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(MockWebSocket.instances).toHaveLength(2);
    lastSocket().simulateOpen();
    expect(statusOf(store)).toBe('open');
    expect(reconnects).toHaveLength(1);

    // 再次断开：退避翻倍（2000ms）
    lastSocket().simulateClose(1006);
    await vi.advanceTimersByTimeAsync(1999);
    expect(MockWebSocket.instances).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(MockWebSocket.instances).toHaveLength(3);
  });

  it('退避封顶 backoffMaxMs', async () => {
    const { store } = makeStore();
    store.connect();
    await vi.waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    lastSocket().simulateOpen();
    for (let i = 0; i < 6; i++) {
      lastSocket().simulateClose(1006);
      await vi.advanceTimersByTimeAsync(8000);
      lastSocket().simulateOpen();
    }
    // 第 6 次重连延迟应为 max 8000（而非 2^5*1000=32000 前还需等待）
    expect(MockWebSocket.instances.length).toBeGreaterThanOrEqual(7);
  });

  it('disconnect：关闭连接且不再重连', async () => {
    const { store } = makeStore();
    store.connect();
    await vi.waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    lastSocket().simulateOpen();
    store.disconnect();
    expect(statusOf(store)).toBe('idle');
    lastSocket().simulateClose(1006);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(MockWebSocket.instances).toHaveLength(1);
  });

  it('ticket 获取失败 → 按退避重试，不抛未捕获异常', async () => {
    const { store } = makeStore({ ticketFails: true });
    store.connect();
    await vi.advanceTimersByTimeAsync(1000);
    // 第二次尝试仍失败；不产生 socket
    expect(MockWebSocket.instances).toHaveLength(0);
    expect(statusOf(store)).not.toBe('open');
    store.disconnect();
  });

  it('状态变化通知监听者', async () => {
    const { store } = makeStore();
    const seen: SocketStatus[] = [];
    store.onStatusChange((s) => seen.push(s));
    store.connect();
    await vi.waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    lastSocket().simulateOpen();
    expect(seen).toContain('connecting');
    expect(seen).toContain('open');
  });

  it('onFrame/onStatusChange/onReconnect 返回取消订阅函数', async () => {
    const { store } = makeStore();
    const frames: unknown[] = [];
    const off = store.onFrame((f) => frames.push(f));
    off();
    store.connect();
    await vi.waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    lastSocket().simulateOpen();
    lastSocket().simulateMessage({ type: 'task.status' });
    expect(frames).toHaveLength(0);
  });

  it('socketFactory 抛错 → 按退避重试，不崩溃', async () => {
    const store = new UserSocketStore({
      fetchTicket: async () => 'tk',
      socketFactory: () => {
        throw new Error('boom');
      },
      backoffBaseMs: 1000,
      backoffMaxMs: 8000,
    });
    store.connect();
    await vi.advanceTimersByTimeAsync(1000); // 第 1 次重试
    await vi.advanceTimersByTimeAsync(2000); // 第 2 次重试
    expect(store.getStatus()).not.toBe('open');
    store.disconnect();
    expect(store.getStatus()).toBe('idle');
  });

  it('connecting/open 状态下重复 connect 为幂等 no-op', async () => {
    const { store } = makeStore();
    store.connect();
    await vi.waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    store.connect(); // connecting：忽略
    expect(MockWebSocket.instances).toHaveLength(1);
    lastSocket().simulateOpen();
    store.connect(); // open：忽略
    expect(MockWebSocket.instances).toHaveLength(1);
    store.disconnect();
  });
});