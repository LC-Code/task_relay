import type { ReactElement } from 'react';
import { parseJsonSafe } from '../format';
import type { Task } from '../api/types';

/** diff/commits 查看区（complete 帧快照：diff_snapshot / commits_json） */
export function DiffCommitsPanel({ task }: { task: Task }): ReactElement {
  const commits = parseJsonSafe<Array<{ sha: string; message: string }>>(task.commits_json, []);
  const hasDiff = Boolean(task.diff_snapshot);
  const hasCommits = Array.isArray(commits) && commits.length > 0;
  if (!hasDiff && !hasCommits) return <></>;
  return (
    <section className="diff-commits" aria-label="变更">
      {hasDiff ? (
        <div className="diff-panel" data-testid="diff-panel">
          <h3>Diff</h3>
          <pre data-testid="diff-content">{task.diff_snapshot}</pre>
        </div>
      ) : null}
      {hasCommits ? (
        <div className="commits-panel">
          <h3>Commits</h3>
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