import type { ReactElement } from 'react';
import { Icon } from '../components/Icon';
import { Skeleton } from '../components/Skeleton';
import { NOTIFICATION_LABELS } from '../constants';
import { formatDateTime, formatRelativeTime } from '../format';
import { useIsMobile } from '../hooks/useIsMobile';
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
 * T-69 移动端精简：卡片收敛为「徽章 + T-编号 + 相对时间 + 一行摘要」，页头说明不再展示。
 */
export function NotificationsPage({ center }: NotificationsPageProps): ReactElement {
  const { items, unreadCount, error } = center;
  const isMobile = useIsMobile();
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
        {/* 页面级模块说明（T-40；T-69 移动端不再展示）；T-123 收进标题栏横条固定不随内容滚走 */}
        {isMobile ? null : (
          <p className="page-desc" data-testid="notifications-page-desc">
            通知中心汇总任务关键事件：任务完成（可查看结果）、任务失败（含错误信息）、任务待确认（Agent 在等你答复）。
            点击通知置为已读并跳转对应任务详情。
          </p>
        )}
      </header>
      <div className="page-body">
      {error ? (
        <p role="alert" data-testid="notifications-error" className="form-error">
          加载失败：{error}
        </p>
      ) : null}
      {items === null ? (
        /* 首次加载骨架屏（T-117）。通知数据本体为 Shell 级常驻状态（useNotificationCenter
           不随路由卸载），二次进入本就有数据直出——此处仅覆盖首访空窗 */
        <Skeleton testId="notifications-loading" rows={4} />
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
              <NotificationMain n={n} isMobile={isMobile} onOpen={() => void center.markRead(n.id)} />
            </li>
          ))}
        </ul>
      )}
      </div>
    </div>
  );
}

/** 通知主体：未读点 + 类型徽章 + 任务导航（编号/标题）+ body 摘录 + 时间；有任务 → 链接跳转 */
function NotificationMain({ n, isMobile, onOpen }: { n: Notification; isMobile: boolean; onOpen: () => void }): ReactElement {
  const inner = isMobile ? (
    /* T-69 移动端两行卡：行1 = 徽章 + T-编号 + 相对时间；行2 = 一行摘要（明细进详情页） */
    <>
      <span className="notification-headline">
        {n.read_at === null ? <span className="unread-dot" data-testid={`unread-dot-${n.id}`} aria-label="未读" /> : null}
        <span className={`notification-chip chip-${n.type}`}>{NOTIFICATION_LABELS[n.type]}</span>
        {n.task_public_id !== null ? <span className="task-pid">{n.task_public_id}</span> : null}
        <span className="notification-time hint">{formatRelativeTime(n.created_at)}</span>
      </span>
      <span className="notification-summary" data-testid={`notification-summary-${n.id}`}>
        {n.body ?? MOBILE_SUMMARY_FALLBACK[n.type]}
      </span>
    </>
  ) : (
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
    <a className={isMobile ? 'notification-main m-compact' : 'notification-main'} href={`#/task/${n.task_public_id}`} data-testid={`notification-main-${n.id}`} onClick={onOpen}>
      {inner}
    </a>
  ) : (
    <div className={isMobile ? 'notification-main m-compact' : 'notification-main'} data-testid={`notification-main-${n.id}`} onClick={onOpen}>
      {inner}
    </div>
  );
}

/** 移动端一行摘要的 body 缺失占位：按事件类型给最短指向 */
const MOBILE_SUMMARY_FALLBACK: Record<Notification['type'], string> = {
  task_done: '点击查看结果',
  task_failed: '点击查看失败原因',
  task_waiting_confirm: 'Agent 等你答复',
};