import { useState, type ReactElement } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Select } from '../../src/components/Select';

const OPTIONS = [
  { value: '1', label: 'proj-a' },
  { value: '2', label: 'proj-b' },
  { value: '3', label: 'proj-c', disabled: true },
];

function renderSelect(overrides: Partial<React.ComponentProps<typeof Select>> = {}) {
  const onChange = vi.fn();
  render(<Select value="" options={OPTIONS} placeholder="选择项目…" onChange={onChange} selectId="sel-project" testId="task-project" {...overrides} />);
  return { onChange, trigger: screen.getByRole('button', { name: /选择项目…|proj-/ }) };
}

describe('Select（主题化下拉：trigger + 自定义 listbox 弹层）', () => {
  it('value 为空时展示占位文字，且弹层未渲染（无 listbox）', () => {
    // Arrange & Act
    renderSelect();

    // Assert
    expect(screen.getByText('选择项目…')).toBeTruthy();
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('value 不在 options 中时同样回退到占位文字', () => {
    // Arrange & Act
    renderSelect({ value: '99' });

    // Assert
    expect(screen.getByText('选择项目…')).toBeTruthy();
  });

  it('选中值存在时 trigger 展示对应 label 而非占位文字', () => {
    // Arrange & Act
    const { trigger } = renderSelect({ value: '2' });

    // Assert：窄化到 trigger（隐藏 shim 的 option 文本同样为 proj-b，全局查询会多重匹配）
    expect(within(trigger).getByText('proj-b')).toBeTruthy();
    expect(screen.queryByText('选择项目…')).toBeNull();
  });

  it('点击 trigger 展开 listbox，点击选项回调 onChange 并收起', async () => {
    // Arrange
    const user = userEvent.setup();
    const { onChange, trigger } = renderSelect();

    // Act：展开并选择第二项
    await user.click(trigger);
    const listbox = screen.getByRole('listbox');
    expect(within(listbox).getByRole('option', { name: /proj-a/ })).toBeTruthy();
    await user.click(within(listbox).getByRole('option', { name: /proj-b/ }));

    // Assert
    expect(onChange).toHaveBeenCalledWith('2');
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('受控回路：onChange 更新外部状态后 trigger 展示新选中 label', async () => {
    // Arrange：带状态的受控宿主
    const user = userEvent.setup();
    function Harness(): ReactElement {
      const [value, setValue] = useState('');
      return <Select value={value} options={OPTIONS} placeholder="选择项目…" onChange={setValue} />;
    }
    render(<Harness />);
    const trigger = screen.getByRole('button', { name: '选择项目…' });

    // Act
    await user.click(trigger);
    await user.click(screen.getByRole('option', { name: /proj-b/ }));

    // Assert
    expect(within(trigger).getByText('proj-b')).toBeTruthy();
  });

  it('展开时当前选中项标记 aria-selected', async () => {
    // Arrange
    const user = userEvent.setup();
    renderSelect({ value: '1' });

    // Act
    await user.click(screen.getByRole('button', { name: 'proj-a' }));

    // Assert
    expect(screen.getByRole('option', { name: /proj-a/ }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('option', { name: /proj-b/ }).getAttribute('aria-selected')).toBe('false');
  });

  it('键盘：ArrowDown 展开并下移活动项，Enter 选中收起', async () => {
    // Arrange
    const user = userEvent.setup();
    const { onChange, trigger } = renderSelect();
    trigger.focus();

    // Act
    await user.keyboard('{ArrowDown}');
    await user.keyboard('{ArrowDown}');
    await user.keyboard('{Enter}');

    // Assert：活动项落在第二个 option（aria-activedescendant 指向）
    expect(onChange).toHaveBeenCalledWith('2');
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('Escape 收起弹层且焦点回到 trigger', async () => {
    // Arrange
    const user = userEvent.setup();
    const { trigger } = renderSelect();

    // Act
    await user.click(trigger);
    await user.keyboard('{Escape}');

    // Assert
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('弹层展开时点击外部收起', async () => {
    // Arrange
    const user = userEvent.setup();
    const { trigger } = renderSelect();
    await user.click(trigger);
    expect(screen.getByRole('listbox')).toBeTruthy();

    // Act
    await user.click(document.body);

    // Assert
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('disabled 时点击 trigger 不展开', async () => {
    // Arrange
    const user = userEvent.setup();
    renderSelect({ disabled: true });

    // Act
    await user.click(screen.getByRole('button', { name: '选择项目…' }));

    // Assert
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('禁用选项点击不回调 onChange', async () => {
    // Arrange
    const user = userEvent.setup();
    const { onChange, trigger } = renderSelect();
    await user.click(trigger);

    // Act
    await user.click(screen.getByRole('option', { name: /proj-c/ }));

    // Assert
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByRole('listbox')).toBeTruthy();
  });

  it('原生 shim select 携带 id/testid、对无障碍树隐藏，且 change 事件驱动 onChange', () => {
    // Arrange
    const { onChange } = renderSelect();

    // Act & Assert：shim 是隐藏原生 select（label htmlFor / 第三方 conform 测试契约）
    const shim = document.getElementById('sel-project') as HTMLSelectElement;
    expect(shim).toBeTruthy();
    expect(shim.tagName).toBe('SELECT');
    expect(shim.getAttribute('data-testid')).toBe('task-project');
    expect(shim.getAttribute('aria-hidden')).toBe('true');
    expect(shim.tabIndex).toBe(-1);
    fireEvent.change(shim, { target: { value: '2' } });
    expect(onChange).toHaveBeenCalledWith('2');
  });
});

