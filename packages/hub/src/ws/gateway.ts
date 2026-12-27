import type { FastifyInstance } from 'fastify';
import websocket from '@fastify/websocket';
import type { WebSocket } from 'ws';
import type Database from 'better-sqlite3';
import {
  AGENT_UP_FRAME,
  CLOSE_CODES,
  HelloSchema,
  parseDiffFileMeta,
  PERMISSION_MODES,
  REPORT_CHAT_ID_BASE,
  WAITING_REMIND_DEFAULT_S,
  type CacheClearedAck,
  type TaskStatus,
} from '@taskrelay/shared';
import type { ChatMessageRow } from '../db/types.js';
import {
  appendTaskEvent,
  getAgentById,
  getAgentByTokenHash,
  insertAuditLog,
  insertMessage as repoInsertMessage,
  updateAgentHello,
  updateAgentHeartbeat,
  updateTaskStatus,
} from '../db/repositories.js';
import { hashAgentToken } from '../auth/tokens.js';
import { authenticateBearer } from '../auth/middleware.js';
import * as taskService from '../services/task-service.js';
import * as chatService from '../services/chat-service.js';
import * as reportService from '../services/report-service.js';
import { createTaskNotification } from '../services/notification-service.js';
import { decideHelloUpgrade, isInflightUpgrade, setUpgradeState } from '../services/upgrade-service.js';
import { ASSIGNED_ZOMBIE_GRACE_MS, ZOMBIE_REQUEUE_MAX, decideAssignedZombie, decideReconciliation } from './reconcile.js';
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
  closeAgentConnection(agentId: number, code: number): void;
  dispatchProject(projectId: number): void;
  /** T-113：下发 cache_clear 帧并等待 cache_cleared ack（超时 reject cache_clear_timeout；
   *  连接断开 reject agent_offline）——POST /api/agents/:id/clear-cache 收敛用 */
  requestCacheClear(agentId: number, timeoutMs: number): Promise<CacheClearedAck>;
}

const noop = (): void => {};
const noopReject = (): Promise<never> => Promise.reject(new Error('gateway_not_ready'));
export const wsHub: WsHub = {
  pushUser: noop,
  closeUser: noop,
  agentSend: noop,
  invalidateUser: noop,
  agentConnected: () => false,
  dispatchForAgent: noop,
  closeAgentConnection: noop,
  dispatchProject: noop,
  requestCacheClear: noopReject,
};

export interface GatewayOptions {
  allowedOrigins?: string[];
  watchdogIntervalMs?: number;
  maxLifetimeMs?: number;
  ticketTtlS?: number;
  /** assigned 僵尸宽限期（缺省 ASSIGNED_ZOMBIE_GRACE_MS=120s，与看门狗 grace 同量级；bugreport §6.1） */
  assignGraceMs?: number;
  /** assigned 僵尸自动回队重派上限（缺省 ZOMBIE_REQUEUE_MAX=2，超限 → failed 浮出人工；§6.2） */
  zombieRequeueMax?: number;
  /** waiting_confirm 等待提醒阈值毫秒（T-102，缺省 WAITING_REMIND_DEFAULT_S=24h；env HUB_WAITING_REMIND_S）：
   *  停留超阈值 → 绑定会话推一条「任务还在等你确认」系统提醒（只提醒不熔断，每轮 waiting 一次） */
  waitingRemindMs?: number;
}

interface Conn {
  socket: WebSocket;
  userId?: number;
  agentId?: number;
  superseded?: boolean;
  queue?: string[];
  drainScheduled?: boolean;
  msgTimes?: number[];
  tokenHash?: string;
  inbound?: (raw: string) => void;
}

