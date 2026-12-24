/**
 * 聊天 SVG 围栏约定（需求沟通线框图）：会话中 Agent 用 ```svg 围栏输出探索/对比稿线框、
 * 用 ```svg final 围栏标注定稿图（可多张）。本模块是提取/净化/定稿判定的单一事实源——
 * hub 转存（「从对话生成」建任务时 svg 围栏 → 任务附件）与 web 渲染（data-URI <img> +
 * 定稿徽章）共用同一套规则，两侧行为同源不漂移。
 *
 * 安全边界：SVG 文档以 data-URI `<img>` 或附件下载分发，不产生 DOM `<svg>` 节点；
 * 净化双保险 = 仅认 `<svg` 根元素文档（允许 <?xml?> 声明与前置注释）+ 拒含 `<script`
 * （回落普通代码块渲染/跳过转存）；附件下载路由再加 CSP sandbox 头兜底（见 hub rest.ts）。
 */

/** 单张 SVG 围栏长度上限（字符；防御性——聊天消息本身已有长度上限，此处再拦一道） */
export const SVG_FENCE_MAX_CHARS = 256 * 1024;

/** 转存 SVG 附件的 mime（uploads/artifacts 落库用；不入 INLINE_PREVIEW_MIMES——
 *  任务详情保持 attachment 下载而非 <img> 内联，直接打开的脚本风险由净化 + CSP sandbox 兜底） */
export const SVG_MIME = 'image/svg+xml';

export interface SvgFence {
  /** 定稿围栏（info 除语言词外含 final 标记） */
  final: boolean;
  /** 净化后的 SVG 文档原文（trim） */
  svg: string;
}

/**
 * SVG 文档净化：仅认 `<svg` 根元素文档（允许前置 <?xml?> 声明与注释）、拒含 `<script`、
 * 限长。合法返回 trim 后原文（data-URI/落盘统一用返回值），否则 null（调用方按普通内容处理）。
 */
export function sanitizeSvgDocument(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > SVG_FENCE_MAX_CHARS) return null;
  const body = trimmed
    .replace(/^<\?xml[^?]*\?>\s*/i, '')
    .replace(/^(<!--[\s\S]*?-->\s*)+/, '');
  if (!/^<svg[\s>]/i.test(body)) return null;
  if (/<script/i.test(trimmed)) return null;
  return trimmed;
}

/** 围栏正则：```<info 行>\n<body>```（body 非贪婪到闭合围栏；未闭合围栏不匹配→跳过） */
const FENCE_RE = /```([^\n]*)\n?([\s\S]*?)```/g;

/**
 * 从消息文本按出现序提取 SVG 围栏：语言词 = svg（其余词含 `final` → 定稿）。
 * 非 svg 围栏、净化失败（非 `<svg` 根 / 含 `<script` / 超长 / 空）一律跳过。
 * 与 web 渲染规则同源：web 侧 className=language-svg + meta 含 final 词，判定一致。
 */
export function extractSvgFences(text: string): SvgFence[] {
  const out: SvgFence[] = [];
  const normalized = text.replace(/\r\n/g, '\n');
  for (const m of normalized.matchAll(FENCE_RE)) {
    const info = (m[1] ?? '').trim();
    if (!info) continue;
    const tokens = info.split(/\s+/);
    if ((tokens[0] ?? '').toLowerCase() !== 'svg') continue;
    const svg = sanitizeSvgDocument(m[2] ?? '');
    if (svg === null) continue;
    const final = tokens.slice(1).some((t) => t.toLowerCase() === 'final');
    out.push({ final, svg });
  }
  return out;
}

/**
 * 定稿验收样例文件名约定（hub 转存生成、web/assign 烘入据此识别）：
 * 定稿 = `final-<消息id>.svg`（同消息多张时 `final-<消息id>-<序>.svg`）；
 * 草稿 = `svg-<消息id>.svg`。消息 id 为 chat_messages 行 id（稳定、可回溯会话定位）。
 */
const ACCEPTANCE_SVG_FILENAME_RE = /^final-\d+(?:-\d+)?\.svg$/i;

export function isAcceptanceSvgFilename(filename: string): boolean {
  return ACCEPTANCE_SVG_FILENAME_RE.test(filename);
}
