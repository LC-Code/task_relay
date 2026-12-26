import { DEFAULT_IDLE_TIMEOUT_S, extractToolTarget, LIVE_DIFF_MAX_BYTES, LIVE_DIFF_MIN_INTERVAL_MS, parseMarkers, resolveOutcome, WALL_CLOCK_FALLBACK_S, type ArtifactKind, type SplitSpec } from '@taskrelay/shared';
import type { SteerWiring, TaskInjectBridge } from './inject-bridge.js';

const IMAGE_EXTS = ['.png', '.jpg', '.jpeg', '.gif', '.webp'] as const;
/** 可视化验收效果图约定目录（与 Hub VISUAL_ACCEPTANCE_BLOCK 指令一致；快照/自动提交已排除 .taskrelay/） */
const SHOT_DIR_MARKER = '.taskrelay/screenshots/';

/**
 * FILE 标记产物 kind 推断：.taskrelay/screenshots/ 下图片 → effect（可视化验收效果图）；
 * 其余图片 → screenshot（通用截图产物）；html/htm → html；其他 → document。
 * 路径归一化：Windows 分隔符折平、扩展名/目录段大小写不敏感。
 */
export function inferArtifactKind(filePath: string): ArtifactKind {
  const p = filePath.replace(/\\/g, '/').toLowerCase();
  if (IMAGE_EXTS.some((ext) => p.endsWith(ext))) return p.includes(SHOT_DIR_MARKER) ? 'effect' : 'screenshot';
  if (p.endsWith('.html') || p.endsWith('.htm')) return 'html';
  return 'document';
}

/**
 * SDK 执行封装（architecture §5）。
 * started 早回传 session_id；abortController 定态（abort 后无 result）；
 * 标记行最终层确认；SPLIT 先于 complete；最小 env；预算熔断。
 */

export type SentFrame = Record<string, unknown> & { type: string };

export interface AssignFrame {
  task_id: string;
  prompt: string;
  workdir: string;
  session_id?: string;
  permission_mode?: string;
  timeout_s?: number;
  max_budget_usd?: number;
  /** 任务级自动提交推送旗标；false 时禁止 commitAndPush（缺省保持 legacy 提交行为） */
  auto_commit_push?: boolean;
  /** 任务图片附件元数据（用户随任务上传/粘贴）；执行前下载落盘并烘入 prompt 路径 */
  attachments?: Array<{ id: number; filename: string; mime_type: string; size: number }>;
  /** 伴随会话内部 id（T-γ）：任务绑定聊天会话时下发——里程碑 chat_progress 帧回传寻址；
   *  未绑定任务省略（无 chat_id → 零 chat_progress 行为） */
  chat_id?: number;
  /** T-δ 注入桥（daemon 级按 task_id 存续、跨 run 复用）：存在即执行器开双向输入通道
   *  （cli --input-format=stream-json / sdk prompt 异步 iterable），注入经桥回合边界写入 */
  injector?: TaskInjectBridge;
}

