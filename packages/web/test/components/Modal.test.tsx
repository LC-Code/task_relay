import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { Modal } from '../../src/components/Modal';

describe('Modal 严格模态', () => {
  it('默认背景点击不关闭（防误触丢失表单）；取消按钮可关', () => {
    const onClose = vi.fn();
    render(
      <Modal testId="m1" title="t" onClose={onClose}>
        <button type="button" onClick={onClose}>
          取消
        </button>
      </Modal>,
    );
    fireEvent.click(screen.getByTestId('m1'));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('dismissOnBackdrop=true 时背景点击关闭', () => {
    const onClose = vi.fn();
    render(
      <Modal testId="m2" title="t" onClose={onClose} dismissOnBackdrop>
        <span>x</span>
      </Modal>,
    );
    fireEvent.click(screen.getByTestId('m2'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
