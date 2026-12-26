import { useCallback, useEffect, useRef, useState } from 'react';
import type { ApiClient } from '../api/client';
import type { ChatSessionListItem } from '../api/types';
import type { UserSocketStore } from '../ws/socket';

/**
 * 会话未读与回复提醒状态（T-115，独立于通知中心——会话消息不进 notifications 表）。
 *
 * 数据流（T-121 轮询治理：撤 10s 定时轮询，改帧驱动 + 重连校准，与通知中心同构）：
 * - 首屏 REST 一次 GET /api/chat/sessions → sessions + totalUnread（各会话 unread_count
 *   之和，侧栏「会话」入口角标）；
 * - WS `chat.event` 帧（kind=message 且 role=agent，即 Agent 回复落库下行）：
 *   · 命中正打开会话（activeSessionId === session_id）→ POST :id/read 上报已读 + 即时刷新
 *     ——停留期间持续收敛，不产生未读；
 *   · 非正打开会话 → 入 toast 队列（右下角「Agent 回复了」提醒，点击跳会话）+ 刷新列表
 *     更新角标（未读 +1 落在 frame 驱动的 REST 校准上）。
 * - activeSessionId 变化（打开/切换会话）→ 立即上报已读 + 刷新（打开即清零，不等帧）；
 *   上报同时乐观本地清零（侧栏与列表同源即时消失），失败重试一次、仍失败回滚服务端真值；
 * - WS `chat.event` 读帧（kind=session_read 合成行，T-126）→ 本地实时清零该会话未读：
 *   他端已读上报经 hub pushUser 触达本端全部连接，跨端徽标无滞后（无需重连/等下条消息）；
 * - WS 重连 → 全量刷新校准（断线期间错过的回复帧在此收敛）。
 *
 * 帧种类不新增（chat.event 既有帧内合成 kind 扩展，7 帧漂移锁不破）；无定时轮询——角标
 * 即时性以 WS 在线为前提，断线窗口内的陈旧角标由重连校准收敛（列表侧 10s 轻轮询兜底）。
 * 列表与侧边栏共享本 hook 的同一份 sessions（T-126 消除双态）：ChatsPage 经 props 注入消费。
 */

/** 已读上报失败重试延迟（ms）：单次重试覆盖瞬时抖动；仍失败 → 刷新回滚服务端真值 */
const READ_RETRY_DELAY_MS = 1_000;

/** 单条回复 toast（ChatToasts 渲染；key 递增防重） */
export interface ChatReplyToast {
  key: number;
  /** 回复所属会话（点击跳转 #/chats/:id） */
  sessionId: number;
  /** 会话主题（topic 优先；列表未加载时回退消息片段） */
  topic: string | null;
  /** 回复内容预览（单行截断，hub 已 ≤80 字） */
  snippet: string;
}

/** chat.event 中「Agent 回复」判别：kind=message 且 role=agent（用户消息/task_progress/
 * tool_activity/注入回执等下行帧不触发提醒） */
function isAgentReplyFrame(frame: unknown): frame is { type: 'chat.event'; session_id: number; message: { kind: string; role: string; content: string } } {
  if (typeof frame !== 'object' || frame === null) return false;
  const f = frame as { type?: unknown; session_id?: unknown; message?: { kind?: unknown; role?: unknown; content?: unknown } };
  return (
    f.type === 'chat.event' &&
    typeof f.session_id === 'number' &&
    typeof f.message === 'object' &&
    f.message !== null &&
    f.message.kind === 'message' &&
    f.message.role === 'agent' &&
    typeof f.message.content === 'string'
  );
}

/** chat.event 读帧判别（T-126）：kind=session_read 合成行（负数 id、不落库）——
 * hub 已读游标推进成功后推账号所有者全部在线端 */
function isSessionReadFrame(frame: unknown): frame is { type: 'chat.event'; session_id: number } {
  if (typeof frame !== 'object' || frame === null) return false;
  const f = frame as { type?: unknown; session_id?: unknown; message?: { kind?: unknown } };
  return (
    f.type === 'chat.event' &&
    typeof f.session_id === 'number' &&
    typeof f.message === 'object' &&
    f.message !== null &&
    f.message.kind === 'session_read'
  );
}

export interface ChatUnreadState {
  /** null = 初始加载未完成（未认证/client 缺省保持 null） */
  sessions: ChatSessionListItem[] | null;
  /** 各会话未读数之和（侧栏「会话」入口角标 / 移动端会话 Tab 角标） */
  totalUnread: number;
  /** 回复 toast 队列（旧→新；入队时已裁剪至上限 5 条，ChatToasts 负责 30s 自动消失） */
  toasts: ChatReplyToast[];
  dismissToast: (key: number) => void;
  /** 全量刷新校准（T-126 暴露给 ChatsPage 10s 轻轮询作兜底：列表与单源共享同一份数据） */
  refresh: () => void;
}

