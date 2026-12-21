/**
 * useNotificationCenter：通知中心状态 hook。
 * 实时性约束：用户 WS 推送事件钉死 7 个（不新增通知帧）→ 由既有 task.status /
 * task.message(question) 帧驱动防抖 REST 校准刷新；重连全量刷新。
 */
import { describe, expect, it, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { useNotificationCenter } from '../../src/state/notifications';
import { ApiClient } from '../../src/api/client';
import { UserSocketStore } from '../../src/ws/socket';
import { MockWebSocket, lastSocket } from '../helpers/mockSocket';
import { fakeApi, routeTable } from '../helpers/fakeApi';
import { notification } from '../helpers/fixtures';

const LIST_URL = '/api/notifications';

function setup(store = true) {
  MockWebSocket.reset();
  vi.stubGlobal('WebSocket', MockWebSocket);
  const socketStore = store
    ? new UserSocketStore({
        fetchTicket: async () => 'tk',
        socketFactory: (url) => new MockWebSocket(url) as unknown as WebSocket,
        backoffBaseMs: 5,
      })
    : null;
  const client = new ApiClient();
  const hook = renderHook(() => useNotificationCenter(client, socketStore));
  return { socketStore, hook };
}

describe('useNotificationCenter', () => {
  it('初始 REST 加载 → items/unreadCount 落位', async () => {
    fakeApi(
      routeTable({
        'GET /api/notifications': {
          body: {
            notifications: [notification({ id: 7 }), notification({ id: 8, read_at: '2026-12-21T09:00:00.000Z' })],
            unread_count: 1,
          },
        },
      }),
    );
    const { hook } = setup();
    await waitFor(() => expect(hook.result.current.items).toHaveLength(2));
    expect(hook.result.current.unreadCount).toBe(1);
    expect(hook.result.current.error).toBeNull();
  });

  it('client=null（未认证）→ 惰性：不发请求、状态清零', async () => {
    const { calls } = fakeApi(routeTable({}));
    const hook = renderHook(() => useNotificationCenter(null, null));
    expect(hook.result.current.items).toBeNull();
    expect(hook.result.current.unreadCount).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it('task.status 帧 → 防抖校准刷新；task.message(comment) 帧不触发', async () => {
    let fetches = 0;
    fakeApi((call) => {
      if (call.path.split('?')[0] === LIST_URL && call.method === 'GET') {
        fetches += 1;
        return { body: { notifications: [notification({ id: fetches })], unread_count: fetches } };
      }
      return { status: 404 };
    });
    const { socketStore, hook } = setup();
    await waitFor(() => expect(hook.result.current.items).toHaveLength(1));
    const baseline = fetches;

    socketStore?.connect();
    await vi.waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    lastSocket().simulateOpen();
    lastSocket().simulateMessage({ type: 'task.message', task_id: 'T-1', message: { id: 1, kind: 'comment', content: 'c', author_type: 'user' } });
    lastSocket().simulateMessage({ type: 'task.status', task_id: 'T-1', status: 'done' });
    lastSocket().simulateMessage({ type: 'task.status', task_id: 'T-1', status: 'failed' });
    // 防抖：连发帧只触发一次刷新（先等状态落位=响应已应用，再核对 GET 恰一次）
    await vi.waitFor(() => expect(hook.result.current.unreadCount).toBe(baseline + 1), { timeout: 2000 });
    expect(fetches).toBe(baseline + 1);
    socketStore?.disconnect();
  });

  it('task.message(question) 帧 → 触发校准刷新（待确认通知新增）', async () => {
    let fetches = 0;
    fakeApi((call) => {
      if (call.path.split('?')[0] === LIST_URL && call.method === 'GET') {
        fetches += 1;
        return { body: { notifications: [], unread_count: 0 } };
      }
      return { status: 404 };
    });
    const { socketStore, hook } = setup();
    await waitFor(() => expect(fetches).toBe(1));
    socketStore?.connect();
    await vi.waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    lastSocket().simulateOpen();
    lastSocket().simulateMessage({ type: 'task.message', task_id: 'T-2', message: { id: 2, kind: 'question', content: 'q', author_type: 'agent' } });
    await vi.waitFor(() => expect(fetches).toBe(2), { timeout: 2000 });
    expect(hook.result.current.error).toBeNull();
    socketStore?.disconnect();
  });

  it('断线重连 → 立即全量校准刷新', async () => {
    let fetches = 0;
    fakeApi((call) => {
      if (call.path.split('?')[0] === LIST_URL && call.method === 'GET') {
        fetches += 1;
        return { body: { notifications: [], unread_count: 0 } };
      }
      return { status: 404 };
    });
    const { socketStore } = setup();
    await waitFor(() => expect(fetches).toBe(1));
    socketStore?.connect();
    await vi.waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    lastSocket().simulateOpen();
    lastSocket().simulateClose(1006);
    // backoffBaseMs=5：自动重连 → 非首次 open 触发 onReconnect
    await vi.waitFor(() => expect(MockWebSocket.instances.length).toBeGreaterThanOrEqual(2), { timeout: 2000 });
    lastSocket().simulateOpen();
    await vi.waitFor(() => expect(fetches).toBe(2), { timeout: 2000 });
    socketStore?.disconnect();
  });

  it('markRead：POST 单条已读 → 再校准刷新；API 失败也重合同步', async () => {
    const { calls } = fakeApi(
      routeTable({
        'GET /api/notifications': { body: { notifications: [], unread_count: 0 } },
        'POST /api/notifications/5/read': { status: 500, body: { error: 'internal_error' } },
      }),
    );
    const { hook } = setup(false);
    await waitFor(() => expect(hook.result.current.items).toEqual([]));
    await hook.result.current.markRead(5);
    const posts = calls.filter((c) => c.method === 'POST');
    expect(posts).toHaveLength(1);
    expect(posts[0]?.path).toBe('/api/notifications/5/read');
    // 失败路径同样触发校准 GET（以服务端状态为准）
    expect(calls.filter((c) => c.method === 'GET').length).toBeGreaterThanOrEqual(2);
  });

  it('markAllRead：POST /read-all → 再校准刷新', async () => {
    const { calls } = fakeApi(
      routeTable({
        'GET /api/notifications': { body: { notifications: [], unread_count: 0 } },
        'POST /api/notifications/read-all': { body: { ok: true, updated: 3 } },
      }),
    );
    const { hook } = setup(false);
    await waitFor(() => expect(hook.result.current.items).toEqual([]));
    await hook.result.current.markAllRead();
    expect(calls.some((c) => c.method === 'POST' && c.path === '/api/notifications/read-all')).toBe(true);
    expect(calls.filter((c) => c.method === 'GET').length).toBeGreaterThanOrEqual(2);
  });

  it('初始加载失败 → error 置位（code 透传），items 保持 null', async () => {
    fakeApi(routeTable({ 'GET /api/notifications': { status: 500, body: { error: 'internal_error' } } }));
    const { hook } = setup(false);
    await waitFor(() => expect(hook.result.current.error).toBe('internal_error'));
    expect(hook.result.current.items).toBeNull();
    expect(hook.result.current.unreadCount).toBe(0);
  });
});