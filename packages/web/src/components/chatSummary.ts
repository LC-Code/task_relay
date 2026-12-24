import { chatErrorText } from '../constants';
import type { ChatMessage, ChatSession, ChatSummary } from '../api/types';

/** 总结元回合终态：成功（携会话 summary）或失败（错误文案） */
export type ChatSummarySettled = { ok: true; summary: ChatSummary } | { ok: false; error: string };

/**
 * 总结元回合终态判定（纯函数，面板轮询与移动端对话框轮询共用单一事实源）：
 * summarizeFromId（请求行 id）之后的 summary 行 = 成功（session.summary 缺失视为解析失败）；
 * 请求行 failed = 失败（error 码转中文指引）；两者皆无 = 未终态（null，继续轮询）。
 */
export function detectChatSummarySettlement(
  res: { session: ChatSession; messages: ChatMessage[] },
  summarizeFromId: number,
): ChatSummarySettled | null {
  const summaryRow = res.messages.find((m) => m.kind === 'summary' && m.id > summarizeFromId);
  if (summaryRow) {
    return res.session.summary
      ? { ok: true, summary: res.session.summary }
      : { ok: false, error: chatErrorText('parse_failed') };
  }
  const reqRow = res.messages.find((m) => m.id === summarizeFromId);
  if (reqRow && reqRow.status === 'failed') {
    return { ok: false, error: chatErrorText(reqRow.error ?? 'failed') };
  }
  return null;
}
