import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ActiveStateStore, type ActiveTaskState } from '../src/active-state.js';

/**
 * ActiveStateStore（T-28 缺口 B 修复）：活动任务状态盘上持久化。
 * daemon 重启后 answer 帧仍能找回 session/workdir 接续 run（此前内存 Map 随重启丢失
 * → ignored{unknown_task} → 任务卡 running 永无 surfaced）。
 */

let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tr-active-state-'));
  file = join(dir, 'active-tasks.json');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('ActiveStateStore', () => {
  it('save → load 往返一致：session/workdir/baseline 完整恢复', () => {
    // Arrange
    const store = new ActiveStateStore(file);
    const states = new Map<string, ActiveTaskState>([
      ['T-1', { session_id: 'sess-1', workdir: '/home/u/proj', baseline: 'abc123' }],
      ['T-2', { session_id: 'sess-2', workdir: '/home/u/other', baseline: null }],
    ]);

    // Act
    store.save(states);
    const loaded = new ActiveStateStore(file).load();

    // Assert
    expect(loaded.error).toBeUndefined();
    expect(loaded.states).toEqual(states);
  });

  it('文件不存在 → 空 Map 且无错误（首启/清理后）', () => {
    // Arrange
    const store = new ActiveStateStore(file);

    // Act
    const loaded = store.load();

    // Assert
    expect(loaded.states.size).toBe(0);
    expect(loaded.error).toBeUndefined();
  });

  it('文件损坏 → 空 Map + error 信息（不阻断启动，可诊断）', () => {
    // Arrange
    writeFileSync(file, '{ not valid json !!', 'utf8');
    const store = new ActiveStateStore(file);

    // Act
    const loaded = store.load();

    // Assert
    expect(loaded.states.size).toBe(0);
    expect(loaded.error).toBeTruthy();
  });

  it('结构非法条目被剔除：缺 session_id/workdir 的条目不载入', () => {
    // Arrange
    writeFileSync(
      file,
      JSON.stringify({
        'T-1': { session_id: 's', workdir: '/w', baseline: null },
        'T-2': { session_id: 's' },
        'T-3': { workdir: '/w' },
        'T-4': 'nonsense',
      }),
      'utf8',
    );
    const store = new ActiveStateStore(file);

    // Act
    const loaded = store.load();

    // Assert
    expect([...loaded.states.keys()]).toEqual(['T-1']);
    expect(loaded.states.get('T-1')).toEqual({ session_id: 's', workdir: '/w', baseline: null });
  });

  it('save 覆盖旧内容：已删任务不残留', () => {
    // Arrange
    const store = new ActiveStateStore(file);
    store.save(new Map([['T-1', { session_id: 's1', workdir: '/w1', baseline: null }]]));

    // Act
    store.save(new Map([['T-2', { session_id: 's2', workdir: '/w2', baseline: 'b2' }]]));
    const loaded = new ActiveStateStore(file).load();

    // Assert
    expect([...loaded.states.keys()]).toEqual(['T-2']);
  });

  it('空 Map 也落盘（终态清理后文件反映真实状态）', () => {
    // Arrange
    const store = new ActiveStateStore(file);
    store.save(new Map([['T-1', { session_id: 's', workdir: '/w', baseline: null }]]));

    // Act
    store.save(new Map());
    const loaded = new ActiveStateStore(file).load();

    // Assert
    expect(loaded.states.size).toBe(0);
  });

  it.skipIf(process.platform === 'win32')('落盘文件权限 0600（含 workdir 路径，不扩大读取面）', () => {
    // Arrange
    const store = new ActiveStateStore(file);

    // Act
    store.save(new Map([['T-1', { session_id: 's', workdir: '/w', baseline: null }]]));

    // Assert
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });
});
describe('ActiveTaskIntegration 持久化（T-114 worktree 集成上下文跨重启）', () => {
  it('integration 往返一致：daemon 重启后 waiting_confirm 任务 answer 接续仍可合并', () => {
    const store = new ActiveStateStore(file);
    const states = new Map<string, ActiveTaskState>([
      [
        'T-1',
        {
          session_id: 'sess-1',
          workdir: '/home/u/.taskrelay/worktrees/T-1',
          baseline: 'abc123',
          baseline_commit: 'def456',
          integration: { main_repo: '/home/u/proj', branch: 'taskrelay/T-1', merge_branch: 'main', test_command: 'npm t' },
        },
      ],
    ]);
    store.save(states);
    const loaded = new ActiveStateStore(file).load();
    expect(loaded.states.get('T-1')?.integration).toEqual(states.get('T-1')!.integration);
  });

  it('旧盘上文件无 integration 键 / 结构非法 → 接续上下文照常恢复，集成按缺省（无）处理', () => {
    writeFileSync(
      file,
      JSON.stringify({
        'T-2': { session_id: 's', workdir: '/w', baseline: null, integration: { main_repo: 42 } }, // 非法结构
        'T-3': { session_id: 's', workdir: '/w', baseline: null }, // 旧格式无键
      }),
      'utf8',
    );
    const loaded = new ActiveStateStore(file).load();
    expect(loaded.error).toBeUndefined();
    expect(loaded.states.has('T-2')).toBe(true);
    expect(loaded.states.get('T-2')!.integration).toBeUndefined(); // 坏字段不丢整个接续上下文
    expect(loaded.states.get('T-3')!.integration).toBeUndefined();
  });
});
