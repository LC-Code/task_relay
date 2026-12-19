/**
 * 第三方验收：任务详情交互对抗测试（team-lead 验收清单第 3 项）
 * - question 选项按钮点选 → POST /api/tasks/:pubId/messages {content: option}
 * - 终止态 409 terminal_state 的 UI 提示
 * - 附件 inline/attachment 分支（INLINE_PREVIEW_MIMES 白名单；下载经认证 blob + anchor.download）
 * 契约对拍基准：hub rest.ts messages 路由（waiting_confirm→{answered:true}，否则 201 {message}；
 * 终止态 409 {error:'terminal_state'}）；shared INLINE_PREVIEW_MIMES。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TaskDetailPage } from '../../src/pages/TaskDetailPage';
import { AuthProvider } from '../../src/state/auth';
import { ApiClient, TOKEN_KEY } from '../../src/api/client';
import { SocketProvider } from '../../src/ws/context';
import { UserSocketStore } from '../../src/ws/socket';
import {
  TpMockWebSocket,
  tpArtifact,
  tpDetailRoutes,
  tpFakeApi,
  tpInstallWebSocket,
  tpLastSocket,
  tpQuestion,
  type TpCall,
  type TpHandler,
} from './tp-harness';

/** 渲染详情 + 安装 fetch mock；返回调用记录 */
function renderDetail(routes: TpHandler, store: UserSocketStore | null = null): { calls: TpCall[] } {
  const { calls } = tpFakeApi(routes);
  render(
    <SocketProvider store={store}>
      <AuthProvider client={new ApiClient()}>
        <TaskDetailPage publicId="T-1" />
      </AuthProvider>
    </SocketProvider>,
  );
  return { calls };
}

function makeTestStore(): UserSocketStore {
  return new UserSocketStore({
    fetchTicket: async () => 'tk-tp',
    socketFactory: (url) => new TpMockWebSocket(url) as unknown as WebSocket,
    backoffBaseMs: 5,
  });
}

function detailWithArtifact(artifact: ReturnType<typeof tpArtifact>, downloadBody: number[]): TpHandler {
  const base = tpDetailRoutes({ task: { status: 'done' }, artifacts: [artifact] });
  return (call: TpCall) => {
    if (call.method === 'GET' && call.path === `/api/artifacts/${artifact.id}`) {
      return { raw: new Response(new Uint8Array(downloadBody), { status: 200 }) };
    }
    return base(call);
  };
}

describe('[TP] question 选项答复', () => {
  beforeEach(() => {
    localStorage.clear();
    tpInstallWebSocket();
  });

  it('点选选项 → POST messages body 恰为 {content:<option>}（无多余键，hub .strict()）；answered 后触发详情刷新', async () => {
    const user = userEvent.setup();
    const { calls } = renderDetail(
      tpDetailRoutes({ messages: [tpQuestion()], postMessages: () => ({ body: { answered: true } }) }),
    );
    const q = await screen.findByTestId('msg-501');
    await user.click(within(q).getByTestId('qopt-0'));
    await waitFor(() => {
      const post = calls.find((c) => c.method === 'POST' && c.path === '/api/tasks/T-1/messages');
      expect(post?.body).toEqual({ content: '方案A' });
    });
    // {answered:true} → handleAnswer 调 load() 刷新详情（拿 meta.answered + 新状态）
    await waitFor(() =>
      expect(calls.filter((c) => c.method === 'GET' && c.path === '/api/tasks/T-1').length).toBeGreaterThanOrEqual(2),
    );
  });

  it('点选第二个选项 → {content:"方案B"}', async () => {
    const user = userEvent.setup();
    const { calls } = renderDetail(
      tpDetailRoutes({ messages: [tpQuestion()], postMessages: () => ({ body: { answered: true } }) }),
    );
    const q = await screen.findByTestId('msg-501');
    await user.click(within(q).getByTestId('qopt-1'));
    await waitFor(() => {
      const post = calls.find((c) => c.method === 'POST' && c.path === '/api/tasks/T-1/messages');
      expect(post?.body).toEqual({ content: '方案B' });
    });
  });

  it('选项点选遇 409 terminal_state → UI 提示「任务已终止，无法发送消息」', async () => {
    const user = userEvent.setup();
    renderDetail(
      tpDetailRoutes({ messages: [tpQuestion()], postMessages: () => ({ status: 409, body: { error: 'terminal_state' } }) }),
    );
    const q = await screen.findByTestId('msg-501');
    await user.click(within(q).getByTestId('qopt-0'));
    const banner = await screen.findByTestId('detail-error');
    expect(banner).toHaveTextContent('任务已终止，无法发送消息');
  });

  it('终止态（cancelled）→ 写入框移除 + 终止提示；question 选项按钮禁用；取消按钮消失', async () => {
    renderDetail(tpDetailRoutes({ task: { status: 'cancelled' }, messages: [tpQuestion()] }));
    await screen.findByTestId('message-thread');
    expect(screen.queryByTestId('message-input')).toBeNull();
    expect(screen.getByTestId('terminal-hint')).toBeInTheDocument();
    expect(within(screen.getByTestId('msg-501')).getByTestId('qopt-0')).toBeDisabled();
    // 可取消集合=pending/assigned/running/waiting_confirm（PRD F3）→ cancelled 无取消按钮
    expect(screen.queryByTestId('cancel-task')).toBeNull();
  });

  it('waiting_confirm 任务 → 取消按钮可见；点击 → POST cancel {wasRunning:false} 透传', async () => {
    const user = userEvent.setup();
    const base = tpDetailRoutes({ task: { status: 'waiting_confirm' } });
    const { calls } = renderDetail((call) => {
      if (call.method === 'POST' && call.path === '/api/tasks/T-1/cancel') return { body: { wasRunning: false } };
      return base(call);
    });
    const btn = await screen.findByTestId('cancel-task');
    await user.click(btn);
    await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.path === '/api/tasks/T-1/cancel')).toBe(true));
  });
});

