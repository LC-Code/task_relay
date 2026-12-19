import type { ReactElement, ReactNode } from 'react';

export interface ModalProps {
  testId: string;
  title: string;
  onClose?: () => void;
  children: ReactNode;
}

/** 轻量模态框（无 UI 库依赖）：backdrop 点击关闭 */
export function Modal({ testId, title, onClose, children }: ModalProps): ReactElement {
  return (
    <div
      className="modal-backdrop"
      data-testid={testId}
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onClick={(e) => {
        if (e.target === e.currentTarget && onClose) onClose();
      }}
    >
      <div className="modal-panel">
        <h3>{title}</h3>
        {children}
      </div>
    </div>
  );
}