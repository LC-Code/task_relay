/**
 * 推送升级通道（docs/agent-upgrade.md §6/§8/§10 入口 B）测试：
 * 帧编排（accepted/deferred/done/failed）、drain 门禁（等待在跑工作）、强制升级闭环
 * （中断→回滚→回滚失败中止）、sha256 校验、pending-upgrade.json 持久化与启动重载幂等守卫、
 * 升级核心真实换包（fixture 树：lockfile 无变跳过 npm ci）。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PendingUpgradeStore, UpgradeChannel, type InterruptedRollbackResult, type PushUpgradeDeps } from '../src/upgrade-push.js';
import type { SpawnLike } from '../src/upgrade.js';

let rootDir: string;
const TgzBytes = Buffer.from('fake-tarball-bytes');
const TgzSha = createHash('sha256').update(TgzBytes).digest('hex');

/** fixture 安装树：npmRoot（旧版 0.3.0）+ stagedRoot（新版 0.4.0）；lockfile 相同 → 核心跳过 npm ci */
function mkTrees(): { npmRoot: string; stagedRoot: string } {
  const npmRoot = mkdtempSync(join(rootDir, 'npm-'));
  const stagedRoot = mkdtempSync(join(rootDir, 'staged-'));
  for (const root of [npmRoot, stagedRoot]) {
    writeFileSync(join(root, 'package.json'), '{"name":"taskrelay","private":true}\n');
    writeFileSync(join(root, 'package-lock.json'), '{"lockfileVersion":3,"same":true}\n');
    for (const pkg of ['agent', 'shared']) {
      mkdirSync(join(root, 'packages', pkg), { recursive: true });
      writeFileSync(join(root, 'packages', pkg, 'package.json'), `{"name":"@taskrelay/${pkg}","version":"0.3.0"}\n`);
    }
  }
  // 旧版 dist（npmRoot）与新版 dist（stagedRoot，含 version.json）
  mkdirSync(join(npmRoot, 'packages', 'agent', 'dist'), { recursive: true });
  writeFileSync(join(npmRoot, 'packages', 'agent', 'dist', 'old-code.js'), '// old\n');
  writeFileSync(join(npmRoot, 'packages', 'agent', 'version.json'), '{"version":"0.3.0"}\n');
  // T-96 deps 标记：lockfile 相同 + 标记一致 → 核心跳过 npm ci（否则 fixture 树会触发真实 npm ci）
  const markerDir = join(npmRoot, 'node_modules');
  mkdirSync(markerDir, { recursive: true });
  writeFileSync(
    join(markerDir, '.taskrelay-deps-lock'),
    `${createHash('sha256').update('{"lockfileVersion":3,"same":true}\n').digest('hex')}\n`,
  );
  mkdirSync(join(stagedRoot, 'packages', 'agent', 'dist'), { recursive: true });
  writeFileSync(join(stagedRoot, 'packages', 'agent', 'dist', 'new-code.js'), '// new\n');
  writeFileSync(join(stagedRoot, 'packages', 'agent', 'dist', 'version.json'), '{"version":"0.4.0","sha":"deadbeef"}\n');
  mkdirSync(join(stagedRoot, 'packages', 'shared', 'dist'), { recursive: true });
  writeFileSync(join(stagedRoot, 'packages', 'shared', 'dist', 'index.js'), '// shared new\n');
  return { npmRoot, stagedRoot };
}

interface FrameRec {
  type: string;
  [k: string]: unknown;
}

interface Harness {
  channel: UpgradeChannel;
  frames: FrameRec[];
  logs: string[];
  busy: { value: boolean; running: string[]; chat: number };
  interruptAll: (tasks?: string[]) => void;
  rollbackInterrupted: (tasks?: string[]) => Promise<InterruptedRollbackResult[]>;
  /** 强制升级回滚范围传递记录（§8 精确制：interruptAll/rollbackInterrupted 收到的 tasks 参数） */
  scoped: { interrupt: (string[] | undefined)[]; rollback: (string[] | undefined)[] };
  restarts: { count: number };
  deps: PushUpgradeDeps;
  confDir: string;
  npmRoot: string;
  stagedRoot: string;
}

