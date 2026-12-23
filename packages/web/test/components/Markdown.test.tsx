import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { Markdown } from '../../src/components/Markdown';

/**
 * 共享 Markdown 组件（P1）：代码块/列表正常渲染；XSS 中和用例——
 * raw HTML 丢弃（无 script/img/svg 节点、无全局赋值）、javascript: 链接降级纯文本、
 * 外链 rel=noopener、图片不渲染（传图属 P2）。
 */

const XSS_FLAG = '__mdXss';

function resetFlag(): void {
  delete (window as unknown as Record<string, unknown>)[XSS_FLAG];
}

describe('Markdown 共享组件', () => {
  it('代码块/列表/标题正常渲染为块级节点', () => {
    const { container } = render(<Markdown content={'## 标题\n\n- 项一\n- 项二\n\n```ts\nconst a = 1;\n```'} />);
    expect(container.querySelector('h2')?.textContent).toBe('标题');
    expect(container.querySelectorAll('li')).toHaveLength(2);
    expect(container.querySelector('pre code')?.textContent).toContain('const a = 1;');
  });

  it('raw HTML 丢弃：无 script/img/svg/事件属性节点，注入的全局赋值未发生', () => {
    resetFlag();
    const { container } = render(
      <Markdown
        content={[
          `<script>window.${XSS_FLAG}=1</script>`,
          `<img src=x onerror="window.${XSS_FLAG}=2">`,
          `<svg onload="window.${XSS_FLAG}=3">`,
          `<body onload=window.${XSS_FLAG}=4>`,
        ].join('\n\n')}
      />,
    );
    expect((window as unknown as Record<string, unknown>)[XSS_FLAG]).toBeUndefined();
    expect(container.querySelectorAll('script').length).toBe(0);
    expect(container.querySelectorAll('img[src="x"],svg').length).toBe(0);
    expect(container.querySelectorAll('[onerror],[onload],[onclick]').length).toBe(0);
  });

  it('javascript: 协议链接中和：降级纯文本（无可点 href），http(s) 链接保留', () => {
    const { container } = render(<Markdown content="[点我](javascript:alert(1)) 与 [安全](https://example.com)" />);
    expect(container.querySelector('a[href^="javascript:"]')).toBeNull();
    const anchors = container.querySelectorAll('a');
    expect(anchors).toHaveLength(1);
    expect(anchors[0]?.getAttribute('href')).toBe('https://example.com');
    // 危险链接文字仍可见（inert text），仅去掉链接语义
    expect(container.textContent).toContain('点我');
    expect(container.querySelector('.markdown-link-inert')?.textContent).toBe('点我');
  });

  it('mailto 等非 http(s) 协议同样中和', () => {
    const { container } = render(<Markdown content="[邮件](mailto:a@b.co)" />);
    expect(container.querySelectorAll('a').length).toBe(0);
    expect(container.querySelector('.markdown-link-inert')).toBeTruthy();
  });

  it('外链新窗口打开且 rel=noopener noreferrer（防反向 tabnabbing）', () => {
    const { container } = render(<Markdown content="[x](https://example.com/a?b=1)" />);
    const a = container.querySelector('a');
    expect(a?.getAttribute('target')).toBe('_blank');
    expect(a?.getAttribute('rel')).toContain('noopener');
    expect(a?.getAttribute('rel')).toContain('noreferrer');
  });

  it('图片不渲染（聊天/任务传图属 P2 范围）', () => {
    const { container } = render(<Markdown content="![图](https://example.com/x.png)" />);
    expect(container.querySelector('img')).toBeNull();
  });

  it('testId/className 透传（markdown-body 基础类恒在）', () => {
    render(<Markdown content="x" className="result-summary-md" testId="result-summary" />);
    const el = screen.getByTestId('result-summary');
    expect(el.className).toContain('markdown-body');
    expect(el.className).toContain('result-summary-md');
  });
});