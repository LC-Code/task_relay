import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { UserEvent } from '@testing-library/user-event';
import type { ComponentProps } from 'react';
import { AgentChatPanel, type ChatSummarySettled } from '../../src/components/AgentChatPanel';
import { fakeApi } from '../helpers/fakeApi';
import { resetUploadCacheForTest } from '../../src/api/uploadCache';
import type { ChatMessage, ChatSession } from '../../src/api/types';

/**
 * Agent 沟通面板测试：轮询渲染 / 发送 / 思考态 / 错误指引 / 总结终态回调 / 重发 / 收起。
 * 轮询间隔注入 10ms 加速（真实定时器 + waitFor）。
 */

const session = (over: Partial<ChatSession> = {}): ChatSession => ({
  id: 1,
  project_id: 1,
  status: 'active',
  session_id: null,
  summary: null,
  created_at: '2026-12-21 08:00:00',
  updated_at: '2026-12-21 08:00:00',
  ...over,
});

const msg = (over: Partial<ChatMessage> & { id: number }): ChatMessage => ({
  role: 'user',
  kind: 'message',
  content: 'c',
  status: 'replied',
  error: null,
  created_at: '2026-12-21 08:00:00',
  ...over,
});

function renderPanel(props: Partial<ComponentProps<typeof AgentChatPanel>> = {}, state: { messages: ChatMessage[]; sess?: ChatSession } = { messages: [] }) {
  const { calls } = fakeApi((call) => {
    if (call.method === 'GET' && call.path === '/api/chat/sessions/1') {
      return { status: 200, body: { session: state.sess ?? session(), messages: state.messages, last_id: state.messages.at(-1)?.id ?? null } };
    }
    if (call.method === 'POST' && call.path === '/api/chat/sessions/1/messages') {
      const m = msg({ id: state.messages.length + 100, role: 'user', content: String((call.body as { content?: string }).content ?? ''), status: 'pending' });
      state.messages = [...state.messages, m];
      return { status: 201, body: { message: m } };
    }
    if (call.method === 'POST' && call.path === '/api/chat/sessions/1/summarize') {
      return { status: 201, body: { message_id: 99 } };
    }
    return { status: 404, body: { error: 'not_found' } };
  });
  const view = render(<AgentChatPanel session={state.sess ?? session()} pollIntervalMs={10} onClose={() => undefined} {...props} />);
  return { calls, unmount: view.unmount };
}

// T-128：模块级附件缓存（负缓存/blob 缓存）跨用例存活，逐用例复位保证隔离
beforeEach(() => resetUploadCacheForTest());

describe('AgentChatPanel 渲染与轮询', () => {
  it('空会话：引导提示；轮询后渲染用户/Agent 消息', async () => {
    const state = {
      messages: [msg({ id: 1, role: 'user', content: '我想加导出功能' }), msg({ id: 2, role: 'agent', content: 'CSV 还是 Excel？' })],
    };
    renderPanel({}, state);
    expect(screen.getByTestId('chat-panel')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('chat-msg-user')).toHaveTextContent('我想加导出功能'));
    expect(screen.getByTestId('chat-msg-agent')).toHaveTextContent('CSV 还是 Excel？');
    // 元回合行不直显
    expect(screen.queryByText('（总结请求）')).toBeNull();
  });

  it('pending 用户消息 → 思考态指示 + 发送禁用；Agent 回复到达轮询后思考态消失、恢复可发', async () => {
    const user = userEvent.setup();
    const state = { messages: [msg({ id: 1, role: 'user', content: 'q', status: 'pending' })] };
    renderPanel({}, state);
    await waitFor(() => expect(screen.getByTestId('chat-pending')).toBeInTheDocument());
    // 输入非空仍禁用（pending 回合未消）——排除「输入为空」这一禁用原因的干扰
    await user.type(screen.getByTestId('chat-input'), 'x');
    expect(screen.getByTestId('chat-send')).toBeDisabled();
    // 模拟下一轮轮询：用户行 replied + agent 行到达
    state.messages = [msg({ id: 1, role: 'user', content: 'q' }), msg({ id: 2, role: 'agent', content: 'a' })];
    await waitFor(() => expect(screen.queryByTestId('chat-pending')).toBeNull());
    expect(screen.getByTestId('chat-send')).toBeEnabled();
  });

  it('轮询失败 → 连接异常提示（错误码转中文）', async () => {
    fakeApi(() => ({ status: 404, body: { error: 'not_found' } }));
    render(<AgentChatPanel session={session()} pollIntervalMs={10} onClose={() => undefined} />);
    await waitFor(() => expect(screen.getByTestId('chat-poll-error')).toHaveTextContent('沟通会话不存在或已被删除'));
  });
});

