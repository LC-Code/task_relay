import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactElement } from 'react';
import { Icon } from './Icon';

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export interface SelectProps {
  value: string;
  options: SelectOption[];
  onChange: (value: string) => void;
  /** value 为空串或不在 options 中时展示的占位文字（如「选择项目…」），浅色弱化显示 */
  placeholder?: string;
  disabled?: boolean;
  /** 隐藏原生 shim select 的 id：可见 <label htmlFor> 指向它，保持标签语义与 getByLabelText 契约 */
  selectId?: string;
  /** data-testid 挂在隐藏原生 shim select 上（第三方 conform 测试以 user.selectOptions 查询它） */
  testId?: string;
}

/**
 * 主题化下拉选择（T-43）：原生 select 的展开弹层由系统/浏览器绘制，无法跟随暗色主题
 * （白底选项与深色 UI 冲突），故人机 UI 为 trigger 按钮 + 自定义 listbox 弹层（样式全可控、
 * 支持键盘导航与点击外部收起）。原生 select 保留为视觉隐藏 shim：承载 label(htmlFor)/testid/
 * 表单语义——第三方 conform 测试（test/third-party/*）经 user.selectOptions 的焦点路径驱动它
 * （pointer-events:none → 仅 focus+change，不做可见性/点击断言），实现改动不破坏测试契约。
 */
export function Select({ value, options, onChange, placeholder, disabled = false, selectId, testId }: SelectProps): ReactElement {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listId = useId();
  const optionId = (i: number): string => `${listId}-opt-${i}`;

  const selected = options.find((o) => o.value === value);
  const display = selected ? selected.label : (placeholder ?? '');

  const close = (): void => {
    setOpen(false);
  };

  const openList = (): void => {
    const idx = options.findIndex((o) => o.value === value);
    setActive(idx >= 0 ? idx : 0);
    setOpen(true);
  };

  const pick = (option: SelectOption): void => {
    if (option.disabled) return;
    onChange(option.value);
    close();
    triggerRef.current?.focus();
  };

  // 点击组件外部收起弹层（capture 之外的普通监听即可：选项点击在根节点内不会触发）
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: globalThis.PointerEvent): void => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [open]);

  // 键盘活动行滚动进可视区（jsdom 无 scrollIntoView：可选调用自动跳过）
  useEffect(() => {
    if (!open) return;
    document.getElementById(`${listId}-opt-${active}`)?.scrollIntoView?.({ block: 'nearest' });
  }, [active, open, listId]);

  const onTriggerKeyDown = (e: KeyboardEvent<HTMLButtonElement>): void => {
    if (disabled) return;
    if (!open) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === ' ') {
        // preventDefault：阻断页面滚动与原生 click 合成（Enter 在表单内还会触发提交）
        e.preventDefault();
        openList();
      }
      return;
    }
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        setActive((a) => Math.min(a + 1, options.length - 1));
        break;
      case 'ArrowUp':
        e.preventDefault();
        setActive((a) => Math.max(a - 1, 0));
        break;
      case 'Home':
        e.preventDefault();
        setActive(0);
        break;
      case 'End':
        e.preventDefault();
        setActive(options.length - 1);
        break;
      case 'Enter':
      case ' ':
        e.preventDefault();
        pick(options[active]);
        break;
      case 'Escape':
        e.preventDefault();
        close();
        break;
      case 'Tab':
        close();
        break;
      default:
        break;
    }
  };

  return (
    <div className="select" ref={rootRef}>
      <select
        id={selectId}
        data-testid={testId}
        className="select-native"
        value={value}
        disabled={disabled}
        aria-hidden="true"
        tabIndex={-1}
        onChange={(e) => onChange(e.target.value)}
      >
        {options.map((o) => (
          <option key={o.value} value={o.value} disabled={o.disabled}>
            {o.label}
          </option>
        ))}
      </select>
      <button
        type="button"
        ref={triggerRef}
        className="select-trigger"
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        onClick={() => (open ? close() : openList())}
        onKeyDown={onTriggerKeyDown}
      >
        <span className={selected ? 'select-value' : 'select-value select-value--placeholder'}>{display}</span>
        <Icon name="chevron-down" />
      </button>
      {open ? (
        <ul className="select-popup" id={listId} role="listbox" aria-activedescendant={optionId(active)}>
          {options.map((o, i) => (
            <li
              key={o.value}
              id={optionId(i)}
              role="option"
              aria-selected={o.value === value}
              aria-disabled={o.disabled || undefined}
              className={`select-option${i === active ? ' is-active' : ''}${o.value === value ? ' is-selected' : ''}${o.disabled ? ' is-disabled' : ''}`}
              onMouseEnter={() => setActive(i)}
              onClick={() => pick(o)}
            >
              <span className="select-option-label">{o.label}</span>
              {o.value === value ? <Icon name="check" size={12} /> : null}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}