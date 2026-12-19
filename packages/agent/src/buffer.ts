/**
 * 断线缓冲与退避/判死（client-connection §1.3-1.5）。
 * 缓冲含终态：断线期间完成的 complete/fail 不丢，重连后 flush。
 */

export function backoffBase(attempt: number): number {
  return Math.min(60_000, 1000 * 2 ** attempt);
}

export class PongTracker {
  private missed = 0;

  notePingSent(): void {
    this.missed += 1;
  }

  notePong(): void {
    this.missed = 0;
  }

  /** 连续 3 周期无 pong → 判死（半开连接防护） */
  dead(): boolean {
    return this.missed >= 3;
  }
}

export interface BufferedEvent {
  seq: number;
  type: string;
  payload: Record<string, unknown>;
}

export interface BufferedTerminal {
  type: 'complete' | 'fail';
  [key: string]: unknown;
}

export class EventBuffer {
  private events = new Map<string, BufferedEvent[]>();
  private terminals = new Map<string, BufferedTerminal>();
  private gaps = new Map<string, number>();

  constructor(private max: number) {}

  append(taskId: string, seq: number, type: string, payload: Record<string, unknown>): void {
    const list = this.events.get(taskId) ?? [];
    if (list.some((e) => e.seq === seq)) return; // 幂等去重
    if (list.length >= this.max) {
      list.shift();
      this.gaps.set(taskId, (this.gaps.get(taskId) ?? 0) + 1);
    }
    list.push({ seq, type, payload });
    this.events.set(taskId, list);
  }

  /** 有序 drain（按 seq）；含 gap 标记（若有溢出）；drain 后清空 */
  drain(taskId: string): Array<BufferedEvent & { type: string }> {
    const list = this.events.get(taskId) ?? [];
    this.events.delete(taskId);
    const out: BufferedEvent[] = [...list].sort((a, b) => a.seq - b.seq);
    const gaps = this.gaps.get(taskId) ?? 0;
    this.gaps.delete(taskId);
    const result: BufferedEvent[] = gaps > 0 ? [{ seq: -1, type: 'gap', payload: { dropped: gaps } }, ...out] : out;
    return result;
  }

  appendTerminal(taskId: string, terminal: BufferedTerminal): void {
    this.terminals.set(taskId, terminal);
  }

  hasTerminal(taskId: string): boolean {
    return this.terminals.has(taskId);
  }

  takeTerminal(taskId: string): BufferedTerminal | null {
    const t = this.terminals.get(taskId) ?? null;
    this.terminals.delete(taskId);
    return t;
  }

  /** 重连对账用：本地仍在执行的任务 id */
  runningTaskIds(): string[] {
    return [...this.events.keys()];
  }

  /** 缓冲中有终态待 flush 的任务 id */
  terminalTaskIds(): string[] {
    return [...this.terminals.keys()];
  }
}