describe('AgentChatPanel 发送', () => {
  it('输入 + 发送按钮 → POST /messages（content）+ 消息上屏 + 输入清空', async () => {
    const user = userEvent.setup();
    const state = { messages: [] as ChatMessage[] };
    const { calls } = renderPanel({}, state);
    await user.type(screen.getByTestId('chat-input'), '帮我看看导出方案');
    await user.click(screen.getByTestId('chat-send'));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.path === '/api/chat/sessions/1/messages')).toBe(true));
    const post = calls.find((c) => c.path === '/api/chat/sessions/1/messages');
    expect(post?.body).toEqual({ content: '帮我看看导出方案' });
    await waitFor(() => expect(screen.getByTestId('chat-msg-user')).toHaveTextContent('帮我看看导出方案'));
    expect(screen.getByTestId('chat-input')).toHaveValue('');
  });

  it('Enter 发送、Shift+Enter 换行不发送', async () => {
    const user = userEvent.setup();
    const state = { messages: [] as ChatMessage[] };
    const { calls } = renderPanel({}, state);
    await user.type(screen.getByTestId('chat-input'), '第一行{Shift>}{Enter}{/Shift}第二行');
    expect(calls.filter((c) => c.path === '/api/chat/sessions/1/messages')).toHaveLength(0);
    await user.type(screen.getByTestId('chat-input'), '{Enter}');
    await waitFor(() => expect(calls.filter((c) => c.path === '/api/chat/sessions/1/messages')).toHaveLength(1));
  });

  it('发送被拒（409 no_agent_online）→ 中文指引', async () => {
    const user = userEvent.setup();
    fakeApi((call) => {
      if (call.method === 'GET') return { status: 200, body: { session: session(), messages: [], last_id: null } };
      return { status: 409, body: { error: 'no_agent_online' } };
    });
    render(<AgentChatPanel session={session()} pollIntervalMs={10} onClose={() => undefined} />);
    await user.type(screen.getByTestId('chat-input'), 'hi');
    await user.click(screen.getByTestId('chat-send'));
    await waitFor(() => expect(screen.getByTestId('chat-send-error')).toHaveTextContent('当前项目暂无在线 Agent'));
  });

  it('失败消息 → 错误注记 + 重发按钮（重发再 POST 同内容）', async () => {
    const user = userEvent.setup();
    const state = { messages: [msg({ id: 5, role: 'user', content: '重发我', status: 'failed', error: 'timeout' })] };
    const { calls } = renderPanel({}, state);
    await waitFor(() => expect(screen.getByTestId('chat-msg-error')).toHaveTextContent('Agent 响应超时'));
    await user.click(screen.getByTestId('chat-resend'));
    await waitFor(() => expect(calls.filter((c) => c.method === 'POST' && c.path === '/api/chat/sessions/1/messages')).toHaveLength(1));
  });

  it('closed 会话：输入与发送禁用（历史只读）', async () => {
    renderPanel({ session: session({ status: 'closed' }) }, { messages: [], sess: session({ status: 'closed' }) });
    await waitFor(() => expect(screen.getByTestId('chat-input')).toBeDisabled());
    expect(screen.getByTestId('chat-input')).toHaveAttribute('placeholder', '会话已结束（只读）');
  });

  it('converted 会话（随任务终态归档，T-β）：同样只读，占位文案标注归档', async () => {
    renderPanel({ session: session({ status: 'converted' }) }, { messages: [], sess: session({ status: 'converted' }) });
    await waitFor(() => expect(screen.getByTestId('chat-input')).toBeDisabled());
    expect(screen.getByTestId('chat-input')).toHaveAttribute('placeholder', '会话已随任务终态归档（只读）');
    expect(screen.getByTestId('chat-send')).toBeDisabled();
  });

  it('会话在服务端被关（他端建任务）→ 轮询回写只读态（创建时快照仅初值）', async () => {
    renderPanel({}, { messages: [], sess: session({ status: 'closed' }) });
    await waitFor(() => expect(screen.getByTestId('chat-input')).toBeDisabled());
  });

  it('收起按钮 → onClose', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    renderPanel({ onClose }, { messages: [] });
    await user.click(screen.getByTestId('chat-close'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('AgentChatPanel 总结终态监测', () => {
  it('summary 行到达（id > 请求行）→ onSummarySettled {ok:true, summary} 且只回调一次', async () => {
    const onSummarySettled = vi.fn();
    const state = {
      sess: session({ summary: { title: '导出 CSV', description: '支持导出' } }),
      messages: [
        msg({ id: 1, role: 'user', content: 'q' }),
        msg({ id: 99, role: 'system', kind: 'summarize_request', content: '', status: 'replied' }),
        msg({ id: 100, role: 'system', kind: 'summary', content: '{"title":"导出 CSV"}', status: 'replied' }),
      ],
    };
    renderPanel({ summarizeFromId: 99, onSummarySettled }, state);
    await waitFor(() => expect(onSummarySettled).toHaveBeenCalledTimes(1));
    expect(onSummarySettled).toHaveBeenCalledWith({ ok: true, summary: { title: '导出 CSV', description: '支持导出' } });
  });

  it('请求行 failed → onSummarySettled {ok:false, error 中文指引}（parse_failed）', async () => {
    const onSummarySettled = vi.fn();
    const state = {
      messages: [msg({ id: 99, role: 'system', kind: 'summarize_request', content: '', status: 'failed', error: 'parse_failed' })],
    };
    renderPanel({ summarizeFromId: 99, onSummarySettled }, state);
    await waitFor(() => expect(onSummarySettled).toHaveBeenCalledTimes(1));
    const arg = onSummarySettled.mock.calls[0][0] as ChatSummarySettled;
    expect(arg.ok).toBe(false);
    if (arg.ok) throw new Error('expected failed settlement');
    expect(arg.error).toContain('总结解析失败');
  });

  it('请求行 failed（busy 原因）→ 中文指引（升级维护窗口语义，非任务串行）', async () => {
    const onSummarySettled = vi.fn();
    const state = {
      messages: [msg({ id: 99, role: 'system', kind: 'summarize_request', content: '', status: 'failed', error: 'busy' })],
    };
    renderPanel({ summarizeFromId: 99, onSummarySettled }, state);
    await waitFor(() => expect(onSummarySettled).toHaveBeenCalledTimes(1));
    const arg = onSummarySettled.mock.calls[0][0] as ChatSummarySettled;
    if (arg.ok) throw new Error('expected failed settlement');
    expect(arg.error).toContain('升级维护窗口');
    expect(arg.error).not.toContain('同仓库串行');
  });

  it('executor_error 带细节 → 中文前缀 + 细节回落', async () => {
    const onSummarySettled = vi.fn();
    const state = {
      messages: [msg({ id: 99, role: 'system', kind: 'summarize_request', content: '', status: 'failed', error: 'executor_error: cli boom' })],
    };
    renderPanel({ summarizeFromId: 99, onSummarySettled }, state);
    await waitFor(() => expect(onSummarySettled).toHaveBeenCalledTimes(1));
    const arg = onSummarySettled.mock.calls[0][0] as ChatSummarySettled;
    if (arg.ok) throw new Error('expected failed settlement');
    expect(arg.error).toBe('Agent 执行失败：cli boom');
  });

  it('无进行中总结（summarizeFromId=null）→ 轮询见 summary 行也不回调', async () => {
    const onSummarySettled = vi.fn();
    const state = {
      sess: session({ summary: { title: 't', description: 'd' } }),
      messages: [msg({ id: 100, role: 'system', kind: 'summary', content: '{}', status: 'replied' })],
    };
    renderPanel({ summarizeFromId: null, onSummarySettled }, state);
    await new Promise((r) => setTimeout(r, 60)); // 数个轮询周期
    expect(onSummarySettled).not.toHaveBeenCalled();
  });
});
/** 图片收发测试路由表：会话轮询 + 预上传 + 图片下载 + 消息发送（回显 attachments） */
function imageRoutes(state: { messages: ChatMessage[] }, opts: { uploadStatus?: number; blob404?: boolean } = {}) {
  let nextId = 200;
  return (call: { method: string; path: string; body: unknown }) => {
    if (call.method === 'GET' && call.path === '/api/chat/sessions/1') {
      return { status: 200, body: { session: session(), messages: state.messages, last_id: state.messages.at(-1)?.id ?? null } };
    }
    if (call.method === 'POST' && call.path === '/api/uploads') {
      if (opts.uploadStatus) return { status: opts.uploadStatus, body: { error: opts.uploadStatus === 413 ? 'size_exceeded' : 'upload_failed' } };
      nextId += 1;
      return { status: 201, body: { upload: { id: nextId, filename: 'shot.png', mime_type: 'image/png', size: 12 }, duplicate: false } };
    }
    if (call.method === 'GET' && /^\/api\/uploads\/\d+$/.test(call.path)) {
      if (opts.blob404) return { status: 404, body: { error: 'not_found' } };
      return { raw: new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), { status: 200, headers: { 'Content-Type': 'image/png' } }) };
    }
    if (call.method === 'POST' && call.path === '/api/chat/sessions/1/messages') {
      const body = call.body as { content?: string; image_ids?: number[] };
      const m = msg({
        id: state.messages.length + 100,
        role: 'user',
        content: String(body.content ?? ''),
        status: 'pending',
        attachments: (body.image_ids ?? []).map((id) => ({ id, filename: `img${id}.png`, mime_type: 'image/png', size: 12 })),
      });
      state.messages = [...state.messages, m];
      return { status: 201, body: { message: m } };
    }
    return { status: 404, body: { error: 'not_found' } };
  };
}

function pngFile(name = 'shot.png', bytes = 4): File {
  return new File([new Uint8Array(bytes)], name, { type: 'image/png' });
}

describe('AgentChatPanel 图片收发', () => {
  it('选图 → POST /api/uploads 预上传 → 缩略图入待发送队列；移除按钮剔除并回收 objectURL', async () => {
    const user = userEvent.setup();
    const state = { messages: [] as ChatMessage[] };
    const calls: Array<{ method: string; path: string }> = [];
    const handler = imageRoutes(state); // 单次构造：上传 id 计数跨请求连续
    fakeApi((call) => {
      calls.push(call as never);
      return handler(call as never);
    });
    render(<AgentChatPanel session={session()} pollIntervalMs={10} onClose={() => undefined} />);
    const input = screen.getByTestId('chat-image-input');
    await user.upload(input, pngFile('a.png'));
    await waitFor(() => expect(screen.getByTestId('chat-pending-images')).toBeInTheDocument());
    expect(calls.filter((c) => c.method === 'POST' && c.path === '/api/uploads')).toHaveLength(1);
    // 待发送缩略图（本地 objectURL 预览）
    expect(screen.getByTestId('chat-pending-images').querySelector('img')).toBeInTheDocument();
    await user.click(screen.getByTestId('chat-pending-remove-0'));
    // 占位格行常驻：移除最后一张缩略图后容器仍在、缩略图格归零（UI 改相册添加格形态）
    await waitFor(() => expect(screen.getByTestId('chat-pending-images').querySelectorAll('.img-tile')).toHaveLength(0));
    expect(URL.revokeObjectURL).toHaveBeenCalled();
  });

  it('带图发送 → POST /messages 携带 image_ids；气泡缩略图（本地预览种子接管），点击入灯箱（Escape 关闭）', async () => {
    const user = userEvent.setup();
    const state = { messages: [] as ChatMessage[] };
    const { calls } = (() => {
      const r = { calls: [] as Array<{ method: string; path: string; body: unknown }> };
      const handler = imageRoutes(state); // 单次构造：上传 id 计数跨请求连续
      fakeApi((call) => {
        r.calls.push(call as never);
        return handler(call as never);
      });
      render(<AgentChatPanel session={session()} pollIntervalMs={10} onClose={() => undefined} />);
      return r;
    })();
    await user.upload(screen.getByTestId('chat-image-input'), [pngFile('a.png'), pngFile('b.png', 8)]);
    await waitFor(() => expect(screen.getByTestId('chat-pending-remove-1')).toBeInTheDocument());
    await user.type(screen.getByTestId('chat-input'), '照这个布局');
    await user.click(screen.getByTestId('chat-send'));
    await waitFor(() => {
      const post = calls.find((c) => c.method === 'POST' && c.path === '/api/chat/sessions/1/messages');
      expect(post?.body).toEqual({ content: '照这个布局', image_ids: [201, 202] });
    });
    // 发送后待发送队列清空，气泡缩略图上屏（fetch blob → objectURL）
    await waitFor(() => expect(screen.getByTestId('chat-thumb-201')).toBeInTheDocument());
    expect(screen.getByTestId('chat-thumb-202')).toBeInTheDocument();
    // 占位格行常驻：发送后队列清空 = 缩略图格归零（容器仍在）
    await waitFor(() => expect(screen.getByTestId('chat-pending-images').querySelectorAll('.img-tile')).toHaveLength(0));
    await user.click(screen.getByTestId('chat-thumb-201'));
    expect(screen.getByTestId('chat-image-lightbox')).toBeInTheDocument();
    expect(screen.getByTestId('chat-image-lightbox-counter')).toHaveTextContent('1 / 2');
    await user.click(screen.getByTestId('chat-image-lightbox-next'));
    expect(screen.getByTestId('chat-image-lightbox-counter')).toHaveTextContent('2 / 2');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByTestId('chat-image-lightbox')).toBeNull());
  });

  it('纯图消息（content 空 + 有图）→ 发送按钮可用；文本空且无图 → 禁用', async () => {
    const user = userEvent.setup();
    const state = { messages: [] as ChatMessage[] };
    fakeApi((call) => imageRoutes(state)(call as never));
    render(<AgentChatPanel session={session()} pollIntervalMs={10} onClose={() => undefined} />);
    expect(screen.getByTestId('chat-send')).toBeDisabled();
    await user.upload(screen.getByTestId('chat-image-input'), pngFile());
    await waitFor(() => expect(screen.getByTestId('chat-send')).toBeEnabled());
  });

  it('缩略图 404（建任务转存后 uploads 删除的历史消息）→ 文件名占位，不渲染 img 不报错', async () => {
    // 历史消息（他端转存后 uploads 行已删）经轮询到达：附件拉取 404 → 占位回落
    const state = {
      messages: [msg({ id: 1, role: 'user', content: '', attachments: [{ id: 301, filename: 'gone.png', mime_type: 'image/png', size: 5 }] })],
    };
    const route = imageRoutes(state, { blob404: true });
    const { calls } = fakeApi(route);
    const { unmount } = render(<AgentChatPanel session={session()} pollIntervalMs={10} onClose={() => undefined} />);
    await waitFor(() => expect(screen.getByTestId('chat-thumb-gone-301')).toBeInTheDocument());
    expect(screen.getByTestId('chat-thumb-gone-301')).toHaveTextContent('gone.png');
    expect(screen.queryByTestId('chat-thumb-301')).toBeNull();
    expect(screen.queryByTestId('chat-send-error')).toBeNull(); // 静默回落，不打扰
    // T-128：失效 id 全生命周期只 404 一次——重挂载（attFetchRef 已随实例销毁）后零重复请求
    expect(calls.filter((c) => c.method === 'GET' && c.path === '/api/uploads/301')).toHaveLength(1);
    unmount();
    const second = fakeApi(route);
    render(<AgentChatPanel session={session()} pollIntervalMs={10} onClose={() => undefined} />);
    await waitFor(() => expect(screen.getByTestId('chat-thumb-gone-301')).toBeInTheDocument());
    await new Promise((r) => setTimeout(r, 40)); // 数个轮询周期，确认无补发
    expect(second.calls.filter((c) => c.method === 'GET' && c.path === '/api/uploads/301')).toHaveLength(0);
  });

  it('成功图片重挂载 → blob 缓存复用 objectURL，零重复下载（T-128）', async () => {
    // 历史消息附件首次拉取成功入 blob 缓存；面板重挂载后直接复用，不发下载请求
    const state = {
      messages: [msg({ id: 1, role: 'user', content: '', attachments: [{ id: 302, filename: 'ok.png', mime_type: 'image/png', size: 5 }] })],
    };
    const route = imageRoutes(state);
    const { calls } = fakeApi(route);
    const { unmount } = render(<AgentChatPanel session={session()} pollIntervalMs={10} onClose={() => undefined} />);
    await waitFor(() => expect(screen.getByTestId('chat-thumb-302')).toBeInTheDocument());
    expect(calls.filter((c) => c.method === 'GET' && c.path === '/api/uploads/302')).toHaveLength(1);
    unmount();
    const second = fakeApi(route);
    render(<AgentChatPanel session={session()} pollIntervalMs={10} onClose={() => undefined} />);
    await waitFor(() => expect(screen.getByTestId('chat-thumb-302')).toBeInTheDocument());
    await new Promise((r) => setTimeout(r, 40)); // 数个轮询周期，确认无补发
    expect(second.calls.filter((c) => c.method === 'GET' && c.path === '/api/uploads/302')).toHaveLength(0);
  });

  it('上传失败（413 size_exceeded）→ 中文指引；选图按钮在上传中被禁用', async () => {
    const user = userEvent.setup();
    const state = { messages: [] as ChatMessage[] };
    const handler = imageRoutes(state, { uploadStatus: 413 });
    fakeApi((call) => handler(call as never));
    render(<AgentChatPanel session={session()} pollIntervalMs={10} onClose={() => undefined} />);
    await user.upload(screen.getByTestId('chat-image-input'), pngFile());
    await waitFor(() => expect(screen.getByTestId('chat-send-error')).toHaveTextContent('图片超过大小上限'));
    expect(screen.getByTestId('chat-image-pick')).toBeEnabled(); // 上传结束恢复
  });

  it('单张 >5MB → 客户端拦截（image_too_large），不发上传请求', async () => {
    const user = userEvent.setup();
    const state = { messages: [] as ChatMessage[] };
    const handler = imageRoutes(state);
    const { calls } = (() => {
      const r = { calls: [] as Array<{ method: string; path: string }> };
      fakeApi((call) => {
        r.calls.push(call as never);
        return handler(call as never);
      });
      render(<AgentChatPanel session={session()} pollIntervalMs={10} onClose={() => undefined} />);
      return r;
    })();
    const big = new File([new Uint8Array(5 * 1024 * 1024 + 1)], 'big.png', { type: 'image/png' });
    await user.upload(screen.getByTestId('chat-image-input'), big);
    await waitFor(() => expect(screen.getByTestId('chat-send-error')).toHaveTextContent('不能超过 5MB'));
    expect(calls.filter((c) => c.path === '/api/uploads')).toHaveLength(0);
    expect(screen.getByTestId('chat-pending-images').querySelectorAll('.img-tile')).toHaveLength(0);
  });

  it('每条 ≤3 张：一次选 4 张 → 仅前 3 张入队 + image_cap 提示；满 3 张后选图按钮禁用', async () => {
    const user = userEvent.setup();
    const state = { messages: [] as ChatMessage[] };
    const handler = imageRoutes(state);
    fakeApi((call) => handler(call as never));
    render(<AgentChatPanel session={session()} pollIntervalMs={10} onClose={() => undefined} />);
    await user.upload(screen.getByTestId('chat-image-input'), [
      pngFile('1.png', 4),
      pngFile('2.png', 4),
      pngFile('3.png', 4),
      pngFile('4.png', 4),
    ]);
    await waitFor(() => expect(screen.getByTestId('chat-pending-remove-2')).toBeInTheDocument());
    await waitFor(() => expect(screen.getByTestId('chat-send-error')).toHaveTextContent('最多 3 张'));
    expect(screen.queryByTestId('chat-pending-remove-3')).toBeNull();
    expect(screen.getByTestId('chat-image-pick')).toBeDisabled(); // 满上限
  });
});

