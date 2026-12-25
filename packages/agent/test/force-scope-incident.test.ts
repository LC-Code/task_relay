/**
 * 孤儿执行态事故回归（2026-12-26 本机 force upgrade 事故）——真 git 工作区 + 真 UpgradeChannel
 * + cli.ts 接线镜像的端到端集成测试。
 *
 * 事故复现：hub 侧零活动任务（GET /api/tasks?status=running 空 → force 帧 tasks=[]）而本机
 * active-tasks.json 残留早已终止任务的条目（T-49，台账 2026-12-22 done）→ 旧代码 interruptAll
 * 兜底取 activeWorkdirs.keys() → T-49 被纳入回滚（日志仅计数 "1 interrupted task(s) rolled back"，
 * 本次因基线缺失跳过；若基线有效将真实 revert 已终止任务的交付成果）。
 *
 * 修复验收：①孤儿条目绝不回滚（本测试给孤儿有效基线——比事故现场更严格）+ 就地清理 + 日志留痕；
 * ②真活动在跑任务照常回滚（真 git 效果）；③日志附任务 id 与范围来源。
 * 升级执行阶段（下载/换包/重启）由 upgrade-push.test.ts 覆盖——本测试 fetch 置 503 聚焦回滚范围。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { captureBaseline, captureBaselineCommit } from '../src/git.js';
import { rollbackTaskChanges } from '../src/rollback.js';
import { resolveForceScope } from '../src/force-scope.js';
import { PendingUpgradeStore, UpgradeChannel, type InterruptedRollbackResult, type PushUpgradeDeps } from '../src/upgrade-push.js';

const run = promisify(execFile);

let rootDir: string;

async function sh(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await run('git', args, { cwd, maxBuffer: 4 * 1024 * 1024 });
  return stdout;
}

/** fixture：bare origin + clone 工作区 + 初始提交（与 rollback.test.ts 同构） */
async function mkRepo(): Promise<string> {
  const dir = mkdtempSync(join(rootDir, 'repo-'));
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
  return work;
}

/** cli.ts 接线镜像状态（活动 Map 家族 + 捕获/清理/日志；forceRollbackScope = 中断时刻冻结的范围） */
interface Wiring {
  activeWorkdirs: Map<string, string>;
  activeBaselines: Map<string, string | null>;
  activeBaselineCommits: Map<string, string | null>;
  runningExecutions: Set<string>;
  questionTasks: Set<string>;
  contexts: Map<string, { workdir: string; baselineTree: string | null; baselineCommit: string | null }>;
  purged: string[];
  logs: string[];
  forceRollbackScope: string[] | null;
}

const liveTaskIds = (w: Wiring): string[] => [...new Set([...w.runningExecutions, ...w.questionTasks])].filter((k) => !k.startsWith('chat-'));

const captureInterrupted = (w: Wiring, taskId: string): void => {
  const workdir = w.activeWorkdirs.get(taskId);
  if (workdir === undefined) return;
  w.contexts.set(taskId, { workdir, baselineTree: w.activeBaselines.get(taskId) ?? null, baselineCommit: w.activeBaselineCommits.get(taskId) ?? null });
};

const purgeActiveState = (w: Wiring, taskId: string): void => {
  w.activeWorkdirs.delete(taskId);
  w.activeBaselines.delete(taskId);
  w.activeBaselineCommits.delete(taskId);
  w.questionTasks.delete(taskId);
  w.purged.push(taskId);
};

const rollbackFromContext = async (w: Wiring, taskId: string): Promise<InterruptedRollbackResult> => {
  const ctx = w.contexts.get(taskId);
  w.contexts.delete(taskId);
  if (!ctx) return { taskId, ok: true, summary: '无回滚上下文（跳过）' };
  const res = await rollbackTaskChanges({ workdir: ctx.workdir, baselineTree: ctx.baselineTree, baselineCommit: ctx.baselineCommit });
  w.logs.push(`rollback ${taskId} [${res.skipped !== undefined ? 'rollback_skipped' : res.ok ? 'rollback_done' : 'rollback_failed'}]: ${res.summary}`);
  return { taskId, ok: res.ok, summary: res.summary };
};

