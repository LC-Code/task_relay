import { OPTION_MAX_LEN, OPTIONS_MAX, OPTIONS_MIN, SPLITS_MAX } from './constants.js';

/**
 * 标记行协议（PRD F4 / 参考平台 v8 借鉴）：
 * TASK_RELAY_ASK: <问题> / TASK_RELAY_OPTION: <选项> / TASK_RELAY_FILE: <路径> / TASK_RELAY_SPLIT: <标题> :: <描述>
 * 语义定案（v2.1）：状态迁移仅以"最终输出层"（parseMarkers）确认；流式层（MarkerStreamScanner）仅 UI 预警。
 */

export interface SplitSpec {
  title: string;
  description: string;
}

export interface MarkerSet {
  ask: string | null;
  options: string[];
  files: string[];
  splits: SplitSpec[];
}

export interface MarkerDelta {
  asks: string[];
  options: string[];
  files: string[];
  splits: SplitSpec[];
}

const P_ASK = 'TASK_RELAY_ASK: ';
const P_OPT = 'TASK_RELAY_OPTION: ';
const P_FILE = 'TASK_RELAY_FILE: ';
const P_SPLIT = 'TASK_RELAY_SPLIT: ';

interface Accumulator {
  ask: string | null;
  rawOptions: string[];
  rawFiles: string[];
  rawSplits: SplitSpec[];
}

function newAccumulator(): Accumulator {
  return { ask: null, rawOptions: [], rawFiles: [], rawSplits: [] };
}

/** 单行解析：仅行首前缀匹配；围栏内不调用本函数 */
function parseLine(line: string, acc: Accumulator): void {
  if (line.startsWith(P_ASK)) {
    const q = line.slice(P_ASK.length).trim();
    if (acc.ask === null && q.length > 0) acc.ask = q;
  } else if (line.startsWith(P_OPT)) {
    const o = line.slice(P_OPT.length).trim();
    if (o.length > 0) acc.rawOptions.push(o);
  } else if (line.startsWith(P_FILE)) {
    const f = line.slice(P_FILE.length).trim();
    if (f.length > 0) acc.rawFiles.push(f);
  } else if (line.startsWith(P_SPLIT)) {
    const rest = line.slice(P_SPLIT.length);
    const sep = rest.indexOf(' :: ');
    if (sep === -1) return; // 无分隔符忽略（防误解析）
    const title = rest.slice(0, sep).trim();
    const description = rest.slice(sep + ' :: '.length).trim();
    if (title.length > 0) acc.rawSplits.push({ title, description });
  }
}

function isFenceLine(line: string): boolean {
  return line.trimStart().startsWith('```');
}

function finalize(acc: Accumulator): MarkerSet {
  // 验收 G11 修复：先截断再去重（去重在截断后会产生重复按钮）
  const dedupOptions: string[] = [];
  for (const o of acc.rawOptions) {
    const t = o.slice(0, OPTION_MAX_LEN);
    if (!dedupOptions.includes(t)) dedupOptions.push(t);
  }
  const options = dedupOptions.slice(0, OPTIONS_MAX);
  const files: string[] = [];
  for (const f of acc.rawFiles) {
    if (!files.includes(f)) files.push(f);
  }
  return { ask: acc.ask, options: options.length < OPTIONS_MIN ? [] : options, files, splits: acc.rawSplits.slice(0, SPLITS_MAX) };
}

function finalizeDelta(acc: Accumulator): MarkerDelta {
  const f = finalize(acc);
  return { asks: f.ask === null ? [] : [f.ask], options: f.options, files: f.files, splits: f.splits };
}

/** 最终输出层解析：跳过围栏代码块（防假阳） */
export function parseMarkers(text: string): MarkerSet {
  const acc = newAccumulator();
  let inFence = false;
  for (const line of text.split('\n')) {
    if (isFenceLine(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    parseLine(line, acc);
  }
  return finalize(acc);
}

/**
 * 流式预警层：跨 chunk 尾块缓冲（标记被切断不丢）+ 围栏跟踪。
 * push() 返回本次新完成行的增量；pendingTail() 暴露挂起尾块；flush() 将尾块作为最终行处理。
 */
export class MarkerStreamScanner {
  private buf = '';
  private inFence = false;

  push(delta: string): MarkerDelta {
    this.buf += delta;
    const acc = newAccumulator();
    let nl = this.buf.indexOf('\n');
    while (nl !== -1) {
      const line = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 1);
      if (isFenceLine(line)) {
        this.inFence = !this.inFence;
      } else if (!this.inFence) {
        parseLine(line, acc);
      }
      nl = this.buf.indexOf('\n');
    }
    return finalizeDelta(acc);
  }

  pendingTail(): string {
    return this.buf;
  }

  flush(): MarkerDelta {
    const acc = newAccumulator();
    if (this.buf.length > 0) {
      const line = this.buf;
      this.buf = '';
      if (!isFenceLine(line) && !this.inFence) parseLine(line, acc);
    }
    return finalizeDelta(acc);
  }
}

export type Outcome =
  | { kind: 'ask'; question: string; options: string[] }
  | { kind: 'complete'; files: string[]; splits: SplitSpec[]; actions: Array<'followups' | 'complete'> }
  | { kind: 'plain' };

/**
 * 结局判定（顺序保证）：ASK 存在 → 转待确认而非完成（splits/files 丢弃）；
 * 否则有 SPLIT/FILE → complete 结局，actions 固定 followups 先于 complete（SPLIT 拆单不被终止守卫 409）。
 */
export function resolveOutcome(markers: MarkerSet): Outcome {
  if (markers.ask !== null) {
    return { kind: 'ask', question: markers.ask, options: markers.options };
  }
  if (markers.splits.length > 0 || markers.files.length > 0) {
    return { kind: 'complete', files: markers.files, splits: markers.splits, actions: ['followups', 'complete'] };
  }
  return { kind: 'plain' };
}