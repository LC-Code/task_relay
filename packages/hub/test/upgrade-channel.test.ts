/**
 * 升级通道 hub 侧（docs/agent-upgrade.md §5/§6/§8/§9，二期）：
 * - decideHelloUpgrade 判定矩阵（caps 能力声明 / 进行中不重推 / latest 清状态 / 校验和缺失不推送）；
 * - WS 集成：hello 检出落后+caps → upgrade 帧推送 + 审计 + 派发排除；回传帧 → upgrade_state 状态机；
 *   升级完成重连报 latest → 清状态 → 恢复派发；
 * - POST /api/agents/:id/force-upgrade（IDOR 404 / 前置 409 / 取消在跑任务 + force 帧 + 审计）；
 * - POST /api/tasks/:publicId/cancel {rollback}（caps 守卫 409 / cancel 帧 rollback 标志 / 审计）。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WebSocket as WSClient } from 'ws';
import { WebSocket } from 'ws';
import { decideHelloUpgrade, parseCaps, parseUpgradeInfo } from '../src/services/upgrade-service.js';
import type { Ctx } from './third-party/helpers.js';
import { startCtx, stopCtx, mkUser, mkProject, mkAgent, loginToken, PASSWORD } from './third-party/helpers.js';

const BASELINE = '0.3.0+abc1234';
const SHA = 'b'.repeat(64);

let ctx: Ctx;
let dir: string;
let userToken: string;
let userId: number;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const once = (socket: WSClient, pred: (m: Record<string, unknown>) => boolean, label = 'msg', timeoutMs = 4000): Promise<Record<string, unknown>> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`once timeout: ${label}`)), timeoutMs);
    const handler = (raw: Buffer): void => {
      const m = JSON.parse(String(raw)) as Record<string, unknown>;
      if (pred(m)) {
        clearTimeout(timer);
        socket.off('message', handler);
        resolve(m);
      }
    };
    socket.on('message', handler);
  });

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'tr-upgchan-'));
  writeFileSync(join(dir, 'VERSION'), `${BASELINE}\n`);
  writeFileSync(join(dir, 'agent-src.tgz.sha256'), `${SHA}  agent-src.tgz\n`);
  process.env.INSTALLER_DIR = dir;
  ctx = await startCtx('upgchan');
  const user = mkUser(ctx.db, 'upgchan@st.test', 'admin');
  userId = user.id;
  userToken = await loginToken(ctx.app, 'upgchan@st.test', PASSWORD);
});

afterAll(async () => {
  delete process.env.INSTALLER_DIR;
  await stopCtx(ctx);
  rmSync(dir, { recursive: true, force: true });
});

let taskSeq = 0;
/** 在项目内建任务（指定状态/agent 归属），返回 {id, publicId} */
function insertTask(projectId: number, status: string, agentId: number | null = null): { id: number; publicId: string } {
  taskSeq += 1;
  const publicId = `T-9${taskSeq}`;
  const info = ctx.db
    .prepare('INSERT INTO tasks (public_id, user_id, project_id, title, priority, agent_id, status, auto_commit_push) VALUES (?, ?, ?, ?, ?, ?, ?, 1)')
    .run(publicId, userId, projectId, `t-${taskSeq}`, 'medium', agentId, status);
  return { id: Number(info.lastInsertRowid), publicId };
}

const taskStatus = (id: number): string => (ctx.db.prepare('SELECT status FROM tasks WHERE id = ?').get(id) as { status: string }).status;
const agentRow = (id: number): { caps_json: string | null; upgrade_state: string | null; upgrade_state_json: string | null; project_id: number } =>
  ctx.db.prepare('SELECT caps_json, upgrade_state, upgrade_state_json, project_id FROM agents WHERE id = ?').get(id) as never;

/** 直连 agent WS（hello 载荷可定制）；返回 socket + 全帧收集器 */
async function connectAgent(token: string, hello: Record<string, unknown>): Promise<{ ws: WSClient; frames: Record<string, unknown>[] }> {
  const ws = new WebSocket(`ws://127.0.0.1:${ctx.port}/api/agent/ws`, { headers: { authorization: `Bearer ${token}` } });
  const frames: Record<string, unknown>[] = [];
  ws.on('message', (raw) => frames.push(JSON.parse(String(raw)) as Record<string, unknown>));
  await new Promise((r) => ws.once('open', r));
  ws.send(JSON.stringify({ type: 'hello', protocol: 1, hostname: 'h', project_id: 1, allowed_workdirs: [], max_concurrency: 1, running_tasks: [], completed_pending: [], ...hello }));
  await once(ws, (m) => m.type === 'hello_ok', 'hello_ok');
  return { ws, frames };
}

