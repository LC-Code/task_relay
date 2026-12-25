import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { UserEvent } from '@testing-library/user-event';
import { ChatsPage } from '../../src/pages/ChatsPage';
import { AuthProvider } from '../../src/state/auth';
import { ApiClient, TOKEN_KEY } from '../../src/api/client';
import { fakeApi, type FakeCall } from '../helpers/fakeApi';
import { project } from '../helpers/fixtures';
import type { ChatMessage, ChatSession, ChatSessionListItem } from '../../src/api/types';

/**
 * 会话中心「新建会话」图文首条消息（T-84）：选图/Ctrl+V 粘贴 → POST /api/uploads 预上传 →
 * 缩略图可移除 → 随首条消息原子建会话（first_message.image_ids）；校验（非图片/>5MB/超 3 张）
 * 与纯文字回归、上传中禁提交、失败表单保留、关闭清队列。
 */

interface CreateBody {
  project_id?: number;
  first_message?: { content?: string; image_ids?: number[] };
}

interface State {
  detail: ChatSession;
  messages: ChatMessage[];
  items: ChatSessionListItem[];
  createdProjects: number[];
  /** 原子建会话请求体记录（断言 first_message 形状） */
  createBodies: CreateBody[];
  nextUploadId: number;
  /** 上传端点拒绝状态码（缺省放行） */
  uploadStatus?: number;
  /** 上传端点人为延迟毫秒（上传中态断言用） */
  uploadDelayMs?: number;
  /** 建会话被拒（模拟 Agent 离线等派发失败；原子 → 全不落库） */
  createReject?: { status: number; error: string };
}

function pngFile(name = 'shot.png', bytes = 4): File {
  return new File([new Uint8Array(bytes)], name, { type: 'image/png' });
}

