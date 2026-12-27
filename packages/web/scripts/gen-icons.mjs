/**
 * 图标几何生成器：从 lucide-react（MIT）提取图标节点数据，序列化为 CSS mask data-URI。
 *
 * 为什么不用 lucide-react 运行时组件：
 * 第三方 XSS 审计（test/third-party/xss.tp.test.tsx）断言受审组件树内零 <svg> 元素
 * （注入的 <svg onload> payload 不得被解析为元素）。mask 方案 DOM 只留 <span>，
 * 几何仍来自 lucide（单一事实源），改图标只改 ICONS 列表后重跑本脚本。
 *
 * 用法（packages/web 目录下）：npm run gen:icons
 * 产物：src/icons.css（勿手改；手改会被下次生成覆盖）
 */
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

/** 用到的图标（kebab-case，与 Icon.tsx 的 ICON_NAMES 一一对应） */
const ICONS = [
  'archive',
  'archive-restore',
  'arrow-down',
  'ban',
  'bell',
  'chart-column',
  'check',
  'check-check',
  'chevron-down',
  'circle-arrow-up',
  'circle-check',
  'circle-x',
  'clock',
  'copy',
  'copy-x',
  'eraser',
  'download',
  'expand',
  'file-text',
  'git-branch',
  'image-plus',
  'kanban',
  'key-round',
  'log-out',
  'messages-square',
  'plug',
  'plus',
  'rotate-ccw',
  'search',
  'send',
  'shield-check',
  'sparkles',
  'square',
  'square-pen',
  'trash-2',
  'undo-2',
  'user',
  'x',
];

/** lucide 别名图标：模块文件只 re-export default（无 __iconData），需指向规范模块名 */
const MODULE_ALIASES = {
  'archive-restore': 'archive-arrow-up',
  'trash-2': 'trash',
};

/** [tag, attrs] 元组 → SVG 标签字符串（mask 用 alpha 通道，描边色无关紧要，取 black） */
function serializeNode([tag, attrs]) {
  const attrStr = Object.entries(attrs)
    .filter(([k]) => k !== 'key')
    .map(([k, v]) => `${k}="${v}"`)
    .join(' ');
  return `<${tag} ${attrStr}/>`;
}

function toDataUri(node) {
  const inner = node.map(serializeNode).join('');
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" ` +
    `stroke="black" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${inner}</svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

const here = dirname(fileURLToPath(import.meta.url));
const rules = [];
for (const name of ICONS) {
  const module = MODULE_ALIASES[name] ?? name;
  // eslint-disable-next-line no-await-in-loop -- 生成脚本顺序执行即可
  const mod = await import(`lucide-react/dist/esm/icons/${module}.mjs`);
  if (!mod.__iconData) throw new Error(`图标模块缺少 __iconData：${module}.mjs（lucide 版本变更？）`);
  rules.push(`.ic-${name} { --ic: url("${toDataUri(mod.__iconData.node)}"); }`);
}

const header = [
  '/* 由 scripts/gen-icons.mjs 生成（几何源：lucide-react，MIT）——勿手改。',
  ' * mask 方案：DOM 零 <svg>（第三方 XSS 审计约束），图标色跟随 currentColor。 */',
  '',
  '.ic {',
  '  display: inline-block;',
  '  flex: none;',
  '  width: 14px;',
  '  height: 14px;',
  '  background-color: currentColor;',
  '  -webkit-mask: var(--ic) center / contain no-repeat;',
  '  mask: var(--ic) center / contain no-repeat;',
  '}',
  '',
].join('\n');

const out = join(here, '..', 'src', 'icons.css');
writeFileSync(out, `${header}${rules.join('\n')}\n`, 'utf8');

// 名称清单同步生成 TS（Icon.tsx 引用）：清单与 CSS 规则同源同批产出，结构性防漂移
const tsOut = join(here, '..', 'src', 'icons.gen.ts');
const tsBody =
  '/* 由 scripts/gen-icons.mjs 生成——勿手改。图标名清单与 icons.css 规则同源。 */\n' +
  `export const ICON_NAMES = [\n${ICONS.map((n) => `  '${n}',`).join('\n')}\n] as const;\n\n` +
  'export type IconName = (typeof ICON_NAMES)[number];\n';
writeFileSync(tsOut, tsBody, 'utf8');
console.log(`generated ${out} + ${tsOut} (${ICONS.length} icons)`);