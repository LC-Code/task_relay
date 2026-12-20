/**
 * dispatchNext 载荷携带 auto_commit_push 旗标（DB 0/1 → bool）：agent 据此条件提交，
 * 修复「旗标静默无视 → 任务完成吞掉工作区全部脏文件」缺陷（docs/bugreport-agent-auto-commit-push.md §4）。
 */
import { describe, expect, it, afterAll, beforeAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HubDb } from '../src/db/index.js';
import { createAgent, createProject, createTask, openDatabase } from '../src/db/index.js';
import { dispatchNext } from '../src/services/task-service.js';

let hub: HubDb;
let dbDir: string;
let agentId: number;

beforeAll(() => {
  dbDir = mkdtempSync(join(tmpdir(), 'tr-dispatch-flag-'));
  hub = openDatabase(join(dbDir, 'hub.sqlite'));
  hub.db
    .prepare('INSERT INTO users (email, password_hash, name, role, status) VALUES (?, ?, ?, ?, ?)')
    .run('df@b.co', 'x', 'n', 'admin', 'active');
  const user = hub.db.prepare("SELECT id FROM users WHERE email='df@b.co'").get() as { id: number };
  const p = createProject(hub.db, { user_id: user.id, name: 'p', repo_path: '/home/u/proj', base_branch: 'main' });
  const agent = createAgent(hub.db, {
    user_id: user.id,
    project_id: p.id,
    name: 'a',
    token_hash: 'hash-1',
    key_mask: 'm',
    allowed_workdirs: ['/home/u'],
    max_concurrency: 2,
  });
  agentId = agent.id;
  createTask(hub.db, {
    user_id: user.id,
    project_id: p.id,
    title: 'no-commit',
    description: 'd',
    priority: 'medium',
    permission_mode: null,
    timeout_s: 600,
    max_budget_usd: null,
    auto_commit_push: 0,
    followup_of: null,
    parent_source: null,
  });
  createTask(hub.db, {
    user_id: user.id,
    project_id: p.id,
    title: 'with-commit',
    description: 'd',
    priority: 'medium',
    permission_mode: null,
    timeout_s: 600,
    max_budget_usd: null,
    auto_commit_push: 1,
    followup_of: null,
    parent_source: null,
  });
});

afterAll(() => {
  hub.close();
  rmSync(dbDir, { recursive: true, force: true });
});

describe('dispatchNext 旗标载荷', () => {
  it('最旧 pending（auto_commit_push=0）→ 载荷 false；其后（=1）→ true', () => {
    const first = dispatchNext(hub.db, agentId);
    expect(first?.task_id).toBe('T-1');
    expect(first?.auto_commit_push).toBe(false);
    const second = dispatchNext(hub.db, agentId);
    expect(second?.task_id).toBe('T-2');
    expect(second?.auto_commit_push).toBe(true);
  });
});
