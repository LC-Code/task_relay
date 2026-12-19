import { describe, expect, it } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { LoginPage } from '../../src/pages/LoginPage';
import { AuthProvider } from '../../src/state/auth';
import { ApiClient, TOKEN_KEY } from '../../src/api/client';
import { fakeApi, routeTable } from '../helpers/fakeApi';

function renderLogin(routes: Parameters<typeof routeTable>[0]): void {
  fakeApi(routeTable(routes));
  render(
    <AuthProvider client={new ApiClient()}>
      <LoginPage />
    </AuthProvider>,
  );
}

describe('LoginPage', () => {
  it('登录成功 → 存 token、跳转 #/board', async () => {
    const user = userEvent.setup();
    window.location.hash = '#/login';
    renderLogin({
      'POST /api/auth/login': { body: { token: 'jwt-ok', user: { id: 1, email: 'a@b.co', name: 'A', role: 'user' } } },
    });
    await user.type(screen.getByLabelText('邮箱'), 'a@b.co');
    await user.type(screen.getByLabelText('密码'), 'password1');
    await user.click(screen.getByRole('button', { name: '登录' }));
    await waitFor(() => expect(localStorage.getItem(TOKEN_KEY)).toBe('jwt-ok'));
    await waitFor(() => expect(window.location.hash).toBe('#/board'));
  });

  it('401 invalid credentials → 显示「邮箱或密码错误」', async () => {
    const user = userEvent.setup();
    renderLogin({ 'POST /api/auth/login': { status: 401, body: { error: 'invalid credentials' } } });
    await user.type(screen.getByLabelText('邮箱'), 'a@b.co');
    await user.type(screen.getByLabelText('密码'), 'wrong');
    await user.click(screen.getByRole('button', { name: '登录' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('邮箱或密码错误'));
  });

  it('403 awaiting_approval → 提示待管理员启用', async () => {
    const user = userEvent.setup();
    renderLogin({ 'POST /api/auth/login': { status: 403, body: { error: 'awaiting_approval' } } });
    await user.type(screen.getByLabelText('邮箱'), 'a@b.co');
    await user.type(screen.getByLabelText('密码'), 'password1');
    await user.click(screen.getByRole('button', { name: '登录' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('待管理员启用'));
  });

  it('403 account_disabled → 提示账号被禁用', async () => {
    const user = userEvent.setup();
    renderLogin({ 'POST /api/auth/login': { status: 403, body: { error: 'account_disabled' } } });
    await user.type(screen.getByLabelText('邮箱'), 'a@b.co');
    await user.type(screen.getByLabelText('密码'), 'password1');
    await user.click(screen.getByRole('button', { name: '登录' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('账号已被禁用'));
  });

  it('429 rate_limited → 提示稍后再试', async () => {
    const user = userEvent.setup();
    renderLogin({ 'POST /api/auth/login': { status: 429, body: { error: 'rate_limited' } } });
    await user.type(screen.getByLabelText('邮箱'), 'a@b.co');
    await user.type(screen.getByLabelText('密码'), 'password1');
    await user.click(screen.getByRole('button', { name: '登录' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('频繁'));
  });

  it('含注册入口链接', () => {
    fakeApi(routeTable({}));
    render(
      <AuthProvider client={new ApiClient()}>
        <LoginPage />
      </AuthProvider>,
    );
    expect(screen.getByRole('link', { name: /注册/ })).toHaveAttribute('href', '#/register');
  });
});