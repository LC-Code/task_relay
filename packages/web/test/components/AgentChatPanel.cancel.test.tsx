import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentProps } from 'react';
import { AgentChatPanel } from '../../src/components/AgentChatPanel';
import { fakeApi } from '../helpers/fakeApi';
import { resetUploadCacheForTest } from '../../src/api/uploadCache';
import type { ChatMessage, ChatSession } from '../../src/api/types';

/**
 * T-137 中断与编辑重发交互测试：中断按钮切换（pending + cancel_supported）/ 中断标记 /
 * 中断回复折叠展开 / 编辑重发入口与原地编辑保存 / 旧 hub 降级隐藏。
 * 轮询间隔注入 10ms 加速；fakeApi 桩同步更新 state.messages（tick 重取与本地替换收敛一致）。
 */

const session = (over: Partial<ChatSession> = {}): ChatSession => ({
  id: 1,
  project_id: 1,
  status: 'active',
  session_id: null,
  summary: null,
  created_at: '2026-12-27 08:00:00',
  updated_at: '2026-12-27 08:00:00',
  ...over,
});

const msg = (over: Partial<ChatMessage> & { id: number }): ChatMessage => ({
  role: 'user',
  kind: 'message',
  content: 'c',
  status: 'replied',
  error: null,
  created_at: '2026-12-27 08:00:00',
  ...over,
});

function renderPanel(
  props: Partial<ComponentProps<typeof AgentChatPanel>> = {},
  state: { messages: ChatMessage[]; cancelSupported?: boolean; sess?: ChatSession } = { messages: [] },
) {
  const { calls } = fakeApi((call) => {
    if (call.method === 'GET' && call.path === '/api/chat/sessions/1') {
      return {
        status: 200,
        body: {
          session: state.sess ?? session(),
          messages: state.messages,
          last_id: state.messages.at(-1)?.id ?? null,
          ...(state.cancelSupported === undefined ? {} : { cancel_supported: state.cancelSupported }),
        },
      };
    }
    if (call.method === 'POST' && call.path === '/api/chat/sessions/1/cancel') {
      const pending = state.messages.find((m) => m.status === 'pending');
      if (pending) {
        pending.status = 'cancelled';
        state.messages = [...state.messages];
      }
      return { status: 200, body: { message: pending ?? msg({ id: 1 }) } };
    }
    const editMatch = call.method === 'POST' && call.path.match(/^\/api\/chat\/sessions\/1\/messages\/(\d+)\/edit$/);
    if (editMatch) {
      const editId = Number(editMatch[1]);
      const target = state.messages.find((m) => m.id === editId);
      if (target) {
        target.content = String((call.body as { content?: string }).content ?? target.content);
        target.edited_at = '2026-12-27 09:00:00';
        target.status = 'pending';
        state.messages = [...state.messages];
      }
      return { status: 200, body: { message: target ?? msg({ id: editId }) } };
    }
    return { status: 404, body: { error: 'not_found' } };
  });
  const view = render(<AgentChatPanel session={state.sess ?? session()} pollIntervalMs={10} onClose={() => undefined} {...props} />);
  return { calls, unmount: view.unmount };
}

beforeEach(() => resetUploadCacheForTest());

describe('T-137 中断按钮（pending + cancel_supported 切换）', () => {
  it('pending 且可派发 agent 声明 chat_cancel → 中断按钮替换发送按钮；点击终止回合并标记', async () => {
    const user = userEvent.setup();
    const state = { messages: [msg({ id: 1, role: 'user', content: 'q', status: 'pending' })], cancelSupported: true };
    renderPanel({}, state);
    await waitFor(() => expect(screen.getByTestId('chat-cancel')).toBeInTheDocument());
    expect(screen.queryByTestId('chat-send')).toBeNull();
    await user.click(screen.getByTestId('chat-cancel'));
    await waitFor(() => expect(screen.getByTestId('chat-cancelled-mark-1')).toBeInTheDocument());
    // 回合定态：中断按钮恢复为发送按钮
    await waitFor(() => expect(screen.getByTestId('chat-send')).toBeInTheDocument());
    expect(screen.queryByTestId('chat-cancel')).toBeNull();
  });

  it('旧 agent 无 cap（cancel_supported 缺省/false）→ 隐藏中断入口，保持禁用发送按钮（降级不产生半态）', async () => {
    const state = { messages: [msg({ id: 1, role: 'user', content: 'q', status: 'pending' })], cancelSupported: false };
    renderPanel({}, state);
    await waitFor(() => expect(screen.getByTestId('chat-pending')).toBeInTheDocument());
    expect(screen.queryByTestId('chat-cancel')).toBeNull();
    expect(screen.getByTestId('chat-send')).toBeDisabled();
  });

  it('非 pending（回合已结束）→ 不渲染中断按钮（仅发送）', async () => {
    const state = { messages: [msg({ id: 1, role: 'user', content: 'q' })], cancelSupported: true };
    renderPanel({}, state);
    await waitFor(() => expect(screen.getByTestId('chat-msg-user')).toBeInTheDocument());
    expect(screen.queryByTestId('chat-cancel')).toBeNull();
    expect(screen.getByTestId('chat-send')).toBeInTheDocument();
  });
});

