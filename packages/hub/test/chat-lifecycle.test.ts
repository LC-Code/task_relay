/**
 * 会话全生命周期伴随频道（T-β）集成测试：
 * 转化建任务不关会话（绑定+残留引用清除+转化校验）、任务终态 → converted、取消软解绑回
 * active、重排队恢复绑定与执行结果列重置；REST 面 DELETE 结束守卫与列表 converted 过滤。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { hashPassword } from '../src/auth/password.js';
import { createAgent, createProject, createTask, openDatabase, updateAgentHeartbeat, updateTaskStatus, type HubDb } from '../src/db/index.js';
import * as chatService from '../src/services/chat-service.js';
import { cancelTask, createTaskForUser, handleComplete, handleFail, requeueTask } from '../src/services/task-service.js';
import { wsHub } from '../src/ws/gateway.js';

const SECRET = 'chat-secret-chat-secret-chat-secret-1';
let hub: HubDb;
let app: FastifyInstance;
let port: number;
let dbDir: string;

const origAgentSend = wsHub.agentSend;
const origAgentConnected = wsHub.agentConnected;

beforeAll(async () => {
  dbDir = mkdtempSync(join(tmpdir(), 'tr-chat-lc-'));
  hub = openDatabase(join(dbDir, 'hub.sqlite'));
  app = await buildApp({ db: hub.db, jwtSecret: SECRET });
  await app.listen({ port: 0, host: '127.0.0.1' });
  port = (app.server.address() as AddressInfo).port;
  wsHub.agentConnected = () => true;
  wsHub.agentSend = () => undefined;
});

afterAll(async () => {
  wsHub.agentSend = origAgentSend;
  wsHub.agentConnected = origAgentConnected;
  await app.close();
  hub.close();
  rmSync(dbDir, { recursive: true, force: true });
});

async function login(email: string, password = 'longenough1'): Promise<string> {
  if (!hub.db.prepare('SELECT id FROM users WHERE email = ?').get(email)) {
    hub.db
      .prepare('INSERT INTO users (email, password_hash, name, role, status) VALUES (?, ?, ?, ?, ?)')
      .run(email, hashPassword(password), 'n', 'user', 'active');
  } else {
    hub.db.prepare("UPDATE users SET status = 'active' WHERE email = ?").run(email);
  }
  const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password } });
  return r.json().token as string;
}

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

let tokA: string;
let idA: number;
let projA: { id: number };

beforeAll(async () => {
  tokA = await login('chat-lc-a@tp.test');
  idA = (hub.db.prepare("SELECT id FROM users WHERE email = 'chat-lc-a@tp.test'").get() as { id: number }).id;
  projA = createProject(hub.db, { user_id: idA, name: 'projLc', repo_path: '/home/lc/proj', base_branch: 'main' });
  const agentRow = createAgent(hub.db, {
    user_id: idA, project_id: projA.id, name: 'agentLc', token_hash: 'h-lc', key_mask: 'm',
    allowed_workdirs: ['/home/lc'], max_concurrency: 1,
  });
  updateAgentHeartbeat(hub.db, agentRow.id, { status: 'online', last_seen_at: new Date().toISOString() });
});

/* ---------- 测试夹具（服务层直连 hub.db） ---------- */

/** 建会话（服务层直建，绕开 REST 派发；不带消息旧路径） */
function mkSessionRow(): number {
  const res = chatService.createChatSessionForUser(hub.db, idA, projA.id);
  expect(res.ok).toBe(true);
  return (res as { session: { id: number } }).session.id;
}

/** 建任务行并绑定会话（状态由调用方随后推进；绑定后自动满足转化独占前提） */
function mkBoundTask(sid: number, title: string): number {
  const row = createTask(hub.db, {
    user_id: idA, project_id: projA.id, title, description: '描述', priority: 'medium',
    permission_mode: null, timeout_s: null, max_budget_usd: null, auto_commit_push: 1,
    followup_of: null, parent_source: null,
  });
  hub.db.prepare('UPDATE tasks SET chat_session_id = ? WHERE id = ?').run(sid, row.id);
  return row.id;
}

function sessStatus(sid: number): string | null {
  return (hub.db.prepare('SELECT status FROM chat_sessions WHERE id = ?').get(sid) as { status: string } | undefined)?.status ?? null;
}

function taskRow(id: number): Record<string, unknown> {
  return hub.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as Record<string, unknown>;
}

/** 推进任务状态至 running（pending→running 主表合法路径，直改免派发依赖） */
function toRunning(taskId: number): void {
  updateTaskStatus(hub.db, taskId, idA, ['pending'], 'running');
}

