import { describe, expect, it } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SchedulesPage } from '../../src/pages/SchedulesPage';
import { AuthProvider } from '../../src/state/auth';
import { ApiClient } from '../../src/api/client';
import { SocketProvider } from '../../src/ws/context';
import { fakeApi } from '../helpers/fakeApi';
import { project, schedule } from '../helpers/fixtures';

function makeStateful(): { calls: ReturnType<typeof fakeApi>['calls']; list: ReturnType<typeof schedule>[] } {
  const list = [schedule({ id: 20 })];
  const { calls } = fakeApi((call) => {
    if (call.method === 'GET' && call.path === '/api/schedules') return { body: { schedules: list } };
    if (call.method === 'GET' && call.path === '/api/projects') return { body: { projects: [project({ id: 1 })] } };
    if (call.method === 'GET' && call.path === '/api/agents') return { body: { agents: [] } };
    if (call.method === 'POST' && call.path === '/api/schedules') {
      if ((call.body as { cron?: string }).cron === 'bad cron') return { status: 400, body: { error: 'invalid_cron' } };
      const s = schedule({ id: 21, ...(call.body as object) });
      list.push(s);
      return { status: 201, body: { schedule: s } };
    }
    if (call.method === 'PUT' && call.path === '/api/schedules/20') {
      const patch = call.body as Partial<typeof list[0]>;
      list[0] = { ...list[0] as object, ...patch } as typeof list[0];
      return { body: { schedule: list[0] } };
    }
    if (call.method === 'DELETE' && call.path === '/api/schedules/20') {
      list.length = 0;
      return { status: 204 };
    }
    return { status: 404, body: { error: 'not_found' } };
  });
  return { calls, list };
}

function renderSchedules() {
  const state = makeStateful();
  render(
    <SocketProvider store={null}>
      <AuthProvider client={new ApiClient()}>
        <SchedulesPage />
      </AuthProvider>
    </SocketProvider>,
  );
  return state;
}

