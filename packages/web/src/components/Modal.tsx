import type { ReactElement, ReactNode } from 'react';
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
}

/** 轻量模态框（无 UI 库依赖）：backdrop 点击关闭 */
export function Modal({ testId, title, onClose, children, dismissOnBackdrop = false, aside }: ModalProps): ReactElement {
  const panel = (
    <div className="modal-panel">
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
  return (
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
    </div>
  );
}