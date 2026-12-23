import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type ReactElement } from 'react';
import { CHAT_TEXT_MAX } from '@taskrelay/shared';
import { Icon } from './Icon';
import { Markdown } from './Markdown';
import { ApiClient, ApiError, getDefaultClient } from '../api/client';
import { chatErrorText } from '../constants';
import { useWsStore } from '../ws/context';
import type { ChatMessage, ChatSession, ChatSummary } from '../api/types';

/**
 * Agent 沟通面板（需求沟通聊天）：新建任务对话框侧栏。
 * 实时性（P1）：`chat.event` 帧（USER_PUSH 第 8 帧）→ 按消息 id 去重合并，亚秒级到达；
 * REST 全量轮询保留作断线重连校准/降级兜底（会话消息量小，2s 间隔）。
 * 总结元回合终态监测：summarizeFromId（请求行 id）之后的 summary 行 = 成功（携 session.summary）；
 * 请求行 failed = 失败（error 码转中文指引）；经 onSummarySettled 回调对话框层回填表单。
 * chat.event 不携带 session.summary → 帧到达后立即 REST 校准一轮（合并先行动，校准兜终态）。
 */

export type ChatSummarySettled = { ok: true; summary: ChatSummary } | { ok: false; error: string };

export interface AgentChatPanelProps {
  session: ChatSession;
  /** 测试注入；缺省模块单例 */
  client?: ApiClient;
  /** 收起面板（会话保留，可再展开） */
  onClose: () => void;
  /** 对话框层「从对话生成」点击后设置的总结请求行 id；null/undefined = 无进行中的总结 */
  summarizeFromId?: number | null;
  onSummarySettled?: (result: ChatSummarySettled) => void;
  /** 轮询间隔毫秒（缺省 2000；测试注入小值加速） */
  pollIntervalMs?: number;
}

const DEFAULT_POLL_MS = 2000;