describe('服务层：转化建任务（T-β 不关会话）', () => {
  it('绑定落库 + 会话保持 active + 残留引用清除（他 cancelled 任务引用 → NULL）', () => {
    const sid = mkSessionRow();
    const tOld = mkBoundTask(sid, '旧任务');
    updateTaskStatus(hub.db, tOld, idA, ['pending'], 'cancelled'); // 软解绑：cancelled 不占转化

    const res = createTaskForUser(hub.db, idA, { project_id: projA.id, title: '新任务', chat_session_id: sid });
    expect(res.ok).toBe(true);
    expect(sessStatus(sid)).toBe('active'); // 伴随频道：不再关闭
    expect((res as { task: Record<string, unknown> }).task.chat_session_id).toBe(sid);
    expect(taskRow(tOld).chat_session_id).toBeNull(); // 转化独占：残留引用清除
  });

  it('转化校验：非 active（closed/converted）→ session_not_active；回合中 → turn_in_progress；被占 → chat_session_occupied', () => {
    const closedSid = mkSessionRow();
    hub.db.prepare("UPDATE chat_sessions SET status = 'closed' WHERE id = ?").run(closedSid);
    expect(createTaskForUser(hub.db, idA, { project_id: projA.id, title: 'x', chat_session_id: closedSid })).toEqual({
      ok: false,
      code: 'session_not_active',
    });

    const convertedSid = mkSessionRow();
    hub.db.prepare("UPDATE chat_sessions SET status = 'converted' WHERE id = ?").run(convertedSid);
    expect(createTaskForUser(hub.db, idA, { project_id: projA.id, title: 'x', chat_session_id: convertedSid })).toEqual({
      ok: false,
      code: 'session_not_active',
    });

    const busySid = mkSessionRow();
    hub.db
      .prepare("INSERT INTO chat_messages (chat_session_id, role, kind, content, status) VALUES (?, 'user', 'message', '聊聊', 'pending')")
      .run(busySid);
    expect(createTaskForUser(hub.db, idA, { project_id: projA.id, title: 'x', chat_session_id: busySid })).toEqual({
      ok: false,
      code: 'turn_in_progress',
    });

    const occSid = mkSessionRow();
    mkBoundTask(occSid, '占用任务'); // pending 绑定 = 非终态占用
    expect(createTaskForUser(hub.db, idA, { project_id: projA.id, title: 'x', chat_session_id: occSid })).toEqual({
      ok: false,
      code: 'chat_session_occupied',
    });
  });
});

describe('服务层：任务终态 → 会话 converted（伴随频道归档）', () => {
  it('done → converted；failed → converted；closed（人工弃置）不复活', () => {
    const sDone = mkSessionRow();
    const tDone = mkBoundTask(sDone, '完成任务');
    toRunning(tDone);
    expect(handleComplete(hub.db, taskRow(tDone).public_id as string, { session_id: 'cli', result: '完成' })).toMatchObject({ ok: true });
    expect(sessStatus(sDone)).toBe('converted');

    const sFail = mkSessionRow();
    const tFail = mkBoundTask(sFail, '失败任务');
    toRunning(tFail);
    expect(handleFail(hub.db, taskRow(tFail).public_id as string, 'timeout')).toMatchObject({ ok: true });
    expect(sessStatus(sFail)).toBe('converted');

    // closed 不复活：人工弃置优先（终态转化只经 active 行）
    const sClosed = mkSessionRow();
    hub.db.prepare("UPDATE chat_sessions SET status = 'closed' WHERE id = ?").run(sClosed);
    const tClosed = mkBoundTask(sClosed, '弃置会话任务');
    toRunning(tClosed);
    expect(handleComplete(hub.db, taskRow(tClosed).public_id as string, { session_id: 'cli', result: '完成' })).toMatchObject({ ok: true });
    expect(sessStatus(sClosed)).toBe('closed');
  });

  it('无绑定会话的任务终态不影响任何会话（未绑定天然保持 active）', () => {
    const sid = mkSessionRow();
    const t = createTask(hub.db, {
      user_id: idA, project_id: projA.id, title: '无绑定', description: null, priority: 'medium',
      permission_mode: null, timeout_s: null, max_budget_usd: null, auto_commit_push: 1,
      followup_of: null, parent_source: null,
    });
    toRunning(t.id);
    expect(handleComplete(hub.db, t.public_id, { session_id: 'cli', result: 'r' })).toMatchObject({ ok: true });
    expect(sessStatus(sid)).toBe('active');
  });
});

