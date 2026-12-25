import { isTerminal } from '@taskrelay/shared';
import { type ReactElement } from 'react';
import { formatChatTime, parseJsonSafe } from '../format';
import { parseDiffFiles } from './DiffCommitsPanel';
import { DiffFileAccordion } from './DiffView';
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
 * T-93 终态接力：终态后不再返回 null，改为渲染最终「变更」卡（diff_snapshot 文件列表 +
 * 提交简表）——与执行中卡片同槽位无缝接力（位置不动、样式连续），点文件开弹窗高亮大视图；
 * 终态但无 diff_snapshot/commits（如取消且无产出）→ 不渲染。
 * 执行中无任何文件改动时同样不渲染（卡随首个改动条目实时出现）。
 */
export function ChangesPanel({ task, events, liveDiff = null }: ChangesPanelProps): ReactElement | null {
  // 终态：最终「变更」卡（diff_snapshot 权威 + 提交简表；无产出数据不渲染空卡）
  if (isTerminal(task.status)) return <FinalChangesCard task={task} />;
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
              <DiffFileAccordion key={`${f.path}-${i}`} file={f} ids={{ item: `changes-file-${i}`, diff: `changes-diff-${i}` }} />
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

/**
 * 终态最终「变更」卡（T-93）：与原执行中「文件改动」卡同槽位接力——diff_snapshot 逐文件
 * 手风琴（+/− 统计 + 内联展开 + ⛶ 弹窗大视图，复用 DiffFileAccordion）+ 提交简表
 * （短 sha + message，侧栏窄简化）。无文件且无提交 → null（空卡不渲染）。
 */
function FinalChangesCard({ task }: { task: Task }): ReactElement | null {
  const files = task.diff_snapshot ? parseDiffFiles(task.diff_snapshot) : [];
  const commits = parseJsonSafe<Array<{ sha: string; message: string }>>(task.commits_json, []);
  const commitList = Array.isArray(commits) ? commits : [];
  if (files.length === 0 && commitList.length === 0) return null;
  const counts = [
    ...(files.length > 0 ? [`${files.length} 文件`] : []),
    ...(commitList.length > 0 ? [`${commitList.length} 提交`] : []),
  ].join(' · ');
  return (
    <section className="changes-panel changes-final" data-testid="changes-panel" data-final="1" aria-label="变更">
      <h3>
        变更
        <span className="changes-final-count" data-testid="changes-final-count" title="本次任务的最终变更成果">
          （{counts}）
        </span>
      </h3>
      {files.length > 0 ? (
        <ul className="changes-files" data-testid="changes-files">
          {files.map((f, i) => (
            <DiffFileAccordion key={`${f.path}-${i}`} file={f} ids={{ item: `final-file-${i}`, diff: `final-diff-${i}` }} />
          ))}
        </ul>
      ) : null}
      {commitList.length > 0 ? (
        <div className="changes-commits" data-testid="changes-commits">
          <h4>Commits</h4>
          <ul>
            {commitList.map((c) => (
              <li key={c.sha} data-testid={`final-commit-${c.sha}`}>
                <code className="changes-commit-sha" title={c.sha}>
                  {c.sha.slice(0, 7)}
                </code>
                <span className="changes-commit-msg" title={c.message}>
                  {c.message}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