function harness(state: State): { calls: FakeCall[] } {
  const { calls } = fakeApi((call) => {
    if (call.method === 'GET' && call.path === '/api/auth/me') {
      return { body: { id: 1, email: 'a@tp.test', name: 'a', role: 'user', status: 'active', created_at: '2026-12-01 00:00:00' } };
    }
    if (call.method === 'GET' && call.path.split('?')[0] === '/api/chat/sessions') return { body: { sessions: state.items } };
    if (call.method === 'GET' && /^\/api\/chat\/sessions\/\d+$/.test(call.path)) {
      return { body: { session: state.detail, messages: state.messages, last_id: state.messages.at(-1)?.id ?? null } };
    }
    if (call.method === 'GET' && call.path === '/api/projects') return { body: { projects: [project({ id: 1, name: 'proj-a' })] } };
    if (call.method === 'POST' && call.path === '/api/uploads') {
      const reject = (status: number): { status: number; body: { error: string } } => ({
        status,
        body: { error: status === 413 ? 'size_exceeded' : 'upload_failed' },
      });
      if (state.uploadDelayMs) {
        const delay = state.uploadDelayMs;
        return (async () => {
          await new Promise((r) => setTimeout(r, delay));
          if (state.uploadStatus) return reject(state.uploadStatus);
          const id = state.nextUploadId++;
          return { status: 201, body: { upload: { id, filename: 'shot.png', mime_type: 'image/png', size: 12 }, duplicate: false } };
        })();
      }
      if (state.uploadStatus) return reject(state.uploadStatus);
      const id = state.nextUploadId++;
      return { status: 201, body: { upload: { id, filename: 'shot.png', mime_type: 'image/png', size: 12 }, duplicate: false } };
    }
    if (call.method === 'GET' && /^\/api\/uploads\/\d+$/.test(call.path)) {
      return { raw: new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), { status: 200, headers: { 'Content-Type': 'image/png' } }) };
    }
    if (call.method === 'POST' && call.path === '/api/chat/sessions') {
      const body = call.body as CreateBody;
      if (state.createReject) return { status: state.createReject.status, body: { error: state.createReject.error } };
      state.createdProjects.push(Number(body.project_id));
      state.createBodies.push(body);
      const content = String(body.first_message?.content ?? '');
      const m: ChatMessage = {
        id: 500,
        role: 'user',
        kind: 'message',
        content,
        status: 'pending',
        error: null,
        created_at: '2026-12-23 08:30:00',
        attachments: (body.first_message?.image_ids ?? []).map((id) => ({ id, filename: `img${id}.png`, mime_type: 'image/png', size: 12 })),
      };
      state.messages = [m];
      state.detail = { ...state.detail, id: 50 };
      state.items = [
        { id: 50, project_id: 1, status: 'active', summary: null, preview: content || null, message_count: 1, created_at: '2026-12-23 08:00:00', updated_at: '2026-12-23 09:00:00' },
        ...state.items,
      ];
      return { status: 201, body: { session: state.detail, message: m } };
    }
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

describe('ChatsPage 新建会话 · 图文首条消息（T-84）', () => {
  beforeEach(() => {
    localStorage.clear();
    window.location.hash = '';
  });

  it('选图 → 预上传缩略图入队（可移除）→ 带主题提交：first_message 携 image_ids 原子建会话 → 打开面板、缩略图上屏', async () => {
    const user = userEvent.setup();
    const state: State = {
      detail: { id: 1, project_id: 1, status: 'active', session_id: null, summary: null, created_at: '2026-12-23 08:00:00', updated_at: '2026-12-23 09:00:00' },
      messages: [],
      items: [],
      createdProjects: [],
      createBodies: [],
      nextUploadId: 201,
    };
    const { calls } = harness(state);
    await waitFor(() => expect(screen.getByTestId('chats-new')).toBeInTheDocument());
    await user.click(screen.getByTestId('chats-new'));
    await waitFor(() => expect(screen.getByTestId('chats-new-dialog')).toBeInTheDocument());
    expect(screen.getByTestId('chats-new-project')).toHaveValue('1');

    // 选两张图 → 预上传 → 缩略图入队
    await user.upload(screen.getByTestId('chats-new-image-input'), [pngFile('a.png'), pngFile('b.png', 8)]);
    await waitFor(() => expect(screen.getByTestId('chats-new-pending-remove-1')).toBeInTheDocument());
    expect(calls.filter((c) => c.method === 'POST' && c.path === '/api/uploads')).toHaveLength(2);
    expect(screen.getByTestId('chats-new-pending-images').querySelectorAll('.img-tile')).toHaveLength(2);

    // 移除一张 → 队列剩一张
    await user.click(screen.getByTestId('chats-new-pending-remove-0'));
    await waitFor(() => expect(screen.getByTestId('chats-new-pending-images').querySelectorAll('.img-tile')).toHaveLength(1));

    // 带主题提交 → 原子建会话：first_message {content, image_ids}
    await user.type(screen.getByTestId('chats-new-topic'), '照这张截图改布局');
    await user.click(screen.getByTestId('chats-new-submit'));
    await waitFor(() => expect(state.createdProjects).toEqual([1]));
    expect(state.createBodies[0]).toEqual({
      project_id: 1,
      first_message: { content: '照这张截图改布局', image_ids: [202] },
    });
    // 对话框关闭 + 新会话打开（面板渲染 + URL 直达）
    await waitFor(() => expect(screen.queryByTestId('chats-new-dialog')).toBeNull());
    await waitFor(() => expect(screen.getByTestId('chat-panel')).toBeInTheDocument());
    expect(window.location.hash).toBe('#/chats/50');
    // 首条消息缩略图上屏（fetch blob → objectURL）
    await waitFor(() => expect(screen.getByTestId('chat-thumb-202')).toBeInTheDocument());
  });

  it('Ctrl+V 粘贴截图 → 拦截默认粘贴 + 预上传入队，随提交发出 image_ids', async () => {
    const user = userEvent.setup();
    const state: State = {
      detail: { id: 1, project_id: 1, status: 'active', session_id: null, summary: null, created_at: '2026-12-23 08:00:00', updated_at: '2026-12-23 09:00:00' },
      messages: [],
      items: [],
      createdProjects: [],
      createBodies: [],
      nextUploadId: 301,
    };
    const { calls } = harness(state);
    await waitFor(() => expect(screen.getByTestId('chats-new')).toBeInTheDocument());
    await user.click(screen.getByTestId('chats-new'));
    await waitFor(() => expect(screen.getByTestId('chats-new-topic')).toBeInTheDocument());

    const event = pasteData(screen.getByTestId('chats-new-topic'), [{ kind: 'file', type: 'image/png', file: pngFile('pasted.png', 6) }]);
    expect(event.defaultPrevented).toBe(true); // 不把占位文本插进输入框
    await waitFor(() => expect(calls.filter((c) => c.method === 'POST' && c.path === '/api/uploads')).toHaveLength(1));
    await waitFor(() => expect(screen.getByTestId('chats-new-pending-remove-0')).toBeInTheDocument());

    await user.type(screen.getByTestId('chats-new-topic'), '粘贴的截图如下');
    await user.click(screen.getByTestId('chats-new-submit'));
    await waitFor(() => expect(state.createBodies[0]).toEqual({ project_id: 1, first_message: { content: '粘贴的截图如下', image_ids: [301] } }));
  });

  it('粘贴纯文本 → 放行默认行为，不触发上传', async () => {
    const user = userEvent.setup();
    const state: State = {
      detail: { id: 1, project_id: 1, status: 'active', session_id: null, summary: null, created_at: '2026-12-23 08:00:00', updated_at: '2026-12-23 09:00:00' },
      messages: [],
      items: [],
      createdProjects: [],
      createBodies: [],
      nextUploadId: 401,
    };
    const { calls } = harness(state);
    await waitFor(() => expect(screen.getByTestId('chats-new')).toBeInTheDocument());
    await user.click(screen.getByTestId('chats-new'));
    await waitFor(() => expect(screen.getByTestId('chats-new-topic')).toBeInTheDocument());

    const event = pasteData(screen.getByTestId('chats-new-topic'), [{ kind: 'string', type: 'text/plain' }]);
    expect(event.defaultPrevented).toBe(false);
    await new Promise((r) => setTimeout(r, 30));
    expect(calls.filter((c) => c.path === '/api/uploads')).toHaveLength(0);
    expect(screen.getByTestId('chats-new-pending-images').querySelectorAll('.img-tile')).toHaveLength(0);
  });

  it('校验：非图片类型 → not_image 提示；单张 >5MB → 拦截且不发上传', async () => {
    // applyAccept=false：模拟文件管理器可选任意文件（accept=image/* 的选择器过滤会静默丢弃非图片）
    const user = userEvent.setup({ applyAccept: false });
    const state: State = {
      detail: { id: 1, project_id: 1, status: 'active', session_id: null, summary: null, created_at: '2026-12-23 08:00:00', updated_at: '2026-12-23 09:00:00' },
      messages: [],
      items: [],
      createdProjects: [],
      createBodies: [],
      nextUploadId: 501,
    };
    const { calls } = harness(state);
    await waitFor(() => expect(screen.getByTestId('chats-new')).toBeInTheDocument());
    await user.click(screen.getByTestId('chats-new'));
    await waitFor(() => expect(screen.getByTestId('chats-new-image-input')).toBeInTheDocument());

    // 非图片类型
    await user.upload(screen.getByTestId('chats-new-image-input'), new File([new Uint8Array(4)], 'note.txt', { type: 'text/plain' }));
    await waitFor(() => expect(screen.getByTestId('chats-new-error')).toHaveTextContent('仅支持图片文件'));
    expect(calls.filter((c) => c.path === '/api/uploads')).toHaveLength(0);

    // 单张超 5MB
    const big = new File([new Uint8Array(5 * 1024 * 1024 + 1)], 'big.png', { type: 'image/png' });
    await user.upload(screen.getByTestId('chats-new-image-input'), big);
    await waitFor(() => expect(screen.getByTestId('chats-new-error')).toHaveTextContent('不能超过 5MB'));
    expect(calls.filter((c) => c.path === '/api/uploads')).toHaveLength(0);
    expect(screen.getByTestId('chats-new-pending-images').querySelectorAll('.img-tile')).toHaveLength(0);
  });

  it('上传在途再次选图 → upload_busy 拒绝新批次（防并发超限入队/上传标志提前翻假）', async () => {
    const user = userEvent.setup();
    const state: State = {
      detail: { id: 1, project_id: 1, status: 'active', session_id: null, summary: null, created_at: '2026-12-23 08:00:00', updated_at: '2026-12-23 09:00:00' },
      messages: [],
      items: [],
      createdProjects: [],
      createBodies: [],
      nextUploadId: 1101,
      uploadDelayMs: 120,
    };
    const { calls } = harness(state);
    await waitFor(() => expect(screen.getByTestId('chats-new')).toBeInTheDocument());
    await user.click(screen.getByTestId('chats-new'));
    await waitFor(() => expect(screen.getByTestId('chats-new-image-input')).toBeInTheDocument());

    // 第一批次在途 → 再选图被拒（upload_busy），不并发第二批次
    await user.upload(screen.getByTestId('chats-new-image-input'), pngFile('a.png', 4));
    await user.upload(screen.getByTestId('chats-new-image-input'), pngFile('b.png', 4));
    await waitFor(() => expect(screen.getByTestId('chats-new-error')).toHaveTextContent('图片还在上传中'));
    // 批次完成 → 仅第一批次 1 张入队
    await waitFor(() => expect(screen.getByTestId('chats-new-pending-remove-0')).toBeInTheDocument());
    await waitFor(() => expect(screen.getByTestId('chats-new-pending-images').querySelectorAll('.img-tile')).toHaveLength(1));
    expect(calls.filter((c) => c.method === 'POST' && c.path === '/api/uploads')).toHaveLength(1);
  });

  it('校验：一次选 4 张 → 仅前 3 张入队 + 超上限提示；满 3 张后添加格禁用', async () => {
    const user = userEvent.setup();
    const state: State = {
      detail: { id: 1, project_id: 1, status: 'active', session_id: null, summary: null, created_at: '2026-12-23 08:00:00', updated_at: '2026-12-23 09:00:00' },
      messages: [],
      items: [],
      createdProjects: [],
      createBodies: [],
      nextUploadId: 601,
    };
    harness(state);
    await waitFor(() => expect(screen.getByTestId('chats-new')).toBeInTheDocument());
    await user.click(screen.getByTestId('chats-new'));
    await waitFor(() => expect(screen.getByTestId('chats-new-image-input')).toBeInTheDocument());

    await user.upload(screen.getByTestId('chats-new-image-input'), [
      pngFile('1.png', 4),
      pngFile('2.png', 4),
      pngFile('3.png', 4),
      pngFile('4.png', 4),
    ]);
    await waitFor(() => expect(screen.getByTestId('chats-new-pending-remove-2')).toBeInTheDocument());
    await waitFor(() => expect(screen.getByTestId('chats-new-error')).toHaveTextContent('最多 3 张'));
    expect(screen.queryByTestId('chats-new-pending-remove-3')).toBeNull();
    expect(screen.getByTestId('chats-new-image-pick')).toBeDisabled(); // 满上限
  });

  it('上传中：提交按钮禁用防漏图；上传完成后恢复', async () => {
    const user = userEvent.setup();
    const state: State = {
      detail: { id: 1, project_id: 1, status: 'active', session_id: null, summary: null, created_at: '2026-12-23 08:00:00', updated_at: '2026-12-23 09:00:00' },
      messages: [],
      items: [],
      createdProjects: [],
      createBodies: [],
      nextUploadId: 701,
      uploadDelayMs: 80,
    };
    harness(state);
    await waitFor(() => expect(screen.getByTestId('chats-new')).toBeInTheDocument());
    await user.click(screen.getByTestId('chats-new'));
    await waitFor(() => expect(screen.getByTestId('chats-new-image-input')).toBeInTheDocument());
    expect(screen.getByTestId('chats-new-submit')).toBeEnabled();

    await user.upload(screen.getByTestId('chats-new-image-input'), pngFile());
    // 上传在途：提交禁用（防漏带未完成上传的图片）
    expect(screen.getByTestId('chats-new-submit')).toBeDisabled();
    expect(screen.getByTestId('chats-new-submit')).toHaveTextContent('图片上传中…');
    await waitFor(() => expect(screen.getByTestId('chats-new-pending-remove-0')).toBeInTheDocument());
    await waitFor(() => expect(screen.getByTestId('chats-new-submit')).toBeEnabled());
    expect(screen.getByTestId('chats-new-submit')).toHaveTextContent('开始沟通');
  });

  it('回归：纯文字提交 → first_message 不带 image_ids 键；主题为空 → 校验错误不发请求', async () => {
    const user = userEvent.setup();
    const state: State = {
      detail: { id: 1, project_id: 1, status: 'active', session_id: null, summary: null, created_at: '2026-12-23 08:00:00', updated_at: '2026-12-23 09:00:00' },
      messages: [],
      items: [],
      createdProjects: [],
      createBodies: [],
      nextUploadId: 801,
    };
    harness(state);
    await waitFor(() => expect(screen.getByTestId('chats-new')).toBeInTheDocument());
    await user.click(screen.getByTestId('chats-new'));
    await waitFor(() => expect(screen.getByTestId('chats-new-dialog')).toBeInTheDocument());

    await user.click(screen.getByTestId('chats-new-submit'));
    await waitFor(() => expect(screen.getByTestId('chats-new-error')).toHaveTextContent('请填写会话主题'));
    expect(state.createdProjects).toHaveLength(0);

    await user.type(screen.getByTestId('chats-new-topic'), '纯文字主题{Enter}');
    await waitFor(() => expect(state.createdProjects).toEqual([1]));
    expect(state.createBodies[0]).toEqual({ project_id: 1, first_message: { content: '纯文字主题' } });
    expect(Object.keys(state.createBodies[0].first_message ?? [])).not.toContain('image_ids');
  });

  it('带图提交被拒（409 no_agent_online）→ 表单保留主题与缩略图；重试原样重发成功', async () => {
    const user = userEvent.setup();
    const state: State = {
      detail: { id: 1, project_id: 1, status: 'active', session_id: null, summary: null, created_at: '2026-12-23 08:00:00', updated_at: '2026-12-23 09:00:00' },
      messages: [],
      items: [],
      createdProjects: [],
      createBodies: [],
      nextUploadId: 901,
      createReject: { status: 409, error: 'no_agent_online' },
    };
    harness(state);
    await waitFor(() => expect(screen.getByTestId('chats-new')).toBeInTheDocument());
    await user.click(screen.getByTestId('chats-new'));
    await waitFor(() => expect(screen.getByTestId('chats-new-image-input')).toBeInTheDocument());
    await user.upload(screen.getByTestId('chats-new-image-input'), pngFile());
    await waitFor(() => expect(screen.getByTestId('chats-new-pending-remove-0')).toBeInTheDocument());
    await user.type(screen.getByTestId('chats-new-topic'), '带图首条');
    await user.click(screen.getByTestId('chats-new-submit'));

    await waitFor(() => expect(screen.getByTestId('chats-new-error')).toHaveTextContent('当前项目暂无在线 Agent'));
    expect(state.createdProjects).toHaveLength(0); // 原子失败零孤儿
    expect(screen.getByTestId('chats-new-dialog')).toBeInTheDocument();
    expect(screen.getByTestId('chats-new-topic')).toHaveValue('带图首条');
    expect(screen.getByTestId('chats-new-pending-images').querySelectorAll('.img-tile')).toHaveLength(1); // 图片队列保留

    // 恢复在线 → 重试原样重发（同一 image_id；失败尝试零落库 → 请求体仅此一条）
    state.createReject = undefined;
    await user.click(screen.getByTestId('chats-new-submit'));
    await waitFor(() => expect(state.createdProjects).toEqual([1]));
    expect(state.createBodies).toHaveLength(1);
    expect(state.createBodies[0]).toEqual({ project_id: 1, first_message: { content: '带图首条', image_ids: [901] } });
    await waitFor(() => expect(screen.queryByTestId('chats-new-dialog')).toBeNull());
  });

  it('上传在途关闭表单 → 迟到结果丢弃不回填（重开表单无幽灵缩略图），预览 URL 已回收', async () => {
    const user = userEvent.setup();
    const state: State = {
      detail: { id: 1, project_id: 1, status: 'active', session_id: null, summary: null, created_at: '2026-12-23 08:00:00', updated_at: '2026-12-23 09:00:00' },
      messages: [],
      items: [],
      createdProjects: [],
      createBodies: [],
      nextUploadId: 1201,
      uploadDelayMs: 150,
    };
    harness(state);
    await waitFor(() => expect(screen.getByTestId('chats-new')).toBeInTheDocument());
    await user.click(screen.getByTestId('chats-new'));
    await waitFor(() => expect(screen.getByTestId('chats-new-image-input')).toBeInTheDocument());

    // 上传在途 → 关闭表单（clearAll bump 批次代 token）
    await user.upload(screen.getByTestId('chats-new-image-input'), pngFile('late.png', 4));
    await user.click(screen.getByTestId('chats-new-dialog-close'));
    await waitFor(() => expect(screen.queryByTestId('chats-new-dialog')).toBeNull());

    // 上传完成 → 迟到结果被丢弃：上传请求发出但无缩略图回填；预览 URL 已回收
    await new Promise((r) => setTimeout(r, 250));
    expect(URL.revokeObjectURL).toHaveBeenCalled();

    // 重开表单：无幽灵缩略图（迟到结果未回填新表单）
    await user.click(screen.getByTestId('chats-new'));
    await waitFor(() => expect(screen.getByTestId('chats-new-image-input')).toBeInTheDocument());
    expect(screen.getByTestId('chats-new-pending-images').querySelectorAll('.img-tile')).toHaveLength(0);
    expect(screen.getByTestId('chats-new-image-pick')).toBeEnabled();
  });

  it('取消/成功后关闭表单 → 图片队列清空；重开表单无残留', async () => {
    const user = userEvent.setup();
    const state: State = {
      detail: { id: 1, project_id: 1, status: 'active', session_id: null, summary: null, created_at: '2026-12-23 08:00:00', updated_at: '2026-12-23 09:00:00' },
      messages: [],
      items: [],
      createdProjects: [],
      createBodies: [],
      nextUploadId: 1001,
    };
    harness(state);
    await waitFor(() => expect(screen.getByTestId('chats-new')).toBeInTheDocument());
    await user.click(screen.getByTestId('chats-new'));
    await waitFor(() => expect(screen.getByTestId('chats-new-image-input')).toBeInTheDocument());
    await user.upload(screen.getByTestId('chats-new-image-input'), pngFile());
    await waitFor(() => expect(screen.getByTestId('chats-new-pending-remove-0')).toBeInTheDocument());

    await user.click(screen.getByTestId('chats-new-dialog-close'));
    await waitFor(() => expect(screen.queryByTestId('chats-new-dialog')).toBeNull());

    // 重开：主题与图片队列均已清空
    await user.click(screen.getByTestId('chats-new'));
    await waitFor(() => expect(screen.getByTestId('chats-new-topic')).toBeInTheDocument());
    expect(screen.getByTestId('chats-new-topic')).toHaveValue('');
    expect(screen.getByTestId('chats-new-pending-images').querySelectorAll('.img-tile')).toHaveLength(0);
    expect(screen.getByTestId('chats-new-image-pick')).toBeEnabled(); // 不因残留满队列禁用
  });
});

describe('ChatsPage 新建会话 · 待发送图片灯箱（T-87）', () => {
  beforeEach(() => {
    localStorage.clear();
    window.location.hash = '';
  });

  function baseState(nextUploadId: number): State {
    return {
      detail: { id: 1, project_id: 1, status: 'active', session_id: null, summary: null, created_at: '2026-12-23 08:00:00', updated_at: '2026-12-23 09:00:00' },
      messages: [],
      items: [],
      createdProjects: [],
      createBodies: [],
      nextUploadId,
    };
  }

  /** 两图入队 + 打开新建表单基线 */
  async function openFormWithTwoImages(state: State): Promise<UserEvent> {
    const user = userEvent.setup();
    harness(state);
    await waitFor(() => expect(screen.getByTestId('chats-new')).toBeInTheDocument());
    await user.click(screen.getByTestId('chats-new'));
    await waitFor(() => expect(screen.getByTestId('chats-new-image-input')).toBeInTheDocument());
    await user.upload(screen.getByTestId('chats-new-image-input'), [pngFile('a.png'), pngFile('b.png', 8)]);
    await waitFor(() => expect(screen.getByTestId('chats-new-pending-remove-1')).toBeInTheDocument());
    return user;
  }

  /** 单图序列断言（ImageLightbox 单图不渲染 counter/翻页箭头）：灯箱开着且当前图在展示 */
  function expectSingleImageLightbox(): void {
    expect(screen.getByTestId('chats-new-pending-lightbox')).toBeInTheDocument();
    expect(screen.getByTestId('chats-new-pending-lightbox-current')).toBeInTheDocument();
    expect(screen.queryByTestId('chats-new-pending-lightbox-counter')).toBeNull();
    expect(screen.queryByTestId('chats-new-pending-lightbox-next')).toBeNull();
  }

  it('点击待发送缩略图 → 灯箱放大（翻页/计数正常）；Escape 与遮罩点击关闭', async () => {
    const user = await openFormWithTwoImages(baseState(2101));
    await user.click(screen.getByTestId('chats-new-pending-open-0'));
    expect(screen.getByTestId('chats-new-pending-lightbox')).toBeInTheDocument();
    expect(screen.getByTestId('chats-new-pending-lightbox-counter')).toHaveTextContent('1 / 2');
    await user.click(screen.getByTestId('chats-new-pending-lightbox-next'));
    expect(screen.getByTestId('chats-new-pending-lightbox-counter')).toHaveTextContent('2 / 2');
    await user.click(screen.getByTestId('chats-new-pending-lightbox-prev'));
    expect(screen.getByTestId('chats-new-pending-lightbox-counter')).toHaveTextContent('1 / 2');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByTestId('chats-new-pending-lightbox')).toBeNull());
    // 图片队列不受灯箱影响
    expect(screen.getByTestId('chats-new-pending-images').querySelectorAll('.img-tile')).toHaveLength(2);

    // 遮罩（灯箱根节点）点击关闭（jsdom 无 elementFromPoint → 回落 e.target 命中判定）
    await user.click(screen.getByTestId('chats-new-pending-open-1'));
    expect(screen.getByTestId('chats-new-pending-lightbox-counter')).toHaveTextContent('2 / 2');
    await user.click(screen.getByTestId('chats-new-pending-lightbox'));
    await waitFor(() => expect(screen.queryByTestId('chats-new-pending-lightbox')).toBeNull());
  });

  it('移除联动收敛：看第 2 张移除第 1 张 → 当前图左移；移除当前末张 → 灯箱关闭；关闭表单灯箱不残留', async () => {
    const user = await openFormWithTwoImages(baseState(2201));
    await user.click(screen.getByTestId('chats-new-pending-open-1'));
    expect(screen.getByTestId('chats-new-pending-lightbox-counter')).toHaveTextContent('2 / 2');

    // 移除当前图之前的第 1 张 → 序列收敛为单图（counter/箭头随之消失），不显示已移除图
    await user.click(screen.getByTestId('chats-new-pending-remove-0'));
    expectSingleImageLightbox();
    expect(screen.getByTestId('chats-new-pending-images').querySelectorAll('.img-tile')).toHaveLength(1);

    // 移除当前唯一末张 → 灯箱关闭（无图可看）
    await user.click(screen.getByTestId('chats-new-pending-remove-0'));
    await waitFor(() => expect(screen.queryByTestId('chats-new-pending-lightbox')).toBeNull());
    expect(screen.getByTestId('chats-new-pending-images').querySelectorAll('.img-tile')).toHaveLength(0);

    // 灯箱开着时关闭表单 → 灯箱随弹窗关（重开无残留）
    await user.upload(screen.getByTestId('chats-new-image-input'), pngFile('c.png'));
    await waitFor(() => expect(screen.getByTestId('chats-new-pending-remove-0')).toBeInTheDocument());
    await user.click(screen.getByTestId('chats-new-pending-open-0'));
    expect(screen.getByTestId('chats-new-pending-lightbox')).toBeInTheDocument();
    await user.click(screen.getByTestId('chats-new-dialog-close'));
    await waitFor(() => expect(screen.queryByTestId('chats-new-dialog')).toBeNull());
    await waitFor(() => expect(screen.queryByTestId('chats-new-pending-lightbox')).toBeNull());
    // 重开表单：图片队列已清空，灯箱格无残留可点
    await user.click(screen.getByTestId('chats-new'));
    await waitFor(() => expect(screen.getByTestId('chats-new-image-input')).toBeInTheDocument());
    expect(screen.queryByTestId('chats-new-pending-open-0')).toBeNull();
  });
});
