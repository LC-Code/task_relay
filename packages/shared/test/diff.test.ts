/**
 * parseDiffFileMeta 单元（T-98 帧瘦身解析器）：`diff --git` 边界切分 + path/±行数统计。
 * 口径与 web 端 parseDiffFiles（消费侧）一致：`+`/`-` 前缀且非 `+++`/`---` 头行；
 * 新建文件（/dev/null）路径回落 a 侧；无头/空 diff → 空列表（不猜测文件归属）。
 */
import { describe, expect, it } from 'vitest';
import { parseDiffFileMeta } from '../src/diff.js';

const TWO_FILES = [
  'diff --git a/src/a.ts b/src/a.ts',
  'index 111..222 100644',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,2 +1,3 @@',
  ' old line',
  '+added line',
  '-removed line',
  'diff --git a/src/b.ts b/src/b.ts',
  'new file mode 100644',
  '--- /dev/null',
  '+++ b/src/b.ts',
  '@@ -0,0 +1,2 @@',
  '+new 1',
  '+new 2',
].join('\n');

describe('parseDiffFileMeta（T-98）', () => {
  it('按 diff --git 边界切分：逐文件 path + 增删行数（+++ / --- 头行不计入）', () => {
    expect(parseDiffFileMeta(TWO_FILES)).toEqual([
      { path: 'src/a.ts', additions: 1, deletions: 1 },
      { path: 'src/b.ts', additions: 2, deletions: 0 },
    ]);
  });

  it('新建文件（b 侧 /dev/null 不存在）→ path 回落 a 侧', () => {
    const diff = [
      'diff --git a/src/c.ts b/src/c.ts',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/src/c.ts',
      '@@ -0,0 +1 @@',
      '+x',
    ].join('\n');
    expect(parseDiffFileMeta(diff)).toEqual([{ path: 'src/c.ts', additions: 1, deletions: 0 }]);
  });

  it('无 diff --git 头 / 空串 → 空列表（不猜测文件归属）', () => {
    expect(parseDiffFileMeta('not a diff')).toEqual([]);
    expect(parseDiffFileMeta('diff v1')).toEqual([]);
    expect(parseDiffFileMeta('')).toEqual([]);
  });

  it('非 ASCII 内容安全统计（字节截断后可能半字符）', () => {
    const diff = 'diff --git a/中文/路径.md b/中文/路径.md\n--- a/中文/路径.md\n+++ b/中文/路径.md\n@@ -1 +1,2 @@\n+中文行';
    expect(parseDiffFileMeta(diff)).toEqual([{ path: '中文/路径.md', additions: 1, deletions: 0 }]);
  });
});
