import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NewTaskDialog } from '../../src/components/NewTaskDialog';
import { fakeApi } from '../helpers/fakeApi';
import { stubMatchMedia } from '../helpers/mobile';
import { project, task } from '../helpers/fixtures';
import type { ChatMessage, ChatSession } from '../../src/api/types';

/**
 * 新建任务对话框 · 移动端分支（≤640px）：
 * 聊一聊/继续沟通 → 跳 #/chats/:id 全屏会话页并关闭对话框（不渲染内嵌 aside 与生成行）；
 * 转为任务（initialChatSession 注入）→ 挂载自动总结回填 + 项目锁定 + 提交携带 chat_session_id。
 */

const POLL_MS = 10;

function session(over: Partial<ChatSession> = {}): ChatSession {
  return {
    id: 1,
    project_id: 1,
    status: 'active',
    session_id: null,
    summary: null,
    created_at: '2026-12-24 08:00:00',
    updated_at: '2026-12-24 08:00:00',
    ...over,
  };
}

function msg(over: Partial<ChatMessage> & { id: number }): ChatMessage {
  return {
    role: 'user',
    kind: 'message',
    content: 'c',
    status: 'replied',
    error: null,
    created_at: '2026-12-24 08:00:00',
    ...over,
  };
}

interface HarnessState {
  messages: ChatMessage[];
  sess: ChatSession;
  taskBody: Record<string, unknown> | null;
  /** 项目内已有 active 会话列表（恢复接续用；默认空 → 走新建） */
  activeSessions: Array<{ id: number; project_id: number; status: 'active' }>;
  summarizeCalls: number;
  summarizeFail: boolean;
}

function harness(): { calls: ReturnType<typeof fakeApi>['calls']; state: HarnessState } {
  const state: HarnessState = {
    messages: [],
    sess: session(),
    taskBody: null,
    activeSessions: [],
    summarizeCalls: 0,
    summarizeFail: false,
  };
  const { calls } = fakeApi((call) => {
    if (call.method === 'GET' && call.path.split('?')[0] === '/api/chat/sessions') {
      return { status: 200, body: { sessions: state.activeSessions } };
    }
    if (call.method === 'POST' && call.path === '/api/chat/sessions') {
      state.sess = session({ id: 5, project_id: Number((call.body as { project_id: number }).project_id) });
      return { status: 201, body: { session: state.sess } };
    }
    if (call.method === 'GET' && /^\/api\/chat\/sessions\/\d+$/.test(call.path)) {
      return { status: 200, body: { session: state.sess, messages: state.messages, last_id: state.messages.at(-1)?.id ?? null } };
    }
    if (call.method === 'POST' && call.path === '/api/chat/sessions/5/summarize') {
      state.summarizeCalls += 1;
      if (state.summarizeFail) return { status: 409, body: { error: 'timeout' } };
      const req = msg({ id: 90, role: 'system', kind: 'summarize_request', content: '', status: 'pending' });
      state.messages.push(req);
      setTimeout(() => {
        req.status = 'replied';
        state.messages.push(msg({ id: 91, role: 'system', kind: 'summary', content: '{"title":"导出 CSV 报表"}', status: 'replied' }));
        state.sess = session({ id: 5, project_id: state.sess.project_id, summary: { title: '导出 CSV 报表', description: '任务列表支持一键导出 CSV' } });
      }, 150);
      return { status: 201, body: { message_id: 90 } };
    }
    if (call.method === 'POST' && call.path === '/api/tasks') {
      state.taskBody = call.body as Record<string, unknown>;
      return { status: 201, body: { task: task({ public_id: 'T-88' }) } };
    }
    return { status: 404, body: { error: 'not_found' } };
  });
  return { calls, state };
}

function renderDialog(props: Partial<Parameters<typeof NewTaskDialog>[0]> = {}): {
  onClose: ReturnType<typeof vi.fn>;
} {
  const onClose = vi.fn();
  render(
    <NewTaskDialog
      projects={[project({ id: 1, name: 'proj-a' })]}
      onClose={onClose}
      onCreated={() => undefined}
      chatPollIntervalMs={POLL_MS}
      {...props}
    />,
  );
  return { onClose };
}

