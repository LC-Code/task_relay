import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AgentsPage } from '../../src/pages/AgentsPage';
import { AuthProvider } from '../../src/state/auth';
import { ApiClient } from '../../src/api/client';
import { SocketProvider } from '../../src/ws/context';
import { UserSocketStore } from '../../src/ws/socket';
import { MockWebSocket, lastSocket } from '../helpers/mockSocket';
import { fakeApi, routeTable, type FakeHandler } from '../helpers/fakeApi';
import { agent, project } from '../helpers/fixtures';

const TOKEN = 'tr_secret_token_value_9000';
const RESET_TOKEN = 'tr_reset_token_value_9000';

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
    'POST /api/agents/10/reset-key': { status: 201, body: { token: RESET_TOKEN } },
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

async function openCreateModal(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  await user.click(screen.getByTestId('agent-create-open'));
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

  it('名称列带首字母圆点头像（T-95：字母=首字符大写）', async () => {
    renderAgents(agentsRoutes());
    const row = await screen.findByTestId('agent-row-10');
    const avatar = within(row).getByTestId('agent-avatar-10');
    expect(avatar).toHaveTextContent('A'); // agent-one → A
  });

  it('创建表单在弹窗内：默认隐藏，点击「创建 Agent」后出现', async () => {
    const user = userEvent.setup();
    renderAgents(agentsRoutes());
    await screen.findByTestId('agent-row-10');
    expect(screen.queryByTestId('agent-name')).toBeNull();
    await openCreateModal(user);
    expect(screen.getByTestId('agent-create-modal')).toBeInTheDocument();
    expect(screen.getByTestId('agent-name')).toBeInTheDocument();
  });

  it('创建 Agent → 一次性 token 面板：明文 token + 复制按钮 + 「仅展示一次」警告', async () => {
    const user = userEvent.setup();
    // 注意：userEvent.setup() 会替换 navigator.clipboard → spy 必须在 setup 之后安装
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    renderAgents(agentsRoutes());
    await screen.findByTestId('agent-row-10');
    await openCreateModal(user);
    await user.type(screen.getByTestId('agent-name'), 'new-agent');
    await user.selectOptions(screen.getByTestId('agent-project'), '1');
    await user.click(screen.getByTestId('agent-create-submit'));
    const panel = await screen.findByTestId('agent-token-panel');
    expect(within(panel).getByTestId('agent-token-value')).toHaveTextContent(TOKEN);
    expect(panel).toHaveTextContent('仅展示一次');
    await user.click(within(panel).getByTestId('agent-token-copy'));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(TOKEN));
  });

  it('创建成功后弹窗关闭', async () => {
    const user = userEvent.setup();
    renderAgents(agentsRoutes());
    await screen.findByTestId('agent-row-10');
    await openCreateModal(user);
    await user.type(screen.getByTestId('agent-name'), 'new-agent');
    await user.selectOptions(screen.getByTestId('agent-project'), '1');
    await user.click(screen.getByTestId('agent-create-submit'));
    await screen.findByTestId('agent-token-panel');
    expect(screen.queryByTestId('agent-create-modal')).toBeNull();
  });

  it('token 不持久化：卸载重挂载（模拟刷新）后不再显示，列表仍显示掩码', async () => {
    const user = userEvent.setup();
    const first = renderAgents(agentsRoutes({ created: true }));
    await openCreateModal(user);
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

  it('重置 Key → 确认对话框提示旧 Key 失效；确认后 POST reset-key 并一次性展示新 token', async () => {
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
    await user.click(screen.getByTestId('agent-reset-10'));
    const confirm = await screen.findByTestId('agent-reset-confirm');
    expect(confirm).toHaveTextContent('失效');
    await user.click(within(confirm).getByTestId('agent-reset-confirm-yes'));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.path === '/api/agents/10/reset-key')).toBe(true));
    const panel = await screen.findByTestId('agent-token-panel');
    expect(within(panel).getByTestId('agent-token-value')).toHaveTextContent(RESET_TOKEN);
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
    await openCreateModal(user);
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
    await openCreateModal(user);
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
    await openCreateModal(user);
    await user.type(screen.getByTestId('agent-name'), 'new-agent');
    await user.selectOptions(screen.getByTestId('agent-project'), '1');
    await user.click(screen.getByTestId('agent-create-submit'));
    const panel = await screen.findByTestId('agent-token-panel');
    await user.click(within(panel).getByTestId('agent-token-copy'));
    await waitFor(() => expect(screen.getByTestId('agent-token-panel')).toBeInTheDocument());
  });

  it('接入弹窗按 agent 组装命令：project-id/host 自动填充，粘贴 key 生效，复制按钮写入完整命令', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    renderAgents(agentsRoutes());
    await screen.findByTestId('agent-row-10');
    await user.click(screen.getByTestId('agent-connect-10'));
    const modal = await screen.findByTestId('agent-connect-modal');
    const pre = within(modal).getByTestId('agent-connect-command');
    expect(pre).toHaveTextContent('--project-id 1');
    expect(pre).toHaveTextContent('--src http://localhost:3000');
    expect(pre).toHaveTextContent('--hub ws://localhost:3000');
    await user.type(within(modal).getByTestId('agent-connect-key'), 'tr_paste_key_1');
    expect(pre).toHaveTextContent('--token tr_paste_key_1');
    expect(pre).toHaveTextContent('Bearer tr_paste_key_1');
    await user.click(within(modal).getByTestId('agent-connect-copy'));
    await waitFor(() => expect(writeText).toHaveBeenCalled());
    expect(writeText.mock.calls[0]?.[0]).toContain('--token tr_paste_key_1');
  });

  it('接入指导按 OS 分栏：Linux/macOS/Windows 切换', async () => {
    const user = userEvent.setup();
    renderAgents(agentsRoutes());
    const guide = await screen.findByTestId('agent-onboarding');
    expect(within(guide).getByTestId('guide-tab-linux')).toBeInTheDocument();
    // 负向断言限定在 OS 步骤区（提示词模板全局可见，含 systemd 属合法内容）
    const steps = within(guide).getByTestId('guide-os-steps');
    expect(steps).toHaveTextContent('systemd');
    await user.click(within(guide).getByTestId('guide-tab-mac'));
    expect(steps).toHaveTextContent('launchd');
    expect(steps).not.toHaveTextContent('systemd');
    await user.click(within(guide).getByTestId('guide-tab-windows'));
    expect(steps).toHaveTextContent('WSL2');
    expect(steps).not.toHaveTextContent('launchd');
  });

  it('接入弹窗 workdir 默认带入项目目录路径', async () => {
    const user = userEvent.setup();
    fakeApi(
      routeTable({
        'GET /api/projects': { body: { projects: [project({ id: 1, repo_path: '/srv/repos/proj-a' })] } },
        'GET /api/agents': { body: { agents: [agent({ id: 10, project_id: 1 })] } },
        'GET /api/agents/10/token': { body: { token: 'tr_x' } },
      }),
    );
    render(
      <SocketProvider store={null}>
        <AuthProvider client={new ApiClient()}>
          <AgentsPage />
        </AuthProvider>
      </SocketProvider>,
    );
    await screen.findByTestId('agent-row-10');
    await user.click(screen.getByTestId('agent-connect-10'));
    const modal = await screen.findByTestId('agent-connect-modal');
    expect(within(modal).getByTestId('agent-connect-workdir')).toHaveValue('/srv/repos/proj-a');
    expect(within(modal).getByTestId('agent-connect-command')).toHaveTextContent('--workdir /srv/repos/proj-a');
  });

  it('创建表单选择项目后显示项目目录路径', async () => {
    const user = userEvent.setup();
    renderAgents(agentsRoutes());
    await screen.findByTestId('agent-row-10');
    await openCreateModal(user);
    expect(screen.queryByTestId('agent-project-path')).toBeNull();
    await user.selectOptions(screen.getByTestId('agent-project'), '1');
    expect(screen.getByTestId('agent-project-path')).toHaveTextContent('/srv/repos/a');
  });

  it('接入弹窗自动取回 Key：端点可用时免粘贴', async () => {
    const user = userEvent.setup();
    fakeApi(
      routeTable({
        'GET /api/projects': { body: { projects: [project({ id: 1 })] } },
        'GET /api/agents': { body: { agents: [agent({ id: 10 })] } },
        'GET /api/agents/10/token': { body: { token: 'tr_fetched_key_1' } },
      }),
    );
    render(
      <SocketProvider store={null}>
        <AuthProvider client={new ApiClient()}>
          <AgentsPage />
        </AuthProvider>
      </SocketProvider>,
    );
    await screen.findByTestId('agent-row-10');
    await user.click(screen.getByTestId('agent-connect-10'));
    const modal = await screen.findByTestId('agent-connect-modal');
    await waitFor(() => expect(within(modal).getByTestId('agent-connect-key')).toHaveValue('tr_fetched_key_1'));
  });

  it('Key 不可恢复（409）→ 提示手动粘贴或重置，输入框留空可编辑', async () => {
    const user = userEvent.setup();
    fakeApi(
      routeTable({
        'GET /api/projects': { body: { projects: [project({ id: 1 })] } },
        'GET /api/agents': { body: { agents: [agent({ id: 10 })] } },
        'GET /api/agents/10/token': { status: 409, body: { error: 'token_not_recoverable' } },
      }),
    );
    render(
      <SocketProvider store={null}>
        <AuthProvider client={new ApiClient()}>
          <AgentsPage />
        </AuthProvider>
      </SocketProvider>,
    );
    await screen.findByTestId('agent-row-10');
    await user.click(screen.getByTestId('agent-connect-10'));
    const modal = await screen.findByTestId('agent-connect-modal');
    await waitFor(() => expect(modal).toHaveTextContent('重置'));
    expect(within(modal).getByTestId('agent-connect-key')).toHaveValue('');
  });

  it('接入弹窗一键复制接入提示词（含安装/验证指令与取回的 Key）', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn(async (_t: string) => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    fakeApi(
      routeTable({
        'GET /api/projects': { body: { projects: [project({ id: 1 })] } },
        'GET /api/agents': { body: { agents: [agent({ id: 10 })] } },
        'GET /api/agents/10/token': { body: { token: 'tr_fetched_key_1' } },
      }),
    );
    render(
      <SocketProvider store={null}>
        <AuthProvider client={new ApiClient()}>
          <AgentsPage />
        </AuthProvider>
      </SocketProvider>,
    );
    await screen.findByTestId('agent-row-10');
    await user.click(screen.getByTestId('agent-connect-10'));
    const modal = await screen.findByTestId('agent-connect-modal');
    await waitFor(() => expect(within(modal).getByTestId('agent-connect-key')).toHaveValue('tr_fetched_key_1'));
    await user.click(within(modal).getByTestId('agent-connect-prompt-copy'));
    await waitFor(() => expect(writeText).toHaveBeenCalled());
    const prompt = writeText.mock.calls[0]?.[0] ?? '';
    expect(prompt).toContain('install.mjs');
    expect(prompt).toContain('tr_fetched_key_1');
    expect(prompt).toContain('systemctl');
  });

  it('主界面指导展示提示词模板（占位符版，端口对齐 8082）', async () => {
    renderAgents(agentsRoutes());
    const guide = await screen.findByTestId('agent-onboarding');
    expect(within(guide).getByTestId('agent-guide-prompt-template')).toHaveTextContent('<Agent Key>');
    expect(within(guide).getByTestId('agent-guide-prompt-template')).toHaveTextContent(':8082');
  });

  it('接入弹窗双形态切换：Manager 形态命令与提示词随形态重组，切回恢复单 Agent', async () => {
    const user = userEvent.setup();
    renderAgents(agentsRoutes());
    await screen.findByTestId('agent-row-10');
    await user.click(screen.getByTestId('agent-connect-10'));
    const modal = await screen.findByTestId('agent-connect-modal');
    // 缺省单 Agent 形态
    expect(within(modal).getByTestId('agent-connect-command')).toHaveTextContent('install.mjs');
    expect(within(modal).getByTestId('agent-connect-prompt-text')).toHaveTextContent('install.mjs');
    // 切 Manager 形态：命令 = manager-install.sh + tarball 预下载 + key 注入；提示词 = Manager 自接入
    await user.click(within(modal).getByTestId('agent-connect-form-manager'));
    const cmd = within(modal).getByTestId('agent-connect-command');
    expect(cmd).toHaveTextContent('/install/manager-install.sh');
    expect(cmd).toHaveTextContent('/install/agent-src.tgz');
    expect(cmd).toHaveTextContent('--keys "agent-10=');
    expect(cmd).not.toHaveTextContent('install.mjs');
    const prompt = within(modal).getByTestId('agent-connect-prompt-text');
    expect(prompt).toHaveTextContent('机器级 Manager');
    expect(prompt).toHaveTextContent('taskrelay-manager --add-key agent-10');
    // 切回单 Agent：恢复 install.mjs 命令
    await user.click(within(modal).getByTestId('agent-connect-form-single'));
    expect(within(modal).getByTestId('agent-connect-command')).toHaveTextContent('--project-id 1');
    expect(within(modal).getByTestId('agent-connect-prompt-text')).not.toHaveTextContent('manager-install.sh');
  });

  it('接入指导含机器级 Manager 指导块：安装命令 + taskrelay-manager CLI + 升级对账说明', async () => {
    renderAgents(agentsRoutes());
    const guide = await screen.findByTestId('agent-onboarding');
    const mgr = within(guide).getByTestId('guide-manager');
    expect(mgr).toHaveTextContent('manager-install.sh');
    expect(mgr).toHaveTextContent('taskrelay-manager');
    expect(mgr).toHaveTextContent('--add-key');
    expect(mgr).toHaveTextContent('对账');
  });

  it('编辑弹窗预填并保存（PATCH 后关闭）', async () => {
    const user = userEvent.setup();
    const { calls } = fakeApi(
      routeTable({
        'GET /api/projects': { body: { projects: [project({ id: 1 })] } },
        'GET /api/agents': { body: { agents: [agent({ id: 10 })] } },
        'PATCH /api/agents/10': { status: 200, body: { agent: agent({ id: 10, name: 'renamed' }) } },
        'PUT /api/agents/10/install-config': { status: 204 },
      }),
    );
    render(
      <SocketProvider store={null}>
        <AuthProvider client={new ApiClient()}>
          <AgentsPage />
        </AuthProvider>
      </SocketProvider>,
    );
    await screen.findByTestId('agent-row-10');
    await user.click(screen.getByTestId('agent-edit-10'));
    const modal = await screen.findByTestId('agent-edit-modal');
    expect(within(modal).getByTestId('agent-edit-name')).toHaveValue('agent-one');
    await user.clear(within(modal).getByTestId('agent-edit-name'));
    await user.type(within(modal).getByTestId('agent-edit-name'), 'renamed');
    await user.click(within(modal).getByTestId('agent-edit-submit'));
    await waitFor(() => expect(calls.some((c) => c.method === 'PATCH' && c.path === '/api/agents/10')).toBe(true));
    await waitFor(() => expect(screen.queryByTestId('agent-edit-modal')).toBeNull());
  });

  it('编辑弹窗高级字段：workdir/permission/env/settings 写入 PUT install-config', async () => {
    const user = userEvent.setup();
    const { calls } = fakeApi(
      routeTable({
        'GET /api/projects': { body: { projects: [project({ id: 1 })] } },
        'GET /api/agents': { body: { agents: [agent({ id: 10, workdir: '/srv/old' })] } },
        'PATCH /api/agents/10': { status: 200, body: { agent: agent({ id: 10 }) } },
        'PUT /api/agents/10/install-config': { status: 204 },
      }),
    );
    render(
      <SocketProvider store={null}>
        <AuthProvider client={new ApiClient()}>
          <AgentsPage />
        </AuthProvider>
      </SocketProvider>,
    );
    await screen.findByTestId('agent-row-10');
    await user.click(screen.getByTestId('agent-edit-10'));
    const modal = await screen.findByTestId('agent-edit-modal');
    expect(within(modal).getByTestId('agent-edit-workdir')).toHaveValue('/srv/old');
    await user.clear(within(modal).getByTestId('agent-edit-workdir'));
    await user.type(within(modal).getByTestId('agent-edit-workdir'), '/srv/new');
    await user.selectOptions(within(modal).getByTestId('agent-edit-permission'), 'dontAsk');
    await user.type(within(modal).getByTestId('agent-edit-env'), 'K=V');
    fireEvent.change(within(modal).getByTestId('agent-edit-settings'), { target: { value: '{"model":"m"}' } });
    await user.click(within(modal).getByTestId('agent-edit-submit'));
    await waitFor(() => {
      const put = calls.find((c) => c.method === 'PUT' && c.path === '/api/agents/10/install-config');
      expect(put?.body).toMatchObject({ workdir: '/srv/new', permission_mode: 'dontAsk', env: { K: 'V' }, settings: { model: 'm' } });
    });
  });

  it('接入弹窗提示词直接显示（非折叠，标题常驻）', async () => {
    const user = userEvent.setup();
    fakeApi(
      routeTable({
        'GET /api/projects': { body: { projects: [project({ id: 1 })] } },
        'GET /api/agents': { body: { agents: [agent({ id: 10 })] } },
        'GET /api/agents/10/token': { body: { token: 'tr_fetched_key_1' } },
      }),
    );
    render(
      <SocketProvider store={null}>
        <AuthProvider client={new ApiClient()}>
          <AgentsPage />
        </AuthProvider>
      </SocketProvider>,
    );
    await screen.findByTestId('agent-row-10');
    await user.click(screen.getByTestId('agent-connect-10'));
    const modal = await screen.findByTestId('agent-connect-modal');
    expect(modal).toHaveTextContent('实时生成');
    expect(within(modal).queryByTestId('agent-connect-prompt-text')).toBeInTheDocument();
  });

  it('接入弹窗含提示词预览（文本随 Key 生成）', async () => {
    const user = userEvent.setup();
    fakeApi(
      routeTable({
        'GET /api/projects': { body: { projects: [project({ id: 1 })] } },
        'GET /api/agents': { body: { agents: [agent({ id: 10 })] } },
        'GET /api/agents/10/token': { body: { token: 'tr_fetched_key_1' } },
      }),
    );
    render(
      <SocketProvider store={null}>
        <AuthProvider client={new ApiClient()}>
          <AgentsPage />
        </AuthProvider>
      </SocketProvider>,
    );
    await screen.findByTestId('agent-row-10');
    await user.click(screen.getByTestId('agent-connect-10'));
    const modal = await screen.findByTestId('agent-connect-modal');
    const preview = await within(modal).findByTestId('agent-connect-prompt-text');
    await waitFor(() => expect(preview).toHaveTextContent('tr_fetched_key_1'));
    expect(preview).toHaveTextContent('install.mjs');
    expect(preview).toHaveTextContent('systemctl');
  });

  it('接入弹窗复制：clipboard 不可用走 execCommand 兜底并反馈「已复制」', async () => {
    const user = userEvent.setup();
    Reflect.deleteProperty(navigator, 'clipboard');
    let captured = '';
    const exec = vi.fn(() => {
      // jsdom 的 textarea.select() 不设置 activeElement；execCommand 调用时 textarea 仍在 DOM 中
      captured = document.querySelector('textarea')?.value ?? '';
      return true;
    });
    Object.defineProperty(document, 'execCommand', { value: exec, configurable: true });
    renderAgents(agentsRoutes());
    await screen.findByTestId('agent-row-10');
    await user.click(screen.getByTestId('agent-connect-10'));
    const modal = await screen.findByTestId('agent-connect-modal');
    await user.click(within(modal).getByTestId('agent-connect-copy'));
    await waitFor(() => expect(within(modal).getByTestId('agent-connect-copy')).toHaveTextContent('已复制'));
    expect(exec).toHaveBeenCalledWith('copy');
    expect(captured).toContain('install.mjs');
  });

  it('接入弹窗复制失败 → 按钮反馈「复制失败」并提示手动复制', async () => {
    const user = userEvent.setup();
    Reflect.deleteProperty(navigator, 'clipboard');
    Object.defineProperty(document, 'execCommand', { value: () => false, configurable: true });
    renderAgents(agentsRoutes());
    await screen.findByTestId('agent-row-10');
    await user.click(screen.getByTestId('agent-connect-10'));
    const modal = await screen.findByTestId('agent-connect-modal');
    await user.click(within(modal).getByTestId('agent-connect-copy'));
    await waitFor(() => expect(within(modal).getByTestId('agent-connect-copy')).toHaveTextContent('复制失败'));
    expect(modal).toHaveTextContent('手动选择');
  });

  it('新创建/重置后接入弹窗预填该 agent 的会话 Key', async () => {
    const user = userEvent.setup();
    renderAgents(agentsRoutes({ created: true }));
    await screen.findByTestId('agent-row-11');
    await openCreateModal(user);
    await user.type(screen.getByTestId('agent-name'), 'new-agent');
    await user.selectOptions(screen.getByTestId('agent-project'), '1');
    await user.click(screen.getByTestId('agent-create-submit'));
    await screen.findByTestId('agent-token-panel');
    await user.click(screen.getByTestId('agent-connect-11'));
    expect(screen.getByTestId('agent-connect-key')).toHaveValue(TOKEN);
  });

  it('接入指导：命令带复制按钮且含参数描述', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    renderAgents(agentsRoutes());
    const guide = await screen.findByTestId('agent-onboarding');
    expect(guide).toHaveTextContent('工作目录');
    await user.click(within(guide).getByTestId('guide-copy'));
    await waitFor(() => expect(writeText).toHaveBeenCalled());
    expect(writeText.mock.calls[0]?.[0]).toContain('install.mjs');
    expect(within(guide).getByTestId('guide-copy')).toHaveTextContent('已复制');
  });

  it('列表下方有 Agent 接入中继平台的操作指导', async () => {
    renderAgents(agentsRoutes());
    const guide = await screen.findByTestId('agent-onboarding');
    expect(guide).toHaveTextContent('agent-install.sh');
    expect(guide).toHaveTextContent('--workdir');
    expect(guide).toHaveTextContent('Node');
    expect(guide).toHaveTextContent('curl');
    expect(guide).toHaveTextContent('--src');
  });
  it('Agents 页在线状态经 WS 帧实时更新（免刷新）', async () => {
    const store = new UserSocketStore({
      fetchTicket: async () => 'tk',
      socketFactory: (url) => new MockWebSocket(url) as unknown as WebSocket,
      backoffBaseMs: 5,
    });
    // 上线帧会触发列表重取校准（升级重连后版本/徽章随之刷新）——重取按生产语义返回已落库的 online
    let listCalls = 0;
    fakeApi((call) => {
      if (call.path === '/api/agents') {
        listCalls += 1;
        return { body: { agents: [agent({ id: 10, status: listCalls === 1 ? 'offline' : 'online' })] } };
      }
      if (call.path === '/api/projects') return { body: { projects: [project({ id: 1 })] } };
      return { body: {} };
    });
    render(
      <SocketProvider store={store}>
        <AuthProvider client={new ApiClient()}>
          <AgentsPage />
        </AuthProvider>
      </SocketProvider>,
    );
    await screen.findByTestId('agent-row-10');
    expect(screen.getByTestId('agent-row-10')).toHaveTextContent('离线');
    store.connect();
    await vi.waitFor(() => expect(lastSocket()).toBeTruthy());
    lastSocket().simulateOpen();
    lastSocket().simulateMessage({ type: 'agent.status', agent_id: '10', status: 'online', last_seen_at: '2026-12-20T00:00:00.000Z' });
    await waitFor(() => expect(screen.getByTestId('agent-row-10')).toHaveTextContent('在线'));
  });

  it('表格单元格携带 data-label（移动端卡片化布局的字段名来源）', async () => {
    renderAgents(agentsRoutes());
    const row = await screen.findByTestId('agent-row-10');
    const labels = Array.from(row.querySelectorAll('td'), (td) => td.getAttribute('data-label'));
    expect(labels).toEqual(['名称', 'Key 掩码', '状态', '版本', '最近在线', '完成数', '项目', '本地路径', null]);
  });

});