function mkHarness(opts: { fetchStatus?: number; badSha?: boolean; restartOk?: boolean; rollbackOk?: boolean; rollbackEmpty?: boolean } = {}): Harness {
  const { npmRoot, stagedRoot } = mkTrees();
  const confDir = mkdtempSync(join(rootDir, 'conf-'));
  const frames: FrameRec[] = [];
  const logs: string[] = [];
  const busy = { value: false, running: [] as string[], chat: 0 };
  let interrupted = 0;
  const scoped = { interrupt: [] as (string[] | undefined)[], rollback: [] as (string[] | undefined)[] };
  const restarts = (() => {
    let count = 0;
    return { get count() { return count; }, bump: () => (count += 1) };
  })();
  const deps: PushUpgradeDeps = {
    httpBase: 'http://hub.test:8082',
    agentToken: 'tr_testtoken',
    npmRoot,
    confDir,
    send: (f) => frames.push(f as FrameRec),
    log: (m) => logs.push(m),
    isBusy: () => busy.value,
    busyRunning: () => busy.running,
    busyChatCount: () => busy.chat,
    interruptAll: (tasks?: string[]) => {
      interrupted += 1;
      scoped.interrupt.push(tasks);
      busy.value = false; // 模拟中断后 executor 退出
    },
    rollbackInterrupted: async (tasks?: string[]) => {
      scoped.rollback.push(tasks);
      if (interrupted === 0 || opts.rollbackEmpty) return [];
      return [{ taskId: 'T-1', ok: opts.rollbackOk !== false, summary: opts.rollbackOk === false ? '回滚失败：冲突' : '已回滚' }];
    },
    fetchImpl: (async () => new Response(opts.badSha ? Buffer.from('tampered') : TgzBytes, { status: opts.fetchStatus ?? 200 })) as unknown as typeof fetch,
    extractImpl: (_tgz, stagingDir) => {
      cpSync(join(stagedRoot, 'packages'), join(stagingDir, 'packages'), { recursive: true });
      cpSync(join(stagedRoot, 'package.json'), join(stagingDir, 'package.json'));
      cpSync(join(stagedRoot, 'package-lock.json'), join(stagingDir, 'package-lock.json'));
      return true;
    },
    restartImpl: () => {
      restarts.bump();
      return opts.restartOk === false ? { restarted: false, hint: 'systemd 重启失败' } : { restarted: true };
    },
    pollIntervalMs: 1,
  };
  return { channel: new UpgradeChannel(deps), frames, logs, busy, interruptAll: deps.interruptAll, rollbackInterrupted: deps.rollbackInterrupted, scoped, restarts, deps, confDir, npmRoot, stagedRoot };
}

const frameTypes = (frames: FrameRec[]): string[] => frames.map((f) => f.type);

beforeAll(() => {
  rootDir = mkdtempSync(join(tmpdir(), 'tr-upush-'));
});
afterAll(() => {
  rmSync(rootDir, { recursive: true, force: true });
});

describe('PendingUpgradeStore（pending-upgrade.json 持久化，§10）', () => {
  it('save/load 往返；缺失=空；损坏=error 不抛', () => {
    const dir = mkdtempSync(join(rootDir, 'store-'));
    const store = new PendingUpgradeStore(join(dir, 'pending-upgrade.json'));
    expect(store.load().pending).toBeNull();
    const p = { version: '0.4.0', src: '/install/agent-src.tgz', sha256: TgzSha, force: true, accepted_at: '2026-12-22T00:00:00.000Z' };
    store.save(p);
    expect(store.load().pending).toEqual(p);
    store.clear();
    expect(store.load().pending).toBeNull();
    writeFileSync(join(dir, 'pending-upgrade.json'), '{not json');
    const bad = store.load();
    expect(bad.pending).toBeNull();
    expect(bad.error).toBeTruthy();
    writeFileSync(join(dir, 'pending-upgrade.json'), JSON.stringify({ version: 'x' }));
    expect(store.load().error).toBe('malformed');
  });
});

