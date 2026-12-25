/**
 * T-89 GitHub 式 diff 视图纯逻辑层（web 渲染层专用，协议零改动）：
 * unified diff 行解析（双行号/hunk 头/增删行）+ 扩展名语言识别 +
 * highlight.js 分词 → 段流（segments）。
 *
 * 安全约束：分词结果只输出 {cls, text} 段流，由渲染层组合成 <span> React 元素——
 * 禁止原始 HTML 字符串插入（第三方 XSS 审计 test/third-party/xss.tp.test.tsx
 * grep 级断言 + 运行时断言 DOM 零注入）；DOMParser 仅用于在隔离文档里解析
 * highlight.js 的 HTML 输出取文本与 class（隔离文档不执行脚本，产物不进活 DOM）。
 */

import hljs from 'highlight.js/lib/core';
import typescript from 'highlight.js/lib/languages/typescript';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import css from 'highlight.js/lib/languages/css';
import markdown from 'highlight.js/lib/languages/markdown';
import bash from 'highlight.js/lib/languages/bash';
import python from 'highlight.js/lib/languages/python';
import yaml from 'highlight.js/lib/languages/yaml';
import xml from 'highlight.js/lib/languages/xml';

/** 单文件变更统计（unified diff 切片） */
export interface DiffFileInfo {
  path: string;
  additions: number;
  deletions: number;
  chunk: string;
}

export type DiffRowKind = 'add' | 'del' | 'ctx' | 'hunk' | 'meta';

export interface DiffRow {
  kind: DiffRowKind;
  /** 旧文件行号（add/hunk/meta 行 = null） */
  oldNo: number | null;
  /** 新文件行号（del/hunk/meta 行 = null） */
  newNo: number | null;
  /** add/del/ctx = 去掉前缀符号的行内容；hunk/meta = 原始行文本 */
  text: string;
}

/** highlight.js 分词段：cls = token class（null = 纯文本） */
export interface HlSeg {
  cls: string | null;
  text: string;
}

export interface RenderRow extends DiffRow {
  segments: HlSeg[];
}

/** 仅注册覆盖本项目绝大多数文件的语言（core + 按需注册，控制包体） */
const REGISTERED: Array<[string, unknown]> = [
  ['typescript', typescript],
  ['javascript', javascript],
  ['json', json],
  ['css', css],
  ['markdown', markdown],
  ['bash', bash],
  ['python', python],
  ['yaml', yaml],
  ['xml', xml],
];
for (const [name, def] of REGISTERED) hljs.registerLanguage(name, def);

/** hunk 头：@@ -old[,n] +new[,n] @@ [section context] */
const HUNK_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/** 文件头结构行前缀（首个 hunk 头之前出现才视为元信息；hunk 内 -/+ 恒为变更行） */
const FILE_META_PREFIXES = [
  'diff --git ',
  'index ',
  'new file mode',
  'deleted file mode',
  'old mode',
  'new mode',
  'similarity index',
  'dissimilarity index',
  'rename ',
  'Binary files',
];

/**
 * 解析单文件 diff 切片为渲染行：hunk 头起算双行号，+/-/上下文行归类；
 * 文件头结构行（diff --git/index/---/+++/mode…）跳过（信息已在文件头行展示）；
 * `\ No newline` 保留为 meta 行（GitHub 同款静音标注）。
 */
export function parseDiffRows(chunk: string): DiffRow[] {
  const rows: DiffRow[] = [];
  let oldNo = 0;
  let newNo = 0;
  let inHunk = false;
  for (const line of chunk.split('\n')) {
    if (line.startsWith('@@')) {
      const h = HUNK_RE.exec(line);
      if (h) {
        oldNo = Number(h[1]);
        newNo = Number(h[2]);
      }
      inHunk = true;
      rows.push({ kind: 'hunk', oldNo: null, newNo: null, text: line });
      continue;
    }
    if (!inHunk) {
      // hunk 之前：结构元信息行跳过；`\ No newline` 之外的垃圾行不猜测归属
      if (FILE_META_PREFIXES.some((p) => line.startsWith(p))) continue;
      if (line.startsWith('--- ') || line.startsWith('+++ ')) continue;
      continue;
    }
    if (line.startsWith('+')) {
      rows.push({ kind: 'add', oldNo: null, newNo, text: line.slice(1) });
      newNo += 1;
      continue;
    }
    if (line.startsWith('-')) {
      rows.push({ kind: 'del', oldNo, newNo: null, text: line.slice(1) });
      oldNo += 1;
      continue;
    }
    if (line.startsWith('\\')) {
      rows.push({ kind: 'meta', oldNo: null, newNo: null, text: line });
      continue;
    }
    // 上下文行：git 恒带前导空格；裸空行按空上下文处理（部分工具剥空格）
    rows.push({ kind: 'ctx', oldNo, newNo, text: line.startsWith(' ') ? line.slice(1) : line });
    oldNo += 1;
    newNo += 1;
  }
  return rows;
}

