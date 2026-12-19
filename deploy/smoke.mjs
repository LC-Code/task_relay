#!/usr/bin/env node
/**
 * 容器化 Hub 端到端冒烟（docs/task_list.md Phase 4：WSL2 Docker 联调）。
 * 覆盖：引导注册→审批流→项目/Agent 创建→WS 派发→started→事件→提问→答复→complete→产物上传→看板状态。
 * 用法：node deploy/smoke.mjs [http://127.0.0.1:8080]
 */
import { WebSocket } from 'ws';

const BASE = process.argv[2] ?? 'http://127.0.0.1:8080';
const WS_BASE = BASE.replace(/^http/, 'ws');
const results = [];
const ok = (name) => results.push([true, name]);
const bad = (name, detail) => results.push([false, `${name}: ${detail}`]);

const jfetch = async (path, init = {}) => {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    // 无 body 不发 content-type（Fastify：json 空 body 400）
    headers: { ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}), ...(init.headers ?? {}) },
  });
  const body = res.status === 204 ? null : await res.json();
  return { status: res.status, body };
};

const once = (ws, pred, label, timeoutMs = 5000) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting ${label}`)), timeoutMs);
    const handler = (raw) => {
      const m = JSON.parse(String(raw));
      if (pred(m)) { clearTimeout(timer); ws.off('message', handler); resolve(m); }
    };
    ws.on('message', handler);
  });

async function main() {
  // 0) health
  const health = await jfetch('/api/health');
  health.body?.status === 'ok' ? ok('health') : bad('health', JSON.stringify(health));

  // 1) 引导注册（首用户 admin）+ 登录
  const email = `smoke-${Date.now()}@b.co`;
  const reg = await jfetch('/api/auth/register', { method: 'POST', body: JSON.stringify({ email, password: 'longenough1', name: 'smoke' }) });
  reg.body?.user?.role === 'admin' && reg.body.user.status === 'active' ? ok('bootstrap admin') : bad('bootstrap admin', JSON.stringify(reg.body));
  const login = await jfetch('/api/auth/login', { method: 'POST', body: JSON.stringify({ email, password: 'longenough1' }) });
  const jwt = login.body?.token;
  jwt ? ok('login') : bad('login', JSON.stringify(login.body));
  const auth = { authorization: `Bearer ${jwt}` };

  // 2) 项目 + Agent（一次性 token）
  const proj = await jfetch('/api/projects', { method: 'POST', headers: auth, body: JSON.stringify({ name: 'smoke-proj', repo_path: '/tmp/smoke', base_branch: 'main' }) });
  const projectId = proj.body?.project?.id;
  projectId ? ok('project create') : bad('project create', JSON.stringify(proj.body));
  const agentRes = await jfetch('/api/agents', { method: 'POST', headers: auth, body: JSON.stringify({ name: 'smoke-agent', project_id: projectId }) });
  const agentToken = agentRes.body?.token;
  agentToken?.startsWith('tr_') ? ok('agent create + one-time token') : bad('agent create', JSON.stringify(agentRes.body));

  // 3) 用户 WS（ticket）
  const ticket = await jfetch('/api/ws/ticket', { method: 'POST', headers: auth });
  const userWs = new WebSocket(`${WS_BASE}/api/ws?ticket=${ticket.body?.ticket}`);
  await new Promise((r, j) => { userWs.once('open', r); userWs.once('close', (c) => j(new Error(`user ws close ${c}`))); });
  ok('user ws connect (ticket)');

  // 4) Agent WS + hello
  const agentWs = new WebSocket(`${WS_BASE}/api/agent/ws`, { headers: { authorization: `Bearer ${agentToken}` } });
  await new Promise((r, j) => { agentWs.once('open', r); agentWs.once('close', (c) => j(new Error(`agent ws close ${c}`))); });
  agentWs.send(JSON.stringify({ type: 'hello', protocol: 1, hostname: 'smoke', version: '0.1.0', project_id: projectId, allowed_workdirs: ['/tmp'], max_concurrency: 1, running_tasks: [], completed_pending: [] }));
  await once(agentWs, (m) => m.type === 'hello_ok', 'hello_ok');
  ok('agent hello_ok');

  // 5) 建任务 → 派发 assign（监听先注册：派发在 POST 处理内同步完成，竞态防护）
  const assignP = once(agentWs, (m) => m.type === 'assign', 'assign');
  const taskRes = await jfetch('/api/tasks', { method: 'POST', headers: auth, body: JSON.stringify({ project_id: projectId, title: 'smoke task', description: 'do it' }) });
  const publicId = taskRes.body?.task?.public_id;
  publicId ? ok('task create') : bad('task create', JSON.stringify(taskRes.body));
  const assign = await assignP;
  if (assign.task_id !== publicId) bad('assign task_id', `${assign.task_id} != ${publicId}`);
  assign.prompt === 'do it' ? ok('assign dispatched') : bad('assign dispatched', JSON.stringify(assign));

  // 6) started → running 推送
  const runningP = once(userWs, (m) => m.type === 'task.status' && m.status === 'running', 'running push');
  agentWs.send(JSON.stringify({ type: 'started', task_id: publicId, session_id: 'sid-smoke' }));
  await runningP;
  ok('started → running push');

  // 7) event_batch → task.event 推送
  const eventP = once(userWs, (m) => m.type === 'task.event', 'event push');
  agentWs.send(JSON.stringify({ type: 'event_batch', task_id: publicId, events: [{ seq: 0, type: 'text', payload: { text: 'working' } }] }));
  await eventP;
  ok('event_batch → task.event push');

  // 8) question → waiting_confirm + 消息推送；用户答复 → answer 帧 + running
  const qP = once(userWs, (m) => m.type === 'task.status' && m.status === 'waiting_confirm', 'waiting push');
  agentWs.send(JSON.stringify({ type: 'question', task_id: publicId, content: '选哪个', options: ['A', 'B'] }));
  await qP;
  ok('question → waiting_confirm push');
  const answerP = once(agentWs, (m) => m.type === 'answer' && m.task_id === publicId, 'answer frame');
  const reply = await jfetch(`/api/tasks/${publicId}/messages`, { method: 'POST', headers: auth, body: JSON.stringify({ content: 'A' }) });
  reply.body?.answered === true ? ok('user answer accepted') : bad('user answer', JSON.stringify(reply.body));
  await answerP;
  ok('answer frame delivered to agent');

  // 9) 产物上传（png）→ task.artifact 推送
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('smoke')]);
  const form = new FormData();
  form.set('task_id', publicId);
  form.set('kind', 'screenshot');
  form.set('file', new Blob([new Uint8Array(png)], { type: 'image/png' }), 'shot.png');
  const artPushP = once(userWs, (m) => m.type === 'task.artifact', 'artifact push'); // 监听先注册（push 同步于 POST 处理）
  const artRes = await fetch(`${BASE}/api/agent/artifacts`, { method: 'POST', headers: { 'x-agent-key': `Bearer ${agentToken}` }, body: form });
  artRes.status === 201 ? ok('artifact upload (agent key)') : bad('artifact upload', String(artRes.status));
  const artPush = await artPushP;
  artPush ? ok('artifact push') : bad('artifact push', 'missing');

  // 10) complete → done；终止态守卫（再写消息 409）
  const doneP = once(userWs, (m) => m.type === 'task.status' && m.status === 'done', 'done push');
  agentWs.send(JSON.stringify({ type: 'complete', task_id: publicId, session_id: 'sid-smoke', result: 'done smoke', cost_usd: 0.01, num_turns: 2 }));
  await doneP;
  ok('complete → done push');
  const late = await jfetch(`/api/tasks/${publicId}/messages`, { method: 'POST', headers: auth, body: JSON.stringify({ content: 'late' }) });
  late.status === 409 ? ok('terminal guard 409') : bad('terminal guard', String(late.status));

  // 11) 看板过滤
  const list = await jfetch(`/api/tasks?status=done`, { headers: auth });
  list.body?.tasks?.some((t) => t.public_id === publicId) ? ok('kanban filter done') : bad('kanban filter', JSON.stringify(list.body)?.slice(0, 120));

  userWs.close();
  agentWs.close();
  const failed = results.filter(([p]) => !p);
  for (const [p, name] of results) console.log(`${p ? 'PASS' : 'FAIL'}  ${name}`);
  console.log(failed.length === 0 ? `SMOKE PASS (${results.length} checks)` : `SMOKE FAIL (${failed.length}/${results.length})`);
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('SMOKE ERROR:', err.message);
  process.exit(1);
});