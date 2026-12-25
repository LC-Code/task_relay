/**
 * 第三方独立验收测试——标记行解析（PRD F4 / client-connection §5-6）。
 *
 * 角度与既有 markers.test.ts 不同：聚焦边界与对抗输入——
 * 多 ASK 首生效、行中（非行首）标记、CRLF、嵌套/未闭合围栏、缩进围栏、
 * ' :: ' 多分隔符、空 title、截断在去重之后产生的重复项、流式层空 delta/多次
 * flush/围栏跨 chunk/每 push 独立累加器语义、resolveOutcome 优先级全组合。
 * 所有断言均"钉住"当前实现行为；行为与文档冲突处在本文件注释与验收报告中标注。
 */
import { describe, expect, it } from 'vitest';
import {
  MarkerStreamScanner,
  OPTION_MAX_LEN,
  SPLITS_MAX,
  parseMarkers,
  resolveOutcome,
} from '../../src/index.js';

describe('parseMarkers：ASK 语义', () => {
  it('多个 ASK：首个生效，后续忽略', () => {
    const m = parseMarkers('TASK_RELAY_ASK: 第一个\n中间\nTASK_RELAY_ASK: 第二个\n');
    expect(m.ask).toBe('第一个');
  });

  it('空 ASK（冒号后无内容）不生效；其后首个非空 ASK 生效（钉住当前行为）', () => {
    const m = parseMarkers('TASK_RELAY_ASK:   \nTASK_RELAY_ASK: 真提问\n');
    expect(m.ask).toBe('真提问');
  });

  it('ASK 前缀不完整（无尾随空格 "TASK_RELAY_ASK:"）→ 整行不匹配；options 独立于 ask 返回（钉住解耦语义）', () => {
    const m = parseMarkers('TASK_RELAY_ASK:\nTASK_RELAY_OPTION: a\nTASK_RELAY_OPTION: b\n');
    expect(m.ask).toBeNull(); // 'TASK_RELAY_ASK:' 不以 'TASK_RELAY_ASK: '（含空格）开头
    expect(m.options).toEqual(['a', 'b']); // options 不与 ask 耦合，由 resolveOutcome 决定语义
  });

  it('ASK 冒号后全空白 → 不生效', () => {
    const m = parseMarkers('TASK_RELAY_ASK:   \n');
    expect(m.ask).toBeNull();
  });

  it('ASK 内容首尾空白被裁剪', () => {
    const m = parseMarkers('TASK_RELAY_ASK:   问题内容   \n');
    expect(m.ask).toBe('问题内容');
  });
});

describe('parseMarkers：行首约束与假阳防护', () => {
  it('行中出现的标记（非行首）一律忽略——四种前缀全测', () => {
    const text = [
      'blah TASK_RELAY_ASK: q',
      'xTASK_RELAY_OPTION: o1',
      ' TASK_RELAY_OPTION: o2', // 行首有空格也不匹配（startsWith 严格）
      'y TASK_RELAY_FILE: /f.png',
      'z TASK_RELAY_SPLIT: t :: d',
    ].join('\n');
    expect(parseMarkers(text)).toEqual({ ask: null, options: [], files: [], splits: [], progress: [] });
  });

  it('前缀大小写敏感：task_relay_ask 小写不解析', () => {
    const m = parseMarkers('task_relay_ask: q\nTASK_RELAY_File: /f\n');
    expect(m.ask).toBeNull();
    expect(m.files).toEqual([]);
  });

  it('空文本与仅空白文本 → 空集合', () => {
    expect(parseMarkers('')).toEqual({ ask: null, options: [], files: [], splits: [], progress: [] });
    expect(parseMarkers('\n\n  \n')).toEqual({ ask: null, options: [], files: [], splits: [], progress: [] });
  });

  it('无尾换行的单行标记仍可解析', () => {
    const m = parseMarkers('TASK_RELAY_FILE: /x.png');
    expect(m.files).toEqual(['/x.png']);
  });
});

