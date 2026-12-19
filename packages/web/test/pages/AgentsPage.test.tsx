import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AgentsPage } from '../../src/pages/AgentsPage';
import { AuthProvider } from '../../src/state/auth';
import { ApiClient } from '../../src/api/client';
import { SocketProvider } from '../../src/ws/context';
import { fakeApi, routeTable, type FakeHandler } from '../helpers/fakeApi';
import { agent, project } from '../helpers/fixtures';

const TOKEN = 'tr_secret_token_value_9000';

function agentsRoutes(over: { created?: boolean; deleteStatus?: number } = {}): FakeHandler {
  return routeTable({
    'GET /api/projects': { body: { projects: [project({ id: 1, name: 'proj-a' })] } },
    'GET /api/agents': {
      body: {
        agents: over.created
          ? [agent({ id: 11, name: 'new-agent', key_mask: 'tr_abc…9000' })]
          : [agent({ id: 10 })],
      },
    },
    'POST /api/agents': { status: 201, body: { agent: agent({ id: 11, name: 'new-agent' }), token: TOKEN } },
    'DELETE /api/agents/10': { status: over.deleteStatus ?? 204 },
  });
}

function renderAgents(routes: FakeHandler) {
  fakeApi(routes);
  return render(
    <SocketProvider store={null}>
      <AuthProvider client={new ApiClient()}>
        <AgentsPage />
      </AuthProvider>
    </SocketProvider>,
  );
}