export interface RunnerDeps {
  /** SDK query 注入点（测试替身）；签名与 @anthropic-ai/claude-agent-sdk query 兼容 */
  query: (options: Record<string, unknown>) => AsyncGenerator<unknown>;
  followups: (publicId: string, items: SplitSpec[]) => Promise<void>;
  /** 执行后变更快照；传 baselineTree 时按基线→工作区树裁定（成果=任务期间变更），否则 legacy 裁定 */
  captureChanges: (workdir: string, baselineTree?: string | null) => Promise<{ diff: string; commits: Array<{ sha: string; message: string }> } | null>;
  /** 执行前基线快照（工作区 → tree sha）；调用方跨 run 记忆化（question→answer 接续复用同一基线）；缺省降级 legacy 裁定 */
  captureBaseline?: (workdir: string) => Promise<string | null>;
  /** 执行中实时 diff 快照（T-79 乙，只读：工作区树 vs 基线树 unified diff）；缺省不开启。
   *  无基线返回 null（零 live diff 行为）；快照失败/空变更由 runner 节流与去重兜底 */
  captureLiveDiff?: (workdir: string, baselineTree: string | null) => Promise<string | null>;
  /** 实时 diff 快照间隔（毫秒，测试缝；缺省 = shared LIVE_DIFF_MIN_INTERVAL_MS 节流下限） */
  liveDiffIntervalMs?: number;
  commitAndPush?: (workdir: string, message: string) => Promise<{ ok: boolean; reason?: string; sha?: string }>;
  /**
   * 执行后集成（T-114 worktree 模式）：存在 → 执行成功（result success）后、complete 帧前调用——
   * 合并队列串行（集成提交→rebase 最新基座→冲突原会话解决→测试门→ff 推送合入分支）；
   * 推送成功才落 complete（任务保持 running 至 push 成功，不加状态机新态），不 ok → fail 帧定态。
   * 缺省（原地执行模式）回退 legacy commitAndPush 直推行为。worktree 模式忽略 auto_commit_push
   * 旗标（隔离机制要求变更必须经合并队列落地，否则 worktree 删除即丢失）。
   */
  postRunIntegration?: (ctx: PostRunIntegrationContext) => Promise<PostRunIntegrationResult>;
  /** FILE 标记产物上传（PRD F5）；缺省不上传（测试替身注入） */
  uploadArtifact?: (input: { taskId: string; workdir: string; filePath: string; kind: string }) => Promise<{ ok: boolean; code?: string }>;
  /** 活性熔断阈值（秒，T-102 双轨超时；agent config idle_timeout_s）：距最近一条 SDK 消息
   *  持续静默超该时长 → abort + fail{idle_timeout}；缺省 DEFAULT_IDLE_TIMEOUT_S。
   *  活性依据 = for-await 循环收到的任一 SDK 消息（文本/tool_use/tool_result/stream_event）。 */
  idleTimeoutS?: number;
  /** 机器级 SDK 选项透传（skills/plugins/mcpServers 等，来自 agent config）；并入 query options */
  sdkOptions?: Record<string, unknown>;
  now?: () => number;
}

export interface RunnerConn {
  send: (frame: SentFrame) => void;
}

/**
 * 执行后集成结果（T-114 worktree 模式合并队列回执）。ok=false → runner 落 fail 帧
 * （reason 统一 internal_error——FAIL_REASONS 第三方审计钉死不新增枚举；子类与人工兜底
 * 完整上下文经 detail 携带 → tasks.error）。
 */
export interface PostRunIntegrationResult {
  ok: boolean;
  /** 落地提交 sha（ok=true 且有任务提交；无任务变更 → undefined，complete 帧不带 commits） */
  sha?: string;
  /** 失败子类（diagnostic 用；runner 不直接消费） */
  reason?: string;
  /** 失败 detail（人工兜底完整上下文，runner 原样入 fail 帧 detail） */
  detail?: string;
}

/** 集成钩子上下文：sessionId=原任务 CLI 会话（合并队列冲突解决 run resume 用）；
 *  resultExcerpt=结果摘要摘录（人工兜底上下文回填）；signal=取消信号（阶段边界检查） */
export interface PostRunIntegrationContext {
  sessionId: string | null;
  resultExcerpt: string;
  signal?: AbortSignal;
}

/**
 * UTF-8 字节安全截断（T-79 乙实时 diff 单帧封顶）：按字节预算回退至完整序列边界，
 * 避免多字节字符切半产生无效串（U+FFFD）。（schema 侧 z.string().max 为 code-unit 上限，
 * agent 侧字节预算更严——线帧体积以字节计）
 */
export function truncateUtf8(s: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  const buf = Buffer.from(s, 'utf8');
  if (buf.length <= maxBytes) return s;
  let c = maxBytes;
  for (;;) {
    if (c === 0) break;
    const b = buf[c - 1]!;
    if ((b & 0x80) === 0) break; // ASCII 结尾 → 完整边界
    if ((b & 0xc0) === 0x80) {
      // continuation → 回退定位所属序列首字节：序列恰于 c 收尾=合法边界；跨界=整体排除后重查
      let i = c - 1;
      while (i > 0 && (buf[i - 1]! & 0xc0) === 0x80) i -= 1;
      const lead = buf[i - 1]!;
      const need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : 2;
      if (i - 1 + need === c) break;
      c = i - 1;
      continue;
    }
    c -= 1; // 序列首字节落于 c-1：序列必延伸出预算 → 排除后重查前一字节
    continue;
  }
  return buf.subarray(0, c).toString('utf8');
}

/** 机器级权限模式 → SDK 权限模式名（任务与聊天通道共用） */
export const PERMISSION_MAP: Record<string, string> = {
  bypass: 'bypassPermissions',
  dontAsk: 'dontAsk',
  acceptEdits: 'acceptEdits',
};

/** 最小 env 白名单（security S-H1：不盲目 spread process.env） */

