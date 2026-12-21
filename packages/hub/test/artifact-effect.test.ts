import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { createProject, createTask, createUser, openDatabase, type HubDb } from '../src/db/index.js';
import { uploadArtifact } from '../src/services/artifact-service.js';

/**
 * effect kind（可视化验收效果图回传）：Agent 经 TASK_RELAY_FILE 标记上传的截图类产物。
 * 白名单与 screenshot 同（四类图内联预览）；非图拒收（魔数推导不信声明）。
 */

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('png-body')]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('jpeg-body')]);
const PDF = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.from('pdf-body')]);
const RANDOM = Buffer.from('random-bytes-no-magic-header-at-all');

let hub: HubDb;
let db: Database.Database;
let taskId: string;
let userId: number;

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), 'tr-ae-'));
  hub = openDatabase(join(dir, 'hub.sqlite'));
  db = hub.db;
  const u = createUser(db, { email: 'u@b.co', password_hash: 'h', name: 'u', role: 'user', status: 'active' });
  const p = createProject(db, { user_id: u.id, name: 'proj', repo_path: '/home/u/proj', base_branch: 'main' });
  const t = createTask(db, {
    user_id: u.id, project_id: p.id, title: 't', description: null, priority: 'medium',
    permission_mode: null, timeout_s: null, max_budget_usd: null, auto_commit_push: 1,
    followup_of: null, parent_source: null,
  });
  userId = u.id;
  taskId = t.public_id;
});
afterEach(() => hub.close());

describe('uploadArtifact kind=effect（可视化验收效果图）', () => {
  it('png → 收；服务端魔数推导 mime=image/png、kind=effect 落库', () => {
    const r = uploadArtifact(db, { task_public_id: taskId, user_id: userId, filename: 'ui.png', kind: 'effect', buf: PNG });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.artifact).toMatchObject({ kind: 'effect', mime_type: 'image/png', filename: 'ui.png' });
  });

  it('jpeg 同属四类图白名单', () => {
    const r = uploadArtifact(db, { task_public_id: taskId, user_id: userId, filename: 'shot.jpg', kind: 'effect', buf: JPEG });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.artifact).toMatchObject({ kind: 'effect', mime_type: 'image/jpeg' });
  });

  it('pdf → effect 拒收 kind_mime_mismatch（效果图仅图）', () => {
    const r = uploadArtifact(db, { task_public_id: taskId, user_id: userId, filename: 'doc.pdf', kind: 'effect', buf: PDF });
    expect(r).toEqual({ ok: false, code: 'kind_mime_mismatch' });
  });

  it('无魔数随机字节 → mime_undetectable（不信任声明）', () => {
    const r = uploadArtifact(db, { task_public_id: taskId, user_id: userId, filename: 'x.png', kind: 'effect', buf: RANDOM });
    expect(r).toEqual({ ok: false, code: 'mime_undetectable' });
  });

  it('octet-stream 声明（multipart 无类型二进制缺省声明）视为未声明：png → effect 收，魔数仍权威', () => {
    // agent FormData Blob 缺省 type=application/octet-stream；该声明无 spoofing 信息，不应误拒效果图回传
    const r = uploadArtifact(db, { task_public_id: taskId, user_id: userId, filename: 'ui.png', kind: 'effect', buf: PNG, declaredMime: 'application/octet-stream' });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.artifact).toMatchObject({ kind: 'effect', mime_type: 'image/png', filename: 'ui.png' });
  });

  it('具体声明与魔数冲突仍拒（spoofing 防御不变）：jpeg 字节标 image/png → kind_mime_mismatch', () => {
    const r = uploadArtifact(db, { task_public_id: taskId, user_id: userId, filename: 'fake.png', kind: 'screenshot', buf: JPEG, declaredMime: 'image/png' });
    expect(r).toEqual({ ok: false, code: 'kind_mime_mismatch' });
  });

  it('screenshot（用户参考图）语义不变：png 仍收为 screenshot，与 effect 不混', () => {
    const r = uploadArtifact(db, { task_public_id: taskId, user_id: userId, filename: 'ref.png', kind: 'screenshot', buf: PNG });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.artifact).toMatchObject({ kind: 'screenshot', mime_type: 'image/png' });
  });
});