export function useChatUnread(client: ApiClient | null, store: UserSocketStore | null, activeSessionId: number | null): ChatUnreadState {
  const [sessions, setSessions] = useState<ChatSessionListItem[] | null>(null);
  const [toasts, setToasts] = useState<ChatReplyToast[]>([]);
  /** 正打开会话 id 的最新值（帧回调读，不重挂订阅） */
  const activeRef = useRef<number | null>(activeSessionId);
  useEffect(() => {
    activeRef.current = activeSessionId;
  }, [activeSessionId]);
  /** toast key 递增（会话 id 不唯一——同会话连发多条回复） */
  const toastKeyRef = useRef(0);
  /** sessions 最新值（帧回调查 topic 用，避免闭包读旧列表） */
  const sessionsRef = useRef<ChatSessionListItem[] | null>(null);

  const refresh = useCallback((): void => {
    if (!client) return;
    client
      .listChatSessions()
      .then((rows) => {
        sessionsRef.current = rows;
        setSessions(rows);
      })
      .catch(() => undefined); // 未读角标非关键路径：失败静默，下轮轮询兜底
  }, [client]);

  /** 重试定时器集合（卸载/登出统一清理，防卸载后回写） */
  const retryTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());
  useEffect(
    () => () => {
      retryTimersRef.current.forEach((t) => clearTimeout(t));
      retryTimersRef.current.clear();
    },
    [],
  );

  /** 本地实时清零某会话未读（乐观清零与读帧消费共用）：不可变替换列表行，
   *  sessionsRef 同步（帧回调读 ref 防旧闭包）；列表与侧边栏同源 → 同帧双清 */
  const zeroUnread = useCallback((id: number): void => {
    const prev = sessionsRef.current;
    if (prev === null) return;
    const target = prev.find((s) => s.id === id);
    if (target === undefined || (target.unread_count ?? 0) === 0) return;
    const next = prev.map((s) => (s.id === id ? { ...s, unread_count: 0 } : s));
    sessionsRef.current = next;
    setSessions(next);
  }, []);

  /** 已读上报：乐观清零立即消失 → POST；瞬时失败重试一次，仍失败 refresh 回滚服务端真值
   *  （上报失败 ≠ 已读：回滚后徽标恢复真实未读，不留错误残留；成功路径 refresh 再校准） */
  const reportRead = useCallback(
    (id: number): void => {
      if (!client) return;
      client.markChatSessionRead(id).then(refresh, () => {
        const timer = setTimeout(() => {
          retryTimersRef.current.delete(timer);
          client.markChatSessionRead(id).then(refresh, refresh);
        }, READ_RETRY_DELAY_MS);
        retryTimersRef.current.add(timer);
      });
    },
    [client, refresh],
  );

  const markRead = useCallback(
    (id: number): void => {
      if (!client) return;
      zeroUnread(id); // 乐观清零：徽标即时消失（不等上报往返）
      reportRead(id);
    },
    [client, zeroUnread, reportRead],
  );

  // 初始加载（首屏 REST 一次；登出 → client=null → 状态清零）
  useEffect(() => {
    if (!client) {
      sessionsRef.current = null;
      setSessions(null);
      setToasts([]);
      return;
    }
    refresh();
  }, [client, refresh]);

  // 打开/切换会话：立即上报已读 + 刷新（打开即清零；帧回调对停留期新回复兜同一路径）
  useEffect(() => {
    if (client === null || activeSessionId === null) return;
    markRead(activeSessionId);
  }, [client, activeSessionId, markRead]);

  // WS 帧驱动 + 重连校准：读帧（session_read）→ 本地实时清零；Agent 回复 → 正打开会话上报
  // 已读 / 其他会话入 toast 队列并刷新角标；重连 → 全量刷新（断线窗口内错过的帧在此收敛）
  useEffect(() => {
    if (!store) return;
    const offFrame = store.onFrame((frame) => {
      if (isSessionReadFrame(frame)) {
        zeroUnread(frame.session_id); // T-126 跨端实时清零：他端已读 → 本端徽标即时消失
        return;
      }
      if (!isAgentReplyFrame(frame)) return;
      if (activeRef.current === frame.session_id) {
        markRead(frame.session_id); // 正看着：立即上报已读（toast 抑制）
        return;
      }
      const found = sessionsRef.current?.find((s) => s.id === frame.session_id);
      const snippet = frame.message.content.replace(/\s+/g, ' ').trim().slice(0, 80);
      toastKeyRef.current += 1;
      const toast: ChatReplyToast = {
        key: toastKeyRef.current,
        sessionId: frame.session_id,
        topic: found?.topic ?? (found?.summary?.title ?? null),
        snippet: snippet === '' ? '（图片消息）' : snippet,
      };
      setToasts((prev) => [...prev, toast].slice(-5));
      refresh(); // 未读数随回复增长（REST 校准一拍）
    });
    const offReconnect = store.onReconnect(() => refresh());
    return () => {
      offFrame();
      offReconnect();
    };
  }, [store, markRead, refresh, zeroUnread]);

  const dismissToast = useCallback((key: number): void => {
    setToasts((prev) => prev.filter((t) => t.key !== key));
  }, []);

  const totalUnread = (sessions ?? []).reduce((sum, s) => sum + (s.unread_count ?? 0), 0);
  return { sessions, totalUnread, toasts, dismissToast, refresh };
}
