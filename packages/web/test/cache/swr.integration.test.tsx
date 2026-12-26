import { describe, expect, it } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactElement } from 'react';
import { BoardPage } from '../../src/pages/BoardPage';
import { ChatsPage } from '../../src/pages/ChatsPage';
import { AuthProvider, useAuth } from '../../src/state/auth';
import { ApiClient, UNAUTHORIZED_EVENT } from '../../src/api/client';
import { queryCacheGet, queryCacheSet } from '../../src/cache/queryCache';
import { fakeApi, routeTable, type FakeHandler } from '../helpers/fakeApi';
import { agent, project, task } from '../helpers/fixtures';
import type { ChatMessage, ChatSession, ChatSessionListItem, Task } from '../../src/api/types';

/**
 * T-117 stale-while-revalidate 集成验收：
 * 1. 首访无缓存 → 骨架屏（无大面积空白）；
 * 2. 二次进入 → 缓存命中同步渲染旧数据（响应门控未放行也已在屏 = ≤100ms 无空白闪烁），
 *    后台静默重取到达后就地更新；
 * 3. 会话切换/重进 → 会话列表与消息流缓存直出（不白屏）；
 * 4. 登出/登录/401 → 查询缓存全量清空（跨账号数据零残留）。
 */

/** 手动放行门：响应挂起至 resolve（证明「数据在屏」不依赖网络返回） */
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function boardRoutes(tasks: Task[], gate?: Promise<void>): FakeHandler {
  return async (call) => {
    if (gate) await gate;
    const path = call.path.split('?')[0];
    if (call.method === 'GET' && path === '/api/projects') return { body: { projects: [project({ id: 1, name: 'proj-a' })] } };
    if (call.method === 'GET' && path === '/api/agents') return { body: { agents: [agent({ id: 10, name: 'agent-one' })] } };
    if (call.method === 'GET' && path === '/api/tasks') return { body: { tasks } };
    return { status: 404, body: { error: 'not_found' } };
  };
}

function renderBoard(): ReturnType<typeof render> {
  return render(
    <AuthProvider client={new ApiClient()}>
      <BoardPage />
    </AuthProvider>,
  );
}

describe('BoardPage 二次进入缓存（T-117）', () => {
  it('首访无缓存：骨架屏占位（替代整页「加载中…」空白）', () => {
    const gate = deferred();
    fakeApi(boardRoutes([task({ public_id: 'T-1', project_id: 1 })], gate.promise));
    renderBoard();
    expect(screen.getByTestId('board-skeleton')).toBeInTheDocument();
    expect(screen.queryByTestId('task-T-1')).toBeNull();
    gate.resolve();
  });

  it('二次进入：缓存命中立即渲染旧数据（网络未返回亦在屏），后台重取就地更新', async () => {
    // 第一访：即时响应 → 数据上屏并写缓存
    fakeApi(boardRoutes([task({ public_id: 'T-1', status: 'pending', project_id: 1 })]));
    const first = renderBoard();
    await screen.findByTestId('task-T-1');
    first.unmount();

    // 第二访：全部响应门控挂起——旧数据应同步在屏（≤100ms 验收口径），无骨架屏
    const gate = deferred();
    fakeApi(
      boardRoutes(
        [task({ public_id: 'T-1', status: 'pending', project_id: 1 }), task({ public_id: 'T-2', status: 'done', project_id: 1 })],
        gate.promise,
      ),
    );
    renderBoard();
    expect(screen.getByTestId('task-T-1')).toBeInTheDocument();
    expect(screen.queryByTestId('board-skeleton')).toBeNull();

    // 后台静默更新到达 → 就地生效（新任务入板，旧任务持续在屏全程无空白）
    gate.resolve();
    await screen.findByTestId('task-T-2');
    expect(screen.getByTestId('task-T-1')).toBeInTheDocument();
  });
});

/* ---------- 会话中心：列表 + 选中会话消息流缓存 ---------- */

function item(over: Partial<ChatSessionListItem> & { id: number }): ChatSessionListItem {
  return {
    project_id: 1,
    status: 'active',
    summary: null,
    preview: null,
    message_count: 2,
    created_at: '2026-12-23 08:00:00',
    updated_at: '2026-12-23 09:00:00',
    ...over,
  };
}

function sess(over: Partial<ChatSession> & { id: number }): ChatSession {
  return {
    project_id: 1,
    status: 'active',
    session_id: null,
    summary: null,
    created_at: '2026-12-23 08:00:00',
    updated_at: '2026-12-23 09:00:00',
    ...over,
  };
}

function msg(over: Partial<ChatMessage> & { id: number }): ChatMessage {
  return { role: 'user', kind: 'message', content: 'c', status: 'replied', error: null, created_at: '2026-12-23 08:30:00', ...over };
}

