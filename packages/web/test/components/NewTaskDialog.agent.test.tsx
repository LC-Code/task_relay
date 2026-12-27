/**
 * T-135 新建任务对话框指定 Agent 选择器（jsdom）：
 * 多在线显示选择器且指定生效；单在线自动绑定隐藏选择器；拉取失败隐藏（系统自选）。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NewTaskDialog } from '../../src/components/NewTaskDialog';
import { ApiClient } from '../../src/api/client';
import { fakeApi } from '../helpers/fakeApi';
import { agent, project } from '../helpers/fixtures';

function renderDialog(agents: unknown[] | 'error'): { calls: ReturnType<typeof fakeApi>['calls'] } {
  const { calls } = fakeApi((call) => {
    if (call.method === 'POST' && call.path === '/api/tasks') {
      return { status: 201, body: { task: { id: 1, public_id: 'T-77', project_id: 1, title: 't', status: 'pending' } } };
    }
    if (call.method === 'GET' && call.path === '/api/agents') {
      return agents === 'error' ? { status: 500, body: { error: 'boom' } } : { body: { agents } };
    }
    return { status: 404, body: { error: 'not_found' } };
  });
  render(<NewTaskDialog projects={[project({ id: 1, name: 'proj-a' })]} client={new ApiClient()} onClose={() => undefined} onCreated={() => undefined} />);
  return { calls };
}

async function fillAndSubmit(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  await user.selectOptions(screen.getByTestId('task-project'), '1');
  await user.type(screen.getByTestId('task-title'), '指定 Agent 任务');
  await user.click(screen.getByTestId('task-create-submit'));
}

beforeEach(() => {
  localStorage.clear();
});

describe('T-135 新建任务指定 Agent', () => {
  it('多在线 → 选择器显示；指定后 body 携带 agent_id', async () => {
    const user = userEvent.setup();
    const { calls } = renderDialog([agent({ id: 10, name: 'agent-x' }), agent({ id: 11, name: 'agent-y' })]);
    await user.selectOptions(screen.getByTestId('task-project'), '1');
    const select = await screen.findByTestId('task-agent-select');
    await user.selectOptions(select, '10');
    await user.type(screen.getByTestId('task-title'), '指定 Agent 任务');
    await user.click(screen.getByTestId('task-create-submit'));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.path === '/api/tasks')).toBe(true));
    const body = calls.find((c) => c.method === 'POST' && c.path === '/api/tasks')?.body as Record<string, unknown>;
    expect(body.agent_id).toBe(10);
  });

  it('单在线 → 自动绑定隐藏选择器；body 携带该 Agent', async () => {
    const user = userEvent.setup();
    const { calls } = renderDialog([agent({ id: 10, name: 'agent-x' })]);
    // 等自动绑定提示就绪（agents 加载完成）再提交——避免提交早于绑定派生
    await user.selectOptions(screen.getByTestId('task-project'), '1');
    expect(await screen.findByTestId('task-agent-auto-hint')).toHaveTextContent('agent-x');
    expect(screen.queryByTestId('task-agent-select')).toBeNull();
    await user.type(screen.getByTestId('task-title'), '指定 Agent 任务');
    await user.click(screen.getByTestId('task-create-submit'));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.path === '/api/tasks')).toBe(true));
    const body = calls.find((c) => c.method === 'POST' && c.path === '/api/tasks')?.body as Record<string, unknown>;
    expect(body.agent_id).toBe(10);
  });

  it('拉取失败 → 选择器隐藏；body 不带 agent_id（系统自选）', async () => {
    const user = userEvent.setup();
    const { calls } = renderDialog('error');
    await fillAndSubmit(user);
    await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.path === '/api/tasks')).toBe(true));
    expect(screen.queryByTestId('task-agent-select')).toBeNull();
    expect(screen.queryByTestId('task-agent-auto-hint')).toBeNull();
    const body = calls.find((c) => c.method === 'POST' && c.path === '/api/tasks')?.body as Record<string, unknown>;
    expect(body).not.toHaveProperty('agent_id');
  });
});