describe('parseMarkers：CRLF 换行', () => {
  it('CRLF 行尾不影响解析（\\r 被 trim 吸收）', () => {
    const text = 'TASK_RELAY_ASK: 问题\r\nTASK_RELAY_OPTION: 甲\r\nTASK_RELAY_OPTION: 乙\r\nTASK_RELAY_FILE: /a.png\r\nTASK_RELAY_SPLIT: 题 :: 述\r\n';
    const m = parseMarkers(text);
    expect(m.ask).toBe('问题');
    expect(m.options).toEqual(['甲', '乙']);
    expect(m.files).toEqual(['/a.png']);
    expect(m.splits).toEqual([{ title: '题', description: '述' }]);
  });

  it('CRLF 围栏切换正常', () => {
    const text = '```\r\nTASK_RELAY_ASK: 假\r\n```\r\nTASK_RELAY_ASK: 真\r\n';
    expect(parseMarkers(text).ask).toBe('真');
  });
});

describe('parseMarkers：围栏边界（嵌套/未闭合/变体）', () => {
  it('未闭合围栏：开启后的标记全部忽略（保守）', () => {
    const m = parseMarkers('```\nTASK_RELAY_ASK: q\nTASK_RELAY_FILE: /f\n正文继续');
    expect(m.ask).toBeNull();
    expect(m.files).toEqual([]);
  });

  it('围栏先关后开：只有围栏外的标记生效', () => {
    const m = parseMarkers('```\nTASK_RELAY_FILE: /fake1\n```\nTASK_RELAY_FILE: /real\n```\nTASK_RELAY_FILE: /fake2\n```\n');
    expect(m.files).toEqual(['/real']);
  });

  it('连续三个围栏线（奇数次切换）：其后的标记处于"围栏内"被忽略（钉住 toggle 语义，非嵌套计数）', () => {
    const m = parseMarkers('```\n```\n```\nTASK_RELAY_ASK: q\n');
    expect(m.ask).toBeNull();
  });

  it('缩进围栏线（前导空格）也触发切换（钉住 trimStart 语义）', () => {
    const m = parseMarkers('   ```\nTASK_RELAY_ASK: q\n   ```\nTASK_RELAY_ASK: q2\n');
    expect(m.ask).toBe('q2'); // 第一段被"缩进围栏"屏蔽，第三段恢复
  });

  it('四反引号围栏：``` 前缀即切换（钉住；Markdown 语义下 4 反引号需 4 反引号闭合——差异记录在报告）', () => {
    const m = parseMarkers('````\nTASK_RELAY_ASK: q\n````\nTASK_RELAY_ASK: q2\n');
    expect(m.ask).toBe('q2');
  });

  it('围栏行内不解析标记，围栏线本身带语言标签正常', () => {
    const m = parseMarkers('```js\nTASK_RELAY_FILE: /in.js\n``` \nTASK_RELAY_FILE: /out.js\n');
    expect(m.files).toEqual(['/out.js']);
  });
});