/** 构造带图片文件的 paste 事件（jsdom 无完整 DataTransfer：clipboardData 以属性注入） */
function pasteData(target: HTMLElement, items: Array<{ kind: string; type: string; file?: File }>): Event {
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', {
    value: {
      items: items.map((it) => ({ kind: it.kind, type: it.type, getAsFile: () => it.file ?? null })),
    },
  });
  target.dispatchEvent(event);
  return event;
}

describe('AgentChatPanel Ctrl+V 粘贴图片', () => {
  it('输入框粘贴截图 → 拦截默认粘贴 + POST /api/uploads 预上传 → 待发送缩略图入队（随消息发送）', async () => {
    const user = userEvent.setup();
    const state = { messages: [] as ChatMessage[] };
    const calls: Array<{ method: string; path: string; body: unknown }> = [];
    const handler = imageRoutes(state);
    fakeApi((call) => {
      calls.push(call as never);
      return handler(call as never);
    });
    render(<AgentChatPanel session={session()} pollIntervalMs={10} onClose={() => undefined} />);
    const file = pngFile('shot.png', 6);
    const event = pasteData(screen.getByTestId('chat-input'), [{ kind: 'file', type: 'image/png', file }]);
    expect(event.defaultPrevented).toBe(true); // 不把占位文本插进输入框
    await waitFor(() => expect(calls.filter((c) => c.method === 'POST' && c.path === '/api/uploads')).toHaveLength(1));
    await waitFor(() => expect(screen.getByTestId('chat-pending-images')).toBeInTheDocument());
    // 粘贴入队的图随下一条消息发出（image_ids）
    await user.type(screen.getByTestId('chat-input'), '按这张截图改');
    await user.click(screen.getByTestId('chat-send'));
    await waitFor(() => {
      const post = calls.find((c) => c.method === 'POST' && c.path === '/api/chat/sessions/1/messages');
      expect(post?.body).toEqual({ content: '按这张截图改', image_ids: [201] });
    });
  });

  it('粘贴纯文本 → 放行默认行为，不触发上传', async () => {
    const state = { messages: [] as ChatMessage[] };
    const calls: Array<{ method: string; path: string }> = [];
    const handler = imageRoutes(state);
    fakeApi((call) => {
      calls.push(call as never);
      return handler(call as never);
    });
    render(<AgentChatPanel session={session()} pollIntervalMs={10} onClose={() => undefined} />);
    const event = pasteData(screen.getByTestId('chat-input'), [{ kind: 'string', type: 'text/plain' }]);
    expect(event.defaultPrevented).toBe(false);
    await new Promise((r) => setTimeout(r, 30));
    expect(calls.filter((c) => c.path === '/api/uploads')).toHaveLength(0);
    expect(screen.getByTestId('chat-pending-images').querySelectorAll('.img-tile')).toHaveLength(0);
  });

  it('粘贴超限大图 → 客户端拦截（image_too_large），不发上传请求', async () => {
    const state = { messages: [] as ChatMessage[] };
    const calls: Array<{ method: string; path: string }> = [];
    const handler = imageRoutes(state);
    fakeApi((call) => {
      calls.push(call as never);
      return handler(call as never);
    });
    render(<AgentChatPanel session={session()} pollIntervalMs={10} onClose={() => undefined} />);
    const big = new File([new Uint8Array(5 * 1024 * 1024 + 1)], 'big.png', { type: 'image/png' });
    pasteData(screen.getByTestId('chat-input'), [{ kind: 'file', type: 'image/png', file: big }]);
    await waitFor(() => expect(screen.getByTestId('chat-send-error')).toHaveTextContent('不能超过 5MB'));
    expect(calls.filter((c) => c.path === '/api/uploads')).toHaveLength(0);
  });
});

