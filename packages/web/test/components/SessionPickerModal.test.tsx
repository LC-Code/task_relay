import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SessionPickerModal } from '../../src/components/SessionPickerModal';
import { fakeApi } from '../helpers/fakeApi';
import type { ChatMessage, ChatSession, ChatSessionListItem } from '../../src/api/types';

/**
 * 选择已有会话弹窗（T-81）：active 且未占用过滤 / 搜索（q 参数透传 + 防抖 + 命中片段）/
 * 空态 / 点行选中绑定（含失守态守卫）/ ✕ 关闭零副作用。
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

function msg(over: Partial<ChatMessage> & { id: number }): ChatMessage {
  return { role: 'user', kind: 'message', content: 'c', status: 'replied', error: null, created_at: '2026-12-23 08:30:00', ...over };
}

interface State {
  /** 服务端「全量」active 会话（模拟检索：按 q 在标题/预览/内容里过滤） */
  items: ChatSessionListItem[];
  /** 内容库（模拟 q 内容检索的命中片段来源），键 = 会话 id */
  contents: Record<number, string[]>;
  /** GET :id 返回的会话（键 = id；缺省回落 active 会话） */
  details: Record<number, ChatSession>;
  picked: ChatSession | null;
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
          // 模拟服务端 match 语义：内容命中优先携片段，仅主题命中置 topic
          acc.push({ ...s0, match: contentHit ? { kind: 'content', snippet: `…${q}…` } : { kind: 'topic', snippet: null } });
          return acc;
        }, []);
      }
      return { body: { sessions: list } };
    }
    if (call.method === 'GET' && /^\/api\/chat\/sessions\/\d+$/.test(call.path)) {
      const id = Number(call.path.split('/').pop());
      const session = state.details[id] ?? state.items.find((s) => s.id === id) ?? sess({ id });
      const messages: ChatMessage[] = (state.contents[id] ?? []).map((c, i) => msg({ id: i + 1, role: i % 2 === 0 ? 'user' : 'agent', content: c }));
      return { body: { session, messages, last_id: messages.at(-1)?.id ?? null } };
    }
    return { status: 404, body: { error: 'not_found' } };
  });
  render(
    <SessionPickerModal
      projectId={1}
      onPick={(s) => {
        state.picked = s;
      }}
      onClose={() => undefined}
      debounceMs={10}
    />,
  );
  return { calls };
}