describe('parseMarkers：OPTION 边界', () => {
  it('恰好 2 条 → 保留；恰好 8 条 → 保留；9 条 → 取前 8（保序）', () => {
    const mk = (n: number) => {
      const lines = ['TASK_RELAY_ASK: q'];
      for (let i = 0; i < n; i++) lines.push(`TASK_RELAY_OPTION: o${i}`);
      return parseMarkers(lines.join('\n'));
    };
    expect(mk(2).options).toEqual(['o0', 'o1']);
    expect(mk(8).options).toHaveLength(8);
    const nine = mk(9);
    expect(nine.options).toHaveLength(8);
    expect(nine.options[7]).toBe('o7'); // 前 8 条，非乱序
  });

  it('去重后剩 1 条 → options=[]（2-8 规则在去重之后生效）', () => {
    const m = parseMarkers('TASK_RELAY_ASK: q\nTASK_RELAY_OPTION: a\nTASK_RELAY_OPTION: a\n');
    expect(m.options).toEqual([]);
    expect(m.ask).toBe('q'); // ask 不受影响
  });

  it('去重保序：a,b,a,c → a,b,c', () => {
    const m = parseMarkers(
      ['TASK_RELAY_ASK: q', 'TASK_RELAY_OPTION: a', 'TASK_RELAY_OPTION: b', 'TASK_RELAY_OPTION: a', 'TASK_RELAY_OPTION: c'].join('\n'),
    );
    expect(m.options).toEqual(['a', 'b', 'c']);
  });

  it('恰好 300 字选项全保留；301 字截断为 300', () => {
    const exact = 'e'.repeat(OPTION_MAX_LEN);
    const over = 'o'.repeat(OPTION_MAX_LEN + 1);
    const m = parseMarkers(`TASK_RELAY_ASK: q\nTASK_RELAY_OPTION: ${exact}\nTASK_RELAY_OPTION: ${over}\n`);
    expect(m.options[0]).toHaveLength(OPTION_MAX_LEN);
    expect(m.options[1]).toHaveLength(OPTION_MAX_LEN);
  });

  it('验收 G11 修复后语义：先截断再去重 → 重复项不再产生；去重后不足 2 个不同选项按 min-2 规则视为无选项', () => {
    const prefix = 'x'.repeat(OPTION_MAX_LEN);
    const m = parseMarkers(`TASK_RELAY_ASK: q\nTASK_RELAY_OPTION: ${prefix}A\nTASK_RELAY_OPTION: ${prefix}B\n`);
    // 旧实现钉住 [prefix, prefix]（重复按钮）；修复后截断→去重=1 项 → min-2 规则 → []
    expect(m.options).toEqual([]);
    const m2 = parseMarkers(
      `TASK_RELAY_ASK: q\nTASK_RELAY_OPTION: ${prefix}A\nTASK_RELAY_OPTION: ${prefix}B\nTASK_RELAY_OPTION: cc\nTASK_RELAY_OPTION: dd\n`,
    );
    expect(m2.options).toEqual([prefix, 'cc', 'dd']); // 去重生效且保留其余选项
  });

  it('纯空白选项行被忽略（不占名额）', () => {
    const m = parseMarkers('TASK_RELAY_ASK: q\nTASK_RELAY_OPTION:    \nTASK_RELAY_OPTION: a\nTASK_RELAY_OPTION: b\n');
    expect(m.options).toEqual(['a', 'b']);
  });
});

