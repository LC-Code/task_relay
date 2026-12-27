import { hostname } from 'node:os';
import { chmodSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { query as sdkQuery } from '@anthropic-ai/claude-agent-sdk';
import { assertWorkdirAllowed, loadConfig } from './config.js';
import { AgentConnection, createWsTransport } from './ws-client.js';
import { runTask, PERMISSION_MAP, type AssignFrame, type RunnerDeps } from './runner.js';
import { handleChatAssign, type ChatAssignFrame } from './chat-runner.js';
import { buildSteerStream, handleTaskInjectFrame, TaskInjectBridge, type InjectItem, type SteerWiring } from './inject-bridge.js';
import { captureBaseline, captureBaselineCommit, captureChanges, captureLiveDiff, commitAndPush } from './git.js';
import { rollbackTaskChanges } from './rollback.js';
import { UpgradeChannel, type InterruptedRollbackResult } from './upgrade-push.js';
import { resolveNpmRoot } from './upgrade.js';
import { WorkdirLock } from './queue.js';
import { createTaskWorktree, removeTaskWorktree, worktreesRoot, isWorktreePath } from './worktree.js';
import { MergeQueue } from './merge-queue.js';
import { uploadArtifactFile } from './uploader.js';
import { cliQuery, resolveClaudeCli } from './cli-executor.js';
import { downloadChatImages, downloadTaskImages } from './attachments.js';
import { AttachmentCache, DEFAULT_ATTACH_CACHE_MAX_MB, handleCacheClearFrame } from './attach-cache.js';
import { ensureRepoCloned, validateLocalRepo } from './repo-clone.js';

/**
 * Agent 守护进程入口（deploy/agent-install.sh 安装为 systemd 服务）。
 * 接线：config → WS 连接（断线缓冲）→ runner（SDK 无头执行）→ 事件/终态回传。
 */

import { normalizeHub } from './hub-url.js';
import { materializeClaudeSettings } from './claude-settings.js';
import { loadEnvFile } from './env-file.js';
import { ActiveStateStore, type ActiveTaskIntegration, type ActiveTaskState } from './active-state.js';
import { readAgentVersion } from './version.js';
import { buildHelloCaps, buildRunningDeclaration } from './hello-state.js';
import { resolveForceScope } from './force-scope.js';
import { runAgentStatusCommand, writeAgentStateFile } from './agent-status.js';

/** worktree 集成信息内存驼峰形态（T-114；落盘为 snake_case ActiveTaskIntegration） */
interface TaskIntegration {
  /** 主仓路径（worktree 管理命令 cwd） */
  mainRepo: string;
  /** 任务分支 taskrelay/<task_id> */
  branch: string;
  /** 合入分支有效值（hub 下发 merge_branch ?? base_branch） */
  mergeBranch: string;
  /** 项目级测试门命令（未配置省略） */
  testCommand?: string;
}

async function main(): Promise<void> {
  // T-136 status 子命令：纯本地判定运行形态（读 ~/.taskrelay 落盘状态，不查 Hub、不要 token）；
  // 其余参数语义不变（argv[2] = config 路径，缺省 daemon）
  if (process.argv[2] === 'status') {
    process.exitCode = runAgentStatusCommand();
    return;
  }
  const cfgPath = process.argv[2] ?? `${process.env.HOME ?? ''}/.taskrelay/config.json`;
  const res = loadConfig(cfgPath);
  if (!res.ok) {
    console.error(`[taskrelay-agent] config invalid at ${cfgPath}: ${res.errors.join(', ')}`);
    process.exit(1);
  }
  const cfg = res.config;
  const { wsUrl: hubWsUrl, httpBase } = normalizeHub(cfg.hub_url);

  // 自加载 anthropic.env（全平台统一，不依赖 systemd/launchd EnvironmentFile）；已有进程 env 优先
  const confDir = dirname(cfgPath);
  for (const [k, v] of Object.entries(loadEnvFile(confDir))) {
    if (process.env[k] === undefined) process.env[k] = v;
  }

  // T-136 运行状态落盘（与 manager-state.json 同模式）：`taskrelay-agent status` 据此判定
  // 独立 daemon 活性（pid）；Manager worker 同样落盘（落 workers/<label>/，供逐 worker 排查）。
  // best-effort：写失败仅影响 status 展示，不阻断启动
  writeAgentStateFile(join(confDir, 'agent-state.json'), {
    pid: process.pid,
    hub_url: cfg.hub_url,
    project_id: cfg.project_id,
    version: readAgentVersion(),
    updated_at: Date.now(),
  });

  // T-113 附件持久缓存（任务/聊天两通道共用）：命中直拷免回源；容量 LRU 逐出（缺省 200MB，config 可调）
  const attachCache = new AttachmentCache({
    root: join(confDir, 'attach-cache'),
    maxBytes: (cfg.attach_cache_max_mb ?? DEFAULT_ATTACH_CACHE_MAX_MB) * 1024 * 1024,
  });

  // 自定义 Claude 配置源文件物化到自管根（projectConfigRoot 项目级 source；不碰用户 settings.json）
  const claudeRoot = join(confDir, 'claude-root');
  if (cfg.claude_settings_file) {
    const r = materializeClaudeSettings(cfg.claude_settings_file, claudeRoot);
    if (!r.materialized) console.error(`[taskrelay-agent] claude_settings_file not applied: ${r.reason}`);
    else console.error(`[taskrelay-agent] claude settings materialized to ${join(claudeRoot, '.claude', 'settings.json')}`);
  }

  const activeSessions = new Map<string, string>();
  const activeWorkdirs = new Map<string, string>();
  const aborts = new Map<string, AbortController>();
  /** task_id → 执行前基线树 sha（成果裁定基线）；跨 run 记忆化——question→answer 接续复用原任务基线；终态帧删除 */
  const activeBaselines = new Map<string, string | null>();
  /** task_id → 执行前基线提交 sha（§7 回滚锚点：界定执行期间提交 B..HEAD）；与基线树同刻捕获、同 lifecycle */
  const activeBaselineCommits = new Map<string, string | null>();
  /** 在跑执行器键集（task_id | chat-<id>）：drain 门禁查询源（upgrade_deferred running/chat 清单） */
  const runningExecutions = new Set<string>();
  /** 聊天回合中断请求登记（T-137）：chat_cancel 帧到达即登记 `chat-<chat_id>` + abort 控制器；
   *  runChat 经 isCancelled 缝感知（起跑前取消/流终止/result 竞态统一回 chat_cancelled）。
   *  onRunEnd 清理防残留（同会话下一回合误取消） */
  const cancelledChats = new Set<string>();
  /** task_id → 伴随会话内部 id（T-γ）：assign.chat_id 登记，answer 接续 run 无 assign 帧——
   *  经此映射携带 chat_id 续传里程碑 chat_progress；终态帧删除（与活动状态同步清理） */
  const taskChatIds = new Map<string, number>();
  /** task_id → 注入桥（T-δ）：daemon 级存续（assign 起、终态帧止，跨 run 复用——question 退出
   *  期间到达的注入由桥持有，answer 接续 run attach 时冲刷写入）。hub hello 对账重发按
   *  message_id 幂等去重（桥内重报 ack），断线不丢指令。 */
  const taskInjectors = new Map<string, TaskInjectBridge>();
  const injectAck = (taskId: string) => (item: InjectItem, state: 'queued' | 'injected' | 'dropped', reason?: string): void => {
    conn.send({ type: 'task_inject_ack', task_id: taskId, message_id: item.messageId, state, ...(reason ? { reason } : {}) });
  };
  /** 取或懒建注入桥（assign/answer/task_inject 三入口共用） */
  const injectBridgeFor = (taskId: string): TaskInjectBridge => {
    let bridge = taskInjectors.get(taskId);
    if (!bridge) {
      bridge = new TaskInjectBridge(injectAck(taskId));
      taskInjectors.set(taskId, bridge);
    }
    return bridge;
  };
  /** question 等待中任务集（executor 以 question 帧退出、待 answer 接续）：hello 申报防 hub 误杀 waiting_confirm */
  const questionTasks = new Set<string>();
  /** 中断时捕获的回滚上下文（cancel 帧/强制升级 interruptAll 同步捕获——先于 runTask finally 清理） */
  const interruptedContexts = new Map<string, { workdir: string; baselineTree: string | null; baselineCommit: string | null }>();
  /** cancel+rollback（§9 看板路径）待回滚任务：在跑任务待 runTask 退出（executor 进程先退，git 操作不竞态） */
  const rollbackPendingTasks = new Set<string>();
  /** task_id → 已发事件 seq 高水位：回滚结果事件取下一 seq（避开 runner 每 run 从 0 起的 (task_id,seq) 幂等去重） */
  const maxEventSeq = new Map<string, number>();

  // T-28 缺口 B：活动任务状态盘上持久化——daemon 重启后 answer 帧仍能找回 session/workdir
  // 接续 run（此前内存 Map 随重启丢失 → ignored{unknown_task} → 任务卡 running 无 surfaced）
  const activeStateStore = new ActiveStateStore(join(confDir, 'active-tasks.json'));
  const loadedState = activeStateStore.load();
  if (loadedState.error) console.error(`[taskrelay-agent] active-tasks.json unreadable (${loadedState.error}); starting with empty state`);
  /** task_id → worktree 集成信息（T-114）：worktree 模式任务 assign 时登记；随活动状态落盘——
   *  daemon 重启后 waiting_confirm 任务的 answer 接续 run 完成时合并队列参数仍可查 */
  const taskIntegrations = new Map<string, TaskIntegration>();
  /** 串行合并队列（T-114）：任务执行完 → 入队 → 合并 + 推送成功才出队、任务才置终态 */
  const mergeQueue = new MergeQueue();
  for (const [taskId, st] of loadedState.states) {
    activeSessions.set(taskId, st.session_id);
    activeWorkdirs.set(taskId, st.workdir);
    activeBaselines.set(taskId, st.baseline);
    if (st.baseline_commit !== undefined) activeBaselineCommits.set(taskId, st.baseline_commit);
    if (st.integration) {
      taskIntegrations.set(taskId, {
        mainRepo: st.integration.main_repo,
        branch: st.integration.branch,
        mergeBranch: st.integration.merge_branch,
        ...(st.integration.test_command ? { testCommand: st.integration.test_command } : {}),
      });
    }
  }
  /** 活动 Map → 单文件落盘（原子写；失败记日志不致命——持久化是增强不是运行前提） */
  const syncActiveState = (): void => {
    try {
      const states = new Map<string, ActiveTaskState>();
      for (const [taskId, sessionId] of activeSessions) {
        const ig = taskIntegrations.get(taskId);
        states.set(taskId, {
          session_id: sessionId,
          workdir: activeWorkdirs.get(taskId) ?? '',
          baseline: activeBaselines.get(taskId) ?? null,
          baseline_commit: activeBaselineCommits.get(taskId) ?? null,
          ...(ig
            ? {
                integration: {
                  main_repo: ig.mainRepo,
                  branch: ig.branch,
                  merge_branch: ig.mergeBranch,
                  ...(ig.testCommand ? { test_command: ig.testCommand } : {}),
                } satisfies ActiveTaskIntegration,
              }
            : {}),
        });
      }
      activeStateStore.save(states);
    } catch (err) {
      console.error(`[taskrelay-agent] active-tasks.json persist failed: ${err instanceof Error ? err.message : err}`);
    }
  };

  const followups = async (publicId: string, items: Array<{ title: string; description?: string }>): Promise<void> => {
    const r = await fetch(`${httpBase}/api/agent/tasks/${publicId}/followups`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-agent-key': `Bearer ${cfg.agent_token}` },
      body: JSON.stringify({ items }),
    });
    if (!r.ok) throw new Error(`followups failed: ${r.status}`);
  };

  /**
   * 项目合入配置拉取（T-114 worktree 隔离）：assign 帧契约冻结（第三方审计钉死键集）——
   * 合入分支有效值（hub 侧 merge_branch ?? base_branch）与测试门命令经
   * GET /api/agent/project-config 拉取（REST 保新鲜：项目配置可随时经 web 修改）。
   * 仅锁占用（worktree 模式）路径消费；失败/非法响应 → null（调用方回退旧语义拒收）。
   */
  const fetchProjectConfig = async (): Promise<{ merge_branch: string; test_command?: string; remotes: string[] } | null> => {
    try {
      const r = await fetch(`${httpBase}/api/agent/project-config`, {
        headers: { 'x-agent-key': `Bearer ${cfg.agent_token}` },
      });
      if (!r.ok) return null;
      const body = (await r.json()) as { merge_branch?: unknown; test_command?: unknown; remotes?: unknown };
      if (typeof body.merge_branch !== 'string' || body.merge_branch.length === 0) return null;
      return {
        merge_branch: body.merge_branch,
        ...(typeof body.test_command === 'string' && body.test_command.length > 0 ? { test_command: body.test_command } : {}),
        // T-131 远程地址清单（clone 回退序 + 弱校验 remote 匹配源；hub 侧 parse 兜底空数组）
        remotes: Array.isArray(body.remotes) ? body.remotes.filter((x): x is string => typeof x === 'string' && x.length > 0) : [],
      };
    } catch {
      return null;
    }
  };

  /** T-131 远程清单缓存（worker 生命周期单次拉取；clone 失败调用方 force 刷新重试一次） */
  let remotesCache: string[] | null = null;
  const fetchRemotes = async (force = false): Promise<string[]> => {
    if (!force && remotesCache !== null) return remotesCache;
    const pcfg = await fetchProjectConfig();
    remotesCache = pcfg?.remotes ?? [];
    return remotesCache;
  };

  /** T-131 config 自报本地路径上报（弱校验警告随行；失败不阻断启动——hub 回落项目级回退链） */
  const reportRepoPath = async (): Promise<void> => {
    if (!cfg.repo_path) return;
    const check = validateLocalRepo(cfg.repo_path, await fetchRemotes());
    for (const w of check.warnings) console.error(`[taskrelay-agent] repo_path warning: ${w}`);
    try {
      const r = await fetch(`${httpBase}/api/agent/repo-path`, {
        method: 'POST',
        headers: { 'x-agent-key': `Bearer ${cfg.agent_token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ repo_path: cfg.repo_path, ...(check.warnings.length > 0 ? { warnings: check.warnings } : {}) }),
      });
      if (!r.ok) console.error(`[taskrelay-agent] repo_path report failed: http_${r.status}`);
    } catch (err) {
      console.error(`[taskrelay-agent] repo_path report error: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  // T-131 自报本地路径须在 WS 连接**前** await 完成：hub hello 即触发派发，自报晚到 →
  // 派发三级链皆缺被拒且无再触发（任务卡 pending）；先自报后连接保序，失败不阻断启动

  const cliBinary = resolveClaudeCli(cfg.claude_cli_path);
  // MCP 配置落 0600 临时文件经 --mcp-config 透传
  const mcpConfigPath = (() => {
    if (!cfg.claude_mcp) return undefined;
    const f = join(confDir, 'mcp-config.json');
    writeFileSync(f, `${JSON.stringify(cfg.claude_mcp, null, 2)}\n`);
    if (process.platform !== 'win32') chmodSync(f, 0o600);
    return f;
  })();
  /** 机器级 SDK 选项（skills/plugins/mcp/executable/settings 来源/extraArgs）——任务与聊天通道共用 */
  const machineSdkOptions = (): Record<string, unknown> => ({
    ...(cfg.claude_skills !== undefined ? { skills: cfg.claude_skills } : {}),
    ...(cfg.claude_plugins && cfg.claude_plugins.length > 0
      ? { plugins: cfg.claude_plugins.map((p) => ({ type: 'local' as const, path: p })) }
      : {}),
    ...(cfg.claude_mcp ? { mcpServers: cfg.claude_mcp } : {}),
    // 本地 CLI 指向走 pathToClaudeCodeExecutable（executable 是 JS 运行时选择器，非 CLI 路径）
    ...(cfg.claude_executable ? { pathToClaudeCodeExecutable: cfg.claude_executable } : {}),
    // settings 来源（本地文件物化 或 安装器中枢生成）时项目级 source 取自自管根（仓库 .claude 项目设置不加载）
    ...(cfg.claude_settings_file || cfg.claude_settings_managed ? { projectConfigRoot: claudeRoot } : {}),
    ...(cfg.claude_extra_args && cfg.claude_extra_args.length > 0 ? { extraArgs: cfg.claude_extra_args } : {}),
  });
  /** query 工厂（任务/聊天共用）：abort controller 按 key 注册（任务 key=task_id 供 cancel 帧；聊天 key=chat-<id>）。
   *  T-δ steer：任务注入通道（options.steer 存在）——cli 后端开 --input-format=stream-json 双向 stdin；
   *  sdk 后端按官方 steering 入口改传 prompt 异步 iterable（推送式 user 消息流，回合边界生效） */
  const makeQuery =
    (key: string) =>
    (options: Record<string, unknown>): AsyncGenerator<unknown> => {
      const controller = (options as { abortController?: AbortController }).abortController;
      if (controller) aborts.set(key, controller);
      const steer = (options as { steer?: SteerWiring }).steer;
      if (cfg.executor_backend === 'sdk') {
        if (steer) {
          // steering：prompt = 推送式异步 iterable（buildSteerStream：初始 prompt 先入队、
          //  注入经 write 推队、end 收尾输入流——与 CLI 双向 stdin 回合边界语义同形，单测覆盖）
          const { prompt, ...rest } = options as { prompt?: string } & Record<string, unknown>;
          const { stream, write, end } = buildSteerStream(String(prompt ?? ''));
          steer.onReady(write, end);
          return sdkQuery({ prompt: stream, options: { ...rest } } as never) as AsyncGenerator<unknown>;
        }
        return sdkQuery(options as never) as AsyncGenerator<unknown>;
      }
      const o = options as Record<string, unknown>;
      return cliQuery({
        prompt: String(o.prompt ?? ''),
        cwd: String(o.cwd ?? ''),
        resume: typeof o.resume === 'string' ? o.resume : undefined,
        allowDangerouslySkipPermissions: o.allowDangerouslySkipPermissions === true,
        includePartialMessages: o.includePartialMessages === true,
        maxBudgetUsd: typeof o.maxBudgetUsd === 'number' ? o.maxBudgetUsd : undefined,
        settingsPath: cfg.claude_settings_file,
        plugins: cfg.claude_plugins,
        mcpConfigPath,
        // 聊天通道只读硬约束（SDK 分支同名选项原生透传；任务通道不带此键）
        disallowedTools: Array.isArray(o.disallowedTools) ? (o.disallowedTools as string[]) : undefined,
        extraArgs: cfg.claude_extra_args,
        abortController: controller,
        binary: cliBinary,
        // T-δ 注入通道（任务 + 配置了注入桥时）：双向 stdin + 回合边界写入
        ...(steer ? { steer } : {}),
      }) as AsyncGenerator<unknown>;
    };
  const depsFor = (taskId: string, postRunIntegration?: RunnerDeps['postRunIntegration']): RunnerDeps => ({
    query: makeQuery(taskId),
    followups,
    captureChanges,
    captureBaseline: async (workdir) => {
      if (!activeBaselines.has(taskId)) {
        // 基线树 + 基线提交同刻捕获（query 启动前单线程窗口）：树=成果裁定基线，提交=回滚锚点（§7）
        activeBaselines.set(taskId, await captureBaseline(workdir));
        activeBaselineCommits.set(taskId, await captureBaselineCommit(workdir));
        syncActiveState(); // 基线随活动状态落盘——重启后接续 run 复用原基线（成果裁定不漏前半段变更；回滚锚点不丢）
      }
      return activeBaselines.get(taskId) ?? null;
    },
    // T-79 乙：执行中实时 diff 快照（只读，工作区树 vs 基线树；无基线 → null = 零 live diff 行为）
    captureLiveDiff: (workdir, baselineTree) => captureLiveDiff(workdir, baselineTree),
    commitAndPush,
    // T-114：worktree 模式任务的执行后集成钩子（合并队列）；缺省（原地执行）回退 commitAndPush 直推
    ...(postRunIntegration ? { postRunIntegration } : {}),
    uploadArtifact: (input) => uploadArtifactFile({ hubHttpBase: httpBase, agentToken: cfg.agent_token }, input),
    // T-102 双轨超时：活性熔断阈值（agent config idle_timeout_s；缺省 600s 由 runner 兜底）
    idleTimeoutS: cfg.idle_timeout_s,
    sdkOptions: machineSdkOptions(),
  });

  /* ---------- T-114 worktree 模式执行后集成（合并队列接线；assign/answer 两路径共用） ---------- */

  /** 合并进度写任务线程事件（与回滚事件同管道：status 事件 payload.text 直读，web 时间线渲染） */
  const sendMergeEvent =
    (taskId: string) =>
    (phase: string, text: string): void => {
      conn.send({ type: 'event_batch', task_id: taskId, events: [{ seq: nextEventSeq(taskId), type: 'status', payload: { phase, text } }] });
    };

  /**
   * postRunIntegration 工厂：taskIntegrations 登记（worktree 模式）才存在。合并队列串行消费，
   * 推送成功 → runner 落 complete（任务 running 至 push 成功）；不 ok → fail（人工兜底上下文）。
   * 解决会话 query 复用 makeQuery 语义（任务通道同权限模式/机器级选项），但注册键独立
   * （`merge:<task_id>`——不覆盖 runner 主控制器在 aborts 的登记，cancel/interruptAll 的
   * abort 仍能达主控制器 → job.signal 联动中止解决会话与队列阶段边界）。
   */
  const integrationFor = (taskId: string): RunnerDeps['postRunIntegration'] | undefined => {
    const info = taskIntegrations.get(taskId);
    if (!info) return undefined;
    return async (ctx) => {
      const worktree = activeWorkdirs.get(taskId);
      if (!worktree || !isWorktreePath(confDir, worktree)) {
        return { ok: false, reason: 'merge_setup_lost', detail: `合并集成上下文丢失（worktree 路径不可得）；任务分支 ${info.branch}，主仓 ${info.mainRepo}` };
      }
      const res = await mergeQueue.enqueue({
        taskId,
        mainRepo: info.mainRepo,
        worktree,
        branch: info.branch,
        mergeBranch: info.mergeBranch,
        ...(info.testCommand ? { testCommand: info.testCommand } : {}),
        sessionId: ctx.sessionId,
        resultExcerpt: ctx.resultExcerpt,
        ...(ctx.signal ? { signal: ctx.signal } : {}),
        resolveQuery: (input) =>
          makeQuery(`merge:${taskId}`)({
            prompt: input.prompt,
            cwd: input.cwd,
            resume: input.resume,
            permissionMode: PERMISSION_MAP[cfg.permission_mode] ?? 'dontAsk',
            allowDangerouslySkipPermissions: cfg.permission_mode === 'bypass',
            includePartialMessages: false,
            abortController: input.abortController,
            ...machineSdkOptions(),
          }),
        sendEvent: sendMergeEvent(taskId),
        log: (m) => console.error(`[taskrelay-agent] merge ${taskId}: ${m}`),
      });
      aborts.delete(`merge:${taskId}`); // 解决会话 aborts 登记清理（主控制器登记不受影响）
      return res;
    };
  };

  /* ---------- 回滚与升级通道（docs/agent-upgrade.md §7-§10；逻辑本体在 rollback.ts / upgrade-push.ts，此处接线） ---------- */

  /** 回滚结果事件的下一 seq（runner 每 run 从 0 起 → (task_id,seq) 幂等去重会丢事件；高水位避让） */
  const nextEventSeq = (taskId: string): number => {
    const n = (maxEventSeq.get(taskId) ?? -1) + 1;
    maxEventSeq.set(taskId, n);
    return n;
  };

  /** runner 出帧 seq 高水位跟踪（event_batch） */
  const trackSeq = (taskId: string, f: { type: string; events?: Array<{ seq?: unknown }> }): void => {
    if (f.type !== 'event_batch') return;
    for (const ev of f.events ?? []) {
      const seq = Number(ev.seq);
      if (Number.isInteger(seq) && seq >= 0) maxEventSeq.set(taskId, Math.max(maxEventSeq.get(taskId) ?? 0, seq));
    }
  };

  /**
   * 捕获回滚上下文（cancel 帧/interruptAll 时同步执行——先于 runTask finally 清理活动 Map）。
   * 帧序竞态裁定：cancel 帧与后续 force 帧之间 executor 可能已退出且 finally 已清理（TCP 分片 +
   * IO 事件序不可假设），故**任何 cancel 帧到达即捕获**入 interruptedContexts（强制升级回滚按
   * 帧 tasks 范围取用，范围外条目不消费不误滚）；FIFO 上限防长期累积（消费即删 + 超限淘汰最旧）。
   */
  const ROLLBACK_CTX_CAP = 50;
  const captureInterrupted = (taskId: string): void => {
    const workdir = activeWorkdirs.get(taskId);
    if (workdir === undefined) return;
    interruptedContexts.set(taskId, {
      workdir,
      baselineTree: activeBaselines.get(taskId) ?? null,
      baselineCommit: activeBaselineCommits.get(taskId) ?? null,
    });
    while (interruptedContexts.size > ROLLBACK_CTX_CAP) {
      const oldest = interruptedContexts.keys().next().value;
      if (oldest === undefined) break;
      interruptedContexts.delete(oldest);
    }
  };

  /** 活动任务 id（非 chat）：与 hello running_tasks 申报同源（runningExecutions ∪ questionTasks）——
   *  强制升级回滚兜底范围（孤儿对账修复：持久化残留活动状态不进回滚范围，见 force-scope.ts） */
  const liveTaskIds = (): string[] => [...new Set([...runningExecutions, ...questionTasks])].filter((k) => !k.startsWith('chat-'));

  /** 任务本地活动状态清理（全部活动 Map + 落盘）——强制升级回滚完成后成对清理：任务在 hub 侧已
   *  终止态，残留活动状态会致 answer 路径陈旧接续 run / 下次强制升级重复回滚（T-49 孤儿事故复发路径） */
  const purgeActiveState = (taskId: string): void => {
    const wtDir = activeWorkdirs.get(taskId);
    const mainRepo = taskIntegrations.get(taskId)?.mainRepo;
    activeWorkdirs.delete(taskId);
    activeSessions.delete(taskId);
    activeBaselines.delete(taskId);
    activeBaselineCommits.delete(taskId);
    questionTasks.delete(taskId);
    taskChatIds.delete(taskId);
    taskInjectors.delete(taskId);
    taskIntegrations.delete(taskId);
    syncActiveState();
    // T-114 worktree 清理：强制升级回滚完成后 / 孤儿活动状态清理——两场景 worktree 均无保留价值
    // （回滚已恢复基线；孤儿 = hub 侧终止态残留）。fire-and-forget，失败日志留痕人工清理
    if (wtDir && mainRepo && isWorktreePath(confDir, wtDir)) {
      void removeTaskWorktree({ mainRepo, dir: wtDir }).then((removed) => {
        if (!removed) console.error(`[taskrelay-agent] worktree removal failed (${wtDir}); clean via git worktree list/remove`);
      });
    }
  };

  /** interruptAll 时冻结的回滚范围（rollbackInterrupted 消费——回滚时 executor 已退出、
   *  runningExecutions 已空，活动范围必须在中断时刻定格；消费即清零防跨帧串用） */
  let forceRollbackScope: string[] | null = null;

  /** 回滚结果写任务线程事件（详情页时间线 = 回滚状态数据源；status 事件 payload.text 直读） */
  const sendRollbackEvent = (taskId: string, phase: 'rollback_done' | 'rollback_failed' | 'rollback_skipped', text: string): void => {
    conn.send({ type: 'event_batch', task_id: taskId, events: [{ seq: nextEventSeq(taskId), type: 'status', payload: { phase, text } }] });
  };

  /** 单任务回滚（§7 模块消费）：取捕获上下文 → rollbackTaskChanges → 线程事件 + 日志；返回供强制升级裁定 */
  const rollbackFromContext = async (taskId: string): Promise<InterruptedRollbackResult> => {
    const ctx = interruptedContexts.get(taskId);
    interruptedContexts.delete(taskId);
    if (!ctx) {
      sendRollbackEvent(taskId, 'rollback_skipped', '跳过回滚：本地无该任务活动状态（上下文不可得）');
      return { taskId, ok: true, summary: '无回滚上下文（跳过）' };
    }
    const res = await rollbackTaskChanges({ workdir: ctx.workdir, baselineTree: ctx.baselineTree, baselineCommit: ctx.baselineCommit });
    const phase = res.skipped !== undefined ? 'rollback_skipped' : res.ok ? 'rollback_done' : 'rollback_failed';
    sendRollbackEvent(taskId, phase, res.summary);
    console.error(`[taskrelay-agent] rollback ${taskId} [${phase}]: ${res.summary}`);
    return { taskId, ok: res.ok, summary: res.summary };
  };

  /** 推送升级通道（§6/§8/§10 入口 B）：drain 门禁查询源 = runningExecutions；强制闭环 = interruptAll + rollbackInterrupted */
  const channel = new UpgradeChannel({
    httpBase,
    agentToken: cfg.agent_token,
    npmRoot: resolveNpmRoot(),
    confDir,
    send: (f) => conn.send(f),
    log: (m) => console.error(`[taskrelay-agent] upgrade: ${m}`),
    // T-131 Manager 形态（TASKRELAY_MANAGER=1 由 Manager spawn worker 注入）：换包后以专用退出码
    // 75 自退，Manager 监督重启全部 worker（机器级 dist 共享，升级影响同机全 worker）；
    // 单实例形态缺省 restartAgent（systemd/launchctl/schtasks 三平台）不变
    restartImpl:
      process.env.TASKRELAY_MANAGER === '1'
        ? () => {
            setTimeout(() => process.exit(75), 500); // 留帧发送窗口（upgrade_done 上行后再退）
            return { restarted: true };
          }
        : undefined,
    isBusy: () => runningExecutions.size > 0,
    busyRunning: () => [...runningExecutions].filter((k) => !k.startsWith('chat-')),
    busyChatCount: () => [...runningExecutions].filter((k) => k.startsWith('chat-')).length,
    interruptAll: (tasks?: string[]) => {
      // §8.1 中断在跑 executor（任务 + 聊天轮次）；同步捕获回滚上下文（先于 executor 退出清理）。
      // 范围对账（2026-12-26 孤儿执行态事故修复，force-scope.ts）：帧 tasks = hub 被取消任务集
      // （精确制）；兜底 = 仅活动申报源（runningExecutions ∪ questionTasks，与 hello 申报同源）——
      // 持久化残留（active-tasks.json）绝不进回滚范围，孤儿条目就地清理（hub 确认零活动任务 ⇒
      // 残留条目必为终止态孤儿：zombie_interrupt 不通知 agent / daemon 重启遗留 / 终态清理漏网）
      const res = resolveForceScope(tasks, liveTaskIds(), activeWorkdirs.keys());
      forceRollbackScope = res.scope;
      if (res.source === 'live-fallback') {
        console.error(`[taskrelay-agent] upgrade: force frame carries no task scope; rollback scope = live executions/questions [${res.scope.join(', ') || 'none'}]`);
        if (res.stale.length > 0) {
          console.error(`[taskrelay-agent] upgrade: stale persisted active state (hub-unknown orphan; pruned, NOT rolled back): ${res.stale.join(', ')}`);
          for (const taskId of res.stale) purgeActiveState(taskId);
        }
      }
      for (const taskId of res.scope) captureInterrupted(taskId);
      for (const controller of aborts.values()) controller.abort();
    },
    rollbackInterrupted: async (tasks?: string[]): Promise<InterruptedRollbackResult[]> => {
      // 范围 = 帧 tasks（被取消任务集）；兜底 = interruptAll 冻结的范围（中断时刻的活动申报源——
      // 回滚时 executor 已退出、runningExecutions 已空，不可再解析）。范围内任务无上下文（force
      // 帧迟到、executor 已退出且状态已清理）→ 报失败（通道侧中止升级，§8.4：宁可不上也不漏滚）
      const scope = tasks && tasks.length > 0 ? tasks : (forceRollbackScope ?? []);
      forceRollbackScope = null; // 消费即清零（防残留串用下一帧）
      const out: InterruptedRollbackResult[] = [];
      for (const taskId of scope) {
        if (!interruptedContexts.has(taskId)) captureInterrupted(taskId); // 帧略迟但 executor 未清理 → 实时补捕获
        if (interruptedContexts.has(taskId)) {
          out.push(await rollbackFromContext(taskId));
          // §8 对账：被回滚任务在 hub 侧已终止态 → 就地清理本地活动状态（与 cancel+rollback 清理成对；
          // 防下次强制升级重复回滚 / answer 路径陈旧接续 run——T-49 孤儿事故复发路径）
          purgeActiveState(taskId);
        } else {
          out.push({ taskId, ok: false, summary: `任务 ${taskId} 无回滚上下文（执行器已退出且状态已清理），回滚失败` });
        }
      }
      return out;
    },
  });
  let upgradeResumed = false;

  // T-131 先自报后连接（保序见上）；reportRepoPath 内部 try/catch 不阻断启动
  await reportRepoPath();
  const conn: AgentConnection = new AgentConnection({
    token: cfg.agent_token,
    // T-130：握手超时（缺省 15s）在 createWsTransport 收口——服务器半冻结（TCP 通、
    // TLS/Upgrade 挂）时超时掐断 → error→close → 退避重连接管，杜绝永久静默失联
    transportFactory: () =>
      createWsTransport(hubWsUrl, { headers: { authorization: `Bearer ${cfg.agent_token}` } }),
    log: (m) => console.error(`[taskrelay-agent] ${m}`),
    handlers: {
      getHello: () => ({
        protocol: 1,
        hostname: hostname(),
        // 版本真实化（docs/agent-upgrade.md §3）：构建期注入 dist/version.json（x.y.z[+sha]），弃硬编码
        version: readAgentVersion(),
        project_id: cfg.project_id,
        allowed_workdirs: cfg.allowed_workdirs,
        max_concurrency: cfg.max_concurrency,
        // T-55 假僵尸修复：申报 = 缓冲 ∪ 在跑执行器 ∪ question 等待（见 hello-state.ts）
        running_tasks: buildRunningDeclaration(conn.bufferedRunningTaskIds(), runningExecutions, questionTasks),
        completed_pending: conn.bufferedTerminalIds(),
        // §5 能力声明：可推送升级（hub 以 caps 判定推送/手动，不靠版本算术）；
        // T-136 managed = Manager 托管形态（TASKRELAY_MANAGER=1 由 Manager spawn worker 注入）
        caps: buildHelloCaps(process.env.TASKRELAY_MANAGER === '1'),
      }),
      onConnected: () => {
        /* flush + agent_ready 由连接层完成 */
        // §10 deferred 持久化：重启/重连后继续未完成升级（resumeOnStartup 幂等守卫兜底）
        if (!upgradeResumed) {
          upgradeResumed = true;
          void channel.resumeOnStartup();
        }
      },
      onDisconnected: () => {
        /* 本地任务续跑，事件入缓冲 */
      },
      onFrame: (frame) => {
        void handleFrame(frame);
      },
    },
  });

  async function handleFrame(frame: Record<string, unknown>): Promise<void> {
    switch (frame.type) {
      case 'assign': {
        // §10 drain 门禁：升级待执行期间不领新活（hub 派发排除为主闸，此为竞态兜底）
        if (channel.isDraining()) {
          conn.send({ type: 'ignored', task_id: String(frame.task_id), reason: 'already_running' });
          return;
        }
        const assign = frame as unknown as AssignFrame;
        try {
          assertWorkdirAllowed(assign.workdir, cfg.allowed_workdirs);
        } catch {
          conn.send({ type: 'fail', task_id: assign.task_id, reason: 'workdir_not_allowed' });
          return;
        }
        // T-131 本地仓库缺失派发即自动 clone（主优先、镜像回退；remotes 经 project-config REST）。
        // 已是 git 仓库幂等跳过（不碰本地更改）；clone 失败 fail 帧浮出（人工处置后重派）
        let remotes = await fetchRemotes();
        let repoRes = ensureRepoCloned(assign.workdir, remotes);
        if (!repoRes.ok && remotes.length === 0) {
          // 清单缓存空（hub 刚登记清单 worker 未感知）→ 强制刷新重试一次
          remotes = await fetchRemotes(true);
          repoRes = ensureRepoCloned(assign.workdir, remotes);
        }
        if (!repoRes.ok) {
          conn.send({ type: 'fail', task_id: assign.task_id, reason: 'repo_unavailable', detail: repoRes.error });
          return;
        }
        if (repoRes.cloned_from) console.error(`[taskrelay-agent] cloned ${assign.workdir} from ${repoRes.cloned_from}`);
        const lock = new WorkdirLock(assign.workdir);
        const lockAcquired = lock.tryAcquire();
        /** 实际执行 cwd：原地执行 = assign.workdir（主仓，legacy 行为）；worktree 模式 = 独立 worktree */
        let execWorkdir = assign.workdir;
        /** worktree 模式上下文（T-114）：null = 原地执行（无合并队列/无 worktree 清理） */
        let wtInfo: { dir: string; mainRepo: string } | null = null;
        if (!lockAcquired) {
          /* T-114 单 Agent 多任务并行：主仓锁被占（同项目并发任务）→ 不再拒收，改为从
           * origin/<merge_branch>（切点=落点单主干）切独立 worktree 到自管根并行执行。
           * 合入配置经 REST 拉取（assign 帧契约冻结）；拉取失败/创建失败（基座分支缺失/
           * 磁盘满）回退旧语义 ignored{already_running}——hub 任务①兜底 requeue 回 pending。 */
          const pcfg = await fetchProjectConfig();
          if (!pcfg) {
            conn.send({ type: 'ignored', task_id: assign.task_id, reason: 'already_running' });
            return;
          }
          try {
            const wt = await createTaskWorktree({
              mainRepo: assign.workdir,
              taskId: assign.task_id,
              mergeBranch: pcfg.merge_branch,
              root: worktreesRoot(confDir),
            });
            execWorkdir = wt.path;
            wtInfo = { dir: wt.path, mainRepo: assign.workdir };
            taskIntegrations.set(assign.task_id, {
              mainRepo: assign.workdir,
              branch: wt.branch,
              mergeBranch: pcfg.merge_branch,
              ...(pcfg.test_command ? { testCommand: pcfg.test_command } : {}),
            });
            // 集成信息随活动状态落盘在 session 就绪（started 帧 → syncActiveState）时生效——
            // 彼时 taskIntegrations 已登记，重启后 answer 接续仍可合并
            console.error(
              `[taskrelay-agent] worktree ready ${wt.path} (branch ${wt.branch} @ ${wt.cutPoint.slice(0, 8)} → merge origin/${pcfg.merge_branch})`,
            );
          } catch (err) {
            console.error(`[taskrelay-agent] worktree setup failed (${assign.task_id}): ${err instanceof Error ? err.message : err}`);
            conn.send({ type: 'ignored', task_id: assign.task_id, reason: 'already_running' });
            return;
          }
        }
        // 任务图片附件：下载落盘到自管根（task-inputs/<task_id>，不污染 workdir git 状态），本地路径烘入 prompt
        let prompt = assign.prompt;
        if (assign.attachments && assign.attachments.length > 0) {
          const dl = await downloadTaskImages(
            { hubHttpBase: httpBase, agentToken: cfg.agent_token, cache: attachCache },
            { taskId: assign.task_id, attachments: assign.attachments, destDir: join(confDir, 'task-inputs', assign.task_id) },
          );
          if (!dl.ok) {
            if (lockAcquired) lock.release();
            conn.send({ type: 'fail', task_id: assign.task_id, reason: 'executor_error', detail: `image_download_failed: ${dl.code}` });
            return;
          }
          if (dl.paths.length > 0) {
            prompt = `【任务参考图片】已下载到本地路径，用 Read 工具查看：\n${dl.paths.map((p) => `- ${p}`).join('\n')}\n\n${assign.prompt}`;
          }
        }
        activeWorkdirs.set(assign.task_id, execWorkdir);
        // T-γ 伴随会话：登记 chat_id（answer 接续 run 经此携带；无 chat_id 不登记——零进度行为）
        if (assign.chat_id) taskChatIds.set(assign.task_id, assign.chat_id);
        // T-δ 注入桥：daemon 级取或懒建（跨 run 复用——重排队/接续场景桥存续冲刷持有注入）；
        // 始终建桥（执行器开双向 stdin，等待期间到达的注入可写入）
        const injectBridge = injectBridgeFor(assign.task_id);
        // question→answer 接续（bugreport-diff-snapshot-staleness.md §7 断链修复）：run 以 question 帧
        // 结束时保留 workdir/session 供 answer 帧接续 run 使用；仅非 question 退出才清理
        let endedInQuestion = false;
        /** 合并成功标记（T-114）：complete 帧已发出 = 合并队列推送成功 → worktree 可删 */
        let mergedOk = false;
        runningExecutions.add(assign.task_id); // drain 门禁：在跑执行器登记
        void runTask(
          {
            send: (f) => {
              trackSeq(assign.task_id, f);
              if (f.type === 'started') {
                activeSessions.set(String(f.task_id), String(f.session_id));
                syncActiveState(); // session 就绪即落盘（question 前崩溃/重启也能接续）
                conn.send({ ...f, permission_mode: cfg.permission_mode }); // N5 审计快照
                return;
              }
              if (f.type === 'question') {
                endedInQuestion = true;
                questionTasks.add(String(f.task_id)); // 申报防 hub 误杀 waiting_confirm（answer 接续/终态时移除）
              }
              // 终态帧 → 清理基线记忆（question 非终态，保留给 answer 接续复用）
              if (f.type === 'complete' || f.type === 'fail' || f.type === 'cancelled_ack') {
                if (f.type === 'complete') mergedOk = true; // T-114：complete = 合并推送成功（worktree 删除判据之一）
                activeBaselines.delete(String(f.task_id));
                activeBaselineCommits.delete(String(f.task_id));
                questionTasks.delete(String(f.task_id));
                taskChatIds.delete(String(f.task_id));
                taskInjectors.delete(String(f.task_id)); // T-δ：桥随终态卸载（后续帧无活动任务可依）
              }
              conn.send(f);
            },
          },
          { ...assign, workdir: execWorkdir, prompt, permission_mode: assign.permission_mode ?? cfg.permission_mode, timeout_s: assign.timeout_s ?? cfg.task_timeout_s, max_budget_usd: assign.max_budget_usd ?? cfg.max_budget_usd, injector: injectBridge },
          depsFor(assign.task_id, integrationFor(assign.task_id)),
        ).finally(() => {
          void (async () => {
            runningExecutions.delete(assign.task_id);
            // §9 取消并回滚：executor 进程退出后才动 git（cancel+rollback 帧路径；workdir 锁仍持有——回滚期禁新执行）
            const didRollback = rollbackPendingTasks.delete(assign.task_id);
            if (didRollback) await rollbackFromContext(assign.task_id);
            if (lockAcquired) lock.release(); // worktree 模式未持主仓锁（各任务 worktree 天然互斥）
            aborts.delete(assign.task_id);
            /* T-114 worktree 生命周期：仅「合并成功（complete 已发出）」与「取消+回滚完成（已恢复
             * 基线，无保留价值）」删除；question（待 answer 接续）/合并耗尽（人工兜底，变更保留）/
             * fail·取消不回滚（变更保留供查验，与原地执行失败留变更语义一致）均保留 */
            if (wtInfo && !endedInQuestion && (mergedOk || didRollback)) {
              const removed = await removeTaskWorktree(wtInfo);
              if (!removed) console.error(`[taskrelay-agent] worktree removal failed (${wtInfo.dir}); clean via git worktree list/remove`);
            }
            if (!endedInQuestion) {
              activeWorkdirs.delete(assign.task_id);
              activeSessions.delete(assign.task_id);
              taskIntegrations.delete(assign.task_id); // 集成信息随终态清理（合并已消费完毕；question 保留待 answer）
              syncActiveState(); // 终态清理落盘（基线已在终态帧 send 时删除）
            }
          })();
        });
        return;
      }
      case 'answer': {
        // §10 drain 门禁：升级待执行期间不启动接续 run（hub 已置 running → ignored{unknown_task} 置 interrupted 浮出）
        if (channel.isDraining()) {
          questionTasks.delete(String(frame.task_id)); // 接续被拒 → 移出申报（防 hub 下次对账把 interrupted 任务复活）
          conn.send({ type: 'ignored', task_id: String(frame.task_id), reason: 'unknown_task' });
          return;
        }
        const taskId = String(frame.task_id);
        const sessionId = activeSessions.get(taskId);
        const workdir = activeWorkdirs.get(taskId);
        if (!sessionId || !workdir) {
          conn.send({ type: 'ignored', task_id: taskId, reason: 'unknown_task' });
          return;
        }
        const content = String(frame.option ?? frame.content ?? '');
        /* T-114：worktree 模式判别与集成上下文快照——接续 run 完成同样进合并队列
         * （integrationFor 经 taskIntegrations 登记，重启后由落盘恢复）；终态帧 wrapper
         * 先删 activeWorkdirs，worktree 清理判据须在 runTask 前定格 */
        const wasWorktree = isWorktreePath(confDir, workdir);
        const wtMainRepo = taskIntegrations.get(taskId)?.mainRepo;
        let answerEndedInQuestion = false;
        let mergedOk = false;
        runningExecutions.add(taskId);
        void runTask(
          {
            send: (f) => {
              trackSeq(taskId, f);
              if (f.type === 'question') {
                answerEndedInQuestion = true;
                questionTasks.add(taskId); // 接续 run 再次 question → 继续申报
              }
              if (f.type === 'complete' || f.type === 'fail' || f.type === 'cancelled_ack') {
                if (f.type === 'complete') mergedOk = true; // T-114：complete = 合并推送成功（worktree 删除判据之一）
                activeBaselines.delete(String(f.task_id));
                activeBaselineCommits.delete(String(f.task_id));
                // 接续 run 终态 → 清理 workdir/session（与 assign 路径 question 退出时的保留成对）
                activeWorkdirs.delete(String(f.task_id));
                activeSessions.delete(String(f.task_id));
                questionTasks.delete(String(f.task_id));
                taskChatIds.delete(String(f.task_id)); // T-γ 伴随会话登记随终态清理
                taskInjectors.delete(String(f.task_id)); // T-δ 桥随终态卸载
                syncActiveState(); // 清理落盘（接续 run 再次 question 则无变更、无需落盘）
              }
              // 接续 run 再次 question → 保留，等待下一次 answer（支持多轮追问）
              conn.send(f);
            },
          },
          {
            task_id: taskId,
            prompt: content,
            workdir,
            session_id: sessionId,
            permission_mode: cfg.permission_mode,
            timeout_s: cfg.task_timeout_s,
            max_budget_usd: cfg.max_budget_usd,
            // T-γ 伴随会话：answer 接续 run 无 assign 帧——经 taskChatIds 映射携带 chat_id 续传里程碑
            ...(taskChatIds.has(taskId) ? { chat_id: taskChatIds.get(taskId) } : {}),
            // T-δ：接续 run 复用/懒建注入桥（waiting_confirm 期间持有的注入在本轮 attach 冲刷）
            injector: injectBridgeFor(taskId),
          },
          depsFor(taskId, integrationFor(taskId)),
        ).finally(() => {
          runningExecutions.delete(taskId);
          // 接续 run 期间被 cancel+rollback：同 assign 路径（executor 退出后回滚）
          void (async () => {
            const didRollback = rollbackPendingTasks.delete(taskId);
            if (didRollback) await rollbackFromContext(taskId);
            // T-114 worktree 生命周期：同 assign 路径口径（仅合并成功/取消+回滚完成删除，余保留）
            if (wasWorktree && wtMainRepo && !answerEndedInQuestion && (mergedOk || didRollback)) {
              const removed = await removeTaskWorktree({ mainRepo: wtMainRepo, dir: workdir });
              if (!removed) console.error(`[taskrelay-agent] worktree removal failed (${workdir}); clean via git worktree list/remove`);
            }
            if (!answerEndedInQuestion) taskIntegrations.delete(taskId);
          })();
        });
        return;
      }
      /* ---------- 需求沟通聊天回合（纯对话：无标记行解析/成果裁定/git 提交；独立聊天线程——
         不取 workdir 文件锁，与同仓库任务执行并发，安全兜底 = 只读硬约束，见 handleChatAssign；
         图片附件下载至仓库外 chat-inputs/<chat_id>-<message_id>，回合结束清理） ---------- */
      case 'chat_assign': {
        const chatAssign = frame as unknown as ChatAssignFrame;
        // T-131 聊天线程 workdir 同走本地仓库保障（缺失自动 clone；失败 chat_fail 浮出——
        // reason 枚举钉死，细节走 detail）
        const chatRepo = ensureRepoCloned(chatAssign.workdir, await fetchRemotes());
        if (!chatRepo.ok) {
          conn.send({
            type: 'chat_fail',
            chat_id: chatAssign.chat_id,
            message_id: chatAssign.message_id,
            reason: 'executor_error',
            detail: `repo_unavailable: ${chatRepo.error}`,
          });
          return;
        }
        void handleChatAssign({ send: (f) => conn.send(f) }, chatAssign, {
          isDraining: () => channel.isDraining(),
          assertWorkdirAllowed: (dir) => assertWorkdirAllowed(dir, cfg.allowed_workdirs),
          makeQuery,
          onRunStart: (key) => runningExecutions.add(key), // drain 门禁：在跑聊天轮次登记
          onRunEnd: (key) => {
            runningExecutions.delete(key);
            aborts.delete(key);
            cancelledChats.delete(key); // T-137 中断请求登记清理（防同会话下一回合误取消）
          },
          isCancelled: (key) => cancelledChats.has(key),
          permissionMode: PERMISSION_MAP[cfg.permission_mode] ?? 'dontAsk',
          allowDangerouslySkipPermissions: cfg.permission_mode === 'bypass',
          sdkOptions: machineSdkOptions(),
          defaultTimeoutS: cfg.task_timeout_s,
          idleTimeoutS: cfg.idle_timeout_s, // T-102 双轨超时：聊天回合同活性熔断轨道
          downloadImages: ({ chatId, messageId, images }) =>
            downloadChatImages(
              { hubHttpBase: httpBase, agentToken: cfg.agent_token, cache: attachCache },
              { images, destDir: join(confDir, 'chat-inputs', `${chatId}-${messageId}`) },
            ),
          cleanupImages: (chatId, messageId) => {
            void rm(join(confDir, 'chat-inputs', `${chatId}-${messageId}`), { recursive: true, force: true }).catch(() => undefined);
          },
        });
        return;
      }
      /* ---------- T-δ 执行中用户指令注入：hub 确认注入后下发（断线对账重发同入口，按
         *  message_id 幂等）——桥写入在跑执行器 stdin（回合边界生效）或持有待下一轮 run；
         *  无活动任务状态（任务已终态/本机无此任务）→ ack dropped（hub 收敛状态） ---------- */
      /* ---------- T-137 聊天回合中断：hub 下发 chat_cancel（web 中断按钮经 REST 校验后转发）→
         登记中断请求 + abort 当前回合 CLI 控制器（key=`chat-<chat_id>`）；runChat 经 isCancelled
         感知后回 chat_cancelled（partial 原文 + session_id）。仅在跑回合登记（runningExecutions
         覆盖 onRunStart→makeQuery 登记窗口）——无在跑回合的帧忽略：防登记残留致同会话下一
         回合起跑即误取消（hub 侧行已 cancelled 自洽，无 partial 可丢） ---------- */
      case 'chat_cancel': {
        const chatKey = `chat-${Number(frame.chat_id)}`;
        if (runningExecutions.has(chatKey)) {
          cancelledChats.add(chatKey);
          aborts.get(chatKey)?.abort();
        }
        return;
      }
      case 'task_inject': {
        handleTaskInjectFrame(frame as never as { task_id: string; message_id: number; content: string }, {
          getBridge: (taskId) => taskInjectors.get(taskId),
          // 任务存活（在跑/等待 answer 接续）但无桥（waiting_confirm 窗口/桥已卸载竞态）→ 懒建持有
          isTaskActive: (taskId) => activeWorkdirs.has(taskId),
          createBridge: (taskId) => injectBridgeFor(taskId),
          ackDropped: (taskId, item, reason) => injectAck(taskId)(item, 'dropped', reason),
        });
        return;
      }
      case 'cancel': {
        const taskId = String(frame.task_id);
        // 到达即捕获回滚上下文（帧序竞态裁定见 captureInterrupted 注释：force 回滚按帧 tasks
        // 范围取用；普通取消条目留存无害——范围外不消费，FIFO 上限兜底）
        captureInterrupted(taskId);
        if (frame.rollback === true) {
          // §9 取消并回滚：在跑任务 → abort 后待 executor 退出回滚（runTask finally）；
          // waiting_confirm（无 executor）→ 立即回滚
          if (aborts.has(taskId)) {
            rollbackPendingTasks.add(taskId);
            aborts.get(taskId)?.abort();
          } else {
            // T-114：worktree 路径与主仓先定格（下方清理先删 activeWorkdirs）
            const wtDir = activeWorkdirs.get(taskId);
            const wtMainRepo = taskIntegrations.get(taskId)?.mainRepo;
            void rollbackFromContext(taskId).then(() => {
              // 任务已取消（hub 侧终止态）：清理活动状态（与 runTask finally 路径成对）
              activeWorkdirs.delete(taskId);
              activeSessions.delete(taskId);
              activeBaselines.delete(taskId);
              activeBaselineCommits.delete(taskId);
              taskInjectors.delete(taskId); // T-δ 桥随任务取消卸载
              taskIntegrations.delete(taskId);
              syncActiveState();
              // T-114：worktree 任务取消+回滚完成 → 删 worktree（已恢复基线，无保留价值；
              // 在跑任务路径的对应清理在 runTask finally——didRollback 判据）
              if (wtDir && wtMainRepo && isWorktreePath(confDir, wtDir)) {
                void removeTaskWorktree({ mainRepo: wtMainRepo, dir: wtDir }).then((removed) => {
                  if (!removed) console.error(`[taskrelay-agent] worktree removal failed (${wtDir}); clean via git worktree list/remove`);
                });
              }
            });
          }
          return;
        }
        aborts.get(taskId)?.abort();
        return;
      }
      /* ---------- T-113 清除附件缓存：hub 下发（Agents 页按钮）→ 删 attach-cache 目录 → 回 ack ---------- */
      case 'cache_clear': {
        await handleCacheClearFrame((f) => conn.send(f), attachCache);
        return;
      }
      case 'repo_sync': {
        // T-131 Web 手动重 clone 兜底：hub 下发 workdir 三级链解析值 + 远程清单；
        // 幂等 ensureRepo（缺失 clone、已是 git 仓库跳过不碰本地更改）；结果日志浮出（无 ack 通道）
        const workdir = String(frame.workdir ?? '');
        const remotes = Array.isArray(frame.remotes) ? frame.remotes.filter((x): x is string => typeof x === 'string' && x.length > 0) : [];
        const res = ensureRepoCloned(workdir, remotes);
        console.error(
          res.ok
            ? `[taskrelay-agent] repo_sync ok ${workdir}${res.cloned_from ? ` (cloned from ${res.cloned_from})` : ' (already present)'}`
            : `[taskrelay-agent] repo_sync failed ${workdir}: ${res.error}`,
        );
        return;
      }
      case 'upgrade': {
        // §6 推送升级：受理 → drain/强制闭环 → 执行（§10 核心复用 upgrade.ts）；通道内部幂等与串行化
        void channel.onUpgradeFrame({
          version: String(frame.version ?? ''),
          src: String(frame.src ?? ''),
          sha256: String(frame.sha256 ?? ''),
          ...(frame.force === true ? { force: true } : {}),
          // §8 回滚范围精确制：帧携带被取消任务集（force 帧专属）
          ...(Array.isArray(frame.tasks) ? { tasks: frame.tasks.map((t) => String(t)) } : {}),
        });
        return;
      }
      default:
        return;
    }
  }

  conn.start();
  console.error(`[taskrelay-agent] connected to ${cfg.hub_url} (project ${cfg.project_id})`);
}

main().catch((err) => {
  console.error('[taskrelay-agent] fatal:', err instanceof Error ? err.message : err);
  process.exit(1);
});