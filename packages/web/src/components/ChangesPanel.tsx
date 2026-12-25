import { isTerminal } from '@taskrelay/shared';
import { useState, type ReactElement } from 'react';
import { formatChatTime, parseJsonSafe } from '../format';
import { parseDiffFiles } from './DiffCommitsPanel';
import { DiffFileAccordion } from './DiffView';
import type { ApiClient } from '../api/client';
import type { LiveDiffFile, Task } from '../api/types';
import { DiffDetailModal } from './DiffDetailModal';
import { changedFilesOf } from './progress';
import { Icon } from './Icon';
import type { NormalizedTaskEvent } from '../ws/useTaskEvents';

/** 执行中实时 diff 清单元数据（乙阶段数据源；T-98 帧瘦身：只带清单，diff 全文弹窗按需拉取） */
export interface LiveDiffState {
  /** 文件清单（path + 增删行数，Hub 解析 agent 快照所得） */
  files: LiveDiffFile[];
  /** true = 全文超单帧上限被 agent 截断（展示截断标注，完整变更以任务结果 diff_snapshot 为准） */
  truncated: boolean;
  /** 快照更新时间（Hub 落库时刻；ISO/DB 串） */
  updatedAt: string | null;
}

export interface ChangesPanelProps {
  task: Task;
  /** 实时事件流（甲阶段数据源：Edit/Write 类 tool_use 聚合改动文件清单） */
  events: NormalizedTaskEvent[];
  /** API 客户端（变更详情弹窗按需拉取 diff 全文用） */
  client: ApiClient;
  /** 执行中实时 diff 清单（乙阶段：WS task.live_diff 帧 + REST 兜底）；null/undefined = 甲阶段事件时间线形态 */
  liveDiff?: LiveDiffState | null;
}

/**
 * 右栏「文件改动」卡（T-79；T-98 清单化 / T-93 终态接力）。三种形态：
 * - 终态：最终「变更」卡（diff_snapshot 文件列表 + 提交简表，T-93 同槽位无缝接力，本任务不动）；
 * - PR 式（乙，执行中）：liveDiff 清单非空 → 文件条目（路径 + 增删统计），无内联展开——点击
 *   条目打开「变更详情」弹窗，此刻才按需拉取 diff 全文（下行帧/REST 均只传清单，省传输体积）；
 * - 事件时间线（甲，执行中）：无 liveDiff 时从 Edit/Write 事件聚合文件名 + 改动次数，展开为
 *   各次改动的时间线（工具 + 时刻）；Read/Bash/Grep 等过程工具不留痕。
 * 执行中无任何文件改动时同样不渲染（卡随首个改动条目实时出现）。
 */
export function ChangesPanel({ task, events, client, liveDiff = null }: ChangesPanelProps): ReactElement | null {
  // 弹窗开态（hooks 须先于终态早退调用——规则要求）
  const [detailOpen, setDetailOpen] = useState(false);
  // 终态：最终「变更」卡（T-93 接力：diff_snapshot 权威 + 提交简表；无产出数据不渲染空卡）
  if (isTerminal(task.status)) return <FinalChangesCard task={task} />;
  // PR 式优先（乙数据源到齐即升级）：live diff 清单非空 → 文件条目；否则回落甲阶段事件时间线
  const prFiles = liveDiff?.files ?? [];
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
                <button
                  type="button"
                  className="changes-file-row"
                  data-testid={`changes-file-${i}-open`}
                  title={`查看 ${f.path} 的 diff 详情`}
                  onClick={() => setDetailOpen(true)}
                >
                  <Icon name="expand" size={12} />
                  <code title={f.path}>{f.path}</code>
                  <span className="diff-stat diff-add">+{f.additions}</span>
                  <span className="diff-stat diff-del">-{f.deletions}</span>
                </button>
              </li>
            ))}
          </ul>
          {detailOpen ? (
            <DiffDetailModal publicId={task.public_id} client={client} onClose={() => setDetailOpen(false)} />
          ) : null}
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
