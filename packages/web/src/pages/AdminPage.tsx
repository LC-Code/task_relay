import { useCallback, useEffect, useState, type ReactElement } from 'react';
import { Icon } from '../components/Icon';
import { ApiError } from '../api/client';
import { formatDateTime } from '../format';
import { useAuth } from '../state/auth';
import type { AuditLog } from '../api/types';

type AdminUser = { id: number; email: string; name: string; role: 'admin' | 'user'; status: 'pending' | 'active' | 'disabled' };

const STATUS_LABELS: Record<AdminUser['status'], string> = {
  pending: '待启用',
  active: '已启用',
  disabled: '已禁用',
};

/**
 * 管理员工具（仅 role=admin 入口，App 层守卫）：用户审批 + 审计日志。
 * 用户列表走 GET /api/users（hub 已挂载，仅暴露审批所需字段）；
 * 加载失败时仍优雅降级提示，审批/角色/重置密码动作按已发布契约对接。
 */
export function AdminPage(): ReactElement {
  const { client } = useAuth();
  const [users, setUsers] = useState<AdminUser[] | null>(null);
  const [usersError, setUsersError] = useState<string | null>(null);
  const [logs, setLogs] = useState<AuditLog[]>([]);
  const [logsError, setLogsError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [resetPw, setResetPw] = useState<Record<number, string>>({});

  const loadUsers = useCallback(() => {
    client
      .listUsers()
      .then((u) => {
        setUsers(u);
        setUsersError(null);
      })
      .catch((err: unknown) => {
        setUsers(null);
        setUsersError(err instanceof ApiError ? err.code : 'load_failed');
      });
  }, [client]);

  const loadLogs = useCallback(() => {
    client
      .listAuditLogs({ limit: 200 })
      .then((l) => {
        setLogs(l);
        setLogsError(null);
      })
      .catch((err: unknown) => {
        setLogs([]);
        setLogsError(err instanceof ApiError ? err.code : 'load_failed');
      });
  }, [client]);

  useEffect(() => {
    loadUsers();
    loadLogs();
  }, [loadUsers, loadLogs]);

  const runAction = async (action: () => Promise<void>): Promise<void> => {
    setActionError(null);
    try {
      await action();
      loadUsers();
    } catch (err) {
      setActionError(err instanceof ApiError ? err.code : 'action_failed');
    }
  };

  const resetPassword = (u: AdminUser): void => {
    const password = resetPw[u.id] ?? '';
    if (password.length < 10) {
      setActionError('新密码至少 10 位');
      return;
    }
    void runAction(async () => {
      await client.resetUserPassword(u.id, password);
      setResetPw((prev) => ({ ...prev, [u.id]: '' }));
    });
  };

  return (
    <div className="admin-page" data-testid="admin-page">
      <h1>管理员工具</h1>
      {actionError ? (
        <p role="alert" className="form-error">
          {actionError}
        </p>
      ) : null}

      <section className="admin-users" aria-label="用户审批">
        <h2>用户审批</h2>
        {usersError !== null && users === null ? (
          <p className="form-error" data-testid="users-unavailable">
            用户列表接口不可用（后端未提供 GET /api/users），暂时无法在此审批（错误码：{usersError}）。
          </p>
        ) : users === null ? (
          <p className="hint">加载用户…</p>
        ) : (
          <table className="users-list" data-testid="users-list">
            <thead>
              <tr>
                <th>ID</th>
                <th>邮箱</th>
                <th>昵称</th>
                <th>角色</th>
                <th>状态</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {users.map((u) => (
                <tr key={u.id} data-testid={`user-row-${u.id}`}>
                  <td data-label="ID">{u.id}</td>
                  <td data-label="邮箱">{u.email}</td>
                  <td data-label="昵称">{u.name}</td>
                  <td data-label="角色">{u.role === 'admin' ? '管理员' : '普通用户'}</td>
                  <td data-label="状态">{STATUS_LABELS[u.status]}</td>
                  <td className="user-actions">
                    <button type="button" data-testid={`user-approve-${u.id}`} onClick={() => void runAction(() => client.approveUser(u.id, 'active'))}>
                      <Icon name="circle-check" />
                      启用
                    </button>
                    <button type="button" data-testid={`user-disable-${u.id}`} onClick={() => void runAction(() => client.approveUser(u.id, 'disabled'))}>
                      <Icon name="circle-x" />
                      禁用
                    </button>
                    <button
                      type="button"
                      data-testid={`user-role-${u.id}`}
                      onClick={() => void runAction(() => client.setUserRole(u.id, u.role === 'user' ? 'admin' : 'user'))}
                    >
                      {u.role === 'user' ? <Icon name="shield-check" /> : <Icon name="user" />}
                      {u.role === 'user' ? '设为管理员' : '降为普通用户'}
                    </button>
                    <input
                      type="password"
                      aria-label={`用户 ${u.id} 新密码`}
                      data-testid={`user-resetpw-input-${u.id}`}
                      value={resetPw[u.id] ?? ''}
                      onChange={(e) => setResetPw((prev) => ({ ...prev, [u.id]: e.target.value }))}
                      placeholder="新密码（≥10 位）"
                    />
                    <button type="button" data-testid={`user-resetpw-${u.id}`} onClick={() => resetPassword(u)}>
                      <Icon name="key-round" />
                      重置密码
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section className="admin-audit" aria-label="审计日志">
        <h2>审计日志</h2>
        {logsError !== null ? (
          <p className="form-error">审计日志加载失败：{logsError}</p>
        ) : logs.length === 0 ? (
          <p className="empty">暂无日志</p>
        ) : (
          <table data-testid="audit-table">
            <thead>
              <tr>
                <th>时间</th>
                <th>Actor</th>
                <th>动作</th>
                <th>目标</th>
                <th>IP</th>
              </tr>
            </thead>
            <tbody>
              {logs.map((l, i) => (
                <tr key={l.id} data-testid={`audit-row-${i}`}>
                  <td data-label="时间">{formatDateTime(l.ts)}</td>
                  <td data-label="Actor">
                    {l.actor_type}
                    {l.actor_id !== null ? `#${l.actor_id}` : ''}
                  </td>
                  <td data-label="动作">{l.action}</td>
                  <td data-label="目标">{l.target ?? ''}</td>
                  <td data-label="IP">{l.ip ?? ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}