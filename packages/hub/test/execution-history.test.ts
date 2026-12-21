import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import {
  createProject,
  createTask,
  createUser,
  openDatabase,
  updateTaskStatus,
  type HubDb,
} from '../src/db/index.js';
import { buildExecutionHistoryBlock, listProjectExecutions } from '../src/services/execution-history.js';

/** T-8：Hub 级执行记录——终态任务聚合 + assign prompt 烘入块 */

let hub: HubDb;
let db: Database.Database;

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), 'tr-exec-'));
  hub = openDatabase(join(dir, 'hub.sqlite'));
  db = hub.db;
});
afterEach(() => hub.close());

function stack() {
  const u = createUser(db, { email: 'u@b.co', password_hash: 'h', name: 'u', role: 'user', status: 'active' });
  const other = createUser(db, { email: 'o@b.co', password_hash: 'h', name: 'o', role: 'user', status: 'active' });
  const p = createProject(db, { user_id: u.id, name: 'proj', repo_path: '/home/u/proj', base_branch: 'main' });
  return { u, other, p };
}

type TaskInput = Parameters<typeof createTask>[1];
const mk = (userId: number, projectId: number, title = 't', extra: Partial<TaskInput> = {}) =>
  createTask(db, {
    user_id: userId, project_id: projectId, title, description: '描述正文', priority: 'medium',
    permission_mode: null, timeout_s: null, max_budget_usd: null, auto_commit_push: 1,
    followup_of: null, parent_source: null, ...extra,
  });

interface FinishFields {
  result_summary?: string | null;
  error?: string | null;
  commits_json?: string | null;
}
const finish = (taskId: number, userId: number, status: 'done' | 'failed' | 'cancelled', finishedAt: string, fields: FinishFields = {}): void => {
  updateTaskStatus(db, taskId, userId, ['pending'], status);
  db.prepare('UPDATE tasks SET finished_at = ?, result_summary = ?, error = ?, commits_json = ? WHERE id = ?').run(
    finishedAt,
    fields.result_summary ?? null,
    fields.error ?? null,
    fields.commits_json ?? null,
    taskId,
  );
};

describe('listProjectExecutions（Hub 级执行记录查询）', () => {
  it('只返回终态任务并按完成时间倒序；非终态不入列', () => {
    const { u, p } = stack();
    const t1 = mk(u.id, p.id, 'old-done');
    finish(t1.id, u.id, 'done', '2026-12-01T10:00:00.000Z');
    const t2 = mk(u.id, p.id, 'mid-failed');
    finish(t2.id, u.id, 'failed', '2026-12-10T10:00:00.000Z');
    mk(u.id, p.id, 'pending-never'); // pending：非终态不出现
    const t4 = mk(u.id, p.id, 'new-cancelled');
    finish(t4.id, u.id, 'cancelled', '2026-12-20T10:00:00.000Z');
    const recs = listProjectExecutions(db, p.id, u.id, 10);
    expect(recs.map((r) => r.public_id)).toEqual([`T-${t4.id}`, `T-${t2.id}`, `T-${t1.id}`]);
    expect(recs.map((r) => r.status)).toEqual(['cancelled', 'failed', 'done']);
  });

  it('summary/error 截断到上限；commits_json 解析且容错', () => {
    const { u, p } = stack();
    const t = mk(u.id, p.id, 'x');
    finish(t.id, u.id, 'done', '2026-12-01T10:00:00.000Z', {
      result_summary: '长'.repeat(600),
      commits_json: JSON.stringify([{ sha: 'abc1234def5678', message: 'feat: x' }]),
    });
    const [rec] = listProjectExecutions(db, p.id, u.id);
    expect(rec.result_summary).toHaveLength(500);
    expect(rec.commits).toEqual([{ sha: 'abc1234def5678', message: 'feat: x' }]);
    expect(rec.error).toBeNull();

    const t2 = mk(u.id, p.id, 'y');
    finish(t2.id, u.id, 'failed', '2026-12-02T10:00:00.000Z', { error: '错'.repeat(300), commits_json: '{not json' });
    const failed = listProjectExecutions(db, p.id, u.id, 10).find((r) => r.public_id === `T-${t2.id}`);
    expect(failed?.error).toHaveLength(200);
    expect(failed?.commits).toEqual([]); // 坏 JSON 容错为空
    expect(failed?.result_summary).toBeNull();
  });

  it('limit 生效；非属主项目返回空（IDOR 语义）', () => {
    const { u, other, p } = stack();
    for (let i = 0; i < 7; i++) {
      const t = mk(u.id, p.id, `t${i}`);
      finish(t.id, u.id, 'done', `2026-12-0${i + 1}T10:00:00.000Z`);
    }
    expect(listProjectExecutions(db, p.id, u.id, 3)).toHaveLength(3);
    const pOther = createProject(db, { user_id: other.id, name: 'po', repo_path: '/o', base_branch: 'm' });
    const ot = mk(other.id, pOther.id, 'theirs');
    finish(ot.id, other.id, 'done', '2026-12-05T10:00:00.000Z');
    expect(listProjectExecutions(db, p.id, other.id, 10)).toEqual([]); // other 不拥有 p
    expect(listProjectExecutions(db, pOther.id, other.id, 10)).toHaveLength(1);
  });
});