describe('普通推送升级（§6/§10）', () => {
  it('空闲即升级：accepted → 下载+校验+换包 → done → 重启；旧 dist 保留 dist.old', async () => {
    const h = mkHarness();
    await h.channel.onUpgradeFrame({ version: '0.4.0+deadbeef', src: '/install/agent-src.tgz', sha256: TgzSha });

    expect(frameTypes(h.frames)).toEqual(['upgrade_accepted', 'upgrade_done']);
    expect(h.frames[1]).toMatchObject({ type: 'upgrade_done', version: '0.4.0+deadbeef' });
    expect(h.restarts.count).toBe(1);
    // 换包真实发生：新 dist 就位（version.json 0.4.0），旧 dist 保留 dist.old（§11 回滚地基）
    expect(readFileSync(join(h.npmRoot, 'packages', 'agent', 'dist', 'version.json'), 'utf8')).toContain('0.4.0');
    expect(existsSync(join(h.npmRoot, 'packages', 'agent', 'dist', 'new-code.js'))).toBe(true);
    expect(existsSync(join(h.npmRoot, 'packages', 'agent', 'dist.old', 'old-code.js'))).toBe(true);
    expect(h.channel.isDraining()).toBe(false);
    expect(h.channel.current()).toBeNull();
    // pending 文件已清（重启后无残留）
    expect(new PendingUpgradeStore(join(h.confDir, 'pending-upgrade.json')).load().pending).toBeNull();
  });

  it('busy → deferred（running/chat 清单）→ 等待退出 → 升级', async () => {
    const h = mkHarness();
    h.busy.value = true;
    h.busy.running = ['T-7'];
    h.busy.chat = 2;
    const promise = h.channel.onUpgradeFrame({ version: '0.4.0', src: '/install/agent-src.tgz', sha256: TgzSha });
    expect(h.channel.isDraining()).toBe(true);
    // drain 中：deferred 已发、升级未执行
    await new Promise((r) => setTimeout(r, 5));
    expect(frameTypes(h.frames)).toEqual(['upgrade_accepted', 'upgrade_deferred']);
    expect(h.frames[1]).toMatchObject({ type: 'upgrade_deferred', running: ['T-7'], chat: 2 });
    // 在跑工作退出 → drain 完成 → 升级
    h.busy.value = false;
    await promise;
    expect(frameTypes(h.frames)).toContain('upgrade_done');
    expect(h.restarts.count).toBe(1);
    // 验收①：done 路径 pending 必清（内存 + 盘上文件；drain→done 后无残留）
    expect(h.channel.current()).toBeNull();
    expect(h.channel.isDraining()).toBe(false);
    expect(new PendingUpgradeStore(join(h.confDir, 'pending-upgrade.json')).load().pending).toBeNull();
  });

  it('下载 HTTP 失败 → failed{download}；pending 保留（重启自愈重试）', async () => {
    const h = mkHarness({ fetchStatus: 503 });
    await h.channel.onUpgradeFrame({ version: '0.4.0', src: '/install/agent-src.tgz', sha256: TgzSha });
    expect(h.frames.at(-1)).toMatchObject({ type: 'upgrade_failed', stage: 'download' });
    expect(h.channel.isDraining()).toBe(false);
    expect(new PendingUpgradeStore(join(h.confDir, 'pending-upgrade.json')).load().pending?.version).toBe('0.4.0');
  });

  it('sha256 校验失败（§6 安全）→ failed{verify}；不换包', async () => {
    const h = mkHarness({ badSha: true });
    await h.channel.onUpgradeFrame({ version: '0.4.0', src: '/install/agent-src.tgz', sha256: TgzSha });
    expect(h.frames.at(-1)).toMatchObject({ type: 'upgrade_failed', stage: 'verify' });
    // 旧 dist 原封未动（未发生 swap：old-code.js 仍在 dist，无 dist.old）
    expect(existsSync(join(h.npmRoot, 'packages', 'agent', 'dist', 'old-code.js'))).toBe(true);
    expect(existsSync(join(h.npmRoot, 'packages', 'agent', 'dist.old'))).toBe(false);
    expect(h.restarts.count).toBe(0);
  });

  it('重启失败 → done 已发 + failed{restart}；pending 清除（文件已换，人工重启生效）', async () => {
    const h = mkHarness({ restartOk: false });
    await h.channel.onUpgradeFrame({ version: '0.4.0', src: '/install/agent-src.tgz', sha256: TgzSha });
    expect(frameTypes(h.frames)).toEqual(['upgrade_accepted', 'upgrade_done', 'upgrade_failed']);
    expect(h.frames[2]).toMatchObject({ type: 'upgrade_failed', stage: 'restart' });
    expect(new PendingUpgradeStore(join(h.confDir, 'pending-upgrade.json')).load().pending).toBeNull();
  });

  it('重复推送（非 force）忽略；force 帧接管 drain 等待', async () => {
    const h = mkHarness();
    h.busy.value = true;
    const first = h.channel.onUpgradeFrame({ version: '0.4.0', src: '/install/agent-src.tgz', sha256: TgzSha });
    await h.channel.onUpgradeFrame({ version: '0.4.0', src: '/install/agent-src.tgz', sha256: TgzSha }); // 重复 → 忽略
    expect(h.channel.current()?.version).toBe('0.4.0');
    h.busy.value = false;
    await first;
    // force 接管：drain 等待中的普通推送被 force 帧取代（管理员决断优先于等待）
    const h2 = mkHarness();
    h2.busy.value = true;
    const p1 = h2.channel.onUpgradeFrame({ version: '0.4.0', src: '/install/agent-src.tgz', sha256: TgzSha });
    const p2 = h2.channel.onUpgradeFrame({ version: '0.5.0', src: '/install/agent-src.tgz', sha256: TgzSha, force: true });
    expect(h2.channel.current()?.version).toBe('0.5.0');
    expect(h2.channel.current()?.force).toBe(true);
    await Promise.all([p1, p2]);
    // p1 被接管后静默退出（无二次执行）；p2 走 force 闭环（中断→回滚→升级）
    expect(frameTypes(h2.frames).filter((t) => t === 'upgrade_done')).toHaveLength(1);
    expect(h2.restarts.count).toBe(1);
  });
});

