import { describe, expect, it } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { RegisterPage } from '../../src/pages/RegisterPage';
import { AuthProvider } from '../../src/state/auth';
import { ApiClient } from '../../src/api/client';
import { fakeApi, routeTable } from '../helpers/fakeApi';

function renderRegister(routes: Parameters<typeof routeTable>[0]): void {
  fakeApi(routeTable(routes));
  render(
    <AuthProvider client={new ApiClient()}>
      <RegisterPage />
    </AuthProvider>,
  );
}

describe('RegisterPage', () => {
  it('注册成功 → 显示「待启用」提示与回登录入口', async () => {
    const user = userEvent.setup();
    renderRegister({
      'POST /api/auth/register': {
        status: 201,
        body: { user: { id: 3, email: 'n@b.co', name: 'N', role: 'user', status: 'pending' } },
      },
    });
    await user.type(screen.getByLabelText('昵称'), 'N');
    await user.type(screen.getByLabelText('邮箱'), 'n@b.co');
    await user.type(screen.getByLabelText('密码'), 'password12');
    await user.click(screen.getByRole('button', { name: '注册' }));
    await waitFor(() => expect(screen.getByTestId('register-pending')).toHaveTextContent('待'));
    expect(screen.getByRole('link', { name: /返回登录/ })).toHaveAttribute('href', '#/login');
  });

  it('409 email_registered → 提示邮箱已注册', async () => {
    const user = userEvent.setup();
    renderRegister({ 'POST /api/auth/register': { status: 409, body: { error: 'email_registered' } } });
    await user.type(screen.getByLabelText('昵称'), 'N');
    await user.type(screen.getByLabelText('邮箱'), 'dup@b.co');
    await user.type(screen.getByLabelText('密码'), 'password12');
    await user.click(screen.getByRole('button', { name: '注册' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('已注册'));
  });

  it('密码少于 10 位 → 前端校验拦截，不发请求', async () => {
    const user = userEvent.setup();
    const { calls } = fakeApi(routeTable({ 'POST /api/auth/register': { status: 201, body: { user: {} } } }));
    render(
      <AuthProvider client={new ApiClient()}>
        <RegisterPage />
      </AuthProvider>,
    );
    await user.type(screen.getByLabelText('昵称'), 'N');
    await user.type(screen.getByLabelText('邮箱'), 'n@b.co');
    await user.type(screen.getByLabelText('密码'), 'short');
    await user.click(screen.getByRole('button', { name: '注册' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('10'));
    expect(calls.filter((c) => c.path === '/api/auth/register')).toHaveLength(0);
  });

  it('昵称缺失 / 邮箱非法 → 依次校验拦截', async () => {
    const user = userEvent.setup();
    const { calls } = fakeApi(routeTable({ 'POST /api/auth/register': { status: 201, body: { user: {} } } }));
    render(
      <AuthProvider client={new ApiClient()}>
        <RegisterPage />
      </AuthProvider>,
    );
    await user.type(screen.getByLabelText('邮箱'), 'bad-email');
    await user.type(screen.getByLabelText('密码'), 'password12');
    await user.click(screen.getByRole('button', { name: '注册' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('昵称'));
    await user.type(screen.getByLabelText('昵称'), 'N');
    await user.click(screen.getByRole('button', { name: '注册' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('邮箱格式'));
    expect(calls.filter((c) => c.path === '/api/auth/register')).toHaveLength(0);
  });
});