import type { ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { LoginPage } from '../../src/pages/LoginPage';
import { RegisterPage } from '../../src/pages/RegisterPage';
import { AuthProvider } from '../../src/state/auth';
import { ApiClient } from '../../src/api/client';
import { fakeApi, routeTable } from '../helpers/fakeApi';

function renderAuth(node: ReactNode): void {
  fakeApi(routeTable({}));
  render(
    <AuthProvider client={new ApiClient()}>
      {node}
    </AuthProvider>,
  );
}

describe('AuthShell 品牌布局', () => {
  it('登录页左侧呈现系统简介与行业痛点', () => {
    renderAuth(<LoginPage />);
    expect(screen.getByRole('heading', { name: /多机 Claude Code 任务中继站/ })).toBeTruthy();
    expect(screen.getByRole('heading', { name: '行业痛点' })).toBeTruthy();
    expect(screen.getByText('执行分散，人肉串联')).toBeTruthy();
    expect(screen.getByText('执行黑盒，进度焦虑')).toBeTruthy();
    expect(screen.getByText('断线丢上下文，无人值守难')).toBeTruthy();
    expect(screen.getByLabelText('邮箱')).toBeTruthy();
    expect(screen.getByLabelText('密码')).toBeTruthy();
  });

  it('登录页品牌区含 TaskRelay 标识与注册入口', () => {
    renderAuth(<LoginPage />);
    expect(screen.getAllByText(/TaskRelay/).length).toBeGreaterThan(0);
    expect(screen.getByRole('link', { name: /注册/ })).toHaveAttribute('href', '#/register');
  });

  it('注册页复用同一品牌布局', () => {
    renderAuth(<RegisterPage />);
    expect(screen.getByRole('heading', { name: /多机 Claude Code 任务中继站/ })).toBeTruthy();
    expect(screen.getByLabelText('昵称')).toBeTruthy();
  });
});