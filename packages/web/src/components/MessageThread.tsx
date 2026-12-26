import { useState, type ReactElement } from 'react';
import { Icon } from './Icon';
import { Markdown } from './Markdown';
import { QuestionRecap } from './QuestionRecap';
import { formatDateTime, parseJsonSafe } from '../format';
import type { Message } from '../api/types';

export function optionsOf(message: Message): string[] {
  const parsed = parseJsonSafe<unknown[]>(message.options_json, null);
  return Array.isArray(parsed) ? parsed.filter((o): o is string => typeof o === 'string') : [];
}

export function answeredOf(message: Message): { answered: boolean; answer?: string } {
  // Hub answerQuestion 落 meta 的字段为 answered_option；answer 为旧测试/兼容别名
  const meta = parseJsonSafe<{ answered?: boolean; answer?: string; answered_option?: string }>(message.meta_json, null);
  return { answered: meta?.answered === true, answer: meta?.answered_option ?? meta?.answer };
}

export interface MessageBubbleProps {
  message: Message;
  /** 终止态（done/failed/cancelled）：question 选项禁点 */
  terminal: boolean;
  /** 发送进行中：选项禁点（防并发答复） */
  busy: boolean;
  onAnswer: (message: Message, option: string) => Promise<void>;
  /** 对话组内非组首条目：不渲染角色/时间头（角色+时间只在组首显示一次，T-78） */
  hideHead?: boolean;
  /** 悬浮提示（组内逐条时间 hover 显示）；设置时套在气泡根节点 title */
  timeTitle?: string;
}

/**
 * 单条消息气泡：角色由 author_type 决定（我/Agent/系统）；question 含选项按钮/已答复标记；
 * 已答复态追加只读回顾行（T-129 方案 A，QuestionRecap 共享组件）。
 * 正文渲染分级（T-58/详情页重构）：agent 消息接共享 Markdown（叙述含标题/列表/代码块）；
 * user/system 保持纯文本（沿用聊天面板先例——用户随手写的 #/- 不该被意外渲染）。
 * Markdown 组件保证安全（raw HTML 转义为字面文本、禁协议链接，第三方安全审计 xss.tp 覆盖）。
 * 页面不直接消费本组件与 MessageThread：任务详情走 TaskConversation 对话流合并渲染，
 * 二者保留作为消息气泡原语与第三方审计入口。
 */
export function MessageBubble({ message, terminal, busy, onAnswer, hideHead = false, timeTitle }: MessageBubbleProps): ReactElement {
  const m = message;
  const answered = answeredOf(m);
  const options = optionsOf(m);
  return (
    <div
      className={`msg msg-${m.author_type} kind-${m.kind}`}
      data-testid={`msg-${m.id}`}
      data-author={m.author_type}
      title={timeTitle}
    >
      {hideHead ? null : (
        <div className="msg-head">
          <span className="msg-author">{m.author_type === 'system' ? '系统' : m.author_type === 'user' ? '我' : 'Agent'}</span>
          <span className="msg-time">{formatDateTime(m.created_at)}</span>
        </div>
      )}
      {m.author_type === 'agent' ? (
        <Markdown content={m.content} className="msg-content msg-md" />
      ) : (
        <div className="msg-content">{m.content}</div>
      )}
      {m.kind === 'question' ? (
        <div className="msg-options">
          {answered.answered ? (
            <>
              {/* 已答复标记行保留（状态锚点）；有选项时追加只读回顾行（T-129 方案 A） */}
              <span className="answered-mark" data-testid={`answered-${m.id}`}>
                已答复{answered.answer ? `：${answered.answer}` : ''}
              </span>
              {options.length > 0 ? <QuestionRecap options={options} answer={answered.answer ?? ''} idPrefix={`qrecap-${m.id}`} /> : null}
            </>
          ) : (
            options.map((opt, i) => (
              <button
                key={`${m.id}-${i}`}
                type="button"
                data-testid={`qopt-${i}`}
                disabled={terminal || busy}
                onClick={() => void onAnswer(m, opt)}
              >
                {opt}
              </button>
            ))
          )}
          {options.length === 0 && !answered.answered ? <span className="hint">（等待输入答复）</span> : null}
        </div>
      ) : null}
    </div>
  );
}

export interface MessageThreadProps {
  messages: Message[];
  /** 终止态（done/failed/cancelled）：禁写（后端 409 terminal_state 守卫） */
  terminal: boolean;
  /** question 选项点选答复：POST messages {content: option} */
  onAnswer: (message: Message, option: string) => Promise<void>;
  /** 普通发送：返回 true 表示成功（清空输入框） */
  onSend: (content: string) => Promise<boolean>;
}

/**
 * 消息线程（独立区块形态）：system/user/agent 气泡 + question 选项按钮 + 写入框（终止态禁用）。
 * 页面已改走 TaskConversation 对话流（T-45）；本组件保留供第三方安全审计直接渲染（xss.tp）。
 */
export function MessageThread({ messages, terminal, onAnswer, onSend }: MessageThreadProps): ReactElement {
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);

  const send = async (): Promise<void> => {
    const content = draft.trim();
    if (!content || busy) return;
    setBusy(true);
    try {
      const ok = await onSend(content);
      if (ok) setDraft('');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="message-thread-section" aria-label="消息线程">
      <h3>消息线程</h3>
      {/* 分区说明（T-40）：消息区用途 + question 答复方式 */}
      <p className="field-hint">执行期间可发消息向 Agent 补充指令；Agent 提问时点选选项或在下方输入框答复</p>
      <div className="message-thread" data-testid="message-thread">
        {messages.length === 0 ? <p className="empty">暂无消息</p> : null}
        {messages.map((m) => (
          <MessageBubble key={m.id} message={m} terminal={terminal} busy={busy} onAnswer={onAnswer} />
        ))}
      </div>

      {terminal ? (
        <p className="form-error" data-testid="terminal-hint">
          任务已终止（done/failed/cancelled），不能再发送消息。
        </p>
      ) : (
        <div className="composer">
          <textarea
            aria-label="消息内容"
            data-testid="message-input"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder={busy ? '发送中…' : '输入消息…'}
            rows={2}
          />
          <button type="button" data-testid="message-send" disabled={busy || draft.trim() === ''} onClick={() => void send()}>
            <Icon name="send" />
            发送
          </button>
        </div>
      )}
    </section>
  );
}