describe('[TP] 附件画廊 inline/attachment 分支', () => {
  beforeEach(() => {
    localStorage.clear();
    tpInstallWebSocket();
  });

  it('image/png（INLINE_PREVIEW_MIMES 白名单内）→ inline <img>（认证 blob objectURL），无下载按钮', async () => {
    localStorage.setItem(TOKEN_KEY, 'tok-tp');
    const { calls } = renderDetail(
      detailWithArtifact(tpArtifact({ id: 300, mime_type: 'image/png', kind: 'screenshot', filename: 'shot.png' }), [137, 80, 78, 71]),
    );
    const img = await screen.findByTestId('artifact-img-300');
    expect(img).toHaveAttribute('src', 'blob:mock-object-url');
    expect(screen.queryByTestId('artifact-download-300')).toBeNull();
    const dl = calls.find((c) => c.path === '/api/artifacts/300');
    expect(dl?.headers.Authorization).toBe('Bearer tok-tp');
  });

  it('image/svg+xml（可携带脚本，白名单外）→ 一律 attachment 下载按钮，不渲染 <img>（PRD F5/H4）', async () => {
    renderDetail(
      detailWithArtifact(tpArtifact({ id: 301, filename: 'evil.svg', mime_type: 'image/svg+xml', kind: 'other' }), [60, 115, 118]),
    );
    expect(await screen.findByTestId('artifact-download-301')).toBeInTheDocument();
    expect(screen.queryByTestId('artifact-img-301')).toBeNull();
  });

  it('application/pdf → attachment 按钮；点击下载 → 认证取回 blob + anchor.download=filename（不依赖响应头）', async () => {
    const user = userEvent.setup();
    localStorage.setItem(TOKEN_KEY, 'tok-tp');
    const capturedAnchors: HTMLAnchorElement[] = [];
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      capturedAnchors.push(this);
    });
    const { calls } = renderDetail(
      detailWithArtifact(tpArtifact({ id: 302, filename: '报告 v1.pdf', mime_type: 'application/pdf', kind: 'document' }), [37, 80, 68, 70]),
    );
    const dlBtn = await screen.findByTestId('artifact-download-302');
    expect(dlBtn).toHaveTextContent('报告 v1.pdf');
    await user.click(dlBtn);
    await waitFor(() => expect(capturedAnchors).toHaveLength(1));
    expect(capturedAnchors[0]?.download).toBe('报告 v1.pdf');
    expect(capturedAnchors[0]?.href).toBe('blob:mock-object-url');
    expect(calls.find((c) => c.path === '/api/artifacts/302')?.headers.Authorization).toBe('Bearer tok-tp');
    clickSpy.mockRestore();
  });

  it('WS task.artifact 帧（摘要无 mime_type）→ 重拉附件列表以决定 inline/attachment', async () => {
    const store = makeTestStore();
    const base = tpDetailRoutes({ task: { status: 'running' }, artifacts: [] });
    const { calls } = renderDetail(
      (call) => {
        if (call.method === 'GET' && call.path.startsWith('/api/artifacts?')) {
          return { body: { artifacts: [tpArtifact({ id: 303, filename: 'new.png', mime_type: 'image/png' })] } };
        }
        if (call.method === 'GET' && call.path === '/api/artifacts/303') {
          return { raw: new Response(new Uint8Array([137, 80, 78, 71]), { status: 200 }) };
        }
        return base(call);
      },
      store,
    );
    await screen.findByTestId('task-detail');
    store.connect();
    await waitFor(() => expect(TpMockWebSocket.instances).toHaveLength(1));
    tpLastSocket().simulateOpen();
    const before = calls.filter((c) => c.path.startsWith('/api/artifacts?')).length;
    tpLastSocket().simulateMessage({
      type: 'task.artifact',
      task_id: 'T-1',
      artifact: { id: 303, filename: 'new.png', kind: 'screenshot', size: 10 },
    });
    await waitFor(() => expect(calls.filter((c) => c.path.startsWith('/api/artifacts?')).length).toBeGreaterThan(before));
    // 重拉后 inline png 出现缩略图
    expect(await screen.findByTestId('artifact-img-303')).toBeInTheDocument();
    store.disconnect();
  });

  it('他任务 task.artifact 帧 → 不触发本任务附件重拉', async () => {
    const store = makeTestStore();
    const base = tpDetailRoutes({ task: { status: 'running' }, artifacts: [] });
    const { calls } = renderDetail(base, store);
    await screen.findByTestId('task-detail');
    store.connect();
    await waitFor(() => expect(TpMockWebSocket.instances).toHaveLength(1));
    tpLastSocket().simulateOpen();
    const before = calls.filter((c) => c.path.startsWith('/api/artifacts?')).length;
    tpLastSocket().simulateMessage({
      type: 'task.artifact',
      task_id: 'T-OTHER',
      artifact: { id: 304, filename: 'x.png', kind: 'screenshot', size: 1 },
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(calls.filter((c) => c.path.startsWith('/api/artifacts?')).length).toBe(before);
    store.disconnect();
  });
});