describe('服务层：cancel → 软解绑回 active', () => {
  it('取消伴随期任务：会话保持 active、任务行保留引用（重排队恢复绑定判据）', () => {
    const sid = mkSessionRow();
    const t = mkBoundTask(sid, '取消任务');
    toRunning(t);
    expect(cancelTask(hub.db, taskRow(t).public_id as string, idA)).toMatchObject({
      ok: true,
      wasRunning: true,
      agent_id: null,
    });
    expect(sessStatus(sid)).toBe('active');
    expect(taskRow(t).chat_session_id).toBe(sid); // 软解绑 = 引用保留
  });

  it('防御路径：会话被置 converted 后取消运行中任务 → 回 active（守卫完备下不可达，防御性收尾）', () => {
    const sid = mkSessionRow();
    const t = mkBoundTask(sid, '防御取消');
    toRunning(t);
    hub.db.prepare("UPDATE chat_sessions SET status = 'converted' WHERE id = ?").run(sid);
    expect(cancelTask(hub.db, taskRow(t).public_id as string, idA)).toMatchObject({ ok: true, wasRunning: true, agent_id: null });
    expect(sessStatus(sid)).toBe('active');
  });
});

describe('服务层：requeue（cancelled→pending 复活 + 会话可用性 + 结果列重置）', () => {
  it('会话空闲 → 恢复绑定 + 执行结果列全清零；interrupted 同形', () => {
    const sid = mkSessionRow();
    const t = mkBoundTask(sid, '重跑任务');
    toRunning(t);
    updateTaskStatus(hub.db, t, idA, ['running'], 'cancelled');
    hub.db
      .prepare(
        `UPDATE tasks SET result_summary = '旧摘要', error = '旧错误', cost_usd = 1.5, num_turns = 9,
           model_usage_json = '{}', diff_snapshot = 'd', commits_json = '[]', session_id = 'old-cli',
           started_at = '2026-01-01 00:00:00', finished_at = '2026-01-02 00:00:00' WHERE id = ?`,
      )
      .run(t);

    expect(requeueTask(hub.db, taskRow(t).public_id as string, idA)).toEqual({ ok: true });
    const row = taskRow(t);
    expect(row.status).toBe('pending'); // cancelled→pending 复活边合法
    expect(row.chat_session_id).toBe(sid); // 会话空闲 → 恢复绑定（伴随延续）
    expect(row.agent_id).toBeNull();
    // 重跑前执行结果列重置（全部清空，新一轮重新回写）
    for (const col of ['result_summary', 'error', 'cost_usd', 'num_turns', 'model_usage_json', 'diff_snapshot', 'commits_json', 'session_id', 'started_at', 'finished_at']) {
      expect(row[col], col).toBeNull();
    }

    const sidI = mkSessionRow();
    const tI = mkBoundTask(sidI, '打断恢复');
    toRunning(tI);
    updateTaskStatus(hub.db, tI, idA, ['running'], 'interrupted');
    expect(requeueTask(hub.db, taskRow(tI).public_id as string, idA)).toEqual({ ok: true });
    expect(taskRow(tI).status).toBe('pending'); // interrupted→pending 同任务回队
    expect(taskRow(tI).chat_session_id).toBe(sidI); // 会话空闲 → 同样恢复绑定（与 cancelled 同形）
  });

  it('会话被其他非终态任务占用 → 清引用无伴随重跑；会话已关 → 同样清引用', () => {
    const sidOcc = mkSessionRow();
    const tOld = mkBoundTask(sidOcc, '被占重跑');
    toRunning(tOld);
    updateTaskStatus(hub.db, tOld, idA, ['running'], 'cancelled');
    const holder = mkBoundTask(sidOcc, '占用者'); // pending 绑定 = 占用
    expect(requeueTask(hub.db, taskRow(tOld).public_id as string, idA)).toEqual({ ok: true });
    expect(taskRow(tOld).chat_session_id).toBeNull(); // 被占 → 清引用
    expect(taskRow(holder).status).toBe('pending');

    const sidClosed = mkSessionRow();
    const t2 = mkBoundTask(sidClosed, '关会话重跑');
    toRunning(t2);
    updateTaskStatus(hub.db, t2, idA, ['running'], 'cancelled');
    hub.db.prepare("UPDATE chat_sessions SET status = 'closed' WHERE id = ?").run(sidClosed);
    expect(requeueTask(hub.db, taskRow(t2).public_id as string, idA)).toEqual({ ok: true });
    expect(taskRow(t2).chat_session_id).toBeNull(); // 已关 → 无伴随重跑
  });

  it('占用语义边界：自身 interrupted 不计占用（可恢复绑定），他任务 interrupted 仍占用（清引用）', () => {
    // 自身 interrupted + 会话空闲 → 恢复绑定（与 cancelled 同形；占用计数排除自身）
    const sidSelf = mkSessionRow();
    const tSelf = mkBoundTask(sidSelf, '打断自恢复');
    toRunning(tSelf);
    updateTaskStatus(hub.db, tSelf, idA, ['running'], 'interrupted');
    expect(requeueTask(hub.db, taskRow(tSelf).public_id as string, idA)).toEqual({ ok: true });
    expect(taskRow(tSelf).chat_session_id).toBe(sidSelf);

    // 他任务 interrupted 占用会话 → 重排队清引用（interrupted 非终止态，占语义不变）
    const sidOcc = mkSessionRow();
    const tOther = mkBoundTask(sidOcc, '打断占用者');
    toRunning(tOther);
    updateTaskStatus(hub.db, tOther, idA, ['running'], 'interrupted');
    const tRe = mkBoundTask(sidOcc, '被打占重跑');
    toRunning(tRe);
    updateTaskStatus(hub.db, tRe, idA, ['running'], 'cancelled');
    expect(requeueTask(hub.db, taskRow(tRe).public_id as string, idA)).toEqual({ ok: true });
    expect(taskRow(tRe).chat_session_id).toBeNull(); // 他任务 interrupted 仍算占用
  });

  it('旧失败用例防御：done/running requeue 仍拒（bad_transition 不变）', () => {
    const sid = mkSessionRow();
    const t = mkBoundTask(sid, '拒绝重排');
    toRunning(t);
    updateTaskStatus(hub.db, t, idA, ['running'], 'done');
    expect(requeueTask(hub.db, taskRow(t).public_id as string, idA)).toEqual({ ok: false, code: 'bad_transition' });
  });
});

