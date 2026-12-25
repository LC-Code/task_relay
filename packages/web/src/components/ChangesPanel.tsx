import { isTerminal } from '@taskrelay/shared';
import { type ReactElement } from 'react';
import { formatChatTime } from '../format';
import { parseDiffFiles } from './DiffCommitsPanel';
import { changedFilesOf } from './progress';
import type { Task } from '../api/types';
import type { NormalizedTaskEvent } from '../ws/useTaskEvents';

/** 执行中实时 diff（乙阶段全链路）：Agent 周期上行 → Hub 存储最新快照 → WS/REST 下发 */
export interface LiveDiffState {
  /** 最新 unified diff 全文（超出单帧上限被 agent 截断时带标注） */
  diff: string;
  /** true = 内容超单帧上限被截断（展示截断标注，完整变更以任务结果 diff_snapshot 为准） */
  truncated: boolean;
  /** 快照更新时间（Hub 落库时刻；ISO/DB 串） */
  updatedAt: string | null;
}

export interface ChangesPanelProps {
  task: Task;
  /** 实时事件流（甲阶段数据源：Edit/Write 类 tool_use 聚合改动文件清单） */
  events: NormalizedTaskEvent[];
  /** 执行中实时 diff（乙阶段：WS task.live_diff + REST 兜底）；null/undefined = 甲阶段事件时间线形态 */
  liveDiff?: LiveDiffState | null;
}

/**
 * 右栏「文件改动」卡（T-79）：执行中实时展示 Agent 改了哪些文件（GitHub PR 式文件级变更），
 * 点击条目展开明细。两种形态：
 * - PR 式（乙）：liveDiff 有内容 → parseDiffFiles 逐文件 +/− 行数与真实 diff 切片展开；
 * - 事件时间线（甲）：无 liveDiff 时从 Edit/Write 事件聚合文件名 + 改动次数，展开为
 *   各次改动的时间线（工具 + 时刻）；Read/Bash/Grep 等过程工具不留痕。
 * 终态后不渲染（执行中文件卡收进结果卡「变更与提交」DiffCommitsPanel，不重复展示）；
 * 无任何文件改动时同样不渲染（卡随首个改动条目实时出现）。
 */
export function ChangesPanel({ task, events, liveDiff = null }: ChangesPanelProps): ReactElement | null {
  // 终态后不渲染：结果卡「变更与提交」已含完整文件 diff + commits（防重复展示）
  if (isTerminal(task.status)) return null;
  // PR 式优先（乙数据源到齐即升级）：live diff 非空 → 逐文件真 diff；否则回落甲阶段事件时间线
  const prFiles = liveDiff && liveDiff.diff ? parseDiffFiles(liveDiff.diff) : [];
  const changed = changedFilesOf(events);
  if (prFiles.length === 0 && changed.length === 0) return null;
  return (
    <section className="changes-panel" data-testid="changes-panel" aria-label="文件改动">
      <h3>
        文件改动
        <span className="changes-live" data-testid="changes-live">
          实时
        </span>
      </h3>
      {prFiles.length > 0 ? (
        <>
          {liveDiff?.truncated ? (
            <p className="changes-truncated" data-testid="changes-truncated">
              diff 超出单帧上限已截断，完整变更以任务结果为准
            </p>
          ) : null}
          <ul className="changes-files" data-testid="changes-files">
            {prFiles.map((f, i) => (
              <li key={`${f.path}-${i}`} data-testid={`changes-file-${i}`}>
                <details>
                  <summary>
                    <code>{f.path}</code>
                    <span className="diff-stat diff-add">+{f.additions}</span>
                    <span className="diff-stat diff-del">-{f.deletions}</span>
                  </summary>
                  <pre data-testid={`changes-diff-${i}`}>{f.chunk}</pre>
                </details>
              </li>
            ))}
          </ul>
        </>
      ) : (
        <ul className="changes-files" data-testid="changes-files">
          {changed.map((f, i) => (
            <li key={f.path} data-testid={`changes-file-${i}`}>
              <details>
                <summary>
                  <code>{f.path}</code>
                  <span className="changes-count">{f.count} 次改动</span>
                </summary>
                <ul className="changes-timeline" data-testid={`changes-timeline-${i}`}>
                  {f.events.map((e) => (
                    <li key={e.seq}>
                      <code>{e.tool}</code>
                      <span className="changes-time">
                        {e.at !== null ? formatChatTime(new Date(e.at).toISOString()) : '—'}
                      </span>
                    </li>
                  ))}
                </ul>
              </details>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
