import type { ReactElement } from 'react';
import { parseJsonSafe } from '../format';
import type { Task } from '../api/types';

/** 单文件变更统计（unified diff 切片） */
export interface DiffFileInfo {
  path: string;
  additions: number;
  deletions: number;
  chunk: string;
}

/** 按 `diff --git` 行边界切分 unified diff；无头 → 空列表（不猜测文件归属） */
export function parseDiffFiles(diff: string): DiffFileInfo[] {
  const chunks = diff.split(/^(?=diff --git )/m).filter((c) => c.startsWith('diff --git '));
  return chunks.map((chunk) => {
    const header = chunk.split('\n', 1)[0] ?? '';
    const bMatch = /^diff --git a\/(.*) b\/(.*)$/.exec(header);
    let path = bMatch?.[2] ?? header.replace(/^diff --git /, '');
    if (path === '/dev/null') path = bMatch?.[1] ?? path;
    const lines = chunk.split('\n');
    const additions = lines.filter((l) => l.startsWith('+') && !l.startsWith('+++')).length;
    const deletions = lines.filter((l) => l.startsWith('-') && !l.startsWith('---')).length;
    return { path, additions, deletions, chunk };
  });
}

/**
 * 变更成果区：修改文件列表（路径 + 增删统计，逐文件可展开 diff 切片）
 * + 原始 diff 折叠 + commits 列表。
 */
export function DiffCommitsPanel({ task }: { task: Task }): ReactElement {
  const commits = parseJsonSafe<Array<{ sha: string; message: string }>>(task.commits_json, []);
  const files = task.diff_snapshot ? parseDiffFiles(task.diff_snapshot) : [];
  const hasDiff = Boolean(task.diff_snapshot);
  const hasCommits = Array.isArray(commits) && commits.length > 0;
  if (!hasDiff && !hasCommits) return <></>;
  return (
    <section className="diff-commits" aria-label="变更">
      {files.length > 0 ? (
        <div className="changed-files" data-testid="changed-files">
          <h4>修改文件</h4>
          <ul>
            {files.map((f, i) => (
              <li key={`${f.path}-${i}`} data-testid={`changed-file-${i}`}>
                <details>
                  <summary>
                    <code>{f.path}</code>
                    <span className="diff-stat diff-add">+{f.additions}</span>
                    <span className="diff-stat diff-del">-{f.deletions}</span>
                  </summary>
                  <pre data-testid={`diff-file-${i}`}>{f.chunk}</pre>
                </details>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {hasDiff ? (
        <details className="diff-panel" data-testid="diff-panel">
          <summary>原始 diff</summary>
          <pre data-testid="diff-content">{task.diff_snapshot}</pre>
        </details>
      ) : null}
      {hasCommits ? (
        <div className="commits-panel">
          <h4>Commits</h4>
          <ul data-testid="commits-list">
            {commits.map((c) => (
              <li key={c.sha} data-testid={`commit-${c.sha}`}>
                <code>{c.sha}</code> {c.message}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}