describe('parseMarkers：FILE 与 SPLIT 边界', () => {
  it('FILE 路径含内部空格保留；仅首尾裁剪', () => {
    const m = parseMarkers('TASK_RELAY_FILE:   /home/lc/my dir/a.png   \n');
    expect(m.files).toEqual(['/home/lc/my dir/a.png']);
  });

  it('FILE 去重保序（交错重复）；空 FILE 行忽略', () => {
    const m = parseMarkers(
      ['TASK_RELAY_FILE: /b', 'TASK_RELAY_FILE:', 'TASK_RELAY_FILE: /a', 'TASK_RELAY_FILE: /b', 'TASK_RELAY_FILE: /a'].join('\n'),
    );
    expect(m.files).toEqual(['/b', '/a']);
  });

  it('SPLIT 描述含 " :: " → 以首个分隔符切分，其余归描述', () => {
    const m = parseMarkers('TASK_RELAY_SPLIT: 标题 :: 描述甲 :: 描述乙\n');
    expect(m.splits).toEqual([{ title: '标题', description: '描述甲 :: 描述乙' }]);
  });

  it('SPLIT 无 " :: "（含紧凑 "t::d"）→ 整行忽略', () => {
    const m = parseMarkers('TASK_RELAY_SPLIT: 无分隔\nTASK_RELAY_SPLIT: t::d\n');
    expect(m.splits).toEqual([]);
  });

  it('SPLIT 空 title（" :: d"）→ 忽略；空 description（"t :: "）→ 接受且 description=""（钉住）', () => {
    const m = parseMarkers('TASK_RELAY_SPLIT:  :: d\nTASK_RELAY_SPLIT: t :: \n');
    expect(m.splits).toEqual([{ title: 't', description: '' }]);
  });

  it('SPLIT 不去重（文档"去重键"未明确覆盖 splits；记录报告为信息项）', () => {
    const m = parseMarkers('TASK_RELAY_SPLIT: t :: d\nTASK_RELAY_SPLIT: t :: d\n');
    expect(m.splits).toHaveLength(2);
  });

  it('SPLIT 超 8 条取前 8；第 9 条被丢弃', () => {
    const lines = [];
    for (let i = 0; i < 9; i++) lines.push(`TASK_RELAY_SPLIT: t${i} :: d${i}`);
    const m = parseMarkers(lines.join('\n'));
    expect(m.splits).toHaveLength(SPLITS_MAX);
    expect(m.splits.map((s) => s.title)).toEqual(['t0', 't1', 't2', 't3', 't4', 't5', 't6', 't7']);
  });

  it('SPLIT title/description 无长度上限（解析层不裁剪；DTO 层才限——记录报告）', () => {
    const long = 'L'.repeat(10_000);
    const m = parseMarkers(`TASK_RELAY_SPLIT: ${long} :: ${long}\n`);
    expect(m.splits[0].title).toHaveLength(10_000);
  });
});

