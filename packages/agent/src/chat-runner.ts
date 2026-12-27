import {
  CHAT_TOOL_ACTIVITY_MIN_INTERVAL_MS,
  DEFAULT_IDLE_TIMEOUT_S,
  WALL_CLOCK_FALLBACK_S,
  extractToolTarget,
  parseMarkers,
  type ChatImageAttachment,
} from '@taskrelay/shared';
import type { SentFrame } from './runner.js';

/**
 * 聊天回合执行封装（需求沟通，独立于任务 runner）：
 * 只收集最终文本回传 chat_reply——不做产物上传/成果裁定/git 提交（纯对话通道）。
 * T-116 待确认提问：回合末 parseMarkers 解析 TASK_RELAY_ASK/OPTION 标记——ask 存在时随
 * chat_reply 携 question/options 字段上行（Hub 落库 kind=question 行渲染提问气泡；标记行原文
 * 仍在 result 中，Hub 落叙述行前经 stripAskMarkerLines 清洁）；其余标记（FILE/SPLIT）不解析。
 * session_id 回传供 Hub 存会话，下一轮 resume 接续多轮上下文。
 * 图片附件（chat_assign.images）：下载到仓库外临时目录、本地路径烘入 prompt 供 Read 查看
 * （Read 在只读白名单内，T-54 只读硬约束与并发安全不受影响）；回合结束清理临时文件。
 */

export interface ChatAssignFrame {
  chat_id: number;
  message_id: number;
  prompt: string;
  workdir: string;
  session_id?: string;
  timeout_s?: number;
  /** 用户随消息上传的图片元数据（≤3；hub 不内联 base64——按 id 经 GET /api/agent/uploads/:id 下载） */
  images?: ChatImageAttachment[];
}

/**
 * 聊天只读硬约束工具清单（T-54 方案 A）：聊天线程与任务线程解耦后不再取 workdir 文件锁，
 * 「不改仓库」由执行层强制而非 prompt 口头承诺——写类/委派类工具从模型上下文移除
 * （SDK `disallowedTools` 语义：即便权限模式允许也不可用，故 bypass 下同样生效；
 * CLI 后端拼 `--disallowedTools`）。读类工具（Read/Grep/Glob）保留：聊天仍可阅读项目代码
 * 辅助需求判断。残余：机器级 MCP 工具名不受本清单约束（docs/client-connection.md §1.8）。
 */
export const CHAT_DISALLOWED_TOOLS: readonly string[] = [
  'Bash',
  'PowerShell',
  'Edit',
  'Write',
  'NotebookEdit',
  // 委派类：子代理/工作流内部可再取写类工具，绕过主会话 deny → 一并禁
  'Agent',
  'Workflow',
];

export interface ChatRunnerDeps {
  /** 执行器 query 注入点（测试替身；与 cli.ts makeQuery 同构） */
  query: (options: Record<string, unknown>) => AsyncGenerator<unknown>;
  /** SDK 权限模式名（调用方经 PERMISSION_MAP 映射机器级配置） */
  permissionMode?: string;
  /** 绕过权限旗标（bypass 模式） */
  allowDangerouslySkipPermissions?: boolean;
  /** 机器级 SDK 选项透传（并入 query options，与 runTask 同语义） */
  sdkOptions?: Record<string, unknown>;
  /** 只读硬约束 deny 清单（聊天通道注入 CHAT_DISALLOWED_TOOLS；任务通道不传） */
  disallowedTools?: readonly string[];
  /** 活性熔断阈值（秒，T-102 双轨超时；agent config idle_timeout_s）：距最近一条 SDK 消息
   *  持续静默超该时长 → abort + chat_fail{timeout, 活性熔断 detail}；缺省 DEFAULT_IDLE_TIMEOUT_S */
  idleTimeoutS?: number;
  /** 工具活动帧最小发送间隔（毫秒，测试缝；缺省 = shared CHAT_TOOL_ACTIVITY_MIN_INTERVAL_MS） */
  activityIntervalMs?: number;
  /** 本回合已被人类中断（T-137 chat_cancel 帧 → cli.ts cancelledChats 登记 + abort）：
   *  为 true 时回合终止路径不发 chat_fail{timeout} 而回 chat_cancelled（携已收集 partial 原文
   *  与 session_id）；起跑前即取消（cancel 帧早于 makeQuery 登记到达）同样立即回执 */
  isCancelled?: () => boolean;
}