const helloBase = { protocol: 1, hostname: 'h', project_id: 1, allowed_workdirs: [], max_concurrency: 1, running_tasks: [], completed_pending: [] };

describe('decideHelloUpgrade 判定矩阵（§5/§6）', () => {
  it('behind + caps upgrade + 校验和可用 → push + setState pushed', () => {
    const d = decideHelloUpgrade({ version: '0.1.0', caps: ['upgrade'], upgradeState: null });
    expect(d.push).toEqual({ version: BASELINE, src: '/install/agent-src.tgz', sha256: SHA });
    expect(d.setState).toBe('pushed');
  });

  it('behind 但无 caps（旧 agent）→ 不推送（手动路径）', () => {
    const d = decideHelloUpgrade({ version: '0.1.0', caps: null, upgradeState: null });
    expect(d.push).toBeUndefined();
    expect(d.setState).toBeUndefined();
  });

  it('pushed（hub 已发帧但无 agent 回执）+ 仍落后 → 重推（hello 对账恢复死锁；agent 侧幂等）', () => {
    const d = decideHelloUpgrade({ version: '0.1.0', caps: ['upgrade'], upgradeState: 'pushed' });
    expect(d.push).toEqual({ version: BASELINE, src: '/install/agent-src.tgz', sha256: SHA });
    expect(d.setState).toBe('pushed');
    expect(d.reason).toContain('re-push');
  });

  it('accepted/draining（agent 回执证明已受理处理中）→ 不重推不打扰（pending 持久化保证终局）', () => {
    for (const state of ['accepted', 'draining']) {
      const d = decideHelloUpgrade({ version: '0.1.0', caps: ['upgrade'], upgradeState: state });
      expect(d.push, state).toBeUndefined();
      expect(d.setState, state).toBeUndefined();
    }
  });

  it('failed/done 残留 + 仍落后 → 重推（自愈）', () => {
    for (const state of ['failed', 'done']) {
      const d = decideHelloUpgrade({ version: '0.1.0', caps: ['upgrade'], upgradeState: state });
      expect(d.push, state).toBeDefined();
      expect(d.setState, state).toBe('pushed');
    }
  });

  it('latest → 清空状态（升级完成重连自校准）；本就无状态 → 不变', () => {
    const cleared = decideHelloUpgrade({ version: BASELINE, caps: ['upgrade'], upgradeState: 'done' });
    expect(cleared.setState).toBeNull();
    expect(cleared.push).toBeUndefined();
    const stable = decideHelloUpgrade({ version: BASELINE, caps: null, upgradeState: null });
    expect(stable.setState).toBeUndefined();
  });

  it('ahead（本地开发版）/ unknown（版本缺失）→ 不推送不妄判（防降级）', () => {
    expect(decideHelloUpgrade({ version: '9.9.9', caps: ['upgrade'], upgradeState: null }).push).toBeUndefined();
    expect(decideHelloUpgrade({ version: null, caps: ['upgrade'], upgradeState: null }).push).toBeUndefined();
  });

  it('校验和文件缺失（开发源码运行）→ 不推送（sha256 为推送硬前提）', () => {
    const empty = mkdtempSync(join(tmpdir(), 'tr-upgchan-noSha-'));
    process.env.INSTALLER_DIR = empty;
    try {
      const d = decideHelloUpgrade({ version: '0.1.0', caps: ['upgrade'], upgradeState: null });
      expect(d.push).toBeUndefined();
    } finally {
      process.env.INSTALLER_DIR = dir;
      rmSync(empty, { recursive: true, force: true });
    }
  });
});