describe('强制升级闭环（§8）', () => {
  it('中断 → 回滚成功 → 换包升级；回滚先于下载', async () => {
    const h = mkHarness();
    h.busy.value = true;
    h.busy.running = ['T-9'];
    await h.channel.onUpgradeFrame({ version: '0.4.0', src: '/install/agent-src.tgz', sha256: TgzSha, force: true });
    // force：不发 deferred（不等在跑工作——中断它们）
    expect(frameTypes(h.frames)).toEqual(['upgrade_accepted', 'upgrade_done']);
    expect(h.restarts.count).toBe(1);
  });

  it('回滚范围精确制：帧 tasks 透传 interruptAll/rollbackInterrupted（§8 不误滚无关任务）', async () => {
    const h = mkHarness();
    await h.channel.onUpgradeFrame({ version: '0.4.0', src: '/install/agent-src.tgz', sha256: TgzSha, force: true, tasks: ['T-9', 'T-8'] });
    expect(h.scoped.interrupt).toEqual([['T-9', 'T-8']]);
    expect(h.scoped.rollback).toEqual([['T-9', 'T-8']]);
    // 非 force 帧不进入回滚闭环（tasks 缺省亦不传范围）
    const h2 = mkHarness();
    await h2.channel.onUpgradeFrame({ version: '0.4.0', src: '/install/agent-src.tgz', sha256: TgzSha });
    expect(h2.scoped.interrupt).toEqual([]);
  });

  it('帧 tasks 空数组 → 不持久化、undefined 透传（hub 零取消 → 兜底范围裁定归 agent 侧 force-scope）', async () => {
    const h = mkHarness();
    await h.channel.onUpgradeFrame({ version: '0.4.0', src: '/install/agent-src.tgz', sha256: TgzSha, force: true, tasks: [] });
    expect(h.scoped.interrupt).toEqual([undefined]);
    expect(h.scoped.rollback).toEqual([undefined]);
    expect(h.restarts.count).toBe(1); // 零回滚对象不拦升级
  });

  it('回滚日志可观测性：附任务 id、逐项结果与范围来源（2026-12-26 孤儿事故——旧版仅计数无法定位）', async () => {
    const h = mkHarness();
    await h.channel.onUpgradeFrame({ version: '0.4.0', src: '/install/agent-src.tgz', sha256: TgzSha, force: true });
    const log = h.logs.find((l) => l.includes('rolled back'));
    expect(log).toContain('T-1');
    expect(log).toContain('已回滚');
    expect(log).toContain('scope=live-fallback');
  });

  it('零回滚对象 → 「no task(s) to roll back」附范围来源（如实零，不再歧义计数）', async () => {
    const h = mkHarness({ rollbackEmpty: true });
    await h.channel.onUpgradeFrame({ version: '0.4.0', src: '/install/agent-src.tgz', sha256: TgzSha, force: true });
    expect(h.logs.some((l) => l.includes('no task(s) to roll back') && l.includes('scope=live-fallback'))).toBe(true);
  });

  it('回滚失败 → 中止升级 failed{rollback}；不换包不重启；pending 清除；旧代码继续运行', async () => {
    const h = mkHarness({ rollbackOk: false });
    await h.channel.onUpgradeFrame({ version: '0.4.0', src: '/install/agent-src.tgz', sha256: TgzSha, force: true });
    expect(frameTypes(h.frames)).toEqual(['upgrade_accepted', 'upgrade_failed']);
    expect(h.frames[1]).toMatchObject({ type: 'upgrade_failed', stage: 'rollback' });
    expect(h.restarts.count).toBe(0);
    expect(existsSync(join(h.npmRoot, 'packages', 'agent', 'dist', 'old-code.js'))).toBe(true); // 未换包
    expect(new PendingUpgradeStore(join(h.confDir, 'pending-upgrade.json')).load().pending).toBeNull();
    expect(h.channel.isDraining()).toBe(false);
  });
});

