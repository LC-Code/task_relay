/**
 * T-131 派发 workdir 三级链（services/workdir.ts）与迁移幂等：
 * agent 本地路径（Web 覆盖 ?? config 自报）?? project.repo_path；皆缺抛错信息明确、
 * dispatchNext 拒派且任务保持 pending（不产僵尸 assigned）；聊天侧皆缺 '' 兜底。
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { createAgent, createProject, createTask, createUser, openDatabase, type HubDb } from '../src/db/index.js';
import { dispatchNext, type AssignPayload } from '../src/services/task-service.js';
import { chatAssignWorkdir, resolveAssignWorkdir } from '../src/services/workdir.js';
import type { AgentRow, ProjectRow } from '../src/db/types.js';

let hub: HubDb;
let db: Database.Database;

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), 'tr-t131-'));
  hub = openDatabase(join(dir, 'hub.sqlite'));
  db = hub.db;
});
afterEach(() => hub.close());

function stack(opts: { repoPath?: string; remotes?: string[] } = {}) {
  const u = createUser(db, { email: 'u@t131.co', password_hash: 'h', name: 'u', role: 'user', status: 'active' });
  const p = createProject(db, {
    user_id: u.id,
    name: 'proj',
    ...(opts.repoPath !== undefined ? { repo_path: opts.repoPath } : {}),
    ...(opts.remotes !== undefined ? { remotes_json: JSON.stringify(opts.remotes) } : {}),
    base_branch: 'main',
  });
  const agent = createAgent(db, {
    user_id: u.id,
    project_id: p.id,
    name: 'machine-a',
    token_hash: 'h',
    key_mask: 'm',
    allowed_workdirs: ['/home', '/srv'],
    max_concurrency: 1,
  });
  return { u, p, agent };
}

const agentOf = (id: number): AgentRow => db.prepare('SELECT * FROM agents WHERE id = ?').get(id) as AgentRow;
const projectOf = (id: number): ProjectRow => db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as ProjectRow;

describe('resolveAssignWorkdir 三级链', () => {
  it('Web 覆盖优先于自报值与项目回退', () => {
    const { p, agent } = stack({ repoPath: '/fallback/repo' });
    db.prepare('UPDATE agents SET repo_path = ?, repo_path_self = ? WHERE id = ?').run('/web/override', '/self/reported', agent.id);
    expect(resolveAssignWorkdir(agentOf(agent.id), projectOf(p.id))).toBe('/web/override');
  });

  it('无覆盖时取 agent 自报值；自报空串视同缺失继续回落', () => {
    const { p, agent } = stack({ repoPath: '/fallback/repo' });
    db.prepare('UPDATE agents SET repo_path_self = ? WHERE id = ?').run('/self/reported', agent.id);
    expect(resolveAssignWorkdir(agentOf(agent.id), projectOf(p.id))).toBe('/self/reported');
    db.prepare('UPDATE agents SET repo_path_self = ? WHERE id = ?').run('   ', agent.id);
    expect(resolveAssignWorkdir(agentOf(agent.id), projectOf(p.id))).toBe('/fallback/repo');
  });

  it('agent 两级皆缺时回落项目 repo_path（存量回退语义）', () => {
    const { p, agent } = stack({ repoPath: '/fallback/repo' });
    expect(resolveAssignWorkdir(agentOf(agent.id), projectOf(p.id))).toBe('/fallback/repo');
  });

  it('三级皆缺抛错且信息明确（agent/项目标识 + 配置指引）', () => {
    const { p, agent } = stack({ repoPath: '' });
    expect(() => resolveAssignWorkdir(agentOf(agent.id), projectOf(p.id))).toThrow(/workdir_not_configured/);
    expect(() => resolveAssignWorkdir(agentOf(agent.id), projectOf(p.id))).toThrow(/machine-a/);
  });

  it('聊天线程同链：皆缺返回空串（agent 侧 schema 拒收浮出），不抛错', () => {
    const { p, agent } = stack({ repoPath: '' });
    expect(chatAssignWorkdir(agentOf(agent.id), projectOf(p.id))).toBe('');
    db.prepare('UPDATE agents SET repo_path_self = ? WHERE id = ?').run('/self/reported', agent.id);
    expect(chatAssignWorkdir(agentOf(agent.id), projectOf(p.id))).toBe('/self/reported');
    expect(chatAssignWorkdir(null, projectOf(p.id))).toBe('');
  });
});

describe('dispatchNext workdir 取值与拒派', () => {
  const mkTask = (userId: number, projectId: number, title: string) =>
    createTask(db, {
      user_id: userId,
      project_id: projectId,
      title,
      description: '描述正文',
      priority: 'medium',
      permission_mode: null,
      timeout_s: 600,
      max_budget_usd: 2,
      auto_commit_push: 1,
      followup_of: null,
      parent_source: null,
    });

  it('assign 帧 workdir 取 agent 本地路径（覆盖 > 自报 > 项目回退）', () => {
    const { u, p, agent } = stack({ repoPath: '/fallback/repo' });
    mkTask(u.id, p.id, 't1');
    db.prepare('UPDATE agents SET repo_path_self = ? WHERE id = ?').run('/self/reported', agent.id);
    const first: AssignPayload | null = dispatchNext(db, agent.id);
    expect(first?.workdir).toBe('/self/reported');
    // 并发 1：释放槽位后派第二单验证覆盖优先
    db.prepare("UPDATE tasks SET status = 'done' WHERE status IN ('assigned','running')").run();
    mkTask(u.id, p.id, 't2');
    db.prepare('UPDATE agents SET repo_path = ? WHERE id = ?').run('/web/override', agent.id);
    const second = dispatchNext(db, agent.id);
    expect(second?.workdir).toBe('/web/override');
  });

  it('三级皆缺：派发被拒返回 null，任务保持 pending（不产僵尸 assigned）', () => {
    const { u, p, agent } = stack({ repoPath: '' });
    const t = mkTask(u.id, p.id, 't-missing');
    expect(dispatchNext(db, agent.id)).toBeNull();
    const row = db.prepare('SELECT status FROM tasks WHERE id = ?').get(t.id) as { status: string };
    expect(row.status).toBe('pending');
  });

  it('配置补齐后同一任务可正常派发（拒派不留痕）', () => {
    const { u, p, agent } = stack({ repoPath: '' });
    const t = mkTask(u.id, p.id, 't-late');
    expect(dispatchNext(db, agent.id)).toBeNull();
    db.prepare('UPDATE agents SET repo_path_self = ? WHERE id = ?').run('/home/u/proj', agent.id);
    const payload = dispatchNext(db, agent.id);
    expect(payload?.task_id).toBe(t.public_id);
    expect(payload?.workdir).toBe('/home/u/proj');
  });
});

describe('迁移幂等与远程清单列', () => {
  it('openDatabase 重开同库幂等：新列存在且不报错（PRAGMA 补列跳过已有）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tr-t131-mig-'));
    const path = join(dir, 'hub.sqlite');
    const h1 = openDatabase(path);
    h1.close();
    const h2 = openDatabase(path);
    try {
      const projCols = (h2.db.prepare('PRAGMA table_info(projects)').all() as Array<{ name: string }>).map((c) => c.name);
      const agentCols = (h2.db.prepare('PRAGMA table_info(agents)').all() as Array<{ name: string }>).map((c) => c.name);
      expect(projCols).toContain('remotes_json');
      expect(agentCols).toContain('repo_path');
      expect(agentCols).toContain('repo_path_self');
      expect(agentCols).toContain('repo_path_warnings');
    } finally {
      h2.close();
    }
  });

  it('remotes_json 落库与 parse 往返：损坏/空 → 空数组', () => {
    const { p } = stack({ remotes: ['git@github.com:a/b.git', 'https://gitee.com/a/b.git'] });
    // parse 在 routes 层；此处验列往返 + 损坏兜底由 shared parseStringArrayJson 单测覆盖
    const row = projectOf(p.id);
    expect(JSON.parse(row.remotes_json ?? '[]')).toEqual(['git@github.com:a/b.git', 'https://gitee.com/a/b.git']);
  });
});