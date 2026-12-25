import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ChatsPage } from '../../src/pages/ChatsPage';
import { AuthProvider } from '../../src/state/auth';
import { ApiClient, TOKEN_KEY } from '../../src/api/client';
import { fakeApi } from '../helpers/fakeApi';
import { project } from '../helpers/fixtures';
import type { ChatMessage, ChatSession, ChatSessionListItem } from '../../src/api/types';

/**
 * 会话中心搜索（T-81）：防抖后携 q 检索（主题 ∪ 聊天内容）/ 命中片段行（内容命中
 * 「命中：…」/ 主题命中标识）/ 清空恢复 / 无命中空态；搜索作用于当前项目筛选范围。
 */

function item(over: Partial<ChatSessionListItem> & { id: number }): ChatSessionListItem {
  return {
    project_id: 1,
    status: 'active',
    summary: null,
    preview: null,
    message_count: 0,
    match: null,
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

interface State {
  /** 全量会话（模拟检索：q 在 summary 标题 / preview / contents 里过滤 + match 产物） */
  items: ChatSessionListItem[];
  contents: Record<number, string[]>;
  detail: ChatSession;
  messages: ChatMessage[];
}

function harness(state: State): { calls: ReturnType<typeof fakeApi>['calls'] } {
  const { calls } = fakeApi((call) => {
    if (call.method === 'GET' && call.path.split('?')[0] === '/api/chat/sessions') {
      const params = new URLSearchParams(call.path.split('?')[1] ?? '');
      const q = params.get('q');
      let list = state.items;
      if (q !== null) {
        const ql = q.toLowerCase();
        list = state.items.reduce<ChatSessionListItem[]>((acc, s0) => {
          const topicHit = s0.summary?.title.toLowerCase().includes(ql) ?? false;
          const contents = state.contents[s0.id] ?? [s0.preview ?? ''];
          const contentHit = contents.some((c) => c.toLowerCase().includes(ql));
          if (!topicHit && !contentHit) return acc;
          acc.push({ ...s0, match: contentHit ? { kind: 'content', snippet: `…${q}…` } : { kind: 'topic', snippet: null } });
          return acc;
        }, []);
      }
      return { body: { sessions: list } };
    }
    if (call.method === 'GET' && /^\/api\/chat\/sessions\/\d+$/.test(call.path)) {
      return { body: { session: state.detail, messages: state.messages, last_id: state.messages.at(-1)?.id ?? null } };
    }
    if (call.method === 'GET' && call.path === '/api/projects') return { body: { projects: [project({ id: 1, name: 'proj-a' })] } };
    return { status: 404, body: { error: 'not_found' } };
  });
  localStorage.setItem(TOKEN_KEY, 'tok-test');
  render(
    <AuthProvider client={new ApiClient()}>
      <ChatsPage />
    </AuthProvider>,
  );
  return { calls };
}

describe('ChatsPage 会话搜索（T-81）', () => {
  beforeEach(() => {
    localStorage.clear();
    window.location.hash = '';
  });

  it('搜索：防抖后携 q 检索，内容命中行显「命中：…片段」，未命中会话不列出', async () => {
    const user = userEvent.setup();
    const state: State = {
      items: [
        item({ id: 1, preview: '图片上传裁剪规则讨论', message_count: 12 }),
        item({ id: 2, preview: '字段映射讨论' }),
      ],
      contents: { 1: ['图片上传裁剪规则讨论'], 2: ['支持定时导出 Excel 和 CSV'] },
      detail: sess({ id: 1 }),
      messages: [],
    };
    const { calls } = harness(state);
    await waitFor(() => expect(screen.getByTestId('chats-item-1')).toBeInTheDocument());
    await waitFor(() => expect(screen.getByTestId('chats-item-2')).toBeInTheDocument());

    await user.type(screen.getByTestId('chats-search'), '导出');
    await waitFor(() => expect(screen.getByTestId('chats-match-2')).toHaveTextContent('命中：'), { timeout: 3000 });
    expect(screen.getByTestId('chats-match-2')).toHaveTextContent('…导出…');
    expect(screen.queryByTestId('chats-item-1')).toBeNull(); // 未命中不列出
    expect(calls.some((c) => c.path.includes('q='))).toBe(true);
  });

  it('仅主题命中：summary 标题命中 → 行显「主题命中」标识', async () => {
    const state: State = {
      items: [item({ id: 3, summary: { title: '导出格式讨论', description: 'd' }, preview: '其他内容', message_count: 8 })],
      contents: { 3: ['其他内容'] },
      detail: sess({ id: 3 }),
      messages: [],
    };
    harness(state);
    await waitFor(() => expect(screen.getByTestId('chats-item-3')).toBeInTheDocument());
    const user = userEvent.setup();
    await user.type(screen.getByTestId('chats-search'), '导出格式');
    await waitFor(() => expect(screen.getByTestId('chats-match-3')).toHaveTextContent('主题命中'), { timeout: 3000 });
  });

  it('清空（含清空按钮）→ q 参数消失、原列表恢复、命中行不再渲染', async () => {
    const user = userEvent.setup();
    const state: State = {
      items: [item({ id: 1, preview: '裁剪讨论' }), item({ id: 2, preview: '字段讨论' })],
      contents: { 1: ['裁剪讨论'], 2: ['字段讨论'] },
      detail: sess({ id: 1 }),
      messages: [],
    };
    const { calls } = harness(state);
    await waitFor(() => expect(screen.getByTestId('chats-item-1')).toBeInTheDocument());

    await user.type(screen.getByTestId('chats-search'), '裁剪');
    await waitFor(() => expect(screen.getByTestId('chats-match-1')).toBeInTheDocument(), { timeout: 3000 });
    await user.click(screen.getByTestId('chats-search-clear'));
    await waitFor(() => expect(screen.getByTestId('chats-item-2')).toBeInTheDocument(), { timeout: 3000 });
    expect(screen.queryByTestId('chats-match-1')).toBeNull();
    const listCalls = calls.filter((c) => c.path.split('?')[0] === '/api/chat/sessions');
    expect(listCalls.at(-1)?.path.includes('q=')).toBe(false);
  });

  it('无命中 → 空态文案（区别于「暂无会话」引导）', async () => {
    const user = userEvent.setup();
    const state: State = {
      items: [item({ id: 1, preview: '裁剪讨论' })],
      contents: { 1: ['裁剪讨论'] },
      detail: sess({ id: 1 }),
      messages: [],
    };
    harness(state);
    await waitFor(() => expect(screen.getByTestId('chats-item-1')).toBeInTheDocument());
    await user.type(screen.getByTestId('chats-search'), '完全无关词');
    await waitFor(() => expect(screen.getByTestId('chats-search-empty')).toHaveTextContent('无匹配会话'), { timeout: 3000 });
  });
});
