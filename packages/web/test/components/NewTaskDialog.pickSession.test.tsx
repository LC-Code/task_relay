import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NewTaskDialog } from '../../src/components/NewTaskDialog';
import { fakeApi } from '../helpers/fakeApi';
import { project, task } from '../helpers/fixtures';
import type { ChatMessage, ChatSession, ChatSessionListItem } from '../../src/api/types';

/**
 * 新建任务对话框 × 选择已有会话（T-81）：草稿态「改用已有会话」入口 → 弹窗列表（占用
 * 过滤）→ 选中即绑定（历史载入/项目锁定/入口消失）→ 提交携 chat_session_id；✕ 关闭零
 * 副作用；并发占用 409 人话提示；未选项目入口置灰。
 */

const POLL_MS = 10;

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
  /** active 会话列表（弹窗数据源 + 草稿态轻提示共用） */
  items: ChatSessionListItem[];
  /** 会话详情库（键 = id；缺省回落 active） */
  details: Record<number, ChatSession>;
  /** 会话消息库（键 = id） */
  messages: Record<number, ChatMessage[]>;
  taskBody: Record<string, unknown> | null;
  /** POST /api/tasks 拒绝注入（并发占用 409 等） */
  taskStatus: number;
  taskError: string;
}

function harness(state: State): { calls: ReturnType<typeof fakeApi>['calls'] } {
  const { calls } = fakeApi((call) => {
    if (call.method === 'GET' && call.path.split('?')[0] === '/api/chat/sessions') return { body: { sessions: state.items } };
    if (call.method === 'GET' && /^\/api\/chat\/sessions\/\d+$/.test(call.path)) {
      const id = Number(call.path.split('/').pop());
      const session = state.details[id] ?? state.items.find((s) => s.id === id) ?? sess({ id });
      const messages = state.messages[id] ?? [];
      return { body: { session, messages, last_id: messages.at(-1)?.id ?? null } };
    }
    if (call.method === 'POST' && call.path === '/api/tasks') {
      if (state.taskStatus !== 201) return { status: state.taskStatus, body: { error: state.taskError } };
      state.taskBody = call.body as Record<string, unknown>;
      return { status: 201, body: { task: task({ public_id: 'T-88', project_id: 1 }) } };
    }
    return { status: 404, body: { error: 'not_found' } };
  });
  render(
    <NewTaskDialog
      projects={[project({ id: 1, name: 'proj-a' })]}
      onClose={() => undefined}
      onCreated={() => undefined}
      chatPollIntervalMs={POLL_MS}
    />,
  );
  return { calls };
}

/** 打开草稿态沟通面板（项目 1 已选） */
async function openDraft(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  await user.selectOptions(screen.getByLabelText('项目'), '1');
  await user.click(screen.getByTestId('task-chat-open'));
  await waitFor(() => expect(screen.getByTestId('chat-panel')).toBeInTheDocument());
}