describe('启动重载（§10 deferred 持久化）', () => {
  it('重启后继续升级：pending 文件在 → accepted → 执行 → done', async () => {
    const h = mkHarness();
    // 模拟：上一进程受理并落盘后崩溃
    new PendingUpgradeStore(join(h.confDir, 'pending-upgrade.json')).save({
      version: '0.4.0',
      src: '/install/agent-src.tgz',
      sha256: TgzSha,
      accepted_at: '2026-12-22T00:00:00.000Z',
    });
    const h2 = mkHarnessWithStore(h.confDir);
    await h2.channel.resumeOnStartup();
    expect(frameTypes(h2.frames)).toEqual(['upgrade_accepted', 'upgrade_done']);
    // 验收①：启动续跑→done 同样必清 pending（内存 + 盘）
    expect(h2.channel.current()).toBeNull();
    expect(new PendingUpgradeStore(join(h2.confDir, 'pending-upgrade.json')).load().pending).toBeNull();
  });

  it('幂等守卫：已换入版本 >= 目标（升级成功后崩溃残留）→ 清盘即毕，不再升级', async () => {
    const h = mkHarness();
    // 先完成一次升级（npmRoot 换入 0.4.0）
    await h.channel.onUpgradeFrame({ version: '0.4.0', src: '/install/agent-src.tgz', sha256: TgzSha });
    // 手动放回 pending 文件（模拟清盘前崩溃的残留）
    new PendingUpgradeStore(join(h.confDir, 'pending-upgrade.json')).save({
      version: '0.4.0',
      src: '/install/agent-src.tgz',
      sha256: TgzSha,
      accepted_at: '2026-12-22T00:00:00.000Z',
    });
    const h2 = mkHarnessWithNpmRoot(h.npmRoot, h.confDir);
    await h2.channel.resumeOnStartup();
    expect(frameTypes(h2.frames)).toEqual([]); // 无帧（hello 报最新已自校准 hub 状态）
    expect(h2.restarts.count).toBe(0);
    expect(new PendingUpgradeStore(join(h.confDir, 'pending-upgrade.json')).load().pending).toBeNull();
  });

  it('幂等守卫细化（根治③）：同版但 deps 标记缺失（换包成功、deps 失败）→ 不清盘，以盘上新代码重跑（重试收敛）', async () => {
    const h = mkHarness();
    // 2026-12-26 事故现场：dist 已换入（version.json 报 0.4.0）但 deps 阶段失败（标记缺失），pending 保留
    writeFileSync(join(h.npmRoot, 'packages', 'agent', 'dist', 'version.json'), '{"version":"0.4.0","sha":"deadbeef"}\n');
    rmSync(join(h.npmRoot, 'node_modules', '.taskrelay-deps-lock'), { force: true });
    new PendingUpgradeStore(join(h.confDir, 'pending-upgrade.json')).save({
      version: '0.4.0',
      src: '/install/agent-src.tgz',
      sha256: TgzSha,
      accepted_at: '2026-12-26T00:00:00.000Z',
    });
    // 旧守卫会误判「已应用」清盘；细化后：标记不一致 → 重跑（新代码执行 deps，含 --ignore-scripts 降级）
    const failingSpawn: SpawnLike = () => ({ status: 1, stderr: 'npm error（模拟 deps 阶段失败）' });
    const h2 = mkHarnessWithNpmRoot(h.npmRoot, h.confDir, { spawnImpl: failingSpawn });
    await h2.channel.resumeOnStartup();
    expect(frameTypes(h2.frames)).toEqual(['upgrade_accepted', 'upgrade_failed']);
    expect(h2.frames[1]).toMatchObject({ type: 'upgrade_failed', stage: 'deps' });
    expect(h2.restarts.count).toBe(0); // deps 未成不重启（旧代码/新代码都不带病上线）
    // pending 保留：重启自愈（下次启动再重跑）或 force 帧接管——收敛路径不断
    expect(new PendingUpgradeStore(join(h.confDir, 'pending-upgrade.json')).load().pending?.version).toBe('0.4.0');
  });

  it('幂等守卫：已装版本 > 目标（本地开发 ahead 构建）→ 防降级清盘即毕（原语义不变）', async () => {
    const h = mkHarness();
    writeFileSync(join(h.npmRoot, 'packages', 'agent', 'dist', 'version.json'), '{"version":"0.5.0","sha":"local01"}\n');
    new PendingUpgradeStore(join(h.confDir, 'pending-upgrade.json')).save({
      version: '0.4.0',
      src: '/install/agent-src.tgz',
      sha256: TgzSha,
      accepted_at: '2026-12-26T00:00:00.000Z',
    });
    const h2 = mkHarnessWithNpmRoot(h.npmRoot, h.confDir);
    await h2.channel.resumeOnStartup();
    expect(frameTypes(h2.frames)).toEqual([]); // ahead 不降级重跑
    expect(h2.restarts.count).toBe(0);
    expect(new PendingUpgradeStore(join(h.confDir, 'pending-upgrade.json')).load().pending).toBeNull();
  });
});