describe('Agents 页升级可见性（docs/agent-upgrade.md §4，一期）', () => {
  function upgRoutes(agents: Array<Parameters<typeof agent>[0]>): FakeHandler {
    return routeTable({
      'GET /api/projects': { body: { projects: [project({ id: 1, name: 'proj-a' })] } },
      'GET /api/agents': { body: { agents: agents.map((a) => agent(a)) } },
      'GET /api/agents/10/token': { body: { token: 'tr_owner_key_9' } },
    });
  }

  it('latest：版本列展示版本串 + 「最新」徽章；无升级按钮', async () => {
    renderAgents(upgRoutes([{ id: 10, version: '0.2.0+a0ff2ca', upgrade_status: 'latest', needs_upgrade: false }]));
    const row = await screen.findByTestId('agent-row-10');
    expect(within(row).getByTestId('agent-version-10')).toHaveTextContent('0.2.0+a0ff2ca');
    expect(within(row).getByTestId('agent-upgrade-badge-10')).toHaveTextContent('最新');
    expect(screen.queryByTestId('agent-upgrade-10')).toBeNull();
  });

  it('behind + 在线 → 「落后待升级」徽章 + 升级按钮', async () => {
    renderAgents(upgRoutes([{ id: 10, version: '0.1.0', status: 'online', upgrade_status: 'behind', needs_upgrade: true }]));
    const row = await screen.findByTestId('agent-row-10');
    expect(within(row).getByTestId('agent-upgrade-badge-10')).toHaveTextContent('落后待升级');
    expect(screen.getByTestId('agent-upgrade-10')).toBeInTheDocument();
  });

  it('behind + 离线 → 「需手动升级」徽章 + 升级按钮', async () => {
    renderAgents(upgRoutes([{ id: 10, version: '0.1.0', status: 'offline', upgrade_status: 'behind', needs_upgrade: true }]));
    const row = await screen.findByTestId('agent-row-10');
    expect(within(row).getByTestId('agent-upgrade-badge-10')).toHaveTextContent('需手动升级');
    expect(screen.getByTestId('agent-upgrade-10')).toBeInTheDocument();
  });

  it('ahead（本地开发版）/ unknown（从未连接）→ 一期不点亮徽章；version 缺失显示 —', async () => {
    renderAgents(
      upgRoutes([
        { id: 10, version: '0.3.0+x1', upgrade_status: 'ahead', needs_upgrade: false },
        { id: 11, version: null, upgrade_status: 'unknown', needs_upgrade: false },
      ]),
    );
    await screen.findByTestId('agent-row-10');
    expect(screen.queryByTestId('agent-upgrade-badge-10')).toBeNull();
    expect(screen.queryByTestId('agent-upgrade-badge-11')).toBeNull();
    expect(screen.queryByTestId('agent-upgrade-10')).toBeNull();
    expect(screen.queryByTestId('agent-upgrade-11')).toBeNull();
    expect(within(screen.getByTestId('agent-row-11')).getByTestId('agent-version-11')).toHaveTextContent('—');
  });

  it('升级弹窗：组装 --upgrade 幂等升级命令（Key 自动取回带入），复制按钮写入剪贴板', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn(async (_t: string) => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    renderAgents(upgRoutes([{ id: 10, version: '0.1.0', upgrade_status: 'behind', needs_upgrade: true }]));
    await screen.findByTestId('agent-row-10');
    await user.click(screen.getByTestId('agent-upgrade-10'));
    const modal = await screen.findByTestId('agent-upgrade-modal');
    const pre = within(modal).getByTestId('agent-upgrade-command');
    await waitFor(() => expect(pre).toHaveTextContent('--token tr_owner_key_9'));
    expect(pre).toHaveTextContent('--upgrade --src http://localhost:3000');
    expect(pre).toHaveTextContent('Bearer tr_owner_key_9');
    await user.click(within(modal).getByTestId('agent-upgrade-copy'));
    await waitFor(() => expect(writeText).toHaveBeenCalled());
    expect(writeText.mock.calls[0]?.[0]).toContain('--upgrade');
    expect(writeText.mock.calls[0]?.[0]).toContain('--token tr_owner_key_9');
  });

  it('升级弹窗 Key 不可取回（旧行 409）→ 提示手动粘贴，复制按钮禁用直至填入', async () => {
    const user = userEvent.setup();
    fakeApi(
      routeTable({
        'GET /api/projects': { body: { projects: [project({ id: 1 })] } },
        'GET /api/agents': { body: { agents: [agent({ id: 10, upgrade_status: 'behind', needs_upgrade: true })] } },
        'GET /api/agents/10/token': { status: 409, body: { error: 'token_not_recoverable' } },
      }),
    );
    render(
      <SocketProvider store={null}>
        <AuthProvider client={new ApiClient()}>
          <AgentsPage />
        </AuthProvider>
      </SocketProvider>,
    );
    await screen.findByTestId('agent-row-10');
    await user.click(screen.getByTestId('agent-upgrade-10'));
    const modal = await screen.findByTestId('agent-upgrade-modal');
    expect(modal).toHaveTextContent('无法取回');
    expect(within(modal).getByTestId('agent-upgrade-copy')).toBeDisabled();
    await user.type(within(modal).getByTestId('agent-upgrade-key'), 'tr_paste_1');
    expect(within(modal).getByTestId('agent-upgrade-copy')).toBeEnabled();
  });

  it('agent 升级重连上线（WS agent.status online 帧）→ 列表重取校准版本/徽章', async () => {
    const store = new UserSocketStore({
      fetchTicket: async () => 'tk',
      socketFactory: (url) => new MockWebSocket(url) as unknown as WebSocket,
      backoffBaseMs: 5,
    });
    let listCalls = 0;
    fakeApi((call) => {
      if (call.path === '/api/agents') {
        listCalls += 1;
        const first = listCalls === 1;
        return {
          body: {
            agents: [
              agent({
                id: 10,
                version: first ? '0.1.0' : '0.2.0+abc1234',
                upgrade_status: first ? 'behind' : 'latest',
                needs_upgrade: first,
              }),
            ],
          },
        };
      }
      if (call.path === '/api/projects') return { body: { projects: [project({ id: 1 })] } };
      return { body: {} };
    });
    render(
      <SocketProvider store={store}>
        <AuthProvider client={new ApiClient()}>
          <AgentsPage />
        </AuthProvider>
      </SocketProvider>,
    );
    const row = await screen.findByTestId('agent-row-10');
    expect(within(row).getByTestId('agent-upgrade-badge-10')).toHaveTextContent('落后待升级');
    store.connect();
    await vi.waitFor(() => expect(lastSocket()).toBeTruthy());
    lastSocket().simulateOpen();
    lastSocket().simulateMessage({ type: 'agent.status', agent_id: '10', status: 'online', last_seen_at: '2026-12-21T00:00:00.000Z' });
    await waitFor(() => expect(screen.getByTestId('agent-upgrade-badge-10')).toHaveTextContent('最新'));
    await waitFor(() => expect(screen.getByTestId('agent-version-10')).toHaveTextContent('0.2.0+abc1234'));
  });
});
describe('AgentsPage 清除缓存（T-113）', () => {
  function cacheRoutes(over: { caps?: string[]; clearStatus?: number } = {}): FakeHandler {
    return routeTable({
      'GET /api/projects': { body: { projects: [project({ id: 1, name: 'proj-a' })] } },
      'GET /api/agents': { body: { agents: [agent({ id: 10, caps: over.caps ?? ['upgrade', 'inject', 'cache_clear'] })] } },
      'POST /api/agents/10/clear-cache': over.clearStatus
        ? { status: over.clearStatus, body: { error: 'agent_offline' } }
        : { body: { ok: true, freed_bytes: 2 * 1024 * 1024 } },
    });
  }

  it('caps 含 cache_clear → 行内「清除缓存」按钮；点击成功 → 结果横幅提示释放字节数', async () => {
    const user = userEvent.setup();
    renderAgents(cacheRoutes());
    const row = await screen.findByTestId('agent-row-10');
    const btn = within(row).getByTestId('agent-clear-cache-10');
    await user.click(btn);
    const notice = await screen.findByTestId('cache-clear-notice');
    expect(notice).toHaveTextContent('已清除 agent-one 附件缓存');
    expect(notice).toHaveTextContent('2.0 MB');
  });

  it('清除失败 → 横幅展示错误码（form-error 语义）', async () => {
    const user = userEvent.setup();
    renderAgents(cacheRoutes({ clearStatus: 409 }));
    const row = await screen.findByTestId('agent-row-10');
    await user.click(within(row).getByTestId('agent-clear-cache-10'));
    const notice = await screen.findByTestId('cache-clear-notice');
    expect(notice).toHaveTextContent('清除缓存失败：agent_offline');
    expect(notice.className).toContain('form-error');
  });

  it('caps 不含 cache_clear（旧 agent）→ 不显示清除缓存按钮', async () => {
    renderAgents(cacheRoutes({ caps: ['upgrade', 'inject'] }));
    const row = await screen.findByTestId('agent-row-10');
    expect(within(row).queryByTestId('agent-clear-cache-10')).toBeNull();
  });
});