describe('SessionPickerModal（选择已有会话弹窗）', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('列表行：主题/最近预览/相对时间/消息数；被占用会话（绑定非终态任务）不列出', async () => {
    harness({
      items: [
        item({ id: 1, summary: { title: '登录页重构讨论', description: 'd' }, preview: '图片上传裁剪规则', message_count: 12 }),
        item({ id: 2, preview: '想加定时导出', message_count: 5 }),
        item({ id: 3, preview: '被任务占用的会话', task: { public_id: 'T-30', status: 'running' } }),
      ],
      contents: {},
      details: {},
      picked: null,
    });
    await waitFor(() => expect(screen.getByTestId('chat-session-option-1')).toBeInTheDocument());
    expect(screen.getByTestId('chat-session-option-title-1')).toHaveTextContent('登录页重构讨论');
    expect(screen.getByTestId('chat-session-option-1')).toHaveTextContent('最近：图片上传裁剪规则');
    expect(screen.getByTestId('chat-session-option-1')).toHaveTextContent('12 条');
    expect(screen.getByTestId('chat-session-option-2')).toBeInTheDocument();
    expect(screen.queryByTestId('chat-session-option-3')).toBeNull();
  });

  it('搜索：输入防抖后携 q 检索，内容命中行显「命中：…片段」、主题命中行显「主题命中」', async () => {
    const user = userEvent.setup();
    const { calls } = harness({
      items: [
        item({ id: 1, summary: { title: '登录页重构讨论', description: 'd' }, preview: '裁剪规则' }),
        item({ id: 2, summary: { title: '导出报表需求', description: 'd' }, preview: '字段映射' }),
      ],
      contents: { 1: ['裁剪规则'], 2: ['导出格式的字段映射讨论'] },
      details: {},
      picked: null,
    });
    await waitFor(() => expect(screen.getByTestId('chat-session-option-1')).toBeInTheDocument());
    expect(calls.every((c) => !c.path.includes('q='))).toBe(true);

    await user.type(screen.getByTestId('chat-session-search'), '导出');
    // 命中片段行出现 = q 响应已落（初始无 q 列表也含 option-2，不能作为就绪信号）
    await waitFor(() => expect(screen.getByTestId('chat-session-match-2')).toHaveTextContent('命中：'), { timeout: 3000 });
    expect(screen.queryByTestId('chat-session-option-1')).toBeNull(); // 未命中的不列出

    // 仅主题命中：summary 标题命中（内容无）
    await user.clear(screen.getByTestId('chat-session-search'));
    await user.type(screen.getByTestId('chat-session-search'), '登录页');
    await waitFor(() => expect(screen.getByTestId('chat-session-match-1')).toHaveTextContent('主题命中'), { timeout: 3000 });
  });

  it('清空搜索 → 恢复原列表（q 参数消失）；无命中 → 空态文案', async () => {
    const user = userEvent.setup();
    const { calls } = harness({
      items: [item({ id: 1, preview: '聊聊导出' })],
      contents: { 1: ['聊聊导出'] },
      details: {},
      picked: null,
    });
    await waitFor(() => expect(screen.getByTestId('chat-session-option-1')).toBeInTheDocument());
    await user.type(screen.getByTestId('chat-session-search'), '不存在的词');
    await waitFor(() => expect(screen.getByTestId('session-picker-empty')).toHaveTextContent('无匹配会话'), { timeout: 3000 });

    await user.clear(screen.getByTestId('chat-session-search'));
    await waitFor(() => expect(screen.getByTestId('chat-session-option-1')).toBeInTheDocument(), { timeout: 3000 });
    const listCalls = calls.filter((c) => c.path.split('?')[0] === '/api/chat/sessions');
    expect(listCalls.at(-1)?.path.includes('q=')).toBe(false);
  });

  it('无任何可绑定会话 → 空态引导文案', async () => {
    harness({ items: [], contents: {}, details: {}, picked: null });
    await waitFor(() => expect(screen.getByTestId('session-picker-empty')).toHaveTextContent('本项目暂无可绑定的沟通会话'));
  });

  it('点行选中 → 取详情校验 active 后回调父层', async () => {
    const user = userEvent.setup();
    const state: State = {
      items: [item({ id: 7, preview: '要绑定的会话' })],
      contents: { 7: ['历史消息一'] },
      details: { 7: sess({ id: 7 }) },
      picked: null,
    };
    harness(state);
    await waitFor(() => expect(screen.getByTestId('chat-session-option-7')).toBeInTheDocument());
    await user.click(screen.getByTestId('chat-session-option-7'));
    await waitFor(() => expect(state.picked?.id).toBe(7));
  });

  it('✕ 关闭零副作用：仅触发 onClose（父层卸载），不触发选中回调、不发写请求', async () => {
    const user = userEvent.setup();
    const state: State = { items: [item({ id: 7, preview: 'x' })], contents: {}, details: {}, picked: null };
    const { calls } = fakeApi((call) => {
      if (call.method === 'GET' && call.path.split('?')[0] === '/api/chat/sessions') return { body: { sessions: state.items } };
      return { status: 404, body: { error: 'not_found' } };
    });
    const onClose = vi.fn();
    const { unmount } = render(
      <SessionPickerModal
        projectId={1}
        onPick={(s) => {
          state.picked = s;
        }}
        onClose={onClose}
        debounceMs={10}
      />,
    );
    await waitFor(() => expect(screen.getByTestId('chat-session-option-7')).toBeInTheDocument());
    await user.click(screen.getByTestId('chat-session-picker-close'));
    expect(onClose).toHaveBeenCalledTimes(1); // 父层据此卸载弹窗（组件自身无状态副作用）
    expect(state.picked).toBeNull();
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0);
    unmount();
  });

  it('列表到点选间隙会话失守（已转化）→ 行内错误提示，不回调父层', async () => {
    const user = userEvent.setup();
    const state: State = {
      items: [item({ id: 7, preview: '刚转化的会话' })],
      contents: {},
      details: { 7: sess({ id: 7, status: 'converted', task: { public_id: 'T-9', status: 'done' } }) },
      picked: null,
    };
    harness(state);
    await waitFor(() => expect(screen.getByTestId('chat-session-option-7')).toBeInTheDocument());
    await user.click(screen.getByTestId('chat-session-option-7'));
    await waitFor(() => expect(screen.getByTestId('session-picker-pick-error')).toHaveTextContent('该会话已不在进行中状态'));
    expect(state.picked).toBeNull();
  });
});
