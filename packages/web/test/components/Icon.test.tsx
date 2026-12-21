import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import { ICON_NAMES } from '../../src/icons.gen';
import { Icon } from '../../src/components/Icon';

describe('Icon（CSS mask 图标）', () => {
  it('渲染 aria-hidden 的 span（DOM 零 svg，XSS 审计约束）', () => {
    const { container } = render(<Icon name="archive" />);
    const span = container.querySelector('span.ic');
    expect(span).not.toBeNull();
    expect(span).toHaveClass('ic-archive');
    expect(span!.getAttribute('aria-hidden')).toBe('true');
    expect(container.querySelector('svg')).toBeNull();
  });

  it('缺省 14px，size 覆盖宽高', () => {
    const { container, rerender } = render(<Icon name="x" />);
    const span = container.querySelector('span.ic') as HTMLElement;
    expect(span.style.width).toBe('14px');
    rerender(<Icon name="x" size={16} />);
    expect(span.style.width).toBe('16px');
    expect(span.style.height).toBe('16px');
  });

  it('生成清单非空且无重名（icons.gen.ts 与 icons.css 由生成脚本同批产出）', () => {
    expect(ICON_NAMES.length).toBeGreaterThan(0);
    expect(new Set(ICON_NAMES).size).toBe(ICON_NAMES.length);
  });
});