describe('AgentsPage 机器归组与运行形态徽章（T-136）', () => {
  const MANAGED_CAPS = ['upgrade', 'inject', 'cache_clear', 'managed'];
  function machineRoutes(agents: Array<Parameters<typeof agent>[0]>): FakeHandler {
    return routeTable({
      'GET /api/projects': { body: { projects: [project({ id: 1, name: 'proj-a' })] } },
      'GET /api/agents': { body: { agents: agents.map((a) => agent(a)) } },
    });
  }

  it('同 hostname 多 agent 归入同一机器组头行（机器名 + Agent 数），异机分组', async () => {
    renderAgents(
      machineRoutes([
        { id: 10, name: 'w-a', location: 'host-a', caps: MANAGED_CAPS },
        { id: 11, name: 'w-b', location: 'host-b' },
        { id: 12, name: 'w-c', location: 'host-a' },
      ]),
    );
    await screen.findByTestId('agent-row-10');
    expect(screen.getByTestId('agent-group-host-a')).toHaveTextContent('host-a（2 个 Agent）');
    expect(screen.getByTestId('agent-group-host-b')).toHaveTextContent('host-b（1 个 Agent）');
    // 组内行都在对应组头之后（DOM 顺序：组头行先于组内 agent 行）
    const rows = screen.getByTestId('agents-list').querySelectorAll('tbody tr');
    const order = Array.from(rows).map((tr) => tr.getAttribute('data-testid'));
    expect(order.indexOf('agent-group-host-a')).toBeLessThan(order.indexOf('agent-row-10'));
    expect(order.indexOf('agent-group-host-a')).toBeLessThan(order.indexOf('agent-row-12'));
  });

  it('caps 含 managed → 「Manager 托管」徽章；无标记（旧 agent/独立 daemon）→ 缺省「独立运行」', async () => {
    renderAgents(
      machineRoutes([
        { id: 10, caps: MANAGED_CAPS },
        { id: 11, caps: ['upgrade', 'inject', 'cache_clear'] },
        { id: 12 },
      ]),
    );
    await screen.findByTestId('agent-row-10');
    expect(within(screen.getByTestId('agent-row-10')).getByTestId('agent-form-badge-10')).toHaveTextContent('Manager 托管');
    expect(within(screen.getByTestId('agent-row-11')).getByTestId('agent-form-badge-11')).toHaveTextContent('独立运行');
    // caps 字段整体缺失（更早版本 hub 未透出）同样缺省「独立运行」，不显示「未知」
    expect(within(screen.getByTestId('agent-row-12')).getByTestId('agent-form-badge-12')).toHaveTextContent('独立运行');
  });

  it('未连接/无 location → 「未知机器」组（徽章仍按 caps 缺省判定）', async () => {
    renderAgents(machineRoutes([{ id: 10, location: null }, { id: 11, location: '  ' }]));
    await screen.findByTestId('agent-row-10');
    const group = screen.getByTestId('agent-group-unknown');
    expect(group).toHaveTextContent('未知机器（2 个 Agent）');
    expect(within(screen.getByTestId('agent-row-10')).getByTestId('agent-form-badge-10')).toHaveTextContent('独立运行');
  });
});
