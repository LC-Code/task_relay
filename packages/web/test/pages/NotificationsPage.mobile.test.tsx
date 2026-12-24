/**
 * T-69 移动端通知列表精简：T-编号 + 事件徽章 + 一行摘要 + 相对时间；
 * 整段 Agent 分析正文（notification-body）与页头说明不再渲染。桌面形态见 NotificationsPage.test.tsx。
 */
import { describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NotificationsPage } from '../../src/pages/NotificationsPage';
import type { NotificationCenter } from '../../src/state/notifications';
import { notification } from '../helpers/fixtures';
import { stubMatchMedia } from '../helpers/mobile';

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

describe('NotificationsPage 移动端精简形态', () => {
  it('卡片两行：徽章 + T-编号 + 相对时间 + 一行摘要（body 单行节点）', () => {
    stubMatchMedia(true);
    const center = centerOf({
      items: [
        notification({ id: 1, type: 'task_done', task_public_id: 'T-68', task_title: '推送自愈修复', body: '结果摘要第一段。'.repeat(20), created_at: new Date(Date.now() - 3600_000).toISOString() }),
        notification({ id: 2, type: 'task_failed', task_public_id: 'T-67', task_title: '详情页改版', body: '错误摘要', read_at: '2026-12-25 00:30:00' }),
        notification({ id: 3, type: 'task_waiting_confirm', task_public_id: 'T-66', task_title: '滚动修复', body: null }),
      ],
    });
    const { container } = render(<NotificationsPage center={center} />);

    const rows = within(screen.getByTestId('notification-list')).getAllByRole('listitem');
    expect(rows).toHaveLength(3);

    const r1 = rows[0]!;
    expect(within(r1).getByText('任务完成')).toBeInTheDocument();
    expect(within(r1).getByText('T-68')).toBeInTheDocument();
    expect(within(r1).getByTestId('unread-dot-1')).toBeInTheDocument();
    // 相对时间（非精确到秒的本地化时间）
    expect(within(r1).getByText(/分钟前|小时前|天前|刚刚/)).toBeInTheDocument();
    // 一行摘要节点存在且承载 body
    expect(within(r1).getByTestId('notification-summary-1')).toHaveTextContent('结果摘要第一段。');
    // 整段正文节点不存在
    expect(container.querySelector('.notification-body')).toBeNull();

    expect(within(rows[1]!).getByText('任务失败')).toBeInTheDocument();
    expect(within(rows[2]!).getByText('任务待确认')).toBeInTheDocument();
    // body 缺失 → 待确认给「等答复」占位摘要
    expect(within(rows[2]!).getByTestId('notification-summary-3')).toHaveTextContent('答复');
  });

  it('任务标题不上卡面（明细进详情页）', () => {
    stubMatchMedia(true);
    const center = centerOf({ items: [notification({ id: 1, task_title: '推送自愈修复' })] });
    render(<NotificationsPage center={center} />);
    expect(screen.queryByText('推送自愈修复')).toBeNull();
  });

  it('页头说明（page-desc）不渲染', () => {
    stubMatchMedia(true);
    const { container } = render(<NotificationsPage center={centerOf()} />);
    expect(container.querySelector('.page-desc')).toBeNull();
  });

  it('点击跳转与置读行为不变（href + markRead）', async () => {
    stubMatchMedia(true);
    const user = userEvent.setup();
    const center = centerOf({ unreadCount: 1, items: [notification({ id: 4, task_public_id: 'T-7' })] });
    render(<NotificationsPage center={center} />);
    const link = screen.getByTestId('notification-main-4');
    expect(link).toHaveAttribute('href', '#/task/T-7');
    await user.click(link);
    expect(center.markRead).toHaveBeenCalledWith(4);
  });

  it('悬空任务（task_public_id=null）→ 无链接纯文本，点击仍置读', async () => {
    stubMatchMedia(true);
    const user = userEvent.setup();
    const center = centerOf({ items: [notification({ id: 5, task_public_id: null, task_title: null })] });
    render(<NotificationsPage center={center} />);
    const main = screen.getByTestId('notification-main-5');
    expect(main.tagName).not.toBe('A');
    await user.click(main);
    expect(center.markRead).toHaveBeenCalledWith(5);
  });
});