/** 扩展名 → highlight.js 语言名（未识别/无扩展名 → null，渲染降级纯文本） */
const EXT_LANGUAGE: Record<string, string> = {
  ts: 'typescript',
  tsx: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  json: 'json',
  css: 'css',
  scss: 'css',
  less: 'css',
  md: 'markdown',
  markdown: 'markdown',
  sh: 'bash',
  bash: 'bash',
  zsh: 'bash',
  py: 'python',
  yml: 'yaml',
  yaml: 'yaml',
  html: 'xml',
  htm: 'xml',
  xml: 'xml',
};

export function languageForPath(path: string): string | null {
  const base = path.split('/').pop() ?? path;
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return null; // 无扩展名或纯 dotfile → 不识别
  return EXT_LANGUAGE[base.slice(dot + 1).toLowerCase()] ?? null;
}

/**
 * highlight.js 分词 → 按行段流。语言为空/高亮失败 → 纯文本降级不报错；
 * DOMParser 隔离文档解析 hljs HTML 输出，walk 时累积 class 栈，
 * 文本节点按 \n 切行并在续行重开同款 token（跨行注释/模板串着色正确）。
 */
export function highlightToSegments(text: string, lang: string | null): HlSeg[][] {
  const plain = (): HlSeg[][] => text.split('\n').map((l) => [{ cls: null, text: l }]);
  if (lang === null) return plain();
  let html: string;
  try {
    html = hljs.highlight(text, { language: lang }).value;
  } catch {
    return plain();
  }
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const lines: HlSeg[][] = [[]];
  const push = (cls: string | null, raw: string): void => {
    const parts = raw.split('\n');
    parts.forEach((p, i) => {
      if (i > 0) lines.push([]);
      if (p !== '') lines[lines.length - 1].push({ cls, text: p });
    });
  };
  const walk = (node: Node, stack: string[]): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      push(stack.join(' '), node.textContent ?? '');
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const cls = (node as Element).getAttribute('class') ?? '';
    const next = cls === '' ? stack : [...stack, cls];
    node.childNodes.forEach((c) => walk(c, next));
  };
  walk(doc.body, []);
  return lines;
}

/**
 * 行解析 + 双侧高亮映射：上下文/新增行取新侧 token，删除行取旧侧 token
 * （GitHub 同款：每行按所在文件版本的语言语法着色）。
 */
export function computeDiffRows(chunk: string, path: string): RenderRow[] {
  const rows = parseDiffRows(chunk);
  const lang = languageForPath(path);
  const oldText: string[] = [];
  const newText: string[] = [];
  const oldIdx: number[] = [];
  const newIdx: number[] = [];
  rows.forEach((r, i) => {
    if (r.kind === 'ctx' || r.kind === 'del') {
      oldIdx[i] = oldText.length;
      oldText.push(r.text);
    }
    if (r.kind === 'ctx' || r.kind === 'add') {
      newIdx[i] = newText.length;
      newText.push(r.text);
    }
  });
  const oldSeg = highlightToSegments(oldText.join('\n'), lang);
  const newSeg = highlightToSegments(newText.join('\n'), lang);
  return rows.map((r, i) => ({
    ...r,
    segments:
      r.kind === 'del'
        ? (oldSeg[oldIdx[i]] ?? [])
        : r.kind === 'hunk' || r.kind === 'meta'
          ? [{ cls: null, text: r.text }]
          : (newSeg[newIdx[i]] ?? []),
  }));
}