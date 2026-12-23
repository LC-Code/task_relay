import type { ReactElement, ReactNode } from 'react';
import ReactMarkdown from 'react-markdown';

/**
 * 共享 Markdown 渲染组件（P1：Agent 聊天消息 + 任务 result_summary 统一渲染路径）。
 * XSS 防护（第三方审计约束：src/ 禁止 HTML 直插类 API，本组件全走 React 元素树）：
 * - react-markdown 默认不渲染原始 HTML（未启用 rehype-raw）→ `<script>`/`<svg onload>` 等被丢弃；
 * - urlTransform 仅放行 http/https 绝对链接 → javascript: 等协议中和；
 * - 链接组件双保险：href 缺失/非 http(s) 时降级为纯文本 span（不渲染可点链接）；
 * - 外链 target=_blank + rel=noopener noreferrer（防反向 tabnabbing）；
 * - 图片不渲染（聊天/任务传图属 P2 范围）→ `![…]` 不产生 img 节点。
 */

const SAFE_URL_RE = /^https?:\/\//i;

function safeUrl(url: string): string {
  const trimmed = url.trim();
  return SAFE_URL_RE.test(trimmed) ? trimmed : '';
}

export interface MarkdownProps {
  /** Markdown 源文本（Agent 可控内容；本组件保证渲染安全） */
  content: string;
  /** 附加样式类（与 markdown-body 合并） */
  className?: string;
  /** data-testid 透传（测试/验收锚点） */
  testId?: string;
}

/** 链接渲染：安全协议 → 新窗口外链；否则降级纯文本（中和 javascript: 等） */
function SafeLink({ href, children }: { href?: string; children?: ReactNode }): ReactElement {
  if (!href || !SAFE_URL_RE.test(href)) return <span className="markdown-link-inert">{children}</span>;
  return (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  );
}

export function Markdown({ content, className, testId }: MarkdownProps): ReactElement {
  return (
    <div className={className ? `markdown-body ${className}` : 'markdown-body'} data-testid={testId}>
      <ReactMarkdown
        urlTransform={safeUrl}
        components={{
          a: ({ href, children }) => <SafeLink href={href}>{children}</SafeLink>,
          img: () => null,
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
}