describe('SchedulesPage', () => {
  it('列表渲染 cron/时区/模板/启用状态', async () => {
    renderSchedules();
    const row = await screen.findByTestId('schedule-row-20');
    expect(row).toHaveTextContent('nightly');
    expect(row).toHaveTextContent('0 2 * * *');
    expect(row).toHaveTextContent('Asia/Shanghai');
    expect(row).toHaveTextContent('已启用');
  });

  it('创建调度 → POST body 符合 ScheduleRequestSchema', async () => {
    const user = userEvent.setup();
    const { calls } = renderSchedules();
    await screen.findByTestId('schedule-row-20');
    await user.click(screen.getByTestId('schedule-create-open'));
    await user.type(screen.getByTestId('schedule-name'), 'daily');
    await user.type(screen.getByTestId('schedule-cron'), '30 8 * * *');
    await user.selectOptions(screen.getByTestId('schedule-timezone'), 'UTC');
    await user.type(screen.getByTestId('schedule-prompt'), '生成日报');
    await user.selectOptions(screen.getByTestId('schedule-project'), '1');
    await user.click(screen.getByTestId('schedule-submit'));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.path === '/api/schedules')).toBe(true));
    expect(calls.find((c) => c.method === 'POST')?.body).toEqual({
      name: 'daily',
      cron: '30 8 * * *',
      timezone: 'UTC',
      prompt_template: '生成日报',
      project_id: 1,
    });
    await waitFor(() => expect(screen.getByTestId('schedule-row-21')).toBeInTheDocument());
  });

  it('invalid_cron 400 → 显示 cron 无效错误', async () => {
    const user = userEvent.setup();
    renderSchedules();
    await screen.findByTestId('schedule-row-20');
    await user.click(screen.getByTestId('schedule-create-open'));
    await user.type(screen.getByTestId('schedule-name'), 'bad');
    await user.type(screen.getByTestId('schedule-cron'), 'bad cron');
    await user.selectOptions(screen.getByTestId('schedule-timezone'), 'UTC');
    await user.type(screen.getByTestId('schedule-prompt'), 'x');
    await user.selectOptions(screen.getByTestId('schedule-project'), '1');
    await user.click(screen.getByTestId('schedule-submit'));
    await waitFor(() => expect(screen.getByTestId('schedules-error')).toHaveTextContent('cron'));
  });

  it('启用开关 → PUT {enabled:false}', async () => {
    const user = userEvent.setup();
    const { calls } = renderSchedules();
    const row = await screen.findByTestId('schedule-row-20');
    await user.click(within(row).getByTestId('schedule-toggle-20'));
    await waitFor(() => {
      const put = calls.find((c) => c.method === 'PUT' && c.path === '/api/schedules/20');
      expect(put?.body).toEqual({ enabled: false });
    });
    await waitFor(() => expect(screen.getByTestId('schedule-row-20')).toHaveTextContent('已停用'));
  });

  it('删除 → DELETE 后列表移除', async () => {
    const user = userEvent.setup();
    const { calls } = renderSchedules();
    const row = await screen.findByTestId('schedule-row-20');
    await user.click(within(row).getByTestId('schedule-delete-20'));
    await waitFor(() => expect(calls.some((c) => c.method === 'DELETE' && c.path === '/api/schedules/20')).toBe(true));
    await waitFor(() => expect(screen.queryByTestId('schedule-row-20')).toBeNull());
  });

  it('编辑 → 表单回填 → PUT 提交', async () => {
    const user = userEvent.setup();
    const { calls } = renderSchedules();
    const row = await screen.findByTestId('schedule-row-20');
    await user.click(within(row).getByTestId('schedule-edit-20'));
    const form = await screen.findByTestId('schedule-form');
    expect(within(form).getByTestId('schedule-name')).toHaveValue('nightly');
    await user.clear(within(form).getByTestId('schedule-cron'));
    await user.type(within(form).getByTestId('schedule-cron'), '0 3 * * 1');
    await user.click(within(form).getByRole('button', { name: /保存/ }));
    await waitFor(() => {
      const put = calls.find((c) => c.method === 'PUT' && c.path === '/api/schedules/20');
      expect(put?.body).toMatchObject({ cron: '0 3 * * 1' });
    });
  });

  it('必填缺失 → schedules-error，不发 POST', async () => {
    const user = userEvent.setup();
    const { calls } = renderSchedules();
    await screen.findByTestId('schedule-row-20');
    await user.click(screen.getByTestId('schedule-create-open'));
    await user.type(screen.getByTestId('schedule-name'), 'x');
    await user.click(screen.getByTestId('schedule-submit'));
    await waitFor(() => expect(screen.getByTestId('schedules-error')).toBeInTheDocument());
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('停用开关失败（500）→ 错误横幅', async () => {
    const user = userEvent.setup();
    fakeApi((call) => {
      if (call.method === 'GET' && call.path === '/api/schedules') return { body: { schedules: [schedule({ id: 20 })] } };
      if (call.method === 'GET' && call.path === '/api/projects') return { body: { projects: [project({ id: 1 })] } };
      if (call.method === 'GET' && call.path === '/api/agents') return { body: { agents: [] } };
      if (call.method === 'PUT') return { status: 500, body: { error: 'internal_error' } };
      return { status: 404, body: { error: 'not_found' } };
    });
    render(
      <SocketProvider store={null}>
        <AuthProvider client={new ApiClient()}>
          <SchedulesPage />
        </AuthProvider>
      </SocketProvider>,
    );
    const row = await screen.findByTestId('schedule-row-20');
    await user.click(within(row).getByTestId('schedule-toggle-20'));
    await waitFor(() => expect(screen.getByTestId('schedules-error')).toHaveTextContent('internal_error'));
  });

  it('取消编辑 → 弹窗关闭；再新建时为创建模式', async () => {
    const user = userEvent.setup();
    renderSchedules();
    const row = await screen.findByTestId('schedule-row-20');
    await user.click(within(row).getByTestId('schedule-edit-20'));
    await user.click(within(screen.getByTestId('schedule-form-modal')).getByRole('button', { name: '取消' }));
    expect(screen.queryByTestId('schedule-form-modal')).toBeNull();
    await user.click(screen.getByTestId('schedule-create-open'));
    expect(screen.getByTestId('schedule-submit')).toHaveTextContent('创建');
    expect(screen.getByTestId('schedule-name')).toHaveValue('');
  });

  it('表格单元格携带 data-label（移动端卡片化布局的字段名来源）', async () => {
    renderSchedules();
    const row = await screen.findByTestId('schedule-row-20');
    const labels = Array.from(row.querySelectorAll('td'), (td) => td.getAttribute('data-label'));
    expect(labels).toEqual(['名称', 'cron', '时区', 'prompt 模板', 'Agent', '状态', '下次运行', null]);
  });

});