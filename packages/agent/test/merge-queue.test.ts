/**
 * Agent 侧合并队列（T-114）——真 git 仓库 fixture（rollback.test.ts 同法）+ 真 worktree：
 * 直推落地 / 未提交变更集成提交 / 无变更跳过 / 基座漂移 rebase / 冲突原会话解决（stub 代执行）/
 * 冲突耗尽人工兜底（≤K=2 轮）/ 测试门红→调整→绿 / 测试门恒红耗尽 /
 * 跨 Agent push 被拒自愈（non-fast-forward → fetch+rebase → 重试）/ 队列串行 / 取消信号。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTaskWorktree, taskBranchName, worktreesRoot } from '../src/worktree.js';
import { MergeQueue, MERGE_MAX_ADJUST, type MergeJob, type MergeOutcome } from '../src/merge-queue.js';

const run = promisify(execFile);

let rootDir: string;

async function sh(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await run('git', args, { cwd, maxBuffer: 4 * 1024 * 1024 });
  return stdout;
}

beforeAll(() => {
  rootDir = mkdtempSync(join(tmpdir(), 'tr-mergeq-'));
});
afterAll(() => {
  rmSync(rootDir, { recursive: true, force: true });
});

interface Fixture {
  origin: string;
  work: string; // 主仓 clone（mainRepo 角色）
  root: string; // worktree 自管根
  dir: string; // fixture 根目录（rival 克隆等附属物落此）
}

/** fixture：bare origin + clone + 初始提交（a.txt=v1） */
async function mkFixture(): Promise<Fixture> {
  const dir = mkdtempSync(join(rootDir, 'fx-'));
  const origin = join(dir, 'origin.git');
  const work = join(dir, 'work');
  mkdirSync(work, { recursive: true });
  await run('git', ['init', '--bare', '-b', 'main', origin]);
  await run('git', ['clone', origin, work]);
  await run('git', ['config', 'user.email', 'taskrelay-test@local'], { cwd: work });
  await run('git', ['config', 'user.name', 'TaskRelay Test'], { cwd: work });
  writeFileSync(join(work, 'a.txt'), 'v1\n');
  await sh(work, 'add', '-A');
  await sh(work, 'commit', '-m', 'base');
  await sh(work, 'push', '-u', 'origin', 'main');
  return { origin, work, root: worktreesRoot(join(dir, 'confdir')), dir };
}

/** 任务 worktree（切点=origin/main）+ 执行器变更模拟：file→content；commit=false 留未提交 */
async function mkTaskWorktree(fx: Fixture, taskId: string, file: string, content: string, commit: boolean): Promise<string> {
  const wt = await createTaskWorktree({ mainRepo: fx.work, taskId, mergeBranch: 'main', root: fx.root });
  writeFileSync(join(wt.path, file), content);
  if (commit) {
    await sh(wt.path, 'add', '-A');
    await sh(wt.path, 'commit', '-m', `taskrelay: ${taskId}`);
  }
  return wt.path;
}

/** 主仓推进 origin/main（模拟基座前进/竞态对手落地） */
async function advanceOrigin(fx: Fixture, file: string, content: string, message: string): Promise<void> {
  writeFileSync(join(fx.work, file), content);
  await sh(fx.work, 'add', '-A');
  await sh(fx.work, 'commit', '-m', message);
  await sh(fx.work, 'push', 'origin', 'main');
}

const originLog = async (fx: Fixture): Promise<string[]> =>
  (await sh(fx.work, 'log', '--oneline', 'origin/main')).split('\n').filter((s) => s.length > 0);

/** 缺省解决会话 stub：空转（yield result 即退出；不做任何解决动作） */
async function* noopQuery(): AsyncGenerator<unknown> {
  yield { type: 'result', subtype: 'success' };
}

