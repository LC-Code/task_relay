import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ChatsPage } from '../../src/pages/ChatsPage';
import { AuthProvider } from '../../src/state/auth';
import { ApiClient, TOKEN_KEY } from '../../src/api/client';
import { fakeApi, type FakeCall } from '../helpers/fakeApi';
import { stubMatchMedia } from '../helpers/mobile';
import { formatDateTime } from '../../src/format';
import { project, task } from '../helpers/fixtures';
import type { ChatMessage, ChatSession, ChatSessionListItem } from '../../src/api/types';

/** 移动端会话页（设计稿④⑤）：列表页与全屏对话页互斥切换，‹ 返回列表；
 * 路由注入（#/chats/:id → sessionId prop）直达详情；「转为任务」移动端闭环。 */

function item(over: Partial<ChatSessionListItem> & { id: number }): ChatSessionListItem {
  return {
    project_id: 1,
    status: 'active',
    summary: null,
    preview: 'preview-a',
    message_count: 3,
    created_at: '2026-12-24 08:00:00',
    updated_at: '2026-12-24 09:00:00',
    ...over,
  };
}

function sess(over: Partial<ChatSession> & { id: number }): ChatSession {
  return { project_id: 1, status: 'active', session_id: null, summary: null, created_at: '2026-12-24 08:00:00', updated_at: '2026-12-24 09:00:00', ...over };
}

function msg(over: Partial<ChatMessage> & { id: number }): ChatMessage {
  return { role: 'agent', kind: 'message', content: 'hello', status: 'replied', error: null, created_at: '2026-12-24 08:30:00', ...over };
}

interface HarnessOpts {
  detail?: ChatSession;
  /** 路由注入（#/chats/:id → sessionId prop） */
  sessionId?: number | null;
}

interface HarnessState {
  summarizeCalls: number;
  taskBody: Record<string, unknown> | null;
  /** 新建会话（POST /api/chat/sessions）记录 */
  createdProjects: number[];
  /** 首句消息（POST /:id/messages）记录 */
  sentFirst: Array<{ sessionId: number; content: string }>;
}

function harness(opts: HarnessOpts = {}): { calls: FakeCall[]; state: HarnessState } {
  const detail = opts.detail ?? sess({ id: 11 });
  const state: HarnessState = { summarizeCalls: 0, taskBody: null, createdProjects: [], sentFirst: [] };
  const { calls } = fakeApi((call) => {
    if (call.method === 'GET' && call.path === '/api/auth/me') {
      return { body: { id: 1, email: 'a@tp.test', name: 'a', role: 'user', status: 'active', created_at: '2026-12-01 00:00:00' } };
    }
    if (call.method === 'GET' && call.path.split('?')[0] === '/api/chat/sessions') {
      return { body: { sessions: [item({ id: 11 }), item({ id: 12, status: 'closed', preview: 'preview-b' })] } };
    }
    if (call.method === 'GET' && /^\/api\/chat\/sessions\/\d+$/.test(call.path)) {
      return { body: { session: detail, messages: [msg({ id: 1 })], last_id: 1 } };
    }
    if (call.method === 'POST' && /^\/api\/chat\/sessions\/\d+\/summarize$/.test(call.path)) {
      state.summarizeCalls += 1;
      return { status: 201, body: { message_id: 90 } };
    }
    if (call.method === 'POST' && call.path === '/api/tasks') {
      state.taskBody = call.body as Record<string, unknown>;
      return { status: 201, body: { task: task({ public_id: 'T-99' }) } };
    }
    if (call.method === 'POST' && call.path === '/api/chat/sessions') {
      state.createdProjects.push(Number((call.body as { project_id?: number }).project_id));
      return { status: 201, body: { session: sess({ id: 50 }) } };
    }
    if (call.method === 'POST' && /^\/api\/chat\/sessions\/\d+\/messages$/.test(call.path)) {
      state.sentFirst.push({ sessionId: Number(call.path.split('/')[4]), content: String((call.body as { content?: string }).content ?? '') });
      return { status: 201, body: { message: msg({ id: 60, role: 'user', content: 'topic', status: 'pending' }) } };
    }
    if (call.method === 'GET' && call.path === '/api/projects') return { body: { projects: [project({ id: 1, name: 'proj-a' })] } };
    return { status: 404, body: { error: 'not_found' } };
  });
  localStorage.setItem(TOKEN_KEY, 'tok-test');
  render(
    <AuthProvider client={new ApiClient()}>
      <ChatsPage sessionId={opts.sessionId ?? null} />
    </AuthProvider>,
  );
  return { calls, state };
}

