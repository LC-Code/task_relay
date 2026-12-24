/**
 * 第三方验收 D：终止态守卫 REST 面（PRD F3：done/failed/cancelled 后一切状态/消息写入 409；
 * architecture §3 终止态守卫；PRD F3 可取消集合；task_list Phase1 重排队语义）。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Ctx } from './helpers.js';
import { authHeader, loginToken, mkProject, mkTask, mkUser, startCtx, statusOf, stopCtx } from './helpers.js';
import { assignTask, insertMessage, updateTaskStatus } from '../../src/db/index.js';

let ctx: Ctx;
let id: number;
let proj: { id: number };
let tok: string;

/** 按文档路径逐级置态（pending→assigned→running→target） */
function makeTask(status: string, title: string, agentId?: number) {
  const t = mkTask(ctx.db, id, proj.id, title);
  if (agentId !== undefined) assignTask(ctx.db, t.id, id, agentId);
  const path: Record<string, string[]> = {
    pending: [],
    assigned: ['assigned'],
    running: ['assigned', 'running'],
    waiting_confirm: ['assigned', 'running', 'waiting_confirm'],
    done: ['assigned', 'running', 'done'],
    failed: ['assigned', 'running', 'failed'],
    cancelled: ['assigned', 'running', 'cancelled'],
    interrupted: ['assigned', 'running', 'interrupted'],
  };
  let cur = 'pending';
  for (const next of path[status]!) {
    updateTaskStatus(ctx.db, t.id, id, [cur], next);
    cur = next;
  }
  expect(statusOf(ctx.db, t.id)).toBe(status);
  return t;
}

beforeAll(async () => {
  ctx = await startCtx('guard');
  id = mkUser(ctx.db, 'guard-a@tp.test').id;
  proj = mkProject(ctx.db, id, '/home/g/proj');
  tok = await loginToken(ctx.app, 'guard-a@tp.test');
});

afterAll(async () => {
  await stopCtx(ctx);
});

const H = () => authHeader(tok);

describe('D1 终止态后消息写入 → 409（PRD F3 终止态守卫）', () => {
  it('[SPEC] done 任务 POST messages → 409（不得写入评论）', async () => {
    const t = makeTask('done', 'g-done');
    const r = await ctx.app.inject({ method: 'POST', url: `/api/tasks/${t.public_id}/messages`, headers: H(), payload: { content: 'late comment' } });
    expect(r.statusCode, 'message write to done task').toBe(409);
    const n = (ctx.db.prepare('SELECT COUNT(*) AS n FROM messages WHERE task_id = ?').get(t.id) as { n: number }).n;
    expect(n).toBe(0);
  });

  it('[SPEC] cancelled 任务 POST messages → 409', async () => {
    const t = makeTask('cancelled', 'g-cancelled');
    const r = await ctx.app.inject({ method: 'POST', url: `/api/tasks/${t.public_id}/messages`, headers: H(), payload: { content: 'late comment' } });
    expect(r.statusCode).toBe(409);
  });

  it('[SPEC] failed 任务 POST messages → 409', async () => {
    const t = makeTask('failed', 'g-failed');
    const r = await ctx.app.inject({ method: 'POST', url: `/api/tasks/${t.public_id}/messages`, headers: H(), payload: { content: 'late comment' } });
    expect(r.statusCode).toBe(409);
  });

  it('conformance：running 任务 POST messages → 201 正常写入', async () => {
    const t = makeTask('running', 'g-running');
    const r = await ctx.app.inject({ method: 'POST', url: `/api/tasks/${t.public_id}/messages`, headers: H(), payload: { content: 'ok' } });
    expect(r.statusCode).toBe(201);
  });
});