/**
 * chat_assign 派发依赖（cli.ts 接线注入）：门禁 + 在跑登记 + query 工厂。
 * handleChatAssign 从 cli.ts 抽出为本模块可测单元——「任务持锁时聊天仍执行」
 * 与「deny 清单注入」在此断言（cli.ts 在覆盖率排除清单，接线不可测）。
 */
export interface ChatImageDownloadInput {
  chatId: number;
  messageId: number;
  images: readonly ChatImageAttachment[];
}
export type ChatImageDownloadResult = { ok: true; paths: string[] } | { ok: false; code: string };

export interface ChatAssignHandlerDeps {
  /** 升级 drain 门禁（§10）：待升级期间聊天回 busy（唯一合法 busy 来源） */
  isDraining: () => boolean;
  /** workdir 白名单校验：抛错 → chat_fail{workdir_not_allowed} */
  assertWorkdirAllowed: (dir: string) => void;
  /** query 工厂（key=`chat-<chat_id>`，与 cli.ts makeQuery 同构：abort 登记 + 后端选择） */
  makeQuery: (key: string) => (options: Record<string, unknown>) => AsyncGenerator<unknown>;
  /** 在跑登记开始（drain 门禁查询源） */
  onRunStart: (key: string) => void;
  /** 在跑登记结束（含 abort 控制器清理；成功/失败路径均达） */
  onRunEnd: (key: string) => void;
  /** SDK 权限模式名（PERMISSION_MAP 映射结果） */
  permissionMode?: string;
  allowDangerouslySkipPermissions?: boolean;
  sdkOptions?: Record<string, unknown>;
  /** 帧未带 timeout_s 时的缺省超时（机器级 task_timeout_s） */
  defaultTimeoutS: number;
  /** 活性熔断阈值（秒，T-102 双轨超时；透传 runChat）；缺省 shared DEFAULT_IDLE_TIMEOUT_S */
  idleTimeoutS?: number;
  /** 图片附件下载（chat_assign.images 非空时调用；cli.ts 接线 GET /api/agent/uploads/:id →
   *  仓库外临时目录）。失败 → chat_fail{executor_error, image_download_failed: …}；未注入 → 跳过快过（测试替身） */
  downloadImages?: (input: ChatImageDownloadInput) => Promise<ChatImageDownloadResult>;
  /** 回合结束清理临时图片目录（与 downloadImages 配对；成功/失败/下载半途路径均达） */
  cleanupImages?: (chatId: number, messageId: number) => void;
  /** 本回合是否已被人类中断（T-137：cli.ts cancelledChats 查询缝；透传 runChat isCancelled） */
  isCancelled?: (key: string) => boolean;
}

/**
 * chat_assign 帧派发（独立聊天线程，T-54 方案 A）：drain 门禁 → workdir 白名单 →
 * 图片下载（可选）→ 起跑。
 * **不取 per-workdir 文件锁**——聊天与同仓库任务执行并发（串行语义收敛为「每会话串行」，
 * Hub chatTurnGuard 已保证）；安全兜底 = CHAT_DISALLOWED_TOOLS 只读硬约束
 * （图片下载落仓库外临时目录 + Read 只读查看，不破坏该约束）。
 */