describe('NewTaskDialog 移动端（聊一聊 → 全屏会话页）', () => {
  beforeEach(() => {
    localStorage.clear();
    window.location.hash = '';
    stubMatchMedia(true);
  });

  it('未选项目点聊一聊 → 表单错误提示，不发起会话不跳转', async () => {
    const user = userEvent.setup();
    const h = harness();
    const { onClose } = renderDialog();
    await user.click(screen.getByTestId('task-chat-open'));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('请先选择项目再发起沟通'));
    expect(h.calls.some((c) => c.path === '/api/chat/sessions')).toBe(false);
    expect(onClose).not.toHaveBeenCalled();
    expect(window.location.hash).toBe('');
  });

  it('选项目后点聊一聊 → 创建会话 + 跳 #/chats/:id + 关闭对话框；无内嵌面板与生成行', async () => {
    const user = userEvent.setup();
    const h = harness();
    const { onClose } = renderDialog();
    await user.selectOptions(screen.getByLabelText('项目'), '1');
    await user.click(screen.getByTestId('task-chat-open'));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(h.calls.some((c) => c.method === 'POST' && c.path === '/api/chat/sessions')).toBe(true);
    await waitFor(() => expect(window.location.hash).toBe('#/chats/5'));
    expect(screen.queryByTestId('chat-panel')).toBeNull();
    expect(screen.queryByTestId('task-chat-gen-row')).toBeNull();
    // 会话已绑定：按钮转「继续沟通」，再点 = 同跳（关闭态幂等）
    expect(screen.getByTestId('task-chat-open')).toHaveTextContent('继续沟通');
    await user.click(screen.getByTestId('task-chat-open'));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(2));
    expect(window.location.hash).toBe('#/chats/5');
  });

  it('同项目已有 active 会话 → 恢复接续（GET 详情，不新建），跳该会话', async () => {
    const user = userEvent.setup();
    const h = harness();
    h.state.activeSessions = [{ id: 7, project_id: 1, status: 'active' }];
    h.state.sess = session({ id: 7, project_id: 1 });
    renderDialog();
    await user.selectOptions(screen.getByLabelText('项目'), '1');
    await user.click(screen.getByTestId('task-chat-open'));
    await waitFor(() => expect(window.location.hash).toBe('#/chats/7'));
    expect(h.calls.some((c) => c.method === 'POST' && c.path === '/api/chat/sessions')).toBe(false);
    expect(h.calls.some((c) => c.method === 'GET' && /^\/api\/chat\/sessions\?/.test(c.path))).toBe(true);
  });

  it('接续编号随移动端新建会话下发（followup_of）', async () => {
    const user = userEvent.setup();
    const h = harness();
    renderDialog();
    await user.selectOptions(screen.getByLabelText('项目'), '1');
    await user.type(screen.getByTestId('task-followup'), 'T-9');
    await user.click(screen.getByTestId('task-chat-open'));
    await waitFor(() => expect(window.location.hash).toBe('#/chats/5'));
    expect(h.calls.find((c) => c.method === 'POST' && c.path === '/api/chat/sessions')?.body).toEqual({ project_id: 1, followup_of: 'T-9' });
  });
});

describe('NewTaskDialog 移动端（转为任务：initialChatSession 自动总结回填）', () => {
  beforeEach(() => {
    localStorage.clear();
    window.location.hash = '';
    stubMatchMedia(true);
  });

  it('挂载自动发起总结 → 终态回填标题/描述 + 状态提示；项目锁定；提交携带 chat_session_id', async () => {
    const user = userEvent.setup();
    const h = harness();
    h.state.sess = session({ id: 5, status: 'closed' });
    renderDialog({ initialChatSession: session({ id: 5, status: 'closed' }) });

    expect(screen.getByLabelText('项目')).toBeDisabled();
    expect(screen.getByTestId('task-chat-mobile-status')).toHaveTextContent('Agent 正在总结对话');
    await waitFor(() => expect(h.state.summarizeCalls).toBe(1));

    await waitFor(() => expect(screen.getByLabelText('标题')).toHaveValue('导出 CSV 报表'));
    expect(screen.getByLabelText('描述')).toHaveValue('任务列表支持一键导出 CSV');
    await waitFor(() => expect(screen.getByTestId('task-chat-mobile-status')).toHaveTextContent('已回填标题与描述'));

    await user.click(screen.getByTestId('task-create-submit'));
    await waitFor(() => expect(h.state.taskBody).not.toBeNull());
    expect(h.state.taskBody).toMatchObject({ project_id: 1, title: '导出 CSV 报表', chat_session_id: 5 });
  });

  it('已有 summary → 挂载直接回填，不发起总结请求', async () => {
    const h = harness();
    const injected = session({ id: 5, status: 'closed', summary: { title: '既有总结', description: '既有描述' } });
    h.state.sess = injected;
    renderDialog({ initialChatSession: injected });
    expect(screen.getByLabelText('标题')).toHaveValue('既有总结');
    expect(screen.getByLabelText('描述')).toHaveValue('既有描述');
    await new Promise((r) => setTimeout(r, 60));
    expect(h.state.summarizeCalls).toBe(0);
  });

  it('总结失败 → 状态行显示错误文案，可手动填写提交（chat_session_id 仍携带）', async () => {
    const user = userEvent.setup();
    const h = harness();
    h.state.sess = session({ id: 5, status: 'closed' });
    h.state.summarizeFail = true;
    renderDialog({ initialChatSession: session({ id: 5, status: 'closed' }) });
    await waitFor(() => expect(screen.getByTestId('task-chat-mobile-status')).toHaveTextContent('Agent 响应超时'));
    await user.type(screen.getByLabelText('标题'), '手动标题');
    await user.click(screen.getByTestId('task-create-submit'));
    await waitFor(() => expect(h.state.taskBody).not.toBeNull());
    expect(h.state.taskBody).toMatchObject({ title: '手动标题', chat_session_id: 5 });
  });
});
