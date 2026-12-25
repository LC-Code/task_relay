import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { EntityAvatar, ENTITY_PALETTE, entityColor, entityInitial } from '../../src/components/EntityAvatar';

/** 测试内 hex→rgb 换算（jsdom style.background 归一化为 rgb()） */
function rgb(hex: string): string {
  const n = parseInt(hex.slice(1), 16);
  return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
}

describe('entityInitial 首字母派生', () => {
  it('拉丁名取首字符并大写', () => {
    expect(entityInitial('ws-box-01')).toBe('W');
    expect(entityInitial('taskRelay')).toBe('T');
    expect(entityInitial('  raisethink')).toBe('R'); // 前导空白裁剪后取首字符
  });

  it('中文名取首字（大写变换对中文字符无副作用）', () => {
    expect(entityInitial('项目甲')).toBe('项');
  });

  it('空名/纯空白名兜底为 ?', () => {
    expect(entityInitial('')).toBe('?');
    expect(entityInitial('   ')).toBe('?');
  });
});

describe('entityColor 底色派生', () => {
  it('显式 color（项目 color 字段）优先，前后空白裁剪', () => {
    expect(entityColor('ws-box', '#ff0000')).toBe('#ff0000');
    expect(entityColor('ws-box', '  #ff0000 ')).toBe('#ff0000');
  });

  it('无 color 时按名字哈希确定性派生：同名同色（跨调用稳定）', () => {
    const first = entityColor('ws-box-01');
    const second = entityColor('ws-box-01');
    expect(first).toBe(second);
    expect(ENTITY_PALETTE).toContain(first);
  });

  it('多名字派生结果确定（重算一致）且均落色板', () => {
    const names = ['ws-box-01', 'alpha', '中文代理', 'x'];
    const first = names.map((n) => entityColor(n));
    const second = names.map((n) => entityColor(n));
    expect(second).toEqual(first);
    for (const color of first) expect(ENTITY_PALETTE).toContain(color);
  });

  it('空名且无 color → 兜底灰', () => {
    expect(entityColor('  ')).toBe('#64748b');
    expect(entityColor('', null)).toBe('#64748b');
  });
});

describe('EntityAvatar 渲染', () => {
  it('圆片显示首字母；派生色落底色；纯装饰 aria-hidden', () => {
    render(<EntityAvatar name="ws-box-01" testId="av-derived" />);
    const el = screen.getByTestId('av-derived');
    expect(el).toHaveTextContent('W');
    expect(el).toHaveAttribute('aria-hidden', 'true');
    expect(el).toHaveStyle({ background: rgb(entityColor('ws-box-01')) });
  });

  it('项目显式 color 为底色；缺省尺寸 18px（定稿线框 r=9）', () => {
    render(<EntityAvatar name="taskRelay" color="#3b82f6" testId="av-project" />);
    const el = screen.getByTestId('av-project');
    expect(el).toHaveTextContent('T');
    expect(el).toHaveStyle({ background: rgb('#3b82f6'), width: '18px', height: '18px' });
  });

  it('size 自定义直径与字号缩放', () => {
    render(<EntityAvatar name="alpha" size={24} testId="av-size" />);
    expect(screen.getByTestId('av-size')).toHaveStyle({ width: '24px', height: '24px' });
  });
});