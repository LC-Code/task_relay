import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { generateAgentToken } from '../src/auth/tokens.js';
import { hashPassword } from '../src/auth/password.js';
import {
  assignTask,
  createAgent,
  createProject,
  createTask,
  createUser,
  insertArtifact,
  insertMessage,
  openDatabase,
  updateTaskStatus,
  type HubDb,
} from '../src/db/index.js';

const SECRET = 'rest-secret-rest-secret-rest-secret-1';
let hub: HubDb;
let app: FastifyInstance;
let port: number;
let dataDir: string;
let dbDir: string;

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('x')]);

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'tr-rest-data-'));
  dbDir = mkdtempSync(join(tmpdir(), 'tr-rest-'));
  hub = openDatabase(join(dbDir, 'hub.sqlite'));
  app = await buildApp({ db: hub.db, jwtSecret: SECRET, dataDir });
  await app.listen({ port: 0, host: '127.0.0.1' });
  port = (app.server.address() as AddressInfo).port;
});

afterAll(async () => {
  await app.close();
  hub.close();
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(dbDir, { recursive: true, force: true });
});

async function login(email: string, password = 'longenough1'): Promise<string> {
  // 直接建用户（绕过注册路由限速；注册路由本身另有测试覆盖）
  if (!hub.db.prepare('SELECT id FROM users WHERE email = ?').get(email)) {
    hub.db.prepare('INSERT INTO users (email, password_hash, name, role, status) VALUES (?, ?, ?, ?, ?)').run(email, hashPassword(password), 'n', 'user', 'active');
  } else {
    hub.db.prepare("UPDATE users SET status = 'active' WHERE email = ?").run(email);
  }
  const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password } });
  return r.json().token as string;
}

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

function multipartBody(fields: Record<string, string>, file: { filename: string; content: Buffer }): { body: Buffer; boundary: string } {
  const boundary = '----trboundary123';
  let head = '';
  for (const [k, v] of Object.entries(fields)) {
    head += `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`;
  }
  head += `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.filename}"\r\nContent-Type: image/png\r\n\r\n`;
  const tail = `\r\n--${boundary}--\r\n`;
  return { body: Buffer.concat([Buffer.from(head, 'utf8'), file.content, Buffer.from(tail, 'utf8')]), boundary };
}

describe('REST：projects/agents（IDOR 与 token 一次性）', () => {
  it('项目 CRUD + 跨用户 404', async () => {
    const a = await login('ra@b.co');
    const b = await login('rb@b.co');
    const created = await app.inject({ method: 'POST', url: '/api/projects', headers: auth(a), payload: { name: 'p', repo_path: '/w', base_branch: 'm' } });
    expect(created.statusCode).toBe(201);
    const pid = created.json().project.id as number;
    expect((await app.inject({ method: 'GET', url: '/api/projects', headers: auth(b) })).json().projects).toEqual([]);
    expect((await app.inject({ method: 'GET', url: `/api/projects/${pid}`, headers: auth(b) })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: `/api/projects/${pid}`, headers: auth(a) })).statusCode).toBe(200);
  });

  it('agent 创建一次性 token；列表仅掩码；跨项目 404；删除 agent → running 任务 interrupted', async () => {
    const a = await login('ra2@b.co');
    const proj = (await app.inject({ method: 'POST', url: '/api/projects', headers: auth(a), payload: { name: 'p2', repo_path: '/w2', base_branch: 'm' } })).json().project;
    const created = await app.inject({ method: 'POST', url: '/api/agents', headers: auth(a), payload: { name: 'ag', project_id: proj.id } });
    expect(created.statusCode).toBe(201);
    expect(created.json().token.startsWith('tr_')).toBe(true);
    const list = await app.inject({ method: 'GET', url: '/api/agents', headers: auth(a) });
    expect(list.json().agents[0].token_hash).toBeUndefined();
    expect(list.json().agents[0].key_mask).toContain('••••');
    const agentId = created.json().agent.id as number;

    // 任务 assigned 给该 agent → 删除 agent 后 interrupted
    const task = createTask(hub.db, { user_id: (hub.db.prepare("SELECT id FROM users WHERE email='ra2@b.co'").get() as { id: number }).id, project_id: proj.id, title: 'x', description: null, priority: 'medium', permission_mode: null, timeout_s: null, max_budget_usd: null, auto_commit_push: 1, followup_of: null, parent_source: null });
    const uid = (hub.db.prepare("SELECT id FROM users WHERE email='ra2@b.co'").get() as { id: number }).id;
    assignTask(hub.db, task.id, uid, agentId);
    updateTaskStatus(hub.db, task.id, uid, ['assigned'], 'running');
    const del = await app.inject({ method: 'DELETE', url: `/api/agents/${agentId}`, headers: auth(a) });
    expect(del.statusCode).toBe(204);
    const row = hub.db.prepare('SELECT status FROM tasks WHERE id = ?').get(task.id) as { status: string };
    expect(row.status).toBe('interrupted');

    // 跨项目创建 agent 404
    const bProj = (await app.inject({ method: 'POST', url: '/api/projects', headers: auth(await login('rb2@b.co')), payload: { name: 'pb', repo_path: '/wb', base_branch: 'm' } })).json().project;
    expect((await app.inject({ method: 'POST', url: '/api/agents', headers: auth(a), payload: { name: 'x', project_id: bProj.id } })).statusCode).toBe(404);
  });
});

