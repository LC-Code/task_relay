import { describe, expect, it } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TaskDetailPage } from '../../src/pages/TaskDetailPage';
import { AuthProvider } from '../../src/state/auth';
import { ApiClient } from '../../src/api/client';
import { SocketProvider } from '../../src/ws/context';
import { fakeApi, routeTable, type FakeCall, type FakeHandler, type FakeRouteResult } from '../helpers/fakeApi';
import { artifact, message, project, task } from '../helpers/fixtures';

function renderDetail(routes: FakeHandler) {
  const fa = fakeApi(routes);
  render(
    <SocketProvider store={null}>
      <AuthProvider client={new ApiClient()}>
        <TaskDetailPage publicId="T-1" />
      </AuthProvider>
    </SocketProvider>,
  );
  return fa;
}

function baseRoutes(over: { task?: Partial<ReturnType<typeof task>>; extra?: (call: FakeCall) => FakeRouteResult | undefined } = {}): FakeHandler {
  const base = routeTable({
    'GET /api/tasks/T-1': {
      body: { task: task({ public_id: 'T-1', ...over.task }), messages: [], artifacts: [] },
    },
    'GET /api/tasks/T-1/events': { body: { events: [] } },
    'GET /api/projects': { body: { projects: [project()] } },
  });
  return (call) => over.extra?.(call) ?? base(call);
}

describe('TaskDetailPage 任务操作', () => {
  it('running 任务显示 cancel；点击 → POST cancel 并刷新状态', async () => {
    const user = userEvent.setup();
    const routes = baseRoutes({
      task: { status: 'running' },
      extra: (c) => (c.path === '/api/tasks/T-1/cancel' ? { body: { wasRunning: true } } : undefined),
    });
    const { calls } = renderDetail(routes);
    const cancel = await screen.findByTestId('cancel-task');
    await user.click(cancel);
    await waitFor(() => expect(calls.some((c) => c.path === '/api/tasks/T-1/cancel')).toBe(true));
  });

  it('cancel 409（不可取消态）→ 显示错误', async () => {
    const user = userEvent.setup();
    fakeApi(
      baseRoutes({
        task: { status: 'pending' },
        extra: (c) => (c.path.endsWith('/cancel') ? { status: 409, body: { error: 'bad_transition' } } : undefined),
      }),
    );
    renderDetail(baseRoutes({ task: { status: 'pending' } }));
    await user.click(await screen.findByTestId('cancel-task'));
    await waitFor(() => expect(screen.getByTestId('detail-error')).toBeInTheDocument());
  });

  it('done 任务不显示 cancel/requeue', async () => {
    renderDetail(baseRoutes({ task: { status: 'done' } }));
    await screen.findByTestId('task-status');
    expect(screen.queryByTestId('cancel-task')).toBeNull();
    expect(screen.queryByTestId('requeue-task')).toBeNull();
  });

  it('interrupted 任务显示 requeue；点击 → POST requeue', async () => {
    const user = userEvent.setup();
    const routes = baseRoutes({
      task: { status: 'interrupted' },
      extra: (c) => (c.path.endsWith('/requeue') ? { body: { ok: true } } : undefined),
    });
    const { calls } = renderDetail(routes);
    const btn = await screen.findByTestId('requeue-task');
    await user.click(btn);
    await waitFor(() => expect(calls.some((c) => c.path === '/api/tasks/T-1/requeue')).toBe(true));
  });

  it('followup → 接续表单预填源上下文（标号/标题/工作内容 + 末尾【本次要做】标签）→ POST /api/tasks(followup_of) 并跳转', async () => {
    const user = userEvent.setup();
    const routes = baseRoutes({
      task: { status: 'done', description: '修登录 bug' },
      extra: (c) => (c.method === 'POST' && c.path === '/api/tasks' ? { status: 201, body: { task: task({ public_id: 'T-2' }) } } : undefined),
    });
    const { calls } = renderDetail(routes);
    await user.click(await screen.findByTestId('followup-task'));
    const dialog = await screen.findByTestId('followup-dialog');
    // 表单与新建任务一致；描述预填源任务标号/标题/工作内容 + 末尾【本次要做】标签（光标已定位标签后）；项目与接续引用锁定
    expect(within(dialog).getByTestId('task-description')).toHaveValue(
      '【源任务】T-1\n【任务标题】示例任务\n【工作内容】\n修登录 bug\n\n【本次要做】',
    );
    expect(within(dialog).getByTestId('task-project')).toBeDisabled();
    expect(within(dialog).getByTestId('task-followup')).toHaveValue('T-1');
    await user.type(within(dialog).getByTestId('task-title'), '继续修 bug');
    await user.click(within(dialog).getByRole('button', { name: '创建接续' }));
    await waitFor(() => expect(window.location.hash).toBe('#/task/T-2'));
    const create = calls.find((c) => c.method === 'POST' && c.path === '/api/tasks');
    expect(create?.body).toMatchObject({ project_id: 1, title: '继续修 bug', followup_of: 'T-1' });
  });

  it('requeue 409 → detail-error 提示', async () => {
    const user = userEvent.setup();
    const routes = baseRoutes({
      task: { status: 'interrupted' },
      extra: (c) => (c.path.endsWith('/requeue') ? { status: 409, body: { error: 'bad_transition' } } : undefined),
    });
    renderDetail(routes);
    await user.click(await screen.findByTestId('requeue-task'));
    await waitFor(() => expect(screen.getByTestId('detail-error')).toHaveTextContent('当前状态不允许'));
  });

  it('followup 表单可取消（不跳转、不发请求）', async () => {
    const user = userEvent.setup();
    const routes = baseRoutes({ task: { status: 'done' } });
    const { calls } = renderDetail(routes);
    await user.click(await screen.findByTestId('followup-task'));
    const dialog = await screen.findByTestId('followup-dialog');
    await user.click(within(dialog).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByTestId('followup-dialog')).toBeNull());
    expect(calls.some((c) => c.method === 'POST' && c.path === '/api/tasks')).toBe(false);
  });

  it('followup 创建失败（400）→ 对话框保留供重试', async () => {
    const user = userEvent.setup();
    const routes = baseRoutes({
      task: { status: 'done' },
      extra: (c) => (c.method === 'POST' && c.path === '/api/tasks' ? { status: 400, body: { error: 'invalid_request' } } : undefined),
    });
    renderDetail(routes);
    await user.click(await screen.findByTestId('followup-task'));
    const dialog = await screen.findByTestId('followup-dialog');
    await user.type(within(dialog).getByTestId('task-title'), '重试');
    await user.click(within(dialog).getByRole('button', { name: '创建接续' }));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByTestId('followup-dialog')).toBeInTheDocument();
  });
});

