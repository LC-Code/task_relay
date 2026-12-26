import type { ReactElement } from 'react';

/** 卡内截断（T-129）：超 60 字截断加省略号——全文仍在历史用户气泡中，不丢信息 */
export function truncateRecap(text: string, max = 60): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

export interface QuestionRecapProps {
  /** 原问题全部选项（只读回顾呈现） */
  options: string[];
  /** 答复全文（未截断）：匹配选项与截断展示都用它 */
  answer: string;
  /** data-testid 前缀：选项条目 = `${idPrefix}-opt-${i}`，说明条目 = `${idPrefix}-note` */
  idPrefix: string;
}

/**
 * 已答复态问题卡只读回顾（T-129 定稿方案 A）：全部选项以 span 只读呈现（无按钮语义、禁点），
 * 供回溯「当时有哪些选项、自己答了什么」；答复匹配到某选项 → 该条目高亮（✓ 前缀）；
 * 自由输入无匹配选项 → 全部选项置灰只读 + 高亮「✓ 我的说明：<截断 60 字>」条目作回溯锚点。
 * 两处消费同源防漂移：MessageBubble（任务详情对话流）与 AgentChatPanel 提问气泡。
 */
export function QuestionRecap({ options, answer, idPrefix }: QuestionRecapProps): ReactElement {
  const trimmed = answer.trim();
  const picked = options.indexOf(trimmed);
  const isFree = picked === -1;
  return (
    <>
      {options.map((opt, i) => (
        <span
          key={`${idPrefix}-opt-${i}`}
          className={`qopt-recap${picked === i ? ' qopt-recap-picked' : isFree ? ' qopt-recap-dim' : ''}`}
          data-testid={`${idPrefix}-opt-${i}`}
        >
          {picked === i ? '✓ ' : ''}
          {opt}
        </span>
      ))}
      {isFree && trimmed !== '' ? (
        <span className="qopt-recap-note" data-testid={`${idPrefix}-note`}>
          ✓ 我的说明：{truncateRecap(trimmed)}
        </span>
      ) : null}
    </>
  );
}