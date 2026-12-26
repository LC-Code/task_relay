import { useCallback, useEffect, useState, type ReactElement } from 'react';
import { Icon } from '../components/Icon';
import { BackButton } from '../components/mobile/BackButton';
import { useIsMobile } from '../hooks/useIsMobile';
import { Modal } from '../components/Modal';
import { ApiError } from '../api/client';
import { cacheKeys } from '../cache/keys';
import { formatDateTime } from '../format';
import { useAuth } from '../state/auth';
import { useCachedState } from '../hooks/useCachedState';
import { Skeleton } from '../components/Skeleton';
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
 * T-42：重置密码输入不再常驻用户行，收进行内按钮打开的对话框。
 */
export function AdminPage(): ReactElement {
  const { client } = useAuth();
  const isMobile = useIsMobile();
  // T-117 查询缓存：二次进入命中即渲染旧列表，重取后台静默更新；首访骨架屏。
  // 失败不再清空既有数据（SWR：旧数据驻留 + 错误码记录；首访失败 users/logs 仍为 null → 错误提示）
  const [users, setUsers] = useCachedState<AdminUser[] | null>(cacheKeys.adminUsers, null);
  const [usersError, setUsersError] = useState<string | null>(null);
  const [logsRaw, setLogs] = useCachedState<AuditLog[] | null>(cacheKeys.adminLogs, null);
  const logs = logsRaw ?? [];
  const [logsError, setLogsError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [resetTarget, setResetTarget] = useState<AdminUser | null>(null);
  const [resetPw, setResetPw] = useState('');

  const loadUsers = useCallback(() => {
    client
      .listUsers()
      .then((u) => {
        setUsers(u);
        setUsersError(null);
      })
      .catch((err: unknown) => {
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

  const openResetDialog = (u: AdminUser): void => {
    setResetPw('');
    setResetTarget(u);
  };

  const resetPassword = (): void => {
    if (resetTarget === null) return;
    if (resetPw.length < 10) {
      setActionError('新密码至少 10 位');
      return;
    }
    void runAction(async () => {
      await client.resetUserPassword(resetTarget.id, resetPw);
      setResetTarget(null);
      setResetPw('');
    });
  };

  return (
    <div className="admin-page page" data-testid="admin-page">
      <header className="page-head">
        {isMobile ? <BackButton fallback="#/more" /> : null}
        <h1>管理员工具</h1>
        {/* 页面级模块说明（T-40） */}
        <p className="page-desc" data-testid="admin-page-desc">
          管理员工具仅管理员可见：审批新用户注册、管理角色与密码，并查看平台关键操作的审计日志。
        </p>
      </header>
      <div className="page-body">
      {actionError ? (
        <p role="alert" className="form-error">
          {actionError}
        </p>
      ) : null}

      <section className="admin-users" aria-label="用户审批">
        <h2>用户审批</h2>
        <p className="field-hint">
          新注册账号处于「待启用」状态，须管理员启用后才能登录；「禁用」立即失去登录能力；管理员拥有包括本页在内的全部功能。
        </p>
        {usersError !== null && users === null ? (
          <p className="form-error" data-testid="users-unavailable">
            用户列表接口不可用（后端未提供 GET /api/users），暂时无法在此审批（错误码：{usersError}）。
          </p>
        ) : users === null ? (
          /* 首次进入无缓存：骨架屏占位（T-117） */
          <Skeleton testId="admin-users-skeleton" rows={4} />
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
                    <button type="button" data-testid={`user-resetpw-${u.id}`} onClick={() => openResetDialog(u)}>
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
        <p className="field-hint">记录谁在何时对什么目标做了什么操作（含来源 IP），用于安全审计与问题追溯；展示最近 200 条。</p>
        {/* T-117 SWR：有数据（含缓存种子）恒渲染表格——后台重取失败不打断旧数据展示；
            首访无缓存失败 → 错误提示；首访无缓存加载中 → 骨架屏 */}
        {logsError !== null && logsRaw === null ? (
          <p className="form-error">审计日志加载失败：{logsError}</p>
        ) : logsRaw === null ? (
          <Skeleton testId="admin-logs-skeleton" rows={4} />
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

      {resetTarget !== null ? (
        <Modal testId="reset-password" title="重置密码" onClose={() => setResetTarget(null)}>
          <form
            className="reset-password-form"
            onSubmit={(e) => {
              e.preventDefault();
              resetPassword();
            }}
            noValidate
          >
            <p className="field-hint">为用户 {resetTarget.email} 设置新密码（至少 10 位）；重置成功后该用户须用新密码登录。</p>
            <label htmlFor="resetpw">新密码</label>
            <input
              id="resetpw"
              type="password"
              autoComplete="new-password"
              data-testid="resetpw-input"
              value={resetPw}
              onChange={(e) => setResetPw(e.target.value)}
              placeholder="新密码（≥10 位）"
              required
            />
            <div className="reset-password-actions">
              <button type="button" data-testid="resetpw-cancel" onClick={() => setResetTarget(null)}>
                取消
              </button>
              <button type="submit" data-testid="resetpw-submit">
                <Icon name="key-round" />
                确认重置
              </button>
            </div>
          </form>
        </Modal>
      ) : null}
      </div>
    </div>
  );
}