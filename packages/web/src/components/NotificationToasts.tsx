import { useCallback, useEffect, useRef, useState, type ReactElement, type ReactNode } from 'react';
import { NOTIFICATION_LABELS } from '../constants';
import type { NotificationCenter } from '../state/notifications';
import type { Notification } from '../api/types';

/**
 * 悬浮通知（右下方 toast）：与通知中心同源（useNotificationCenter 的帧驱动校准刷新），
 * 不新增通知专用 WS 推送帧。
 *
 * 行为语义：
 * - 多条通知同到 → 冒泡形式向上顶（容器 column 布局，新通知追加在底部把旧的往上顶）；
 * - task_waiting_confirm（待确认）→ pinned 常驻：不自动消失，直到通知置读（已处理）/
 *   被挤出列表或手动关闭；
 * - 其余通知 → TOAST_AUTO_DISMISS_MS 后自动消失；
 * - 同时显示上限 MAX_VISIBLE_TOASTS：超额丢弃最旧者（通知中心仍是完整记录，不丢信息）。
 *
 * 基线语义：首次加载只把既有通知记入基线（防进页历史轰炸），但未读「待确认」例外弹出
 * ——可办事项在刷新后仍醒目常驻。
 */

/** 非 pinned toast 自动消失时长（任务要求：30 秒） */
export const TOAST_AUTO_DISMISS_MS = 30_000;
/** 同时显示上限（超出丢弃最旧者） */
export const MAX_VISIBLE_TOASTS = 5;

export interface NotificationToastsProps {
  /** 通知中心状态（Shell 层 useNotificationCenter 单例注入；与侧边栏角标/通知页同源） */
  center: NotificationCenter;
  /** 追加渲染进同一堆叠容器的浮层卡（T-115 会话回复 toast：独立数据源共用容器防两
   *  fixed 定位重叠，与任务通知 toast 同一冒泡栈）；无任务 toast 时有 children 仍渲染容器 */
  children?: ReactNode;
}

export function NotificationToasts({ center, children }: NotificationToastsProps): ReactElement | null {
  const { items } = center;
  /** 当前展示中的通知（旧→新；渲染序即栈序，最新在最下） */
  const [toasts, setToasts] = useState<Notification[]>([]);
  /** 已弹出过的通知 id（防重复弹出） */
  const shownRef = useRef<Set<number>>(new Set());
  const baselineRef = useRef(false);

  useEffect(() => {
    if (items === null) {
      // 登出/未认证 → 全清并重置基线（下次登录重建）
      shownRef.current = new Set();
      baselineRef.current = false;
      setToasts([]);
      return;
    }

    // 新到未读通知 → 待弹条目（items 为 id DESC 新→旧；反转成旧→新，最新落栈底）
    const fresh: Notification[] = [];
    if (!baselineRef.current) {
      // 首次基线：全部既有 id 记入已弹集合；仅未读「待确认」弹出（pinned 常驻）
      baselineRef.current = true;
      for (const n of items) {
        shownRef.current.add(n.id);
        if (n.read_at === null && n.type === 'task_waiting_confirm') fresh.push(n);
      }
    } else {
      for (const n of items) {
        if (!shownRef.current.has(n.id) && n.read_at === null) {
          shownRef.current.add(n.id);
          fresh.push(n);
        }
      }
    }
    fresh.reverse();

    setToasts((prev) => {
      // 清理：通知已置读（他处处理）或被挤出列表（200 条上限淘汰）→ 移除对应 toast
      const alive = prev.filter((n) => {
        const cur = items.find((x) => x.id === n.id);
        return cur !== undefined && cur.read_at === null;
      });
      // 旧→新合并后仅保留最新上限条（超额丢弃最旧者）
      return [...alive, ...fresh].slice(-MAX_VISIBLE_TOASTS);
    });
  }, [items]);

  const dismiss = useCallback((id: number): void => {
    setToasts((prev) => prev.filter((n) => n.id !== id));
  }, []);

  if (toasts.length === 0 && children == null) return null;

  const open = (n: Notification): void => {
    void center.markRead(n.id);
    dismiss(n.id);
  };

  return (
    <div className="notification-toasts" data-testid="notification-toasts" role="status" aria-live="polite">
      {toasts.map((n) => (
        <ToastCard key={n.id} n={n} onDismiss={dismiss} onOpen={open} />
      ))}
      {children}
    </div>
  );
}

interface ToastCardProps {
  n: Notification;
  onDismiss: (id: number) => void;
  onOpen: (n: Notification) => void;
}

/** 单条 toast：类型徽章 + 任务编号/标题 + body 摘录 + 关闭按钮；待确认 pinned，其余 30s 自动消失 */
function ToastCard({ n, onDismiss, onOpen }: ToastCardProps): ReactElement {
  const pinned = n.type === 'task_waiting_confirm';

  useEffect(() => {
    if (pinned) return;
    const timer = setTimeout(() => onDismiss(n.id), TOAST_AUTO_DISMISS_MS);
    return () => clearTimeout(timer);
  }, [n.id, pinned, onDismiss]);

  const main = (
    <>
      <span className="toast-head">
        <span className={`notification-chip chip-${n.type}`}>{NOTIFICATION_LABELS[n.type]}</span>
        {n.task_public_id !== null ? <span className="task-pid">{n.task_public_id}</span> : null}
      </span>
      <span className="toast-title" title={n.task_title ?? undefined}>
        {n.task_title ?? '（任务已不存在）'}
      </span>
      {n.body ? <span className="toast-body">{n.body}</span> : null}
    </>
  );

  return (
    <div className={pinned ? 'notification-toast pinned' : 'notification-toast'} data-testid={`toast-${n.id}`}>
      {n.task_public_id !== null ? (
        <a
          className="toast-main"
          href={`#/task/${n.task_public_id}`}
          data-testid={`toast-main-${n.id}`}
          onClick={() => onOpen(n)}
        >
          {main}
        </a>
      ) : (
        <div className="toast-main" data-testid={`toast-main-${n.id}`} onClick={() => onOpen(n)}>
          {main}
        </div>
      )}
      <button
        type="button"
        className="toast-close"
        aria-label="关闭通知"
        data-testid={`toast-close-${n.id}`}
        onClick={() => onDismiss(n.id)}
      >
        ×
      </button>
    </div>
  );
}