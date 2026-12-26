import { describe, expect, it } from 'vitest';
import {
  CHAT_PROGRESS_MAX_LEN,
  CHAT_PROGRESS_MAX_PER_TASK,
  MarkerStreamScanner,
  OPTION_MAX_LEN,
  SPLITS_MAX,
  parseMarkers,
  resolveOutcome,
  stripAskMarkerLines,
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
    expect(m).toEqual({ ask: null, options: [], files: [], splits: [], progress: [] });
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

/* ---------- CHAT_PROGRESS 伴随会话进度标记行（T-γ） ---------- */

describe('parseMarkers：CHAT_PROGRESS 语义', () => {
  it('多个进度行保序收集；空行忽略', () => {
    const m = parseMarkers('探索中\nCHAT_PROGRESS: 探索完成：已定位文件\nCHAT_PROGRESS:   \nCHAT_PROGRESS: 实现完成：改动落盘');
    expect(m.progress).toEqual(['探索完成：已定位文件', '实现完成：改动落盘']);
  });

  it('超长行截断至 CHAT_PROGRESS_MAX_LEN（300）；截断后去重', () => {
    const long1 = 'L'.repeat(CHAT_PROGRESS_MAX_LEN);
    const long2 = `${'L'.repeat(CHAT_PROGRESS_MAX_LEN)}X`;
    const m = parseMarkers(`CHAT_PROGRESS: ${long1}\nCHAT_PROGRESS: ${long2}`);
    expect(m.progress).toEqual([long1]);
  });

  it('去重保序：同内容只收一次；围栏内忽略；不改变结局判定', () => {
    const m = parseMarkers('CHAT_PROGRESS: 相同\nCHAT_PROGRESS: 相同\n```\nCHAT_PROGRESS: 围栏内\n```\nCHAT_PROGRESS: 另一条');
    expect(m.progress).toEqual(['相同', '另一条']);
    expect(resolveOutcome(m).kind).toBe('plain'); // 纯进度不构成 complete 结局
  });

  it('行中（非行首）与大小写变体不解析（行首前缀严格匹配）', () => {
    const m = parseMarkers('见 CHAT_PROGRESS: 行中假阳\nchat_progress: 小写不匹配\nCHAT_PROGRESS: 真进度');
    expect(m.progress).toEqual(['真进度']);
  });

  it('条数上限 CHAT_PROGRESS_MAX_PER_TASK：超限取前 N 保序', () => {
    const lines = [];
    for (let i = 0; i < CHAT_PROGRESS_MAX_PER_TASK + 5; i += 1) lines.push(`CHAT_PROGRESS: 进度 ${i}`);
    const m = parseMarkers(lines.join('\n'));
    expect(m.progress).toHaveLength(CHAT_PROGRESS_MAX_PER_TASK);
    expect(m.progress[CHAT_PROGRESS_MAX_PER_TASK - 1]).toBe(`进度 ${CHAT_PROGRESS_MAX_PER_TASK - 1}`);
  });

  it('MarkerStreamScanner 增量也报 progress（围栏/尾块语义同源）', () => {
    const sc = new MarkerStreamScanner();
    expect(sc.push('')).toEqual({ asks: [], options: [], files: [], splits: [], progress: [] });
    const d1 = sc.push('CHAT_PROGRESS: 流式1\n');
    expect(d1.progress).toEqual(['流式1']);
    sc.push('```\nCHAT_PROGRESS: 围栏挂起');
    expect(sc.flush().progress).toEqual([]); // 围栏内尾块不解析
  });
});

describe('stripAskMarkerLines（T-116 聊天提问回合叙述清洁）', () => {
  it('剥离围栏外 TASK_RELAY_ASK / TASK_RELAY_OPTION 行，叙述其余原样保留', () => {
    const text = '好的，先确认一个关键偏好——\nTASK_RELAY_ASK: 深色主题用哪种蓝色基调？\nTASK_RELAY_OPTION: 深蓝\nTASK_RELAY_OPTION: 藏蓝';
    expect(stripAskMarkerLines(text)).toBe('好的，先确认一个关键偏好——');
  });

  it('围栏内标记行不剥离（与 parseMarkers 同围栏语义——假阳标记原样保留）', () => {
    const text = '示例：\n```\nTASK_RELAY_ASK: 围栏内假阳\nTASK_RELAY_OPTION: 甲\n```\n结尾';
    expect(stripAskMarkerLines(text)).toBe(text);
  });

  it('其他标记行（FILE/SPLIT/PROGRESS）不剥离——聊天通道仅 ASK/OPTION 入协议字段', () => {
    const text = '正文\nTASK_RELAY_FILE: /a.png\nCHAT_PROGRESS: 进展\nTASK_RELAY_ASK: 问？';
    expect(stripAskMarkerLines(text)).toBe('正文\nTASK_RELAY_FILE: /a.png\nCHAT_PROGRESS: 进展');
  });

  it('无标记行原文返回；行中（非行首）前缀不剥离', () => {
    expect(stripAskMarkerLines('纯对话文本')).toBe('纯对话文本');
    expect(stripAskMarkerLines('见 TASK_RELAY_ASK: 行中假阳')).toBe('见 TASK_RELAY_ASK: 行中假阳');
  });
});