describe('NewTaskDialog × 选择已有会话（T-81）', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('草稿态「改用已有会话」→ 弹窗列表（占用不列出）→ 选中即绑定：历史载入、项目锁定、入口消失', async () => {
    const user = userEvent.setup();
    const state: State = {
      items: [
        item({ id: 7, summary: { title: '登录页重构讨论', description: 'd' }, preview: '之前聊过裁剪', message_count: 2 }),
        item({ id: 8, preview: '占用中的会话', task: { public_id: 'T-30', status: 'running' } }),
      ],
      details: { 7: sess({ id: 7, summary: { title: '登录页重构讨论', description: 'd' } }) },
      messages: { 7: [msg({ id: 1, role: 'user', content: '之前聊过裁剪' })] },
      taskBody: null,
      taskStatus: 201,
      taskError: '',
    };
    const { calls } = harness(state);
    await openDraft(user);
    // 草稿态入口可见且可用
    const entry = screen.getByTestId('chat-pick-existing');
    expect(entry).toBeEnabled();
    await user.click(entry);
    await waitFor(() => expect(screen.getByTestId('session-picker')).toBeInTheDocument());
    expect(screen.getByTestId('chat-session-option-7')).toBeInTheDocument();
    expect(screen.queryByTestId('chat-session-option-8')).toBeNull(); // 占用不列出

    await user.click(screen.getByTestId('chat-session-option-7'));
    // 弹窗关闭 + 面板转绑定态：历史消息上屏、项目锁定、入口消失（不可更换）
    await waitFor(() => expect(screen.queryByTestId('session-picker')).toBeNull());
    await waitFor(() => expect(screen.getByTestId('chat-msg-user')).toHaveTextContent('之前聊过裁剪'));
    expect(screen.getByTestId('task-project')).toBeDisabled();
    expect(screen.queryByTestId('chat-pick-existing')).toBeNull();

    // 提交建任务：携 chat_session_id（沟通记录烘入执行上下文）
    await user.type(screen.getByLabelText('标题'), '登录页重构');
    await user.click(screen.getByTestId('task-create-submit'));
    await waitFor(() => expect(state.taskBody).toMatchObject({ project_id: 1, title: '登录页重构', chat_session_id: 7 }));
    expect(calls.filter((c) => c.method === 'POST' && c.path === '/api/tasks')).toHaveLength(1);
  });

  it('未选项目 → 入口置灰（悬停指引先选项目）；点击不开弹窗', async () => {
    const user = userEvent.setup();
    harness({ items: [item({ id: 7, preview: 'x' })], details: {}, messages: {}, taskBody: null, taskStatus: 201, taskError: '' });
    await user.click(screen.getByTestId('task-chat-open'));
    await waitFor(() => expect(screen.getByTestId('chat-panel')).toBeInTheDocument());
    const entry = screen.getByTestId('chat-pick-existing');
    expect(entry).toBeDisabled();
    expect(entry).toHaveAttribute('title', expect.stringContaining('请先选择项目'));
    await user.click(entry);
    expect(screen.queryByTestId('session-picker')).toBeNull();
  });

  it('✕ 关闭弹窗零副作用：不绑定（项目仍可切、提交不带 chat_session_id）', async () => {
    const user = userEvent.setup();
    const state: State = {
      items: [item({ id: 7, preview: '旧会话' })],
      details: { 7: sess({ id: 7 }) },
      messages: { 7: [msg({ id: 1, role: 'user', content: '历史' })] },
      taskBody: null,
      taskStatus: 201,
      taskError: '',
    };
    harness(state);
    await openDraft(user);
    await user.click(screen.getByTestId('chat-pick-existing'));
    await waitFor(() => expect(screen.getByTestId('session-picker')).toBeInTheDocument());
    await user.click(screen.getByTestId('chat-session-picker-close'));
    await waitFor(() => expect(screen.queryByTestId('session-picker')).toBeNull());
    // 零副作用：面板仍为草稿态（入口还在）、项目未锁定
    expect(screen.getByTestId('chat-pick-existing')).toBeInTheDocument();
    expect(screen.getByTestId('task-project')).toBeEnabled();

    await user.type(screen.getByLabelText('标题'), '新任务');
    await user.click(screen.getByTestId('task-create-submit'));
    await waitFor(() => expect(state.taskBody).toMatchObject({ title: '新任务' }));
    expect(state.taskBody?.chat_session_id).toBeUndefined();
  });

  it('并发占用提交被拒（409 chat_session_occupied）→ 错误通道展示人话文案', async () => {
    const user = userEvent.setup();
    const state: State = {
      items: [item({ id: 7, preview: '旧会话' })],
      details: { 7: sess({ id: 7 }) },
      messages: { 7: [] },
      taskBody: null,
      taskStatus: 409,
      taskError: 'chat_session_occupied',
    };
    harness(state);
    await openDraft(user);
    await user.click(screen.getByTestId('chat-pick-existing'));
    await waitFor(() => expect(screen.getByTestId('chat-session-option-7')).toBeInTheDocument());
    await user.click(screen.getByTestId('chat-session-option-7'));
    await waitFor(() => expect(screen.queryByTestId('session-picker')).toBeNull());
    await user.type(screen.getByLabelText('标题'), '并发抢占');
    await user.click(screen.getByTestId('task-create-submit'));
    // 现有错误通道（.server-error）展示 chatErrorText 人话文案，非裸错误码
    await waitFor(() => expect(document.querySelector('.form-error.server-error')).toHaveTextContent('会话已被其他进行中任务占用'));
    expect(state.taskBody).toBeNull();
  });
});