describe('pending 残留死锁修复（2026-12-26 事故：残留 pending 拦下新版推送 ↔ hub pushed 短路互等）', () => {
  it('残留 pending（0.3.11）+ 推更新版本（0.3.12）→ 接管替换并升级，不再忽略（事故现场重现）', async () => {
    const h = mkHarness();
    // 模拟残留：上一进程受理落盘后升级未完成（drain 中崩溃 / 带外人工升级）→ pending 文件滞留
    new PendingUpgradeStore(join(h.confDir, 'pending-upgrade.json')).save({
      version: '0.3.11+92580ba',
      src: '/install/agent-src.tgz',
      sha256: TgzSha,
      accepted_at: '2026-12-25T00:00:00.000Z',
    });
    const h2 = mkHarnessWithStore(h.confDir); // 新进程：构造器加载残留 pending
    expect(h2.channel.current()?.version).toBe('0.3.11+92580ba');
    await h2.channel.onUpgradeFrame({ version: '0.3.12+7911c83', src: '/install/agent-src.tgz', sha256: TgzSha });
    // 更新版本不再被忽略：受理 → done → 重启一次；pending 内存+盘全清
    expect(frameTypes(h2.frames)).toEqual(['upgrade_accepted', 'upgrade_done']);
    expect(h2.frames[0]).toMatchObject({ type: 'upgrade_accepted', version: '0.3.12+7911c83' });
    expect(h2.restarts.count).toBe(1);
    expect(h2.channel.current()).toBeNull();
    expect(h2.channel.isDraining()).toBe(false);
    expect(new PendingUpgradeStore(join(h2.confDir, 'pending-upgrade.json')).load().pending).toBeNull();
  });

  it('新版本帧接管旧 drain 等待：旧 run 检查点静默退出，仅新版本执行（done×1、重启×1）', async () => {
    const h = mkHarness();
    h.busy.value = true;
    const first = h.channel.onUpgradeFrame({ version: '0.3.11', src: '/install/agent-src.tgz', sha256: TgzSha });
    await new Promise((r) => setTimeout(r, 5));
    expect(frameTypes(h.frames)).toContain('upgrade_deferred'); // 旧 run 在 drain 等待
    const second = h.channel.onUpgradeFrame({ version: '0.3.12', src: '/install/agent-src.tgz', sha256: TgzSha });
    expect(h.channel.current()?.version).toBe('0.3.12'); // 替换立即生效（generation+1）
    h.busy.value = false;
    await Promise.all([first, second]);
    const done = h.frames.filter((f) => f.type === 'upgrade_done');
    expect(done).toHaveLength(1); // 旧 run 不二次执行（无双换包）
    expect(h.restarts.count).toBe(1);
    expect(h.frames.filter((f) => f.type === 'upgrade_accepted').at(-1)).toMatchObject({ version: '0.3.12' });
    expect(h.channel.current()).toBeNull();
  });

  it('同版/更旧/不可解析版本帧 → 有 pending 时仍忽略（重复推送与迟帧不抖动）', async () => {
    const h = mkHarness();
    new PendingUpgradeStore(join(h.confDir, 'pending-upgrade.json')).save({
      version: '0.4.0',
      src: '/install/agent-src.tgz',
      sha256: TgzSha,
      accepted_at: '2026-12-25T00:00:00.000Z',
    });
    const h2 = mkHarnessWithStore(h.confDir);
    await h2.channel.onUpgradeFrame({ version: '0.4.0', src: '/install/agent-src.tgz', sha256: TgzSha }); // 同版 → 忽略
    await h2.channel.onUpgradeFrame({ version: '0.3.9', src: '/install/agent-src.tgz', sha256: TgzSha }); // 更旧 → 忽略
    await h2.channel.onUpgradeFrame({ version: 'garbage', src: '/install/agent-src.tgz', sha256: TgzSha }); // 不可解析 → 不妄判
    expect(frameTypes(h2.frames)).toEqual([]);
    expect(h2.restarts.count).toBe(0);
    expect(h2.channel.current()?.version).toBe('0.4.0'); // 残留 pending 保留（待 resumeOnStartup 或更新帧处置）
  });

  it('清盘失败（验收①兜底）→ 不翻已完成的升级：done 照发 + 重启照做；内存 pending 已清、日志留痕', async () => {
    const h = mkHarness();
    // 目录占据 pending 文件路径 → save 的 rename 与 clear 的 rmSync 均抛 EISDIR（持久化/清盘双失败注入）
    mkdirSync(join(h.confDir, 'pending-upgrade.json'), { recursive: true });
    const h2 = mkHarnessWithStore(h.confDir);
    await h2.channel.onUpgradeFrame({ version: '0.4.0', src: '/install/agent-src.tgz', sha256: TgzSha });
    expect(frameTypes(h2.frames)).toEqual(['upgrade_accepted', 'upgrade_done']); // 清盘失败不把完成翻成 failed
    expect(h2.restarts.count).toBe(1);
    expect(h2.channel.current()).toBeNull(); // 内存已清（本会话不再被残留拦帧）
    expect(h2.logs.some((l) => l.includes('clear failed'))).toBe(true); // 失败留痕不静默
    expect(h2.logs.some((l) => l.includes('persist failed'))).toBe(true);
  });
});

