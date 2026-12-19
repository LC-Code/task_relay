import type { FastifyInstance } from 'fastify';
import websocket from '@fastify/websocket';
import type { WebSocket } from 'ws';
import type Database from 'better-sqlite3';
import { AGENT_UP_FRAME, CLOSE_CODES, HelloSchema, type TaskStatus } from '@taskrelay/shared';
import {
  appendTaskEvent,
  getAgentById,
  getAgentByTokenHash,
  insertMessage as repoInsertMessage,
  updateAgentHello,
  updateAgentHeartbeat,
  updateTaskStatus,
} from '../db/repositories.js';
import { hashAgentToken } from '../auth/tokens.js';
import { authenticateBearer } from '../auth/middleware.js';
import * as taskService from '../services/task-service.js';
import { decideReconciliation } from './reconcile.js';
import { TicketStore } from './tickets.js';
import { scanWatchdog } from './scan.js';

/** 单 Hub 实例约束下的模块级单例 holder（auth 路由调用 invalidateUser 等） */
export interface WsHub {
  pushUser(userId: number, event: Record<string, unknown>): void;
  closeUser(userId: number, code: number): void;
  agentSend(agentId: number, frame: Record<string, unknown>): void;
  invalidateUser(userId: number, code: number): void;
  agentConnected(agentId: number): boolean;
  dispatchForAgent(agentId: number): void;
}

const noop = (): void => {};
export const wsHub: WsHub = {
  pushUser: noop,
  closeUser: noop,
  agentSend: noop,
  invalidateUser: noop,
  agentConnected: () => false,
  dispatchForAgent: noop,
};

export interface GatewayOptions {
  allowedOrigins?: string[];
  watchdogIntervalMs?: number;
  maxLifetimeMs?: number;
  ticketTtlS?: number;
}

interface Conn {
  socket: WebSocket;
  userId?: number;
  agentId?: number;
  ignoreInbound?: boolean;
}

const PROTOCOL_VERSION = 1;
const HANDSHAKE_WINDOW_MS = 60_000;
const HANDSHAKE_MAX = 10;

