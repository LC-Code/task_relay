import { describe, expect, it } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NewTaskDialog } from '../../src/components/NewTaskDialog';
import { fakeApi } from '../helpers/fakeApi';
import { project, task } from '../helpers/fixtures';

function renderDialog(): { created: string[]; calls: ReturnType<typeof fakeApi>['calls'] } {
  const created: string[] = [];
  const onCreated = (id: string): void => {
    created.push(id);
  };
  const { calls } = fakeApi((call) =>
    call.method === 'POST' && call.path === '/api/tasks'
      ? { status: 201, body: { task: task({ public_id: 'T-77' }) } }
      : { status: 404, body: { error: 'not_found' } },
  );
  render(
    <NewTaskDialog projects={[project({ id: 1, name: 'proj-a' }), project({ id: 2, name: 'proj-b' })]} onClose={() => undefined} onCreated={onCreated} />,
  );
  return { created, calls };
}

describe('NewTaskDialog', () => {
  it('最小提交 → POST /api/tasks 含 project_id+title+auto_commit_push:false（验收 B2：显式布尔）', async () => {
    const user = userEvent.setup();
    const { created, calls } = renderDialog();
    await user.selectOptions(screen.getByLabelText('项目'), '1');
    await user.type(screen.getByLabelText('标题'), 't');
    await user.click(screen.getByTestId('task-create-submit'));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST')).toBe(true));
    expect(calls.find((c) => c.method === 'POST')?.body).toEqual({ project_id: 1, title: 't', auto_commit_push: false });
    await waitFor(() => expect(created).toEqual(['T-77']));
  });

  it('完整表单 → 全字段映射（priority/timeout/budget/auto_commit_push/followup_of）', async () => {
    const user = userEvent.setup();
    const { calls } = renderDialog();
    await user.selectOptions(screen.getByLabelText('项目'), '2');
    await user.type(screen.getByLabelText('标题'), 'full');
    await user.type(screen.getByLabelText('描述'), 'desc body');
    await user.selectOptions(screen.getByLabelText('优先级'), 'urgent');
    await user.type(screen.getByLabelText(/超时/), '600');
    await user.type(screen.getByLabelText(/预算/), '2.5');
    await user.click(screen.getByLabelText(/自动提交/));
    await user.type(screen.getByLabelText(/接续/), 'T-5');
    await user.click(screen.getByTestId('task-create-submit'));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST')).toBe(true));
    expect(calls.find((c) => c.method === 'POST')?.body).toEqual({
      project_id: 2,
      title: 'full',
      description: 'desc body',
      priority: 'urgent',
      timeout_s: 600,
      max_budget_usd: 2.5,
      auto_commit_push: true,
      followup_of: 'T-5',
    });
  });

  it('标题为空 → 校验错误，不发 POST', async () => {
    const user = userEvent.setup();
    const { calls } = renderDialog();
    await user.selectOptions(screen.getByLabelText('项目'), '1');
    await user.click(screen.getByTestId('task-create-submit'));
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('对话框有关闭入口', async () => {
    const user = userEvent.setup();
    let closed = 0;
    const { calls } = fakeApi(() => ({ status: 404 }));
    render(<NewTaskDialog projects={[project()]} onClose={() => (closed += 1)} onCreated={() => undefined} />);
    const dialog = screen.getByTestId('new-task-dialog');
    await user.click(within(dialog).getByRole('button', { name: '取消' }));
    expect(closed).toBe(1);
    expect(calls).toHaveLength(0);
  });

  it('创建失败（400）→ 显示错误信息', async () => {
    const user = userEvent.setup();
    fakeApi(() => ({ status: 400, body: { error: 'invalid_request' } }));
    render(<NewTaskDialog projects={[project()]} onClose={() => undefined} onCreated={() => undefined} />);
    await user.selectOptions(screen.getByLabelText('项目'), '1');
    await user.type(screen.getByLabelText('标题'), 'x');
    await user.click(screen.getByTestId('task-create-submit'));
    await waitFor(() => expect(screen.getByTestId('new-task-dialog')).toHaveTextContent('invalid_request'));
  });
});