/* ---------- 任务进度卡片（T-γ kind=task_progress：时间线交织 + 里程碑徽章 + 任务链接） ---------- */

describe('AgentChatPanel 任务进度卡片（T-γ）', () => {
  it('渲染进度卡片：里程碑徽章 + 一句话进展；与对话消息按时间交织', async () => {
    const state = {
      messages: [
        msg({ id: 1, role: 'user', content: '需求沟通消息' }),
        msg({ id: 2, kind: 'task_progress', role: 'system', content: '开始执行任务', milestone: 'started' }),
        msg({ id: 3, kind: 'task_progress', role: 'system', content: '探索完成：已定位相关文件', milestone: null }),
        msg({ id: 4, kind: 'task_progress', role: 'system', content: '全部测试通过', milestone: 'complete' }),
        msg({ id: 5, role: 'agent', content: 'Agent 回复在最后' }),
      ],
    };
    renderPanel({}, state);
    // 徽章标签（shared CHAT_MILESTONES 对齐的中文标签）
    expect(await screen.findByTestId('chat-progress-2')).toHaveTextContent('开始执行');
    expect(screen.getByTestId('chat-progress-3')).toHaveTextContent('探索完成：已定位相关文件');
    expect(screen.getByTestId('chat-progress-3')).toHaveTextContent('进度'); // 无里程碑 → 通用徽章
    expect(screen.getByTestId('chat-progress-4')).toHaveTextContent('完成');
    // data-milestone 供测试定位
    expect(screen.getByTestId('chat-progress-2')).toHaveAttribute('data-milestone', 'started');
    // 与对话气泡交织（DOM 顺序 = 消息 id 顺序：进度卡夹在用户与 Agent 气泡之间）
    const seq = Array.from(screen.getByTestId('chat-messages').children).map((el) => el.getAttribute('data-testid') ?? '');
    expect(seq).toEqual(['chat-msg-user', 'chat-progress-2', 'chat-progress-3', 'chat-progress-4', 'chat-msg-agent']);
    expect(screen.getByTestId('chat-msg-agent')).toHaveTextContent('Agent 回复在最后');
  });

  it('T-127 链接按行归属渲染：task_public_id 优先；旧行回退 content 解析；无归属不可解析 → 无链接（不再挂会话当前绑定）', async () => {
    const state = {
      sess: session({ task: { public_id: 'T-99', status: 'running' } }),
      messages: [
        // 新行（hub 落库列透出归属编号）
        msg({ id: 2, kind: 'task_progress', role: 'system', content: '测试通过：全绿', milestone: null, task_public_id: 'T-75' }),
        // 历史旧行：content「任务 T-x」前缀（开始/取消模板）
        msg({ id: 3, kind: 'task_progress', role: 'system', content: '任务 T-8 开始执行', milestone: 'started' }),
        // 历史旧行：complete/failed 收尾模板 → content 首个 T- 编号（收尾摘要惯例首提归属任务）
        msg({ id: 4, kind: 'task_progress', role: 'system', content: '任务完成：我来处理 T-9 收尾', milestone: 'complete' }),
        // 无归属且不可解析（agent 自由文本旧行）→ 宁缺省不误挂当前绑定
        msg({ id: 5, kind: 'task_progress', role: 'system', content: '探索完成：已定位相关文件', milestone: null }),
      ],
    };
    renderPanel({}, state);
    expect(await screen.findByTestId('chat-progress-task-2')).toHaveAttribute('href', '#/task/T-75');
    expect(screen.getByTestId('chat-progress-task-3')).toHaveAttribute('href', '#/task/T-8');
    expect(screen.getByTestId('chat-progress-task-4')).toHaveAttribute('href', '#/task/T-9');
    expect(screen.queryByTestId('chat-progress-task-5')).toBeNull();
    // 根因回归防护：历史行不再被统一挂会话当前绑定任务编号
    expect(screen.queryByTitle('查看归属任务 T-99')).toBeNull();
  });

  it('进度行不构成 pending 回合：不出现思考态、发送不禁用（纯下行不占 busy）', async () => {
    const state = {
      messages: [
        msg({ id: 1, role: 'user', content: 'q' }),
        msg({ id: 2, kind: 'task_progress', role: 'system', content: '实现完成：改动落盘', milestone: null }),
      ],
    };
    renderPanel({}, state);
    await screen.findByTestId('chat-progress-2');
    expect(screen.queryByTestId('chat-pending')).toBeNull(); // 进度不是回合
    const user = userEvent.setup();
    await user.type(screen.getByTestId('chat-input'), '补充');
    expect(screen.getByTestId('chat-send')).toBeEnabled(); // busy 判定不受影响
  });
});

/* ---------- 执行中指令注入（T-δ：判定卡片人工确认 + 生命周期徽章） ---------- */