describe('parseCaps / parseUpgradeInfo', () => {
  it('caps 解析：合法数组/畸形/缺失 → 数组', () => {
    expect(parseCaps('["upgrade"]')).toEqual(['upgrade']);
    expect(parseCaps(null)).toEqual([]);
    expect(parseCaps('not json')).toEqual([]);
    expect(parseCaps('{"a":1}')).toEqual([]);
    expect(parseCaps('["upgrade", 42, ""]')).toEqual(['upgrade']);
  });

  it('upgrade_info 解析：deferred/failed/done 形态；畸形 → null', () => {
    expect(parseUpgradeInfo(JSON.stringify({ running: ['T-1'], chat: 2 }))).toEqual({ running: ['T-1'], chat: 2 });
    expect(parseUpgradeInfo(JSON.stringify({ stage: 'swap', error: 'x' }))).toEqual({ stage: 'swap', error: 'x' });
    expect(parseUpgradeInfo(null)).toBeNull();
    expect(parseUpgradeInfo('{oops')).toBeNull();
    expect(parseUpgradeInfo(JSON.stringify({ junk: 1 }))).toBeNull();
  });
});

describe('WS 集成：hello 推送 + 状态机 + 派发排除（§6/§10）', () => {
  it('落后 + caps → upgrade 帧推送 + 审计 + upgrade_state=pushed + 派发排除；升级完成重连 → 清状态恢复派发', async () => {
    const proj = mkProject(ctx.db, userId, '/home/u/push');
    const made = mkAgent(ctx.db, userId, proj.id);
    const task = insertTask(proj.id, 'pending');
    const { ws, frames } = await connectAgent(made.token, { ...helloBase, version: '0.1.0', caps: ['upgrade'] });

    // upgrade 帧推送（version=基线，src/sha256 齐备，非强制）
    const up = frames.find((f) => f.type === 'upgrade');
    expect(up).toMatchObject({ type: 'upgrade', version: BASELINE, src: '/install/agent-src.tgz', sha256: SHA });
    expect((up as { force?: boolean }).force).toBeUndefined();
    // 审计留痕（§6 安全：actor=system 机器判定）
    const audit = ctx.db
      .prepare("SELECT * FROM audit_logs WHERE action = 'agent_upgrade_push' AND target = ?")
      .get(String(made.agent.id)) as { actor_type: string } | undefined;
    expect(audit?.actor_type).toBe('system');
    expect(agentRow(made.agent.id).upgrade_state).toBe('pushed');

    // 派发排除：pending 任务在 pushed 期间不派发（触发再派发也不给）
    ws.send(JSON.stringify({ type: 'agent_ready' }));
    await sleep(250);
    expect(frames.some((f) => f.type === 'assign')).toBe(false);

    // 回传帧状态机：accepted → draining（deferred 清单）→ done
    ws.send(JSON.stringify({ type: 'upgrade_accepted', version: '0.1.0' }));
    await sleep(60);
    expect(agentRow(made.agent.id).upgrade_state).toBe('accepted');
    ws.send(JSON.stringify({ type: 'upgrade_deferred', running: [task.publicId], chat: 1 }));
    await sleep(60);
    const draining = agentRow(made.agent.id);
    expect(draining.upgrade_state).toBe('draining');
    expect(JSON.parse(draining.upgrade_state_json ?? '{}')).toMatchObject({ running: [task.publicId], chat: 1 });
    ws.send(JSON.stringify({ type: 'upgrade_done', version: BASELINE }));
    await sleep(60);
    expect(agentRow(made.agent.id).upgrade_state).toBe('done');

    // 升级后重连：hello 报新版本（latest）→ 清状态 → 派发恢复（assign 到达）
    ws.close();
    await sleep(120);
    const re = await connectAgent(made.token, { ...helloBase, version: BASELINE, caps: ['upgrade'] });
    // assign 与 hello_ok 同 tick 发出：帧收集器先于 hello 挂载（竞态防护）→ 轮询收集帧
    let assign: Record<string, unknown> | undefined;
    for (let i = 0; i < 40 && assign === undefined; i += 1) {
      assign = re.frames.find((f) => f.type === 'assign');
      if (assign === undefined) await sleep(50);
    }
    expect(assign?.task_id).toBe(task.publicId);
    expect(agentRow(made.agent.id).upgrade_state).toBeNull();
    re.ws.close();
  });

  it('旧 agent（无 caps）落后 → 不推送（仅手动路径）；hello caps 落库', async () => {
    const made = mkAgent(ctx.db, userId, mkProject(ctx.db, userId, '/home/u/nocaps').id);
    const { ws, frames } = await connectAgent(made.token, { ...helloBase, version: '0.1.0' }); // 无 caps
    await sleep(200);
    expect(frames.some((f) => f.type === 'upgrade')).toBe(false);
    const ag = agentRow(made.agent.id);
    expect(ag.caps_json).toBeNull();
    expect(ag.upgrade_state).toBeNull();
    ws.close();
    // 新 agent hello caps 落库（推送判定源）
    const made2 = mkAgent(ctx.db, userId, mkProject(ctx.db, userId, '/home/u/caps').id);
    const c2 = await connectAgent(made2.token, { ...helloBase, version: BASELINE, caps: ['upgrade'] });
    expect(JSON.parse(agentRow(made2.agent.id).caps_json ?? '[]')).toEqual(['upgrade']);
    c2.ws.close();
  });

  it('upgrade_failed → failed 状态 + stage/error 详情（UI 浮出数据源）', async () => {
    const made = mkAgent(ctx.db, userId, mkProject(ctx.db, userId, '/home/u/fail').id);
    const { ws } = await connectAgent(made.token, { ...helloBase, version: '0.1.0', caps: ['upgrade'] });
    ws.send(JSON.stringify({ type: 'upgrade_failed', stage: 'verify', error: 'sha256 mismatch' }));
    await sleep(80);
    const row = agentRow(made.agent.id);
    expect(row.upgrade_state).toBe('failed');
    expect(parseUpgradeInfo(row.upgrade_state_json)).toEqual({ stage: 'verify', error: 'sha256 mismatch' });
    ws.close();
  });

  it('pushed 无回执 + 重连仍落后 → hello 对账重推（2026-12-26 死锁自校准出口）；状态保持 pushed', async () => {
    const made = mkAgent(ctx.db, userId, mkProject(ctx.db, userId, '/home/u/repush').id);
    const c1 = await connectAgent(made.token, { ...helloBase, version: '0.1.0', caps: ['upgrade'] });
    // 首推到达（state=pushed）；模拟 agent 忽略/帧丢失：不发任何 upgrade 回执 → 断开重连
    await sleep(150);
    expect(c1.frames.some((f) => f.type === 'upgrade')).toBe(true);
    expect(agentRow(made.agent.id).upgrade_state).toBe('pushed');
    c1.ws.close();
    await sleep(120);
    const c2 = await connectAgent(made.token, { ...helloBase, version: '0.1.0', caps: ['upgrade'] });
    await sleep(150);
    // 重连对账重推：第二次连接再次收到 upgrade 帧（hub 不再被 in-flight 短路卡死）
    expect(c2.frames.some((f) => f.type === 'upgrade')).toBe(true);
    expect(agentRow(made.agent.id).upgrade_state).toBe('pushed');
    // 对照：agent 回执 accepted 后重连 → 不重推（回执证明处理中，不打扰 drain）
    c2.ws.send(JSON.stringify({ type: 'upgrade_accepted', version: '0.1.0' }));
    await sleep(80);
    expect(agentRow(made.agent.id).upgrade_state).toBe('accepted');
    c2.ws.close();
    await sleep(120);
    const c3 = await connectAgent(made.token, { ...helloBase, version: '0.1.0', caps: ['upgrade'] });
    await sleep(150);
    expect(c3.frames.some((f) => f.type === 'upgrade')).toBe(false);
    expect(agentRow(made.agent.id).upgrade_state).toBe('accepted');
    c3.ws.close();
  });
});