export async function handleChatAssign(conn: ChatConn, frame: ChatAssignFrame, deps: ChatAssignHandlerDeps): Promise<void> {
  const chatId = Number(frame.chat_id);
  const messageId = Number(frame.message_id);
  const failChat = (reason: string, detail?: string): void => {
    conn.send({ type: 'chat_fail', chat_id: chatId, message_id: messageId, reason, ...(detail ? { detail } : {}) });
  };
  if (deps.isDraining()) {
    failChat('busy');
    return;
  }
  const chatWorkdir = String(frame.workdir ?? '');
  try {
    deps.assertWorkdirAllowed(chatWorkdir);
  } catch {
    failChat('workdir_not_allowed');
    return;
  }
  // 图片附件：下载至仓库外临时目录，本地路径 prepend 进 prompt（与任务通道 task-inputs 同构）
  let prompt = String(frame.prompt ?? '');
  const images = Array.isArray(frame.images) ? frame.images.filter((im) => im && typeof im.id === 'number' && im.id > 0) : [];
  if (images.length > 0 && deps.downloadImages) {
    const dl = await deps.downloadImages({ chatId, messageId, images });
    if (!dl.ok) {
      deps.cleanupImages?.(chatId, messageId); // 下载半途失败的残留一并清理
      failChat('executor_error', `image_download_failed: ${dl.code}`);
      return;
    }
    if (dl.paths.length > 0) {
      prompt = `【参考图片】已下载到本地路径，用 Read 工具查看：\n${dl.paths.map((p) => `- ${p}`).join('\n')}\n\n${prompt}`;
    }
  }
  const key = `chat-${chatId}`;
  deps.onRunStart(key); // drain 门禁：在跑聊天轮次登记
  void runChat(
    conn,
    {
      ...frame,
      prompt,
      workdir: chatWorkdir,
      session_id: typeof frame.session_id === 'string' ? frame.session_id : undefined,
      timeout_s: typeof frame.timeout_s === 'number' ? frame.timeout_s : deps.defaultTimeoutS,
    },
    {
      query: deps.makeQuery(key),
      permissionMode: deps.permissionMode,
      allowDangerouslySkipPermissions: deps.allowDangerouslySkipPermissions,
      sdkOptions: deps.sdkOptions,
      disallowedTools: CHAT_DISALLOWED_TOOLS,
      idleTimeoutS: deps.idleTimeoutS,
      isCancelled: deps.isCancelled ? () => deps.isCancelled!(key) : undefined,
    },
  ).finally(() => {
    deps.onRunEnd(key);
    deps.cleanupImages?.(chatId, messageId); // 回合结束清理临时图片（无论成败）
  });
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
  let text = ''; // 已收集回复文本（chat_cancelled partial_result 源；try 内流式累积）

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

  /* T-137 人类中断回执：chat_cancel 帧到达 → cli.ts 登记 cancelledChats + abort 本子进程控制器。
   *  终止路径（abort 抛错/流无 result 结束/起跑前已取消）统一回 chat_cancelled——携已收集 partial
   *  原文（hub 落 cancelled agent 行保留标记）与 session_id（resume 接续性保持），不发 chat_fail */
  const sendCancelled = (): void => {
    if (settled) return;
    settled = true;
    const partial = text.trim();
    conn.send({
      type: 'chat_cancelled',
      chat_id: frame.chat_id,
      message_id: frame.message_id,
      ...(sessionId ? { session_id: sessionId } : {}),
      ...(partial !== '' ? { partial_result: partial } : {}),
    });
  };

  /* ---------- 双轨超时（T-102，与 runTask 同构）：活性轨道只管执行器失联（聊天 deny 写类工具，
   *  流间隔 ≈ 模型思考时长，600s 缺省远宽于正常思考）；墙钟为绝对兜底（防活性流永不终止），
   *  未设置/非法值用平台缺省 WALL_CLOCK_FALLBACK_S。回合结束（reply/fail）即定态清两轨——
   *  「答完等人」是会话静息态，无任何计时器在跑。 ---------- */
  const wallMs = (frame.timeout_s && frame.timeout_s > 0 ? frame.timeout_s : WALL_CLOCK_FALLBACK_S) * 1000;
  const idleMs = (deps.idleTimeoutS && deps.idleTimeoutS > 0 ? deps.idleTimeoutS : DEFAULT_IDLE_TIMEOUT_S) * 1000;
  let timedOut = false;
  let idleTripped = false;
  let timer: NodeJS.Timeout | null = null;
  let idleTimer: NodeJS.Timeout | null = null;
  let lastInboundAt = Date.now();
  timer = setTimeout(() => {
    if (idleTripped) return; // 活性先熔断 → 墙钟让位（clearTimeout 竞态兜底）
    timedOut = true;
    if (idleTimer) {
      clearInterval(idleTimer);
      idleTimer = null;
    }
    controller.abort();
  }, wallMs);
  {
    const tick = Math.max(20, Math.min(5000, Math.floor(idleMs / 4)));
    idleTimer = setInterval(() => {
      if (Date.now() - lastInboundAt < idleMs) return;
      idleTripped = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (idleTimer) {
        clearInterval(idleTimer);
        idleTimer = null;
      }
      controller.abort();
    }, tick);
  }
  const idleFailText = (): string =>
    `活性熔断：连续 ${Math.round((Date.now() - lastInboundAt) / 1000)}s 无 SDK 消息（idle_timeout=${Math.round(idleMs / 1000)}s）被判定执行器失联而中止——可重发消息重试（上轮内容已入会话记录）`;


  /* ---------- 回合内工具活动帧（T-102）：assistant.tool_use 提取（工具名+单行摘要），
   *  ≥ activityIntervalMs 节流「最新态」——间隔内的后续调用只保留最新一条，到点补发；
   *  Hub 校验后经 chat.event 合成行转发（不落库），回合结束前端清除。 ---------- */
  const activityMinMs = deps.activityIntervalMs ?? CHAT_TOOL_ACTIVITY_MIN_INTERVAL_MS;
  let lastActivitySentAt = 0;
  let activityTimer: NodeJS.Timeout | null = null;
  let pendingActivity: { tool: string; summary: string } | null = null;
  const sendActivity = (tool: string, summary: string): void => {
    lastActivitySentAt = Date.now();
    conn.send({ type: 'chat_tool_activity', chat_id: frame.chat_id, message_id: frame.message_id, tool, summary });
  };
  const reportActivity = (tool: string, summary: string): void => {
    if (tool === '') return;
    pendingActivity = { tool, summary }; // 间隔内最新态覆盖
    if (activityTimer) return; // 已排程 → 到点发最新
    const gap = activityMinMs - (Date.now() - lastActivitySentAt);
    if (gap <= 0) {
      pendingActivity = null;
      sendActivity(tool, summary);
      return;
    }
    activityTimer = setTimeout(() => {
      activityTimer = null;
      if (pendingActivity && !settled) {
        const p = pendingActivity;
        pendingActivity = null;
        sendActivity(p.tool, p.summary);
      }
    }, gap);
  };

  try {
    // T-137 起跑前已取消（chat_cancel 帧早于 makeQuery abort 登记到达，如图片下载窗口期）→ 立即回执
    // （置于 try 内：finally 统一清双轨计时器，防早退泄漏常驻进程 timer）
    if (deps.isCancelled?.()) {
      sendCancelled();
      return;
    }
    const stream = deps.query({
      prompt: frame.prompt,
      cwd: frame.workdir,
      resume: frame.session_id,
      permissionMode: deps.permissionMode ?? 'dontAsk',
      allowDangerouslySkipPermissions: deps.allowDangerouslySkipPermissions === true,
      // 纯对话只需最终文本：不订阅增量 partial 消息（少一半 NDJSON 行）
      includePartialMessages: false,
      abortController: controller,
      // 只读硬约束（副本透传：SDK 原生 disallowedTools / CLI 后端 --disallowedTools）
      ...(deps.disallowedTools && deps.disallowedTools.length > 0 ? { disallowedTools: [...deps.disallowedTools] } : {}),
      ...(deps.sdkOptions ?? {}),
    });
    for await (const msg of stream) {
      const m = msg as Record<string, unknown>;
      lastInboundAt = Date.now(); // 活性锚点：任一 SDK 消息到达即刷新（T-102 轨道 1）
      if (m.type === 'system' && m.subtype === 'init') {
        sessionId = String(m.session_id ?? sessionId);
        continue;
      }
      if (m.type === 'assistant') {
        const message = m.message as { content?: Array<Record<string, unknown>> } | undefined;
        for (const block of message?.content ?? []) {
          if (block.type === 'text' && typeof block.text === 'string') text += block.text;
          else if (block.type === 'tool_use') {
            // 工具活动快照（仅工具名+单行摘要；target 提取与任务线程 sendEvent 同源）
            reportActivity(String(block.name ?? ''), extractToolTarget(block.input) ?? '');
          }
        }
        continue;
      }
      if (m.type === 'result') {
        if (m.subtype === 'success') {
          if (settled) return;
          // T-137 取消与 result success 竞态（cancel 帧先于回传帧到达 hub）：回执 cancelled 优先
          if (deps.isCancelled?.()) {
            sendCancelled();
            return;
          }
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
          // T-116 待确认提问：回合末解析标记——ask 存在 → 随帧携 question/options
          // （options 少于 2 项时 parseMarkers 已置空数组 → 不携字段，Hub 落「等待输入答复」形态）
          const markers = parseMarkers(trimmed);
          conn.send({
            type: 'chat_reply',
            chat_id: frame.chat_id,
            message_id: frame.message_id,
            session_id: sessionId,
            result: trimmed,
            cost_usd: typeof m.total_cost_usd === 'number' ? m.total_cost_usd : undefined,
            num_turns: typeof m.num_turns === 'number' ? m.num_turns : undefined,
            // T-125 对话 token 上报：result.modelUsage 随帧上行（与任务侧 runner.ts 同源）。
            // 防御性校验：仅非数组对象才携——Hub ChatReplySchema 为 strict record，异常形状
            // 若直传会致整帧被拒（回合卡死），此处挡在发送侧；缺失/非法 → 不携（Hub 落 NULL）
            model_usage:
              m.modelUsage && typeof m.modelUsage === 'object' && !Array.isArray(m.modelUsage)
                ? (m.modelUsage as Record<string, unknown>)
                : undefined,
            ...(markers.ask !== null ? { question: markers.ask, ...(markers.options.length > 0 ? { options: markers.options } : {}) } : {}),
          });
          return;
        }
        fail('executor_error', `result_${String(m.subtype ?? 'error')}`);
        return;
      }
    }
    // T-137 人类中断：流被 abort 终止/正常结束无 result → 回执 cancelled（非 timeout 失败）
    if (deps.isCancelled?.()) {
      sendCancelled();
      return;
    }
    // 流正常结束但无 result 消息（异常终止）
    const timedOutText = idleTripped
      ? idleFailText()
      : '聊天回合超过时限被截断——可重发消息重试（上轮内容已入会话记录）';
    fail(timedOut || idleTripped ? 'timeout' : 'executor_error', timedOut || idleTripped ? timedOutText : NO_RESULT);
  } catch (err) {
    if (deps.isCancelled?.()) {
      sendCancelled();
      return;
    }
    if (idleTripped) fail('timeout', idleFailText());
    else if (timedOut || controller.signal.aborted) fail('timeout', '聊天回合超过时限被截断——可重发消息重试（上轮内容已入会话记录）');
    else fail('executor_error', err instanceof Error ? err.message : String(err));
  } finally {
    if (timer) clearTimeout(timer);
    if (idleTimer) clearInterval(idleTimer);
    if (activityTimer) clearTimeout(activityTimer);
  }
}