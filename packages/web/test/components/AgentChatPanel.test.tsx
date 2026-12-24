import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentProps } from 'react';
import { AgentChatPanel, type ChatSummarySettled } from '../../src/components/AgentChatPanel';
import { fakeApi } from '../helpers/fakeApi';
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
  render(<AgentChatPanel session={state.sess ?? session()} pollIntervalMs={10} onClose={() => undefined} {...props} />);
  return { calls };
}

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
    fakeApi(imageRoutes(state, { blob404: true }));
    render(<AgentChatPanel session={session()} pollIntervalMs={10} onClose={() => undefined} />);
    await waitFor(() => expect(screen.getByTestId('chat-thumb-gone-301')).toBeInTheDocument());
    expect(screen.getByTestId('chat-thumb-gone-301')).toHaveTextContent('gone.png');
    expect(screen.queryByTestId('chat-thumb-301')).toBeNull();
    expect(screen.queryByTestId('chat-send-error')).toBeNull(); // 静默回落，不打扰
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