describe('POST /api/agents/:id/force-upgrade（§8）', () => {
  it('IDOR：他属主 agent → 404', async () => {
    const other = mkUser(ctx.db, 'other-force@st.test');
    const made = mkAgent(ctx.db, other.id, mkProject(ctx.db, other.id, '/home/u/other').id);
    const res = await ctx.app.inject({ method: 'POST', url: `/api/agents/${made.agent.id}/force-upgrade`, headers: { authorization: `Bearer ${userToken}` } });
    expect(res.statusCode).toBe(404);
  });

  it('离线 / 无 caps / 非落后 → 409（agent_offline / upgrade_unsupported / nothing_to_upgrade）', async () => {
    // 离线（从未连接）：caps 齐备也拒
    const offline = mkAgent(ctx.db, userId, mkProject(ctx.db, userId, '/home/u/off').id);
    ctx.db.prepare("UPDATE agents SET caps_json = ?, version = '0.1.0' WHERE id = ?").run(JSON.stringify(['upgrade']), offline.agent.id);
    const r1 = await ctx.app.inject({ method: 'POST', url: `/api/agents/${offline.agent.id}/force-upgrade`, headers: { authorization: `Bearer ${userToken}` } });
    expect(r1.statusCode).toBe(409);
    expect(r1.json().error).toBe('agent_offline');

    // 在线但无 caps（旧 agent）→ upgrade_unsupported
    const made2 = mkAgent(ctx.db, userId, mkProject(ctx.db, userId, '/home/u/nocaps2').id);
    ctx.db.prepare("UPDATE agents SET version = '0.1.0' WHERE id = ?").run(made2.agent.id);
    const online = await connectAgent(made2.token, { ...helloBase, version: '0.1.0' });
    const r2 = await ctx.app.inject({ method: 'POST', url: `/api/agents/${made2.agent.id}/force-upgrade`, headers: { authorization: `Bearer ${userToken}` } });
    expect(r2.statusCode).toBe(409);
    expect(r2.json().error).toBe('upgrade_unsupported');
    online.ws.close();

    // 在线 + caps 但版本已达基线 → nothing_to_upgrade（防降级/无意义）
    const made3 = mkAgent(ctx.db, userId, mkProject(ctx.db, userId, '/home/u/latest').id);
    const latest = await connectAgent(made3.token, { ...helloBase, version: BASELINE, caps: ['upgrade'] });
    const r3 = await ctx.app.inject({ method: 'POST', url: `/api/agents/${made3.agent.id}/force-upgrade`, headers: { authorization: `Bearer ${userToken}` } });
    expect(r3.statusCode).toBe(409);
    expect(r3.json().error).toBe('nothing_to_upgrade');
    latest.ws.close();
  });

  it('强制升级：取消在跑/待确认任务（cancelled）+ 未执行任务不动 + cancel 帧 + upgrade{force:true} + 审计', async () => {
    const proj = mkProject(ctx.db, userId, '/home/u/force');
    const made = mkAgent(ctx.db, userId, proj.id);
    const { ws, frames } = await connectAgent(made.token, { ...helloBase, version: '0.1.0', caps: ['upgrade'] });
    const tRun = insertTask(proj.id, 'running', made.agent.id);
    const tWait = insertTask(proj.id, 'waiting_confirm', made.agent.id);
    const tPend = insertTask(proj.id, 'pending', made.agent.id);

    const res = await ctx.app.inject({ method: 'POST', url: `/api/agents/${made.agent.id}/force-upgrade`, headers: { authorization: `Bearer ${userToken}` } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true });
    const cancelled = res.json().cancelled as string[];
    expect(cancelled.sort()).toEqual([tRun.publicId, tWait.publicId].sort());
    // 状态迁移：running/waiting_confirm → cancelled；pending 不动（未执行无更改）
    expect(taskStatus(tRun.id)).toBe('cancelled');
    expect(taskStatus(tWait.id)).toBe('cancelled');
    expect(taskStatus(tPend.id)).toBe('pending');
    // agent 收帧：cancel ×2（既有路径中断 executor）+ upgrade{force:true}
    await sleep(150);
    const cancelFrames = frames.filter((f) => f.type === 'cancel');
    expect(cancelFrames).toHaveLength(2);
    expect(cancelFrames.map((f) => f.task_id).sort()).toEqual([tRun.publicId, tWait.publicId].sort());
    const forceFrame = frames.find((f) => f.type === 'upgrade' && f.force === true);
    expect(forceFrame).toMatchObject({ type: 'upgrade', version: BASELINE, src: '/install/agent-src.tgz', sha256: SHA });
    // §8 回滚范围精确制：force 帧 tasks = 被取消任务集（agent 仅回滚这些）
    expect((forceFrame as { tasks?: string[] }).tasks?.sort()).toEqual([tRun.publicId, tWait.publicId].sort());
    // 审计（actor=user 人工决断）
    const audit = ctx.db
      .prepare("SELECT * FROM audit_logs WHERE action = 'agent_upgrade_force' AND target = ?")
      .get(String(made.agent.id)) as { actor_type: string; actor_id: number } | undefined;
    expect(audit).toMatchObject({ actor_type: 'user', actor_id: userId });
    ws.close();
  });
});

