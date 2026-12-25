import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NewTaskDialog } from '../../src/components/NewTaskDialog';
import { fakeApi } from '../helpers/fakeApi';
import { project, task } from '../helpers/fixtures';
import { stubMatchMedia } from '../helpers/mobile';
import type { ChatMessage, ChatSession } from '../../src/api/types';

/**
 * 新建任务对话框 × 转为任务自动总结（T-83 桌面端）：
 * 桌面端「转为任务」（initialChatSession 注入）挂载即自动发起总结回填（原仅移动端有此行为），
 * 聊天流尾部总结状态气泡（进行中 loading / 成功已回填 / 失败错误+重试）与
 * 创建信息 Markdown 卡（标题/描述渲染、一键复制、重新生成入口）。
 * 移动端行为回归由 NewTaskDialog.mobile.test.tsx 覆盖（本文件桌面态 stubMatchMedia(false)）。
 */

const POLL_MS = 10;
/** 总结产物（含 markdown 列表，验证创建信息卡的 Markdown 渲染路径） */
const SUMMARY = { title: '导出 CSV 报表', description: '- 目标：一键导出\n- 范围：任务列表' };

function session(over: Partial<ChatSession> = {}): ChatSession {
  return {
    id: 1,
    project_id: 1,
    status: 'active',
    session_id: null,
    summary: null,
    created_at: '2026-12-25 08:00:00',
    updated_at: '2026-12-25 08:00:00',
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
    created_at: '2026-12-25 08:00:00',
    ...over,
  };
}

interface HarnessState {
  messages: ChatMessage[];
  sess: ChatSession;
  taskBody: Record<string, unknown> | null;
  summarizeCalls: number;
  summarizeFail: boolean;
}

