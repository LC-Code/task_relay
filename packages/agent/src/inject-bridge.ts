/**
 * 任务注入桥（T-δ）：daemon 收 task_inject 帧 → offer()；runner 侧执行器 stdin 就绪后
 * attach() 冲刷积压写入（cli 后端 --input-format=stream-json 双向 stdin / sdk 后端
 * prompt 异步 iterable 推送）——写入即 ack injected（CLI 自身按回合边界排队生效，不打断
 * 当前 turn）；stdin 未就绪/写入失败 → 持有并 ack queued（下一轮 run attach 时续传）。
 *
 * 生命周期：daemon 级按 task_id 存续（assign 起至终态帧），跨 run 存活——question 退出
 * （waiting_confirm）期间到达的注入由桥持有，answer 接续 run 复用同桥冲刷。
 * 幂等：hub 断线重连对账重发（hello → queued 重投）按 message_id 去重——已写入项直接
 * 重报 ack injected、持有项重报 queued，重复投递无副作用。
 */

export interface InjectItem {
  messageId: number;
  content: string;
}

export type InjectAckFn = (item: InjectItem, state: 'queued' | 'injected' | 'dropped', reason?: string) => void;

/** 写入 CLI 会话的用户消息语境块（执行方据此辨识注入来源与生效语义） */
export function wrapInjectContent(content: string): string {
  return `【用户注入 · 来自伴随会话（本指令在回合边界生效，请纳入后续执行）】\n${content}`;
}

/** runner 侧经 query options 透传给执行器的转向接口（cli-executor / sdk 分支各自实现） */
export interface SteerWiring {
  /** stdin 就绪回调：write=写入一条用户消息（false=不可写）；end=收尾输入流（终局后关闭） */
  onReady: (write: (content: string) => boolean, end: () => void) => void;
  /** 执行器输入通道关闭（进程退出/流终止）→ 桥卸载写入函数（后续 offer 转持有） */
  onEnd: () => void;
}

export type InjectWriteFn = (content: string) => boolean;

export class TaskInjectBridge {
  private held = new Map<number, InjectItem>();
  private written = new Set<number>();
  private writeFn: InjectWriteFn | null = null;
  private endFn: (() => void) | null = null;
  private pendingWrites = 0;

  constructor(private readonly ack: InjectAckFn) {}

  /** 执行器 stdin 就绪（cli-executor spawn 后 / sdk iterable 建立）：登记写入函数并冲刷积压 */
  attach(write: InjectWriteFn, end: () => void): void {
    this.writeFn = write;
    this.endFn = end;
    for (const item of [...this.held.values()]) this.tryWrite(item);
  }

  /** 执行器输入通道关闭：卸载写入函数（后续 offer 持有；endFn 一并失效） */
  detach(): void {
    this.writeFn = null;
    this.endFn = null;
  }

  private tryWrite(item: InjectItem): void {
    if (this.writeFn === null) return;
    if (this.writeFn(wrapInjectContent(item.content))) {
      this.held.delete(item.messageId);
      this.written.add(item.messageId);
      this.pendingWrites += 1;
      this.ack(item, 'injected');
    }
    // 写入失败（stdin 关闭中/EPIPE）→ 留在 held（offer 侧已报 queued，下一轮 run 续传）
  }

  /** daemon task_inject 帧入口：幂等去重 + 即写或持有（持有/不可写 → ack queued） */
  offer(item: InjectItem): void {
    if (this.written.has(item.messageId)) {
      this.ack(item, 'injected'); // 重连对账重发：已写入直接重报（hub 幂等收敛）
      return;
    }
    if (this.held.has(item.messageId)) {
      this.ack(item, 'queued'); // 重复投递：仍持有重报 queued
      return;
    }
    this.held.set(item.messageId, item);
    if (this.writeFn !== null) this.tryWrite(item);
    else this.ack(item, 'queued');
  }

  /**
   * runner 回合边界判定：取走自上一 result 以来的写入计数。>0 = 注入已写入、执行器将开
   * 下一回合——本 result 非终局（跳过终态判定继续消费）；0 = 可定终态。
   */
  takePendingWrites(): number {
    const n = this.pendingWrites;
    this.pendingWrites = 0;
    return n;
  }

  /** runner 定终态收尾：关闭执行器输入流（cli=stdin.end / sdk=iterable 结束） */
  endInput(): void {
    this.endFn?.();
  }

  /** 尚有持有项（waiting_confirm 期间到达、待下一轮 run 续传） */
  hasHeld(): boolean {
    return this.held.size > 0;
  }
}

/** sdk 后端 steering 消息形状（SDK 契约 SDKUserMessage 的注入所需子集：type=user +
 *  MessageParam + parent_tool_use_id） */
export interface SteerMsg {
  type: 'user';
  message: { role: 'user'; content: string };
  parent_tool_use_id: null;
}

/**
 * sdk 后端 steering prompt（T-δ）：推送式异步 iterable——SDK 契约
 * `prompt: AsyncIterable<SDKUserMessage>`，每次 yield 一条 user 消息即开一个新回合，
 * 与 CLI 双向 stdin「每行一回合」语义同形。cli.ts makeQuery 的 sdk 分支接线：
 * 初始 prompt 先入队，注入经 write 推队（桥 writeFn 对接，false=已收尾），end 收尾
 * 输入流（桥 endInput → 迭代器 done，终局后 CLI 随 result 退出）。
 */
export function buildSteerStream(prompt: string): {
  stream: AsyncIterable<SteerMsg>;
  write: InjectWriteFn;
  end: () => void;
} {
  const queue: SteerMsg[] = [];
  let ended = false;
  let wake: (() => void) | null = null;
  const kick = (): void => {
    const w = wake;
    wake = null;
    w?.();
  };
  const stream = {
    [Symbol.asyncIterator]: () => ({
      next: async (): Promise<IteratorResult<SteerMsg>> => {
        while (queue.length === 0 && !ended) {
          await new Promise<void>((r) => {
            wake = r;
          });
        }
        const value = queue.shift();
        if (value !== undefined) return { value, done: false as const };
        return { value: undefined, done: true as const };
      },
    }),
  };
  queue.push({ type: 'user', message: { role: 'user', content: prompt }, parent_tool_use_id: null });
  return {
    stream,
    write: (content) => {
      if (ended) return false;
      queue.push({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null });
      kick();
      return true;
    },
    end: () => {
      ended = true;
      kick();
    },
  };
}

/** daemon 侧 task_inject 帧处理（cli.ts 接线调用点抽出为可测单元）：
 *  活动任务（在跑/等待 answer）→ 桥 offer（写入或持有，桥内 ack）；无活动状态 → ack dropped。 */
export function handleTaskInjectFrame(
  frame: { task_id: string; message_id: number; content: string },
  deps: {
    getBridge: (taskId: string) => TaskInjectBridge | undefined;
    /** waiting_confirm 等任务存活但无执行器的场景：懒建桥持有（answer 接续 run 冲刷） */
    isTaskActive: (taskId: string) => boolean;
    createBridge: (taskId: string) => TaskInjectBridge;
    ackDropped: (taskId: string, item: InjectItem, reason: string) => void;
  },
): void {
  const taskId = String(frame.task_id);
  const item: InjectItem = { messageId: Number(frame.message_id), content: String(frame.content) };
  const existing = deps.getBridge(taskId);
  if (existing) {
    existing.offer(item);
    return;
  }
  if (deps.isTaskActive(taskId)) {
    deps.createBridge(taskId).offer(item);
    return;
  }
  deps.ackDropped(taskId, item, 'no active run for task');
}
