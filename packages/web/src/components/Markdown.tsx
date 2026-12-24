import { type ReactElement, type ReactNode, isValidElement } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

/**
 * 共享 Markdown 渲染组件（P1：Agent 聊天消息 + 任务 result_summary 统一渲染路径）。
 * XSS 防护（第三方审计约束：src/ 禁止 HTML 直插类 API，本组件全走 React 元素树）：
 * - react-markdown 默认不渲染原始 HTML（未启用 rehype-raw）→ `<script>`/`<svg onload>` 等被丢弃；
 * - urlTransform 仅放行 http/https 绝对链接 → javascript: 等协议中和；
 * - 链接组件双保险：href 缺失/非 http(s) 时降级为纯文本 span（不渲染可点链接）；
 * - 外链 target=_blank + rel=noopener noreferrer（防反向 tabnabbing）；
 * - Markdown 语法图片不渲染（`![…]` 不产生 img 节点）；唯一例外 = ```svg 围栏线框图
 *   （Agent 聊天 SVG 回复，见 svgFenceDataUri——data-URI <img>，DOM 零 svg 节点）；
 * - remark-gfm 启用 GFM 表格/删除线等（只扩展 AST 解析，不引入原始 HTML 渲染，
 *   表格样式见 styles.css `.markdown-body table`）。
 */

const SAFE_URL_RE = /^https?:\/\//i;

function safeUrl(url: string): string {
  const trimmed = url.trim();
  return SAFE_URL_RE.test(trimmed) ? trimmed : '';
}

/**
 * ```svg 围栏 → data-URI 图片（Agent SVG 线框回复：纯文本输出、agent 侧零改动方案）。
 * 安全边界：`<img src="data:image/svg+xml,…">` 按浏览器规范处于「安全静态模式」——
 * SVG 内脚本不执行、事件处理器不触发、外部资源禁止加载；且 DOM 中不产生 <svg> 节点
 * （兼容第三方 XSS 审计）。双保险再拒含 `<script` 的内容（回落普通代码块渲染）。
 * 仅认 <svg 根元素文档（允许 <?xml?> 声明与前置注释），其余一律回落代码块。
 */
export function svgFenceDataUri(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const body = trimmed
    .replace(/^<\?xml[^?]*\?>\s*/i, '')
    .replace(/^(<!--[\s\S]*?-->\s*)+/, '');
  if (!/^<svg[\s>]/i.test(body)) return null;
  if (/<script/i.test(trimmed)) return null;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(trimmed)}`;
}

/** ReactNode → 纯文本拼接（代码围栏内容；含元素节点 → null 放弃 svg 渲染） */
function nodeText(node: ReactNode): string | null {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) {
    let out = '';
    for (const child of node) {
      const t = nodeText(child);
      if (t === null) return null;
      out += t;
    }
    return out;
  }
  return null;
}

/** pre 子元素中的 ```svg 围栏文本提取：pre 的唯一子元素应为 code（className=language-svg）；
 *  非 svg 围栏/形状不合 → null（按普通代码块渲染） */
function svgFenceFromPre(children: ReactNode): string | null {
  const el = Array.isArray(children) ? children.find((c) => isValidElement(c)) : children;
  if (!isValidElement(el)) return null;
  const props = el.props as { className?: unknown; children?: ReactNode };
  const className = typeof props.className === 'string' ? props.className : '';
  if (!/(^|\s)language-svg(\s|$)/.test(className)) return null;
  return nodeText(props.children);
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
        remarkPlugins={[remarkGfm]}
        components={{
          a: ({ href, children }) => <SafeLink href={href}>{children}</SafeLink>,
          img: () => null,
          // ```svg 围栏 → data-URI <img>（安全静态模式，见 svgFenceDataUri）；其余代码块原样
          pre: ({ children }) => {
            const svgText = svgFenceFromPre(children);
            const uri = svgText !== null ? svgFenceDataUri(svgText) : null;
            if (uri !== null) {
              return <img className="svg-wireframe" role="img" aria-label="SVG 线框示意图" src={uri} />;
            }
            return <pre>{children}</pre>;
          },
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
}