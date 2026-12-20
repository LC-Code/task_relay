/**
 * 第三方验收：Agent 创建一次性 token（team-lead 验收清单第 4 项；PRD F2「API Key 创建时
 * 一次性展示明文，此后仅掩码列表」；client-connection §1.1「明文 Key 仅创建时一次性展示」）。
 * 对抗点：token 仅存内存（不落 localStorage/sessionStorage/任何持久面）；刷新（卸载重挂载）
 * 与面板关闭后不再出现；列表接口/渲染只暴露 key_mask。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AgentsPage } from '../../src/pages/AgentsPage';
import { AuthProvider } from '../../src/state/auth';
import { ApiClient } from '../../src/api/client';
import { SocketProvider } from '../../src/ws/context';
import { tpAgent, tpFakeApi, tpProject, type TpCall } from './tp-harness';

const ONETIME_TOKEN = 'tr_TP_ONETIME_SECRET_9f3a2b7c4d5e6f801234';

function agentsRoutes(created: boolean, calls: TpCall[]): Parameters<typeof tpFakeApi>[0] {
  return (call) => {
    calls.push(call);
    if (call.method === 'POST' && call.path === '/api/agents') {
      return {
        status: 201,
        body: { agent: tpAgent({ id: 11, name: 'agent-new' }), token: ONETIME_TOKEN },
      };
    }
    if (call.method === 'GET' && call.path === '/api/agents') {
      return { body: { agents: created ? [tpAgent({ id: 11, name: 'agent-new', key_mask: 'tr_abc…3456' })] : [] } };
    }
    if (call.method === 'GET' && call.path === '/api/projects') {
      return { body: { projects: [tpProject({ id: 1, name: 'proj-a' })] } };
    }
    return { status: 404, body: { error: 'not_found' } };
  };
}

function renderAgents() {
  return render(
    <SocketProvider store={null}>
      <AuthProvider client={new ApiClient()}>
        <AgentsPage />
      </AuthProvider>
    </SocketProvider>,
  );
}

async function createAgent(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByTestId('agent-create-open'));
  await user.type(screen.getByTestId('agent-name'), 'agent-new');
  await user.selectOptions(screen.getByTestId('agent-project'), '1');
  await user.click(screen.getByTestId('agent-create-submit'));
  await screen.findByTestId('agent-token-panel');
}

describe('[TP] Agent 一次性 token', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('创建成功 → 明文 token 面板展示一次（含「仅展示一次」警告与复制按钮）', async () => {
    const user = userEvent.setup();
    tpFakeApi(agentsRoutes(false, []));
    renderAgents();
    await screen.findByTestId('agents-list');
    await createAgent(user);
    expect(screen.getByTestId('agent-token-value')).toHaveTextContent(ONETIME_TOKEN);
    expect(screen.getByTestId('agent-token-panel')).toHaveTextContent('仅展示一次');
    expect(screen.getByTestId('agent-token-copy')).toBeInTheDocument();
  });

  it('token 不落任何持久存储面（localStorage 全键扫描不含明文）', async () => {
    const user = userEvent.setup();
    tpFakeApi(agentsRoutes(false, []));
    renderAgents();
    await screen.findByTestId('agents-list');
    await createAgent(user);
    expect(screen.getByTestId('agent-token-value')).toHaveTextContent(ONETIME_TOKEN);
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i) ?? '';
      expect(localStorage.getItem(key)).not.toContain(ONETIME_TOKEN);
      expect(key).not.toContain(ONETIME_TOKEN);
    }
  });

  it('关闭面板 → token 消失；此后页面任何文本不再包含明文', async () => {
    const user = userEvent.setup();
    tpFakeApi(agentsRoutes(false, []));
    renderAgents();
    await screen.findByTestId('agents-list');
    await createAgent(user);
    await user.click(within(screen.getByTestId('agent-token-panel')).getByRole('button', { name: /我已保存/ }));
    await waitFor(() => expect(screen.queryByTestId('agent-token-panel')).toBeNull());
    expect(document.body.textContent).not.toContain(ONETIME_TOKEN);
  });

  it('模拟刷新（卸载重挂载）→ token 不再出现；列表仅显示 key_mask 掩码', async () => {
    const user = userEvent.setup();
    const calls: TpCall[] = [];
    const handler = agentsRoutes(true, calls);
    tpFakeApi(handler);
    const view = renderAgents();
    await screen.findByTestId('agents-list');
    await createAgent(user);
    expect(screen.getByTestId('agent-token-value')).toHaveTextContent(ONETIME_TOKEN);
    // 卸载 = 页面刷新/路由离开：组件内存态全部丢弃
    view.unmount();
    // 重挂载（新会话视图，list 已含新 agent）
    tpFakeApi(handler);
    renderAgents();
    await screen.findByTestId('agents-list');
    await waitFor(() => expect(screen.getByTestId('agent-row-11')).toBeInTheDocument());
    expect(screen.queryByTestId('agent-token-panel')).toBeNull();
    expect(screen.queryByTestId('agent-token-value')).toBeNull();
    expect(document.body.textContent).not.toContain(ONETIME_TOKEN);
    // 列表行只展示掩码
    const row = screen.getByTestId('agent-row-11');
    expect(row).toHaveTextContent('tr_abc…3456');
    expect(row.textContent).not.toContain(ONETIME_TOKEN);
    // POST /api/agents 恰好一次（刷新不重复创建）
    expect(calls.filter((c) => c.method === 'POST' && c.path === '/api/agents')).toHaveLength(1);
  });

  it('创建失败（400 invalid_request）→ 无 token 面板，表单错误显示后端 code', async () => {
    const user = userEvent.setup();
    tpFakeApi((call) => {
      if (call.method === 'POST' && call.path === '/api/agents') return { status: 400, body: { error: 'invalid_request' } };
      if (call.method === 'GET' && call.path === '/api/agents') return { body: { agents: [] } };
      if (call.method === 'GET' && call.path === '/api/projects') return { body: { projects: [tpProject()] } };
      return { status: 404, body: { error: 'not_found' } };
    });
    renderAgents();
    await screen.findByTestId('agents-list');
    await user.click(screen.getByTestId('agent-create-open'));
    await user.type(screen.getByTestId('agent-name'), 'agent-new');
    await user.selectOptions(screen.getByTestId('agent-project'), '1');
    await user.click(screen.getByTestId('agent-create-submit'));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('invalid_request'));
    expect(screen.queryByTestId('agent-token-panel')).toBeNull();
  });
});