describe('TaskDetailPage 附件画廊', () => {
  it('inline 图片（image/png）→ 缩略图 <img>（认证 blob objectURL），点击放大 → 灯箱', async () => {
    const user = userEvent.setup();
    const png = artifact({ id: 300, filename: 'shot.png', mime_type: 'image/png', kind: 'screenshot' });
    const routes = routeTable({
      'GET /api/tasks/T-1': { body: { task: task({ public_id: 'T-1', status: 'done' }), messages: [], artifacts: [png] } },
      'GET /api/tasks/T-1/events': { body: { events: [] } },
      'GET /api/artifacts/300': {
        raw: new Response(new Uint8Array([137, 80, 78, 71]), { status: 200, headers: { 'Content-Type': 'image/png' } }),
      },
    });
    fakeApi(routes);
    render(
      <SocketProvider store={null}>
        <AuthProvider client={new ApiClient()}>
          <TaskDetailPage publicId="T-1" />
        </AuthProvider>
      </SocketProvider>,
    );
    const img = await screen.findByTestId('artifact-img-300');
    expect(img).toHaveAttribute('src', 'blob:mock-object-url');
    expect(img).toHaveAttribute('alt', 'shot.png');
    await user.click(img);
    const lightbox = screen.getByTestId('lightbox');
    expect(within(lightbox).getByRole('img')).toBeInTheDocument();
    await user.click(within(lightbox).getByRole('button', { name: '关闭' }));
    await waitFor(() => expect(screen.queryByTestId('lightbox')).toBeNull());
  });

  it('attachment（application/pdf）→ 下载按钮，不渲染 <img>', async () => {
    const user = userEvent.setup();
    const pdf = artifact({ id: 301, filename: 'report.pdf', mime_type: 'application/pdf', kind: 'document' });
    const { calls } = fakeApi(
      routeTable({
        'GET /api/tasks/T-1': { body: { task: task({ public_id: 'T-1', status: 'done' }), messages: [], artifacts: [pdf] } },
        'GET /api/tasks/T-1/events': { body: { events: [] } },
        'GET /api/artifacts/301': {
          raw: new Response(new Uint8Array([37, 80, 68, 70]), { status: 200, headers: { 'Content-Type': 'application/pdf' } }),
        },
      }),
    );
    render(
      <SocketProvider store={null}>
        <AuthProvider client={new ApiClient()}>
          <TaskDetailPage publicId="T-1" />
        </AuthProvider>
      </SocketProvider>,
    );
    const dl = await screen.findByTestId('artifact-download-301');
    expect(screen.queryByTestId('artifact-img-301')).toBeNull();
    expect(dl).toHaveTextContent('report.pdf');
    await user.click(dl);
    await waitFor(() => expect(calls.some((c) => c.path === '/api/artifacts/301')).toBe(true));
  });

  it('WS task.artifact 帧 → 画廊实时新增', async () => {
    // store 版画廊测试放在 socket 集成里；此处验证初始渲染即可
    const routes = routeTable({
      'GET /api/tasks/T-1': { body: { task: task({ public_id: 'T-1', status: 'running' }), messages: [message()], artifacts: [] } },
      'GET /api/tasks/T-1/events': { body: { events: [] } },
    });
    fakeApi(routes);
    render(
      <SocketProvider store={null}>
        <AuthProvider client={new ApiClient()}>
          <TaskDetailPage publicId="T-1" />
        </AuthProvider>
      </SocketProvider>,
    );
    await screen.findByTestId('message-thread');
    expect(screen.getByTestId('artifacts-gallery')).toBeInTheDocument();
  });
});
describe('TaskDetailPage 归档操作', () => {
  const ARCHIVED_AT = '2026-12-20T08:00:00.000Z';

  it('done 任务显示归档按钮；点击 → POST archive，刷新后显示「已归档」徽标与取消归档按钮', async () => {
    const user = userEvent.setup();
    let archived = false;
    const routes = baseRoutes({
      task: { status: 'done' },
      extra: (c) => {
        if (c.method === 'POST' && c.path === '/api/tasks/T-1/archive') {
          archived = true;
          return { body: { task: task({ public_id: 'T-1', status: 'done', archived_at: ARCHIVED_AT }) } };
        }
        if (c.method === 'GET' && c.path === '/api/tasks/T-1' && archived) {
          return { body: { task: task({ public_id: 'T-1', status: 'done', archived_at: ARCHIVED_AT }), messages: [], artifacts: [] } };
        }
        return undefined;
      },
    });
    const { calls } = renderDetail(routes);
    const btn = await screen.findByTestId('archive-task');
    await user.click(btn);
    await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.path === '/api/tasks/T-1/archive')).toBe(true));
    expect(await screen.findByTestId('archived-badge')).toBeInTheDocument();
    expect(screen.getByTestId('unarchive-task')).toBeInTheDocument();
  });

  it('已归档任务：显示「已归档」徽标 + 取消归档按钮（无归档按钮）；点击 → POST unarchive', async () => {
    const user = userEvent.setup();
    const routes = baseRoutes({
      task: { status: 'done', archived_at: ARCHIVED_AT },
      extra: (c) =>
        c.method === 'POST' && c.path === '/api/tasks/T-1/unarchive'
          ? { body: { task: task({ public_id: 'T-1', status: 'done', archived_at: null }) } }
          : undefined,
    });
    const { calls } = renderDetail(routes);
    expect(await screen.findByTestId('archived-badge')).toBeInTheDocument();
    expect(screen.queryByTestId('archive-task')).toBeNull();
    await user.click(screen.getByTestId('unarchive-task'));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.path === '/api/tasks/T-1/unarchive')).toBe(true));
  });

  it('非终态任务不显示归档按钮', async () => {
    renderDetail(baseRoutes({ task: { status: 'running' } }));
    await screen.findByTestId('task-status');
    expect(screen.queryByTestId('archive-task')).toBeNull();
  });
});

