import { hostname } from 'node:os';
import { WebSocket } from 'ws';
import { query as sdkQuery } from '@anthropic-ai/claude-agent-sdk';
import { assertWorkdirAllowed, loadConfig } from './config.js';
import { AgentConnection, type Transport } from './ws-client.js';
import { runTask, type AssignFrame, type RunnerDeps } from './runner.js';
import { captureChanges, commitAndPush } from './git.js';
import { WorkdirLock, ensureLockDir } from './queue.js';
import { uploadArtifactFile } from './uploader.js';

/**
 * Agent 守护进程入口（deploy/agent-install.sh 安装为 systemd 服务）。
 * 接线：config → WS 连接（断线缓冲）→ runner（SDK 无头执行）→ 事件/终态回传。
 */

function httpBaseOf(hubUrl: string): string {
  return hubUrl.replace(/^wss:/, 'https:').replace(/^ws:/, 'http:');
}

async function main(): Promise<void> {
  const cfgPath = process.argv[2] ?? `${process.env.HOME ?? ''}/.taskrelay/config.json`;
  const res = loadConfig(cfgPath);
  if (!res.ok) {
    console.error(`[taskrelay-agent] config invalid at ${cfgPath}: ${res.errors.join(', ')}`);
    process.exit(1);
  }
  const cfg = res.config;

  const activeSessions = new Map<string, string>();
  const activeWorkdirs = new Map<string, string>();
  const aborts = new Map<string, AbortController>();

  const followups = async (publicId: string, items: Array<{ title: string; description?: string }>): Promise<void> => {
    const r = await fetch(`${httpBaseOf(cfg.hub_url)}/api/agent/tasks/${publicId}/followups`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-agent-key': `Bearer ${cfg.agent_token}` },
      body: JSON.stringify({ items }),
    });
    if (!r.ok) throw new Error(`followups failed: ${r.status}`);
  };

  const depsFor = (taskId: string): RunnerDeps => ({
    query: (options) => {
      const controller = (options as { abortController?: AbortController }).abortController;
      if (controller) aborts.set(taskId, controller);
      return sdkQuery(options as never) as AsyncGenerator<unknown>;
    },
    followups,
    captureChanges,
    commitAndPush,
    uploadArtifact: (input) => uploadArtifactFile({ hubHttpBase: httpBaseOf(cfg.hub_url), agentToken: cfg.agent_token }, input),
  });

  const conn: AgentConnection = new AgentConnection({
    token: cfg.agent_token,
    transportFactory: () =>
      new WebSocket(cfg.hub_url, { headers: { authorization: `Bearer ${cfg.agent_token}` } }) as unknown as Transport,
    handlers: {
      getHello: () => ({
        protocol: 1,
        hostname: hostname(),
        version: '0.1.0',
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
        ensureLockDir(assign.workdir);
        const lock = new WorkdirLock(assign.workdir);
        if (!lock.tryAcquire()) {
          conn.send({ type: 'ignored', task_id: assign.task_id, reason: 'already_running' });
          return;
        }
        activeWorkdirs.set(assign.task_id, assign.workdir);
        void runTask(
          {
            send: (f) => {
              if (f.type === 'started') {
                activeSessions.set(String(f.task_id), String(f.session_id));
                conn.send({ ...f, permission_mode: cfg.permission_mode }); // N5 审计快照
                return;
              }
              conn.send(f);
            },
          },
          { ...assign, permission_mode: assign.permission_mode ?? cfg.permission_mode, timeout_s: assign.timeout_s ?? cfg.task_timeout_s, max_budget_usd: assign.max_budget_usd ?? cfg.max_budget_usd },
          depsFor(assign.task_id),
        ).finally(() => {
          lock.release();
          activeWorkdirs.delete(assign.task_id);
          aborts.delete(assign.task_id);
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
          { send: (f) => conn.send(f) },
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