describe('AgentChatPanel 指令注入（T-δ）', () => {
  /** 注入确认路由：POST /api/chat/sessions/1/messages/:id/inject → 前进 state 中对应行
   *  （inject → queued / ignore → ignored），返回更新后行（面板本地先行替换） */
  const renderInjectPanel = (state: { messages: ChatMessage[]; sess?: ChatSession }) => {
    const { calls } = fakeApi((call) => {
      if (call.method === 'GET' && call.path === '/api/chat/sessions/1') {
        return { status: 200, body: { session: state.sess ?? session(), messages: state.messages, last_id: state.messages.at(-1)?.id ?? null } };
      }
      const inject = /^\/api\/chat\/sessions\/1\/messages\/(\d+)\/inject$/.exec(call.path);
      if (call.method === 'POST' && inject) {
        const id = Number(inject[1]);
        const next = String((call.body as { action?: string }).action) === 'ignore' ? 'ignored' : 'queued';
        const updated = { ...(state.messages.find((m) => m.id === id) ?? {}), inject_state: next } as ChatMessage;
        state.messages = state.messages.map((m) => (m.id === id ? updated : m));
        return { status: 200, body: { message: updated } };
      }
      return { status: 404, body: { error: 'not_found' } };
    });
    const view = render(<AgentChatPanel session={state.sess ?? session()} pollIntervalMs={10} onClose={() => undefined} />);
    return { calls, unmount: view.unmount };
  };

  /** confirm 态用户行（T-δ 判定产物：意图分类 + 依据 + 建议） */
  const verdictMsg = (id: number, over: Partial<ChatMessage> = {}): ChatMessage =>
    msg({
      id,
      role: 'user',
      content: '补充：报表加 CSV 导出',
      inject_state: 'confirm',
      verdict: { verdict: 'task_instruction', reason: '与任务的导出功能直接相关', suggestion: '建议注入任务线程（执行中生效）' },
      ...over,
    });

  it('confirm 态 → 判定卡片：意图分类标签 + 依据 + 建议 + 注入/忽略按钮', async () => {
    renderInjectPanel({ messages: [verdictMsg(5)] });
    const card = await screen.findByTestId('chat-inject-card-5');
    expect(card).toHaveTextContent('任务相关指令');
    expect(card).toHaveTextContent('与任务的导出功能直接相关');
    expect(card).toHaveTextContent('建议注入任务线程');
    expect(screen.getByTestId('chat-inject-confirm-5')).toHaveTextContent('注入任务');
    expect(screen.getByTestId('chat-inject-ignore-5')).toHaveTextContent('忽略');
  });

  it('点「注入任务」→ POST inject（action=inject）→ 徽章收敛「待注入」（卡片随状态前进消失）', async () => {
    const user = userEvent.setup();
    const state = { messages: [verdictMsg(5)] };
    const { calls } = renderInjectPanel(state);
    await user.click(await screen.findByTestId('chat-inject-confirm-5'));
    const post = calls.find((c) => c.method === 'POST' && c.path === '/api/chat/sessions/1/messages/5/inject');
    expect(post?.body).toEqual({ action: 'inject' });
    await waitFor(() => expect(screen.getByTestId('chat-inject-status-5')).toHaveTextContent('待注入'));
    expect(screen.queryByTestId('chat-inject-card-5')).toBeNull();
  });

  it('点「忽略」→ action=ignore → 「已忽略」（消息仅留会话，不进任务）', async () => {
    const user = userEvent.setup();
    const state = { messages: [verdictMsg(6)] };
    const { calls } = renderInjectPanel(state);
    await user.click(await screen.findByTestId('chat-inject-ignore-6'));
    const post = calls.find((c) => c.method === 'POST' && c.path === '/api/chat/sessions/1/messages/6/inject');
    expect(post?.body).toEqual({ action: 'ignore' });
    await waitFor(() => expect(screen.getByTestId('chat-inject-status-6')).toHaveTextContent('已忽略'));
  });

  it('judging/queued/injected/dropped → 状态徽章行（无确认按钮）', async () => {
    renderInjectPanel({
      messages: [
        msg({ id: 1, role: 'user', content: '判定中的消息', inject_state: 'judging' }),
        msg({ id: 2, role: 'user', content: '排队中的消息', inject_state: 'queued' }),
        msg({ id: 3, role: 'user', content: '已注入的消息', inject_state: 'injected' }),
        msg({ id: 4, role: 'user', content: '已作废的消息', inject_state: 'dropped' }),
      ],
    });
    await screen.findByTestId('chat-inject-status-1');
    expect(screen.getByTestId('chat-inject-status-1')).toHaveTextContent('判定中');
    expect(screen.getByTestId('chat-inject-status-2')).toHaveTextContent('待注入');
    expect(screen.getByTestId('chat-inject-status-3')).toHaveTextContent('已注入');
    expect(screen.getByTestId('chat-inject-status-4')).toHaveTextContent('已作废');
    expect(screen.queryByTestId('chat-inject-confirm-2')).toBeNull(); // 非 confirm 态无按钮
  });

  it('确认失败（429 inject_cap）→ 卡内错误行人话文案；卡片保留（生效后可重试或忽略）', async () => {
    const user = userEvent.setup();
    const state = { messages: [verdictMsg(7)] };
    fakeApi((call) => {
      if (call.method === 'GET' && call.path === '/api/chat/sessions/1') {
        return { status: 200, body: { session: session(), messages: state.messages, last_id: null } };
      }
      if (call.method === 'POST' && call.path === '/api/chat/sessions/1/messages/7/inject') {
        return { status: 429, body: { error: 'inject_cap' } };
      }
      return { status: 404, body: { error: 'not_found' } };
    });
    render(<AgentChatPanel session={session()} pollIntervalMs={10} onClose={() => undefined} />);
    await user.click(await screen.findByTestId('chat-inject-confirm-7'));
    await waitFor(() => expect(screen.getByTestId('chat-inject-error-7')).toHaveTextContent('待注入指令已达上限'));
    expect(screen.getByTestId('chat-inject-card-7')).toBeInTheDocument(); // 未离开 confirm 态
  });

  it('旧 hub 无 inject_state 字段 → 无卡片无徽章（前向兼容零影响）', async () => {
    renderInjectPanel({ messages: [msg({ id: 9, role: 'user', content: '普通消息行' })] });
    await screen.findByTestId('chat-msg-user');
    expect(screen.queryByTestId('chat-inject-card-9')).toBeNull();
    expect(screen.queryByTestId('chat-inject-status-9')).toBeNull();
  });
});

