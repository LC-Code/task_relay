import { useEffect, type ReactElement } from 'react';
import type { ChatReplyToast } from '../state/chatUnread';

/**
 * 会话回复 toast 卡序列（T-115；独立数据源——通知中心保持纯任务类，会话回复不入
 * notifications 表，直接由 chat.event 帧驱动入队）。不自带容器：作为 children 渲染进
 * NotificationToasts 的 .notification-toasts 堆叠容器（共用 fixed 定位防两容器重叠，
 * 与任务通知 toast 同一冒泡栈）。
 *
 * 行为语义（与任务通知 toast 对齐）：30s 自动消失；点击卡片跳转对应会话（#/chats/:id）
 * 并消失；正打开的会话不产生 toast（useChatUnread 已抑制）。
 */

/** 非 pinned toast 自动消失时长（与 NotificationToasts 同款 30s） */
export const CHAT_TOAST_AUTO_DISMISS_MS = 30_000;

export interface ChatToastsProps {
  /** 回复 toast 队列（useChatUnread 帧驱动入队，Shell 层单例注入） */
  toasts: ChatReplyToast[];
  onDismiss: (key: number) => void;
}

export function ChatToasts({ toasts, onDismiss }: ChatToastsProps): ReactElement {
  return (
    <>
      {toasts.map((t) => (
        <ChatToastCard key={t.key} toast={t} onDismiss={onDismiss} />
      ))}
    </>
  );
}

function ChatToastCard({ toast, onDismiss }: { toast: ChatReplyToast; onDismiss: (key: number) => void }): ReactElement {
  useEffect(() => {
    const timer = setTimeout(() => onDismiss(toast.key), CHAT_TOAST_AUTO_DISMISS_MS);
    return () => clearTimeout(timer);
  }, [toast.key, onDismiss]);

  return (
    <div className="notification-toast chat-toast" data-testid={`chat-toast-${toast.key}`}>
      <a
        className="toast-main"
        href={`#/chats/${toast.sessionId}`}
        data-testid={`chat-toast-main-${toast.key}`}
        onClick={() => onDismiss(toast.key)}
      >
        <span className="toast-head">
          <span className="notification-chip chat-reply">会话回复</span>
        </span>
        <span className="toast-title" title={toast.topic ?? undefined}>
          {toast.topic !== null ? `Agent 回复了「${toast.topic}」` : 'Agent 回复了一条消息'}
        </span>
        <span className="toast-body">{toast.snippet}</span>
      </a>
      <button
        type="button"
        className="toast-close"
        aria-label="关闭提醒"
        data-testid={`chat-toast-close-${toast.key}`}
        onClick={() => onDismiss(toast.key)}
      >
        ×
      </button>
    </div>
  );
}