/** cli.ts interruptAll/rollbackInterrupted 闭包镜像（范围裁定经 resolveForceScope 单一事实源） */
function mkWiring(): { w: Wiring; interruptAll: (tasks?: string[]) => void; rollbackInterrupted: (tasks?: string[]) => Promise<InterruptedRollbackResult[]> } {
  const w: Wiring = {
    activeWorkdirs: new Map(),
    activeBaselines: new Map(),
    activeBaselineCommits: new Map(),
    runningExecutions: new Set(),
    questionTasks: new Set(),
    contexts: new Map(),
    purged: [],
    logs: [],
    forceRollbackScope: null,
  };
  const interruptAll = (tasks?: string[]): void => {
    const res = resolveForceScope(tasks, liveTaskIds(w), w.activeWorkdirs.keys());
    w.forceRollbackScope = res.scope;
    if (res.source === 'live-fallback') {
      w.logs.push(`force frame carries no task scope; rollback scope = live executions/questions [${res.scope.join(', ') || 'none'}]`);
      if (res.stale.length > 0) {
        w.logs.push(`stale persisted active state (hub-unknown orphan; pruned, NOT rolled back): ${res.stale.join(', ')}`);
        for (const taskId of res.stale) purgeActiveState(w, taskId);
      }
    }
    for (const taskId of res.scope) captureInterrupted(w, taskId);
    // 模拟 executor abort 退出（cli：runTask finally 摘 runningExecutions——drain 等待随之放行）
    for (const key of w.runningExecutions) w.runningExecutions.delete(key);
  };
  const rollbackInterrupted = async (tasks?: string[]): Promise<InterruptedRollbackResult[]> => {
    const scope = tasks && tasks.length > 0 ? tasks : (w.forceRollbackScope ?? []);
    w.forceRollbackScope = null;
    const out: InterruptedRollbackResult[] = [];
    for (const taskId of scope) {
      if (!w.contexts.has(taskId)) captureInterrupted(w, taskId);
      if (w.contexts.has(taskId)) {
        out.push(await rollbackFromContext(w, taskId));
        purgeActiveState(w, taskId);
      } else {
        out.push({ taskId, ok: false, summary: `任务 ${taskId} 无回滚上下文（执行器已退出且状态已清理），回滚失败` });
      }
    }
    return out;
  };
  return { w, interruptAll, rollbackInterrupted };
}

/** 任务条目登记（活动状态 = 工作区 + 基线树 + 基线提交同刻捕获，与 cli assign 路径同构） */
async function registerTask(w: Wiring, taskId: string, workdir: string, uncommitted: string): Promise<void> {
  w.activeWorkdirs.set(taskId, workdir);
  w.activeBaselines.set(taskId, await captureBaseline(workdir));
  w.activeBaselineCommits.set(taskId, await captureBaselineCommit(workdir));
  writeFileSync(join(workdir, uncommitted), 'task work in progress\n');
}

function mkChannel(w: Wiring, interruptAll: (tasks?: string[]) => void, rollbackInterrupted: (tasks?: string[]) => Promise<InterruptedRollbackResult[]>, logs: string[], frames: Array<Record<string, unknown>>, confDir?: string): UpgradeChannel {
  const deps: PushUpgradeDeps = {
    httpBase: 'http://hub.test:8082',
    agentToken: 'tr_testtoken',
    npmRoot: join(rootDir, 'npm-unused'), // 不存在 → readInstalledVersion=undefined（版本不可解析路径）
    confDir: confDir ?? mkdtempSync(join(rootDir, 'conf-')), // 每测试独立 conf（pending 文件互不串扰）
    send: (f) => frames.push(f),
    log: (m) => logs.push(m),
    isBusy: () => w.runningExecutions.size > 0,
    busyRunning: () => [...w.runningExecutions].filter((k) => !k.startsWith('chat-')),
    busyChatCount: () => [...w.runningExecutions].filter((k) => k.startsWith('chat-')).length,
    interruptAll,
    rollbackInterrupted,
    // 升级执行阶段不在本测试范围（upgrade-push.test.ts 覆盖）：download 503 → failed{download} 收尾
    fetchImpl: (async () => new Response(null, { status: 503 })) as unknown as typeof fetch,
    pollIntervalMs: 1,
  };
  return new UpgradeChannel(deps);
}

beforeAll(() => {
  rootDir = mkdtempSync(join(tmpdir(), 'tr-force-scope-'));
});
afterAll(() => {
  rmSync(rootDir, { recursive: true, force: true });
});

