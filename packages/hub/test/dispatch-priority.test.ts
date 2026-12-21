/**
 * dispatchNext 派发顺序（T-44）：按优先级降序派发（urgent > high > medium > low），
 * 同优先级按创建序 FIFO；exclude（对账"待终态确认"集合）跳过被排除任务但不破坏优先级序。
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { createAgent, createProject, createTask, createUser, openDatabase, type HubDb } from '../src/db/index.js';
import { dispatchNext } from '../src/services/task-service.js';

let hub: HubDb;
let db: Database.Database;

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), 'tr-dp-'));
  hub = openDatabase(join(dir, 'hub.sqlite'));
  db = hub.db;
});
afterEach(() => hub.close());

/** 并发上限拉满的 agent：一次性连派多单观察顺序（不靠状态机释放槽位） */
function stack() {
  const u = createUser(db, { email: 'u@b.co', password_hash: 'h', name: 'u', role: 'user', status: 'active' });
  const p = createProject(db, { user_id: u.id, name: 'proj', repo_path: '/home/u/proj', base_branch: 'main' });
  const agent = createAgent(db, {
    user_id: u.id, project_id: p.id, name: 'pa', token_hash: 'h', key_mask: 'm',
    allowed_workdirs: ['/home/u'], max_concurrency: 10,
  });
  return { u, p, agent };
}

const mk = (userId: number, projectId: number, title: string, priority: 'low' | 'medium' | 'high' | 'urgent') =>
  createTask(db, {
    user_id: userId, project_id: projectId, title, description: '描述正文', priority,
    permission_mode: null, timeout_s: 600, max_budget_usd: 2, auto_commit_push: 1,
    followup_of: null, parent_source: null,
  });

describe('dispatchNext 优先级派发顺序', () => {
  it('优先级降序派发：urgent > high > medium > low；同优先级按创建序 FIFO', () => {
    const { u, p, agent } = stack();
    // 创建序与优先级刻意错开：若按创建序（id ASC）派发，首单将是 medium
    const tMed = mk(u.id, p.id, 'med', 'medium');
    const tLow = mk(u.id, p.id, 'low', 'low');
    const tUrg1 = mk(u.id, p.id, 'urg1', 'urgent');
    const tHigh = mk(u.id, p.id, 'high', 'high');
    const tUrg2 = mk(u.id, p.id, 'urg2', 'urgent');

    const order = [0, 1, 2, 3, 4].map(() => dispatchNext(db, agent.id)?.task_id);

    expect(order).toEqual([tUrg1.public_id, tUrg2.public_id, tHigh.public_id, tMed.public_id, tLow.public_id]);
  });

  it('exclude 跳过待确认任务但不破坏优先级序：次优 urgent 顶上', () => {
    const { u, p, agent } = stack();
    const tUrg1 = mk(u.id, p.id, 'urg1', 'urgent');
    const tUrg2 = mk(u.id, p.id, 'urg2', 'urgent');
    mk(u.id, p.id, 'high', 'high');

    const first = dispatchNext(db, agent.id, new Set([tUrg1.public_id]));
    expect(first?.task_id).toBe(tUrg2.public_id);
  });

  it('同优先级保持创建序：两单 medium 先建先派', () => {
    const { u, p, agent } = stack();
    const t1 = mk(u.id, p.id, 'm1', 'medium');
    const t2 = mk(u.id, p.id, 'm2', 'medium');

    expect(dispatchNext(db, agent.id)?.task_id).toBe(t1.public_id);
    expect(dispatchNext(db, agent.id)?.task_id).toBe(t2.public_id);
  });
});