describe('D2 终止态后状态操作 → 409/404', () => {
  it('done/failed/cancelled：cancel → 409；done/failed requeue → 409；cancelled requeue → 200 回 pending（T-β 复活边，经需求方批准）', async () => {
    for (const st of ['done', 'failed', 'cancelled'] as const) {
      const t = makeTask(st, `g-${st}`);
      const c = await ctx.app.inject({ method: 'POST', url: `/api/tasks/${t.public_id}/cancel`, headers: H() });
      expect(c.statusCode, `cancel ${st}`).toBe(409);
      const rq = await ctx.app.inject({ method: 'POST', url: `/api/tasks/${t.public_id}/requeue`, headers: H() });
      if (st === 'cancelled') {
        // T-β：cancelled 任务可「重新排队」（cancelled→pending 入主表），重跑前执行结果列重置
        expect(rq.statusCode, `requeue ${st}`).toBe(200);
        expect(statusOf(ctx.db, t.id)).toBe('pending');
      } else {
        expect(rq.statusCode, `requeue ${st}`).toBe(409);
        expect(statusOf(ctx.db, t.id)).toBe(st);
      }
    }
  });

  it('conformance：interrupted → requeue 200 回 pending（同任务手动重排队）', async () => {
    const t = makeTask('interrupted', 'g-int');
    const rq = await ctx.app.inject({ method: 'POST', url: `/api/tasks/${t.public_id}/requeue`, headers: H() });
    expect(rq.statusCode).toBe(200);
    expect(statusOf(ctx.db, t.id)).toBe('pending');
  });

  it('conformance：running → requeue 409（仅 interrupted 可重排队语义）', async () => {
    const t = makeTask('running', 'g-run-rq');
    const rq = await ctx.app.inject({ method: 'POST', url: `/api/tasks/${t.public_id}/requeue`, headers: H() });
    expect(rq.statusCode).toBe(409);
  });
});

describe('D3 可取消集合（PRD F3：pending/assigned/running/waiting_confirm）', () => {
  it('pending/assigned/running/waiting_confirm 取消 → 200；cancel 受理即置 cancelled', async () => {
    for (const st of ['pending', 'assigned', 'running', 'waiting_confirm'] as const) {
      const t = makeTask(st, `g-cancel-${st}`);
      const r = await ctx.app.inject({ method: 'POST', url: `/api/tasks/${t.public_id}/cancel`, headers: H() });
      expect(r.statusCode, `cancel ${st}`).toBe(200);
      expect(statusOf(ctx.db, t.id)).toBe('cancelled');
    }
  });

  it('interrupted 不在可取消集合 → 409', async () => {
    const t = makeTask('interrupted', 'g-cancel-int');
    const r = await ctx.app.inject({ method: 'POST', url: `/api/tasks/${t.public_id}/cancel`, headers: H() });
    expect(r.statusCode).toBe(409);
  });
});

describe('D4 waiting_confirm 答复环（REST 面）', () => {
  it('答复未决问题 → answered；重复答复第二问题前不再命中已答问题', async () => {
    const t = makeTask('waiting_confirm', 'g-wc');
    const q = insertMessage(ctx.db, { task_id: t.id, author_type: 'agent', author_id: null, kind: 'question', content: 'Q?', options: ['A', 'B'], meta: null });
    const r1 = await ctx.app.inject({ method: 'POST', url: `/api/tasks/${t.public_id}/messages`, headers: H(), payload: { content: 'A' } });
    expect(r1.statusCode).toBe(200);
    expect(r1.json().answered).toBe(true);
    expect(statusOf(ctx.db, t.id)).toBe('running');
    const meta = ctx.db.prepare('SELECT meta_json FROM messages WHERE id = ?').get(q.id) as { meta_json: string };
    expect(JSON.parse(meta.meta_json)).toMatchObject({ answered: true, answered_option: 'A' });
    // 回 running 后普通评论 → 201
    const r2 = await ctx.app.inject({ method: 'POST', url: `/api/tasks/${t.public_id}/messages`, headers: H(), payload: { content: 'continue' } });
    expect(r2.statusCode).toBe(201);
  });
});