export async function runTask(conn: RunnerConn, assign: AssignFrame, deps: RunnerDeps): Promise<void> {
  const controller = new AbortController();
  let sessionId: string | null = assign.session_id ?? null;
  let seq = 0;
  let lastAssistantText = '';
  let startedSent = false;
  let settled = false;

  const sendEvent = (type: string, payload: Record<string, unknown>): void => {
    lastActivityAt = Date.now();
    eventCount += 1;
    conn.send({ type: 'event_batch', task_id: assign.task_id, events: [{ seq: seq++, type, payload }] });
  };

  /** 伴随会话进度回传（T-γ）：assign.chat_id 存在才发（未绑定任务零 chat_progress 行为）。
   *  固定事件 started 在 CLI 会话就绪时报（任务存活期内天然可送达）；内容里程碑在最终
   *  输出层解析后逐条回传（先于 complete/question 帧——终态收尾由 hub 生命周期落库）。 */
  const sendProgress = (content: string, milestone?: string): void => {
    if (!assign.chat_id) return;
    conn.send({
      type: 'chat_progress',
      chat_id: assign.chat_id,
      task_id: assign.task_id,
      content,
      ...(milestone ? { milestone } : {}),
    });
  };

  /* ---------- 双轨超时（T-102：活性熔断 + 墙钟兜底） ----------
   *  轨道 1（活性）：lastInboundAt 以 for-await 收到的任一 SDK 消息刷新（文本/tool_use/
   *  tool_result/stream_event——长静默 bash 的存活证据 stream_event 同样计入）；持续静默超
   *  idleTimeoutS → abort + fail{idle_timeout}。只管「执行器失联」，活跃任务永不误杀。
   *  轨道 2（墙钟）：timeout_s 绝对上限（自 run 起算，不随活性刷新）——防空转死循环；
   *  未设置用平台缺省 WALL_CLOCK_FALLBACK_S（6h）兜底。waiting_confirm 无计时器：
   *  question 即 run 定态收尾（settled），answer 接续新 run 重起两轨——人类思考时间不入预算。
   *  两轨都经 abortController 收敛，先熔断者 clearTimeout 对方（语义唯一）。 ---------- */
  const wallMs = (assign.timeout_s && assign.timeout_s > 0 ? assign.timeout_s : WALL_CLOCK_FALLBACK_S) * 1000;
  const idleMs = (deps.idleTimeoutS && deps.idleTimeoutS > 0 ? deps.idleTimeoutS : DEFAULT_IDLE_TIMEOUT_S) * 1000;
  let timedOut = false;
  let idleTripped = false;
  let timer: NodeJS.Timeout | null = null;
  let idleTimer: NodeJS.Timeout | null = null;
  // 超时诊断上下文（T-73 复盘：fail{timeout} 裸词无上下文，用户无法判断是卡死还是超限截断）
  let lastActivityAt = 0;
  let eventCount = 0;
  /** 活性锚点：任一入站 SDK 消息到达即刷新（run 启动即 armed，快照/等待执行器首消息期同样受保护） */
  let lastInboundAt = Date.now();
  const runStartedAt = Date.now();

  /* ---------- 执行中实时 diff 循环（T-79 乙）：基线快照就绪后启动（iterate 内）。
   *  节流 ≥ LIVE_DIFF_MIN_INTERVAL_MS 且内容有变化才发；单帧封顶 LIVE_DIFF_MAX_BYTES
   *  （字节安全截断 + truncated 标注）。「最新态」语义：断线期间帧不入缓冲（ws-client
   *  只缓冲事件/终态/升级帧），重连后下一 tick 发最新快照自然对账；run 结束/abort 即停 ---------- */
  let baselineTree: string | null = null;
  let liveDiffLast = '';
  let liveDiffTimer: NodeJS.Timeout | null = null;
  let liveDiffBusy = false;
  const stopLiveDiff = (): void => {
    if (liveDiffTimer) {
      clearTimeout(liveDiffTimer);
      liveDiffTimer = null;
    }
  };
  const scheduleLiveDiff = (): void => {
    if (liveDiffTimer || settled) return; // 已有排程/run 已定态不再排
    liveDiffTimer = setTimeout(() => void liveDiffTick(), deps.liveDiffIntervalMs ?? LIVE_DIFF_MIN_INTERVAL_MS);
  };
  const liveDiffTick = async (): Promise<void> => {
    liveDiffTimer = null;
    if (settled || controller.signal.aborted || !deps.captureLiveDiff) return;
    if (!liveDiffBusy) {
      liveDiffBusy = true;
      try {
        const diff = await deps.captureLiveDiff(assign.workdir, baselineTree);
        if (!settled && !controller.signal.aborted && diff !== null && diff !== liveDiffLast) {
          liveDiffLast = diff;
          const over = Buffer.byteLength(diff, 'utf8') > LIVE_DIFF_MAX_BYTES;
          conn.send({
            type: 'task_live_diff',
            task_id: assign.task_id,
            diff: over ? truncateUtf8(diff, LIVE_DIFF_MAX_BYTES) : diff,
            truncated: over,
          });
        }
      } catch {
        /* best-effort：快照失败静默跳过，下一 tick 再试 */
      }
      liveDiffBusy = false;
    }
    scheduleLiveDiff();
  };
  const startLiveDiff = (): void => {
    if (deps.captureLiveDiff && baselineTree && !settled && !controller.signal.aborted) scheduleLiveDiff();
  };
  /** 墙钟 fail 帧的 detail：上限/实际运行/最后活动/事件数——落 hub tasks.error 与失败通知体 */
  const timeoutDetail = (): string => {
    const limitS = Math.round(wallMs / 1000);
    const ranS = Math.round((Date.now() - runStartedAt) / 1000);
    const last = lastActivityAt > 0 ? `，最后活动 ${new Date(lastActivityAt).toISOString()}` : '（无任何事件输出）';
    return `执行超时：达到 timeout=${limitS}s 上限被截断（实际运行 ${ranS}s${last}，已发 ${eventCount} 个事件）——通常为任务体量超出预估而非卡死；可「接续任务」续跑，或重建任务时调大超时`;
  };
  /** 活性熔断 fail 帧的 detail：静默时长与最后一条入站消息时刻（T-73 同哲学，卡死可诊断） */
  const idleDetail = (): string => {
    const idleS = Math.round(idleMs / 1000);
    const silentS = Math.round((Date.now() - lastInboundAt) / 1000);
    const ranS = Math.round((Date.now() - runStartedAt) / 1000);
    return `活性熔断：连续 ${silentS}s 无 SDK 消息（idle_timeout=${idleS}s）被判定执行器失联而中止（实际运行 ${ranS}s，已发 ${eventCount} 个事件）——通常为执行器卡死；可「接续任务」续跑`;
  };
  timer = setTimeout(() => {
    if (idleTripped) return; // 活性先熔断 → 墙钟语义让位（clearTimeout 竞态兜底）
    timedOut = true;
    if (idleTimer) {
      clearInterval(idleTimer);
      idleTimer = null;
    }
    controller.abort();
  }, wallMs);
  {
    // 活性检查粒度：min(5s, idleMs/4)——阈值小时熔断延迟不劣于阈值的 1/4（测试小值可快速触发）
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

  const aborted = new Promise<'abort'>((resolve) => {
    controller.signal.addEventListener('abort', () => resolve('abort'), { once: true });
  });

  const iterate = (async () => {
    // 执行前基线快照（query 启动前；在 timeout race 覆盖范围内）：成果裁定=基线→执行后工作区，
    // 既有未提交变更不进成果、执行器任务中提交的变更不漏（修复「成果显示工作区当前变更」）；
    // 基线同时是 T-79 实时 diff 的参照树（runTask 作用域变量，live diff 循环读取）
    if (deps.captureBaseline) {
      try {
        baselineTree = await deps.captureBaseline(assign.workdir);
      } catch {
        baselineTree = null; // 快照失败不阻断执行（captureChanges 回退 legacy 裁定）
      }
    }
    if (controller.signal.aborted) return; // 快照期间已取消/超时 → 不再启动执行器
    startLiveDiff(); // T-79 乙：基线就绪即启动实时 diff 循环（无基线/未配置 → 零 live diff 行为）
    // T-δ 注入接线：桥存在 → 执行器开双向输入通道（stdin 就绪登记写入/收尾，进程退出卸载）
    const injector = assign.injector;
    const steer: SteerWiring | undefined = injector
      ? {
          onReady: (write, end) => injector.attach(write, end),
          onEnd: () => injector.detach(),
        }
      : undefined;
    const stream = deps.query({
      prompt: assign.prompt,
      cwd: assign.workdir,
      resume: assign.session_id,
      permissionMode: PERMISSION_MAP[assign.permission_mode ?? 'dontAsk'] ?? 'dontAsk',
      allowDangerouslySkipPermissions: assign.permission_mode === 'bypass',
      permissionPrompts: 'none',
      includePartialMessages: true,
      // 显式三源：用户物化的 ~/.claude/settings.json（claude_settings_file）经 user 源生效
      settingSources: ['user', 'project', 'local'],
      maxBudgetUsd: assign.max_budget_usd,
      // 不传 env 选项：SDK env 为替换语义且实测在 systemd 上下文破坏 CLI 认证（子进程秒死/Not logged in）；
      // 认证变量由 daemon 进程环境继承（unit EnvironmentFile / 进程 env），环境收敛在 unit 层完成
      abortController: controller,
      ...(steer ? { steer } : {}),
      // 机器级 knob（config：claude_skills/claude_plugins/claude_mcp）透传
      ...(deps.sdkOptions ?? {}),
    });
    for await (const msg of stream) {
      const m = msg as Record<string, unknown>;
      lastInboundAt = Date.now(); // 活性锚点：任一 SDK 消息（含 stream_event）到达即刷新（T-102 轨道 1）
      if (m.type === 'system' && m.subtype === 'init') {
        sessionId = String(m.session_id ?? sessionId);
        if (!startedSent) {
          startedSent = true;
          conn.send({ type: 'started', task_id: assign.task_id, session_id: sessionId });
          // T-γ 固定事件（started）：CLI 会话就绪即向伴随会话报「开始执行」
          sendProgress(`任务 ${assign.task_id} 已开始执行（CLI 会话就绪）`, 'started');
        }
        continue;
      }
      if (m.type === 'assistant') {
        const message = m.message as { content?: Array<Record<string, unknown>> } | undefined;
        for (const block of message?.content ?? []) {
          if (block.type === 'text' && typeof block.text === 'string') {
            lastAssistantText += block.text;
            sendEvent('text', { text: block.text });
          } else if (block.type === 'tool_use') {
            // target：input 已知键提取（文件/命令等），web 进度流据此显示可读调用行
            sendEvent('tool_use', { tool: String(block.name ?? ''), target: extractToolTarget(block.input), tool_use_id: block.id });
          }
        }
        continue;
      }
      if (m.type === 'result' && m.subtype === 'success') {
        // T-δ 回合边界：本回合期间有注入写入 → 执行器将开下一回合，本 result 非终局
        // （文本已随 assistant 消息累计；标记行解析/终态判定/成果裁定推迟到最终回合）
        if (assign.injector && assign.injector.takePendingWrites() > 0) continue;
        // 定终态：收尾执行器输入流（终局 result 后 CLI 随 stdin 关闭退出）
        assign.injector?.endInput();
        const markers = parseMarkers(lastAssistantText);
        const outcome = resolveOutcome(markers);
        // T-γ 内容里程碑：CHAT_PROGRESS 标记行逐条回传（先于 complete/question 帧——任务存活期，
        //  hub 校验非终态后落库；ask/complete 两种结局均回传，进度不因结局作废）
        for (const line of markers.progress) sendProgress(line);
        const changes = await deps.captureChanges(assign.workdir, baselineTree);
        if (outcome.kind === 'ask') {
          settled = true;
          conn.send({ type: 'question', task_id: assign.task_id, content: outcome.question, options: outcome.options.length >= 2 ? outcome.options : undefined });
          return;
        }
        // FILE 标记产物上传（PRD F5）；上传失败记 error 事件不阻断 complete
        if (outcome.kind === 'complete') {
          for (const file of outcome.files) {
            const kind = inferArtifactKind(file);
            const up = deps.uploadArtifact
              ? await deps.uploadArtifact({ taskId: assign.task_id, workdir: assign.workdir, filePath: file, kind })
              : { ok: false, code: 'uploader_unavailable' };
            if (!up.ok) sendEvent('status', { phase: 'artifact_upload_failed', file, code: up.code });
          }
        }
        // plain/complete 均落 complete（无标记=正常完成）；SPLIT 先于 complete
        if (outcome.kind === 'complete' && outcome.splits.length > 0) {
          await deps.followups(assign.task_id, outcome.splits); // 顺序保证：followups 先于 complete
        }
        let commits = changes?.commits ?? [];
        if (deps.postRunIntegration) {
          /* ---------- T-114 worktree 模式集成阶段：合并队列串行（提交→rebase→解冲突→测试门→ff 推送） ----------
           * 墙钟/活性熔断让位集成（队列自带内部超时与取消信号联动）；集成期间被取消 →
           * cancelled_ack 已收口终态，此处不再落帧（集成结果弃用，worktree 由调用方保留供查验）；
           * 推送成功才落 complete（任务 running 至 push 成功），不 ok → fail 定态（人工兜底上下文入 detail） */
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          if (idleTimer) {
            clearInterval(idleTimer);
            idleTimer = null;
          }
          const integ = await deps.postRunIntegration({
            sessionId,
            resultExcerpt: lastAssistantText.slice(0, 800),
            signal: controller.signal,
          });
          if (controller.signal.aborted) return;
          if (!integ.ok) {
            settled = true;
            conn.send({
              type: 'fail',
              task_id: assign.task_id,
              reason: 'internal_error',
              detail: integ.detail ?? `合并集成失败：${integ.reason ?? 'unknown'}`,
            });
            return;
          }
          if (integ.sha) commits = [{ sha: integ.sha, message: `taskrelay: ${assign.task_id}` }];
        } else if (commits.length === 0 && deps.commitAndPush && assign.auto_commit_push !== false) {
          const pushRes = await deps.commitAndPush(assign.workdir, `taskrelay: ${assign.task_id}`);
          if (pushRes.ok && pushRes.sha) {
            commits = [{ sha: pushRes.sha, message: `taskrelay: ${assign.task_id}` }];
          } else {
            // 自动提交失败不再静默（T-56 复盘：失败零上报致根因不可回溯、UI 无感知）：
            // status 事件落任务线程（web 进度流 note 渲染 payload.text）+ daemon 日志留痕
            const reason = (pushRes.reason ?? 'unknown').slice(0, 500);
            sendEvent('status', { phase: 'auto_commit_failed', text: `自动提交推送失败：${reason}`, reason });
            console.error(`[taskrelay-agent] auto commit/push failed (${assign.task_id}): ${reason}`);
          }
        }
        settled = true;
        conn.send({
          type: 'complete',
          task_id: assign.task_id,
          session_id: sessionId ?? '',
          result: lastAssistantText,
          cost_usd: typeof m.total_cost_usd === 'number' ? m.total_cost_usd : undefined,
          model_usage: m.modelUsage,
          num_turns: typeof m.num_turns === 'number' ? m.num_turns : undefined,
          diff: changes?.diff || undefined,
          commits: commits.length > 0 ? commits : undefined,
        });
        return;
      }
    }
  })();

  try {
    await Promise.race([iterate, aborted]);
  } catch (err) {
    if (idleTripped) {
      // T-102 活性熔断：持续静默判定执行器失联 → fail{idle_timeout}（与墙钟 timeout 语义分离）
      settled = true;
      conn.send({ type: 'fail', task_id: assign.task_id, reason: 'idle_timeout', detail: idleDetail() });
    } else if (timedOut) {
      settled = true;
      conn.send({ type: 'fail', task_id: assign.task_id, reason: 'timeout', detail: timeoutDetail() });
    } else if (controller.signal.aborted) {
      // Hub cancel 触发的 abort：不落 fail（曾误报 timeout，T-73 复盘一并修正）——
      // settled 保持 false，由下方 cancelled_ack 定终态（终态由 Hub 置 cancelled）
    } else {
      settled = true;
      conn.send({ type: 'fail', task_id: assign.task_id, reason: 'executor_error', detail: err instanceof Error ? err.message : String(err) });
    }
  } finally {
    if (timer) clearTimeout(timer);
    if (idleTimer) clearInterval(idleTimer);
    stopLiveDiff(); // T-79 乙：run 结束（终态/question/abort/抛错）即停实时 diff 循环
  }

  // race 分支：abort 先于迭代结束 → 定态（abort 后无 result，不等迭代器；真 SDK 由 abortController 杀子进程）
  if (!settled && idleTripped) {
    conn.send({ type: 'fail', task_id: assign.task_id, reason: 'idle_timeout', detail: idleDetail() });
  } else if (!settled && timedOut) {
    conn.send({ type: 'fail', task_id: assign.task_id, reason: 'timeout', detail: timeoutDetail() });
  } else if (!settled && controller.signal.aborted) {
    // Hub cancel 帧触发的 abort：回 cancelled_ack，不落 fail（终态由 Hub 置 cancelled）
    conn.send({ type: 'cancelled_ack', task_id: assign.task_id, killed: true });
  }
}