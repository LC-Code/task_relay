import type { ReactElement } from 'react';
import { Icon } from '../components/Icon';
import { NOTIFICATION_LABELS } from '../constants';
import { formatDateTime } from '../format';
import type { NotificationCenter } from '../state/notifications';
import type { Notification } from '../api/types';

export interface NotificationsPageProps {
  /** 通知中心状态（Shell 层 useNotificationCenter 单例注入；侧边栏角标同源） */
  center: NotificationCenter;
}

/**
 * 系统通知页（通知中心模块）：任务完成/失败/待确认通知列表。
 * 点击通知 → 置读 + 跳转任务详情（#/task/:publicId）；悬空引用退化为纯文本置读。
 * 实时性：无通知专用 WS 帧——Shell 层 hook 由既有 task.status / task.message(question)
 * 帧驱动防抖校准刷新，本页只消费状态。
 */
export function NotificationsPage({ center }: NotificationsPageProps): ReactElement {
  const { items, unreadCount, error } = center;
  return (
    <div className="notifications-page page" data-testid="notifications-page">
      <header className="board-header">
        <h1>系统通知</h1>
        {items !== null ? (
          <span className="hint" data-testid="notifications-unread">
            未读 {unreadCount}
          </span>
        ) : null}
        <button type="button" data-testid="mark-all-read" disabled={unreadCount === 0} onClick={() => void center.markAllRead()}>
          <Icon name="check-check" />
          全部已读
        </button>
      </header>
      <div className="page-body">
      {/* 页面级模块说明（T-40） */}
      <p className="page-desc" data-testid="notifications-page-desc">
        通知中心汇总任务关键事件：任务完成（可查看结果）、任务失败（含错误信息）、任务待确认（Agent 在等你答复）。
        点击通知置为已读并跳转对应任务详情。
      </p>
      {error ? (
        <p role="alert" data-testid="notifications-error" className="form-error">
          加载失败：{error}
        </p>
      ) : null}
      {items === null ? (
        <p className="hint" data-testid="notifications-loading">
          加载中…
        </p>
      ) : items.length === 0 ? (
        <p className="empty" data-testid="notifications-empty">
          暂无通知
        </p>
      ) : (
        <ul className="notification-list" data-testid="notification-list">
          {items.map((n) => (
            <li
              key={n.id}
              className={n.read_at === null ? 'notification-row unread' : 'notification-row'}
              data-testid={`notification-row-${n.id}`}
            >
              <NotificationMain n={n} onOpen={() => void center.markRead(n.id)} />
            </li>
          ))}
        </ul>
      )}
      </div>
    </div>
  );
}

/** 通知主体：未读点 + 类型徽章 + 任务导航（编号/标题）+ body 摘录 + 时间；有任务 → 链接跳转 */
function NotificationMain({ n, onOpen }: { n: Notification; onOpen: () => void }): ReactElement {
  const inner = (
    <>
      {n.read_at === null ? <span className="unread-dot" data-testid={`unread-dot-${n.id}`} aria-label="未读" /> : null}
      <span className={`notification-chip chip-${n.type}`}>{NOTIFICATION_LABELS[n.type]}</span>
      <span className="notification-task">
        {n.task_public_id !== null ? <span className="task-pid">{n.task_public_id}</span> : null}
        <span className="notification-title" title={n.task_title ?? undefined}>
          {n.task_title ?? '（任务已不存在）'}
        </span>
      </span>
      {n.body ? <span className="notification-body">{n.body}</span> : null}
      <span className="notification-time hint">{formatDateTime(n.created_at)}</span>
    </>
  );
  return n.task_public_id !== null ? (
    <a className="notification-main" href={`#/task/${n.task_public_id}`} data-testid={`notification-main-${n.id}`} onClick={onOpen}>
      {inner}
    </a>
  ) : (
    <div className="notification-main" data-testid={`notification-main-${n.id}`} onClick={onOpen}>
      {inner}
    </div>
  );
}