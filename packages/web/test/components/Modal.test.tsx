import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Modal } from '../../src/components/Modal';

describe('Modal', () => {
  it('backdrop 点击 → onClose；面板内点击 → 不关闭', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(
      <Modal testId="m" title="T" onClose={onClose}>
        <button>inside</button>
      </Modal>,
    );
    await user.click(screen.getByRole('button', { name: 'inside' }));
    expect(onClose).not.toHaveBeenCalled();
    await user.click(screen.getByTestId('m'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('无 onClose 时 backdrop 点击不抛错', async () => {
    const user = userEvent.setup();
    render(
      <Modal testId="m2" title="T2">
        <span>x</span>
      </Modal>,
    );
    await user.click(screen.getByTestId('m2'));
    expect(screen.getByTestId('m2')).toBeInTheDocument();
  });
});