describe('buildExecutionHistoryBlock（prompt 烘入块）', () => {
  it('无终态任务 → 空串（不烘入）', () => {
    const { u, p } = stack();
    const fresh = mk(u.id, p.id, 'new');
    expect(buildExecutionHistoryBlock(db, fresh)).toBe('');
  });

  it('含块头、任务号、状态、日期、标题、摘要与提交短 sha', () => {
    const { u, p } = stack();
    const t = mk(u.id, p.id, '移动端适配——顶栏导航');
    finish(t.id, u.id, 'done', '2026-12-21T08:00:00.000Z', {
      result_summary: '完成了顶栏导航改造',
      commits_json: JSON.stringify([{ sha: '47d5b41abcdef', message: 'feat(web): x' }]),
    });
    const fresh = mk(u.id, p.id, 'new-task');
    const block = buildExecutionHistoryBlock(db, fresh);
    expect(block).toContain('项目近期执行记录');
    expect(block).toContain(`T-${t.id}`);
    expect(block).toContain('done');
    expect(block).toContain('2026-12-21');
    expect(block).toContain('移动端适配');
    expect(block).toContain('完成了顶栏导航改造');
    expect(block).toContain('47d5b41'); // 短 sha（前 7 位）
    expect(block).not.toContain('47d5b41abcdef');
  });

  it('failed 展示 error 而非摘要；excludeIds 与自身被排除', () => {
    const { u, p } = stack();
    const src = mk(u.id, p.id, '源任务');
    finish(src.id, u.id, 'failed', '2026-12-20T10:00:00.000Z', { error: 'timeout' });
    const child = mk(u.id, p.id, 'child', { followup_of: src.id });
    expect(buildExecutionHistoryBlock(db, child, [src.id])).toBe(''); // 源任务被排除 → 无记录
    const block = buildExecutionHistoryBlock(db, child);
    expect(block).toContain('failed');
    expect(block).toContain('timeout');
    expect(block).toContain(`T-${src.id}`);
  });

  it('标题/摘要单行化并截断，单条记录受长度约束', () => {
    const { u, p } = stack();
    const t = mk(u.id, p.id, '标'.repeat(60));
    finish(t.id, u.id, 'done', '2026-12-20T10:00:00.000Z', { result_summary: `首段\n第二段${'摘'.repeat(200)}` });
    const fresh = mk(u.id, p.id, 'fresh');
    const block = buildExecutionHistoryBlock(db, fresh);
    const line = block.split('\n').find((l) => l.startsWith('- '));
    expect(line).toBeDefined();
    expect(line).toContain('标'.repeat(40));
    expect(line).not.toContain('标'.repeat(41)); // 标题截断在 40
    expect(line).toContain('首段 第二段'); // 换行折平为空格
    expect(line!.length).toBeLessThan(300); // 单条记录长度有界（防 prompt 膨胀）
  });
});