describe('T-137 中断回复折叠标记', () => {
  it('cancelled agent 行默认折叠单行预览 + 中断标记；点击展开后显 Markdown 全文', async () => {
    const user = userEvent.setup();
    const state = {
      messages: [
        msg({ id: 1, role: 'user', content: 'q', status: 'cancelled' }),
        msg({ id: 2, role: 'agent', content: '这是被中断回复的完整文本内容。'.repeat(6), status: 'cancelled' }),
      ],
      cancelSupported: true,
    };
    renderPanel({}, state);
    await waitFor(() => expect(screen.getByTestId('chat-cancelled-reply-2')).toBeInTheDocument());
    expect(screen.getByTestId('chat-cancelled-mark-1')).toBeInTheDocument();
    // 折叠态：预览单行（无全文展开内容），展开按钮在位
    expect(screen.getByTestId('chat-cancelled-toggle-2')).toHaveTextContent('展开');
    expect(screen.getByTestId('chat-cancelled-reply-2')).toHaveTextContent('这是被中断回复的完整文本内容');
    await user.click(screen.getByTestId('chat-cancelled-toggle-2'));
    await waitFor(() => expect(screen.getByTestId('chat-cancelled-toggle-2')).toHaveTextContent('收起'));
  });
});

describe('T-137 编辑重发', () => {
  it('用户消息行渲染编辑入口；原地编辑保存 → 原址覆盖 + 已编辑标记 + 新回合思考态', async () => {
    const user = userEvent.setup();
    const state = { messages: [msg({ id: 1, role: 'user', content: '原始措辞' }), msg({ id: 2, role: 'agent', content: '旧回复' })], cancelSupported: true };
    renderPanel({}, state);
    await waitFor(() => expect(screen.getByTestId('chat-edit-btn-1')).toBeInTheDocument());
    await user.click(screen.getByTestId('chat-edit-btn-1'));
    const textarea = await screen.findByTestId('chat-edit-textarea-1');
    expect(textarea).toHaveValue('原始措辞');
    await user.clear(textarea);
    await user.type(textarea, '修改后的措辞');
    await user.click(screen.getByTestId('chat-edit-save-1'));
    await waitFor(() => expect(screen.getByTestId('chat-edited-mark-1')).toBeInTheDocument());
    expect(screen.getByTestId('chat-msg-user')).toHaveTextContent('修改后的措辞');
    // 新回合：思考气泡即显（status 重置 pending）
    await waitFor(() => expect(screen.getByTestId('chat-pending')).toBeInTheDocument());
  });

  it('内容未变直接保存 → 退出编辑态无请求副作用；取消编辑同样退出', async () => {
    const user = userEvent.setup();
    const state = { messages: [msg({ id: 1, role: 'user', content: '原始措辞' })], cancelSupported: true };
    const { calls } = renderPanel({}, state);
    await waitFor(() => expect(screen.getByTestId('chat-edit-btn-1')).toBeInTheDocument());
    await user.click(screen.getByTestId('chat-edit-btn-1'));
    await user.click(screen.getByTestId('chat-edit-cancel-1'));
    expect(screen.queryByTestId('chat-edit-textarea-1')).toBeNull();
    await user.click(screen.getByTestId('chat-edit-btn-1'));
    // 未改内容：保存按钮禁用（无副作用入口）
    expect(screen.getByTestId('chat-edit-save-1')).toBeDisabled();
    expect(calls.some((c) => c.method === 'POST' && c.path.includes('/edit'))).toBe(false);
  });

  it('在跑回合（pending 用户行）不渲染编辑入口（先中断再编辑）', async () => {
    const state = { messages: [msg({ id: 1, role: 'user', content: 'q', status: 'pending' })], cancelSupported: true };
    renderPanel({}, state);
    await waitFor(() => expect(screen.getByTestId('chat-pending')).toBeInTheDocument());
    expect(screen.queryByTestId('chat-edit-btn-1')).toBeNull();
  });
});