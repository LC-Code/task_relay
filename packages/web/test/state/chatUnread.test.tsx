/**
 * useChatUnread：会话未读与回复提醒（T-115，独立于通知中心）。
 * 轮询聚合 totalUnread；chat.event（agent 回复）帧驱动：正打开会话 → POST read 上报已读 +
 * 刷新（toast 抑制）；其他会话 → toast 入队（topic 取自列表、上限裁剪）；dismissToast 出队。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderHook, waitFor, act } from '@testing-library/react';
import { useChatUnread } from '../../src/state/chatUnread';
import { ApiClient } from '../../src/api/client';
import { UserSocketStore } from '../../src/ws/socket';
import { MockWebSocket, lastSocket } from '../helpers/mockSocket';
import { fakeApi, routeTable } from '../helpers/fakeApi';
import type { ChatSessionListItem } from '../../src/api/types';

function listItem(over: Partial<ChatSessionListItem> & { id: number }): ChatSessionListItem {
  return {
    project_id: 1,
    status: 'active',
    summary: null,
    preview: null,
    message_count: 0,
    created_at: '2026-12-23 08:00:00',
    updated_at: '2026-12-23 09:00:00',
    ...over,
  };
}

function agentReplyFrame(sessionId: number, content = '收到，已收口推送'): unknown {
  return { type: 'chat.event', session_id: sessionId, message: { id: 9, role: 'agent', kind: 'message', content, status: 'replied' } };
}

function setup(activeSessionId: number | null = null) {
  MockWebSocket.reset();
  vi.stubGlobal('WebSocket', MockWebSocket);
  const socketStore = new UserSocketStore({
    fetchTicket: async () => 'tk',
    socketFactory: (url) => new MockWebSocket(url) as unknown as WebSocket,
    backoffBaseMs: 5,
  });
  const client = new ApiClient();
  const hook = renderHook(({ active }) => useChatUnread(client, socketStore, active), { initialProps: { active: activeSessionId } });
  return { socketStore, hook };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('useChatUnread（T-115 会话未读）', () => {
  it('初始轮询 → sessions 落位、totalUnread = 各会话未读之和', async () => {
    fakeApi(
      routeTable({
        'GET /api/chat/sessions': {
          body: {
            sessions: [
              listItem({ id: 1, unread_count: 2, topic: '甲' }),
              listItem({ id: 2, unread_count: 3, topic: '乙' }),
              listItem({ id: 3, unread_count: 0 }),
            ],
          },
        },
      }),
    );
    const { hook, socketStore } = setup(null);
    await waitFor(() => expect(hook.result.current.sessions).toHaveLength(3));
    expect(hook.result.current.totalUnread).toBe(5);
    expect(hook.result.current.toasts).toEqual([]);
    socketStore.disconnect();
  });

  it('非正打开会话收到 agent 回复帧 → toast 入队（topic 取列表；用户消息/进度帧不触发）', async () => {
    fakeApi(
      routeTable({
        'GET /api/chat/sessions': { body: { sessions: [listItem({ id: 7, topic: '拆分收口方案', unread_count: 1 })] } },
      }),
    );
    const { socketStore, hook } = setup(null);
    await waitFor(() => expect(hook.result.current.sessions).not.toBeNull());
    socketStore.connect();
    await vi.waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    lastSocket().simulateOpen();
    // agent 回复 → 入队
    lastSocket().simulateMessage(agentReplyFrame(7, '收到，已按两提交收口并推送'));
    await waitFor(() => expect(hook.result.current.toasts).toHaveLength(1));
    expect(hook.result.current.toasts[0]?.topic).toBe('拆分收口方案');
    expect(hook.result.current.toasts[0]?.sessionId).toBe(7);
    expect(hook.result.current.toasts[0]?.snippet).toContain('收口');
    // 用户消息帧 / task_progress / tool_activity → 不触发
    const count = hook.result.current.toasts.length;
    lastSocket().simulateMessage({ type: 'chat.event', session_id: 7, message: { id: 10, role: 'user', kind: 'message', content: '好' } });
    lastSocket().simulateMessage({ type: 'chat.event', session_id: 7, message: { id: -10, role: 'system', kind: 'task_progress', content: 'started' } });
    lastSocket().simulateMessage({ type: 'chat.event', session_id: 7, message: { id: -11, role: 'system', kind: 'tool_activity', content: 'Bash', tool: 'Bash' } });
    expect(hook.result.current.toasts).toHaveLength(count);
    socketStore.disconnect();
  });

  it('正打开会话收到回复帧 → POST read 上报 + toast 抑制', async () => {
    const { calls } = fakeApi(
      routeTable({
        'GET /api/chat/sessions': { body: { sessions: [listItem({ id: 7, topic: 'T', unread_count: 1 })] } },
        'POST *': { status: 204 },
      }),
    );
    const { socketStore, hook } = setup(null);
    await waitFor(() => expect(hook.result.current.sessions).not.toBeNull());
    socketStore.connect();
    await vi.waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    lastSocket().simulateOpen();
    act(() => {
      hook.rerender({ active: 7 });
    });
    await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.path === '/api/chat/sessions/7/read')).toBe(true));
    // 打开期间回复 → 不弹 toast、再次上报已读
    const postsBefore = calls.filter((c) => c.method === 'POST').length;
    lastSocket().simulateMessage(agentReplyFrame(7));
    await waitFor(() => expect(calls.filter((c) => c.method === 'POST').length).toBe(postsBefore + 1));
    expect(hook.result.current.toasts).toEqual([]);
    socketStore.disconnect();
  });

  it('打开会话（activeSessionId 变化）→ 立即 POST read 上报已读', async () => {
    const { calls } = fakeApi(
      routeTable({
        'GET /api/chat/sessions': { body: { sessions: [listItem({ id: 4, unread_count: 2 })] } },
        'POST *': { status: 204 },
      }),
    );
    const { hook, socketStore } = setup(null);
    await waitFor(() => expect(hook.result.current.totalUnread).toBe(2));
    act(() => {
      hook.rerender({ active: 4 });
    });
    await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.path === '/api/chat/sessions/4/read')).toBe(true));
    socketStore.disconnect();
  });

  it('toast 队列上限 5（同会话连发多条回复淘汰最旧）；dismissToast 出队', async () => {
    fakeApi(
      routeTable({
        'GET /api/chat/sessions': { body: { sessions: [listItem({ id: 7, topic: 'T' })] } },
      }),
    );
    const { socketStore, hook } = setup(null);
    await waitFor(() => expect(hook.result.current.sessions).not.toBeNull());
    socketStore.connect();
    await vi.waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    lastSocket().simulateOpen();
    for (let i = 0; i < 7; i += 1) {
      lastSocket().simulateMessage(agentReplyFrame(7, `回复 ${i}`));
    }
    await waitFor(() => expect(hook.result.current.toasts.length).toBe(5));
    // 最旧的被淘汰（保留最新 5 条）
    expect(hook.result.current.toasts[0]?.snippet).toContain('回复 2');
    const key = hook.result.current.toasts[0]?.key as number;
    act(() => {
      hook.result.current.dismissToast(key);
    });
    expect(hook.result.current.toasts).toHaveLength(4);
    socketStore.disconnect();
  });

  it('T-121 轮询治理：非正打开会话回复帧 → toast 入队 + REST 校准刷新（角标随帧增长）', async () => {
    let unread = 0;
    const { calls } = fakeApi(
      routeTable({
        'GET /api/chat/sessions': () => ({ body: { sessions: [listItem({ id: 7, topic: 'T', unread_count: unread })] } }),
      }),
    );
    const { socketStore, hook } = setup(null);
    await waitFor(() => expect(hook.result.current.totalUnread).toBe(0));
    socketStore.connect();
    await vi.waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    lastSocket().simulateOpen();
    // hub 时序：回复落库（未读 +1）→ 推帧 → 前端帧驱动 REST 校准拉到新未读
    unread = 1;
    lastSocket().simulateMessage(agentReplyFrame(7));
    await waitFor(() => expect(hook.result.current.totalUnread).toBe(1));
    expect(hook.result.current.toasts).toHaveLength(1);
    // 初始 1 次 + 帧驱动校准 ≥1 次（无定时轮询——调用数在无帧时静止）
    expect(calls.filter((c) => c.method === 'GET').length).toBeGreaterThanOrEqual(2);
    const stable = calls.length;
    await new Promise((r) => setTimeout(r, 60));
    expect(calls.length).toBe(stable);
    socketStore.disconnect();
  });

  it('T-121 轮询治理：WS 重连 → 全量刷新校准（断线窗口错过的未读变化收敛）', async () => {
    let unread = 0;
    fakeApi(
      routeTable({
        'GET /api/chat/sessions': () => ({ body: { sessions: [listItem({ id: 7, unread_count: unread })] } }),
      }),
    );
    const { socketStore, hook } = setup(null);
    await waitFor(() => expect(hook.result.current.totalUnread).toBe(0));
    socketStore.connect();
    await vi.waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    lastSocket().simulateOpen();
    unread = 4; // 断线期间服务端落库的未读（无帧可达）
    lastSocket().simulateClose();
    await waitFor(() => expect(MockWebSocket.instances).toHaveLength(2)); // 退避 5ms 自动重连
    lastSocket().simulateOpen(); // 重连成功 → onReconnect 校准
    await waitFor(() => expect(hook.result.current.totalUnread).toBe(4));
    socketStore.disconnect();
  });

  it('client=null（未认证）→ 惰性不发请求、状态清零', async () => {
    const { calls } = fakeApi(routeTable({}));
    const hook = renderHook(() => useChatUnread(null, null, null));
    expect(hook.result.current.sessions).toBeNull();
    expect(hook.result.current.totalUnread).toBe(0);
    expect(calls).toHaveLength(0);
  });
});