describe('REST：DELETE 结束守卫（绑定期禁用人工结束）', () => {
  it('非终态绑定 → 409 chat_session_bound；取消软解绑后可关；converted → 409 session_not_active', async () => {
    // 绑定期（pending 引用 = 非终态占用）→ 禁用人工结束
    const sid = mkSessionRow();
    const t = mkBoundTask(sid, '绑定守卫任务');
    const bound = await app.inject({ method: 'DELETE', url: `/api/chat/sessions/${sid}`, headers: auth(tokA) });
    expect(bound.statusCode).toBe(409);
    expect(bound.json()).toEqual({ error: 'chat_session_bound' });

    // 取消 → 软解绑释放占用 → 人工弃置可用（closed 幂等语义见 chat-rest）
    updateTaskStatus(hub.db, t, idA, ['pending'], 'cancelled');
    const freed = await app.inject({ method: 'DELETE', url: `/api/chat/sessions/${sid}`, headers: auth(tokA) });
    expect(freed.statusCode).toBe(204);
    expect(sessStatus(sid)).toBe('closed');

    // converted（已转化归档）→ 不可人工弃置（接续入口保留在归档态）
    const sidC = mkSessionRow();
    const tc = mkBoundTask(sidC, '归档守卫任务');
    toRunning(tc);
    expect(handleComplete(hub.db, taskRow(tc).public_id as string, { session_id: 'cli', result: 'r' })).toMatchObject({ ok: true });
    expect(sessStatus(sidC)).toBe('converted');
    const conv = await app.inject({ method: 'DELETE', url: `/api/chat/sessions/${sidC}`, headers: auth(tokA) });
    expect(conv.statusCode).toBe(409);
    expect(conv.json()).toEqual({ error: 'session_not_active' });
  });
});

describe('REST：会话列表 converted 过滤（归档态可检索）', () => {
  it('status=converted 只回 converted 行（含绑定任务引用）；active 过滤不含已归档', async () => {
    const sidActive = mkSessionRow(); // 留 active 对照
    const sidConv = mkSessionRow();
    const t = mkBoundTask(sidConv, '归档过滤任务');
    toRunning(t);
    expect(handleComplete(hub.db, taskRow(t).public_id as string, { session_id: 'cli', result: 'r' })).toMatchObject({ ok: true });
    expect(sessStatus(sidConv)).toBe('converted');

    const conv = await app.inject({ method: 'GET', url: '/api/chat/sessions?status=converted', headers: auth(tokA) });
    expect(conv.statusCode).toBe(200);
    const convRows = conv.json().sessions as Array<{ id: number; status: string; task: { public_id: string } | null }>;
    expect(convRows.length).toBeGreaterThanOrEqual(1);
    expect(convRows.every((r) => r.status === 'converted')).toBe(true);
    expect(convRows.find((r) => r.id === sidConv)?.task?.public_id).toBe(taskRow(t).public_id); // 互链引用

    const act = await app.inject({
      method: 'GET',
      url: `/api/chat/sessions?status=active&project_id=${projA.id}`,
      headers: auth(tokA),
    });
    expect(act.statusCode).toBe(200);
    const activeIds = (act.json().sessions as Array<{ id: number }>).map((r) => r.id);
    expect(activeIds).toContain(sidActive);
    expect(activeIds).not.toContain(sidConv);
  });
});