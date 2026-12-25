import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { SteerWiring } from './inject-bridge.js';

export interface CliExecOptions {
  prompt: string;
  cwd: string;
  resume?: string;
  allowDangerouslySkipPermissions?: boolean;
  includePartialMessages?: boolean;
  maxBudgetUsd?: number;
  /** CLI 原生 --settings 文件路径（取代 SDK 模式的物化间接层） */
  settingsPath?: string;
  /** 本地插件目录（--plugin-dir 逐个透传） */
  plugins?: string[];
  /** MCP 配置 JSON 文件路径（--mcp-config） */
  mcpConfigPath?: string;
  /**
   * deny 工具清单（--disallowedTools 逐个透传；聊天通道只读硬约束）。
   * CLI 旗标为 variadic：必须紧跟工具名且后接其他旗标（工具名不以 - 开头，
   * 故置于 extraArgs 之前不会被吞参）。
   */
  disallowedTools?: string[];
  /** 追加 CLI 参数原样透传 */
  extraArgs?: string[];
  abortController?: AbortController;
  /** 测试注入二进制路径 */
  binary?: string;
  /**
   * T-δ 执行中指令注入（任务通道专用）：存在即启用 --input-format=stream-json 双向 stdin——
   * 初始 prompt 与后续注入均以 NDJSON user 消息写入 stdin（CLI 按回合边界排队生效），
   * stdin 不提前关闭（终局由 runner 经 steer.onReady 的 end 收尾）。聊天通道不传（单向 text）。
   */
  steer?: SteerWiring;
}

/** 二进制解析：配置路径 → SDK 捆绑平台包原生二进制 → PATH 上的 claude */
export function resolveClaudeCli(configured?: string): string {
  // 显式配置优先（路径不存在时让 spawn ENOENT 显性报错，不静默回退）
  if (configured && configured.length > 0) return configured;
  try {
    const pkg = createRequire(import.meta.url).resolve('@anthropic-ai/claude-agent-sdk-linux-x64/package.json');
    const bin = join(dirname(pkg), 'claude');
    if (existsSync(bin)) return bin;
  } catch {
    /* 非 linux-x64 或包缺失 → 回退 PATH */
  }
  return 'claude';
}

/** stream-json 输入模式：用户消息 NDJSON 行（SDKUserMessage 同形：type=user + message） */
const userMessageLine = (content: string): string => `${JSON.stringify({ type: 'user', message: { role: 'user', content } })}\n`;

/**
 * 直接 CLI 执行器：spawn 原生 CLI（-p + stream-json NDJSON），逐行解析为 SDK 同形消息
 * （system/init、assistant、result），runner 循环零改动。绕开 SDK 控制通道（daemon 上下文
 * 子进程零输出秒死的未决根因层），且子进程 stdout/stderr 全可见（可诊断）。
 * T-δ：options.steer 存在 → --input-format=stream-json 双向 stdin（注入写入 + 回合边界生效）。
 */
export async function* cliQuery(options: CliExecOptions): AsyncGenerator<unknown> {
  const binary = options.binary ?? resolveClaudeCli();
  const streaming = options.steer !== undefined;
  // CLI 契约：-p + stream-json 必须搭配 --verbose
  const args = ['-p', '--output-format=stream-json', '--verbose'];
  if (streaming) args.push('--input-format=stream-json');
  if (options.includePartialMessages) args.push('--include-partial-messages');
  if (options.allowDangerouslySkipPermissions) args.push('--dangerously-skip-permissions');
  if (options.resume) args.push('--resume', options.resume);
  if (typeof options.maxBudgetUsd === 'number') args.push('--max-budget-usd', String(options.maxBudgetUsd));
  if (options.settingsPath) args.push('--settings', options.settingsPath);
  for (const p of options.plugins ?? []) args.push('--plugin-dir', p);
  if (options.mcpConfigPath) args.push('--mcp-config', options.mcpConfigPath);
  // variadic 旗标：置于 extraArgs 之前，工具名后的其他旗标（- 开头）自然终止收集
  if (options.disallowedTools && options.disallowedTools.length > 0) {
    args.push('--disallowedTools', ...options.disallowedTools);
  }
  if (options.extraArgs && options.extraArgs.length > 0) args.push(...options.extraArgs);

  const child = spawn(binary, args, { cwd: options.cwd, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (d: Buffer) => {
    stderr += String(d);
  });
  const onAbort = (): void => {
    child.kill('SIGTERM');
  };
  options.abortController?.signal.addEventListener('abort', onAbort, { once: true });

  let stdinEnded = false;
  // EPIPE 吞掉（CLI 先死时写入报错经流 error 事件冒泡；writeUserMessage 返回 false 由桥转持有）
  child.stdin.on('error', () => undefined);
  const endStdin = (): void => {
    if (stdinEnded || child.stdin.destroyed) return;
    stdinEnded = true;
    child.stdin.end();
  };
  const writeUserMessage = (content: string): boolean => {
    if (stdinEnded || child.stdin.destroyed || !child.stdin.writable) return false;
    child.stdin.write(userMessageLine(content));
    return true;
  };
  if (options.steer) {
    // 双向 stdin：初始 prompt 以 user 消息行写入、stdin 保持打开（后续注入随时写入，
    // CLI 按回合边界排队生效；终局由 runner 经 endInput 收尾 → 进程随 result 后退出）
    child.stdin.write(userMessageLine(options.prompt));
    options.steer.onReady(writeUserMessage, endStdin);
  } else {
    child.stdin.write(options.prompt);
    child.stdin.end();
  }

  const queue: unknown[] = [];
  let notify: (() => void) | null = null;
  let done = false;
  let sawResult = false;
  let exitCode: number | null = null;
  let buf = '';

  const push = (m: unknown): void => {
    queue.push(m);
    notify?.();
    notify = null;
  };
  const takeLine = (): void => {
    let idx: number;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line) as Record<string, unknown>;
        if (msg.type === 'result') sawResult = true;
        push(msg);
      } catch {
        /* 非 JSON 行忽略 */
      }
    }
  };

  const exited = new Promise<number | null>((resolve) => {
    child.stdout.on('data', (d: Buffer) => {
      buf += String(d);
      takeLine();
    });
    child.on('close', (code) => {
      if (buf.trim()) takeLine();
      done = true;
      exitCode = code;
      // T-δ：进程退出 → 卸载桥写入函数（后续 offer 转持有，下一轮 run 续传）+ 兜底关 stdin
      if (options.steer) {
        options.steer.onEnd();
        endStdin();
      }
      notify?.();
      notify = null;
      resolve(code);
    });
  });

  try {
    while (true) {
      if (queue.length > 0) {
        yield queue.shift();
        continue;
      }
      if (done) break;
      await new Promise<void>((r) => {
        notify = r;
      });
    }
    await exited;
  } finally {
    // 消费方提前 return（终局后 runner 退出循环）：finally 兜底收尾，不留孤儿进程
    if (options.steer) {
      options.steer.onEnd();
      endStdin();
    }
  }

  if (!sawResult) {
    throw new Error(`claude cli exited ${exitCode} without result: ${stderr.slice(-400)}`);
  }
}