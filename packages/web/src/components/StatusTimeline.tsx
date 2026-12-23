import { type ReactElement } from 'react';
import { formatDateTime, parseDbTimestamp } from '../format';
import { answeredOf } from './MessageThread';
import type { Message, Task } from '../api/types';

/** 里程碑骨架节点键：创建 → 认领 → 开始执行 → 终态 */
type MilestoneKey = 'created' | 'assigned' | 'started' | 'terminal';

interface MilestoneNode {
  kind: 'milestone';
  key: MilestoneKey | `question-${number}`;
  label: string;
  time: string;
  detail?: string;
  terminal?: Task['status'];
}

/** 次级记录：kind=status 系统消息（中断/重派等过程注记，小字插入节点间） */
interface SecondaryNode {
  kind: 'secondary';
  message: Message;
}

type TimelineNode = (MilestoneNode | SecondaryNode) & { at: number };

/** ISO → ms 排序键；缺失/不可解析 → +∞（沉底） */
function timeOf(iso: string | null | undefined): number {
  if (!iso) return Number.POSITIVE_INFINITY;
  const t = parseDbTimestamp(iso);
  return Number.isNaN(t) ? Number.POSITIVE_INFINITY : t;
}

/** 终态里程碑文案与语义色 class（非终态不渲染该节点） */
function terminalLabel(status: Task['status']): { label: string; cls: string } | null {
  switch (status) {
    case 'done':
      return { label: '已完成', cls: 'milestone-done' };
    case 'failed':
      return { label: '失败', cls: 'milestone-failed' };
    case 'cancelled':
      return { label: '已取消', cls: 'milestone-cancelled' };
    default:
      return null;
  }
}

/** 构建时间线节点：任务列时间戳构成固定骨架 + question 消息为确认节点 + status 消息为次级记录 */
function buildNodes(messages: Message[], task?: Task): TimelineNode[] {
  const nodes: TimelineNode[] = [];
  if (task) {
    nodes.push({ kind: 'milestone', key: 'created', label: '创建', time: task.created_at, at: timeOf(task.created_at) });
    if (task.assigned_at) {
      nodes.push({ kind: 'milestone', key: 'assigned', label: '认领', time: task.assigned_at, at: timeOf(task.assigned_at) });
    }
    if (task.started_at) {
      nodes.push({ kind: 'milestone', key: 'started', label: '开始执行', time: task.started_at, at: timeOf(task.started_at) });
    }
    const terminal = terminalLabel(task.status);
    if (terminal && task.finished_at) {
      nodes.push({
        kind: 'milestone',
        key: 'terminal',
        label: terminal.label,
        time: task.finished_at,
        at: timeOf(task.finished_at),
        terminal: task.status,
      });
    }
  }
  for (const m of messages) {
    if (m.kind === 'question') {
      const answered = answeredOf(m);
      nodes.push({
        kind: 'milestone',
        key: `question-${m.id}`,
        label: '确认问答',
        time: m.created_at,
        detail: answered.answered && answered.answer ? `所选：${answered.answer}` : m.content,
        at: timeOf(m.created_at),
      });
    } else if (m.kind === 'status') {
      nodes.push({ kind: 'secondary', message: m, at: timeOf(m.created_at) });
    }
  }
  // 稳定排序：同刻保持骨架（task 节点）先于消息节点的插入序
  return nodes.sort((a, b) => a.at - b.at);
}

export interface StatusTimelineProps {
  messages: Message[];
  /** 任务行（时间戳列驱动里程碑骨架）；缺省时退化为消息时间线（第三方审计渲染形态） */
  task?: Task;
}

/**
 * 里程碑时间线（任务详情右栏）：固定骨架关键节点（创建 → 认领 → [确认问答：时间+所选选项]
 * → 开始执行 → 终态）+ 非关键 status 记录作为节点间次级小字。竖线串联节点圆点，终态彩色收尾。
 */
export function StatusTimeline({ messages, task }: StatusTimelineProps): ReactElement {
  const nodes = buildNodes(messages, task);
  if (nodes.length === 0) return <></>;
  return (
    <section className="status-timeline" data-testid="status-timeline" aria-label="状态时间线">
      <h3>里程碑时间线</h3>
      <ul>
        {nodes.map((node) => {
          if (node.kind === 'secondary') {
            return (
              <li key={`sec-${node.message.id}`} className="tl-secondary" data-testid={`status-item-${node.message.id}`}>
                <span className="tl-time">{formatDateTime(node.message.created_at)}</span>
                <span className="tl-text">{node.message.content}</span>
              </li>
            );
          }
          const terminalCls = node.terminal ? ` ${terminalLabel(node.terminal)?.cls ?? ''}` : '';
          return (
            <li
              key={node.key}
              className={`tl-milestone${terminalCls}`}
              data-testid={`milestone-${node.key}`}
              title={formatDateTime(node.time)}
            >
              <span className="tl-dot" aria-hidden="true" />
              <span className="tl-milestone-body">
                <span className="tl-milestone-label">{node.label}</span>
                <span className="tl-time">{formatDateTime(node.time)}</span>
                {node.detail ? <span className="tl-detail">{node.detail}</span> : null}
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
