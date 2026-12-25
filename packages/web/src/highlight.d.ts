/**
 * highlight.js 子路径模块在其 exports map 中无 types 条件（moduleResolution=bundler
 * 下无法解析类型）：补最小环境声明。类型面只声明本项目用到的 core API；
 * 语言定义模块为 any（registerLanguage 入参即 unknown，不泄漏到应用代码）。
 */
declare module 'highlight.js/lib/core' {
  export interface HighlightOptions {
    language: string;
  }
  export interface HighlightResult {
    value: string;
    language?: string;
    relevance?: number;
    illegal?: boolean;
  }
  export interface HLJS {
    registerLanguage(name: string, definition: unknown): void;
    highlight(code: string, options: HighlightOptions): HighlightResult;
  }
  const hljs: HLJS;
  export default hljs;
}

declare module 'highlight.js/lib/languages/*';