describe('MarkerStreamScanner：增量语义与尾块', () => {
  it('空 delta：push("") 返回空增量且不抛', () => {
    const sc = new MarkerStreamScanner();
    expect(sc.push('')).toEqual({ asks: [], options: [], files: [], splits: [], progress: [] });
    expect(sc.pendingTail()).toBe('');
  });

  it('多次 flush：首次吐尾块并清空，再次 flush 为空；pendingTail 恒为空', () => {
    const sc = new MarkerStreamScanner();
    sc.push('前文\nTASK_RELAY_FILE: /x.png');
    expect(sc.pendingTail()).toBe('TASK_RELAY_FILE: /x.png');
    expect(sc.flush().files).toEqual(['/x.png']);
    expect(sc.flush()).toEqual({ asks: [], options: [], files: [], splits: [], progress: [] });
    expect(sc.pendingTail()).toBe('');
  });

  it('flush 后继续 push 新内容：完整行随 \\n 在 push 吐出，flush 只处理挂起尾块', () => {
    const sc = new MarkerStreamScanner();
    sc.push('TASK_RELAY_FILE: /1\n');
    sc.push('TASK_RELAY_FILE: /2');
    expect(sc.flush().files).toEqual(['/2']); // 尾块经 flush 吐出
    const d3 = sc.push('\nTASK_RELAY_FILE: /3\n');
    expect(d3.files).toEqual(['/3']); // 完整行在 push 内处理
    expect(sc.flush().files).toEqual([]); // 此后无挂起尾块
  });

  it('围栏内 flush：尾块不解析（围栏状态跨 push/flush 保持）', () => {
    const sc = new MarkerStreamScanner();
    sc.push('```\nTASK_RELAY_ASK: q');
    expect(sc.flush().asks).toEqual([]);
  });

  it('围栏线被 chunk 切断后仍正确识别为围栏（其内标记被抑制）', () => {
    const sc = new MarkerStreamScanner();
    expect(sc.push('``')).toEqual({ asks: [], options: [], files: [], splits: [], progress: [] });
    const d = sc.push('`\nTASK_RELAY_ASK: inside\n'); // 完整行 '```' → 围栏开启
    expect(d.asks).toEqual([]); // 围栏内标记不预警
  });

  it('近似围栏线（两反引号 "``"）不是围栏：其后标记正常预警', () => {
    const sc = new MarkerStreamScanner();
    const d = sc.push('``\nTASK_RELAY_ASK: x\n');
    expect(d.asks).toEqual(['x']);
  });

  it('标记前缀被任意切断（TASK/_RELAY_FILE/: /p）不丢标记', () => {
    const sc = new MarkerStreamScanner();
    sc.push('TASK');
    sc.push('_RELAY_FILE');
    const d = sc.push(': /p.png\n');
    expect(d.files).toEqual(['/p.png']);
  });

  it('流式 CRLF：\\r 被吸收，行内容正确', () => {
    const sc = new MarkerStreamScanner();
    const d = sc.push('TASK_RELAY_ASK: 问题\r\n');
    expect(d.asks).toEqual(['问题']);
  });

  it('每个 push 独立累加器：跨 push 的 OPTION 不合并计数（min-2 按 push 内计）——钉住流式预警层语义', () => {
    const sc = new MarkerStreamScanner();
    const d1 = sc.push('TASK_RELAY_ASK: q\nTASK_RELAY_OPTION: a\n');
    expect(d1.asks).toEqual(['q']);
    expect(d1.options).toEqual([]); // push 内仅 1 条 → 归零
    const d2 = sc.push('TASK_RELAY_OPTION: b\n');
    expect(d2.asks).toEqual([]); // 增量只报新完成行
    expect(d2.options).toEqual([]); // push 内仅 1 条
    // 最终层合并视角：parseMarkers 全文会得到 [a,b]
    expect(parseMarkers('TASK_RELAY_ASK: q\nTASK_RELAY_OPTION: a\nTASK_RELAY_OPTION: b\n').options).toEqual(['a', 'b']);
  });

  it('跨 push 重复标记在各自 delta 中重复出现（去重属最终层；流式仅预警）——钉住', () => {
    const sc = new MarkerStreamScanner();
    const d1 = sc.push('TASK_RELAY_FILE: /same.png\n');
    const d2 = sc.push('TASK_RELAY_FILE: /same.png\n');
    expect(d1.files).toEqual(['/same.png']);
    expect(d2.files).toEqual(['/same.png']);
  });

  it('仅换行/空行 push：返回空增量', () => {
    const sc = new MarkerStreamScanner();
    expect(sc.push('\n\n')).toEqual({ asks: [], options: [], files: [], splits: [], progress: [] });
  });

  it('flush 尾块含行中假标记（无换行前缀文本）不解析', () => {
    const sc = new MarkerStreamScanner();
    sc.push('见 TASK_RELAY_ASK: 假阳');
    expect(sc.flush().asks).toEqual([]);
  });
});

describe('resolveOutcome：结局判定与顺序保证', () => {
  it('ASK 优先：同时含 SPLIT/FILE 时仍为 ask 结局（转待确认，不发 complete）', () => {
    const m = parseMarkers('TASK_RELAY_ASK: q\nTASK_RELAY_OPTION: a\nTASK_RELAY_OPTION: b\nTASK_RELAY_SPLIT: t :: d\nTASK_RELAY_FILE: /f');
    const o = resolveOutcome(m);
    expect(o.kind).toBe('ask');
    if (o.kind === 'ask') {
      expect(o.question).toBe('q');
      expect(o.options).toEqual(['a', 'b']);
    }
  });

  it('ASK 存在但 options 不足 2 → ask 结局携带空 options（自由答复路径）', () => {
    const o = resolveOutcome(parseMarkers('TASK_RELAY_ASK: q\nTASK_RELAY_OPTION: 只有一项'));
    expect(o.kind).toBe('ask');
    if (o.kind === 'ask') expect(o.options).toEqual([]);
  });

  it('仅 SPLIT → complete 结局，actions=followups→complete，files 空', () => {
    const o = resolveOutcome(parseMarkers('TASK_RELAY_SPLIT: t :: d'));
    expect(o.kind).toBe('complete');
    if (o.kind === 'complete') {
      expect(o.actions).toEqual(['followups', 'complete']);
      expect(o.files).toEqual([]);
      expect(o.splits).toHaveLength(1);
    }
  });

  it('仅 FILE → complete 结局（followups 空列表仍前置，由调用方跳过）', () => {
    const o = resolveOutcome(parseMarkers('TASK_RELAY_FILE: /f.png'));
    expect(o.kind).toBe('complete');
    if (o.kind === 'complete') expect(o.actions).toEqual(['followups', 'complete']);
  });

  it('无标记 → plain；空集合 → plain', () => {
    expect(resolveOutcome(parseMarkers('纯正文')).kind).toBe('plain');
    expect(resolveOutcome(parseMarkers('')).kind).toBe('plain');
  });

  it('结局判定不改变原 MarkerSet（不可变）', () => {
    const m = parseMarkers('TASK_RELAY_ASK: q\nTASK_RELAY_FILE: /f');
    const snapshot = JSON.parse(JSON.stringify(m));
    resolveOutcome(m);
    expect(JSON.parse(JSON.stringify(m))).toEqual(snapshot);
  });
});

