// T-140 移动端截断口径契约：styles.css 的截断链与容器兜底规则不得被静默破坏。
// 背景：iOS Safari 截图显示叶层 ellipsis 失效时文字/徽章越出卡缘、整页横移左裁——
// 口径 = 叶层 min-width:0 + ellipsis 收口 + 卡片层 overflow:hidden 兜底 + mobile-main overflow-x:clip 兜底。
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// vite 8 的 css 插件会拦截 ?raw（返回空串），契约测试改经 node builtins 读源（vitest 跑在 node 进程）；
// 类型垫片见同目录 node-builtins.d.ts（web tsconfig 有意不含 node types）
const css = readFileSync(join(__dirname, '../src/styles.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

/** 取某选择器规则体（本 CSS 无嵌套大括号规则；注释已预先剥离避免回溯） */
function ruleOf(selector: string): string {
  const re = new RegExp(`(?:^|\\})\\s*${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`, 'm');
  const m = css.match(re);
  if (!m) throw new Error(`styles.css 中找不到规则 ${selector}`);
  return m[1];
}

/** 截断链收口：裁剪 + 省略号 + 单行（行 flex 子项另需可收缩 min-width: 0） */
function expectTruncationChain(selector: string, options: { shrinkable?: boolean } = {}): void {
  const body = ruleOf(selector);
  if (options.shrinkable) expect(body, `${selector} 应含 min-width: 0`).toContain('min-width: 0');
  expect(body, `${selector} 应含 overflow: hidden`).toContain('overflow: hidden');
  expect(body, `${selector} 应含 text-overflow: ellipsis`).toContain('text-overflow: ellipsis');
  expect(body, `${selector} 应含 white-space: nowrap`).toContain('white-space: nowrap');
}

describe('移动端横向溢出兜底（T-140）', () => {
  it('mobile-main 横向 clip 兜底且纵向仍可滚动', () => {
    const body = ruleOf('.mobile-main');
    expect(body).toContain('overflow-x: clip');
    expect(body).toContain('overflow-y: auto');
  });

  it('任务卡/会话卡卡片层 overflow:hidden 兜底（叶层失效时内容不越卡缘）', () => {
    expect(ruleOf('.m-task-card')).toContain('overflow: hidden');
    expect(ruleOf('.chats-item')).toContain('overflow: hidden');
  });

  it('状态筛选 chips 条保留设计内横滚（豁免项不得被兜底误伤）', () => {
    expect(ruleOf('.m-chips')).toContain('overflow-x: auto');
  });
});

describe('移动卡片截断链收口口径（T-69/T-135 紧凑卡）', () => {
  it('任务卡标题单行省略链完整', () => {
    expectTruncationChain('.m-task-title');
  });

  it('任务卡顶行（编号+标题+徽章）可收缩', () => {
    expect(ruleOf('.m-task-top')).toContain('min-width: 0');
  });

  it('会话卡主题与预览单行省略链完整', () => {
    expectTruncationChain('.chats-item-topic');
    expectTruncationChain('.chats-item-preview');
  });
});