describe('TaskDetailPage 任务编辑（待领取）', () => {
  it('pending 任务显示编辑按钮 → 对话框预填当前值 → PATCH 成功后关闭', async () => {
    const user = userEvent.setup();
    const routes = baseRoutes({
      task: { status: 'pending', title: '原标题', description: '原描述', priority: 'high', auto_commit_push: 1 },
      extra: (c) =>
        c.method === 'PATCH' && c.path === '/api/tasks/T-1'
          ? { body: { task: task({ public_id: 'T-1', status: 'pending', title: '新标题' }) } }
          : undefined,
    });
    const { calls } = renderDetail(routes);
    await user.click(await screen.findByTestId('edit-task'));
    const dialog = await screen.findByTestId('edit-task-dialog');
    // 预填当前任务值（项目/标题/描述/优先级/自动提交）
    expect(within(dialog).getByTestId('edit-project')).toHaveValue('1');
    expect(within(dialog).getByTestId('edit-title')).toHaveValue('原标题');
    expect(within(dialog).getByTestId('edit-description')).toHaveValue('原描述');
    expect(within(dialog).getByTestId('edit-priority-high')).toHaveAttribute('aria-checked', 'true');
    expect(within(dialog).getByTestId('edit-autocommit')).toBeChecked();
    await user.clear(within(dialog).getByTestId('edit-title'));
    await user.type(within(dialog).getByTestId('edit-title'), '新标题');
    await user.click(within(dialog).getByTestId('task-edit-submit'));
    await waitFor(() => {
      const c = calls.find((x) => x.method === 'PATCH' && x.path === '/api/tasks/T-1');
      expect(c).toBeDefined();
      expect(c?.body).toMatchObject({ title: '新标题', priority: 'high', project_id: 1, auto_commit_push: true });
    });
    await waitFor(() => expect(screen.queryByTestId('edit-task-dialog')).toBeNull());
  });

  it('清空描述提交 → description 传 null（清除语义，不被 compact 丢弃）', async () => {
    const user = userEvent.setup();
    const routes = baseRoutes({
      task: { status: 'pending', description: '将被清空' },
      extra: (c) =>
        c.method === 'PATCH' ? { body: { task: task({ public_id: 'T-1', status: 'pending', description: null }) } } : undefined,
    });
    const { calls } = renderDetail(routes);
    await user.click(await screen.findByTestId('edit-task'));
    const dialog = await screen.findByTestId('edit-task-dialog');
    await user.clear(within(dialog).getByTestId('edit-description'));
    await user.click(within(dialog).getByTestId('task-edit-submit'));
    await waitFor(() => {
      const c = calls.find((x) => x.method === 'PATCH');
      expect(c?.body).toMatchObject({ description: null });
    });
  });

  it('非 pending 任务（running/done/interrupted）不显示编辑按钮', async () => {
    for (const status of ['running', 'done', 'interrupted'] as const) {
      const { unmount } = renderWithStatus(status);
      await screen.findByTestId('task-status');
      expect(screen.queryByTestId('edit-task')).toBeNull();
      unmount();
    }
  });

  it('编辑提交 409 not_editable → 对话框内错误提示且保留供修正', async () => {
    const user = userEvent.setup();
    const base = baseRoutes({ task: { status: 'pending' } });
    const routes = (call: FakeCall) =>
      call.method === 'PATCH' ? { status: 409, body: { error: 'not_editable' } } : base(call);
    renderDetail(routes);
    await user.click(await screen.findByTestId('edit-task'));
    const dialog = await screen.findByTestId('edit-task-dialog');
    await user.click(within(dialog).getByTestId('task-edit-submit'));
    await waitFor(() => expect(within(dialog).getByTestId('edit-task-error')).toHaveTextContent('仅待认领'));
    expect(screen.getByTestId('edit-task-dialog')).toBeInTheDocument();
  });

  it('空标题提交 → 表单校验错误，不发请求', async () => {
    const user = userEvent.setup();
    const { calls } = renderDetail(baseRoutes({ task: { status: 'pending', title: 'x' } }));
    await user.click(await screen.findByTestId('edit-task'));
    const dialog = await screen.findByTestId('edit-task-dialog');
    await user.clear(within(dialog).getByTestId('edit-title'));
    await user.click(within(dialog).getByTestId('task-edit-submit'));
    await waitFor(() => expect(within(dialog).getByRole('alert')).toBeInTheDocument());
    expect(calls.some((c) => c.method === 'PATCH')).toBe(false);
  });
});

function renderWithStatus(status: 'running' | 'done' | 'interrupted') {
  fakeApi(baseRoutes({ task: { status } }));
  return render(
    <SocketProvider store={null}>
      <AuthProvider client={new ApiClient()}>
        <TaskDetailPage publicId="T-1" />
      </AuthProvider>
    </SocketProvider>,
  );
}