describe('ChatsPage 移动端（列表 ↔ 全屏对话）', () => {
  beforeEach(() => {
    localStorage.clear();
    window.location.hash = '';
    stubMatchMedia(true);
  });

  it('列表页单列渲染会话卡；无右列详情面板', async () => {
    harness();
    const list = await screen.findByTestId('chats-list');
    expect(list).toHaveClass('m-full');
    expect(screen.getByTestId('chats-item-11')).toBeInTheDocument();
    expect(screen.getByTestId('chats-status-12')).toHaveTextContent('已结束');
    expect(screen.queryByTestId('chats-detail')).toBeNull();
  });

  it('T-69 移动端精简：主题行（preview）替代项目名行；meta = 消息数 + 相对时间', async () => {
    harness();
    const list = await screen.findByTestId('chats-list');
    const card = within(list).getByTestId('chats-item-11');
    // 主行 = 会话内容（preview），不再是重复的项目名
    expect(within(card).getByTestId('chats-item-topic-11')).toHaveTextContent('preview-a');
    expect(card.textContent).not.toContain('proj-a');
    // meta：消息数 + 相对时间（非精确到秒的本地化时间）
    expect(card.textContent).toContain('3 条消息');
    expect(card.textContent).not.toContain(formatDateTime('2026-12-24 09:00:00'));
    expect(card.textContent).toMatch(/(\d+ 分钟前|\d+ 小时前|\d+ 天前|刚刚)/);
  });

  it('T-69 冗余收敛：无消息会话「（暂无消息）」与「0 条消息」只出现一处', async () => {
    localStorage.clear();
    window.location.hash = '';
    stubMatchMedia(true);
    fakeApi((call) => {
      if (call.method === 'GET' && call.path === '/api/auth/me') {
        return { body: { id: 1, email: 'a@tp.test', name: 'a', role: 'user', status: 'active', created_at: '2026-12-01 00:00:00' } };
      }
      if (call.method === 'GET' && call.path.split('?')[0] === '/api/chat/sessions') {
        return { body: { sessions: [item({ id: 21, preview: null, summary: null, message_count: 0 })] } };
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
    const list = await screen.findByTestId('chats-list');
    const card = within(list).getByTestId('chats-item-21');
    expect(card.textContent).toContain('（暂无消息）');
    expect(card.textContent).not.toContain('0 条消息');
    // meta 只剩相对时间
    expect(within(card).getByText(/(\d+ 分钟前|\d+ 小时前|\d+ 天前|刚刚)/, { exact: false })).toBeInTheDocument();
  });

  it('T-69 移动端不渲染页头说明（page-desc）', async () => {
    harness();
    await screen.findByTestId('chats-list');
    expect(document.querySelector('.chats-page .page-desc')).toBeNull();
  });

  it('点会话 → 全屏对话（返回头 + 面板）+ URL 同步 #/chats/:id；‹ 返回列表并复位 #/chats', async () => {
    harness();
    await screen.findByTestId('chats-list');
    await userEvent.setup().click(screen.getByTestId('chats-item-11'));

    const detail = await screen.findByTestId('chats-mobile-detail');
    expect(detail).toBeInTheDocument();
    expect(screen.queryByTestId('chats-list')).toBeNull();
    expect(screen.getByTestId('chats-mobile-back')).toBeInTheDocument();
    expect(window.location.hash).toBe('#/chats/11');

    await screen.findByText('hello', { selector: '.chat-msg *, .chat-msg' });
    await userEvent.setup().click(screen.getByTestId('chats-mobile-back'));
    await waitFor(() => expect(screen.getByTestId('chats-list')).toBeInTheDocument());
    expect(screen.queryByTestId('chats-mobile-detail')).toBeNull();
    expect(window.location.hash).toBe('#/chats');
  });

  it('路由注入（sessionId prop）→ 直达全屏对话（#/chats/:id 深链形态）', async () => {
    harness({ sessionId: 11 });
    await screen.findByTestId('chats-mobile-detail');
    expect(screen.queryByTestId('chats-list')).toBeNull();
    await screen.findByText('hello', { selector: '.chat-msg *, .chat-msg' });
  });

  it('closed 会话全屏头显示「转为任务」入口（设计稿⑤闭环）', async () => {
    harness({ detail: sess({ id: 12, status: 'closed' }) });
    await screen.findByTestId('chats-list');
    await userEvent.setup().click(screen.getByTestId('chats-item-12'));
    await screen.findByTestId('chats-mobile-detail');
    expect(screen.getByTestId('chats-to-task')).toBeInTheDocument();
  });

  it('页头「新建会话」→ 项目 + 主题表单 → 创建并以主题作首句 → 直接进全屏对话（URL 直达）', async () => {
    const user = userEvent.setup();
    const { state } = harness();
    await screen.findByTestId('chats-list');

    await user.click(screen.getByTestId('chats-new'));
    await screen.findByTestId('chats-new-dialog');
    // 项目预选首个项目；主题 Enter 提交
    expect(screen.getByTestId('chats-new-project')).toHaveValue('1');
    await user.type(screen.getByTestId('chats-new-topic'), '移动端开聊主题{Enter}');

    await waitFor(() => expect(state.createdProjects).toEqual([1]));
    await waitFor(() => expect(state.sentFirst).toEqual([{ sessionId: 50, content: '移动端开聊主题' }]));
    // 创建成功 → 全屏对话打开（列表隐藏）+ URL 同步
    await screen.findByTestId('chats-mobile-detail');
    expect(screen.queryByTestId('chats-list')).toBeNull();
    expect(window.location.hash).toBe('#/chats/50');
  });

  it('转为任务（closed 注入）：挂载自动总结 + 项目锁定 + 提交携带 chat_session_id + 会话转已结束', async () => {
    const user = userEvent.setup();
    const { state } = harness({ detail: sess({ id: 12, status: 'closed' }) });
    await screen.findByTestId('chats-list');
    await user.click(screen.getByTestId('chats-item-12'));
    await screen.findByTestId('chats-mobile-detail');
    await user.click(screen.getByTestId('chats-to-task'));

    await screen.findByTestId('new-task-dialog');
    expect(screen.getByLabelText('项目')).toBeDisabled(); // 会话项目锁定
    expect(screen.getByTestId('task-chat-mobile-status')).toBeInTheDocument(); // 移动端状态行（无生成按钮行）
    expect(screen.queryByTestId('task-chat-gen-row')).toBeNull();
    await waitFor(() => expect(state.summarizeCalls).toBe(1)); // 挂载自动发起总结

    await user.type(screen.getByLabelText('标题'), '手动补充标题');
    await user.click(screen.getByTestId('task-create-submit'));
    await waitFor(() => expect(state.taskBody).not.toBeNull());
    expect(state.taskBody).toMatchObject({ project_id: 1, title: '手动补充标题', chat_session_id: 12 });
    // 建任务成功 → 对话框关闭 + 本地会话转 closed（全屏头出现「转为任务」、输入只读）
    await waitFor(() => expect(screen.queryByTestId('new-task-dialog')).toBeNull());
    await waitFor(() => expect(screen.getByTestId('chat-input')).toBeDisabled());
  });

  it('转为任务对话框取消 → onClose 关闭（不建任务、不关会话）', async () => {
    const user = userEvent.setup();
    const { state } = harness({ detail: sess({ id: 12, status: 'closed' }) });
    await screen.findByTestId('chats-list');
    await user.click(screen.getByTestId('chats-item-12'));
    await screen.findByTestId('chats-mobile-detail');
    await user.click(screen.getByTestId('chats-to-task'));
    await screen.findByTestId('new-task-dialog');
    await user.click(screen.getByTestId('new-task-dialog-close'));
    await waitFor(() => expect(screen.queryByTestId('new-task-dialog')).toBeNull());
    expect(state.taskBody).toBeNull();
    // 会话保持 closed 注入态（无任务提交 → 无变更）
    expect(screen.getByTestId('chats-mobile-detail')).toBeInTheDocument();
  });

  it('移动端顶栏项目筛选 select → onSelectProject 回调（全部/指定项目）', async () => {
    const user = userEvent.setup();
    const onSelectProject = vi.fn();
    localStorage.clear();
    window.location.hash = '';
    stubMatchMedia(true);
    fakeApi((call) => {
      if (call.method === 'GET' && call.path === '/api/auth/me') {
        return { body: { id: 1, email: 'a@tp.test', name: 'a', role: 'user', status: 'active', created_at: '2026-12-01 00:00:00' } };
      }
      if (call.method === 'GET' && call.path.split('?')[0] === '/api/chat/sessions') {
        return { body: { sessions: [item({ id: 11 })] } };
      }
      if (call.method === 'GET' && /^\/api\/chat\/sessions\/\d+$/.test(call.path)) {
        return { body: { session: sess({ id: 11 }), messages: [msg({ id: 1 })], last_id: 1 } };
      }
      if (call.method === 'GET' && call.path === '/api/projects') return { body: { projects: [project({ id: 1, name: 'proj-a' })] } };
      return { status: 404, body: { error: 'not_found' } };
    });
    localStorage.setItem(TOKEN_KEY, 'tok-test');
    render(
      <AuthProvider client={new ApiClient()}>
        <ChatsPage selectedProjectId={1} onSelectProject={onSelectProject} />
      </AuthProvider>,
    );
    const select = await screen.findByTestId('chats-project-select');
    expect(select).toHaveValue('1');
    await user.selectOptions(select, '');
    expect(onSelectProject).toHaveBeenLastCalledWith(null);
    await user.selectOptions(select, '1');
    expect(onSelectProject).toHaveBeenLastCalledWith(1);
  });

  it('全屏对话打开期间背景滚动容器锁定，返回后恢复（滚动链穿透修复）', async () => {
    const main = document.createElement('div');
    main.className = 'mobile-main';
    document.body.appendChild(main);
    try {
      harness();
      await screen.findByTestId('chats-list');
      expect(main.style.overflow).toBe('');

      await userEvent.setup().click(screen.getByTestId('chats-item-11'));
      await screen.findByTestId('chats-mobile-detail');
      expect(main.style.overflow).toBe('hidden');

      await userEvent.setup().click(screen.getByTestId('chats-mobile-back'));
      await waitFor(() => expect(screen.getByTestId('chats-list')).toBeInTheDocument());
      expect(main.style.overflow).toBe('');
    } finally {
      main.remove();
    }
  });
});