/* ---------- CHAT_PROGRESS 伴随会话进度标记行（T-γ 修订，经需求方批准；与实现同步钉住） ---------- */

describe('parseMarkers：CHAT_PROGRESS 边界与对抗（T-γ）', () => {
  it('行首严格匹配：行中/前导空格/小写变体不解析', () => {
    const text = [
      '说明文字 CHAT_PROGRESS: 行中假阳',
      ' CHAT_PROGRESS: 前导空格',
      'chat_progress: 小写变体',
      'CHAT_PROGRESS: 真进度',
    ].join('\n');
    expect(parseMarkers(text).progress).toEqual(['真进度']);
  });

  it('围栏内忽略；未闭合围栏保守忽略；空内容（全空白）不生效', () => {
    expect(parseMarkers('```\nCHAT_PROGRESS: 围栏内\n```\nCHAT_PROGRESS: 围栏外').progress).toEqual(['围栏外']);
    expect(parseMarkers('```\nCHAT_PROGRESS: 未闭合').progress).toEqual([]);
    expect(parseMarkers('CHAT_PROGRESS:   \nCHAT_PROGRESS: 有效').progress).toEqual(['有效']);
  });

  it('去重保序（同内容只收一次）；CRLF \r 被 trim 吸收', () => {
    const text = 'CHAT_PROGRESS: 甲\r\nCHAT_PROGRESS: 甲\r\nCHAT_PROGRESS: 乙\r\n';
    expect(parseMarkers(text).progress).toEqual(['甲', '乙']);
  });

  it('截断至 300 后去重（截断后等价内容不再重复）', () => {
    const p300 = 'p'.repeat(300);
    expect(parseMarkers(`CHAT_PROGRESS: ${p300}X\nCHAT_PROGRESS: ${p300}Y`).progress).toEqual([p300]);
  });

  it('上限 30 条：超限保序取前 30（第 31 条丢弃）', () => {
    const lines = [];
    for (let i = 0; i < 35; i += 1) lines.push(`CHAT_PROGRESS: 进度${i}`);
    const m = parseMarkers(lines.join('\n'));
    expect(m.progress).toHaveLength(30);
    expect(m.progress[29]).toBe('进度29');
  });

  it('progress 不影响 resolveOutcome：纯进度仍 plain 结局', () => {
    expect(resolveOutcome(parseMarkers('CHAT_PROGRESS: 纯进度')).kind).toBe('plain');
  });

  it('流式层 progress 增量：push 内完整行即吐；围栏状态跨 push 保持', () => {
    const sc = new MarkerStreamScanner();
    expect(sc.push('CHAT_PROGRESS: 流式进度\n').progress).toEqual(['流式进度']);
    sc.push('```\n');
    expect(sc.push('CHAT_PROGRESS: 围栏内\n').progress).toEqual([]);
  });
});
