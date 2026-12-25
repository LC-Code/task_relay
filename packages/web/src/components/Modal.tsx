import type { ReactElement, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from './Icon';

export interface ModalProps {
  testId: string;
  title: string;
  onClose?: () => void;
  children: ReactNode;
  /** 背景点击是否关闭（默认 false：严格模态，防误触丢失已填表单；取消按钮始终可关） */
  dismissOnBackdrop?: boolean;
  /** 侧栏面板（需求沟通聊天等）：提供时主面板与侧栏并排（窄屏经 CSS 纵排） */
  aside?: ReactNode;
  /** 宽幅面板（T-89 diff 大视图）：放宽 max-width 展示宽 diff */
  wide?: boolean;
}

/**
 * 轻量模态框（无 UI 库依赖）：backdrop 点击关闭。
 * 门控到 document.body（T-42）：挂载点可能处于层叠上下文（如 position:sticky 的侧栏），
 * 内联渲染时模态会被 DOM 更后的主内容（看板便签等）盖住。
 */
export function Modal({ testId, title, onClose, children, dismissOnBackdrop = false, aside, wide = false }: ModalProps): ReactElement {
  const panel = (
    <div className={wide ? 'modal-panel modal-panel-wide' : 'modal-panel'}>
      <div className="modal-header">
        <h3>{title}</h3>
        {onClose ? (
          <button
            type="button"
            className="modal-close"
            data-testid={`${testId}-close`}
            aria-label="关闭"
            onClick={onClose}
          >
            <Icon name="x" size={16} />
          </button>
        ) : null}
      </div>
      {children}
    </div>
  );
  return createPortal(
    <div
      className="modal-backdrop"
      data-testid={testId}
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onClick={(e) => {
        if (dismissOnBackdrop && e.target === e.currentTarget && onClose) onClose();
      }}
    >
      {aside !== undefined ? (
        <div className="modal-with-aside">
          {panel}
          <aside className="modal-aside" data-testid={`${testId}-aside`}>
            {aside}
          </aside>
        </div>
      ) : (
        panel
      )}
    </div>,
    document.body,
  );
}