import type { SentFrame } from './runner.js';

/**
 * 聊天回合执行封装（需求沟通，独立于任务 runner）：
 * 只收集最终文本回传 chat_reply——不做标记行解析/产物上传/成果裁定/git 提交（纯对话通道）。
 * session_id 回传供 Hub 存会话，下一轮 resume 接续多轮上下文。
 */

export interface ChatAssignFrame {
  chat_id: number;
  message_id: number;
  prompt: string;
  workdir: string;
  session_id?: string;
  timeout_s?: number;
}

export interface ChatRunnerDeps {
  /** 执行器 query 注入点（测试替身；与 cli.ts makeQuery 同构） */
  query: (options: Record<string, unknown>) => AsyncGenerator<unknown>;
  /** SDK 权限模式名（调用方经 PERMISSION_MAP 映射机器级配置） */
  permissionMode?: string;
  /** 绕过权限旗标（bypass 模式） */
  allowDangerouslySkipPermissions?: boolean;
  /** 机器级 SDK 选项透传（并入 query options，与 runTask 同语义） */
  sdkOptions?: Record<string, unknown>;
}

export interface ChatConn {
  send: (frame: SentFrame) => void;
}

/** 空回复视为执行失败（对话通道空文本无意义，Hub 置 failed 供用户重发） */
const EMPTY_RESULT = 'empty_result';
const NO_RESULT = 'stream_ended_without_result';
/** 成功但无会话 id：chat_reply.session_id 为必填非空（Hub schema min(1)），空值会被整帧丢弃 */
const MISSING_SESSION_ID = 'missing_session_id';

export async function runChat(conn: ChatConn, frame: ChatAssignFrame, deps: ChatRunnerDeps): Promise<void> {
  const controller = new AbortController();
  let sessionId = frame.session_id ?? '';
  let settled = false;

  const fail = (reason: string, detail?: string): void => {
    if (settled) return;
    settled = true;
    conn.send({
      type: 'chat_fail',
      chat_id: frame.chat_id,
      message_id: frame.message_id,
      reason,
      ...(detail ? { detail } : {}),
    });
  };

  const timeoutMs = (frame.timeout_s ?? 0) * 1000;
  let timedOut = false;
  let timer: NodeJS.Timeout | null = null;
  if (timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
  }

  try {
    const stream = deps.query({
      prompt: frame.prompt,
      cwd: frame.workdir,
      resume: frame.session_id,
      permissionMode: deps.permissionMode ?? 'dontAsk',
      allowDangerouslySkipPermissions: deps.allowDangerouslySkipPermissions === true,
      // 纯对话只需最终文本：不订阅增量 partial 消息（少一半 NDJSON 行）
      includePartialMessages: false,
      abortController: controller,
      ...(deps.sdkOptions ?? {}),
    });
    let text = '';
    for await (const msg of stream) {
      const m = msg as Record<string, unknown>;
      if (m.type === 'system' && m.subtype === 'init') {
        sessionId = String(m.session_id ?? sessionId);
        continue;
      }
      if (m.type === 'assistant') {
        const message = m.message as { content?: Array<Record<string, unknown>> } | undefined;
        for (const block of message?.content ?? []) {
          if (block.type === 'text' && typeof block.text === 'string') text += block.text;
        }
        continue;
      }
      if (m.type === 'result') {
        if (m.subtype === 'success') {
          if (settled) return;
          const trimmed = text.trim();
          if (!trimmed) {
            fail('executor_error', EMPTY_RESULT);
            return;
          }
          // 无 session_id（流中始终无 system/init）→ chat_reply 会被 Hub schema 拒收（min(1)）
          // 整帧丢弃致回合卡死至懒过期；显式失败让 Hub 置 failed 供用户重发
          if (!sessionId) {
            fail('executor_error', MISSING_SESSION_ID);
            return;
          }
          settled = true;
          conn.send({
            type: 'chat_reply',
            chat_id: frame.chat_id,
            message_id: frame.message_id,
            session_id: sessionId,
            result: trimmed,
            cost_usd: typeof m.total_cost_usd === 'number' ? m.total_cost_usd : undefined,
            num_turns: typeof m.num_turns === 'number' ? m.num_turns : undefined,
          });
          return;
        }
        fail('executor_error', `result_${String(m.subtype ?? 'error')}`);
        return;
      }
    }
    // 流正常结束但无 result 消息（异常终止）
    fail(timedOut ? 'timeout' : 'executor_error', timedOut ? undefined : NO_RESULT);
  } catch (err) {
    if (timedOut || controller.signal.aborted) fail('timeout');
    else fail('executor_error', err instanceof Error ? err.message : String(err));
  } finally {
    if (timer) clearTimeout(timer);
  }
}