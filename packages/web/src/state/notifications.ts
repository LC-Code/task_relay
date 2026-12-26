import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, type ApiClient } from '../api/client';
import type { Notification } from '../api/types';
import type { UserSocketStore } from '../ws/socket';

/**
 * 系统通知中心状态（通知模块）。
 * 实时性约束：用户 WS 推送事件钉死 7 个（doc-alignment 漂移锁，不新增通知帧）→
 * 由既有 task.status（任意迁移，含答复后回 running 的置读消解）与 task.message(question)
 * 帧驱动防抖 REST 校准刷新；断线重连立即全量刷新（对齐 socket store 校准语义）。
 */

/** 帧驱动刷新的防抖窗口（连发状态帧合并为一次 GET） */
const REFRESH_DEBOUNCE_MS = 300;

export interface NotificationCenter {
  /** null = 初始加载未完成（未认证/client 缺省保持 null） */
  items: Notification[] | null;
  unreadCount: number;
  error: string | null;
  refresh: () => void;
  markRead: (id: number) => Promise<void>;
  markAllRead: () => Promise<void>;
}

/** 通知触发帧判别：task.status 任意迁移；task.message 仅 question（待确认通知新增）；
 *  chat.event（T-115）仅 kind=message：会话回复帧入同一防抖刷新通道——通知中心本体仍纯
 *  任务类（无会话条目，刷新无副作用），挂在同一触发通道保证两套提醒帧驱动语义一致；
 *  tool_activity 等高频合成帧不触发（避免无谓刷新） */
function isNotificationTrigger(frame: unknown): boolean {
  if (typeof frame !== 'object' || frame === null) return false;
  const f = frame as { type?: unknown; message?: { kind?: unknown } };
  if (f.type === 'task.status') return true;
  if (f.type === 'task.message') return f.message?.kind === 'question';
  if (f.type === 'chat.event') return f.message?.kind === 'message';
  return false;
}

export function useNotificationCenter(client: ApiClient | null, store: UserSocketStore | null): NotificationCenter {
  const [items, setItems] = useState<Notification[] | null>(null);
  const [unreadCount, setUnreadCount] = useState(0);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback((): void => {
    if (!client) return;
    client
      .listNotifications()
      .then((res) => {
        setItems(res.notifications);
        setUnreadCount(res.unread_count);
        setError(null);
      })
      .catch((err: unknown) => {
        setError(err instanceof ApiError ? err.code : 'notifications_load_failed');
      });
  }, [client]);

  // 稳定引用：WS 订阅 effect 不随 refresh/client 变化重挂
  const refreshRef = useRef(refresh);
  useEffect(() => {
    refreshRef.current = refresh;
  }, [refresh]);

  // 初始加载 / 会话切换（登出 → client=null → 状态清零）
  useEffect(() => {
    if (!client) {
      setItems(null);
      setUnreadCount(0);
      setError(null);
      return;
    }
    refresh();
  }, [client, refresh]);

  // WS 帧驱动校准（防抖）+ 重连全量刷新
  useEffect(() => {
    if (!store) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const schedule = (): void => {
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        refreshRef.current();
      }, REFRESH_DEBOUNCE_MS);
    };
    const offFrame = store.onFrame((frame) => {
      if (isNotificationTrigger(frame)) schedule();
    });
    const offReconnect = store.onReconnect(() => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      refreshRef.current();
    });
    return () => {
      offFrame();
      offReconnect();
      if (timer !== null) clearTimeout(timer);
    };
  }, [store]);

  const markRead = useCallback(
    async (id: number): Promise<void> => {
      if (!client) return;
      try {
        await client.markNotificationRead(id);
      } catch {
        /* 保持当前展示；随后的校准刷新以服务端状态为准 */
      }
      refreshRef.current();
    },
    [client],
  );

  const markAllRead = useCallback(async (): Promise<void> => {
    if (!client) return;
    try {
      await client.markAllNotificationsRead();
    } catch {
      /* 同上：校准刷新兜底 */
    }
    refreshRef.current();
  }, [client]);

  return { items, unreadCount, error, refresh, markRead, markAllRead };
}