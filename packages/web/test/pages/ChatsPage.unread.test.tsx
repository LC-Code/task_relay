/**
 * ChatsPage 会话未读单源（T-126）：注入 chatUnread（App 的 useChatUnread 状态）后，
 * 列表卡片徽标与侧边栏共享同一份会话数据——单源清零即时消失、页内不再自取列表
 * （GET /api/chat/sessions 零调用，消除双态）；缺省 prop 时回落页内自取（既有测试覆盖）。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { ChatsPage } from '../../src/pages/ChatsPage';
import { AuthProvider } from '../../src/state/auth';
import { ApiClient, TOKEN_KEY } from '../../src/api/client';
import { fakeApi } from '../helpers/fakeApi';
import { project } from '../helpers/fixtures';
import type { ChatUnreadState } from '../../src/state/chatUnread';
import type { ChatSessionListItem } from '../../src/api/types';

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

function unreadState(rows: ChatSessionListItem[]): ChatUnreadState {
  return {
    sessions: rows,
    totalUnread: rows.reduce((sum, s) => sum + (s.unread_count ?? 0), 0),
    toasts: [],
    dismissToast: () => undefined,
    refresh: () => undefined,
  };
}

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem(TOKEN_KEY, 'tok-test');
});

/** 通用 fakeApi 表（auth/me + projects；列表请求由调用方按需覆盖/捕获） */
function baseApi(onList?: () => { body: { sessions: ChatSessionListItem[] } }): { calls: Array<{ method: string; path: string }> } {
  return fakeApi((call) => {
    if (call.method === 'GET' && call.path === '/api/auth/me') {
      return { body: { id: 1, email: 'a@tp.test', name: 'a', role: 'user', status: 'active', created_at: '2026-12-01 00:00:00' } };
    }
    if (call.method === 'GET' && call.path === '/api/projects') return { body: { projects: [project({ id: 1, name: 'proj-a' })] } };
    if (call.method === 'GET' && call.path.split('?')[0] === '/api/chat/sessions') {
      return onList ? onList() : { body: { sessions: [] } };
    }
    return { status: 404, body: { error: 'not_found' } };
  });
}

describe('ChatsPage 未读单源（T-126）', () => {
  it('注入 chatUnread → 列表徽标渲染单源未读数，页内不再自取列表（单源无双态）', async () => {
    // 单源模式下列表请求若到达即视为双态回归：onList 缺省返回空表供发现
    const { calls } = baseApi();
    const { rerender } = render(
      <AuthProvider client={new ApiClient()}>
        <ChatsPage chatUnread={unreadState([item({ id: 7, topic: '甲', unread_count: 3 })])} />
      </AuthProvider>,
    );
    expect(await screen.findByTestId('chats-item-unread-7')).toHaveTextContent('3');
    // 单源清零（他端读帧/乐观清零后 App 状态更新）→ 徽标即时消失（与侧边栏同份数据）
    rerender(
      <AuthProvider client={new ApiClient()}>
        <ChatsPage chatUnread={unreadState([item({ id: 7, topic: '甲', unread_count: 0 })])} />
      </AuthProvider>,
    );
    expect(screen.queryByTestId('chats-item-unread-7')).toBeNull();
    // 单源零自取：会话列表请求一次都不发（projects 除外）
    expect(calls.some((c) => c.method === 'GET' && c.path.split('?')[0] === '/api/chat/sessions')).toBe(false);
  });

  it('缺省 chatUnread → 回落页内自取列表（独立渲染兼容，既有行为不回归）', async () => {
    const { calls } = baseApi(() => ({ body: { sessions: [item({ id: 8, topic: '乙', unread_count: 4 })] } }));
    render(
      <AuthProvider client={new ApiClient()}>
        <ChatsPage />
      </AuthProvider>,
    );
    expect(await screen.findByTestId('chats-item-unread-8')).toHaveTextContent('4');
    expect(calls.some((c) => c.method === 'GET' && c.path.split('?')[0] === '/api/chat/sessions')).toBe(true);
  });
});