describe('REST：tasks 生命周期 + 消息/答复 + 接续 + 事件', () => {
  it('创建/详情/取消/重排队/接续/跨用户 404', async () => {
    const a = await login('rc@b.co');
    const b = await login('rd@b.co');
    const proj = (await app.inject({ method: 'POST', url: '/api/projects', headers: auth(a), payload: { name: 'p3', repo_path: '/w3', base_branch: 'm' } })).json().project;
    const created = await app.inject({ method: 'POST', url: '/api/tasks', headers: auth(a), payload: { project_id: proj.id, title: 't1' } });
    expect(created.statusCode).toBe(201);
    const pub = created.json().task.public_id as string;
    expect((await app.inject({ method: 'GET', url: `/api/tasks/${pub}`, headers: auth(b) })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/api/tasks/${pub}/cancel`, headers: auth(b) })).statusCode).toBe(404);
    const cancel = await app.inject({ method: 'POST', url: `/api/tasks/${pub}/cancel`, headers: auth(a) });
    expect(cancel.statusCode).toBe(200);
    expect(cancel.json().wasRunning).toBe(false);

    const t2 = (await app.inject({ method: 'POST', url: '/api/tasks', headers: auth(a), payload: { project_id: proj.id, title: 't2' } })).json().task;
    const uid = (hub.db.prepare("SELECT id FROM users WHERE email='rc@b.co'").get() as { id: number }).id;
    updateTaskStatus(hub.db, t2.id, uid, ['pending'], 'interrupted');
    expect((await app.inject({ method: 'POST', url: `/api/tasks/${t2.public_id}/requeue`, headers: auth(a) })).statusCode).toBe(200);
    expect((hub.db.prepare('SELECT status FROM tasks WHERE id = ?').get(t2.id) as { status: string }).status).toBe('pending');

    const follow = await app.inject({ method: 'POST', url: `/api/tasks/${t2.public_id}/followup`, headers: auth(a), payload: { title: 'follow' } });
    expect(follow.statusCode).toBe(201);
    const followRow = hub.db.prepare('SELECT followup_of FROM tasks WHERE id = ?').get(follow.json().task.id) as { followup_of: number };
    expect(followRow.followup_of).toBe(t2.id);
    expect((await app.inject({ method: 'POST', url: `/api/tasks/${t2.public_id}/followup`, headers: auth(b), payload: {} })).statusCode).toBe(404);
  });

  it('waiting_confirm 答复环 + 评论消息 + 事件游标', async () => {
    const a = await login('re@b.co');
    const proj = (await app.inject({ method: 'POST', url: '/api/projects', headers: auth(a), payload: { name: 'p4', repo_path: '/w4', base_branch: 'm' } })).json().project;
    const uid = (hub.db.prepare("SELECT id FROM users WHERE email='re@b.co'").get() as { id: number }).id;
    const task = createTask(hub.db, { user_id: uid, project_id: proj.id, title: 'ask', description: null, priority: 'medium', permission_mode: null, timeout_s: null, max_budget_usd: null, auto_commit_push: 1, followup_of: null, parent_source: null });
    const q = insertMessage(hub.db, { task_id: task.id, author_type: 'agent', author_id: null, kind: 'question', content: '选哪个', options: ['A', 'B'], meta: null });
    updateTaskStatus(hub.db, task.id, uid, ['pending'], 'waiting_confirm');
    const answered = await app.inject({ method: 'POST', url: `/api/tasks/${task.public_id}/messages`, headers: auth(a), payload: { content: 'A' } });
    expect(answered.statusCode).toBe(200);
    expect(answered.json().answered).toBe(true);
    expect((hub.db.prepare('SELECT status FROM tasks WHERE id = ?').get(task.id) as { status: string }).status).toBe('running');
    const meta = hub.db.prepare('SELECT meta_json FROM messages WHERE id = ?').get(q.id) as { meta_json: string };
    expect(JSON.parse(meta.meta_json)).toMatchObject({ answered: true, answered_option: 'A' });

    const comment = await app.inject({ method: 'POST', url: `/api/tasks/${task.public_id}/messages`, headers: auth(a), payload: { content: '继续' } });
    expect(comment.statusCode).toBe(201);
    const msgs = await app.inject({ method: 'GET', url: `/api/tasks/${task.public_id}/messages?after=0&limit=10`, headers: auth(a) });
    expect(msgs.json().messages.length).toBe(2);

    hub.db.prepare('INSERT INTO task_events (task_id, seq, type, payload) VALUES (?, 0, ?, ?)').run(task.id, 'text', '{}');
    const events = await app.inject({ method: 'GET', url: `/api/tasks/${task.public_id}/events?after_seq=-1`, headers: auth(a) });
    expect(events.json().events).toHaveLength(1);
  });
});

describe('REST：artifacts（下载安全 + agent 上传归属）', () => {
  it('html 产物 attachment；跨用户 404；agent 上传归属校验', async () => {
    const a = await login('rf@b.co');
    const b = await login('rg@b.co');
    const proj = (await app.inject({ method: 'POST', url: '/api/projects', headers: auth(a), payload: { name: 'p5', repo_path: '/w5', base_branch: 'm' } })).json().project;
    const uid = (hub.db.prepare("SELECT id FROM users WHERE email='rf@b.co'").get() as { id: number }).id;
    const task = createTask(hub.db, { user_id: uid, project_id: proj.id, title: 'art', description: null, priority: 'medium', permission_mode: null, timeout_s: null, max_budget_usd: null, auto_commit_push: 1, followup_of: null, parent_source: null });
    const storage = `artifacts/${uid}/${task.public_id}/page.html`;
    mkdirSync(join(dataDir, 'artifacts', String(uid), task.public_id), { recursive: true });
    writeFileSync(join(dataDir, storage), '<html><body>hi</body></html>');
    const art = insertArtifact(hub.db, { task_id: task.id, user_id: uid, filename: 'page.html', title: null, kind: 'html', mime_type: 'text/html', size: 27, storage_path: storage, sha256: 'd'.repeat(64) });
    const dl = await app.inject({ method: 'GET', url: `/api/artifacts/${art.id}`, headers: auth(a) });
    expect(dl.statusCode).toBe(200);
    expect(dl.headers['content-disposition']).toContain('attachment');
    expect(dl.headers['x-content-type-options']).toBe('nosniff');
    expect((await app.inject({ method: 'GET', url: `/api/artifacts/${art.id}`, headers: auth(b) })).statusCode).toBe(404);

    // agent 上传：归属校验（task.agent_id 必须等于上传 agent）
    const { token, hash } = generateAgentToken();
    const agent = createAgent(hub.db, { user_id: uid, project_id: proj.id, name: 'up', token_hash: hash, key_mask: 'm', allowed_workdirs: [], max_concurrency: 1 });
    assignTask(hub.db, task.id, uid, agent.id);
    const { body, boundary } = multipartBody({ task_id: task.public_id, kind: 'screenshot', title: '截图' }, { filename: 'shot.png', content: PNG });
    const up = await app.inject({
      method: 'POST',
      url: '/api/agent/artifacts',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, 'x-agent-key': `Bearer ${token}` },
      payload: body,
    });
    expect(up.statusCode).toBe(201);
    expect(up.json().artifact.kind).toBe('screenshot');
    // 未分配给该 agent 的任务 → 403
    const task2 = createTask(hub.db, { user_id: uid, project_id: proj.id, title: 'art2', description: null, priority: 'medium', permission_mode: null, timeout_s: null, max_budget_usd: null, auto_commit_push: 1, followup_of: null, parent_source: null });
    const { body: body2, boundary: b2 } = multipartBody({ task_id: task2.public_id, kind: 'screenshot' }, { filename: 's2.png', content: PNG });
    const up2 = await app.inject({
      method: 'POST',
      url: '/api/agent/artifacts',
      headers: { 'content-type': `multipart/form-data; boundary=${b2}`, 'x-agent-key': `Bearer ${token}` },
      payload: body2,
    });
    expect(up2.statusCode).toBe(403);
    // 无 key（multipart 形态正确）→ 401
    const { body: body3, boundary: b3 } = multipartBody({ task_id: task.public_id, kind: 'screenshot' }, { filename: 's3.png', content: PNG });
    expect((await app.inject({
      method: 'POST',
      url: '/api/agent/artifacts',
      headers: { 'content-type': `multipart/form-data; boundary=${b3}` },
      payload: body3,
    })).statusCode).toBe(401);
  });
});

const PNG2 = Buffer.concat([PNG, Buffer.from('tail-bytes')]); // 魔数同 PNG、内容不同 → sha 不同

describe('REST：uploads（任务创建前预上传图片）', () => {
  it('png 上传 → 201 + 内容寻址落盘；非图片魔数 → 400 not_image；无文件 → 400；未认证 → 401', async () => {
    const a = await login('up1@b.co');
    const { body, boundary } = multipartBody({}, { filename: '../../etc/shot.png', content: PNG });
    const res = await app.inject({
      method: 'POST',
      url: '/api/uploads',
      headers: { ...auth(a), 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload: body,
    });
    expect(res.statusCode).toBe(201);
    const up = res.json().upload as { id: number; filename: string; mime_type: string; size: number };
    expect(up).toMatchObject({ filename: 'shot.png', mime_type: 'image/png', size: PNG.length }); // 文件名净化（穿越剥离）
    expect(res.json().duplicate).toBe(false);
    const stored = hub.db.prepare('SELECT storage_path FROM uploads WHERE id = ?').get(up.id) as { storage_path: string };
    expect(existsSync(join(dataDir, stored.storage_path))).toBe(true); // 内容寻址落盘

    const pdf = Buffer.concat([Buffer.from('%PDF-1.4'), Buffer.from('x')]);
    const { body: pb, boundary: pdb } = multipartBody({}, { filename: 'doc.pdf', content: pdf });
    const r2 = await app.inject({
      method: 'POST',
      url: '/api/uploads',
      headers: { ...auth(a), 'content-type': `multipart/form-data; boundary=${pdb}` },
      payload: pb,
    });
    expect(r2.statusCode).toBe(400);
    expect(r2.json().error).toBe('not_image');

    const { body: eb, boundary: eb2 } = multipartBody({}, { filename: 'e.png', content: Buffer.alloc(0) });
    const r3 = await app.inject({
      method: 'POST',
      url: '/api/uploads',
      headers: { ...auth(a), 'content-type': `multipart/form-data; boundary=${eb2}` },
      payload: eb,
    });
    expect(r3.statusCode).toBe(400);

    const r4 = await app.inject({
      method: 'POST',
      url: '/api/uploads',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload: body,
    });
    expect(r4.statusCode).toBe(401);
  });

  it('同人同内容幂等去重（duplicate:true 同 id）；不同内容不同 id', async () => {
    const a = await login('up2@b.co');
    const b = await login('up3@b.co');
    const { body, boundary } = multipartBody({}, { filename: 's.png', content: PNG });
    const r1 = await app.inject({ method: 'POST', url: '/api/uploads', headers: { ...auth(a), 'content-type': `multipart/form-data; boundary=${boundary}` }, payload: body });
    const r2 = await app.inject({ method: 'POST', url: '/api/uploads', headers: { ...auth(a), 'content-type': `multipart/form-data; boundary=${boundary}` }, payload: body });
    expect(r2.json().duplicate).toBe(true);
    expect(r2.json().upload.id).toBe(r1.json().upload.id);
    const { body: b2, boundary: b2b } = multipartBody({}, { filename: 's2.png', content: PNG2 });
    const r3 = await app.inject({ method: 'POST', url: '/api/uploads', headers: { ...auth(b), 'content-type': `multipart/form-data; boundary=${b2b}` }, payload: b2 });
    expect(r3.statusCode).toBe(201);
    expect(r3.json().upload.id).not.toBe(r1.json().upload.id);
  });

  it('pending 上限 50 → 429 upload_cap', async () => {
    const a = await login('up4@b.co');
    const uid = (hub.db.prepare("SELECT id FROM users WHERE email='up4@b.co'").get() as { id: number }).id;
    const ins = hub.db.prepare('INSERT INTO uploads (user_id, filename, mime_type, size, storage_path, sha256) VALUES (?, ?, ?, ?, ?, ?)');
    for (let i = 0; i < 50; i += 1) ins.run(uid, `f${i}.png`, 'image/png', 1, `uploads/${uid}/f${i}.png`, String(i).padStart(64, '0'));
    const { body, boundary } = multipartBody({}, { filename: 'new.png', content: PNG2 });
    const res = await app.inject({
      method: 'POST',
      url: '/api/uploads',
      headers: { ...auth(a), 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload: body,
    });
    expect(res.statusCode).toBe(429);
    expect(res.json().error).toBe('upload_cap');
  });
});

describe('REST：建任务带 image_ids → 附件转写 + 派发携带', () => {
  it('成功路径：artifacts 落库（screenshot）、uploads 行删除、文件仍在；dispatchNext 带 attachments', async () => {
    const a = await login('up5@b.co');
    const proj = (await app.inject({ method: 'POST', url: '/api/projects', headers: auth(a), payload: { name: 'pimg', repo_path: '/wimg', base_branch: 'm' } })).json().project;
    const uid = (hub.db.prepare("SELECT id FROM users WHERE email='up5@b.co'").get() as { id: number }).id;
    const { body: b1, boundary: bnd1 } = multipartBody({}, { filename: 'one.png', content: PNG });
    const { body: b2, boundary: bnd2 } = multipartBody({}, { filename: 'two.png', content: PNG2 });
    const id1 = (await app.inject({ method: 'POST', url: '/api/uploads', headers: { ...auth(a), 'content-type': `multipart/form-data; boundary=${bnd1}` }, payload: b1 })).json().upload.id as number;
    const id2 = (await app.inject({ method: 'POST', url: '/api/uploads', headers: { ...auth(a), 'content-type': `multipart/form-data; boundary=${bnd2}` }, payload: b2 })).json().upload.id as number;

    const created = await app.inject({ method: 'POST', url: '/api/tasks', headers: auth(a), payload: { project_id: proj.id, title: 'with images', image_ids: [id1, id2] } });
    expect(created.statusCode).toBe(201);
    const pubId = created.json().task.public_id as string;
    const arts = (await app.inject({ method: 'GET', url: `/api/artifacts?task_id=${pubId}`, headers: auth(a) })).json().artifacts as Array<{ kind: string; mime_type: string; filename: string }>;
    expect(arts).toHaveLength(2);
    expect(arts.every((x) => x.kind === 'screenshot' && x.mime_type === 'image/png')).toBe(true);
    expect((hub.db.prepare('SELECT COUNT(*) AS n FROM uploads WHERE user_id = ?').get(uid) as { n: number }).n).toBe(0); // 预上传行已消费
    const storedPaths = hub.db
      .prepare('SELECT storage_path FROM artifacts WHERE task_id = (SELECT id FROM tasks WHERE public_id = ?)')
      .all(pubId) as Array<{ storage_path: string }>;
    for (const p of storedPaths) expect(existsSync(join(dataDir, p.storage_path))).toBe(true); // 文件复用仍在

    // dispatchNext：图片附件进入 assign 载荷
    const { hash } = generateAgentToken();
    const agent = createAgent(hub.db, { user_id: uid, project_id: proj.id, name: 'img-agent', token_hash: hash, key_mask: 'm', allowed_workdirs: [], max_concurrency: 1 });
    const { dispatchNext } = await import('../src/services/task-service.js');
    const payload = dispatchNext(hub.db, agent.id);
    expect(payload?.task_id).toBe(pubId);
    expect(payload?.attachments).toHaveLength(2);
    expect(payload?.attachments?.[0]).toMatchObject({ filename: 'one.png', mime_type: 'image/png' });
  });

  it('他人/未知 image_id → 404 upload_not_found 且不建任务', async () => {
    const a = await login('up6@b.co');
    const b = await login('up7@b.co');
    const proj = (await app.inject({ method: 'POST', url: '/api/projects', headers: auth(a), payload: { name: 'pimg2', repo_path: '/wimg2', base_branch: 'm' } })).json().project;
    const { body, boundary } = multipartBody({}, { filename: 'x.png', content: PNG });
    const idB = (await app.inject({ method: 'POST', url: '/api/uploads', headers: { ...auth(b), 'content-type': `multipart/form-data; boundary=${boundary}` }, payload: body })).json().upload.id as number;
    const before = (hub.db.prepare('SELECT COUNT(*) AS n FROM tasks').get() as { n: number }).n;
    const r1 = await app.inject({ method: 'POST', url: '/api/tasks', headers: auth(a), payload: { project_id: proj.id, title: 'bad img', image_ids: [idB] } });
    expect(r1.statusCode).toBe(404);
    expect(r1.json().error).toBe('upload_not_found');
    const r2 = await app.inject({ method: 'POST', url: '/api/tasks', headers: auth(a), payload: { project_id: proj.id, title: 'bad img2', image_ids: [999999] } });
    expect(r2.statusCode).toBe(404);
    expect((hub.db.prepare('SELECT COUNT(*) AS n FROM tasks').get() as { n: number }).n).toBe(before); // 未建任务
  });
});

describe('REST：agent 产物下载（任务图片下发链路）', () => {
  it('被派 agent → 200 图片字节；他 agent → 403；无 key → 401', async () => {
    const a = await login('up8@b.co');
    const proj = (await app.inject({ method: 'POST', url: '/api/projects', headers: auth(a), payload: { name: 'pimg3', repo_path: '/wimg3', base_branch: 'm' } })).json().project;
    const uid = (hub.db.prepare("SELECT id FROM users WHERE email='up8@b.co'").get() as { id: number }).id;
    const task = createTask(hub.db, { user_id: uid, project_id: proj.id, title: 'dl', description: null, priority: 'medium', permission_mode: null, timeout_s: null, max_budget_usd: null, auto_commit_push: 1, followup_of: null, parent_source: null });
    const storage = `artifacts/${uid}/${task.public_id}/img.png`;
    mkdirSync(join(dataDir, 'artifacts', String(uid), task.public_id), { recursive: true });
    writeFileSync(join(dataDir, storage), PNG);
    const art = insertArtifact(hub.db, { task_id: task.id, user_id: uid, filename: 'img.png', title: null, kind: 'screenshot', mime_type: 'image/png', size: PNG.length, storage_path: storage, sha256: 'e'.repeat(64) });
    const { token, hash } = generateAgentToken();
    const agent = createAgent(hub.db, { user_id: uid, project_id: proj.id, name: 'dl-agent', token_hash: hash, key_mask: 'm', allowed_workdirs: [], max_concurrency: 1 });
    assignTask(hub.db, task.id, uid, agent.id);

    const ok = await app.inject({ method: 'GET', url: `/api/agent/artifacts/${art.id}`, headers: { 'x-agent-key': `Bearer ${token}` } });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers['content-type']).toContain('image/png');
    expect(ok.headers['x-content-type-options']).toBe('nosniff');
    expect(Buffer.from(ok.rawPayload)).toEqual(PNG);

    const { token: t2, hash: h2 } = generateAgentToken();
    createAgent(hub.db, { user_id: uid, project_id: proj.id, name: 'other-agent', token_hash: h2, key_mask: 'm2', allowed_workdirs: [], max_concurrency: 1 });
    const denied = await app.inject({ method: 'GET', url: `/api/agent/artifacts/${art.id}`, headers: { 'x-agent-key': `Bearer ${t2}` } });
    expect(denied.statusCode).toBe(403);
    const noKey = await app.inject({ method: 'GET', url: `/api/agent/artifacts/${art.id}` });
    expect(noKey.statusCode).toBe(401);
  });
});

describe('REST：负向路径补覆盖', () => {
  it('无效 body/参数 → 400/404/409', async () => {
    const a = await login('rn@b.co');
    expect((await app.inject({ method: 'POST', url: '/api/projects', headers: auth(a), payload: { name: '' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/agents', headers: auth(a), payload: { name: 'x' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: '/api/projects/abc', headers: auth(a) })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/api/tasks?project_id=abc', headers: auth(a) })).json().tasks).toEqual([]);
    expect((await app.inject({ method: 'POST', url: '/api/tasks', headers: auth(a), payload: { title: 'x' } })).statusCode).toBe(400);
    const proj = (await app.inject({ method: 'POST', url: '/api/projects', headers: auth(a), payload: { name: 'pn', repo_path: '/wn', base_branch: 'm' } })).json().project;
    const task = (await app.inject({ method: 'POST', url: '/api/tasks', headers: auth(a), payload: { project_id: proj.id, title: 't' } })).json().task;
    expect((await app.inject({ method: 'POST', url: `/api/tasks/${task.public_id}/messages`, headers: auth(a), payload: { content: '' } })).statusCode).toBe(400);
    // 取消两次：第二次 409
    expect((await app.inject({ method: 'POST', url: `/api/tasks/${task.public_id}/cancel`, headers: auth(a) })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `/api/tasks/${task.public_id}/cancel`, headers: auth(a) })).statusCode).toBe(409);
    // 重排队 running 态 409
    const t2 = (await app.inject({ method: 'POST', url: '/api/tasks', headers: auth(a), payload: { project_id: proj.id, title: 't2' } })).json().task;
    const uid = (hub.db.prepare("SELECT id FROM users WHERE email='rn@b.co'").get() as { id: number }).id;
    updateTaskStatus(hub.db, t2.id, uid, ['pending'], 'running');
    expect((await app.inject({ method: 'POST', url: `/api/tasks/${t2.public_id}/requeue`, headers: auth(a) })).statusCode).toBe(409);
    // artifacts 查询缺 task_id → 404
    expect((await app.inject({ method: 'GET', url: '/api/artifacts', headers: auth(a) })).statusCode).toBe(404);
    // schedules PUT 非法 cron / 非法 body
    const sched = (await app.inject({ method: 'POST', url: '/api/schedules', headers: auth(a), payload: { name: 's', cron: '0 9 * * *', timezone: 'UTC', prompt_template: 'p', project_id: proj.id } })).json().schedule;
    expect((await app.inject({ method: 'PUT', url: `/api/schedules/${sched.id}`, headers: auth(a), payload: { cron: 'bad' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PUT', url: `/api/schedules/${sched.id}`, headers: auth(a), payload: { evil: 1 } })).statusCode).toBe(400);
    // agent 上传 kind 非法 → 400
    const { token, hash } = generateAgentToken();
    createAgent(hub.db, { user_id: uid, project_id: proj.id, name: 'k', token_hash: hash, key_mask: 'm', allowed_workdirs: [], max_concurrency: 1 });
    const t3 = (await app.inject({ method: 'POST', url: '/api/tasks', headers: auth(a), payload: { project_id: proj.id, title: 't3' } })).json().task;
    assignTask(hub.db, t3.id, uid, (hub.db.prepare("SELECT id FROM agents WHERE name='k'").get() as { id: number }).id);
    const { body, boundary } = multipartBody({ task_id: t3.public_id, kind: 'bogus' }, { filename: 'x.png', content: PNG });
    expect((await app.inject({
      method: 'POST',
      url: '/api/agent/artifacts',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, 'x-agent-key': `Bearer ${token}` },
      payload: body,
    })).statusCode).toBe(400);
  });
});

describe('REST：schedules + wechat 桩', () => {
  it('CRUD + 非法 cron 400 + 跨用户 404', async () => {
    const a = await login('rh@b.co');
    const b = await login('ri@b.co');
    const proj = (await app.inject({ method: 'POST', url: '/api/projects', headers: auth(a), payload: { name: 'p6', repo_path: '/w6', base_branch: 'm' } })).json().project;
    const created = await app.inject({ method: 'POST', url: '/api/schedules', headers: auth(a), payload: { name: 'daily', cron: '0 9 * * *', timezone: 'Asia/Shanghai', prompt_template: '日报', project_id: proj.id } });
    expect(created.statusCode).toBe(201);
    const sid = created.json().schedule.id as number;
    expect((await app.inject({ method: 'POST', url: '/api/schedules', headers: auth(a), payload: { name: 'x', cron: 'bogus', timezone: 'UTC', prompt_template: 'p', project_id: proj.id } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PUT', url: `/api/schedules/${sid}`, headers: auth(b), payload: { name: 'hijack' } })).statusCode).toBe(404);
    const put = await app.inject({ method: 'PUT', url: `/api/schedules/${sid}`, headers: auth(a), payload: { enabled: false } });
    expect(put.statusCode).toBe(200);
    expect((hub.db.prepare('SELECT enabled FROM schedules WHERE id = ?').get(sid) as { enabled: number }).enabled).toBe(0);
    expect((await app.inject({ method: 'DELETE', url: `/api/schedules/${sid}`, headers: auth(a) })).statusCode).toBe(204);
    expect((await app.inject({ method: 'POST', url: '/api/auth/wechat', payload: { code: 'x' } })).statusCode).toBe(501);
  });
});
describe('REST：GET /api/projects/:id/executions（Hub 级执行记录）', () => {
  it('本人项目返回终态执行记录；limit 生效；他项目 404；未认证 401；空历史 200[]', async () => {
    const a = await login('rex@b.co');
    const b = await login('rey@b.co');
    const proj = (await app.inject({ method: 'POST', url: '/api/projects', headers: auth(a), payload: { name: 'pexec', repo_path: '/wexec', base_branch: 'm' } })).json().project;
    const uid = (hub.db.prepare("SELECT id FROM users WHERE email='rex@b.co'").get() as { id: number }).id;
    const mkTask = (title: string) => createTask(hub.db, { user_id: uid, project_id: proj.id, title, description: null, priority: 'medium', permission_mode: null, timeout_s: null, max_budget_usd: null, auto_commit_push: 1, followup_of: null, parent_source: null });
    const t1 = mkTask('done-task');
    updateTaskStatus(hub.db, t1.id, uid, ['pending'], 'done');
    hub.db.prepare('UPDATE tasks SET result_summary = ?, commits_json = ? WHERE id = ?')
      .run('总结文本', JSON.stringify([{ sha: 'deadbeef1234', message: 'feat: y' }]), t1.id);
    mkTask('pending-task'); // 非终态不入列

    const ok = await app.inject({ method: 'GET', url: `/api/projects/${proj.id}/executions`, headers: auth(a) });
    expect(ok.statusCode).toBe(200);
    const execs = ok.json().executions as Array<Record<string, unknown>>;
    expect(execs).toHaveLength(1);
    expect(execs[0].public_id).toBe(t1.public_id);
    expect(execs[0].status).toBe('done');
    expect(execs[0].result_summary).toBe('总结文本');
    expect(execs[0].commits).toEqual([{ sha: 'deadbeef1234', message: 'feat: y' }]);

    // limit 查询参数生效（非法值回落默认）
    expect((await app.inject({ method: 'GET', url: `/api/projects/${proj.id}/executions?limit=1`, headers: auth(a) })).json().executions).toHaveLength(1);
    expect((await app.inject({ method: 'GET', url: `/api/projects/${proj.id}/executions?limit=abc`, headers: auth(a) })).json().executions).toHaveLength(1);

    // IDOR：他人项目 → 404（not_found 语义）；未认证 → 401
    expect((await app.inject({ method: 'GET', url: `/api/projects/${proj.id}/executions`, headers: auth(b) })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: `/api/projects/${proj.id}/executions` })).statusCode).toBe(401);

    // 本人项目但无终态历史 → 200 空数组
    const projB = (await app.inject({ method: 'POST', url: '/api/projects', headers: auth(b), payload: { name: 'pexec-b', repo_path: '/wexec-b', base_branch: 'm' } })).json().project;
    const empty = await app.inject({ method: 'GET', url: `/api/projects/${projB.id}/executions`, headers: auth(b) });
    expect(empty.statusCode).toBe(200);
    expect(empty.json().executions).toEqual([]);
  });
});