export async function wsGateway(app: FastifyInstance, opts: GatewayOptions = {}): Promise<void> {
  const db: Database.Database = app.db;
  const tickets = new TicketStore();
  const userConns = new Map<number, Set<Conn>>();
  const agentConns = new Map<number, Conn>();
  const awaitingTerminal = new Map<number, Set<string>>();
  const offlineSince = new Map<number, number>();
  const handshakeAttempts = new Map<number, number[]>();

  const send = (conn: Conn | undefined, frame: Record<string, unknown>): void => {
    if (conn && conn.socket.readyState === conn.socket.OPEN) conn.socket.send(JSON.stringify(frame));
  };

  wsHub.pushUser = (userId, event) => {
    for (const conn of userConns.get(userId) ?? []) send(conn, event);
  };
  wsHub.closeUser = (userId, code) => {
    const set = userConns.get(userId);
    if (set) for (const conn of set) conn.socket.close(code, 'token_version_changed');
    userConns.delete(userId);
  };
  wsHub.agentSend = (agentId, frame) => send(agentConns.get(agentId), frame);
  wsHub.invalidateUser = (userId, code) => wsHub.closeUser(userId, code);
  wsHub.agentConnected = (agentId) => agentConns.has(agentId);
  wsHub.dispatchForAgent = (agentId) => dispatchForAgent(agentId);

  interface TaskRef {
    id: number;
    user_id: number;
    public_id: string;
    status: string;
    agent_id: number | null;
  }
  const taskRef = (publicId: string): TaskRef | null =>
    (db.prepare('SELECT id, user_id, public_id, status, agent_id FROM tasks WHERE public_id = ?').get(publicId) as TaskRef | undefined) ?? null;

  /** 归属校验：上行帧只能作用于派发给自己且同用户的任务（security H5） */
  const ownsTask = (row: { user_id: number; agent_id: number | null } | null, agentId: number, userId: number): boolean =>
    row !== null && row.agent_id === agentId && row.user_id === userId;

  const pushTaskStatus = (publicId: string, status: TaskStatus): void => {
    const row = taskRef(publicId);
    if (row) wsHub.pushUser(row.user_id, { type: 'task.status', task_id: publicId, status });
  };

  const dispatchForAgent = (agentId: number): void => {
    const conn = agentConns.get(agentId);
    if (!conn) return;
    const exclude = awaitingTerminal.get(agentId) ?? new Set<string>();
    for (;;) {
      const payload = taskService.dispatchNext(db, agentId, exclude);
      if (!payload) return;
      send(conn, { type: 'assign', ...payload });
      pushTaskStatus(payload.task_id, 'assigned');
    }
  };

  await app.register(websocket, { options: { maxPayload: 1024 * 1024 } });

  /* ---------- ticket 端点 ---------- */
  app.post('/api/ws/ticket', async (req, reply) => {
    const user = await authenticateBearer(req, reply);
    if (!user) return;
    return { ticket: tickets.issue(user.id, opts.ticketTtlS ?? 30), expires_in: opts.ticketTtlS ?? 30 };
  });

  /* ---------- 用户 WS 通道 ---------- */
  app.get('/api/ws', { websocket: true }, (socket, req) => {
    const origin = req.headers.origin;
    if (origin && opts.allowedOrigins && !opts.allowedOrigins.includes(origin)) {
      socket.close(CLOSE_CODES.REVOKED, 'origin_denied');
      return;
    }
    const url = new URL(req.url, 'http://localhost');
    const consumed = tickets.consume(url.searchParams.get('ticket') ?? '');
    if (!consumed) {
      socket.close(CLOSE_CODES.AUTH_INVALID, 'bad_ticket');
      return;
    }
    const conn: Conn = { socket, userId: consumed.userId };
    const set = userConns.get(consumed.userId) ?? new Set<Conn>();
    set.add(conn);
    userConns.set(consumed.userId, set);
    const lifetime = setTimeout(
      () => socket.close(CLOSE_CODES.AUTH_INVALID, 'max_lifetime'),
      opts.maxLifetimeMs ?? 24 * 3600 * 1000,
    );
    socket.on('close', () => {
      clearTimeout(lifetime);
      set.delete(conn);
      if (set.size === 0) userConns.delete(consumed.userId);
    });
  });

  /* ---------- Agent WS 通道 ---------- */
  app.get('/api/agent/ws', { websocket: true }, (socket, req) => {
    const match = /^Bearer (.+)$/.exec(req.headers.authorization ?? '');
    if (!match) {
      socket.close(CLOSE_CODES.AUTH_INVALID, 'missing_token');
      return;
    }
    const agent = getAgentByTokenHash(db, hashAgentToken(match[1]));
    if (!agent) {
      socket.close(CLOSE_CODES.REVOKED, 'revoked');
      return;
    }
    const now = Date.now();
    const attempts = (handshakeAttempts.get(agent.id) ?? []).filter((t) => now - t < HANDSHAKE_WINDOW_MS);
    if (attempts.length >= HANDSHAKE_MAX) {
      handshakeAttempts.set(agent.id, attempts);
      socket.close(CLOSE_CODES.RATE_LIMITED, 'handshake_rate_limited');
      return;
    }
    attempts.push(now);
    handshakeAttempts.set(agent.id, attempts);

    const conn: Conn = { socket, agentId: agent.id };
    // agentConns 注册移至 hello 成功后（仅升级未 hello 不注册、不 supersede）
    updateAgentHeartbeat(db, agent.id, { status: 'online', last_seen_at: new Date(now).toISOString() });
    offlineSince.delete(agent.id);
    awaitingTerminal.set(agent.id, new Set());

    socket.on('message', (raw) => {
      if (conn.ignoreInbound) return;
      let msg: unknown;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      const parsed = AGENT_UP_FRAME.safeParse(msg);
      if (!parsed.success) return; // zod .strict() 强校验：非法帧丢弃
      handleAgentFrame(conn, agent.id, parsed.data as Record<string, unknown>);
    });

    socket.on('close', () => {
      const current = agentConns.get(agent.id);
      if (current === conn) {
        agentConns.delete(agent.id);
      } else if (current !== undefined) {
        return; // 被 supersede 的旧连接：新连接持有状态，不动
      }
      try {
        // DB 可能已随 app.close 关闭（停机时序）：写失败不影响清理
        updateAgentHeartbeat(db, agent.id, { status: 'offline', last_seen_at: new Date().toISOString() });
      } catch {
        /* db closed */
      }
    });
  });

  function handleAgentFrame(conn: Conn, agentId: number, frame: Record<string, unknown>): void {
    const agent = getAgentById(db, agentId);
    if (!agent) return;
    switch (frame.type) {
      case 'hello': {
        const { type: _type, ...rest } = frame;
        void _type;
        const hello = HelloSchema.safeParse(rest);
        if (!hello.success || hello.data.protocol !== PROTOCOL_VERSION) {
          conn.socket.close(CLOSE_CODES.PROTOCOL_MISMATCH, 'protocol_mismatch');
          return;
        }
        // 单连接：hello 证明身份后才 supersede 旧连接并注册（仅升级未 hello 不踢）
        const existing = agentConns.get(agent.id);
        if (existing && existing !== conn) {
          existing.ignoreInbound = true;
          existing.socket.close(CLOSE_CODES.SUPERSEDED, 'superseded');
        }
        agentConns.set(agent.id, conn);
        updateAgentHello(db, agent.id, {
          allowed_workdirs: hello.data.allowed_workdirs,
          max_concurrency: hello.data.max_concurrency,
          version: hello.data.version,
          location: hello.data.hostname,
        });
        send(conn, {
          type: 'hello_ok',
          agent_id: String(agentId),
          server_time: Date.now(),
          executor_type: agent.executor_type,
          protocol_version: String(PROTOCOL_VERSION),
        });
        applyReconciliation(agent.id, agent.user_id, hello.data);
        dispatchForAgent(agentId);
        return;
      }
      case 'ping':
        send(conn, { type: 'pong' });
        return;
      case 'started': {
        const taskId = String(frame.task_id);
        if (!ownsTask(taskRef(taskId), agentId, agent.user_id)) {
          send(conn, { type: 'reconcile_reject', task_id: taskId, reason: 'ownership_mismatch' });
          return;
        }
        const res = taskService.handleStarted(db, taskId, String(frame.session_id));
        if (res.ok) pushTaskStatus(taskId, 'running');
        return;
      }
      case 'event_batch': {
        const taskId = String(frame.task_id);
        const row = taskRef(taskId);
        if (!row || !ownsTask(row, agentId, agent.user_id)) {
          send(conn, { type: 'reconcile_reject', task_id: taskId, reason: 'ownership_mismatch' });
          return;
        }
        for (const ev of frame.events as Array<{ seq: number; type: string; payload: Record<string, unknown> }>) {
          try {
            appendTaskEvent(db, row.id, ev.seq, ev.type, ev.payload);
          } catch {
            continue; // (task_id,seq) 幂等去重
          }
          wsHub.pushUser(row.user_id, { type: 'task.event', task_id: taskId, seq: ev.seq, event_type: ev.type, payload: ev.payload });
        }
        return;
      }
      case 'complete': {
        const taskId = String(frame.task_id);
        const row0 = taskRef(taskId);
        const flushAllowed = awaitingTerminal.get(agentId)?.has(taskId) === true && row0?.user_id === agent.user_id;
        if (!flushAllowed && !ownsTask(row0, agentId, agent.user_id)) {
          send(conn, { type: 'reconcile_reject', task_id: taskId, reason: 'ownership_mismatch' });
          return;
        }
        awaitingTerminal.get(agentId)?.delete(taskId);
        const res = taskService.handleComplete(db, taskId, frame as never);
        const row = taskRef(taskId);
        if (row) wsHub.pushUser(row.user_id, { type: 'task.status', task_id: taskId, status: row.status as TaskStatus });
        if (!res.ok && res.code === 'terminal_state') {
          send(conn, { type: 'reconcile_reject', task_id: taskId, reason: 'terminal_state' });
        }
        return;
      }
      case 'fail': {
        const taskId = String(frame.task_id);
        const rowF = taskRef(taskId);
        const flushAllowed = awaitingTerminal.get(agentId)?.has(taskId) === true && rowF?.user_id === agent.user_id;
        if (!flushAllowed && !ownsTask(rowF, agentId, agent.user_id)) {
          send(conn, { type: 'reconcile_reject', task_id: taskId, reason: 'ownership_mismatch' });
          return;
        }
        awaitingTerminal.get(agentId)?.delete(taskId);
        const failRes = taskService.handleFail(db, taskId, String(frame.reason), frame.detail ? String(frame.detail) : undefined);
        if (!failRes.ok && failRes.code === 'terminal_state') {
          send(conn, { type: 'reconcile_reject', task_id: taskId, reason: 'terminal_state' });
          return;
        }
        if (failRes.ok) pushTaskStatus(taskId, 'failed');
        return;
      }
      case 'cancelled_ack':
      case 'ignored':
        app.log.info({ frame }, 'agent acknowledgement');
        return;
      case 'question': {
        const taskId = String(frame.task_id);
        const row = taskRef(taskId);
        if (!row || !ownsTask(row, agentId, agent.user_id)) {
          send(conn, { type: 'reconcile_reject', task_id: taskId, reason: 'ownership_mismatch' });
          return;
        }
        const message = repoInsertMessage(db, {
          task_id: row.id,
          author_type: 'agent',
          author_id: null,
          kind: 'question',
          content: String(frame.content),
          options: (frame.options as string[] | undefined) ?? null,
          meta: null,
        });
        updateTaskStatus(db, row.id, row.user_id, [row.status], 'waiting_confirm');
        wsHub.pushUser(row.user_id, { type: 'task.message', task_id: taskId, message });
        wsHub.pushUser(row.user_id, { type: 'task.status', task_id: taskId, status: 'waiting_confirm' });
        return;
      }
      case 'agent_ready':
      case 'flush_done':
        dispatchForAgent(agentId);
        return;
      default:
        return;
    }
  }

  function applyReconciliation(agentId: number, userId: number, hello: { running_tasks: string[]; completed_pending: string[] }): void {
    const ids = [...hello.running_tasks, ...hello.completed_pending];
    const declared = ids
      .map((id) => {
        const row = taskRef(id);
        return row ? { public_id: row.public_id, status: row.status } : undefined;
      })
      .filter((r): r is { public_id: string; status: string } => r !== undefined);
    // 僵尸判别：running 一律扫描；waiting_confirm 仅当无 question 消息（agent 丢失问答状态）才视为僵尸，
    // 有 question = 正常等待用户答复（C5 answer 环不受影响）
    const agentTasks = db
      .prepare(
        `SELECT t.public_id, t.status FROM tasks t
         WHERE t.agent_id = ? AND (t.status = 'running' OR (t.status = 'waiting_confirm'
           AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.task_id = t.id AND m.kind = 'question')))`
      )
      .all(agentId) as Array<{ public_id: string; status: string }>;
    const seen = new Set(declared.map((d) => d.public_id));
    const views = [...declared, ...agentTasks.filter((r) => !seen.has(r.public_id))];
    const actions = decideReconciliation(hello, views, true);
    const awaitSet = awaitingTerminal.get(agentId) ?? new Set<string>();
    for (const action of actions) {
      const row = taskRef(action.public_id);
      switch (action.kind) {
        case 'set_running':
          if (row && row.agent_id === agentId) {
            updateTaskStatus(db, row.id, row.user_id, [row.status], 'running');
            wsHub.pushUser(row.user_id, { type: 'task.status', task_id: action.public_id, status: 'running' });
          } else if (row) {
            send(agentConns.get(agentId), { type: 'reconcile_reject', task_id: action.public_id, reason: 'ownership_mismatch' });
          }
          break;
        case 'pending_to_running':
          if (row && row.user_id === userId && row.agent_id === agentId) {
            updateTaskStatus(db, row.id, row.user_id, ['pending'], 'running');
            wsHub.pushUser(row.user_id, { type: 'task.status', task_id: action.public_id, status: 'running' });
          } else if (row) {
            send(agentConns.get(agentId), { type: 'reconcile_reject', task_id: action.public_id, reason: 'ownership_mismatch' });
          }
          break;
        case 'keep_waiting':
          break;
        case 'await_terminal':
          if (row && row.user_id === userId) awaitSet.add(action.public_id);
          else send(agentConns.get(agentId), { type: 'reconcile_reject', task_id: action.public_id, reason: 'ownership_mismatch' });
          break;
        case 'zombie_interrupt':
          if (row) {
            updateTaskStatus(db, row.id, row.user_id, [row.status], 'interrupted');
            wsHub.pushUser(row.user_id, { type: 'task.status', task_id: action.public_id, status: 'interrupted' });
          }
          break;
        case 'reject':
          send(agentConns.get(agentId), { type: 'reconcile_reject', task_id: action.public_id, reason: action.reason });
          break;
      }
    }
    awaitingTerminal.set(agentId, awaitSet);
  }

  const timer = setInterval(() => {
    scanWatchdog(db, Date.now(), wsHub.pushUser, offlineSince);
  }, opts.watchdogIntervalMs ?? 15_000);
  app.addHook('onClose', () => clearInterval(timer));
}