function chatsRoutes(gate?: Promise<void>): FakeHandler {
  return async (call) => {
    if (gate) await gate;
    const path = call.path.split('?')[0];
    if (call.method === 'GET' && path === '/api/chat/sessions') {
      return { body: { sessions: [item({ id: 1, preview: '会话预览文本' })] } };
    }
    if (call.method === 'GET' && path === '/api/chat/sessions/1') {
      return {
        body: {
          session: sess({ id: 1 }),
          messages: [msg({ id: 1, role: 'user', content: '你好 Agent' }), msg({ id: 2, role: 'agent', content: '收到，开始处理' })],
          last_id: 2,
        },
      };
    }
    if (call.method === 'GET' && path === '/api/projects') return { body: { projects: [project({ id: 1, name: 'proj-a' })] } };
    return { status: 404, body: { error: 'not_found' } };
  };
}

function renderChats(sessionId: number | null): ReturnType<typeof render> {
  return render(
    <AuthProvider client={new ApiClient()}>
      <ChatsPage sessionId={sessionId} />
    </AuthProvider>,
  );
}

describe('ChatsPage 会话切换缓存（T-117）', () => {
  it('二次进入选中会话：列表与历史消息缓存直出（响应门控未放行亦在屏，不白屏）', async () => {
    // 第一访：即时响应 → 列表 + 会话 1 消息上屏并写缓存
    fakeApi(chatsRoutes());
    const first = renderChats(1);
    await screen.findByText('你好 Agent');
    await screen.findByText('收到，开始处理');
    first.unmount();

    // 第二访：全部响应门控挂起——列表项与消息流应同步在屏（切换会话不白屏验收口径）
    const gate = deferred();
    fakeApi(chatsRoutes(gate.promise));
    renderChats(1);
    expect(screen.getByTestId('chats-item-1')).toBeInTheDocument();
    expect(screen.getByTestId('chat-panel')).toBeInTheDocument();
    expect(screen.getByText('你好 Agent')).toBeInTheDocument();
    expect(screen.getByText('收到，开始处理')).toBeInTheDocument();
    expect(screen.queryByTestId('chats-skeleton')).toBeNull();
    expect(screen.queryByTestId('chats-detail-skeleton')).toBeNull();
    gate.resolve();
  });

  it('首访无缓存：会话列表骨架屏（替代整页「加载中…」）', () => {
    const gate = deferred();
    fakeApi(chatsRoutes(gate.promise));
    renderChats(null);
    expect(screen.getByTestId('chats-skeleton')).toBeInTheDocument();
    gate.resolve();
  });
});

/* ---------- 缓存生命周期：登出/登录/401 全量清空 ---------- */

function AuthProbe(): ReactElement {
  const auth = useAuth();
  return (
    <>
      <button type="button" data-testid="do-logout" onClick={() => void auth.logout()}>
        登出
      </button>
      <button type="button" data-testid="do-login" onClick={() => void auth.login('b@tp.test', 'password1')}>
        登录
      </button>
    </>
  );
}

function renderAuthProbe(): ReturnType<typeof render> {
  return render(
    <AuthProvider client={new ApiClient()}>
      <AuthProbe />
    </AuthProvider>,
  );
}

describe('查询缓存生命周期（T-117 跨账号数据残留防护）', () => {
  it('登出清空全部查询缓存', async () => {
    const user = userEvent.setup();
    queryCacheSet('probe:a', { owner: 'A' });
    queryCacheSet('probe:b', { owner: 'A' });
    fakeApi(routeTable({ 'POST /api/auth/logout': { body: {} } }));
    renderAuthProbe();
    await user.click(screen.getByTestId('do-logout'));
    await waitFor(() => expect(queryCacheGet('probe:a')).toBeUndefined());
    expect(queryCacheGet('probe:b')).toBeUndefined();
  });

  it('登录清空全部查询缓存（兜底未经登出的换账号场景）', async () => {
    const user = userEvent.setup();
    queryCacheSet('probe:a', { owner: 'A' });
    fakeApi(
      routeTable({
        'POST /api/auth/login': {
          body: { token: 'tk-2', user: { id: 2, email: 'b@tp.test', name: 'b', role: 'user', status: 'active', created_at: '2026-12-01 00:00:00' } },
        },
      }),
    );
    renderAuthProbe();
    await user.click(screen.getByTestId('do-login'));
    await waitFor(() => expect(queryCacheGet('probe:a')).toBeUndefined());
  });

  it('401 会话失效事件清空全部查询缓存', () => {
    queryCacheSet('probe:a', { owner: 'A' });
    fakeApi(routeTable({}));
    renderAuthProbe();
    act(() => {
      window.dispatchEvent(new CustomEvent(UNAUTHORIZED_EVENT));
    });
    expect(queryCacheGet('probe:a')).toBeUndefined();
  });
});

