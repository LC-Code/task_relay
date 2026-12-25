import { describe, expect, it } from 'vitest';
import { changedFilesOf, extractToolTarget, groupLabel, summarizeProgress, toolNameOf } from '../../src/components/progress';
import type { NormalizedTaskEvent } from '../../src/ws/useTaskEvents';

function ev(seq: number, type: string, payload: Record<string, unknown> = {}): NormalizedTaskEvent {
  return { seq, type, payload };
}

describe('extractToolTarget', () => {
  it('按优先键从 input 提取目标（file_path 优先于 command）', () => {
    expect(extractToolTarget({ command: 'ls', file_path: 'a.ts' })).toBe('a.ts');
    expect(extractToolTarget({ command: 'npm test' })).toBe('npm test');
    expect(extractToolTarget({ pattern: 'src/**' })).toBe('src/**');
  });

  it('超长目标截断为 200 字符 + 省略号', () => {
    const long = 'x'.repeat(500);
    const got = extractToolTarget({ command: long });
    expect(got).toHaveLength(201);
    expect(got?.endsWith('…')).toBe(true);
  });

  it('input 缺失或无已知键 → null', () => {
    expect(extractToolTarget(undefined)).toBeNull();
    expect(extractToolTarget('string')).toBeNull();
    expect(extractToolTarget({ foo: 'bar' })).toBeNull();
    expect(extractToolTarget({ file_path: '   ' })).toBeNull();
  });
});

describe('toolNameOf', () => {
  it('兼容新旧 payload 键名（tool / name），缺省 tool', () => {
    expect(toolNameOf({ tool: 'Read' })).toBe('Read');
    expect(toolNameOf({ name: 'Bash' })).toBe('Bash');
    expect(toolNameOf({ tool: '', name: 'Edit' })).toBe('Edit');
    expect(toolNameOf({})).toBe('tool');
  });
});

describe('summarizeProgress', () => {
  it('连续工具调用合并为一组；text 叙述将其切分', () => {
    const view = summarizeProgress([
      ev(1, 'tool_use', { tool: 'Read', target: 'a.ts' }),
      ev(2, 'tool_use', { tool: 'Read', target: 'b.ts' }),
      ev(3, 'text', { text: '读完了' }),
      ev(4, 'tool_use', { name: 'Bash', input: { cmd: 'ls' } }),
    ]);
    expect(view.groups.map((g) => g.kind)).toEqual(['tools', 'text', 'tools']);
    expect(view.groups[0]).toMatchObject({ kind: 'tools', seq: 1 });
    if (view.groups[0]?.kind === 'tools') {
      expect(view.groups[0].items.map((i) => i.seq)).toEqual([1, 2]);
      expect(view.groups[0].items.map((i) => i.target)).toEqual(['a.ts', 'b.ts']);
    }
    expect(view.groups[1]).toMatchObject({ kind: 'text', seq: 3, text: '读完了' });
    if (view.groups[2]?.kind === 'tools') {
      expect(view.groups[2].items[0]).toMatchObject({ tool: 'Bash', target: 'ls' });
    }
    expect(view.stats).toEqual({ texts: 1, toolCalls: 3, notes: 0 });
  });

  it('tool_result 过程噪音不进入进度组', () => {
    const view = summarizeProgress([ev(1, 'tool_result', { out: 'huge' }), ev(2, 'text', { text: 'ok' })]);
    expect(view.groups.map((g) => g.kind)).toEqual(['text']);
    expect(view.stats.toolCalls).toBe(0);
    expect(view.stats.texts).toBe(1);
  });

  it('status/gap/未知类型归入 note 组并计数', () => {
    const view = summarizeProgress([ev(1, 'gap', {}), ev(2, 'custom_x', { a: 1 }), ev(3, 'status', { phase: 'x' })]);
    expect(view.groups.map((g) => g.kind)).toEqual(['note', 'note', 'note']);
    expect(view.stats.notes).toBe(3);
    if (view.groups[0]?.kind === 'note') expect(view.groups[0].label).toBe('事件缺口');
    if (view.groups[1]?.kind === 'note') expect(view.groups[1].label).toBe('custom_x');
  });

  it('text 无 text 字段 → JSON 兜底', () => {
    const view = summarizeProgress([ev(1, 'text', { other: 2 })]);
    expect(view.groups[0]).toMatchObject({ kind: 'text', text: '{"other":2}' });
  });
});

describe('groupLabel', () => {
  it('按首次出现顺序聚合计数标签', () => {
    expect(
      groupLabel([
        { seq: 1, tool: 'Read', target: null },
        { seq: 2, tool: 'Read', target: null },
        { seq: 3, tool: 'Bash', target: null },
      ]),
    ).toBe('Read×2 · Bash');
    expect(groupLabel([{ seq: 1, tool: 'Edit', target: 'x' }])).toBe('Edit');
  });
});
describe('changedFilesOf（T-79 右栏 Changes 卡数据源）', () => {
  const evAt = (seq: number, tool: string, file: string, at?: string): NormalizedTaskEvent => ({
    seq,
    type: 'tool_use',
    payload: { name: tool, input: { file_path: file } },
    ...(at ? { createdAt: at } : {}),
  });

  it('仅 Edit/Write 类工具计入；按文件路径聚合次数并保留事件时间线', () => {
    const got = changedFilesOf([
      evAt(1, 'Bash', 'x.sh'),
      evAt(2, 'Edit', 'a.ts', '2026-12-18T08:00:10.000Z'),
      evAt(3, 'Grep', ''),
      evAt(4, 'Write', 'b.ts', '2026-12-18 08:00:30'),
      evAt(5, 'Edit', 'a.ts'),
      evAt(6, 'tool_result', 'noise'),
    ]);
    expect(got.map((f) => [f.path, f.count])).toEqual([
      ['a.ts', 2],
      ['b.ts', 1],
    ]);
    expect(got[0].events.map((e) => [e.seq, e.tool])).toEqual([
      [2, 'Edit'],
      [5, 'Edit'],
    ]);
    // WS ISO Z 串按真实时刻、DB 无标记串按 UTC（parseDbTimestamp 口径）；缺失 → null
    expect(got[0].events[0].at).toBe(Date.parse('2026-12-18T08:00:10.000Z'));
    expect(got[1].events[0].at).toBe(Date.parse('2026-12-18T08:00:30Z'));
    expect(got[0].events[1].at).toBeNull();
  });

  it('tool 键 payload 与 MultiEdit/NotebookEdit 同样计入', () => {
    const got = changedFilesOf([
      { seq: 1, type: 'tool_use', payload: { tool: 'MultiEdit', input: { file_path: 'a.ts' } } },
      { seq: 2, type: 'tool_use', payload: { tool: 'NotebookEdit', input: { notebook_path: 'n.ipynb' } } },
    ]);
    expect(got.map((f) => f.path)).toEqual(['a.ts', 'n.ipynb']);
  });

  it('无改动事件 → 空数组', () => {
    expect(changedFilesOf([evAt(1, 'Read', 'a.ts')])).toEqual([]);
    expect(changedFilesOf([])).toEqual([]);
  });
});
