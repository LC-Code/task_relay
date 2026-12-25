import { extractToolTarget } from '@taskrelay/shared';
import { parseDbTimestamp } from '../format';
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

/* ---------- 右栏 Changes 卡数据源（T-79）：文件改动事件聚合 ---------- */

/** 产生文件改动的工具（进 Changes 卡）；Read/Bash/Grep 等只读/过程类不留痕 */
export const FILE_CHANGE_TOOLS: ReadonlySet<string> = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

/** 单次文件改动事件（时间线展开行） */
export interface FileChangeEvent {
  seq: number;
  tool: string;
  /** 改动时刻（ms；缺失/不可解析为 null） */
  at: number | null;
}

/** 聚合后的单文件改动条目（Changes 卡一行） */
export interface ChangedFileEntry {
  /** 改动文件路径（工具 input 提取，保持 agent 上报原文） */
  path: string;
  /** 改动次数 */
  count: number;
  /** 各次改动事件（按事件序；时间线展开用） */
  events: FileChangeEvent[];
}

/** 工具调用事件的目标提取（文件类 input.file_path 优先）：仅 tool_use 且目标非空才聚合 */
function changeTargetOf(ev: NormalizedTaskEvent): string | null {
  const target = toolTargetOf(ev.payload);
  return target && target.trim().length > 0 ? target.trim() : null;
}

/**
 * 事件流 → 改动文件清单（Changes 卡甲阶段数据源）：仅 Edit/Write 类工具的 tool_use 计入，
 * 按文件路径聚合（路径 = 首次出现顺序），每次改动保留事件 seq/工具/时刻供时间线展开。
 * 非文件类工具（Read/Bash/Grep 等）与 tool_result 不留痕。
 */
export function changedFilesOf(events: NormalizedTaskEvent[]): ChangedFileEntry[] {
  const map = new Map<string, ChangedFileEntry>();
  for (const ev of events) {
    if (ev.type !== 'tool_use') continue;
    const tool = toolNameOf(ev.payload);
    if (!FILE_CHANGE_TOOLS.has(tool)) continue;
    const path = changeTargetOf(ev);
    if (!path) continue;
    const ts = parseDbTimestamp(ev.createdAt);
    const at = Number.isNaN(ts) ? null : ts;
    const entry = map.get(path);
    if (entry) {
      map.set(path, { ...entry, count: entry.count + 1, events: [...entry.events, { seq: ev.seq, tool, at }] });
    } else {
      map.set(path, { path, count: 1, events: [{ seq: ev.seq, tool, at }] });
    }
  }
  return [...map.values()];
}