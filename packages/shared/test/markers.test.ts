import { describe, expect, it } from 'vitest';
import {
  MarkerStreamScanner,
  OPTION_MAX_LEN,
  SPLITS_MAX,
  parseMarkers,
  resolveOutcome,
} from '../src/index.js';

describe('parseMarkers（最终输出层）', () => {
  it('解析 ASK + OPTION（去重/上限/截断）', () => {
    const text = [
      '前言',
      'TASK_RELAY_ASK: 请选择方案',
      'TASK_RELAY_OPTION: 方案 A',
      'TASK_RELAY_OPTION: 方案 B',
      'TASK_RELAY_OPTION: 方案 A',
      '结语',
    ].join('\n');
    const m = parseMarkers(text);
    expect(m.ask).toBe('请选择方案');
    expect(m.options).toEqual(['方案 A', '方案 B']);
  });

  it('OPTION 不足 2 条视为无选项', () => {
    const m = parseMarkers('TASK_RELAY_ASK: q\nTASK_RELAY_OPTION: only-one');
    expect(m.ask).toBe('q');
    expect(m.options).toEqual([]);
  });

  it('OPTION 超过 8 条取前 8，单条超 300 字截断', () => {
    const lines = ['TASK_RELAY_ASK: q'];
    for (let i = 0; i < 10; i++) lines.push(`TASK_RELAY_OPTION: opt-${i}`);
    lines.push(`TASK_RELAY_OPTION: ${'x'.repeat(OPTION_MAX_LEN + 50)}`);
    const m = parseMarkers(lines.join('\n'));
    expect(m.options).toHaveLength(8);
    for (const o of m.options) expect(o.length).toBeLessThanOrEqual(OPTION_MAX_LEN);
  });

  it('解析 FILE（去重保序）与 SPLIT（title :: desc，上限 8）', () => {
    const text = [
      'TASK_RELAY_FILE: /home/lc/w/shots/a.png',
      'TASK_RELAY_FILE: /home/lc/w/shots/a.png',
      'TASK_RELAY_FILE: /home/lc/w/doc.md',
      'TASK_RELAY_SPLIT: 子单 1 :: 描述 1',
      'TASK_RELAY_SPLIT: 子单 2 :: 描述 2',
    ].join('\n');
    const m = parseMarkers(text);
    expect(m.files).toEqual(['/home/lc/w/shots/a.png', '/home/lc/w/doc.md']);
    expect(m.splits).toEqual([
      { title: '子单 1', description: '描述 1' },
      { title: '子单 2', description: '描述 2' },
    ]);
  });

  it('SPLIT 超过 8 条取前 8；无 :: 分隔的 SPLIT 行忽略', () => {
    const lines = [];
    for (let i = 0; i < 10; i++) lines.push(`TASK_RELAY_SPLIT: t${i} :: d${i}`);
    lines.push('TASK_RELAY_SPLIT: no-separator-line');
    const m = parseMarkers(lines.join('\n'));
    expect(m.splits).toHaveLength(SPLITS_MAX);
    expect(m.splits[0].title).toBe('t0');
  });

  it('围栏代码块内的标记行不解析（防假阳）', () => {
    const text = [
      '```text',
      'TASK_RELAY_ASK: 这是示例不是提问',
      'TASK_RELAY_FILE: /example/should/not/count.png',
      '```',
      'TASK_RELAY_FILE: /real/file.png',
    ].join('\n');
    const m = parseMarkers(text);
    expect(m.ask).toBeNull();
    expect(m.files).toEqual(['/real/file.png']);
  });

  it('无标记时返回空集合', () => {
    const m = parseMarkers('普通执行结果，没有任何标记。');
    expect(m).toEqual({ ask: null, options: [], files: [], splits: [] });
  });
});

describe('MarkerStreamScanner（流式预警层：跨 chunk 断标记 + 围栏跟踪）', () => {
  it('标记被 chunk 边界切断时不丢标记', () => {
    const sc = new MarkerStreamScanner();
    const d1 = sc.push('执行中\nTASK_RELAY_');
    expect(d1.asks).toEqual([]);
    const d2 = sc.push('ASK: 被切断的提问\n');
    expect(d2.asks).toEqual(['被切断的提问']);
  });

  it('只吐完整行；行尾无换行符时挂起为 pending', () => {
    const sc = new MarkerStreamScanner();
    const d1 = sc.push('TASK_RELAY_FILE: /a.png');
    expect(d1.files).toEqual([]);
    expect(sc.pendingTail()).toContain('TASK_RELAY_FILE');
    const d2 = sc.push('\nTASK_RELAY_FILE: /b.png\n');
    expect(d2.files).toEqual(['/a.png', '/b.png']);
  });

  it('围栏代码块内的标记不预警', () => {
    const sc = new MarkerStreamScanner();
    const d = sc.push('```text\nTASK_RELAY_ASK: 示例\n```\nTASK_RELAY_ASK: 真提问\n');
    expect(d.asks).toEqual(['真提问']);
  });

  it('flush 吐出挂起尾块中的完整标记', () => {
    const sc = new MarkerStreamScanner();
    sc.push('TASK_RELAY_ASK: 尾块提问');
    expect(sc.flush().asks).toEqual(['尾块提问']);
    expect(sc.pendingTail()).toBe('');
  });
});

describe('resolveOutcome（顺序保证：followups 先于 complete）', () => {
  it('有 ASK → ask 结局（splits/files 丢弃，任务转待确认而非完成）', () => {
    const m = parseMarkers('TASK_RELAY_ASK: q\nTASK_RELAY_SPLIT: t :: d\nTASK_RELAY_FILE: /f.png');
    const o = resolveOutcome(m);
    expect(o.kind).toBe('ask');
    if (o.kind === 'ask') expect(o.question).toBe('q');
  });

  it('有 SPLIT/FILE 无 ASK → complete 结局且 actions 顺序为 followups→complete', () => {
    const m = parseMarkers('TASK_RELAY_SPLIT: t :: d\nTASK_RELAY_FILE: /f.png\n结果正文');
    const o = resolveOutcome(m);
    expect(o.kind).toBe('complete');
    if (o.kind === 'complete') {
      expect(o.actions).toEqual(['followups', 'complete']);
      expect(o.splits).toHaveLength(1);
      expect(o.files).toEqual(['/f.png']);
    }
  });

  it('仅 FILE 无 SPLIT → complete 结局 actions 仍含 followups 前置位（空 followups 可跳过）', () => {
    const o = resolveOutcome(parseMarkers('TASK_RELAY_FILE: /f.png'));
    expect(o.kind).toBe('complete');
    if (o.kind === 'complete') expect(o.actions[0]).toBe('followups');
  });

  it('无标记 → plain', () => {
    expect(resolveOutcome(parseMarkers('done')).kind).toBe('plain');
  });
});