describe('AgentChatPanel × 任务创建信息卡时间线落位（T-104）', () => {
  const SUMMARY_1 = { title: '导出 CSV 报表', description: '- 目标：一键导出\n- 范围：任务列表' };
  const SUMMARY_2 = { title: '接续：报表二期', description: '二期描述' };
  const reqMsg = (id: number, over: Partial<ChatMessage> = {}): ChatMessage =>
    msg({ id, role: 'system', kind: 'summarize_request', content: '', status: 'replied', ...over });
  const sumMsg = (id: number, summary: { title: string; description: string }): ChatMessage =>
    msg({ id, role: 'system', kind: 'summary', content: JSON.stringify(summary), status: 'replied' });
  /** 流内唯一 testid 顺序（提示/卡片/进度卡）——时间线落位断言用 */
  const visibleOrder = (): string[] =>
    [...document.querySelectorAll('[data-testid="chat-messages"] > *')]
      .map((el) => el.getAttribute('data-testid') ?? '')
      .filter((id) => id.startsWith('chat-summary') || id.startsWith('chat-progress'));
  const cardCount = (): number => document.querySelectorAll('[data-testid^="chat-summary-card-"]').length;

  it('无总结流（仅对话消息）→ 零总结渲染', async () => {
    renderPanel({}, { messages: [msg({ id: 1, role: 'user', content: '想要导出功能' })] });
    await screen.findByTestId('chat-msg-user');
    expect(screen.queryByTestId('chat-summary-running')).toBeNull();
    expect(screen.queryByTestId('chat-summary-done')).toBeNull();
    expect(screen.queryByTestId('chat-summary-error')).toBeNull();
    expect(cardCount()).toBe(0);
  });

  it('running：当前流请求行 pending → 生成中提示落请求行位置；无卡片', async () => {
    renderPanel({ summarizeFromId: 90 }, { messages: [msg({ id: 1, role: 'user', content: 'q' }), reqMsg(90, { status: 'pending' })] });
    await waitFor(() => expect(screen.getByTestId('chat-summary-running')).toHaveTextContent('正在总结对话，生成任务创建信息'));
    expect(cardCount()).toBe(0);
    expect(screen.queryByTestId('chat-summary-done')).toBeNull();
  });

  it('running 间隙：summarizeFromId 已设但请求行尚未轮询到达 → 提示落流尾', async () => {
    renderPanel({ summarizeFromId: 90 }, { messages: [msg({ id: 1, role: 'user', content: 'q' })] });
    await waitFor(() => expect(screen.getByTestId('chat-summary-running')).toBeInTheDocument());
    const kids = [...document.querySelectorAll('[data-testid="chat-messages"] > *')].map((el) => el.getAttribute('data-testid'));
    expect(kids[kids.length - 1]).toBe('chat-summary-running');
  });

  it('done：提示 + 卡片落摘要记录位置，执行反馈落在卡下方（时序修复核心）', async () => {
    renderPanel(
      {},
      {
        messages: [
          msg({ id: 1, role: 'agent', content: '方案定稿' }),
          reqMsg(2),
          sumMsg(3, SUMMARY_1),
          msg({ id: 4, kind: 'task_progress', role: 'system', content: '开始执行', milestone: 'started' }),
        ],
      },
    );
    await waitFor(() => expect(screen.getByTestId('chat-summary-done')).toBeInTheDocument());
    expect(screen.getByTestId('chat-summary-title-3')).toHaveTextContent('导出 CSV 报表');
    expect(screen.getByTestId('chat-summary-desc-3').querySelectorAll('li')).toHaveLength(2);
    // 时间线落位：提示恰在卡上方、卡的执行反馈落在卡下方（现状反馈浮卡上方即错误）
    expect(visibleOrder()).toEqual(['chat-summary-done', 'chat-summary-card-3', 'chat-progress-4']);
  });

  it('多卡共存不覆盖：两条摘要记录按时间序各落其位，旧卡只读可复制、仅最新卡带重新生成', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    renderPanel(
      { onRegenerateSummary: vi.fn() },
      {
        messages: [
          reqMsg(1),
          sumMsg(2, SUMMARY_1),
          msg({ id: 3, kind: 'task_progress', role: 'system', content: '已完成', milestone: 'complete' }),
          reqMsg(4),
          sumMsg(5, SUMMARY_2),
          msg({ id: 6, kind: 'task_progress', role: 'system', content: '开始执行', milestone: 'started' }),
        ],
      },
    );
    await waitFor(() => expect(screen.getByTestId('chat-summary-card-2')).toBeInTheDocument());
    // 两卡按时间序共存不覆盖；提示单条落最新卡上方；执行反馈各归其位
    expect(visibleOrder()).toEqual([
      'chat-summary-card-2',
      'chat-progress-3',
      'chat-summary-done',
      'chat-summary-card-5',
      'chat-progress-6',
    ]);
    expect(screen.getByTestId('chat-summary-title-2')).toHaveTextContent(SUMMARY_1.title);
    expect(screen.getByTestId('chat-summary-title-5')).toHaveTextContent(SUMMARY_2.title);
    // 旧卡只读：复制可用；重新生成入口唯一且属最新卡
    await user.click(screen.getByTestId('chat-summary-copy-2'));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(`${SUMMARY_1.title}\n\n${SUMMARY_1.description}`));
    expect(screen.getAllByTestId('chat-summary-regen')).toHaveLength(1);
    expect(screen.getByTestId('chat-summary-card-5').querySelector('[data-testid="chat-summary-regen"]')).not.toBeNull();
    expect(screen.getByTestId('chat-summary-card-2').querySelector('[data-testid="chat-summary-regen"]')).toBeNull();
  });

  it('复制失败（clipboard API 拒绝）→ 按钮反馈「复制失败」', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn(async () => {
      throw new Error('denied');
    });
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    renderPanel({}, { messages: [reqMsg(1), sumMsg(2, SUMMARY_1)] });
    await user.click(await screen.findByTestId('chat-summary-copy-2'));
    await waitFor(() => expect(screen.getByTestId('chat-summary-copy-2')).toHaveTextContent('复制失败'));
  });

  it('重新生成回调：最新卡按钮点击回调父层；无回调（会话中心只读形态）不渲染按钮', async () => {
    const user = userEvent.setup();
    const onRegenerateSummary = vi.fn();
    const { unmount } = renderPanel({ onRegenerateSummary }, { messages: [reqMsg(1), sumMsg(2, SUMMARY_1)] });
    await user.click(await screen.findByTestId('chat-summary-regen'));
    expect(onRegenerateSummary).toHaveBeenCalledOnce();
    unmount();
    // 无回调（会话中心）：卡片照常渲染，按钮缺席（只读）
    renderPanel({}, { messages: [reqMsg(1), sumMsg(2, SUMMARY_1)] });
    await screen.findByTestId('chat-summary-card-2');
    expect(screen.queryByTestId('chat-summary-regen')).toBeNull();
  });

  it('失败态：最新请求行 failed → 错误提示（role=alert）落请求行位置 + 重试入口；旧卡保留有迹可循', async () => {
    const user = userEvent.setup();
    const onRegenerateSummary = vi.fn();
    renderPanel(
      { onRegenerateSummary },
      { messages: [reqMsg(1), sumMsg(2, SUMMARY_1), reqMsg(3, { status: 'failed', error: 'parse_failed' })] },
    );
    const hint = await screen.findByTestId('chat-summary-error');
    expect(hint).toHaveAttribute('role', 'alert');
    expect(screen.getByTestId('chat-summary-card-2')).toBeInTheDocument();
    expect(visibleOrder()).toEqual(['chat-summary-card-2', 'chat-summary-error']);
    await user.click(screen.getByTestId('chat-summary-retry'));
    expect(onRegenerateSummary).toHaveBeenCalledOnce();
  });

  it('失败无回调 → 仅错误文案（无重试按钮）', async () => {
    renderPanel({}, { messages: [reqMsg(1, { status: 'failed', error: 'timeout' })] });
    await screen.findByTestId('chat-summary-error');
    expect(screen.queryByTestId('chat-summary-retry')).toBeNull();
  });

  it('摘要行 content 不可解析（脏行防御）→ 零渲染（无卡无提示）', async () => {
    renderPanel({}, { messages: [msg({ id: 1, kind: 'summary', role: 'system', content: '不是 JSON' })] });
    await screen.findByTestId('chat-panel');
    await waitFor(() => expect(document.querySelector('[data-testid="chat-messages"]')).not.toBeNull());
    expect(cardCount()).toBe(0);
    expect(screen.queryByTestId('chat-summary-done')).toBeNull();
    expect(screen.queryByTestId('chat-summary-running')).toBeNull();
    expect(screen.queryByTestId('chat-summary-error')).toBeNull();
  });
});

/* ---------- 发送在途图片队列精准清队（T-84 共用 hook useChatImages 行为回归） ---------- */

describe('AgentChatPanel 发送在途与图片队列（useChatImages）', () => {
  it('发送在途时粘贴新图 → 实发图精准出队、新图保留队列不吞；再发送携带新图', async () => {
    const user = userEvent.setup();
    const messages: ChatMessage[] = [];
    const sentBodies: Array<{ content?: string; image_ids?: number[] }> = [];
    let releaseSend!: () => void;
    const sendGate = new Promise<void>((resolve) => {
      releaseSend = resolve;
    });
    let nextUploadId = 200;
    fakeApi((call) => {
      if (call.method === 'GET' && call.path === '/api/chat/sessions/1') {
        return { status: 200, body: { session: session(), messages, last_id: messages.at(-1)?.id ?? null } };
      }
      if (call.method === 'POST' && call.path === '/api/uploads') {
        nextUploadId += 1;
        return { status: 201, body: { upload: { id: nextUploadId, filename: 'shot.png', mime_type: 'image/png', size: 12 }, duplicate: false } };
      }
      if (call.method === 'POST' && call.path === '/api/chat/sessions/1/messages') {
        // 门闩：第一发送 hold 在途，模拟慢网络
        return (async () => {
          await sendGate;
          const body = call.body as { content?: string; image_ids?: number[] };
          sentBodies.push(body);
          const m = msg({
            id: messages.length + 100,
            role: 'user',
            content: String(body.content ?? ''),
            status: 'replied',
            attachments: (body.image_ids ?? []).map((id) => ({ id, filename: `img${id}.png`, mime_type: 'image/png', size: 12 })),
          });
          messages.push(m);
          return { status: 201, body: { message: m } };
        })();
      }
      return { status: 404, body: { error: 'not_found' } };
    });
    render(<AgentChatPanel session={session()} pollIntervalMs={10} />);

    await user.upload(screen.getByTestId('chat-image-input'), pngFile('a.png'));
    await waitFor(() => expect(screen.getByTestId('chat-pending-remove-0')).toBeInTheDocument());
    await user.type(screen.getByTestId('chat-input'), '第一条');
    await user.click(screen.getByTestId('chat-send'));

    // 发送在途（gate 未放行）→ 粘贴新图照常入队
    pasteData(screen.getByTestId('chat-input'), [{ kind: 'file', type: 'image/png', file: pngFile('late.png', 6) }]);
    await waitFor(() => expect(screen.getByTestId('chat-pending-remove-1')).toBeInTheDocument());

    releaseSend();
    // 第一条完成：仅实发图 201 出队（缩略图上屏），粘贴图 202 保留队列（不吞不丢）
    await waitFor(() => expect(screen.getByTestId('chat-thumb-201')).toBeInTheDocument());
    expect(sentBodies[0]).toEqual({ content: '第一条', image_ids: [201] });
    await waitFor(() => expect(screen.getByTestId('chat-pending-images').querySelectorAll('.img-tile')).toHaveLength(1));
    expect(screen.getByTestId('chat-pending-remove-0')).toBeInTheDocument(); // 202 仍在队首

    // 再发送：第二条携带粘贴图 202
    await user.type(screen.getByTestId('chat-input'), '第二条');
    await user.click(screen.getByTestId('chat-send'));
    await waitFor(() => expect(sentBodies[1]).toEqual({ content: '第二条', image_ids: [202] }));
    await waitFor(() => expect(screen.getByTestId('chat-pending-images').querySelectorAll('.img-tile')).toHaveLength(0));
  });

  it('复活态首条发送成功 → 实发图出队（同实例转绑定态，防下一条重复携带）；失败保留可重试', async () => {
    const user = userEvent.setup();
    const converted = session({ status: 'converted' });
    let nextUploadId = 300;
    fakeApi((call) => {
      if (call.method === 'GET' && call.path === '/api/chat/sessions/1') {
        return { status: 200, body: { session: converted, messages: [], last_id: null } };
      }
      if (call.method === 'POST' && call.path === '/api/uploads') {
        nextUploadId += 1;
        return { status: 201, body: { upload: { id: nextUploadId, filename: 'shot.png', mime_type: 'image/png', size: 12 }, duplicate: false } };
      }
      return { status: 404, body: { error: 'not_found' } };
    });
    const onFirstSend = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('boom'));
    const { unmount } = render(
      <AgentChatPanel session={converted} reviveOnFirstSend onFirstSend={onFirstSend} pollIntervalMs={10} />,
    );

    await user.upload(screen.getByTestId('chat-image-input'), pngFile('r.png'));
    await waitFor(() => expect(screen.getByTestId('chat-pending-remove-0')).toBeInTheDocument());
    await user.type(screen.getByTestId('chat-input'), '复活首条');
    await user.click(screen.getByTestId('chat-send'));
    await waitFor(() => expect(onFirstSend).toHaveBeenCalledWith('复活首条', [301]));
    // 成功 → 实发图出队（缩略图格归零），下一条回复不会重复携带同批图
    await waitFor(() => expect(screen.getByTestId('chat-pending-images').querySelectorAll('.img-tile')).toHaveLength(0));

    // 失败 → 输入回填 + 错误指引；新选图可重试（队列未误清）
    unmount();
    const onFirstSend2 = vi.fn().mockRejectedValueOnce(new Error('boom'));
    let nextUploadId2 = 400;
    fakeApi((call) => {
      if (call.method === 'GET' && call.path === '/api/chat/sessions/1') {
        return { status: 200, body: { session: converted, messages: [], last_id: null } };
      }
      if (call.method === 'POST' && call.path === '/api/uploads') {
        nextUploadId2 += 1;
        return { status: 201, body: { upload: { id: nextUploadId2, filename: 'shot.png', mime_type: 'image/png', size: 12 }, duplicate: false } };
      }
      return { status: 404, body: { error: 'not_found' } };
    });
    render(<AgentChatPanel session={converted} reviveOnFirstSend onFirstSend={onFirstSend2} pollIntervalMs={10} />);
    await user.upload(screen.getByTestId('chat-image-input'), pngFile('r2.png'));
    await waitFor(() => expect(screen.getByTestId('chat-pending-remove-0')).toBeInTheDocument());
    await user.type(screen.getByTestId('chat-input'), '重试首条');
    await user.click(screen.getByTestId('chat-send'));
    await waitFor(() => expect(screen.getByTestId('chat-send-error')).toBeInTheDocument());
    expect(screen.getByTestId('chat-pending-images').querySelectorAll('.img-tile')).toHaveLength(1); // 队列保留
    expect(screen.getByTestId('chat-input')).toHaveValue('重试首条');
  });
});

