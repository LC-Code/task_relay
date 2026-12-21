/**
 * 悬浮通知（右下方 toast）：
 * - 基线语义：首次加载不弹历史 task_done/failed，仅弹未读 task_waiting_confirm（可常驻）；
 * - 新到未读通知 → 弹出；多条同到 → 冒泡向上顶（DOM 上→下 = 旧→新，最新在最下）；
 * - 非 pinned 30 秒自动消失；pinned（待确认）不自动消失，通知置读/消失即移除；
 * - 点击 → 置读 + 跳转任务详情 + 消失；关闭按钮 → 仅消失不置读；
 * - 同到超出上限 → 丢弃最旧超额（通知中心仍是完整记录）；items=null（登出）→ 清空并重置基线。
 */
import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { MAX_VISIBLE_TOASTS, NotificationToasts, TOAST_AUTO_DISMISS_MS } from '../../src/components/NotificationToasts';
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

/** 先以空列表建立基线，再推入新通知触发弹出（绕过基线阶段的历史压制语义） */
function renderFresh(initial: NotificationCenter = centerOf()): {
  rerender: (center: NotificationCenter) => void;
} {
  const view = render(<NotificationToasts center={initial} />);
  return { rerender: (center: NotificationCenter) => view.rerender(<NotificationToasts center={center} />) };
}

function shownToastIds(): string[] {
  return screen
    .getAllByTestId(/^toast-\d+$/)
    .map((el) => el.getAttribute('data-testid') ?? '');
}