describe('POST /api/tasks/:publicId/cancel {rollback}（§9）', () => {
  it('取消并回滚：caps agent 在跑任务 → cancelled + cancel 帧带 rollback:true + 审计', async () => {
    const proj = mkProject(ctx.db, userId, '/home/u/rb');
    const made = mkAgent(ctx.db, userId, proj.id);
    const { ws, frames } = await connectAgent(made.token, { ...helloBase, version: BASELINE, caps: ['upgrade'] });
    const task = insertTask(proj.id, 'running', made.agent.id);

    const res = await ctx.app.inject({ method: 'POST', url: `/api/tasks/${task.publicId}/cancel`, payload: { rollback: true }, headers: { authorization: `Bearer ${userToken}` } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ wasRunning: true, rollback: true });
    expect(taskStatus(task.id)).toBe('cancelled');
    await sleep(120);
    const cancelFrame = frames.find((f) => f.type === 'cancel');
    expect(cancelFrame).toMatchObject({ task_id: task.publicId, rollback: true });
    const audit = ctx.db
      .prepare("SELECT * FROM audit_logs WHERE action = 'task_cancel_rollback' AND target = ?")
      .get(task.publicId) as { actor_id: number } | undefined;
    expect(audit?.actor_id).toBe(userId);
    ws.close();
  });

  it('waiting_confirm 任务回滚：无 executor 也发 cancel 帧（agent 立即回滚路径）', async () => {
    const proj = mkProject(ctx.db, userId, '/home/u/rb2');
    const made = mkAgent(ctx.db, userId, proj.id);
    const { ws, frames } = await connectAgent(made.token, { ...helloBase, version: BASELINE, caps: ['upgrade'] });
    const task = insertTask(proj.id, 'waiting_confirm', made.agent.id);

    const res = await ctx.app.inject({ method: 'POST', url: `/api/tasks/${task.publicId}/cancel`, payload: { rollback: true }, headers: { authorization: `Bearer ${userToken}` } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ wasRunning: false, rollback: true });
    await sleep(120);
    expect(frames.some((f) => f.type === 'cancel' && f.rollback === true)).toBe(true);
    ws.close();
  });

  it('无 caps 旧 agent → 409 rollback_unsupported（拒绝先于取消，不产生半态）', async () => {
    const proj = mkProject(ctx.db, userId, '/home/u/rb3');
    const made = mkAgent(ctx.db, userId, proj.id); // 无 caps（hello 前直接建行）
    const task = insertTask(proj.id, 'running', made.agent.id);

    const res = await ctx.app.inject({ method: 'POST', url: `/api/tasks/${task.publicId}/cancel`, payload: { rollback: true }, headers: { authorization: `Bearer ${userToken}` } });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('rollback_unsupported');
    // 任务仍 running（用户可再发普通取消）
    expect(taskStatus(task.id)).toBe('running');
  });

  it('IDOR：他属主任务 → 404；非法 body → 400；普通取消帧不带 rollback', async () => {
    const other = mkUser(ctx.db, 'other-cancel@st.test');
    const otherProj = mkProject(ctx.db, other.id, '/home/u/other2');
    ctx.db
      .prepare('INSERT INTO tasks (public_id, user_id, project_id, title, priority, status, auto_commit_push) VALUES (?, ?, ?, ?, ?, ?, 1)')
      .run('T-890001', other.id, otherProj.id, 'other', 'medium', 'running');
    const res = await ctx.app.inject({ method: 'POST', url: '/api/tasks/T-890001/cancel', payload: { rollback: true }, headers: { authorization: `Bearer ${userToken}` } });
    expect(res.statusCode).toBe(404);

    const proj = mkProject(ctx.db, userId, '/home/u/plain');
    const made = mkAgent(ctx.db, userId, proj.id);
    const { ws, frames } = await connectAgent(made.token, { ...helloBase, version: BASELINE, caps: ['upgrade'] });
    const task = insertTask(proj.id, 'running', made.agent.id);

    const bad = await ctx.app.inject({ method: 'POST', url: `/api/tasks/${task.publicId}/cancel`, payload: { rollback: 'yes' }, headers: { authorization: `Bearer ${userToken}` } });
    expect(bad.statusCode).toBe(400);

    const ok = await ctx.app.inject({ method: 'POST', url: `/api/tasks/${task.publicId}/cancel`, payload: {}, headers: { authorization: `Bearer ${userToken}` } });
    expect(ok.statusCode).toBe(200);
    await sleep(120);
    const cancelFrame = frames.find((f) => f.type === 'cancel');
    expect(cancelFrame).toMatchObject({ task_id: task.publicId });
    expect(cancelFrame?.rollback).toBeUndefined(); // 普通取消不带标志（旧语义不变）
    ws.close();
  });
});