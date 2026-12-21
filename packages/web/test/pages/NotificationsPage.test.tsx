/**
 * 系统通知页（通知中心）：列表展示（类型徽章/任务导航/body 摘录/时间/未读点）、
 * 点击跳转任务详情并置读、全部已读、加载/空/错误三态。
 */
import { describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NotificationsPage } from '../../src/pages/NotificationsPage';
import type { NotificationCenter } from '../../src/state/notifications';
import { notification } from '../helpers/fixtures';

function centerOf(over: Partial<NotificationCenter> = {}): NotificationCenter {
  return {
    items: [],
    unreadCount: 0,
    error: null,
    refresh: vi.fn(),
    markRead: vi.fn(async () => {}),
    markAllRead: vi.fn(async () => {}),
    ...over,
  };
}

describe('NotificationsPage 系统通知页', () => {
  it('列表渲染：类型徽章 / 任务编号与标题 / body 摘录 / 未读点', () => {
    const center = centerOf({
      unreadCount: 2,
      items: [
        notification({ id: 1, type: 'task_done', task_public_id: 'T-7', task_title: '完成的任务', body: '结果摘要' }),
        notification({ id: 2, type: 'task_failed', task_public_id: 'T-8', task_title: '失败的任务', body: 'timeout', read_at: '2026-12-21T09:00:00.000Z' }),
        notification({ id: 3, type: 'task_waiting_confirm', task_public_id: 'T-9', task_title: '待确认的任务', body: '选哪个方案？' }),
      ],
    });
    render(<NotificationsPage center={center} />);

    const list = screen.getByTestId('notification-list');
    const rows = within(list).getAllByRole('listitem');
    expect(rows).toHaveLength(3);

    expect(within(rows[0]!).getByText('任务完成')).toBeInTheDocument();
    expect(within(rows[0]!).getByText('T-7')).toBeInTheDocument();
    expect(within(rows[0]!).getByText('完成的任务')).toBeInTheDocument();
    expect(within(rows[0]!).getByText('结果摘要')).toBeInTheDocument();
    expect(within(rows[0]!).getByTestId('unread-dot-1')).toBeInTheDocument();

    expect(within(rows[1]!).getByText('任务失败')).toBeInTheDocument();
    expect(within(rows[1]!).queryByTestId('unread-dot-2')).toBeNull(); // 已读无未读点

    expect(within(rows[2]!).getByText('任务待确认')).toBeInTheDocument();
    expect(screen.getByTestId('notifications-unread')).toHaveTextContent('2');
  });

  it('点击通知 → 置读 + 跳转任务详情（href=#/task/:publicId）', async () => {
    const user = userEvent.setup();
    const center = centerOf({ unreadCount: 1, items: [notification({ id: 4, task_public_id: 'T-7' })] });
    render(<NotificationsPage center={center} />);
    const link = screen.getByTestId('notification-main-4');
    expect(link).toHaveAttribute('href', '#/task/T-7');
    await user.click(link);
    expect(center.markRead).toHaveBeenCalledWith(4);
  });

  it('悬空任务（task_public_id=null）→ 无跳转链接，点击仍置读', async () => {
    const user = userEvent.setup();
    const center = centerOf({ items: [notification({ id: 5, task_public_id: null, task_title: null })] });
    render(<NotificationsPage center={center} />);
    const main = screen.getByTestId('notification-main-5');
    expect(main.tagName).not.toBe('A');
    expect(screen.getByText('（任务已不存在）')).toBeInTheDocument();
    await user.click(main);
    expect(center.markRead).toHaveBeenCalledWith(5);
  });

  it('全部已读按钮：有未读时可点 → markAllRead；零未读时禁用', async () => {
    const user = userEvent.setup();
    const center = centerOf({ unreadCount: 3, items: [notification({ id: 6 })] });
    render(<NotificationsPage center={center} />);
    const btn = screen.getByTestId('mark-all-read');
    expect(btn).toBeEnabled();
    await user.click(btn);
    expect(center.markAllRead).toHaveBeenCalledOnce();

    cleanup();
    const idle = centerOf({ unreadCount: 0, items: [] });
    render(<NotificationsPage center={idle} />);
    expect(screen.getByTestId('mark-all-read')).toBeDisabled();
  });

  it('三态：加载中（items=null）/ 空列表 / 错误 alert', () => {
    const { unmount } = render(<NotificationsPage center={centerOf({ items: null })} />);
    expect(screen.getByTestId('notifications-loading')).toBeInTheDocument();
    unmount();

    render(<NotificationsPage center={centerOf({ items: [] })} />);
    expect(screen.getByTestId('notifications-empty')).toBeInTheDocument();
    unmount();

    render(<NotificationsPage center={centerOf({ error: 'internal_error' })} />);
    expect(screen.getByRole('alert')).toHaveAttribute('data-testid', 'notifications-error');
  });
});