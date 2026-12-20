import { extractToolTarget } from '@taskrelay/shared';
import type { NormalizedTaskEvent } from '../ws/useTaskEvents';

export { extractToolTarget };

/** 工具调用明细（进度组内单条） */
export interface ToolCallItem {
  seq: number;
  tool: string;
  target: string | null;
}

/**
 * 进度分组：text=agent 叙述段落；tools=连续工具调用合并组；note=状态/缺口/未知类型。
 * tool_result 过程噪音不进入分组。
 */
export type ProgressGroup =
  | { kind: 'text'; seq: number; text: string }
  | { kind: 'tools'; seq: number; items: ToolCallItem[] }
  | { kind: 'note'; seq: number; label: string; body: string };

export interface ProgressStats {
  texts: number;
  toolCalls: number;
  notes: number;
}

export interface ProgressView {
  groups: ProgressGroup[];
  stats: ProgressStats;
}

const NOTE_LABELS: Record<string, string> = {
  status: '状态',
  gap: '事件缺口',
};

/** 工具名解析：兼容 agent 新 payload（tool）与旧事件/测试（name） */
export function toolNameOf(payload: Record<string, unknown>): string {
  const n = payload.name ?? payload.tool;
  return typeof n === 'string' && n.length > 0 ? n : 'tool';
}

/** 调用目标：payload.target 优先；旧事件回退 input 已知键提取 */
function toolTargetOf(payload: Record<string, unknown>): string | null {
  if (typeof payload.target === 'string' && payload.target.length > 0) return payload.target;
  return extractToolTarget(payload.input);
}

/**
 * 事件流聚合：text 保留为叙述；连续 tool_use 合并为一组（组内保留逐条 seq）；
 * tool_result 折叠丢弃；status/gap/未知类型归 note。输出顺序与事件顺序一致。
 */
export function summarizeProgress(events: NormalizedTaskEvent[]): ProgressView {
  const groups: ProgressGroup[] = [];
  const stats: ProgressStats = { texts: 0, toolCalls: 0, notes: 0 };
  for (const ev of events) {
    if (ev.type === 'tool_result') continue;
    if (ev.type === 'text') {
      stats.texts += 1;
      const text = typeof ev.payload.text === 'string' ? ev.payload.text : JSON.stringify(ev.payload);
      groups.push({ kind: 'text', seq: ev.seq, text });
      continue;
    }
    if (ev.type === 'tool_use') {
      stats.toolCalls += 1;
      const item: ToolCallItem = { seq: ev.seq, tool: toolNameOf(ev.payload), target: toolTargetOf(ev.payload) };
      const last = groups[groups.length - 1];
      if (last && last.kind === 'tools') {
        groups[groups.length - 1] = { ...last, items: [...last.items, item] };
      } else {
        groups.push({ kind: 'tools', seq: ev.seq, items: [item] });
      }
      continue;
    }
    stats.notes += 1;
    const body = typeof ev.payload.text === 'string' ? ev.payload.text : JSON.stringify(ev.payload);
    groups.push({ kind: 'note', seq: ev.seq, label: NOTE_LABELS[ev.type] ?? ev.type, body });
  }
  return { groups, stats };
}

/** 组标题聚合标签：Read×2 · Bash（按工具首次出现顺序） */
export function groupLabel(items: ToolCallItem[]): string {
  const order: string[] = [];
  const counts = new Map<string, number>();
  for (const it of items) {
    if (!counts.has(it.tool)) order.push(it.tool);
    counts.set(it.tool, (counts.get(it.tool) ?? 0) + 1);
  }
  return order.map((t) => ((counts.get(t) ?? 0) > 1 ? `${t}×${counts.get(t)}` : t)).join(' · ');
}