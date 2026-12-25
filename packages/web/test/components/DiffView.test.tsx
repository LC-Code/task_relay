/**
 * T-89 GitHub 式 diff 视图测试面：diff.ts 纯逻辑（行解析/hunk 切分/双行号/
 * 语言识别/分词段流/高亮降级）+ DiffView 渲染（行号/红绿底/hunk 头/语法着色/
 * 恶意标记 inert）+ DiffFileAccordion 交互（折叠/展开/弹窗/Esc/× 关闭）。
 */
import { describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { computeDiffRows, highlightToSegments, languageForPath, parseDiffRows } from '../../src/diff';
import { DiffFileAccordion, DiffView } from '../../src/components/DiffView';
import type { DiffFileInfo } from '../../src/diff';

const TS_CHUNK = [
  'diff --git a/src/a.ts b/src/a.ts',
  'index 111..222 100644',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,3 +1,4 @@',
  ' const x = 1;',
  '-const y = 2;',
  '+const y = 3;',
  '+const w = 4;',
  ' const z = 4;',
].join('\n');

const FILE: DiffFileInfo = { path: 'src/a.ts', additions: 2, deletions: 1, chunk: TS_CHUNK };

describe('parseDiffRows', () => {
  it('hunk 头起算双行号；+/-/上下文归类，文件头结构行跳过', () => {
    const rows = parseDiffRows(TS_CHUNK);
    expect(rows.map((r) => r.kind)).toEqual(['hunk', 'ctx', 'del', 'add', 'add', 'ctx']);
    expect(rows[0].text).toContain('@@ -1,3 +1,4 @@');
    expect(rows[1]).toMatchObject({ oldNo: 1, newNo: 1, text: 'const x = 1;' });
    expect(rows[2]).toMatchObject({ oldNo: 2, newNo: null, text: 'const y = 2;' });
    expect(rows[3]).toMatchObject({ oldNo: null, newNo: 2, text: 'const y = 3;' });
    expect(rows[4]).toMatchObject({ oldNo: null, newNo: 3, text: 'const w = 4;' });
    expect(rows[5]).toMatchObject({ oldNo: 3, newNo: 4, text: 'const z = 4;' });
  });

  it('多 hunk 头各自重置行号；\\ No newline 保留为 meta 行', () => {
    const rows = parseDiffRows(
      [
        'diff --git a/b.md b/b.md',
        '--- a/b.md',
        '+++ b/b.md',
        '@@ -10,2 +10,2 @@',
        '-a',
        '+b',
        '@@ -40 +40 @@',
        '+c',
        '\\ No newline at end of file',
      ].join('\n'),
    );
    expect(rows.map((r) => r.kind)).toEqual(['hunk', 'del', 'add', 'hunk', 'add', 'meta']);
    expect(rows[1]).toMatchObject({ oldNo: 10, newNo: null });
    expect(rows[2]).toMatchObject({ oldNo: null, newNo: 10 });
    expect(rows[4]).toMatchObject({ oldNo: null, newNo: 40 });
    expect(rows[5].text).toContain('No newline');
  });

  it('hunk 前垃圾行不猜测归属（跳过）；空 chunk → 空列表', () => {
    expect(parseDiffRows('garbage\nlines\n')).toEqual([]);
    expect(parseDiffRows('')).toEqual([]);
  });
});

describe('languageForPath', () => {
  it('扩展名映射本项目常见文件类型；未识别/无扩展名 → null', () => {
    expect(languageForPath('packages/web/src/app.tsx')).toBe('typescript');
    expect(languageForPath('scripts/tool.mjs')).toBe('javascript');
    expect(languageForPath('deploy/.env.json')).toBe('json');
    expect(languageForPath('src/styles.css')).toBe('css');
    expect(languageForPath('docs/PRD.md')).toBe('markdown');
    expect(languageForPath('deploy/agent-install.sh')).toBe('bash');
    expect(languageForPath('index.HTML')).toBe('xml');
    expect(languageForPath('Makefile')).toBeNull();
    expect(languageForPath('src/photo.bin')).toBeNull();
    expect(languageForPath('.gitignore')).toBeNull();
  });
});

describe('highlightToSegments', () => {
  it('语言为 null → 纯文本降级（每行单段 cls=null）', () => {
    expect(highlightToSegments('const a = 1;\nlet b;', null)).toEqual([
      [{ cls: null, text: 'const a = 1;' }],
      [{ cls: null, text: 'let b;' }],
    ]);
  });

  it('typescript 分词输出 token class（keyword 等着色）', () => {
    const segs = highlightToSegments('const x = 1;', 'typescript');
    expect(segs[0].some((s) => s.cls === 'hljs-keyword' && s.text === 'const')).toBe(true);
  });

  it('跨行 token（块注释）续行保持同款 class', () => {
    const segs = highlightToSegments('/* head\nbody */', 'typescript');
    expect(segs[0].some((s) => s.cls === 'hljs-comment')).toBe(true);
    expect(segs[1].some((s) => s.cls === 'hljs-comment')).toBe(true);
  });

  it('highlight 抛错 → 降级纯文本不报错', async () => {
    vi.resetModules();
    vi.doMock('highlight.js/lib/core', () => ({
      default: {
        registerLanguage: () => undefined,
        highlight: () => {
          throw new Error('boom');
        },
      },
    }));
    const mod = await import('../../src/diff');
    expect(mod.highlightToSegments('const x = 1;', 'typescript')).toEqual([[{ cls: null, text: 'const x = 1;' }]]);
    vi.doUnmock('highlight.js/lib/core');
  });
});

describe('computeDiffRows', () => {
  it('add/ctx 取新侧 token、del 取旧侧 token（行内容对应自身侧）', () => {
    const rows = computeDiffRows(
      ['diff --git a/x.ts b/x.ts', '--- a/x.ts', '+++ b/x.ts', '@@ -1 +1 @@', '-old line', '+new line'].join('\n'),
      'x.ts',
    );
    const del = rows.find((r) => r.kind === 'del');
    const add = rows.find((r) => r.kind === 'add');
    expect(del?.segments.map((s) => s.text).join('')).toBe('old line');
    expect(add?.segments.map((s) => s.text).join('')).toBe('new line');
    expect(del?.segments.some((s) => s.cls !== null)).toBe(true);
  });

  it('未识别语言 → 全段 cls=null 不报错', () => {
    const rows = computeDiffRows(TS_CHUNK.replace(/a\.ts/g, 'a.bin'), 'src/a.bin');
    expect(rows.every((r) => r.segments.every((s) => s.cls === null))).toBe(true);
  });
});

describe('DiffView 渲染', () => {
  it('双行号 + 红绿行底 + hunk 头 + 语法着色', () => {
    const { container } = render(<DiffView chunk={TS_CHUNK} path="src/a.ts" testId="dv" />);
    const root = screen.getByTestId('dv');
    expect(root).toBe(container.querySelector('.diff-view'));
    const addRow = root.querySelector('.diff-row-add');
    const delRow = root.querySelector('.diff-row-del');
    expect(addRow?.querySelector('.diff-no-old')?.textContent).toBe('');
    expect(addRow?.querySelector('.diff-no-new')?.textContent).toBe('2');
    expect(delRow?.querySelector('.diff-no-old')?.textContent).toBe('2');
    expect(delRow?.querySelector('.diff-no-new')?.textContent).toBe('');
    expect(root.querySelector('.diff-row-hunk')?.textContent).toContain('@@ -1,3 +1,4 @@');
    expect(root.querySelector('.hljs-keyword')?.textContent).toBe('const');
  });

  it('恶意标记 diff 行 → inert 纯文本呈现，无 script 节点（XSS 审计同源约束）', () => {
    const evil = ['diff --git a/a.ts b/a.ts', '--- a/a.ts', '+++ b/a.ts', '@@ -0,0 +1 @@', '+<script>window.__tpXss=1</script>'].join('\n');
    const { container } = render(<DiffView chunk={evil} path="a.ts" />);
    expect(container.querySelectorAll('script').length).toBe(0);
    expect(container.querySelectorAll('[onerror],[onload],[onclick]').length).toBe(0);
    expect(container.textContent).toContain('window.__tpXss=1');
  });
});

describe('DiffFileAccordion 交互', () => {
  const ids = { item: 'acc-file-0', diff: 'acc-diff-0' };

  it('默认折叠；点文件头展开内联 DiffView；点展开按钮开弹窗且不折叠详情', async () => {
    const user = userEvent.setup();
    render(<DiffFileAccordion file={FILE} ids={ids} />);
    expect(screen.queryByTestId('acc-diff-0')).toBeNull();
    const toggle = screen.getByTestId('acc-file-0-toggle');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await user.click(toggle);
    expect(screen.getByTestId('acc-file-0-toggle')).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('acc-diff-0')).toBeInTheDocument();
    // 展开按钮只开弹窗，不触发折叠切换
    await user.click(screen.getByTestId('acc-file-0-expand'));
    expect(screen.getByTestId('diff-modal')).toBeInTheDocument();
    expect(screen.getByTestId('acc-file-0-toggle')).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('diff-modal-body').textContent).toContain('const y = 3;');
  });

  it('弹窗 Esc 关闭与 × 关闭', async () => {
    const user = userEvent.setup();
    render(<DiffFileAccordion file={FILE} ids={ids} />);
    await user.click(screen.getByTestId('acc-file-0-expand'));
    expect(screen.getByTestId('diff-modal')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('diff-modal')).toBeNull();
    await user.click(screen.getByTestId('acc-file-0-expand'));
    await user.click(within(screen.getByTestId('diff-modal')).getByTestId('diff-modal-close'));
    expect(screen.queryByTestId('diff-modal')).toBeNull();
  });

  it('文件头行携带路径与增删统计', () => {
    render(<DiffFileAccordion file={FILE} ids={ids} />);
    const item = screen.getByTestId('acc-file-0');
    expect(within(item).getByText('src/a.ts')).toBeInTheDocument();
    expect(within(item).getByText('+2')).toBeInTheDocument();
    expect(within(item).getByText('-1')).toBeInTheDocument();
  });
});