describe('resume 自检后缀误判修复 + 重试上限（2026-12-26 事故根治②③：pending 0.3.15+c19d379 vs 运行 0.3.15）', () => {
  it('验收②：installed 裸核心版本（package.json 回落 0.3.15）vs pending 0.3.15+c19d379 + deps 标记一致 → 判已应用，清盘无帧', async () => {
    const h = mkHarness();
    // 事故现场树形态：dist 无 version.json、根无 VERSION、packages/agent/package.json 裸 0.3.15
    rmSync(join(h.npmRoot, 'packages', 'agent', 'version.json'), { force: true });
    writeFileSync(join(h.npmRoot, 'packages', 'agent', 'package.json'), '{"name":"@taskrelay/agent","version":"0.3.15"}\n');
    new PendingUpgradeStore(join(h.confDir, 'pending-upgrade.json')).save({
      version: '0.3.15+c19d379',
      src: '/install/agent-src.tgz',
      sha256: TgzSha,
      accepted_at: '2026-12-26T03:42:00.000Z',
    });
    const h2 = mkHarnessWithNpmRoot(h.npmRoot, h.confDir);
    await h2.channel.resumeOnStartup();
    expect(frameTypes(h2.frames)).toEqual([]); // semver 核心相等（+sha 差异不计）+ deps fresh → already applied
    expect(h2.logs.join('\n')).toContain('already applied');
    expect(h2.restarts.count).toBe(0);
    expect(new PendingUpgradeStore(join(h.confDir, 'pending-upgrade.json')).load().pending).toBeNull();
  });

  it('验收①：VERSION 文件随安装落盘（0.3.15+c19d379）vs 同版 pending → 判已应用清盘（读取链统一）', async () => {
    const h = mkHarness();
    writeFileSync(join(h.npmRoot, 'VERSION'), '0.3.15+c19d379\n');
    new PendingUpgradeStore(join(h.confDir, 'pending-upgrade.json')).save({
      version: '0.3.15+c19d379',
      src: '/install/agent-src.tgz',
      sha256: TgzSha,
      accepted_at: '2026-12-26T03:42:00.000Z',
    });
    const h2 = mkHarnessWithNpmRoot(h.npmRoot, h.confDir);
    await h2.channel.resumeOnStartup();
    expect(frameTypes(h2.frames)).toEqual([]);
    expect(new PendingUpgradeStore(join(h.confDir, 'pending-upgrade.json')).load().pending).toBeNull();
  });

  it('验收③：连续 deps 失败达上限 → 停止重试：清 pending + 仅一帧 upgrade_failed（不再下载/换包），重启循环终止', async () => {
    const { npmRoot, stagedRoot } = mkTrees();
    const confDir = mkdtempSync(join(rootDir, 'conf-cap-'));
    const failingSpawn: SpawnLike = () => ({ status: 1, stderr: "/usr/bin/env: 'node': No such file or directory" });
    // dist 已换入 0.4.0（version.json 报新版）但 deps 标记缺失 → resume 必重跑且必败（tarball 自带 deps bug 场景）
    writeFileSync(join(npmRoot, 'packages', 'agent', 'dist', 'version.json'), '{"version":"0.4.0","sha":"deadbeef"}\n');
    rmSync(join(npmRoot, 'node_modules', '.taskrelay-deps-lock'), { force: true });
    const mk = (): Harness => mkHarnessIn(npmRoot, stagedRoot, confDir, { spawnImpl: failingSpawn });
    const store = () => new PendingUpgradeStore(join(confDir, 'pending-upgrade.json'));

    // 首帧受理 → deps 失败；失败阶段随 pending 持久化（上限帧的 stage 原料）
    const h0 = mk();
    await h0.channel.onUpgradeFrame({ version: '0.4.0', src: '/install/agent-src.tgz', sha256: TgzSha });
    expect(frameTypes(h0.frames)).toEqual(['upgrade_accepted', 'upgrade_failed']);
    expect(store().load().pending?.last_failure).toMatchObject({ stage: 'deps' });

    // 重启 ×2：持久性失败计数 1/2 < 3 → 照常重跑（自愈路径保留）
    for (let i = 0; i < 2; i += 1) {
      const hx = mk();
      await hx.channel.resumeOnStartup();
      expect(frameTypes(hx.frames)).toEqual(['upgrade_accepted', 'upgrade_failed']);
      expect(store().load().pending?.resume_attempts).toBe(i + 1);
    }

    // 重启 #3：计数 3 >= 上限 → 停止：仅一帧 failed（无 accepted = 不再下载/换包），pending 清盘
    const h3 = mk();
    await h3.channel.resumeOnStartup();
    expect(frameTypes(h3.frames)).toEqual(['upgrade_failed']);
    expect(h3.frames[0]).toMatchObject({ type: 'upgrade_failed', stage: 'deps' });
    expect(h3.logs.join('\n')).toContain('retry limit');
    expect(h3.channel.current()).toBeNull();
    expect(store().load().pending).toBeNull(); // 下次启动无残留 → 重启循环终止
  });

  it('transient 失败（download）不计入上限：陈旧计数清零、重启自愈重试原语义保留', async () => {
    const h = mkHarness({ fetchStatus: 500 });
    await h.channel.onUpgradeFrame({ version: '0.4.0', src: '/install/agent-src.tgz', sha256: TgzSha });
    expect(frameTypes(h.frames)).toEqual(['upgrade_accepted', 'upgrade_failed']);
    expect(h.frames[1]).toMatchObject({ stage: 'download' });
    // 陈旧计数 2 + 本次失败为 download（transient）→ 重启应清零计数照常重试（若误计入上限会 give up）
    new PendingUpgradeStore(join(h.confDir, 'pending-upgrade.json')).save({
      version: '0.4.0',
      src: '/install/agent-src.tgz',
      sha256: TgzSha,
      accepted_at: '2026-12-26T00:00:00.000Z',
      resume_attempts: 2,
      last_failure: { stage: 'download', error: 'tarball download failed: HTTP 500' },
    });
    const h2 = mkHarnessWithNpmRoot(h.npmRoot, h.confDir); // 本次 fetch 正常 → 应完整升级成功
    await h2.channel.resumeOnStartup();
    expect(frameTypes(h2.frames)).toEqual(['upgrade_accepted', 'upgrade_done']);
    expect(h2.restarts.count).toBe(1);
  });
});

