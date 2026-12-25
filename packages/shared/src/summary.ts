import { TEXT_MAX, TITLE_MAX } from './constants.js';

/**
 * 总结元回合产物解析（T-104 自 hub chat-service 迁入 shared，hub/web 两端共用单一事实源）：
 * Agent 总结产物原文（summary 行 content / summary_json 列）→ {title, description}。
 * 兼容三种输出形态：裸 JSON、```json 围栏、叙述夹带 JSON（取首尾花括号切片）；
 * 标题缺失/超长或描述超长 → null（调用方按解析失败处理：hub 置请求行 failed、web 不渲染卡）。
 */
export function parseSummaryJson(text: string): { title: string; description: string } | null {
  const candidates: string[] = [text.trim()];
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  if (fenced?.[1]) candidates.push(fenced[1].trim());
  const braceStart = text.indexOf('{');
  const braceEnd = text.lastIndexOf('}');
  if (braceStart >= 0 && braceEnd > braceStart) candidates.push(text.slice(braceStart, braceEnd + 1));
  for (const cand of candidates) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(cand);
    } catch {
      continue;
    }
    if (typeof parsed !== 'object' || parsed === null) continue;
    const obj = parsed as Record<string, unknown>;
    const title = typeof obj.title === 'string' ? obj.title.trim() : '';
    const description = typeof obj.description === 'string' ? obj.description : '';
    if (!title || title.length > TITLE_MAX) continue;
    if (description.length > TEXT_MAX) continue;
    return { title, description };
  }
  return null;
}