describe('AgentsPage', () => {
  it('列表展示掩码/在线状态/last_seen/done_count', async () => {
    renderAgents(agentsRoutes());
    const row = await screen.findByTestId('agent-row-10');
    expect(row).toHaveTextContent('agent-one');
    expect(row).toHaveTextContent('tr_abc…cdef');
    expect(row).toHaveTextContent('在线');
    expect(row).toHaveTextContent('3');
  });

  it('创建 Agent → 一次性 token 面板：明文 token + 复制按钮 + 「仅展示一次」警告', async () => {
    const user = userEvent.setup();
    // 注意：userEvent.setup() 会替换 navigator.clipboard → spy 必须在 setup 之后安装
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    renderAgents(agentsRoutes());
    await screen.findByTestId('agent-row-10');
    await user.type(screen.getByTestId('agent-name'), 'new-agent');
    await user.selectOptions(screen.getByTestId('agent-project'), '1');
    await user.click(screen.getByTestId('agent-create-submit'));
    const panel = await screen.findByTestId('agent-token-panel');
    expect(within(panel).getByTestId('agent-token-value')).toHaveTextContent(TOKEN);
    expect(panel).toHaveTextContent('仅展示一次');
    await user.click(within(panel).getByTestId('agent-token-copy'));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(TOKEN));
  });

  it('token 不持久化：卸载重挂载（模拟刷新）后不再显示，列表仍显示掩码', async () => {
    const user = userEvent.setup();
    const first = renderAgents(agentsRoutes({ created: true }));
    await user.type(screen.getByTestId('agent-name'), 'new-agent');
    await user.selectOptions(screen.getByTestId('agent-project'), '1');
    await user.click(screen.getByTestId('agent-create-submit'));
    await screen.findByTestId('agent-token-panel');
    first.unmount();

    renderAgents(agentsRoutes({ created: true }));
    await screen.findByTestId('agent-row-11');
    expect(screen.queryByTestId('agent-token-panel')).toBeNull();
    expect(screen.queryByText(TOKEN)).toBeNull();
    expect(screen.getByTestId('agent-row-11')).toHaveTextContent('tr_abc…9000');
  });

  it('删除 → 确认对话框提示 running 任务转 interrupted；确认后 DELETE', async () => {
    const user = userEvent.setup();
    const { calls } = fakeApi(agentsRoutes());
    render(
      <SocketProvider store={null}>
        <AuthProvider client={new ApiClient()}>
          <AgentsPage />
        </AuthProvider>
      </SocketProvider>,
    );
    await screen.findByTestId('agent-row-10');
    await user.click(screen.getByTestId('agent-delete-10'));
    const confirm = await screen.findByTestId('agent-delete-confirm');
    expect(confirm).toHaveTextContent('interrupted');
    await user.click(within(confirm).getByTestId('agent-delete-confirm-yes'));
    await waitFor(() => expect(calls.some((c) => c.method === 'DELETE' && c.path === '/api/agents/10')).toBe(true));
  });

  it('删除确认可取消（不发 DELETE）', async () => {
    const user = userEvent.setup();
    const { calls } = fakeApi(agentsRoutes());
    render(
      <SocketProvider store={null}>
        <AuthProvider client={new ApiClient()}>
          <AgentsPage />
        </AuthProvider>
      </SocketProvider>,
    );
    await screen.findByTestId('agent-row-10');
    await user.click(screen.getByTestId('agent-delete-10'));
    const confirm = await screen.findByTestId('agent-delete-confirm');
    await user.click(within(confirm).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByTestId('agent-delete-confirm')).toBeNull());
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
  });

  it('名称为空 → 前端校验，不发 POST', async () => {
    const user = userEvent.setup();
    const { calls } = fakeApi(agentsRoutes());
    render(
      <SocketProvider store={null}>
        <AuthProvider client={new ApiClient()}>
          <AgentsPage />
        </AuthProvider>
      </SocketProvider>,
    );
    await screen.findByTestId('agent-row-10');
    await user.selectOptions(screen.getByTestId('agent-project'), '1');
    await user.click(screen.getByTestId('agent-create-submit'));
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('创建失败（400）→ 表单错误显示后端 code', async () => {
    const user = userEvent.setup();
    fakeApi(
      routeTable({
        'GET /api/projects': { body: { projects: [project({ id: 1 })] } },
        'GET /api/agents': { body: { agents: [] } },
        'POST /api/agents': { status: 400, body: { error: 'invalid_request' } },
      }),
    );
    render(
      <SocketProvider store={null}>
        <AuthProvider client={new ApiClient()}>
          <AgentsPage />
        </AuthProvider>
      </SocketProvider>,
    );
    await user.type(screen.getByTestId('agent-name'), 'x');
    await user.selectOptions(screen.getByTestId('agent-project'), '1');
    await user.click(screen.getByTestId('agent-create-submit'));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('invalid_request'));
  });

  it('删除失败（500）→ 错误横幅且对话框关闭', async () => {
    const user = userEvent.setup();
    fakeApi((call) => {
      if (call.method === 'GET' && call.path === '/api/projects') return { body: { projects: [project({ id: 1 })] } };
      if (call.method === 'GET' && call.path === '/api/agents') return { body: { agents: [agent({ id: 10 })] } };
      if (call.method === 'DELETE') return { status: 500, body: { error: 'internal_error' } };
      return { status: 404, body: { error: 'not_found' } };
    });
    render(
      <SocketProvider store={null}>
        <AuthProvider client={new ApiClient()}>
          <AgentsPage />
        </AuthProvider>
      </SocketProvider>,
    );
    await user.click(await screen.findByTestId('agent-delete-10'));
    await user.click(screen.getByTestId('agent-delete-confirm-yes'));
    await waitFor(() => expect(screen.getByTestId('agents-page')).toHaveTextContent('internal_error'));
    await waitFor(() => expect(screen.queryByTestId('agent-delete-confirm')).toBeNull());
  });

  it('剪贴板不可用 → 复制静默失败不崩溃', async () => {
    const user = userEvent.setup();
    // userEvent.setup() 会装回自己的 clipboard 实现；删除后 TokenReveal 走 catch 分支
    Reflect.deleteProperty(navigator, 'clipboard');
    renderAgents(agentsRoutes({ created: true }));
    await user.type(screen.getByTestId('agent-name'), 'new-agent');
    await user.selectOptions(screen.getByTestId('agent-project'), '1');
    await user.click(screen.getByTestId('agent-create-submit'));
    const panel = await screen.findByTestId('agent-token-panel');
    await user.click(within(panel).getByTestId('agent-token-copy'));
    await waitFor(() => expect(screen.getByTestId('agent-token-panel')).toBeInTheDocument());
  });
});