/** 复用既有 confDir 重建 channel（模拟进程重启） */
function mkHarnessWithStore(confDir: string): Harness {
  const { npmRoot, stagedRoot } = mkTrees();
  return mkHarnessIn(npmRoot, stagedRoot, confDir);
}
function mkHarnessWithNpmRoot(npmRoot: string, confDir: string, opts: { spawnImpl?: SpawnLike } = {}): Harness {
  const { stagedRoot } = mkTrees();
  return mkHarnessIn(npmRoot, stagedRoot, confDir, opts);
}
function mkHarnessIn(npmRoot: string, stagedRoot: string, confDir: string, opts: { spawnImpl?: SpawnLike } = {}): Harness {
  const frames: FrameRec[] = [];
  const logs: string[] = [];
  let restartCount = 0;
  const deps: PushUpgradeDeps = {
    httpBase: 'http://hub.test:8082',
    agentToken: 'tr_testtoken',
    npmRoot,
    confDir,
    send: (f) => frames.push(f as FrameRec),
    log: (m) => logs.push(m),
    isBusy: () => false,
    busyRunning: () => [],
    busyChatCount: () => 0,
    interruptAll: () => undefined,
    rollbackInterrupted: async () => [],
    fetchImpl: (async () => new Response(TgzBytes, { status: 200 })) as unknown as typeof fetch,
    extractImpl: (_tgz, stagingDir) => {
      cpSync(join(stagedRoot, 'packages'), join(stagingDir, 'packages'), { recursive: true });
      cpSync(join(stagedRoot, 'package.json'), join(stagingDir, 'package.json'));
      cpSync(join(stagedRoot, 'package-lock.json'), join(stagingDir, 'package-lock.json'));
      return true;
    },
    spawnImpl: opts.spawnImpl,
    restartImpl: () => {
      restartCount += 1;
      return { restarted: true };
    },
    pollIntervalMs: 1,
  };
  return {
    channel: new UpgradeChannel(deps),
    frames,
    logs,
    busy: { value: false, running: [], chat: 0 },
    interruptAll: deps.interruptAll,
    rollbackInterrupted: deps.rollbackInterrupted,
    restarts: { get count() { return restartCount; } },
    deps,
    confDir,
    npmRoot,
    stagedRoot,
  };
}