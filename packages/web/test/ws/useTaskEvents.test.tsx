import { describe, expect, it, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { useTaskEvents } from '../../src/ws/useTaskEvents';
import { ApiClient } from '../../src/api/client';
import { UserSocketStore } from '../../src/ws/socket';
import { MockWebSocket, lastSocket } from '../helpers/mockSocket';
import { fakeApi } from '../helpers/fakeApi';
import { taskEvent } from '../helpers/fixtures';

function setup() {
  MockWebSocket.reset();
  vi.stubGlobal('WebSocket', MockWebSocket);
  const store = new UserSocketStore({
    fetchTicket: async () => 'tk',
    socketFactory: (url) => new MockWebSocket(url) as unknown as WebSocket,
    backoffBaseMs: 5, // 真实计时器下重连立即发生（避免与 waitFor 超时竞态）
  });
  const client = new ApiClient();
  const hook = renderHook(() => useTaskEvents('T-1', client, store));
  return { store, hook };
}

describe('useTaskEvents（断线→重连→after_seq 校准补传）', () => {
  it('初始 REST 加载并解析 payload JSON；payload 非法时降级为空对象', async () => {
    fakeApi((call) =>
      call.path === '/api/tasks/T-1/events'
        ? {
            body: {
              events: [
                taskEvent({ seq: 1, type: 'text', payload: JSON.stringify({ text: 'hello' }) }),
                taskEvent({ id: 902, seq: 2, type: 'gap', payload: '{bad json' }),
              ],
            },
          }
        : { status: 404 },
    );
    const { hook } = setup();
    await waitFor(() => expect(hook.result.current.events).toHaveLength(2));
    expect(hook.result.current.events[0]).toMatchObject({ seq: 1, type: 'text', payload: { text: 'hello' } });
    expect(hook.result.current.events[1]?.payload).toEqual({});
  });

  it('WS task.event 帧追加（本任务）并忽略他任务帧/重复 seq', async () => {
    fakeApi((call) => (call.path === '/api/tasks/T-1/events' ? { body: { events: [taskEvent({ seq: 1 })] } } : { status: 404 }));
    const { store, hook } = setup();
    await waitFor(() => expect(hook.result.current.events).toHaveLength(1));
    store.connect();
    await vi.waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    lastSocket().simulateOpen();
    lastSocket().simulateMessage({ type: 'task.event', task_id: 'T-1', seq: 2, event_type: 'tool_use', payload: { name: 'Bash' } });
    lastSocket().simulateMessage({ type: 'task.event', task_id: 'T-1', seq: 2, event_type: 'text', payload: {} });
    lastSocket().simulateMessage({ type: 'task.event', task_id: 'T-OTHER', seq: 9, event_type: 'text', payload: {} });
    await waitFor(() => expect(hook.result.current.events).toHaveLength(2));
    expect(hook.result.current.events[1]).toMatchObject({ seq: 2, type: 'tool_use' });
    store.disconnect();
  });

  it('重连 → 以 maxSeq 调 after_seq 补传，去重追加', async () => {
    const seenPaths: string[] = [];
    fakeApi((call) => {
      if (call.path.startsWith('/api/tasks/T-1/events')) {
        seenPaths.push(call.path);
        if (call.path.includes('after_seq=2')) {
          return { body: { events: [taskEvent({ id: 903, seq: 3, payload: JSON.stringify({ text: 'new' }) })] } };
        }
        return { body: { events: [taskEvent({ id: 901, seq: 2, payload: JSON.stringify({ text: 'old' }) })] } };
      }
      return { status: 404 };
    });
    const { store, hook } = setup();
    await waitFor(() => expect(hook.result.current.events).toHaveLength(1));

    store.connect();
    await vi.waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    lastSocket().simulateOpen();
    lastSocket().simulateMessage({ type: 'task.event', task_id: 'T-1', seq: 2, event_type: 'text', payload: { text: 'dup' } });
    // 帧 seq==maxSeq（初始 REST 已含 seq2）→ 去重
    expect(hook.result.current.events).toHaveLength(1);

    lastSocket().simulateClose(1006);
    await vi.waitFor(() => expect(MockWebSocket.instances).toHaveLength(2));
    lastSocket().simulateOpen();
    await waitFor(() => expect(hook.result.current.events).toHaveLength(2));
    expect(seenPaths.some((p) => p.includes('after_seq=2'))).toBe(true);
    expect(hook.result.current.events[1]).toMatchObject({ seq: 3 });
    store.disconnect();
  });

  it('初始加载失败 → error 状态', async () => {
    fakeApi(() => ({ status: 500, body: { error: 'internal_error' } }));
    const { hook } = setup();
    await waitFor(() => expect(hook.result.current.error).toBeTruthy());
    expect(hook.result.current.events).toEqual([]);
  });

  it('store 为 null 时仅 REST 初始加载（不崩溃）', async () => {
    MockWebSocket.reset();
    fakeApi((call) => (call.path === '/api/tasks/T-1/events' ? { body: { events: [taskEvent({ seq: 1 })] } } : { status: 404 }));
    const client = new ApiClient();
    const { result } = renderHook(() => useTaskEvents('T-1', client, null));
    await waitFor(() => expect(result.current.events).toHaveLength(1));
  });

  it('重连补传失败 → 事件保持、不崩溃', async () => {
    MockWebSocket.reset();
    vi.stubGlobal('WebSocket', MockWebSocket);
    let failRefetch = false;
    fakeApi((call) => {
      if (call.path.startsWith('/api/tasks/T-1/events')) {
        if (failRefetch) return { status: 500, body: { error: 'internal_error' } };
        return { body: { events: [taskEvent({ seq: 1 })] } };
      }
      return { status: 404 };
    });
    const store = new UserSocketStore({
      fetchTicket: async () => 'tk',
      socketFactory: (url) => new MockWebSocket(url) as unknown as WebSocket,
      backoffBaseMs: 5,
    });
    const client = new ApiClient();
    const { result } = renderHook(() => useTaskEvents('T-1', client, store));
    await waitFor(() => expect(result.current.events).toHaveLength(1));

    failRefetch = true;
    store.connect();
    await vi.waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    lastSocket().simulateOpen();
    lastSocket().simulateClose(1006);
    await vi.waitFor(() => expect(MockWebSocket.instances).toHaveLength(2));
    lastSocket().simulateOpen();
    await new Promise((r) => setTimeout(r, 30));
    expect(result.current.events).toHaveLength(1);
    expect(result.current.error).toBeNull();
    store.disconnect();
  });
});