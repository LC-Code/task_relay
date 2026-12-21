import { useState, type FormEvent, type ReactElement } from 'react';
import { Icon } from './Icon';
import { Modal } from './Modal';
import { WsStatusIndicator } from './WsStatusIndicator';
import { ApiError, type ApiClient } from '../api/client';
import type { AuthUser } from '../api/types';
import type { SocketStatus } from '../ws/socket';

export interface UserPanelProps {
  user: AuthUser;
  wsStatus: SocketStatus;
  /** 改密端点客户端（SideNav 下发，缺省模块单例） */
  client: ApiClient;
  onClose(): void;
  /** 改密成功后的重新登录入口（hub bumpTokenVersion 已使全部旧会话失效） */
  onLogout(): void;
}

/** 与 hub POST /api/auth/password 的新密码长度约束对齐 */
const NEW_PASSWORD_MIN = 10;
const NEW_PASSWORD_MAX = 128;

/**
 * 用户面板（T-39 侧栏底部用户区点击展开）：基本信息 + 登录状态 + 修改密码。
 * T-42：改密表单默认收起（仅留入口按钮），避免密码输入框在用户信息界面明晃晃常驻。
 * 改密成功即旧会话失效 → 成功态只留「重新登录」，不再回表单。
 */
export function UserPanel({ user, wsStatus, client, onClose, onLogout }: UserPanelProps): ReactElement {
  const [pwOpen, setPwOpen] = useState(false);
  const [oldPassword, setOldPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    setError(null);
    if (newPassword.length < NEW_PASSWORD_MIN || newPassword.length > NEW_PASSWORD_MAX) {
      setError(`新密码须为 ${NEW_PASSWORD_MIN}-${NEW_PASSWORD_MAX} 字符`);
      return;
    }
    if (newPassword !== confirmPassword) {
      setError('两次输入的新密码不一致');
      return;
    }
    setBusy(true);
    try {
      await client.changePassword(oldPassword, newPassword);
      setDone(true);
    } catch (err) {
      const code = err instanceof ApiError ? err.code : 'request_failed';
      setError(
        code === 'invalid_credentials'
          ? '当前密码错误'
          : code === 'invalid_request'
            ? `新密码须为 ${NEW_PASSWORD_MIN}-${NEW_PASSWORD_MAX} 字符`
            : code,
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal testId="user-panel" title="用户面板" onClose={onClose}>
      <section className="user-panel-section" aria-label="用户信息">
        <h4>基本信息</h4>
        <dl className="user-info-list">
          <div className="user-info-row">
            <dt>用户名</dt>
            <dd data-testid="user-info-name">{user.name || user.email}</dd>
          </div>
          <div className="user-info-row">
            <dt>邮箱</dt>
            <dd data-testid="user-info-email">{user.email}</dd>
          </div>
          <div className="user-info-row">
            <dt>角色</dt>
            <dd data-testid="user-info-role">{user.role === 'admin' ? '管理员' : '普通用户'}</dd>
          </div>
          <div className="user-info-row">
            <dt>用户 ID</dt>
            <dd>#{user.id}</dd>
          </div>
          <div className="user-info-row">
            <dt>登录状态</dt>
            <dd data-testid="user-info-status">
              <span>已登录</span>
              <WsStatusIndicator status={wsStatus} />
            </dd>
          </div>
        </dl>
      </section>

      <section className="user-panel-section" aria-label="修改密码">
        <button
          type="button"
          className="pw-toggle"
          data-testid="password-toggle"
          aria-expanded={pwOpen}
          onClick={() => setPwOpen((v) => !v)}
        >
          <Icon name="key-round" />
          修改密码
          <span className={pwOpen ? 'pw-chevron open' : 'pw-chevron'}>
            <Icon name="chevron-down" size={12} />
          </span>
        </button>
        {pwOpen && (done ? (
          <div className="password-done" data-testid="password-success">
            <p className="hint">密码已修改，为安全起见全部旧会话已失效，请重新登录。</p>
            <button type="button" data-testid="password-relogin" onClick={onLogout}>
              <Icon name="log-out" />
              重新登录
            </button>
          </div>
        ) : (
          <form className="user-panel-form" onSubmit={(e) => void submit(e)} noValidate>
            <label htmlFor="up-old">当前密码</label>
            <input
              id="up-old"
              data-testid="pwd-old"
              type="password"
              autoComplete="current-password"
              value={oldPassword}
              onChange={(e) => setOldPassword(e.target.value)}
              required
            />
            <span className="field-hint">当前登录密码，用于验证身份</span>
            <label htmlFor="up-new">新密码</label>
            <input
              id="up-new"
              data-testid="pwd-new"
              type="password"
              autoComplete="new-password"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              required
            />
            <span className="field-hint">至少 10 位；修改成功后所有旧会话立即失效</span>
            <label htmlFor="up-confirm">确认新密码</label>
            <input
              id="up-confirm"
              data-testid="pwd-confirm"
              type="password"
              autoComplete="new-password"
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              required
            />
            <span className="field-hint">两次输入需一致</span>
            {error ? (
              <p role="alert" className="form-error" data-testid="password-error">
                {error}
              </p>
            ) : null}
            <button type="submit" data-testid="password-submit" disabled={busy}>
              <Icon name="shield-check" />
              修改密码
            </button>
          </form>
        ))}
      </section>
    </Modal>
  );
}