function jobFor(fx: Fixture, worktree: string, taskId: string, opts: Partial<MergeJob> = {}): MergeJob {
  return {
    taskId,
    mainRepo: fx.work,
    worktree,
    branch: taskBranchName(taskId),
    mergeBranch: 'main',
    resolveQuery: noopQuery,
    sendEvent: () => undefined,
    ...opts,
  };
}

const readOrigin = async (fx: Fixture, file: string): Promise<string> =>
  (await sh(fx.work, 'show', `origin/main:${file}`)).toString();

describe('MergeQueue（T-114 合并队列）', () => {
  it('直推落地：任务提交 rebase 后 ff 推送 origin/main，ok+sha；进度事件含 merge_done', async () => {
    const fx = await mkFixture();
    const wt = await mkTaskWorktree(fx, 'T-1', 'a.txt', 'task-change\n', true);
    const events: Array<[string, string]> = [];
    const queue = new MergeQueue();

    const res = await queue.enqueue(jobFor(fx, wt, 'T-1', { sendEvent: (phase, text) => events.push([phase, text]) }));

    expect(res.ok).toBe(true);
    expect(res.sha).toMatch(/^[0-9a-f]{7,40}$/);
    const log = await originLog(fx);
    expect(log[0]).toContain('taskrelay: T-1'); // 任务提交落地 origin/main 顶端
    expect(events.some(([p]) => p === 'merge_done')).toBe(true);
  });

  it('未提交变更集成提交：执行器留脏工作区 → 合并前提交落地（成果不丢）', async () => {
    const fx = await mkFixture();
    const wt = await mkTaskWorktree(fx, 'T-2', 'b.txt', 'uncommitted\n', false);

    const res = await new MergeQueue().enqueue(jobFor(fx, wt, 'T-2'));

    expect(res.ok).toBe(true);
    expect(await readOrigin(fx, 'b.txt')).toBe('uncommitted\n');
  });

  it('无任务变更：跳过合并直接成功（不带 sha），origin 不变', async () => {
    const fx = await mkFixture();
    const before = await originLog(fx);
    const wt = await mkTaskWorktree(fx, 'T-3', 'a.txt', 'v1\n', false); // 内容与切点一致 → 无变更

    const res = await new MergeQueue().enqueue(jobFor(fx, wt, 'T-3'));

    expect(res.ok).toBe(true);
    expect(res.sha).toBeUndefined();
    expect(await originLog(fx)).toEqual(before);
  });

  it('基座漂移（无冲突）：rebase 叠加到最新基座，双方提交线性共存', async () => {
    const fx = await mkFixture();
    const wt = await mkTaskWorktree(fx, 'T-4', 'task.txt', 'task\n', true);
    await advanceOrigin(fx, 'rival.txt', 'rival\n', 'rival advance'); // 基座前进（不同文件）

    const res = await new MergeQueue().enqueue(jobFor(fx, wt, 'T-4'));

    expect(res.ok).toBe(true);
    const log = await originLog(fx);
    expect(log[0]).toContain('taskrelay: T-4');
    expect(log[1]).toContain('rival advance'); // 任务提交叠加在基座新尖之上（线性）
  });

  it('冲突原会话解决：stub 模拟解决（写融合内容 + add + rebase --continue）→ 落地', async () => {
    const fx = await mkFixture();
    const wt = await mkTaskWorktree(fx, 'T-5', 'a.txt', 'task-line\n', true);
    await advanceOrigin(fx, 'a.txt', 'rival-line\n', 'rival conflict'); // 同文件同行 → rebase 必冲突

    const resolvePrompts: string[] = [];
    async function* resolvingQuery(input: { prompt: string; cwd: string }): AsyncGenerator<unknown> {
      resolvePrompts.push(input.prompt);
      writeFileSync(join(input.cwd, 'a.txt'), 'merged-line\n'); // 解决：融合双方意图
      await run('git', ['add', '-A'], { cwd: input.cwd });
      await run('git', ['rebase', '--continue'], { cwd: input.cwd, env: { ...process.env, GIT_EDITOR: 'true' } });
      yield { type: 'result', subtype: 'success' };
    }

    const res = await new MergeQueue().enqueue(jobFor(fx, wt, 'T-5', { resolveQuery: resolvingQuery }));

    expect(res.ok).toBe(true);
    expect(resolvePrompts).toHaveLength(1);
    expect(resolvePrompts[0]).toContain('合并冲突解决');
    expect(resolvePrompts[0]).toContain('a.txt');
    expect(await readOrigin(fx, 'a.txt')).toBe('merged-line\n');
  });

  it('冲突解决耗尽（stub 空转）→ 人工兜底：ok=false + detail 完整上下文 + rebase 现场清理', async () => {
    const fx = await mkFixture();
    const wt = await mkTaskWorktree(fx, 'T-6', 'a.txt', 'task-line\n', true);
    await advanceOrigin(fx, 'a.txt', 'rival-line\n', 'rival conflict');

    let resolveCalls = 0;
    async function* countingNoop(): AsyncGenerator<unknown> {
      resolveCalls += 1;
      yield { type: 'result', subtype: 'success' };
    }

    const res = await new MergeQueue().enqueue(jobFor(fx, wt, 'T-6', { resolveQuery: countingNoop }));

    expect(res.ok).toBe(false);
    expect(res.reason).toBe('merge_exhausted');
    expect(res.detail).toContain('人工兜底');
    expect(res.detail).toContain('a.txt'); // 冲突文件清单
    expect(res.detail).toContain(wt); // worktree 路径（变更保留供人工）
    expect(res.detail).toContain('重试记录');
    expect(resolveCalls, `调整轮次 ≤ K=${MERGE_MAX_ADJUST}（首次之外 ${MERGE_MAX_ADJUST} 轮）`).toBe(MERGE_MAX_ADJUST);
    // 现场清理：rebase 残留已 abort（人工按处置建议从头 rebase）
    const status = await sh(wt, 'status');
    expect(status).not.toContain('rebase in progress');
    // origin 未被污染
    expect((await originLog(fx))[0]).toContain('rival conflict');
  });

  it('测试门红→会话调整→绿：test_command 检出修复文件后通过，落地成功', async () => {
    const fx = await mkFixture();
    const wt = await mkTaskWorktree(fx, 'T-7', 'a.txt', 'task-change\n', true);
    let resolveCalls = 0;
    async function* fixingQuery(input: { prompt: string; cwd: string }): AsyncGenerator<unknown> {
      resolveCalls += 1;
      expect(input.prompt).toContain('测试门未通过');
      writeFileSync(join(input.cwd, 'fixed'), 'ok\n'); // 调整：落修复标记文件
      yield { type: 'result', subtype: 'success' };
    }

    const res = await new MergeQueue().enqueue(
      jobFor(fx, wt, 'T-7', { testCommand: 'test -f fixed', resolveQuery: fixingQuery }),
    );

    expect(res.ok).toBe(true);
    expect(resolveCalls).toBe(1); // 一轮调整即转绿
    expect((await originLog(fx))[0]).toContain('taskrelay: T-7');
  });

  it('测试门恒红 → 调整耗尽人工兜底（detail 含测试输出）', async () => {
    const fx = await mkFixture();
    const wt = await mkTaskWorktree(fx, 'T-8', 'a.txt', 'task-change\n', true);
    let resolveCalls = 0;
    async function* countingNoop(): AsyncGenerator<unknown> {
      resolveCalls += 1;
      yield { type: 'result', subtype: 'success' };
    }

    const res = await new MergeQueue().enqueue(
      jobFor(fx, wt, 'T-8', { testCommand: 'echo gate-failed-output && exit 1', resolveQuery: countingNoop }),
    );

    expect(res.ok).toBe(false);
    expect(res.reason).toBe('merge_exhausted');
    expect(res.detail).toContain('测试门红');
    expect(res.detail).toContain('gate-failed-output');
    expect(resolveCalls).toBe(MERGE_MAX_ADJUST);
  });

  it('跨 Agent push 被拒自愈：竞态对手先落地 → non-fast-forward → fetch+rebase → 重试成功', async () => {
    const fx = await mkFixture();
    const wt = await mkTaskWorktree(fx, 'T-9', 'a.txt', 'task-change\n', true);
    // 竞态对手模拟：test_command 首跑向 origin/main 推一个 rival 提交（marker 幂等——
    // 重试轮不再推进，push 恢复快进）；rival 落地时刻在队列 fetch 之后 → 首推必被拒
    const rivalDir = join(fx.dir, 'rival');
    const marker = join(fx.dir, 'rival.marker');
    const rivalCmd =
      `[ -f ${marker} ] || ( rm -rf ${rivalDir} && git clone -q ${fx.origin} ${rivalDir} && cd ${rivalDir} && ` +
      `echo rival > rival.txt && git add -A && git -c user.email=r@r -c user.name=r commit -qm rival-lands && ` +
      `git push -q origin main && touch ${marker} )`;

    const res = await new MergeQueue().enqueue(jobFor(fx, wt, 'T-9', { testCommand: rivalCmd }));

    expect(res.ok).toBe(true);
    const log = await originLog(fx);
    expect(log[0]).toContain('taskrelay: T-9');
    expect(log[1]).toContain('rival-lands'); // 任务提交 rebase 到对手之上（远端=全局串行点）
  });

  it('队列串行：两任务依次合并，双双落地（后者基于前者新基座）', async () => {
    const fx = await mkFixture();
    const wtA = await mkTaskWorktree(fx, 'T-10', 'ta.txt', 'A\n', true);
    const wtB = await mkTaskWorktree(fx, 'T-11', 'tb.txt', 'B\n', true);
    const queue = new MergeQueue();

    const [ra, rb] = await Promise.all([queue.enqueue(jobFor(fx, wtA, 'T-10')), queue.enqueue(jobFor(fx, wtB, 'T-11'))]);

    expect(ra.ok).toBe(true);
    expect(rb.ok).toBe(true);
    expect(queue.queueDepth).toBe(0);
    const log = await originLog(fx);
    expect(log).toHaveLength(3);
    expect(log[0]).toContain('T-11'); // FIFO：后入队者基于先落地者的新基座（线性叠加）
    expect(log[1]).toContain('T-10');
    expect(log[2]).toContain('base');
  });

  it('取消信号：signal 已 abort → merge_aborted 不落地（origin 不变）', async () => {
    const fx = await mkFixture();
    const wt = await mkTaskWorktree(fx, 'T-12', 'a.txt', 'task-change\n', true);
    const before = await originLog(fx);
    const controller = new AbortController();
    controller.abort();

    const res = await new MergeQueue().enqueue(jobFor(fx, wt, 'T-12', { signal: controller.signal }));

    expect(res.ok).toBe(false);
    expect(res.reason).toBe('merge_aborted');
    expect(await originLog(fx)).toEqual(before);
  });

  it('queueDepth：入队即计数，完成归零', async () => {
    const fx = await mkFixture();
    const wt = await mkTaskWorktree(fx, 'T-13', 'a.txt', 'task-change\n', true);
    const queue = new MergeQueue();
    const p1 = queue.enqueue(jobFor(fx, wt, 'T-13'));
    expect(queue.queueDepth).toBe(1);
    await p1;
    expect(queue.queueDepth).toBe(0);
  });

  it('worktree 缺失（路径不存在）→ 定态失败不抛出（merge_commit_failed）', async () => {
    const fx = await mkFixture();
    const ghost = join(fx.root, 'T-99');
    mkdirSync(fx.root, { recursive: true });

    const res = await new MergeQueue().enqueue(jobFor(fx, ghost, 'T-99'));

    expect(res.ok).toBe(false);
    expect(res.detail).toContain('合并前提交失败');
    expect(existsSync(ghost)).toBe(false);
  });
});