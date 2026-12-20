import { parseMarkers, resolveOutcome, type SplitSpec } from '@taskrelay/shared';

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
}

export interface RunnerDeps {
  /** SDK query 注入点（测试替身）；签名与 @anthropic-ai/claude-agent-sdk query 兼容 */
  query: (options: Record<string, unknown>) => AsyncGenerator<unknown>;
  followups: (publicId: string, items: SplitSpec[]) => Promise<void>;
  captureChanges: (workdir: string) => Promise<{ diff: string; commits: Array<{ sha: string; message: string }> } | null>;
  commitAndPush?: (workdir: string, message: string) => Promise<{ ok: boolean; reason?: string; sha?: string }>;
  /** FILE 标记产物上传（PRD F5）；缺省不上传（测试替身注入） */
  uploadArtifact?: (input: { taskId: string; workdir: string; filePath: string; kind: string }) => Promise<{ ok: boolean; code?: string }>;
  /** 机器级 SDK 选项透传（skills/plugins/mcpServers 等，来自 agent config）；并入 query options */
  sdkOptions?: Record<string, unknown>;
  now?: () => number;
}

export interface RunnerConn {
  send: (frame: SentFrame) => void;
}

const PERMISSION_MAP: Record<string, string> = {
  bypass: 'bypassPermissions',
  dontAsk: 'dontAsk',
  acceptEdits: 'acceptEdits',
};

/** 最小 env 白名单（security S-H1：不盲目 spread process.env） */
/** SDK env 为子进程环境「替换」而非合并：白名单透传模型认证变量（官方 Key / 网关 AUTH_TOKEN+BASE_URL /
 * 云厂商 Bedrock/Vertex）与基础路径变量；其余进程 env（git 凭据等）不外泄进 executor 子进程 */
const ENV_PREFIXES = ['ANTHROPIC_', 'CLAUDE_', 'AWS_', 'GOOGLE_', 'CLOUD_ML_'];
const ENV_EXACT = new Set(['PATH', 'HOME', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR']);

export function minimalEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (ENV_EXACT.has(k) || ENV_PREFIXES.some((p) => k.startsWith(p))) env[k] = v;
  }
  return env;
}

export async function runTask(conn: RunnerConn, assign: AssignFrame, deps: RunnerDeps): Promise<void> {
  const controller = new AbortController();
  let sessionId: string | null = assign.session_id ?? null;
  let seq = 0;
  let lastAssistantText = '';
  let startedSent = false;
  let settled = false;

  const sendEvent = (type: string, payload: Record<string, unknown>): void => {
    conn.send({ type: 'event_batch', task_id: assign.task_id, events: [{ seq: seq++, type, payload }] });
  };

  const timeoutMs = (assign.timeout_s ?? 0) * 1000;
  let timedOut = false;
  let timer: NodeJS.Timeout | null = null;
  if (timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
  }

  const aborted = new Promise<'abort'>((resolve) => {
    controller.signal.addEventListener('abort', () => resolve('abort'), { once: true });
  });

  const iterate = (async () => {
    const stream = deps.query({
      cwd: assign.workdir,
      resume: assign.session_id,
      permissionMode: PERMISSION_MAP[assign.permission_mode ?? 'dontAsk'] ?? 'dontAsk',
      allowDangerouslySkipPermissions: assign.permission_mode === 'bypass',
      permissionPrompts: 'none',
      includePartialMessages: true,
      // 显式三源：用户物化的 ~/.claude/settings.json（claude_settings_file）经 user 源生效
      settingSources: ['user', 'project', 'local'],
      maxBudgetUsd: assign.max_budget_usd,
      env: minimalEnv(),
      abortController: controller,
      // 机器级 knob（config：claude_skills/claude_plugins/claude_mcp）透传
      ...(deps.sdkOptions ?? {}),
    });
    for await (const msg of stream) {
      const m = msg as Record<string, unknown>;
      if (m.type === 'system' && m.subtype === 'init') {
        sessionId = String(m.session_id ?? sessionId);
        if (!startedSent) {
          startedSent = true;
          conn.send({ type: 'started', task_id: assign.task_id, session_id: sessionId });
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
            sendEvent('tool_use', { tool: String(block.name ?? ''), tool_use_id: block.id });
          }
        }
        continue;
      }
      if (m.type === 'result' && m.subtype === 'success') {
        const markers = parseMarkers(lastAssistantText);
        const outcome = resolveOutcome(markers);
        const changes = await deps.captureChanges(assign.workdir);
        if (outcome.kind === 'ask') {
          settled = true;
          conn.send({ type: 'question', task_id: assign.task_id, content: outcome.question, options: outcome.options.length >= 2 ? outcome.options : undefined });
          return;
        }
        // FILE 标记产物上传（PRD F5）；上传失败记 error 事件不阻断 complete
        if (outcome.kind === 'complete') {
          for (const file of outcome.files) {
            const kind = file.endsWith('.png') || file.endsWith('.jpg') || file.endsWith('.jpeg') || file.endsWith('.gif') || file.endsWith('.webp')
              ? 'screenshot'
              : file.endsWith('.html') || file.endsWith('.htm')
                ? 'html'
                : 'document';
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
        if (commits.length === 0 && deps.commitAndPush && assign.auto_commit_push !== false) {
          const pushRes = await deps.commitAndPush(assign.workdir, `taskrelay: ${assign.task_id}`);
          if (pushRes.ok && pushRes.sha) commits = [{ sha: pushRes.sha, message: `taskrelay: ${assign.task_id}` }];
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
    if (timeoutMs > 0) {
      await Promise.race([iterate, aborted]);
    } else {
      await iterate;
    }
  } catch (err) {
    if (timedOut || controller.signal.aborted) {
      settled = true;
      conn.send({ type: 'fail', task_id: assign.task_id, reason: 'timeout' });
    } else {
      settled = true;
      conn.send({ type: 'fail', task_id: assign.task_id, reason: 'executor_error', detail: err instanceof Error ? err.message : String(err) });
    }
  } finally {
    if (timer) clearTimeout(timer);
  }

  // race 分支：abort 先于迭代结束 → 定态（abort 后无 result，不等迭代器；真 SDK 由 abortController 杀子进程）
  if (!settled && timedOut) {
    conn.send({ type: 'fail', task_id: assign.task_id, reason: 'timeout' });
  } else if (!settled && controller.signal.aborted) {
    // Hub cancel 帧触发的 abort：回 cancelled_ack，不落 fail（终态由 Hub 置 cancelled）
    conn.send({ type: 'cancelled_ack', task_id: assign.task_id, killed: true });
  }
}