const PROTOCOL_VERSION = 1;
const EVENT_CAP_PER_TASK = 10_000;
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
  // T-113：clear-cache REST 等 ack 的挂起等待表（每 agent 至多一个；重复请求先收敛旧等待）
  interface CacheClearWaiter {
    resolve: (ack: CacheClearedAck) => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
  }
  const cacheClearWaiters = new Map<number, CacheClearWaiter>();

  const settleCacheClearWaiter = (agentId: number, settle: (w: CacheClearWaiter) => void): void => {
    const w = cacheClearWaiters.get(agentId);
    if (!w) return;
    clearTimeout(w.timer);
    cacheClearWaiters.delete(agentId);
    settle(w);
  };

  wsHub.requestCacheClear = (agentId, timeoutMs) =>
    new Promise<CacheClearedAck>((resolve, reject) => {
      const conn = agentConns.get(agentId);
      if (!conn || conn.socket.readyState !== conn.socket.OPEN) {
        reject(new Error('agent_offline'));
        return;
      }
      // 同 agent 重复请求：旧等待先 reject（新帧下发后以新 ack 收敛）
      settleCacheClearWaiter(agentId, (w) => w.reject(new Error('cache_clear_in_progress')));
      const timer = setTimeout(() => {
        settleCacheClearWaiter(agentId, (w) => w.reject(new Error('cache_clear_timeout')));
      }, timeoutMs);
      cacheClearWaiters.set(agentId, { resolve, reject, timer });
      send(conn, { type: 'cache_clear' });
    });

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
  // T-28 缺口 A：socket 真正 OPEN 才算连接（map 残留半死连接会让 answer 帧发进死 socket 被静默丢弃）
  wsHub.agentConnected = (agentId) => {
    const c = agentConns.get(agentId);
    return c !== undefined && c.socket.readyState === c.socket.OPEN;
  };
  // B7：被取代连接 drain——处理已入队帧后关闭（supersede 时即调度，不等新消息）
  const scheduleDrain = (conn: Conn): void => {
    if (conn.drainScheduled) return;
    conn.drainScheduled = true;
    setImmediate(() => {
      const q = conn.queue?.splice(0) ?? [];
      for (const r of q) conn.inbound?.(r);
      conn.socket.close(CLOSE_CODES.SUPERSEDED, 'superseded');
    });
  };
  wsHub.dispatchForAgent = (agentId) => dispatchForAgent(agentId);
  wsHub.dispatchProject = (projectId) => {
    const agents = db.prepare("SELECT id FROM agents WHERE project_id = ? AND status = 'online'").all(projectId) as Array<{ id: number }>;
    for (const a of agents) dispatchForAgent(a.id);
  };
  wsHub.closeAgentConnection = (agentId, code) => {
    const conn = agentConns.get(agentId);
    if (conn) conn.socket.close(code, 'agent_revoked');
  };
  const userHandshakeAttempts = new Map<number, number[]>();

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

  /** T-δ 终态取消的 pending 注入 → 会话属主实时下行（待注入徽章 → 已丢弃）；
   *  owner = 任务属主（注入行必属任务绑定会话，会话与任务同属主） */
  const pushDroppedInjects = (userId: number, rows: ChatMessageRow[]): void => {
    for (const m of rows) {
      wsHub.pushUser(userId, {
        type: 'chat.event',
        session_id: m.chat_session_id,
        message: chatService.toChatMessageDTO(m),
      });
    }
  };

  const dispatchForAgent = (agentId: number): void => {
    const conn = agentConns.get(agentId);
    if (!conn) return;
    // §10 drain 门禁（hub 侧）：升级推送进行中的 agent 派发候选排除（停领新活，直至 done/failed 让槽）
    if (isInflightUpgrade(getAgentById(db, agentId)?.upgrade_state)) return;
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
    // B5 用户 WS 握手桶（每 user 60s 10 次）
    const hn = Date.now();
    const attempts = (userHandshakeAttempts.get(consumed.userId) ?? []).filter((t) => hn - t < 60_000);
    if (attempts.length >= 10) {
      userHandshakeAttempts.set(consumed.userId, attempts);
      socket.close(CLOSE_CODES.RATE_LIMITED, 'handshake_rate_limited');
      return;
    }
    attempts.push(hn);
    userHandshakeAttempts.set(consumed.userId, attempts);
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

    const conn: Conn = { socket, agentId: agent.id, tokenHash: hashAgentToken(match[1]), queue: [], msgTimes: [] };
    // agentConns 注册与 online 状态移至 hello 成功后（仅升级未 hello 不注册、不置 online、不 supersede）

    const handleInbound = (c: Conn, raw: string): void => {
      void c;
      // B5 每连接消息限速（arch §6）：60s 窗口 120 帧 → 4429
      const nowMs = Date.now();
      c.msgTimes = (c.msgTimes ?? []).filter((t) => nowMs - t < 60_000);
      if (c.msgTimes.length >= 120) {
        c.socket.close(CLOSE_CODES.RATE_LIMITED, 'message_rate_limited');
        return;
      }
      c.msgTimes.push(nowMs);
      let msg: unknown;
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      const parsed = AGENT_UP_FRAME.safeParse(msg);
      if (!parsed.success) return; // zod .strict() 强校验：非法帧丢弃
      handleAgentFrame(c, agent.id, parsed.data as Record<string, unknown>);
    };
    conn.inbound = (raw: string) => handleInbound(conn, raw);

    socket.on('message', (raw) => {
      // B7 supersession drain：被取代连接先处理已收帧再关闭
      if (conn.superseded) {
        conn.queue?.push(String(raw));
        scheduleDrain(conn);
        return;
      }
      conn.inbound?.(String(raw));
    });

    socket.on('close', () => {
      const current = agentConns.get(agent.id);
      // T-113：断线收敛在途 clear-cache 等待（REST 409 agent_offline；超时轨道仍由 timer 兜底）。
      // 仅本连接仍为当前连接才结算——重连/supersede 竞态下新连接接管（hello 补发 cache_clear），
      // 旧连接迟到 close 不得误报 409（agent 实际在线且新连接可收敛 ack）
      if (current === conn) {
        settleCacheClearWaiter(agent.id, (w) => w.reject(new Error('agent_offline')));
        agentConns.delete(agent.id);
      } else if (current !== undefined) {
        return; // 被 supersede 的旧连接：新连接持有状态，不动
      }
      try {
        // DB 可能已随 app.close 关闭（停机时序）：写失败不影响清理
        const seen = new Date().toISOString();
        updateAgentHeartbeat(db, agent.id, { status: 'offline', last_seen_at: seen });
        wsHub.pushUser(agent.user_id, { type: 'agent.status', agent_id: String(agent.id), status: 'offline', last_seen_at: seen });
      } catch {
        /* db closed */
      }
    });
  });

  function handleAgentFrame(conn: Conn, agentId: number, frame: Record<string, unknown>): void {
    const agent = getAgentById(db, agentId);
    if (!agent) return;
    switch (frame.type) {
      // T-113：缓存清除回执 → 收敛 clear-cache REST 等待（无挂起等待=迟到 ack，安全丢弃）
      case 'cache_cleared': {
        const ack = frame as unknown as CacheClearedAck;
        settleCacheClearWaiter(agentId, (w) => w.resolve(ack));
        return;
      }
      case 'hello': {
        const { type: _type, ...rest } = frame;
        void _type;
        const hello = HelloSchema.safeParse(rest);
        if (!hello.success || hello.data.protocol !== PROTOCOL_VERSION) {
          conn.socket.close(CLOSE_CODES.PROTOCOL_MISMATCH, 'protocol_mismatch');
          return;
        }
        // 单连接：hello 证明身份后才 supersede 旧连接（B7：旧连接已收帧 drain 后关闭）
        const existing = agentConns.get(agent.id);
        if (existing && existing !== conn) {
          existing.superseded = true;
          scheduleDrain(existing);
        }
        agentConns.set(agent.id, conn);
        offlineSince.delete(agent.id);
        awaitingTerminal.set(agent.id, new Set());
        const seen = new Date().toISOString();
        updateAgentHeartbeat(db, agent.id, { status: 'online', last_seen_at: seen });
        wsHub.pushUser(agent.user_id, { type: 'agent.status', agent_id: String(agent.id), status: 'online', last_seen_at: seen });
        updateAgentHello(db, agent.id, {
          allowed_workdirs: hello.data.allowed_workdirs,
          max_concurrency: hello.data.max_concurrency,
          version: hello.data.version,
          location: hello.data.hostname,
          caps: hello.data.caps ?? null,
        });
        send(conn, {
          type: 'hello_ok',
          agent_id: String(agentId),
          server_time: Date.now(),
          executor_type: agent.executor_type,
          protocol_version: String(PROTOCOL_VERSION),
        });
        // T-113：在途 clear-cache 等待（帧曾发于旧连接、断线/supersede 丢失）→ 新连接补发
        // （等待表未被旧连接 close 结算——close 守卫仅当前连接才结算，见 socket.on('close')）
        if (cacheClearWaiters.has(agentId)) send(conn, { type: 'cache_clear' });
        applyReconciliation(agent.id, agent.user_id, hello.data);
        // 升级通道（§5/§6）：hello 接入天然版本核对（零轮询）——落后+caps → 推送；latest → 清状态。
        // 先于 dispatchForAgent：pushed 置位即派发排除生效（停领新活）。
        const upgradeDecision = decideHelloUpgrade({
          version: hello.data.version,
          caps: hello.data.caps ?? null,
          upgradeState: agent.upgrade_state,
        });
        if (upgradeDecision.setState !== undefined) setUpgradeState(db, agent.id, upgradeDecision.setState);
        if (upgradeDecision.push) {
          send(conn, { type: 'upgrade', ...upgradeDecision.push });
          // §6 安全：推送留痕审计（actor=system，机器判定非人工）
          insertAuditLog(db, { actor_id: null, actor_type: 'system', action: 'agent_upgrade_push', target: String(agent.id), ip: null });
          app.log.info({ agentId: agent.id, version: upgradeDecision.push.version }, 'agent upgrade pushed (hello behind with upgrade cap)');
        } else if (upgradeDecision.reason) {
          app.log.debug({ agentId: agent.id }, `upgrade check: ${upgradeDecision.reason}`);
        }
        dispatchForAgent(agentId);
        // T-δ 断线对账：重发该 agent 名下全部 queued 注入（task_inject 下行无 hub 侧缓冲——
        // DB 即真值，hello 重连即重投；agent 按 message_id 幂等去重：已写入重报 injected、
        // 未写入经桥持有/续传，断线不丢指令）
        for (const frame of chatService.queuedInjectFramesForAgent(db, agentId)) send(conn, frame);
        return;
      }
      case 'ping':
        send(conn, { type: 'pong' });
        // ping 即心跳：刷新 last_seen，否则看门狗在 OFFLINE_AFTER_S 后把活连接误判 offline（scan.ts）
        updateAgentHeartbeat(db, agent.id, { status: 'online', last_seen_at: new Date().toISOString() });
        return;
      case 'started': {
        const taskId = String(frame.task_id);
        if (!ownsTask(taskRef(taskId), agentId, agent.user_id)) {
          send(conn, { type: 'reconcile_reject', task_id: taskId, reason: 'ownership_mismatch' });
          return;
        }
        const res = taskService.handleStarted(db, taskId, String(frame.session_id));
        if (res.ok) {
          if (typeof frame.permission_mode === 'string' && (PERMISSION_MODES as readonly string[]).includes(frame.permission_mode)) {
            db.prepare('UPDATE tasks SET permission_mode = ? WHERE id = ?').run(frame.permission_mode, (taskRef(taskId) as { id: number }).id);
          }
          pushTaskStatus(taskId, 'running');
          // T-γ 固定事件（started，runner 侧）：绑定会话任务的开始进度消息 → 会话属主实时下行
          if (res.progress) {
            const row0 = taskRef(taskId);
            if (row0) {
              wsHub.pushUser(row0.user_id, {
                type: 'chat.event',
                session_id: res.progress.chat_session_id,
                message: chatService.toChatMessageDTO(res.progress),
              });
            }
          }
        }
        return;
      }
      case 'event_batch': {
        const taskId = String(frame.task_id);
        const row = taskRef(taskId);
        if (!row || !ownsTask(row, agentId, agent.user_id)) {
          send(conn, { type: 'reconcile_reject', task_id: taskId, reason: 'ownership_mismatch' });
          return;
        }
        // B4：单事务批量写 + 每任务事件上限（超限记 gap）；O1：push 仅含实际落库事件
        const capRow = db.prepare('SELECT COUNT(*) AS n FROM task_events WHERE task_id = ?').get(row.id) as { n: number };
        const appended: Array<{ seq: number; type: string; payload: Record<string, unknown> }> = [];
        db.transaction(() => {
          for (const ev of frame.events as Array<{ seq: number; type: string; payload: Record<string, unknown> }>) {
            if (capRow.n >= EVENT_CAP_PER_TASK) break;
            try {
              appendTaskEvent(db, row.id, ev.seq, ev.type, ev.payload);
            } catch {
              continue; // (task_id,seq) 幂等去重
            }
            capRow.n += 1;
            appended.push(ev);
          }
          if ((frame.events as unknown[]).length > 0 && capRow.n >= EVENT_CAP_PER_TASK) {
            try {
              appendTaskEvent(db, row.id, EVENT_CAP_PER_TASK, 'gap', { dropped: 'event_cap' });
            } catch {
              /* 幂等 */
            }
          }
        })();
        for (const ev of appended) {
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
        if (res.ok) db.prepare('UPDATE agents SET done_count = done_count + 1 WHERE id = ?').run(agentId);
        if (row) wsHub.pushUser(row.user_id, { type: 'task.status', task_id: taskId, status: row.status as TaskStatus });
        // T-γ 固定事件（complete）：收尾进度消息（服务层已保证先落库、会话后转 converted）→ 属主下行
        if (res.ok && res.progress && row) {
          wsHub.pushUser(row.user_id, {
            type: 'chat.event',
            session_id: res.progress.chat_session_id,
            message: chatService.toChatMessageDTO(res.progress),
          });
        }
        // T-δ 终态取消 pending 注入 → 下行（待注入徽章收敛为已丢弃）
        if (res.ok && row) pushDroppedInjects(row.user_id, res.droppedInjects);
        if (!res.ok && res.code === 'terminal_state') {
          send(conn, { type: 'reconcile_reject', task_id: taskId, reason: 'terminal_state' });
        }
        // 终态让槽即再派发：防并发槽被已完成任务占满导致队列饿死
        dispatchForAgent(agentId);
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
        if (failRes.ok) pushTaskStatus(taskId, 'failed'); // done_count 仅计完成数（fail/cancelled 不计）
        // T-γ 固定事件（failed）：出错收尾进度消息（服务层先落库、会话后转 converted）→ 属主下行
        if (failRes.ok && failRes.progress && rowF) {
          wsHub.pushUser(rowF.user_id, {
            type: 'chat.event',
            session_id: failRes.progress.chat_session_id,
            message: chatService.toChatMessageDTO(failRes.progress),
          });
        }
        // T-δ 终态取消 pending 注入 → 下行（同 complete）
        if (failRes.ok && rowF) pushDroppedInjects(rowF.user_id, failRes.droppedInjects);
        // 终态让槽即再派发（同 complete）
        dispatchForAgent(agentId);
        return;
      }
      case 'cancelled_ack':
        app.log.info({ frame }, 'agent acknowledgement');
        return;
      case 'ignored': {
        app.log.info({ frame }, 'agent acknowledgement');
        // T-28 缺口 C 兜底：answer 接续 run 找不到任务状态（如 daemon 重启丢失活动状态）时回
        // ignored{unknown_task}——若任务仍 running 则永无 surfaced（看门狗只管离线 agent）。
        // 置 interrupted 让任务浮出（用户可 requeue），与僵尸语义一致；already_running 留痕语义不变。
        if (frame.reason === 'unknown_task') {
          const row = taskRef(String(frame.task_id));
          if (row && ownsTask(row, agentId, agent.user_id) && row.status === 'running') {
            updateTaskStatus(db, row.id, row.user_id, ['running'], 'interrupted');
            wsHub.pushUser(row.user_id, { type: 'task.status', task_id: row.public_id, status: 'interrupted' });
            app.log.warn({ frame }, 'ignored{unknown_task} on running task → interrupted');
          }
        }
        // T-114 任务① 拒收回退兜底：Agent 拒收（already_running——workdir 锁占用/升级 drain 门禁）
        // 而任务仍 assigned 时回退 pending、释放并发名额。此前只记日志不回退 → 任务卡 assigned
        // 静默独占名额，要等 120s 宽限的僵尸扫描才收敛。处置与僵尸兜底同路径（disposeAssignedZombie：
        // requeue_attempts 计数防无限循环，限尽 → failed 浮出人工）；不立即重派——锁占用场景立即
        // 重派只会被再拒直至限尽，等前一任务终态让槽后的自然触发派发才是正确时机
        if (frame.reason === 'already_running') {
          const row = taskRef(String(frame.task_id));
          if (row && ownsTask(row, agentId, agent.user_id) && row.status === 'assigned') {
            const attempts = (db.prepare('SELECT requeue_attempts FROM tasks WHERE id = ?').get(row.id) as { requeue_attempts: number })
              .requeue_attempts;
            const decision = attempts >= (opts.zombieRequeueMax ?? ZOMBIE_REQUEUE_MAX) ? 'failed' : 'requeue';
            disposeAssignedZombie(row, decision, 'assign-rejected');
          }
        }
        return;
      }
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
        // 系统通知：任务待确认 → 属主通知中心；先落库再推帧（Web 端帧驱动校准刷新须能看到该行）
        createTaskNotification(db, {
          user_id: row.user_id,
          task_id: row.id,
          type: 'task_waiting_confirm',
          detail: String(frame.content),
        });
        wsHub.pushUser(row.user_id, { type: 'task.message', task_id: taskId, message });
        wsHub.pushUser(row.user_id, { type: 'task.status', task_id: taskId, status: 'waiting_confirm' });
        return;
      }
      /* ---------- 执行中实时 diff（T-79 乙；T-98 帧瘦身）：task_live_diff 帧最新态 → 覆盖式存
         *  tasks.live_diff 全文（供按需接口）→ USER_PUSH task.live_diff 下行属主 web——载荷只带
         *  文件清单元数据（path/±行数，全文不出 Hub，web 弹窗按需拉取）。
         *  归属校验同 event_batch（ownsTask）；终态守卫在服务层（迟到帧拒绝，不半态） ---------- */
      case 'task_live_diff': {
        const taskId = String(frame.task_id);
        const row = taskRef(taskId);
        if (!row || !ownsTask(row, agentId, agent.user_id)) {
          send(conn, { type: 'reconcile_reject', task_id: taskId, reason: 'ownership_mismatch' });
          return;
        }
        const res = taskService.handleLiveDiff(db, taskId, String(frame.diff), frame.truncated === true);
        if (!res.ok) {
          // terminal_state=迟到帧正常降级（终态已清快照，diff_snapshot 权威）；其余拒绝仅日志
          if (res.code !== 'terminal_state') app.log.warn({ frame }, 'task_live_diff rejected');
          return;
        }
        wsHub.pushUser(row.user_id, {
          type: 'task.live_diff',
          task_id: taskId,
          files: parseDiffFileMeta(String(frame.diff)),
          truncated: frame.truncated === true,
          updated_at: new Date().toISOString(),
        });
        return;
      }
      case 'agent_ready':
      case 'flush_done':
        dispatchForAgent(agentId);
        return;
      /* ---------- 需求沟通聊天回合回传（归属校验在服务层：会话属主/项目须与 agent 一致；
       * 落库成功后推 chat.event（USER_PUSH 第 8 帧，P1）→ 会话属主 Web 面板亚秒级收到消息。
       * 推送对象 = agent.user_id：服务层已校验会话属主/项目与回传 agent 一致） ---------- */
      case 'chat_reply': {
        // T-138 工作报告 AI 总结回合分流：chat_id ≥ REPORT_CHAT_ID_BASE → 报告总结通道
        // （归属校验在服务层：派发 Agent + 属主一致；ready/failed 落缓存——web 轮询取数，
        // 无 chat.event 推送面）；chat_id 与 report_summaries.id 的映射 = 基址偏移
        if (Number(frame.chat_id) >= REPORT_CHAT_ID_BASE) {
          const rep = reportService.handleSummaryReply(
            db,
            { message_id: Number(frame.message_id), result: String(frame.result ?? '') },
            agentId,
            agent.user_id,
          );
          if (!rep.ok) {
            if (rep.code !== 'stale') app.log.warn({ frame }, 'report chat_reply rejected');
            return;
          }
          app.log.info({ id: rep.row.id, status: rep.row.status }, 'report summary settled');
          return;
        }
        const res = chatService.handleChatReply(db, frame as never, agent.user_id, agent.project_id);
        // stale=回合已消解（重复/迟到回传，正常降级）→ info；not_found=归属不符 → warn
        if (!res.ok) {
          if (res.code !== 'stale') app.log.warn({ frame }, 'chat_reply rejected');
          return;
        }
        // T-116 提问回合双行：先推叙述行（extra）再推 question 行（message）——时间线自然序；
        // Web 端按消息 id 去重合并，推送先后不影响最终排序
        for (const extra of res.extra ?? []) {
          wsHub.pushUser(agent.user_id, {
            type: 'chat.event',
            session_id: Number(frame.chat_id),
            message: chatService.toChatMessageDTO(extra),
          });
        }
        wsHub.pushUser(agent.user_id, {
          type: 'chat.event',
          session_id: Number(frame.chat_id),
          message: chatService.toChatMessageDTO(res.message),
        });
        return;
      }
      case 'chat_fail': {
        // T-138 报告总结回合分流（同 chat_reply：基址偏移判定）→ pending 回合置 failed{reason}
        if (Number(frame.chat_id) >= REPORT_CHAT_ID_BASE) {
          const rep = reportService.handleSummaryFail(
            db,
            { message_id: Number(frame.message_id), reason: String(frame.reason ?? 'executor_error') },
            agentId,
            agent.user_id,
          );
          if (!rep.ok) {
            if (rep.code !== 'stale') app.log.warn({ frame }, 'report chat_fail rejected');
            return;
          }
          app.log.info({ id: rep.row.id, error: rep.row.error }, 'report summary failed');
          return;
        }
        const res = chatService.handleChatFail(db, frame as never, agent.user_id, agent.project_id);
        if (!res.ok) {
          if (res.code !== 'stale') app.log.warn({ frame }, 'chat_fail rejected');
          return;
        }
        wsHub.pushUser(agent.user_id, {
          type: 'chat.event',
          session_id: Number(frame.chat_id),
          message: chatService.toChatMessageDTO(res.message),
        });
        return;
      }
      /* ---------- 回合中断回执（T-137）：chat_cancelled = Agent 终止当前回合后上行
         （携不完整回复原文 partial_result 与 session_id）。服务层幂等落 cancelled 用户行 +
         partial agent 行 + session_id 回写 → chat.event 推会话属主（中断气泡标记实时收敛） ---------- */
      case 'chat_cancelled': {
        const res = chatService.handleChatCancelled(db, frame as never, agent.user_id, agent.project_id);
        if (!res.ok) {
          if (res.code !== 'stale') app.log.warn({ frame }, 'chat_cancelled rejected');
          return;
        }
        wsHub.pushUser(agent.user_id, {
          type: 'chat.event',
          session_id: Number(frame.chat_id),
          message: chatService.toChatMessageDTO(res.message),
        });
        return;
      }
      /* ---------- 任务进度回传（T-γ）：chat_progress = Agent 里程碑一句话 → 落库 task_progress 消息
         → 会话属主实时下行（REST 轮询兜底不变）。纯下行：不触发 chat_assign 回合、不占会话 busy；
         校验/配额在服务层（归属/绑定/非终态/progress_cap）——拒绝帧仅日志不回执（best-effort 通道） ---------- */
      case 'chat_progress': {
        const res = chatService.handleChatProgress(db, frame as never, agent.user_id, agent.project_id, agentId);
        if (!res.ok) {
          // progress_cap=正常降级（超出兜底上限丢弃）；其余=归属/绑定/终态不符（迟到或越权帧）
          if (res.code === 'progress_cap') app.log.info({ frame }, 'chat_progress dropped (progress cap)');
          else app.log.warn({ frame }, 'chat_progress rejected');
          return;
        }
        wsHub.pushUser(agent.user_id, {
          type: 'chat.event',
          session_id: Number(frame.chat_id),
          message: chatService.toChatMessageDTO(res.message),
        });
        return;
      }
      /* ---------- 对话线程工具活动转发（T-102）：chat_tool_activity = 回合内最近一次工具调用
         *  （工具名+单行摘要，≥10s 节流「最新态」）。服务层校验会话归属/active + 回合 pending 后
         *  合成 chat.event 行（kind=tool_activity、id=-(回合 message_id)、tool 列）转发会话属主
         *  ——**不落库**（REST 不含该 kind，web「思考中」气泡下活动条回合结束清除）；
         *  拒绝帧 debug 日志（best-effort 可视化通道，无关任务状态） ---------- */
      case 'chat_tool_activity': {
        const res = chatService.handleChatToolActivity(db, frame as never, agent.user_id, agent.project_id);
        if (!res.ok) {
          app.log.debug({ frame, code: res.code }, 'chat_tool_activity dropped');
          return;
        }
        wsHub.pushUser(agent.user_id, { type: 'chat.event', session_id: res.sessionId, message: res.message });
        return;
      }
      /* ---------- 注入状态回执（T-δ）：task_inject_ack = Agent 写入 stdin/持有/丢弃回执。
         * 状态迁移在服务层（只前进不后退；queued 回执无迁移）；归属校验在服务层（任务归属
         * agent + 消息属绑定会话）。行经 chat.event 推会话属主——徽章即时收敛（待注入→已注入/已丢弃） ---------- */
      case 'task_inject_ack': {
        const res = chatService.handleTaskInjectAck(db, frame as never, agent.user_id, agent.project_id, agentId);
        if (!res.ok) {
          app.log.warn({ frame }, 'task_inject_ack rejected');
          return;
        }
        wsHub.pushUser(agent.user_id, {
          type: 'chat.event',
          session_id: res.message.chat_session_id,
          message: chatService.toChatMessageDTO(res.message),
        });
        return;
      }
      /* ---------- 升级通道回传帧（§6；帧经本 agent 已鉴权连接送达，身份即归属。
       * 状态机 last-writer-wins：hello 对账（报 latest 清状态）为最终校准，乱序/重放安全） ---------- */
      case 'upgrade_accepted':
        setUpgradeState(db, agentId, 'accepted');
        app.log.info({ agentId, version: frame.version }, 'upgrade accepted (drain started)');
        return;
      case 'upgrade_deferred':
        setUpgradeState(db, agentId, 'draining', { running: frame.running, chat: frame.chat });
        app.log.info({ agentId, running: frame.running, chat: frame.chat }, 'upgrade deferred (waiting for running work)');
        return;
      case 'upgrade_done':
        setUpgradeState(db, agentId, 'done', { version: frame.version });
        app.log.info({ agentId, version: frame.version }, 'upgrade done (awaiting restart + reconnect)');
        return;
      case 'upgrade_failed':
        setUpgradeState(db, agentId, 'failed', { stage: frame.stage, error: frame.error });
        app.log.warn({ agentId, stage: frame.stage, error: frame.error }, 'upgrade failed');
        return;
      default:
        return;
    }
  }

  /**
   * assigned 僵尸处置（对账与周期扫描共用；幂等：from=['assigned'] 守卫，changes!==1
   * 表示已被另一路径处置，不重复计数/审计）：
   * requeue → pending + 计数（主表合法，看门狗同形——agent_id 保留作派发审计与
   * pending_to_running 归属校验依据）；failed → 限次已尽（error+通知+审计浮出人工）。
   */
  const disposeAssignedZombie = (
    row: { id: number; user_id: number; public_id: string },
    decision: 'requeue' | 'failed',
    /** 处置原因标签（日志措辞区分）：zombie-grace=宽限到期未 started（缺省）；assign-rejected=
     *  Agent 拒收（ignored{already_running}，T-114 任务①——同形处置：回队计数/限尽 failed） */
    cause: 'zombie-grace' | 'assign-rejected' = 'zombie-grace',
  ): boolean => {
    if (decision === 'requeue') {
      if (updateTaskStatus(db, row.id, row.user_id, ['assigned'], 'pending') !== 1) return false;
      db.prepare('UPDATE tasks SET requeue_attempts = requeue_attempts + 1 WHERE id = ?').run(row.id);
      insertAuditLog(db, { actor_id: null, actor_type: 'system', action: 'task_zombie_requeue', target: row.public_id, ip: null });
      wsHub.pushUser(row.user_id, { type: 'task.status', task_id: row.public_id, status: 'pending' });
      app.log.warn(
        { publicId: row.public_id, cause },
        cause === 'assign-rejected'
          ? 'assign rejected by agent (already_running) → requeued for redispatch'
          : 'assigned zombie: grace elapsed without started → requeued for redispatch',
      );
      return true;
    }
    if (updateTaskStatus(db, row.id, row.user_id, ['assigned'], 'failed') !== 1) return false;
    const attempts = (db.prepare('SELECT requeue_attempts FROM tasks WHERE id = ?').get(row.id) as { requeue_attempts: number }).requeue_attempts;
    const err =
      cause === 'assign-rejected'
        ? `派发被拒：Agent 多次拒收任务（already_running，工作目录占用/升级排空），自动回队重派 ${attempts} 次仍未恢复，转人工排查`
        : `派发僵尸：assign 后宽限期内未 started，自动回队重派 ${attempts} 次仍未恢复，转人工排查`;
    db.prepare('UPDATE tasks SET error = ? WHERE id = ?').run(err, row.id);
    // 会话伴随收尾（T-β）：绑定会话 → converted（同 handleFail——僵尸失败同为终态落点）
    const bound = db.prepare('SELECT chat_session_id FROM tasks WHERE id = ?').get(row.id) as { chat_session_id: number | null };
    // T-γ 固定事件（failed，runner 缺位场景 hub 兜底）：僵尸失败收尾先落库、后转 converted（重进会话可见）
    const zombieProgress = chatService.recordTaskProgress(db, { ...row, chat_session_id: bound.chat_session_id }, 'failed', `任务失败：${err}`);
    if (zombieProgress) {
      wsHub.pushUser(row.user_id, {
        type: 'chat.event',
        session_id: zombieProgress.chat_session_id,
        message: chatService.toChatMessageDTO(zombieProgress),
      });
    }
    // T-δ 终态取消 pending 注入（僵尸失败同为终态落点）
    pushDroppedInjects(row.user_id, chatService.dropQueuedInjects(db, bound.chat_session_id));
    chatService.convertChatSession(db, bound.chat_session_id);
    createTaskNotification(db, { user_id: row.user_id, task_id: row.id, type: 'task_failed', detail: err });
    insertAuditLog(db, { actor_id: null, actor_type: 'system', action: 'task_zombie_fail', target: row.public_id, ip: null });
    wsHub.pushUser(row.user_id, { type: 'task.status', task_id: row.public_id, status: 'failed' });
    app.log.error({ publicId: row.public_id, attempts }, 'assigned zombie: requeue cap exhausted → failed');
    return true;
  };

  /**
   * assigned 僵尸周期扫描（搭载看门狗 tick；bugreport §6.1 根治补充）：对账扫描只在
   * agent 重连（hello）时触发——hub 重启落在派发窗口内、agent 于宽限期内重连的场景，
   * 仅靠 hello 驱动永不收敛；周期扫描保证宽限到期自动恢复（限次回队/超限 failed），
   * 并发槽不被永久独占。与对账共用同一判定函数 decideAssignedZombie（DRY）。
   */
  const sweepAssignedZombies = (): void => {
    const rows = db
      .prepare(
        "SELECT id, user_id, public_id, agent_id, requeue_attempts, assigned_at FROM tasks WHERE status = 'assigned' AND agent_id IS NOT NULL",
      )
      .all() as Array<{ id: number; user_id: number; public_id: string; agent_id: number; requeue_attempts: number; assigned_at: string | null }>;
    const redispatch = new Set<number>();
    for (const row of rows) {
      const decision = decideAssignedZombie(row, Date.now(), opts.assignGraceMs ?? ASSIGNED_ZOMBIE_GRACE_MS, opts.zombieRequeueMax ?? ZOMBIE_REQUEUE_MAX);
      if (!decision) continue;
      if (disposeAssignedZombie(row, decision)) redispatch.add(row.agent_id);
    }
    for (const agentId of redispatch) dispatchForAgent(agentId); // 回队后立即重派（不等下一派发触发点）
  };

  function applyReconciliation(agentId: number, userId: number, hello: { running_tasks: string[]; completed_pending: string[] }): void {
    const ids = [...hello.running_tasks, ...hello.completed_pending];
    const declared = ids
      .map((id) => {
        const row = taskRef(id);
        return row ? { public_id: row.public_id, status: row.status } : undefined;
      })
      .filter((r): r is { public_id: string; status: string } => r !== undefined);
    // 僵尸判别：running 一律扫描；waiting_confirm 仅当无 question 消息（agent 丢失问答状态）才视为僵尸，
    // 有 question = 正常等待用户答复（C5 answer 环不受影响）；
    // assigned 扩围（bugreport §6.1）：assign 帧丢失形态——超宽限未申报 → 限次回队/超限 failed
    const agentTasks = db
      .prepare(
        `SELECT t.public_id, t.status, t.assigned_at, t.requeue_attempts FROM tasks t
         WHERE t.agent_id = ? AND (t.status = 'running' OR (t.status = 'waiting_confirm'
           AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.task_id = t.id AND m.kind = 'question'))
           OR t.status = 'assigned')`
      )
      .all(agentId) as Array<{ public_id: string; status: string; assigned_at: string | null; requeue_attempts: number }>;
    const seen = new Set(declared.map((d) => d.public_id));
    const views = [...declared, ...agentTasks.filter((r) => !seen.has(r.public_id))];
    const actions = decideReconciliation(hello, views, true, {
      nowMs: Date.now(),
      graceMs: opts.assignGraceMs ?? ASSIGNED_ZOMBIE_GRACE_MS,
      maxRequeues: opts.zombieRequeueMax ?? ZOMBIE_REQUEUE_MAX,
    });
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
        case 'zombie_requeue':
          // assigned 僵尸：回队 pending（主表合法；看门狗同形——agent_id 保留作派发审计）+ 计数 + 审计；
          // hello 流程随后的 dispatchForAgent 立即重派（槽位释放，不阻塞后续派发）
          if (row && row.agent_id === agentId && row.user_id === userId) {
            disposeAssignedZombie(row, 'requeue');
          }
          break;
        case 'zombie_exhausted':
          // 限次已尽：主表 assigned→failed 为合法落点（assigned→interrupted 不在钉死主表内）；
          // error+通知+审计浮出人工，防派发→丢失→重派无限循环
          if (row && row.agent_id === agentId && row.user_id === userId) {
            disposeAssignedZombie(row, 'failed');
          }
          break;
        case 'reject':
          send(agentConns.get(agentId), { type: 'reconcile_reject', task_id: action.public_id, reason: action.reason });
          break;
      }
    }
    awaitingTerminal.set(agentId, awaitSet);
  }

  // B6 吊销时效：活连接 60s 周期重查 token_hash（cc §1.1）
  const revokeTimer = setInterval(() => {
    for (const [agentId, conn] of agentConns) {
      const row = db.prepare('SELECT token_hash FROM agents WHERE id = ?').get(agentId) as { token_hash: string } | undefined;
      if (!row || row.token_hash !== conn.tokenHash) {
        conn.socket.close(CLOSE_CODES.REVOKED, 'revoked');
      }
    }
  }, 60_000);
  /**
   * waiting_confirm 等待提醒周期扫描（T-102，与看门狗/僵尸扫描同 tick）：停留超阈值
   * （缺省 24h，waitingRemindMs）的任务 → 绑定会话推一条「任务还在等你确认」系统提醒。
   * 只提醒不熔断（状态机不动、不自动取消）；每轮 waiting 恰好一条（本轮 question 之后
   * 已有提醒行则跳过，判定在服务层）；命中行经 chat.event 实时下行会话属主。
   */
  const sweepWaitingReminders = (): void => {
    const hits = chatService.sweepWaitingConfirmReminders(db, { thresholdMs: opts.waitingRemindMs ?? WAITING_REMIND_DEFAULT_S * 1000, now: Date.now() });
    for (const hit of hits) {
      wsHub.pushUser(hit.userId, { type: 'chat.event', session_id: hit.chatSessionId, message: chatService.toChatMessageDTO(hit.row) });
      app.log.info({ publicId: hit.taskPublicId, chatId: hit.chatSessionId }, 'waiting_confirm reminder pushed to bound session');
    }
  };

  const timer = setInterval(() => {
    scanWatchdog(db, Date.now(), wsHub.pushUser, offlineSince);
    sweepAssignedZombies(); // assigned 僵尸周期扫描（与看门狗同 tick；不依赖 agent 重连）
    sweepWaitingReminders(); // T-102 waiting_confirm 等待提醒（同 tick；只提醒不熔断）
  }, opts.watchdogIntervalMs ?? 15_000);
  app.addHook('onClose', () => {
    clearInterval(timer);
    clearInterval(revokeTimer);
  });
}