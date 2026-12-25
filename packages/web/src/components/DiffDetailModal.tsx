import { useEffect, useMemo, useState, type ReactElement } from 'react';
import { LIVE_DIFF_MIN_INTERVAL_MS } from '@taskrelay/shared';
import type { ApiClient } from '../api/client';
import type { TaskDiff } from '../api/types';
import { parseDiffFiles } from './DiffCommitsPanel';
import { DiffView } from './DiffView';
import { Modal } from './Modal';

export interface DiffDetailModalProps {
  /** 所属任务 public 编号（按需拉取 GET /api/tasks/:id/diff） */
  publicId: string;
  client: ApiClient;
  onClose: () => void;
}

/**
 * 「变更详情」弹窗（T-98）：右栏文件改动卡清单化后的 diff 全文载体——左文件锚点导航 +
 * 右全量 diff（GitHub 式 DiffView 逐文件渲染）。打开时才拉全文（GET /api/tasks/:publicId/diff：
 * 执行中回 live_diff 快照、终态回 diff_snapshot），打开期间每 LIVE_DIFF_MIN_INTERVAL_MS(10s)
 * 轮询保持实时（与 agent 上行节流对齐，组件卸载=关闭即停）；截断标注显示于正文区顶部。
 * Esc/× 关闭（Esc 在组件侧 window 监听，Modal 为共享组件不默认绑 Esc）。
 */
export function DiffDetailModal({ publicId, client, onClose }: DiffDetailModalProps): ReactElement {
  const [data, setData] = useState<TaskDiff | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [activePath, setActivePath] = useState<string | null>(null);

  // 打开即拉全文 + 10s 轮询（失败不中断轮询：下一周期自动重试；卸载即停）
  useEffect(() => {
    let cancelled = false;
    const load = (): void => {
      client
        .getTaskDiff(publicId)
        .then((d) => {
          if (!cancelled) {
            setData(d);
            setError(null);
          }
        })
        .catch(() => {
          if (!cancelled) setError('diff 详情拉取失败，稍后自动重试');
        });
    };
    load();
    const timer = window.setInterval(load, LIVE_DIFF_MIN_INTERVAL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [client, publicId]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const files = useMemo(() => (data && data.diff ? parseDiffFiles(data.diff) : []), [data]);

  const focusFile = (path: string, index: number): void => {
    setActivePath(path);
    document.getElementById(`diff-detail-file-${index}`)?.scrollIntoView?.({ block: 'start' });
  };

  return (
    <Modal testId="diff-detail-modal" title={`变更详情 · ${publicId}`} onClose={onClose} wide>
      <div className="diff-detail" data-testid="diff-detail-modal-body">
        <nav className="diff-detail-nav" aria-label="文件导航" data-testid="diff-detail-nav">
          {files.map((f, i) => (
            <button
              key={`${f.path}-${i}`}
              type="button"
              className={activePath === f.path ? 'diff-detail-nav-item is-active' : 'diff-detail-nav-item'}
              data-testid={`diff-detail-nav-${i}`}
              title={f.path}
              onClick={() => focusFile(f.path, i)}
            >
              <code>{f.path}</code>
              <span className="diff-stat diff-add">+{f.additions}</span>
              <span className="diff-stat diff-del">-{f.deletions}</span>
            </button>
          ))}
        </nav>
        <div className="diff-detail-body" data-testid="diff-detail-body">
          {data?.truncated ? (
            <p className="changes-truncated" data-testid="diff-modal-truncated">
              diff 超出单帧上限已截断，完整变更以任务结果为准
            </p>
          ) : null}
          {error ? (
            <p className="form-error" role="alert" data-testid="diff-detail-error">
              {error}
            </p>
          ) : null}
          {!data && !error ? (
            <p className="hint" data-testid="diff-detail-loading">
              加载中…
            </p>
          ) : null}
          {data && files.length === 0 ? (
            <p className="hint" data-testid="diff-detail-empty">
              暂无 diff 内容（Agent 尚未产生变更快照）
            </p>
          ) : null}
          {files.map((f, i) => (
            <section key={`${f.path}-${i}`} id={`diff-detail-file-${i}`} className="diff-detail-file" data-testid={`diff-detail-file-${i}`}>
              <div className="diff-detail-file-head">
                <code title={f.path}>{f.path}</code>
                <span className="diff-stat diff-add">+{f.additions}</span>
                <span className="diff-stat diff-del">-{f.deletions}</span>
              </div>
              <DiffView chunk={f.chunk} path={f.path} testId={`diff-detail-view-${i}`} />
            </section>
          ))}
        </div>
      </div>
    </Modal>
  );
}
