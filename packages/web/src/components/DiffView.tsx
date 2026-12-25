import { memo, useEffect, useMemo, useState, type ReactElement } from 'react';
import { computeDiffRows } from '../diff';
import { Icon } from './Icon';
import { Modal } from './Modal';
import type { DiffFileInfo } from '../diff';

export interface DiffViewProps {
  /** 单文件 unified diff 切片（parseDiffFiles 的 chunk） */
  chunk: string;
  /** 文件路径（语言识别依据） */
  path: string;
  /** 根节点 testid（两处面板各自命名） */
  testId?: string;
}

/**
 * GitHub 同款 diff 视图（T-89）：旧/新双行号 + hunk 头蓝底 + +绿底/−红底行 +
 * 语法着色（highlight.js 分词段流 → <span>，零原始 HTML 插入；
 * 未识别语言降级纯文本）。长行经容器横向滚动（行 min-width:max-content）。
 * memo + useMemo 按内容记忆化：执行中 10s 节流刷新同内容不重分词。
 */
export const DiffView = memo(function DiffView({ chunk, path, testId }: DiffViewProps): ReactElement {
  const rows = useMemo(() => computeDiffRows(chunk, path), [chunk, path]);
  return (
    <div className="diff-view" data-testid={testId}>
      {rows.map((r, i) => (
        <div key={i} className={`diff-row diff-row-${r.kind}`} data-kind={r.kind}>
          {r.kind === 'add' || r.kind === 'del' || r.kind === 'ctx' ? (
            <>
              <span className="diff-no diff-no-old">{r.oldNo ?? ''}</span>
              <span className="diff-no diff-no-new">{r.newNo ?? ''}</span>
            </>
          ) : null}
          <code className="diff-text">
            {r.segments.map((s, j) => (s.cls === null ? <span key={j}>{s.text}</span> : <span key={j} className={s.cls}>{s.text}</span>))}
          </code>
        </div>
      ))}
    </div>
  );
});

export interface DiffModalProps {
  path: string;
  chunk: string;
  onClose: () => void;
}

/**
 * diff 大视图弹窗：复用 Modal（宽幅变体），Esc/× 关闭。
 * Esc 在组件侧 window 监听（Modal 为共享组件不默认绑 Esc——表单模态防误关）。
 */
export function DiffModal({ path, chunk, onClose }: DiffModalProps): ReactElement {
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <Modal testId="diff-modal" title={path} onClose={onClose} wide>
      <div className="diff-modal-body" data-testid="diff-modal-body">
        <DiffView chunk={chunk} path={path} />
      </div>
    </Modal>
  );
}

export interface DiffFileAccordionProps {
  file: DiffFileInfo;
  /** testid 命名（两处面板各异：changes-file-i / changed-file-i） */
  ids: { item: string; diff: string };
}

/**
 * 文件条目手风琴（两处面板共用）：文件头行（折叠 caret + 路径 + 增删统计 +
 * 弹窗展开按钮）+ 点击展开内联 DiffView。展开态才渲染 DiffView（只高亮展开
 * 文件，避免执行中周期刷新对全部文件分词的卡顿）。受控开态（button +
 * aria-expanded）而非 <details>：jsdom 无 details 激活行为，懒渲染不可依赖。
 */
export function DiffFileAccordion({ file, ids }: DiffFileAccordionProps): ReactElement {
  const [open, setOpen] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  return (
    <li data-testid={ids.item}>
      <div className="diff-file-head">
        <button
          type="button"
          className="diff-file-toggle"
          data-testid={`${ids.item}-toggle`}
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          <Icon name="chevron-down" size={12} />
          {/* 侧栏窄：长路径省略号截断（CSS），hover 提示全路径（T-93） */}
          <code title={file.path}>{file.path}</code>
          <span className="diff-stat diff-add">+{file.additions}</span>
          <span className="diff-stat diff-del">-{file.deletions}</span>
        </button>
        <button
          type="button"
          className="diff-expand"
          data-testid={`${ids.item}-expand`}
          aria-label={`展开 ${file.path} 完整 diff`}
          onClick={() => setModalOpen(true)}
        >
          <Icon name="expand" size={12} />
        </button>
      </div>
      {open ? <DiffView chunk={file.chunk} path={file.path} testId={ids.diff} /> : null}
      {modalOpen ? <DiffModal path={file.path} chunk={file.chunk} onClose={() => setModalOpen(false)} /> : null}
    </li>
  );
}