describe('NotificationToasts 悬浮通知', () => {
  it('首次基线：历史未读 task_done 不弹（避免进页轰炸），未读 task_waiting_confirm 弹且常驻', () => {
    render(
      <NotificationToasts
        center={centerOf({
          // hub 列表 id DESC（新→旧）
          items: [
            notification({ id: 2, type: 'task_waiting_confirm', task_public_id: 'T-9', task_title: '待确认的任务' }),
            notification({ id: 1, type: 'task_done', task_public_id: 'T-1' }),
          ],
        })}
      />,
    );
    expect(screen.queryByTestId('toast-1')).toBeNull();
    expect(screen.getByTestId('toast-2')).toBeInTheDocument();
    expect(screen.getByTestId('toast-2')).toHaveClass('pinned');
  });

  it('新到未读通知 → 弹出；已读的新到通知不弹', () => {
    const { rerender } = renderFresh();
    rerender(
      centerOf({
        items: [
          notification({ id: 3, type: 'task_failed', task_public_id: 'T-3', task_title: '失败的任务' }),
          notification({ id: 2, type: 'task_done', task_public_id: 'T-2', read_at: '2026-12-21T09:00:00.000Z' }),
        ],
      }),
    );
    expect(screen.getByTestId('toast-3')).toBeInTheDocument();
    expect(screen.queryByTestId('toast-2')).toBeNull();
  });

  it('多条同到 → 冒泡向上顶：DOM 上→下 = 旧→新（最新追加在最下）', () => {
    const { rerender } = renderFresh();
    rerender(
      centerOf({
        items: [
          notification({ id: 2, type: 'task_done', task_public_id: 'T-2' }),
          notification({ id: 1, type: 'task_done', task_public_id: 'T-1' }),
        ],
      }),
    );
    const container = screen.getByTestId('notification-toasts');
    expect(within(container).getAllByTestId(/^toast-\d+$/).map((el) => el.getAttribute('data-testid'))).toEqual([
      'toast-1',
      'toast-2',
    ]);
  });

  it(`非 pinned toast ${TOAST_AUTO_DISMISS_MS / 1000} 秒自动消失（提前一秒仍在）`, () => {
    vi.useFakeTimers();
    const { rerender } = renderFresh();
    rerender(centerOf({ items: [notification({ id: 1, type: 'task_done', task_public_id: 'T-1' })] }));
    expect(screen.getByTestId('toast-1')).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(TOAST_AUTO_DISMISS_MS - 1_000);
    });
    expect(screen.getByTestId('toast-1')).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(screen.queryByTestId('toast-1')).toBeNull();
  });

  it('pinned（task_waiting_confirm）toast 长时间不自动消失', () => {
    vi.useFakeTimers();
    const { rerender } = renderFresh();
    rerender(centerOf({ items: [notification({ id: 2, type: 'task_waiting_confirm', task_public_id: 'T-9' })] }));

    act(() => {
      vi.advanceTimersByTime(TOAST_AUTO_DISMISS_MS * 10);
    });
    expect(screen.getByTestId('toast-2')).toBeInTheDocument();
  });

  it('pinned toast 对应通知置读（已处理）→ 立即移除', () => {
    const { rerender } = renderFresh();
    const unread = notification({ id: 2, type: 'task_waiting_confirm', task_public_id: 'T-9' });
    rerender(centerOf({ items: [unread] }));
    expect(screen.getByTestId('toast-2')).toBeInTheDocument();

    rerender(centerOf({ items: [{ ...unread, read_at: '2026-12-21T09:00:00.000Z' }] }));
    expect(screen.queryByTestId('toast-2')).toBeNull();
  });

  it('pinned toast 对应通知被挤出列表（200 条上限淘汰）→ 移除', () => {
    const { rerender } = renderFresh();
    rerender(centerOf({ items: [notification({ id: 2, type: 'task_waiting_confirm', task_public_id: 'T-9' })] }));
    rerender(centerOf({ items: [] }));
    expect(screen.queryByTestId('toast-2')).toBeNull();
  });

  it('点击 toast 主体 → markRead + 跳转任务详情 + toast 消失', () => {
    const { rerender } = renderFresh();
    const center = centerOf({ items: [notification({ id: 4, type: 'task_done', task_public_id: 'T-7', task_title: '完成的任务' })] });
    rerender(center);

    const main = screen.getByTestId('toast-main-4');
    expect(main).toHaveAttribute('href', '#/task/T-7');
    fireEvent.click(main);
    expect(center.markRead).toHaveBeenCalledWith(4);
    expect(screen.queryByTestId('toast-4')).toBeNull();
  });

  it('悬空通知（task_public_id=null）→ 主体非链接，点击仍置读 + 消失', () => {
    const { rerender } = renderFresh();
    const center = centerOf({ items: [notification({ id: 5, type: 'task_failed', task_public_id: null, task_title: null })] });
    rerender(center);

    const main = screen.getByTestId('toast-main-5');
    expect(main.tagName).not.toBe('A');
    expect(screen.getByText('（任务已不存在）')).toBeInTheDocument();
    fireEvent.click(main);
    expect(center.markRead).toHaveBeenCalledWith(5);
    expect(screen.queryByTestId('toast-5')).toBeNull();
  });

  it('关闭按钮 → toast 消失且不置读（关闭 ≠ 处理）', () => {
    const { rerender } = renderFresh();
    const center = centerOf({ items: [notification({ id: 6, type: 'task_done', task_public_id: 'T-6' })] });
    rerender(center);

    fireEvent.click(screen.getByTestId('toast-close-6'));
    expect(screen.queryByTestId('toast-6')).toBeNull();
    expect(center.markRead).not.toHaveBeenCalled();
  });

  it(`同到超过 ${MAX_VISIBLE_TOASTS} 条 → 仅保留最新 ${MAX_VISIBLE_TOASTS} 条（最旧超额丢弃），关闭即移除`, () => {
    const { rerender } = renderFresh();
    // hub DESC：id 7 最新 → 1 最旧；7 条同到
    const items = [7, 6, 5, 4, 3, 2, 1].map((id) => notification({ id, type: 'task_done', task_public_id: `T-${id}` }));
    rerender(centerOf({ items }));

    // 保留最新 5 条，DOM 上→下 = 旧→新（最新 id=7 在最下）
    expect(shownToastIds()).toEqual(['toast-3', 'toast-4', 'toast-5', 'toast-6', 'toast-7']);

    fireEvent.click(screen.getByTestId('toast-close-7'));
    expect(shownToastIds()).toEqual(['toast-3', 'toast-4', 'toast-5', 'toast-6']);
  });

  it('items=null（登出/未认证）→ 清空全部 toast 并重置基线', () => {
    const { rerender } = renderFresh();
    rerender(centerOf({ items: [notification({ id: 2, type: 'task_waiting_confirm', task_public_id: 'T-9' })] }));
    expect(screen.getByTestId('toast-2')).toBeInTheDocument();

    rerender(centerOf({ items: null }));
    expect(screen.queryByTestId('notification-toasts')).toBeNull();

    // 重新登录：基线重建，未读待确认仍弹出（可办事项语义保持）
    rerender(centerOf({ items: [notification({ id: 2, type: 'task_waiting_confirm', task_public_id: 'T-9' })] }));
    expect(screen.getByTestId('toast-2')).toBeInTheDocument();
  });

  it('无可见 toast → 不渲染容器', () => {
    render(<NotificationToasts center={centerOf({ items: [] })} />);
    expect(screen.queryByTestId('notification-toasts')).toBeNull();
  });
});