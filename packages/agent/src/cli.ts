import { hostname } from 'node:os';
import { chmodSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { WebSocket } from 'ws';
import { query as sdkQuery } from '@anthropic-ai/claude-agent-sdk';
import { assertWorkdirAllowed, loadConfig } from './config.js';
import { AgentConnection, type Transport } from './ws-client.js';
import { runTask, PERMISSION_MAP, type AssignFrame, type RunnerDeps } from './runner.js';
import { runChat } from './chat-runner.js';
import { captureBaseline, captureChanges, commitAndPush } from './git.js';
import { WorkdirLock } from './queue.js';
import { uploadArtifactFile } from './uploader.js';
import { cliQuery, resolveClaudeCli } from './cli-executor.js';
import { downloadTaskImages } from './attachments.js';

/**
 * Agent 守护进程入口（deploy/agent-install.sh 安装为 systemd 服务）。
 * 接线：config → WS 连接（断线缓冲）→ runner（SDK 无头执行）→ 事件/终态回传。
 */

import { normalizeHub } from './hub-url.js';
import { materializeClaudeSettings } from './claude-settings.js';
import { loadEnvFile } from './env-file.js';
import { ActiveStateStore, type ActiveTaskState } from './active-state.js';
import { readAgentVersion } from './version.js';

async function main(): Promise<void> {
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

  // T-28 缺口 B：活动任务状态盘上持久化——daemon 重启后 answer 帧仍能找回 session/workdir
  // 接续 run（此前内存 Map 随重启丢失 → ignored{unknown_task} → 任务卡 running 无 surfaced）
  const activeStateStore = new ActiveStateStore(join(confDir, 'active-tasks.json'));
  const loadedState = activeStateStore.load();
  if (loadedState.error) console.error(`[taskrelay-agent] active-tasks.json unreadable (${loadedState.error}); starting with empty state`);
  for (const [taskId, st] of loadedState.states) {
    activeSessions.set(taskId, st.session_id);
    activeWorkdirs.set(taskId, st.workdir);
    activeBaselines.set(taskId, st.baseline);
  }
  /** 三个活动 Map → 单文件落盘（原子写；失败记日志不致命——持久化是增强不是运行前提） */
  const syncActiveState = (): void => {
    try {
      const states = new Map<string, ActiveTaskState>();
      for (const [taskId, sessionId] of activeSessions) {
        states.set(taskId, { session_id: sessionId, workdir: activeWorkdirs.get(taskId) ?? '', baseline: activeBaselines.get(taskId) ?? null });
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
  /** query 工厂（任务/聊天共用）：abort controller 按 key 注册（任务 key=task_id 供 cancel 帧；聊天 key=chat-<id>） */
  const makeQuery =
    (key: string) =>
    (options: Record<string, unknown>): AsyncGenerator<unknown> => {
      const controller = (options as { abortController?: AbortController }).abortController;
      if (controller) aborts.set(key, controller);
      if (cfg.executor_backend === 'sdk') return sdkQuery(options as never) as AsyncGenerator<unknown>;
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
        extraArgs: cfg.claude_extra_args,
        abortController: controller,
        binary: cliBinary,
      }) as AsyncGenerator<unknown>;
    };
  const depsFor = (taskId: string): RunnerDeps => ({
    query: makeQuery(taskId),
    followups,
    captureChanges,
    captureBaseline: async (workdir) => {
      if (!activeBaselines.has(taskId)) {
        activeBaselines.set(taskId, await captureBaseline(workdir));
        syncActiveState(); // 基线随活动状态落盘——重启后接续 run 复用原基线（成果裁定不漏前半段变更）
      }
      return activeBaselines.get(taskId) ?? null;
    },
    commitAndPush,
    uploadArtifact: (input) => uploadArtifactFile({ hubHttpBase: httpBase, agentToken: cfg.agent_token }, input),
    sdkOptions: machineSdkOptions(),
  });

  const conn: AgentConnection = new AgentConnection({
    token: cfg.agent_token,
    transportFactory: () =>
      new WebSocket(hubWsUrl, { headers: { authorization: `Bearer ${cfg.agent_token}` } }) as unknown as Transport,
    handlers: {
      getHello: () => ({
        protocol: 1,
        hostname: hostname(),
        // 版本真实化（docs/agent-upgrade.md §3）：构建期注入 dist/version.json（x.y.z[+sha]），弃硬编码
        version: readAgentVersion(),
        project_id: cfg.project_id,
        allowed_workdirs: cfg.allowed_workdirs,
        max_concurrency: cfg.max_concurrency,
        running_tasks: conn.bufferedRunningTaskIds(),
        completed_pending: conn.bufferedTerminalIds(),
      }),
      onConnected: () => {
        /* flush + agent_ready 由连接层完成 */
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
        const assign = frame as unknown as AssignFrame;
        try {
          assertWorkdirAllowed(assign.workdir, cfg.allowed_workdirs);
        } catch {
          conn.send({ type: 'fail', task_id: assign.task_id, reason: 'workdir_not_allowed' });
          return;
        }
        const lock = new WorkdirLock(assign.workdir);
        if (!lock.tryAcquire()) {
          conn.send({ type: 'ignored', task_id: assign.task_id, reason: 'already_running' });
          return;
        }
        // 任务图片附件：下载落盘到自管根（task-inputs/<task_id>，不污染 workdir git 状态），本地路径烘入 prompt
        let prompt = assign.prompt;
        if (assign.attachments && assign.attachments.length > 0) {
          const dl = await downloadTaskImages(
            { hubHttpBase: httpBase, agentToken: cfg.agent_token },
            { taskId: assign.task_id, attachments: assign.attachments, destDir: join(confDir, 'task-inputs', assign.task_id) },
          );
          if (!dl.ok) {
            lock.release();
            conn.send({ type: 'fail', task_id: assign.task_id, reason: 'executor_error', detail: `image_download_failed: ${dl.code}` });
            return;
          }
          if (dl.paths.length > 0) {
            prompt = `【任务参考图片】已下载到本地路径，用 Read 工具查看：\n${dl.paths.map((p) => `- ${p}`).join('\n')}\n\n${assign.prompt}`;
          }
        }
        activeWorkdirs.set(assign.task_id, assign.workdir);
        // question→answer 接续（bugreport-diff-snapshot-staleness.md §7 断链修复）：run 以 question 帧
        // 结束时保留 workdir/session 供 answer 帧接续 run 使用；仅非 question 退出才清理
        let endedInQuestion = false;
        void runTask(
          {
            send: (f) => {
              if (f.type === 'started') {
                activeSessions.set(String(f.task_id), String(f.session_id));
                syncActiveState(); // session 就绪即落盘（question 前崩溃/重启也能接续）
                conn.send({ ...f, permission_mode: cfg.permission_mode }); // N5 审计快照
                return;
              }
              if (f.type === 'question') endedInQuestion = true;
              // 终态帧 → 清理基线记忆（question 非终态，保留给 answer 接续复用）
              if (f.type === 'complete' || f.type === 'fail' || f.type === 'cancelled_ack') activeBaselines.delete(String(f.task_id));
              conn.send(f);
            },
          },
          { ...assign, prompt, permission_mode: assign.permission_mode ?? cfg.permission_mode, timeout_s: assign.timeout_s ?? cfg.task_timeout_s, max_budget_usd: assign.max_budget_usd ?? cfg.max_budget_usd },
          depsFor(assign.task_id),
        ).finally(() => {
          lock.release();
          aborts.delete(assign.task_id);
          if (!endedInQuestion) {
            activeWorkdirs.delete(assign.task_id);
            activeSessions.delete(assign.task_id);
            syncActiveState(); // 终态清理落盘（基线已在终态帧 send 时删除）
          }
        });
        return;
      }
      case 'answer': {
        const taskId = String(frame.task_id);
        const sessionId = activeSessions.get(taskId);
        const workdir = activeWorkdirs.get(taskId);
        if (!sessionId || !workdir) {
          conn.send({ type: 'ignored', task_id: taskId, reason: 'unknown_task' });
          return;
        }
        const content = String(frame.option ?? frame.content ?? '');
        void runTask(
          {
            send: (f) => {
              if (f.type === 'complete' || f.type === 'fail' || f.type === 'cancelled_ack') {
                activeBaselines.delete(String(f.task_id));
                // 接续 run 终态 → 清理 workdir/session（与 assign 路径 question 退出时的保留成对）
                activeWorkdirs.delete(String(f.task_id));
                activeSessions.delete(String(f.task_id));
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
          },
          depsFor(taskId),
        );
        return;
      }
      /* ---------- 需求沟通聊天回合（纯对话：无标记行解析/成果裁定/git 提交；与任务同 workdir 文件锁互斥） ---------- */
      case 'chat_assign': {
        const chatId = Number(frame.chat_id);
        const messageId = Number(frame.message_id);
        const chatWorkdir = String(frame.workdir ?? '');
        const failChat = (reason: string, detail?: string): void => {
          conn.send({ type: 'chat_fail', chat_id: chatId, message_id: messageId, reason, ...(detail ? { detail } : {}) });
        };
        try {
          assertWorkdirAllowed(chatWorkdir, cfg.allowed_workdirs);
        } catch {
          failChat('workdir_not_allowed');
          return;
        }
        const lock = new WorkdirLock(chatWorkdir);
        if (!lock.tryAcquire()) {
          // 同 workdir 有任务/聊天在执行：拒本轮（用户稍后重发；Hub pending 回合由懒过期兜底）
          failChat('busy');
          return;
        }
        const key = `chat-${chatId}`;
        void runChat(
          { send: (f) => conn.send(f) },
          {
            chat_id: chatId,
            message_id: messageId,
            prompt: String(frame.prompt ?? ''),
            workdir: chatWorkdir,
            session_id: typeof frame.session_id === 'string' ? frame.session_id : undefined,
            timeout_s: typeof frame.timeout_s === 'number' ? frame.timeout_s : cfg.task_timeout_s,
          },
          {
            query: makeQuery(key),
            permissionMode: PERMISSION_MAP[cfg.permission_mode] ?? 'dontAsk',
            allowDangerouslySkipPermissions: cfg.permission_mode === 'bypass',
            sdkOptions: machineSdkOptions(),
          },
        ).finally(() => {
          lock.release();
          aborts.delete(key);
        });
        return;
      }
      case 'cancel': {
        aborts.get(String(frame.task_id))?.abort();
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