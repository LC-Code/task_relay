/**
 * waiting_since / state_log_json 挂钩（T-110 统计看板度量与存储）：
 * updateTaskStatus = 状态机唯一执行点——进 waiting_confirm 写时间戳（重入重新计时）、
 * 离开清空；每次迁移追加 {from,to,at} 流转记录（上限截断、损坏 JSON 容错）。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { openDatabase, type HubDb } from '../src/db/index.js';
import { insertMessage, updateTaskStatus } from '../src/db/repositories.js';
import { answerQuestion, handleComplete, handleStarted } from '../src/services/task-service.js';

let hub: HubDb;
let db: Database.Database;
let dir: string;

function seedTask(status = 'pending'): number {
  const next = (db.prepare('SELECT COALESCE(MAX(id), 0) + 1 AS n FROM tasks').get() as { n: number }).n;
  db.prepare(
    `INSERT INTO tasks (id, user_id, project_id, public_id, title, status, priority, auto_commit_push)
     VALUES (?, 1, 1, ?, 't', ?, 'medium', 1)`,
  ).run(next, `T-${next}`, status);
  return next;
}

function row(id: number): { status: string; waiting_since: string | null; state_log_json: string | null } {
  return db.prepare('SELECT status, waiting_since, state_log_json FROM tasks WHERE id = ?').get(id) as never;
}

function logOf(id: number): Array<{ from: string; to: string; at: string }> {
  const raw = row(id).state_log_json;
  return raw ? (JSON.parse(raw) as Array<{ from: string; to: string; at: string }>) : [];
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'tr-waiting-'));
  hub = openDatabase(join(dir, 'hub.sqlite'));
  db = hub.db;
  db.prepare("INSERT INTO users (id, email, password_hash, name, role, status) VALUES (1, 'w@b.co', 'x', 'w', 'user', 'active')").run();
  db.prepare("INSERT INTO projects (id, user_id, name, repo_path, base_branch) VALUES (1, 1, 'p', '/w', 'm')").run();
});

afterAll(() => {
  hub.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('waiting_since 写入/清空时机', () => {
  it('running → waiting_confirm 写入时间戳（ISO 可解析）', () => {
    const id = seedTask('running');
    updateTaskStatus(db, id, 1, ['running'], 'waiting_confirm');
    const ws = row(id).waiting_since;
    expect(ws).not.toBeNull();
    expect(Number.isNaN(Date.parse(ws as string))).toBe(false);
    expect(Date.parse(ws as string)).toBeGreaterThan(Date.now() - 60_000);
  });

  it('answer 离开（waiting_confirm → running）清空', () => {
    const id = seedTask('waiting_confirm');
    db.prepare('UPDATE tasks SET waiting_since = ? WHERE id = ?').run('2026-12-20T08:00:00.000Z', id);
    const msg = insertMessage(db, { task_id: id, author_type: 'agent', author_id: null, kind: 'question', content: 'q?' });
    const res = answerQuestion(db, `T-${id}`, 1, msg.id);
    expect(res.ok).toBe(true);
    expect(row(id).status).toBe('running');
    expect(row(id).waiting_since).toBeNull();
  });

  it('answer 后再次进入 waiting_confirm 重新计时（新时间戳）', () => {
    const id = seedTask('waiting_confirm');
    db.prepare('UPDATE tasks SET waiting_since = ? WHERE id = ?').run('2026-12-20T08:00:00.000Z', id);
    updateTaskStatus(db, id, 1, ['waiting_confirm'], 'running');
    expect(row(id).waiting_since).toBeNull();
    updateTaskStatus(db, id, 1, ['running'], 'waiting_confirm');
    const ws = row(id).waiting_since as string;
    expect(ws).not.toBeNull();
    expect(Date.parse(ws)).not.toBe(Date.parse('2026-12-20T08:00:00.000Z'));
  });

  it('waiting_confirm → done（complete 收口）/ cancelled 均清空', () => {
    const id = seedTask('waiting_confirm');
    db.prepare('UPDATE tasks SET waiting_since = ? WHERE id = ?').run('2026-12-20T08:00:00.000Z', id);
    updateTaskStatus(db, id, 1, ['waiting_confirm'], 'done');
    expect(row(id).waiting_since).toBeNull();

    const id2 = seedTask('waiting_confirm');
    db.prepare('UPDATE tasks SET waiting_since = ? WHERE id = ?').run('2026-12-20T08:00:00.000Z', id2);
    updateTaskStatus(db, id2, 1, ['waiting_confirm'], 'cancelled');
    expect(row(id2).waiting_since).toBeNull();
  });

  it('非 waiting_confirm 迁移不触碰 waiting_since（保持原值）', () => {
    const id = seedTask('pending');
    db.prepare('UPDATE tasks SET waiting_since = ? WHERE id = ?').run('KEEP', id);
    updateTaskStatus(db, id, 1, ['pending'], 'assigned');
    expect(row(id).waiting_since).toBe('KEEP');
  });

  it('handleComplete 走 waiting_confirm → done 全链路清空并落流转记录', () => {
    const id = seedTask('running');
    updateTaskStatus(db, id, 1, ['running'], 'waiting_confirm');
    const res = handleComplete(db, `T-${id}`, { session_id: 's', result: 'ok' });
    expect(res.ok).toBe(true);
    const r = row(id);
    expect(r.status).toBe('done');
    expect(r.waiting_since).toBeNull();
    const log = logOf(id);
    expect(log.map((e) => `${e.from}->${e.to}`)).toEqual(['running->waiting_confirm', 'waiting_confirm->done']);
  });
});

describe('state_log_json 流转记录', () => {
  it('每次迁移追加 {from,to,at}，顺序保留（含 task-service 路径）', () => {
    const id = seedTask('pending');
    updateTaskStatus(db, id, 1, ['pending'], 'assigned');
    handleStarted(db, `T-${id}`, 'sess-1');
    updateTaskStatus(db, id, 1, ['running'], 'waiting_confirm');
    updateTaskStatus(db, id, 1, ['waiting_confirm'], 'done');
    const log = logOf(id);
    expect(log.map((e) => `${e.from}->${e.to}`)).toEqual([
      'pending->assigned',
      'assigned->running',
      'running->waiting_confirm',
      'waiting_confirm->done',
    ]);
    for (const e of log) expect(Number.isNaN(Date.parse(e.at))).toBe(false);
  });

  it('乐观谓词不命中 → 0 变更且不落记录', () => {
    const id = seedTask('pending');
    expect(updateTaskStatus(db, id, 1, ['running'], 'done')).toBe(0);
    expect(row(id).state_log_json).toBeNull();
    expect(row(id).status).toBe('pending');
  });

  it('损坏 JSON 容错：视为空重启，不反噬状态机', () => {
    const id = seedTask('pending');
    db.prepare('UPDATE tasks SET state_log_json = ? WHERE id = ?').run('{broken', id);
    expect(updateTaskStatus(db, id, 1, ['pending'], 'assigned')).toBe(1);
    const log = logOf(id);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ from: 'pending', to: 'assigned' });
  });

  it('上限截断：存量 150 条 + 新迁移 → 仅保最近 100 条', () => {
    const id = seedTask('running');
    const stale = Array.from({ length: 150 }, (_, i) => ({ from: `s${i}`, to: `s${i + 1}`, at: '2026-01-01T00:00:00.000Z' }));
    db.prepare('UPDATE tasks SET state_log_json = ? WHERE id = ?').run(JSON.stringify(stale), id);
    updateTaskStatus(db, id, 1, ['running'], 'done');
    const log = logOf(id);
    expect(log).toHaveLength(100);
    expect(log[99]).toMatchObject({ from: 'running', to: 'done' });
    expect(log[0]).toMatchObject({ from: 's51', to: 's52' });
  });
});