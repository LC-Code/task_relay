import { useState, type FormEvent, type ReactElement } from 'react';
import { ApiError } from '../api/client';
import { authErrorText, useAuth } from '../state/auth';
import { navigate } from '../router';

export function LoginPage(): ReactElement {
  const { login } = useAuth();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      await login(email, password);
      navigate('#/board');
    } catch (err) {
      setError(authErrorText(err instanceof ApiError ? err.code : 'login_failed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="auth-page">
      <h1>登录 TaskRelay</h1>
      <form onSubmit={(e) => void submit(e)} noValidate>
        <label htmlFor="login-email">邮箱</label>
        <input id="login-email" type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} />
        <label htmlFor="login-password">密码</label>
        <input id="login-password" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
        {error ? (
          <p role="alert" className="form-error">
            {error}
          </p>
        ) : null}
        <button type="submit" disabled={busy}>
          {busy ? '登录中…' : '登录'}
        </button>
      </form>
      <p>
        还没有账号？<a href="#/register">注册</a>
      </p>
    </div>
  );
}