describe('AgentChatPanel 待发送图片灯箱（T-87）', () => {
  /** 两图入队基线：独立 imageRoutes 实例单次构造（上传 id 201/202 连续计数，防去重吞图） */
  async function queueTwoImages(): Promise<UserEvent> {
    const user = userEvent.setup();
    const state = { messages: [] as ChatMessage[] };
    const handler = imageRoutes(state);
    fakeApi((call) => handler(call as never));
    render(<AgentChatPanel session={session()} pollIntervalMs={10} onClose={() => undefined} />);
    await user.upload(screen.getByTestId('chat-image-input'), [pngFile('a.png'), pngFile('b.png', 8)]);
    await waitFor(() => expect(screen.getByTestId('chat-pending-remove-1')).toBeInTheDocument());
    return user;
  }

  /** 单图序列断言（ImageLightbox 单图不渲染 counter/翻页箭头）：灯箱开着且当前图在展示 */
  function expectSingleImageLightbox(): void {
    expect(screen.getByTestId('chat-pending-lightbox')).toBeInTheDocument();
    expect(screen.getByTestId('chat-pending-lightbox-current')).toBeInTheDocument();
    expect(screen.queryByTestId('chat-pending-lightbox-counter')).toBeNull();
    expect(screen.queryByTestId('chat-pending-lightbox-next')).toBeNull();
  }

  it('点击待发送缩略图 → 灯箱放大（翻页/计数正常）；Escape 关闭', async () => {
    const user = await queueTwoImages();
    await user.click(screen.getByTestId('chat-pending-open-0'));
    expect(screen.getByTestId('chat-pending-lightbox')).toBeInTheDocument();
    expect(screen.getByTestId('chat-pending-lightbox-counter')).toHaveTextContent('1 / 2');
    await user.click(screen.getByTestId('chat-pending-lightbox-next'));
    expect(screen.getByTestId('chat-pending-lightbox-counter')).toHaveTextContent('2 / 2');
    await user.click(screen.getByTestId('chat-pending-lightbox-prev'));
    expect(screen.getByTestId('chat-pending-lightbox-counter')).toHaveTextContent('1 / 2');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByTestId('chat-pending-lightbox')).toBeNull());
    // 待发送队列不受灯箱影响：两张仍在
    expect(screen.getByTestId('chat-pending-images').querySelectorAll('.img-tile')).toHaveLength(2);
  });

  it('遮罩空白点击关闭；翻页循环（末张 next 回首张）', async () => {
    const user = await queueTwoImages();
    await user.click(screen.getByTestId('chat-pending-open-1'));
    expect(screen.getByTestId('chat-pending-lightbox-counter')).toHaveTextContent('2 / 2');
    await user.click(screen.getByTestId('chat-pending-lightbox-next'));
    expect(screen.getByTestId('chat-pending-lightbox-counter')).toHaveTextContent('1 / 2');
    // 遮罩（灯箱根节点）点击关闭（jsdom 无 elementFromPoint → 回落 e.target 命中判定）
    await user.click(screen.getByTestId('chat-pending-lightbox'));
    await waitFor(() => expect(screen.queryByTestId('chat-pending-lightbox')).toBeNull());
  });

  it('移除联动收敛：灯箱看第 2 张时移除第 1 张 → 当前图左移（仍开着）；移除当前末张 → 灯箱关闭', async () => {
    const user = await queueTwoImages();
    await user.click(screen.getByTestId('chat-pending-open-1'));
    expect(screen.getByTestId('chat-pending-lightbox-counter')).toHaveTextContent('2 / 2');
    // 移除当前图之前的第 1 张 → 灯箱序列收敛为单图（counter/箭头随之消失），不显示已移除图
    await user.click(screen.getByTestId('chat-pending-remove-0'));
    expectSingleImageLightbox();
    expect(screen.getByTestId('chat-pending-images').querySelectorAll('.img-tile')).toHaveLength(1);
    // 移除当前唯一末张 → 无图可看，灯箱关闭
    await user.click(screen.getByTestId('chat-pending-remove-0'));
    await waitFor(() => expect(screen.queryByTestId('chat-pending-lightbox')).toBeNull());
    expect(screen.getByTestId('chat-pending-images').querySelectorAll('.img-tile')).toHaveLength(0);
  });

  it('看首张时移除首张 → 下一张顶上不显示已移除图；关闭后重开序列与队列一致', async () => {
    const user = await queueTwoImages();
    await user.click(screen.getByTestId('chat-pending-open-0'));
    expect(screen.getByTestId('chat-pending-lightbox-counter')).toHaveTextContent('1 / 2');
    await user.click(screen.getByTestId('chat-pending-remove-0'));
    // 当前图 = 原第 2 张顶上（下标不变 0，序列收敛为单图）
    expectSingleImageLightbox();
    // 焦点回到灯箱（真实浏览器中遮罩层下按钮不可点、灯箱始终持焦；jsdom 直点外部按钮移走了焦点）
    screen.getByTestId('chat-pending-lightbox').focus();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByTestId('chat-pending-lightbox')).toBeNull());
    // 重开唯一剩余图 → 正常定位（单图无 counter）
    await user.click(screen.getByTestId('chat-pending-open-0'));
    expectSingleImageLightbox();
  });
});