export function AgentChatPanel({
  session,
  client,
  onClose,
  summarizeFromId,
  onSummarySettled,
  pollIntervalMs = DEFAULT_POLL_MS,
}: AgentChatPanelProps): ReactElement {
  const api = client ?? getDefaultClient();
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  // 会话状态以轮询回写为准（他端建任务关会话等场景面板即时反映只读态；创建时快照仅初值）
  const [sess, setSess] = useState<ChatSession>(session);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  // 回调/追踪 id 经 ref 读取：轮询 effect 不因父层渲染频率重建（避免 setInterval 抖动）
  const summarizeFromIdRef = useRef<number | null>(summarizeFromId ?? null);
  summarizeFromIdRef.current = summarizeFromId ?? null;
  const settledRef = useRef(false);
  const onSummarySettledRef = useRef(onSummarySettled);
  onSummarySettledRef.current = onSummarySettled;
  // 轮询 tick 句柄（chat.event 帧到达后触发一轮校准；卸载/重建时复位为 no-op）
  const tickRef = useRef<() => void>(() => undefined);
  // 新的总结请求 → 重置终态监测（同一请求只回调一次）
  useEffect(() => {
    settledRef.current = false;
  }, [summarizeFromId]);

  useEffect(() => {
    let alive = true;
    const detectSummary = (res: { session: ChatSession; messages: ChatMessage[] }): void => {
      const fromId = summarizeFromIdRef.current;
      if (fromId === null || settledRef.current) return;
      const summaryRow = res.messages.find((m) => m.kind === 'summary' && m.id > fromId);
      const reqRow = res.messages.find((m) => m.id === fromId);
      if (summaryRow) {
        settledRef.current = true;
        if (res.session.summary) onSummarySettledRef.current?.({ ok: true, summary: res.session.summary });
        else onSummarySettledRef.current?.({ ok: false, error: chatErrorText('parse_failed') });
      } else if (reqRow && reqRow.status === 'failed') {
        settledRef.current = true;
        onSummarySettledRef.current?.({ ok: false, error: chatErrorText(reqRow.error ?? 'failed') });
      }
    };
    const tick = async (): Promise<void> => {
      try {
        const res = await api.getChatSession(session.id);
        if (!alive) return;
        setMessages(res.messages);
        setSess(res.session);
        setPollError(null);
        detectSummary(res);
      } catch (err) {
        if (alive) setPollError(err instanceof ApiError ? err.code : 'poll_failed');
      }
    };
    tickRef.current = () => {
      void tick();
    };
    void tick();
    const timer = setInterval(() => {
      void tick();
    }, pollIntervalMs);
    return () => {
      alive = false;
      clearInterval(timer);
      tickRef.current = () => undefined;
    };
  }, [api, session.id, pollIntervalMs]);

  // chat.event 实时帧（P1 第 8 帧）：按消息 id 去重合并（已存在=状态推进替换，不存在=追加排序），
  // 随后立即 REST 校准一轮（summary 终态判定依赖 session.summary，帧载荷不携带）
  const store = useWsStore();
  useEffect(() => {
    if (!store) return;
    return store.onFrame((frame) => {
      if (typeof frame !== 'object' || frame === null) return;
      const f = frame as { type?: unknown; session_id?: unknown; message?: unknown };
      if (f.type !== 'chat.event' || f.session_id !== session.id) return;
      const msg = f.message as ChatMessage | undefined;
      if (!msg || typeof msg.id !== 'number') return;
      setMessages((prev) => {
        const idx = prev.findIndex((m) => m.id === msg.id);
        if (idx >= 0) {
          const next = [...prev];
          next[idx] = msg;
          return next;
        }
        return [...prev, msg].sort((a, b) => a.id - b.id);
      });
      tickRef.current();
    });
  }, [store, session.id]);

  // 新消息/思考态 → 滚到底部（chat-messages 容器内滚动）；依赖末条 id 而非长度：
  // 轮询整组替换时长度可能不变（pending→replied 同帧），长度依赖会漏滚
  const visible = messages.filter((m) => m.kind === 'message');
  const pending = visible.some((m) => m.status === 'pending');
  const lastVisibleId = visible.length > 0 ? visible[visible.length - 1].id : null;
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lastVisibleId, pending]);

  const send = async (content: string): Promise<void> => {
    if (sending || pending || sess.status === 'closed') return;
    setSending(true);
    setSendError(null);
    try {
      const msg = await api.postChatMessage(session.id, content);
      setMessages((prev) => (prev.some((m) => m.id === msg.id) ? prev : [...prev, msg]));
    } catch (err) {
      setSendError(err instanceof ApiError ? err.code : 'send_failed');
    } finally {
      setSending(false);
    }
  };

  const submitContent = (): void => {
    const content = input.trim();
    if (!content || sending || pending) return;
    setInput('');
    void send(content);
  };

  const onSubmit = (e: FormEvent<HTMLFormElement>): void => {
    e.preventDefault();
    submitContent();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      submitContent();
    }
  };

  const closed = sess.status === 'closed';

  return (
    <div className="chat-panel" data-testid="chat-panel" aria-label="Agent 沟通">
      <div className="chat-header">
        <div className="chat-header-text">
          <h3>
            <Icon name="messages-square" />
            Agent 沟通
          </h3>
          <p className="field-hint">与 Agent 对话澄清需求、确认方案；沟通后可用描述框上方「从对话生成」回填标题与描述，对话记录将作为任务起始上下文</p>
        </div>
        <button type="button" className="modal-close" data-testid="chat-close" aria-label="收起沟通面板" onClick={onClose}>
          <Icon name="x" size={16} />
        </button>
      </div>

      <div className="chat-messages" data-testid="chat-messages" ref={scrollRef}>
        {visible.length === 0 ? (
          <p className="hint chat-empty">说说你的大致想法，例如「我想给报表页加导出功能，不确定 CSV 还是 Excel 合适」，Agent 会帮你澄清需求、确认方案</p>
        ) : (
          visible.map((m) => (
            <div key={m.id} className={`chat-msg chat-msg-${m.role}`} data-testid={`chat-msg-${m.role}`}>
              {/* Agent 回复以共享 Markdown 组件渲染（P1）；用户消息保持纯文本（保留换行原貌） */}
              {m.role === 'agent' ? (
                <div className="chat-bubble chat-bubble-md">
                  <Markdown content={m.content} />
                </div>
              ) : (
                <div className="chat-bubble">{m.content}</div>
              )}
              {m.status === 'failed' ? (
                <div className="chat-msg-error" role="alert" data-testid="chat-msg-error">
                  <span>{chatErrorText(m.error)}</span>
                  <button type="button" data-testid="chat-resend" disabled={pending || closed} onClick={() => void send(m.content)}>
                    <Icon name="rotate-ccw" />
                    重发
                  </button>
                </div>
              ) : null}
            </div>
          ))
        )}
        {pending ? (
          <div className="chat-msg chat-msg-agent" data-testid="chat-pending">
            <div className="chat-bubble chat-thinking">Agent 正在思考…</div>
          </div>
        ) : null}
      </div>

      {pollError ? (
        <p className="form-error server-error" data-testid="chat-poll-error">
          连接异常：{chatErrorText(pollError)}
        </p>
      ) : null}
      {sendError && !pending ? (
        <p className="form-error server-error" data-testid="chat-send-error">
          {chatErrorText(sendError)}
        </p>
      ) : null}

      <form className="chat-input-row" onSubmit={onSubmit} data-testid="chat-form" noValidate>
        <textarea
          data-testid="chat-input"
          aria-label="聊天内容"
          value={input}
          rows={3}
          maxLength={CHAT_TEXT_MAX}
          placeholder={closed ? '会话已结束（已由其创建任务）' : pending ? '等待 Agent 回复…' : '输入你的问题或补充（Enter 发送，Shift+Enter 换行）'}
          disabled={closed || sending}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={onKeyDown}
        />
        <button type="submit" data-testid="chat-send" disabled={closed || sending || pending || input.trim() === ''}>
          <Icon name="send" />
          {sending ? '发送中…' : '发送'}
        </button>
      </form>
    </div>
  );
}