describe('孤儿执行态事故回归（force 帧 tasks=[] × active-tasks.json 残留）', () => {
  it('孤儿条目（有效基线！）绝不回滚 + 就地清理；真活动在跑任务照常回滚；日志附 id 与来源', async () => {
    // Arrange：staleRepo = 事故孤儿 T-49（hub 侧早已终止）——刻意携带**有效基线**（比事故现场
    // 更严格：事故时基线缺失才侥幸跳过）；liveRepo = 真活动在跑任务 T-77
    const staleWork = await mkRepo();
    const liveWork = await mkRepo();
    const { w, interruptAll, rollbackInterrupted } = mkWiring();
    await registerTask(w, 'T-49', staleWork, 'orphan-work.txt'); // 持久化残留（不在活动申报源）
    await registerTask(w, 'T-77', liveWork, 'live-work.txt');
    w.runningExecutions.add('T-77'); // 真在跑（drain 门禁/申报源成员）

    const logs: string[] = [];
    const frames: Array<Record<string, unknown>> = [];
    const channel = mkChannel(w, interruptAll, rollbackInterrupted, logs, frames);
    // Act：force 帧 tasks=[]（hub 零取消——事故现场精确输入；空数组不落 pending → undefined 透传）
    await channel.onUpgradeFrame({ version: '9.9.9', src: '/install/agent-src.tgz', sha256: 'ab'.repeat(32), force: true, tasks: [] });

    // Assert①：孤儿不回滚——工作区更改原封未动（即便基线有效，旧代码会 reset/restore 掉它）
    expect(existsSync(join(staleWork, 'orphan-work.txt'))).toBe(true);
    expect(existsSync(join(staleWork, 'a.txt'))).toBe(true);
    // Assert②：真在跑任务照常回滚（真 git 效果：未提交更改恢复至基线）
    expect(existsSync(join(liveWork, 'live-work.txt'))).toBe(false);
    // Assert③：清理——孤儿与已回滚任务的活动状态均就地清除（防下次强制升级重复回滚/陈旧接续 run）
    expect(w.purged.sort()).toEqual(['T-49', 'T-77']);
    expect(w.activeWorkdirs.has('T-49')).toBe(false);
    expect(w.activeWorkdirs.has('T-77')).toBe(false);
    // Assert④：可观测性——孤儿清理留痕（接线层日志，附 id；cli.ts 同构 console.error）
    // + 通道级回滚日志附 id/逐项结果/范围来源
    const staleLog = w.logs.find((l) => l.includes('stale persisted active state'));
    expect(staleLog).toContain('T-49');
    expect(staleLog).toContain('NOT rolled back');
    const rbLog = logs.find((l) => l.includes('rolled back'));
    expect(rbLog).toContain('scope=live-fallback');
    expect(rbLog).toContain('T-77 →');
  });

  it('帧显式 tasks（hub 真取消了任务）→ 精确制回滚该任务并清理；范围外持久化条目不扫（explicit 模式不清孤儿）', async () => {
    const work = await mkRepo();
    const otherWork = await mkRepo();
    const { w, interruptAll, rollbackInterrupted } = mkWiring();
    await registerTask(w, 'T-49', work, 'cancelled-work.txt'); // hub 取消的 waiting_confirm 任务（持久化状态在）
    await registerTask(w, 'T-99', otherWork, 'other-work.txt'); // 范围外条目（explicit 模式不扫不滚）

    const logs: string[] = [];
    const frames: Array<Record<string, unknown>> = [];
    const channel = mkChannel(w, interruptAll, rollbackInterrupted, logs, frames);
    await channel.onUpgradeFrame({ version: '9.9.9', src: '/install/agent-src.tgz', sha256: 'ab'.repeat(32), force: true, tasks: ['T-49'] });

    expect(existsSync(join(work, 'cancelled-work.txt'))).toBe(false); // 帧内任务真回滚
    expect(existsSync(join(otherWork, 'other-work.txt'))).toBe(true); // 范围外不动
    expect(w.purged).toEqual(['T-49']); // 仅被回滚任务清理（explicit 模式无孤儿扫描）
    const rbLog = logs.find((l) => l.includes('rolled back'));
    expect(rbLog).toContain('scope=frame-tasks');
    expect(rbLog).toContain('T-49 →');
  });

  it('重启后 force 残留（活动源天然为空 + 持久化残留）→ 零回滚对象，残留只清理不回滚（旧代码会误滚）', async () => {
    const staleWork = await mkRepo();
    const { w, interruptAll, rollbackInterrupted } = mkWiring();
    await registerTask(w, 'T-49', staleWork, 'orphan-work.txt'); // 新进程加载的持久化残留（无任何活动在跑）

    const logs: string[] = [];
    const frames: Array<Record<string, unknown>> = [];
    const confDir = mkdtempSync(join(rootDir, 'conf-'));
    // 模拟：上一进程受理 force 并落盘后重启（pending-upgrade.json 残留）
    new PendingUpgradeStore(join(confDir, 'pending-upgrade.json')).save({
      version: '9.9.9',
      src: '/install/agent-src.tgz',
      sha256: 'ab'.repeat(32),
      force: true,
      accepted_at: new Date().toISOString(),
    });
    const channel = mkChannel(w, interruptAll, rollbackInterrupted, logs, frames, confDir);
    await channel.resumeOnStartup(); // npmRoot 不存在 → 版本不可解析 → 继续升级路径（force 闭环）

    expect(existsSync(join(staleWork, 'orphan-work.txt'))).toBe(true); // 残留不回滚
    expect(w.purged).toEqual(['T-49']);
    expect(logs.some((l) => l.includes('no task(s) to roll back'))).toBe(true); // 如实零（不再歧义计数）
  });
});