describe('AgentChatPanel 待确认提问气泡（T-116）', () => {
  /** question 行夹具：agent 提问 + 选项 JSON（options_json 契约与 hub 落库同形） */
  const question = (over: Partial<ChatMessage> & { id: number }): ChatMessage =>
    msg({
      role: 'agent',
      kind: 'question',
      status: 'replied',
      content: '深色主题用哪种蓝色基调？',
      options_json: '["深蓝","藏蓝","灰蓝"]',
      ...over,
    });

  it('待答复：提问文本 + 选项按钮渲染（无已答复标记）', async () => {
    const state = { messages: [msg({ id: 1, role: 'user', content: '帮我把登录页改成深色主题' }), question({ id: 2 })] };
    renderPanel({}, state);
    await waitFor(() => expect(screen.getByTestId('chat-msg-question-2')).toBeInTheDocument());
    const bubble = screen.getByTestId('chat-msg-question-2');
    expect(bubble).toHaveTextContent('深色主题用哪种蓝色基调？');
    expect(screen.getByTestId('chat-qopt-2-0')).toHaveTextContent('深蓝');
    expect(screen.getByTestId('chat-qopt-2-1')).toHaveTextContent('藏蓝');
    expect(screen.getByTestId('chat-qopt-2-2')).toHaveTextContent('灰蓝');
    expect(screen.queryByTestId('chat-question-answered-2')).toBeNull();
    // 选项按钮可点（active 会话）
    expect(screen.getByTestId('chat-qopt-2-0')).toBeEnabled();
  });

  it('点选选项 = 直接发送该选项 → POST /messages 携选项内容 + 已答复态收敛 ✓ 标记', async () => {
    const user = userEvent.setup();
    const state = { messages: [question({ id: 2 })] };
    const { calls } = renderPanel({}, state);
    await waitFor(() => expect(screen.getByTestId('chat-qopt-2-0')).toBeInTheDocument());
    await user.click(screen.getByTestId('chat-qopt-2-0'));
    // 上行 = 普通消息端点，content 即选项文本（答复经现有通道接续回合）
    const post = calls.find((c) => c.method === 'POST' && c.path === '/api/chat/sessions/1/messages');
    expect(post).toBeDefined();
    expect((post?.body as { content?: string }).content).toBe('深蓝');
    // 已答复派生：question 之后存在用户消息 → ✓ 标记（携答复内容）
    await waitFor(() => expect(screen.getByTestId('chat-question-answered-2')).toHaveTextContent('✓ 已答复：深蓝'));
    // T-129 只读回顾：选项按钮收敛，全部选项只读可见、点选条目高亮（无按钮语义禁点）
    const bubble = screen.getByTestId('chat-msg-question-2');
    expect(bubble.querySelectorAll('button')).toHaveLength(0);
    expect(screen.getByTestId('chat-qrecap-2-opt-0')).toHaveTextContent('✓ 深蓝');
    expect(screen.getByTestId('chat-qrecap-2-opt-0')).toHaveClass('qopt-recap-picked');
    expect(screen.getByTestId('chat-qrecap-2-opt-1')).toHaveTextContent('藏蓝');
    expect(screen.getByTestId('chat-qrecap-2-opt-1')).not.toHaveClass('qopt-recap-picked');
    expect(screen.queryByTestId('chat-qrecap-2-note')).toBeNull();
  });

  it('无选项提问 → 「（等待输入答复）」提示、不渲染按钮', async () => {
    const state = { messages: [question({ id: 3, options_json: null })] };
    renderPanel({}, state);
    await waitFor(() => expect(screen.getByTestId('chat-msg-question-3')).toHaveTextContent('（等待输入答复）'));
    expect(screen.queryByTestId('chat-qopt-3-0')).toBeNull();
    expect(screen.queryByTestId('chat-question-answered-3')).toBeNull();
  });

  it('已答复态（question 后已有用户消息）→ ✓ 标记显答复内容；超长答复截断 60 字加省略号', async () => {
    const long = 'x'.repeat(80);
    const state = { messages: [question({ id: 2 }), msg({ id: 3, role: 'user', content: long })] };
    renderPanel({}, state);
    await waitFor(() => expect(screen.getByTestId('chat-question-answered-2')).toBeInTheDocument());
    const mark = screen.getByTestId('chat-question-answered-2');
    expect(mark.textContent).toContain('✓ 已答复：');
    expect(mark.textContent).toContain('x'.repeat(60));
    expect(mark.textContent).toContain('…');
    expect(mark.textContent).not.toContain('x'.repeat(61));
    // T-129 自由输入无匹配：全部选项置灰只读 + 高亮说明条目（卡内截断 60 字）
    expect(screen.getByTestId('chat-qrecap-2-opt-0')).toHaveClass('qopt-recap-dim');
    expect(screen.getByTestId('chat-qrecap-2-opt-2')).toHaveClass('qopt-recap-dim');
    const note = screen.getByTestId('chat-qrecap-2-note');
    expect(note.textContent).toContain(`✓ 我的说明：${'x'.repeat(60)}…`);
    expect(note.textContent).not.toContain('x'.repeat(61));
  });

  it('自由输入答复（非点选）→ 同样派生已答复态', async () => {
    const user = userEvent.setup();
    const state = { messages: [question({ id: 2 })] };
    renderPanel({}, state);
    await waitFor(() => expect(screen.getByTestId('chat-qopt-2-0')).toBeInTheDocument());
    await user.type(screen.getByTestId('chat-input'), '藏蓝');
    await user.click(screen.getByTestId('chat-send'));
    await waitFor(() => expect(screen.getByTestId('chat-question-answered-2')).toHaveTextContent('✓ 已答复：藏蓝'));
    // T-129：自由输入恰与选项文本一致 → 按点选处理，高亮该条目
    expect(screen.getByTestId('chat-qrecap-2-opt-1')).toHaveClass('qopt-recap-picked');
  });

  it('T-129 自由输入无匹配选项 → 全部选项置灰只读 + 高亮「我的说明」条目', async () => {
    const state = {
      messages: [question({ id: 2 }), msg({ id: 3, role: 'user', content: '其实都可以，先按现有配色走一版看效果' })],
    };
    renderPanel({}, state);
    await waitFor(() => expect(screen.getByTestId('chat-qrecap-2-opt-0')).toBeInTheDocument());
    for (const i of [0, 1, 2]) {
      expect(screen.getByTestId(`chat-qrecap-2-opt-${i}`)).toHaveClass('qopt-recap-dim');
    }
    const note = screen.getByTestId('chat-qrecap-2-note');
    expect(note).toHaveClass('qopt-recap-note');
    expect(note).toHaveTextContent('✓ 我的说明：其实都可以，先按现有配色走一版看效果');
    // 只读回顾形态：卡内无按钮语义（不可点击）
    expect(screen.getByTestId('chat-msg-question-2').querySelectorAll('button')).toHaveLength(0);
  });

  it('T-129 已答复但无选项 → 仅 ✓ 标记行，不渲染只读回顾条目', async () => {
    const state = { messages: [question({ id: 4, options_json: null }), msg({ id: 5, role: 'user', content: '都行' })] };
    renderPanel({}, state);
    await waitFor(() => expect(screen.getByTestId('chat-question-answered-4')).toHaveTextContent('✓ 已答复：都行'));
    expect(screen.queryByTestId('chat-qrecap-4-opt-0')).toBeNull();
    expect(screen.queryByTestId('chat-qrecap-4-note')).toBeNull();
  });

  it('只读会话（converted 归档）→ 选项按钮禁点置灰（终止态形态）', async () => {
    const closedSess = session({ status: 'converted' });
    const state = { messages: [question({ id: 2 })], sess: closedSess };
    renderPanel({}, state);
    await waitFor(() => expect(screen.getByTestId('chat-qopt-2-0')).toBeInTheDocument());
    expect(screen.getByTestId('chat-qopt-2-0')).toBeDisabled();
    expect(screen.getByTestId('chat-qopt-2-2')).toBeDisabled();
    // 已答复标记不受只读影响（历史行照常展示）
    expect(screen.queryByTestId('chat-question-answered-2')).toBeNull();
  });

  it('question 行计入可见集：与常规消息交织渲染、思考态不吞提问气泡', async () => {
    const state = {
      messages: [
        msg({ id: 1, role: 'user', content: '帮我改版登录页' }),
        question({ id: 2 }),
        msg({ id: 3, role: 'agent', content: '好的' }),
      ],
    };
    renderPanel({}, state);
    await waitFor(() => expect(screen.getByTestId('chat-msg-question-2')).toBeInTheDocument());
    expect(screen.getByTestId('chat-msg-user')).toHaveTextContent('帮我改版登录页');
    expect(screen.getByTestId('chat-msg-agent')).toHaveTextContent('好的');
  });
});