function harness(): { calls: ReturnType<typeof fakeApi>['calls']; state: HarnessState } {
  const state: HarnessState = {
    messages: [],
    sess: session({ id: 5 }),
    taskBody: null,
    summarizeCalls: 0,
    summarizeFail: false,
  };
  const { calls } = fakeApi((call) => {
    if (call.method === 'GET' && call.path.split('?')[0] === '/api/chat/sessions') {
      return { status: 200, body: { sessions: [] } };
    }
    if (call.method === 'POST' && call.path === '/api/chat/sessions') {
      // 草稿态原子建会话：首条消息随会话落库（本文件只关心会话绑定，消息留空）
      state.sess = session({ id: 5 });
      return { status: 201, body: { session: state.sess } };
    }
    if (call.method === 'GET' && /^\/api\/chat\/sessions\/\d+$/.test(call.path)) {
      return { status: 200, body: { session: state.sess, messages: state.messages, last_id: state.messages.at(-1)?.id ?? null } };
    }
    if (call.method === 'POST' && call.path === '/api/chat/sessions/5/summarize') {
      state.summarizeCalls += 1;
      if (state.summarizeFail) return { status: 409, body: { error: 'timeout' } };
      const req = msg({ id: 90, role: 'system', kind: 'summarize_request', content: '', status: 'pending' });
      state.messages = [...state.messages, req];
      setTimeout(() => {
        req.status = 'replied';
        state.messages = [...state.messages, msg({ id: 91, role: 'system', kind: 'summary', content: '{"title":"导出 CSV 报表"}', status: 'replied' })];
        state.sess = session({ id: 5, summary: SUMMARY });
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

function renderDialog(props: Partial<Parameters<typeof NewTaskDialog>[0]> = {}): void {
  render(
    <NewTaskDialog
      projects={[project({ id: 1, name: 'proj-a' })]}
      onClose={() => undefined}
      onCreated={() => undefined}
      chatPollIntervalMs={POLL_MS}
      {...props}
    />,
  );
}

describe('NewTaskDialog 桌面端「转为任务」自动总结（T-83）', () => {
  beforeEach(() => {
    localStorage.clear();
    window.location.hash = '';
    stubMatchMedia(false);
  });

  it('注入无 summary 会话 → 挂载自动发起总结（零手动点击）：loading 气泡 → 终态回填表单 + 成功气泡 + 创建信息卡（Markdown 列表渲染）', async () => {
    const h = harness();
    renderDialog({ initialChatSession: session({ id: 5 }) });

    // 自动触发：无手动点击即出现总结请求 + 聊天流 loading 气泡
    await waitFor(() => expect(h.state.summarizeCalls).toBe(1));
    await waitFor(() => expect(screen.getByTestId('chat-summary-running')).toHaveTextContent('正在总结对话，生成任务创建信息'));
    // 进行中不渲染卡片与成功提示
    expect(screen.queryByTestId('chat-summary-card')).toBeNull();
    expect(screen.queryByTestId('chat-summary-done')).toBeNull();

    // 终态：表单回填（桌面端不再需要手动点「从对话生成」）+ 成功气泡 + 创建信息卡
    await waitFor(() => expect(screen.getByLabelText('标题')).toHaveValue(SUMMARY.title));
    expect(screen.getByLabelText('描述')).toHaveValue(SUMMARY.description);
    await waitFor(() => expect(screen.getByTestId('chat-summary-done')).toHaveTextContent('任务创建信息已生成'));
    const card = screen.getByTestId('chat-summary-card');
    expect(card).toBeInTheDocument();
    expect(screen.getByTestId('chat-summary-title')).toHaveTextContent(SUMMARY.title);
    // 描述经 Markdown 渲染：列表项成为 <li>（纯文本则无列表节点）
    expect(screen.getByTestId('chat-summary-desc').querySelectorAll('li')).toHaveLength(2);
    // loading 气泡随终态消失
    expect(screen.queryByTestId('chat-summary-running')).toBeNull();
    // 失败提示未出现
    expect(screen.queryByTestId('chat-summary-error')).toBeNull();
  });

  it('创建信息卡一键复制：剪贴板收到「标题 + 空行 + 描述」原文本，按钮出现「已复制」反馈', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    harness();
    renderDialog({ initialChatSession: session({ id: 5, summary: SUMMARY }) });

    const copyBtn = await screen.findByTestId('chat-summary-copy');
    await user.click(copyBtn);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(`${SUMMARY.title}\n\n${SUMMARY.description}`));
    await waitFor(() => expect(screen.getByTestId('chat-summary-copy')).toHaveTextContent('已复制'));
  });

  it('注入已有 summary 会话 → 挂载直接回填且卡片直显，零总结请求（不重复发起）', async () => {
    const h = harness();
    renderDialog({ initialChatSession: session({ id: 5, summary: SUMMARY }) });

    await waitFor(() => expect(screen.getByTestId('chat-summary-card')).toBeInTheDocument());
    expect(screen.getByTestId('chat-summary-title')).toHaveTextContent(SUMMARY.title);
    await waitFor(() => expect(screen.getByLabelText('标题')).toHaveValue(SUMMARY.title));
    // 无 loading 气泡、无总结请求
    expect(screen.queryByTestId('chat-summary-running')).toBeNull();
    await new Promise((r) => setTimeout(r, 60));
    expect(h.state.summarizeCalls).toBe(0);
  });

  it('总结失败 → 聊天流错误气泡（含错误文案）+ 卡内重试入口；点重试恢复请求并终态回填', async () => {
    const user = userEvent.setup();
    const h = harness();
    h.state.summarizeFail = true;
    renderDialog({ initialChatSession: session({ id: 5 }) });

    await waitFor(() => expect(h.state.summarizeCalls).toBe(1));
    await waitFor(() => expect(screen.getByTestId('chat-summary-error')).toHaveTextContent('Agent 响应超时'));
    expect(screen.queryByTestId('chat-summary-card')).toBeNull();
    expect(screen.queryByTestId('chat-summary-running')).toBeNull();

    // 重试入口（服务恢复）→ 第二次请求 → 终态成功 → 错误气泡退场、卡片出现
    h.state.summarizeFail = false;
    await user.click(screen.getByTestId('chat-summary-retry'));
    await waitFor(() => expect(h.state.summarizeCalls).toBe(2));
    await waitFor(() => expect(screen.getByTestId('chat-summary-card')).toBeInTheDocument());
    expect(screen.queryByTestId('chat-summary-error')).toBeNull();
    await waitFor(() => expect(screen.getByLabelText('标题')).toHaveValue(SUMMARY.title));
  });

  it('卡片「重新生成」→ 发起第二次总结请求（覆盖式回填入口保留）', async () => {
    const user = userEvent.setup();
    const h = harness();
    renderDialog({ initialChatSession: session({ id: 5, summary: SUMMARY }) });

    await waitFor(() => expect(screen.getByTestId('chat-summary-card')).toBeInTheDocument());
    expect(h.state.summarizeCalls).toBe(0);
    await user.click(screen.getByTestId('chat-summary-regen'));
    await waitFor(() => expect(h.state.summarizeCalls).toBe(1));
    // 重新生成期间回到 loading 气泡（覆盖卡片与成功提示）
    await waitFor(() => expect(screen.getByTestId('chat-summary-running')).toBeInTheDocument());
    await waitFor(() => expect(screen.getByTestId('chat-summary-done')).toHaveTextContent('任务创建信息已生成'));
  });

  it('桌面「从对话生成」按钮保留（草稿手动流）：手动发起 → 同样出成功气泡与创建信息卡', async () => {
    const user = userEvent.setup();
    const h = harness();
    h.state.sess = session({ id: 5 });
    renderDialog();

    // 草稿态建会话（首条消息）→ 手动点「从对话生成」
    await user.selectOptions(screen.getByLabelText('项目'), '1');
    await user.click(screen.getByTestId('task-chat-open'));
    await waitFor(() => expect(screen.getByTestId('chat-panel')).toBeInTheDocument());
    await user.type(screen.getByTestId('chat-input'), '想要导出功能');
    await user.click(screen.getByTestId('chat-send'));
    const row = await screen.findByTestId('task-chat-gen-row');
    expect(row).toBeInTheDocument();
    await user.click(screen.getByTestId('task-chat-summarize'));
    await waitFor(() => expect(screen.getByTestId('chat-summary-running')).toBeInTheDocument());
    await waitFor(() => expect(screen.getByTestId('chat-summary-done')).toHaveTextContent('任务创建信息已生成'));
    expect(screen.getByTestId('chat-summary-title')).toHaveTextContent(SUMMARY.title);
    expect(h.state.summarizeCalls).toBe(1);
  });
});
