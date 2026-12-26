import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { compareVersionCores, UPGRADE_FAILED_STAGES, type UpgradeFailedStage } from '@taskrelay/shared';
import { depsUpToDate, performUpgradeCore, readInstalledVersion, restartAgent, verifySha256, type SpawnLike } from './upgrade.js';

/**
 * 推送升级通道（docs/agent-upgrade.md §6/§8/§10 入口 B）：hub upgrade 帧 → 受理（持久化）→
 * drain 门禁（绝不打断在跑工作：等待任务/聊天轮次退出，默认无限）→ 执行升级（下载+sha256 校验+
 * 解压 staging + 升级核心换包）→ upgrade_done → 监督器重启 → 重连 hello 上报新版本。
 *
 * 强制升级（force=true，§8）：中断在跑 executor → 等待退出 → 逐任务回滚更改（§7 模块，由 cli.ts
 * 注入上下文）→ 回滚失败中止升级（upgrade_failed{stage:'rollback'}，旧代码继续运行）→ 回滚后才换包。
 *
 * deferred 持久化（pending-upgrade.json，ActiveStateStore 先例：tmp+rename 原子写 + 启动重载）——
 * drain 中 agent 收到重启信号（崩溃/重启机器/手动），deferred 不丢，重启后继续升级。
 * 升级执行核心复用 upgrade.ts（一份实现、两个入口；本模块只做通道编排）。
 */

export interface PendingUpgrade {
  /** 目标版本（hub 基线 x.y.z[+sha]） */
  version: string;
  /** tarball 路径（相对 hub HTTP 基址；hub 下发 /install/agent-src.tgz） */
  src: string;
  /** tarball sha256 校验和（hex 64） */
  sha256: string;
  /** 强制升级（§8：中断+回滚闭环） */
  force?: boolean;
  /** 强制升级被 hub 取消的任务 public_id 集（§8 回滚范围精确制；interruptAll 仅捕获这些任务的上下文） */
  tasks?: string[];
  /** 受理时间（ISO；排查用） */
  accepted_at: string;
  /** 启动 resume 连续重跑计数（根治③，2026-12-26 事故：达 MAX_RESUME_ATTEMPTS 停止并置 failed，
   *  杜绝「重启 → deps 失败 → failed 帧打回 hub 状态」无限循环；transient 失败中断计数；
   *  新帧受理 = 新记录，计数自然清零） */
  resume_attempts?: number;
  /** 最近一次失败阶段+原因（随 pending 持久化：resume 重试上限帧的 stage 如实反映最后真实失败） */
  last_failure?: { stage: UpgradeFailedStage; error: string };
}

/** resume 连续重跑上限（根治③）：持久性失败（deps/swap——包已换入，重跑必走同一路径，
 *  如 tarball 自带 deps bug）累计达此数 → 停止重试、清 pending、发一帧 upgrade_failed 置 failed。
 *  恢复路径 = 更新版本推送（计数清零）或人工干预；transient 失败（download/verify）不计入——
 *  重启自愈重试是原语义。 */
export const MAX_RESUME_ATTEMPTS = 3;

export interface PendingLoadResult {
  pending: PendingUpgrade | null;
  /** 文件损坏/不可读时携带原因（调用方记日志；不阻断启动） */
  error?: string;
}

/** pending-upgrade.json 盘上持久化（原子写 tmp+rename；0600；缺失=空；损坏=空+error） */
export class PendingUpgradeStore {
  constructor(private readonly filePath: string) {}

  load(): PendingLoadResult {
    if (!existsSync(this.filePath)) return { pending: null };
    try {
      const raw = JSON.parse(readFileSync(this.filePath, 'utf8')) as Record<string, unknown>;
      const parsed = parsePending(raw);
      return parsed ? { pending: parsed } : { pending: null, error: 'malformed' };
    } catch (err) {
      return { pending: null, error: err instanceof Error ? err.message : String(err) };
    }
  }

  save(p: PendingUpgrade): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(p), 'utf8');
    if (process.platform !== 'win32') chmodSync(tmp, 0o600);
    renameSync(tmp, this.filePath);
  }

  clear(): void {
    rmSync(this.filePath, { force: true });
  }
}

/** last_failure 盘上形状校验（stage 必属协议枚举——畸形帧宁可不上报也不发非法 stage） */
function parseLastFailure(raw: unknown): { stage: UpgradeFailedStage; error: string } | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  if (typeof o.stage !== 'string' || !(UPGRADE_FAILED_STAGES as readonly string[]).includes(o.stage)) return undefined;
  if (typeof o.error !== 'string') return undefined;
  return { stage: o.stage as UpgradeFailedStage, error: o.error };
}

/** 盘上形状校验（逐字段；不合 → null） */
function parsePending(raw: Record<string, unknown>): PendingUpgrade | null {
  if (typeof raw.version !== 'string' || !raw.version) return null;
  if (typeof raw.src !== 'string' || !raw.src) return null;
  if (typeof raw.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(raw.sha256)) return null;
  if (raw.force !== undefined && typeof raw.force !== 'boolean') return null;
  const attempts =
    typeof raw.resume_attempts === 'number' && Number.isInteger(raw.resume_attempts) && raw.resume_attempts > 0
      ? raw.resume_attempts
      : undefined;
  const lastFailure = parseLastFailure(raw.last_failure);
  return {
    version: raw.version,
    src: raw.src,
    sha256: raw.sha256,
    ...(raw.force === true ? { force: true } : {}),
    accepted_at: typeof raw.accepted_at === 'string' ? raw.accepted_at : new Date().toISOString(),
    ...(attempts !== undefined ? { resume_attempts: attempts } : {}),
    ...(lastFailure ? { last_failure: lastFailure } : {}),
  };
}

/** hub upgrade 帧载荷（shared UpgradeSchema 的 agent 侧视图） */
export interface UpgradeFramePayload {
  version: string;
  src: string;
  sha256: string;
  force?: boolean;
  tasks?: string[];
}

/** 强制升级单任务回滚结果（cli.ts 提供上下文并执行 §7 模块） */
export interface InterruptedRollbackResult {
  taskId: string;
  ok: boolean;
  summary: string;
}

export interface PushUpgradeDeps {
  /** hub HTTP 基址（与 WS 同源；tarball 下载拼接 src） */
  httpBase: string;
  /** agent token（tarball 下载鉴权，同安装通道） */
  agentToken: string;
  /** 安装树根（含 packages/；升级核心换包目标） */
  npmRoot: string;
  /** 配置目录（pending-upgrade.json 落盘处） */
  confDir: string;
  /** 帧发送（conn.send；断线期 upgrade 帧由 ws-client outbox 缓冲补传） */
  send: (frame: Record<string, unknown>) => void;
  log: (msg: string) => void;
  /** drain 门禁查询：是否有 executor（任务/聊天）在跑 */
  isBusy: () => boolean;
  /** 在跑任务 public_id 清单（upgrade_deferred.running） */
  busyRunning: () => string[];
  /** 在跑聊天轮次数（upgrade_deferred.chat） */
  busyChatCount: () => number;
  /** 强制升级：中断全部在跑 executor（cli.ts：同步捕获回滚上下文 + abort 任务/聊天控制器）。
   *  tasks = 帧携带的被取消任务集（§8 回滚范围精确制）；undefined → 捕获全部活动任务（兜底）。 */
  interruptAll: (tasks?: string[]) => void;
  /** 强制升级：对被中断任务执行回滚（§7 模块；cli.ts 注入基线上下文）；回滚失败 → 中止升级。
   *  tasks = 帧携带的被取消任务集（§8 回滚范围精确制：范围内任务无上下文 → 报失败中止升级） */
  rollbackInterrupted: (tasks?: string[]) => Promise<InterruptedRollbackResult[]>;
  /** fetch 注入（测试替身；缺省全局 fetch） */
  fetchImpl?: typeof fetch;
  /** tar 解压注入（缺省 spawnSync tar -xzf，与安装器同构） */
  extractImpl?: (tgzPath: string, stagingDir: string) => boolean;
  /** 升级核心 spawn 注入（测试替身；缺省真实 spawnSync——deps 阶段正常被标记跳过，不触发） */
  spawnImpl?: SpawnLike;
  /** 监督器重启注入（缺省 upgrade.ts restartAgent 三平台实现） */
  restartImpl?: () => { restarted: boolean; hint?: string };
  /** drain 轮询间隔 ms（缺省 1000；测试注入小值） */
  pollIntervalMs?: number;
}

const defaultExtract = (tgzPath: string, stagingDir: string): boolean =>
  spawnSync('tar', ['-xzf', tgzPath, '-C', stagingDir], { stdio: 'inherit' }).status === 0;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export class UpgradeChannel {
  private pending: PendingUpgrade | null = null;
  /** drain 门禁激活（受理→done/failed 之间）；失败中止后释放（旧代码继续接活） */
  private draining = false;
  /** 执行窗口（下载→换包→重启，秒级）：此阶段帧一律忽略（执行不可中断；force 接管仅对 drain 等待阶段） */
  private executeActive = false;
  /** 编排代际：force 帧接管 drain 等待时 +1，旧 run 在等待/回滚点检代际退出（杜绝双 run 并发换包） */
  private generation = 0;
  private readonly store: PendingUpgradeStore;

  constructor(private readonly deps: PushUpgradeDeps) {
    this.store = new PendingUpgradeStore(join(deps.confDir, 'pending-upgrade.json'));
    const { pending, error } = this.store.load();
    if (error) deps.log(`pending-upgrade.json unreadable (${error}); ignoring`);
    if (pending) {
      this.pending = pending;
      deps.log(`pending upgrade found: ${pending.version}${pending.force ? ' (force)' : ''}`);
    }
  }

  /** drain 门禁：已受理待升级/升级中（cli.ts 据此停领新活、聊天回 busy） */
  isDraining(): boolean {
    return this.draining;
  }

  /** 当前待升级目标（调试/测试观察） */
  current(): PendingUpgrade | null {
    return this.pending;
  }

  /** hub upgrade 帧入口（cli.ts handleFrame 调用）。帧策略：
   *  - 执行中（换包秒级窗口）→ 一律忽略（执行不可中断；hub 状态机经 hello 对账自校准）；
   *  - 有 pending + force → 接管（generation+1，旧 run 退出；管理员决断优先于等待）；
   *  - 有 pending + 非 force → 帧版本更新 → 接管替换（残留 pending 不拦新推送，死锁修复）；
   *    同版/更旧/不可解析 → 忽略（重复推送）；空闲 → 正常受理。
   *  返回 promise 供调用方等待（帧处理不阻塞——drain 可能数小时）。 */
  onUpgradeFrame(frame: UpgradeFramePayload): Promise<void> {
    if (this.executeActive) {
      this.deps.log(`upgrade frame for ${frame.version} ignored (execution in progress)`);
      return Promise.resolve();
    }
    if (this.pending && frame.force !== true) {
      // 死锁修复（2026-12-26 事故）：残留 pending 不得无条件拦下更新的推送——
      // 帧核心版本 > pending 核心版本 → 接管替换（generation+1，旧 drain 等待在检查点退出，
      // 新 run 负责收尾）；同版/更旧 → 仍忽略（重复推送/迟帧不抖）；版本不可解析 → 不妄判（保守忽略）。
      const cmp = compareVersionCores(frame.version, this.pending.version);
      if (cmp === null || cmp <= 0) {
        this.deps.log(`upgrade frame for ${frame.version} ignored (already pending ${this.pending.version})`);
        return Promise.resolve();
      }
      this.deps.log(`upgrade frame for ${frame.version} supersedes pending ${this.pending.version}`);
    }
    const pending: PendingUpgrade = {
      version: frame.version,
      src: frame.src,
      sha256: frame.sha256,
      ...(frame.force === true ? { force: true } : {}),
      ...(Array.isArray(frame.tasks) && frame.tasks.length > 0 ? { tasks: frame.tasks } : {}),
      accepted_at: new Date().toISOString(),
    };
    this.generation += 1; // 取代既有 drain 等待（若有）
    const gen = this.generation;
    this.pending = pending;
    this.draining = true;
    try {
      this.store.save(pending); // deferred 持久化：重启不丢（§10）
    } catch (err) {
      this.deps.log(`pending-upgrade.json persist failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    this.deps.send({ type: 'upgrade_accepted', version: pending.version });
    return this.run(pending, gen);
  }

  /** 启动重载（cli.ts 首连 onConnected 调用一次）：deferred 不丢——重启后继续升级。
   *  幂等守卫（根治③细化，2026-12-26 事故）：同版本**且 deps 标记一致**才视为「已完成」清盘
   *  （done 与重启之间的崩溃残留；hello 已报最新，hub 状态自校准）；同版但标记缺失/不匹配
   *  （换包成功但 deps 阶段失败）→ 以盘上已换入的新 dist 重跑升级——重启后由新代码收敛 deps，
   *  旧代码 deps 阶段 bug 不再永久自锁；版本 ahead（本地开发版高于目标）→ 防降级照清；
   *  落后/不可解析 → 继续升级（原语义）。 */
  async resumeOnStartup(): Promise<void> {
    const p = this.pending;
    if (!p || this.executeActive) return;
    const installed = readInstalledVersion(this.deps.npmRoot);
    const cmp = installed ? compareVersionCores(installed, p.version) : null;
    if (cmp !== null && cmp > 0) {
      this.deps.log(`pending upgrade ${p.version} below installed ${installed} (ahead/dev build); clearing to avoid downgrade`);
      this.pending = null;
      this.draining = false;
      this.clearPendingFile();
      return;
    }
    if (cmp === 0 && depsUpToDate(this.deps.npmRoot)) {
      this.deps.log(`pending upgrade ${p.version} already applied (installed ${installed}, deps fresh); clearing`);
      this.pending = null;
      this.draining = false;
      this.clearPendingFile();
      return;
    }
    // cmp===0 但 deps 标记缺失/不匹配（换包成功但 deps 失败/旧树无标记）或版本落后/不可解析 → 继续升级。
    // 重试收敛（根治③）：盘上新 dist 重跑——重启后由新代码执行 deps 阶段（含 --ignore-scripts 降级），
    // 「旧代码 deps bug 重试永远走同一路径」的鸡生蛋自锁由此打破（2026-12-26 事故当时须人工
    // npm ci + 重启解除；此后任何一次重启即可收敛，无需人工干预）。
    //
    // resume 重试上限（根治③续，2026-12-26 事故）：tarball 自身带 deps bug 时「新代码收敛 deps」
    // 不成立——重跑必走同一路径必败，每次重启发一帧 upgrade_failed 把 hello 刚清的 hub 状态打回
    // failed，无限循环。计数规则：只计**持久性失败**（deps/swap——包已换入/清单已同步，重跑必同路）；
    // transient 失败（download/verify——树未动，hub 恢复即好）中断计数、清零重计（自愈原语义保留）。
    // 达 MAX_RESUME_ATTEMPTS → 停止重试：清 pending + 发一帧 upgrade_failed（stage 如实取最后失败）
    // 置 hub failed 后状态安定；恢复路径 = 更新版本推送（onUpgradeFrame 新记录计数清零）或人工干预。
    const lastStage = p.last_failure?.stage;
    const persistent = lastStage === 'deps' || lastStage === 'swap';
    if (!persistent && p.resume_attempts !== undefined) {
      p.resume_attempts = undefined; // transient 失败中断连续计数（陈旧计数不跨失败类型累积）
      this.persistPending(p, 'retry-count reset');
    }
    const attempts = persistent ? (p.resume_attempts ?? 0) + 1 : 0;
    if (persistent && attempts >= MAX_RESUME_ATTEMPTS) {
      const last = p.last_failure;
      this.deps.log(
        `resume retry limit reached (${attempts} consecutive failed attempt(s); last [${last?.stage}]: ${last?.error}); ` +
          'giving up: clearing pending + reporting failed once (hub state settles; recover via newer upgrade push or manual intervention)',
      );
      this.pending = null;
      this.draining = false;
      this.clearPendingFile();
      this.deps.send({
        type: 'upgrade_failed',
        stage: last?.stage ?? 'deps',
        error: `resume retry limit reached (${attempts} consecutive failed attempt(s)); last failure: ${last?.error ?? 'unknown'}`,
      });
      return;
    }
    if (persistent) {
      p.resume_attempts = attempts;
      this.persistPending(p, 'retry-count persist'); // 计数落盘：两次重启之间崩溃不丢
    }
    this.generation += 1;
    const gen = this.generation;
    this.draining = true;
    this.deps.send({ type: 'upgrade_accepted', version: p.version });
    // 重启后无在跑 executor（新进程）；force 残留 → 回滚上下文已随原进程丢失，按无任务继续（如实日志）
    await this.run(p, gen);
  }

  /** 受理→（drain/强制闭环）→执行 主编排（异常兜底：任何未捕获错误 → upgrade_failed 不烂尾）。
   *  gen 被后续帧取代时静默退出（接管语义：新 run 负责收尾）。 */
  private async run(p: PendingUpgrade, gen: number): Promise<void> {
    try {
      if (p.force) {
        // §8 强制升级：中断在跑 executor（同步捕获 p.tasks 范围回滚上下文——先于 executor 退出清理）
        // → 等待退出 → 回滚本次任务更改 → 回滚失败中止升级
        this.deps.interruptAll(p.tasks);
        await this.waitUntilIdle(gen);
        if (gen !== this.generation) return; // 被更新的帧接管
        const results = await this.deps.rollbackInterrupted(p.tasks);
        if (gen !== this.generation) return; // 回滚期间被接管：新 run 负责收尾
        const failed = results.filter((r) => !r.ok);
        if (failed.length > 0) {
          this.deps.log(`force upgrade aborted: rollback failed (${failed.map((f) => `${f.taskId}: ${f.summary}`).join('; ')})`);
          // §8.4：回滚失败 → 中止升级（旧代码继续运行）；pending 清除（中止是管理员决断，非 transient）
          this.sendFailed('rollback', `rollback failed: ${failed.map((f) => f.summary).join('; ')}`, false);
          return;
        }
        // 可观测性（2026-12-26 孤儿执行态事故）：回滚日志附任务 id、逐项结果与范围来源——
        // 旧版仅计数（"N interrupted task(s) rolled back"），无法定位回滚了哪个任务、范围从哪来
        const scopeSource = p.tasks && p.tasks.length > 0 ? 'frame-tasks' : 'live-fallback';
        if (results.length === 0) {
          this.deps.log(`force upgrade: no task(s) to roll back (scope=${scopeSource}: nothing interrupted)`);
        } else {
          this.deps.log(`force upgrade: ${results.length} interrupted task(s) rolled back [scope=${scopeSource}]: ${results.map((r) => `${r.taskId} → ${r.summary}`).join('; ')}`);
        }
      } else if (this.deps.isBusy()) {
        // §10 drain 门禁：等待全部在跑任务进程 + 在跑聊天轮次退出（默认无限等待）
        const running = this.deps.busyRunning();
        const chat = this.deps.busyChatCount();
        this.deps.send({ type: 'upgrade_deferred', running, chat });
        this.deps.log(`draining: waiting for tasks [${running.join(', ')}] and ${chat} chat turn(s) to finish`);
        await this.waitUntilIdle(gen);
        if (gen !== this.generation) return; // 被 force 帧接管
      }
      await this.execute(p, gen);
    } catch (err) {
      // 兜底：编排异常（下载/解压外的意外）→ failed 帧不烂尾；pending 保留（重启自愈）
      this.deps.log(`upgrade orchestration error: ${err instanceof Error ? err.message : String(err)}`);
      if (gen === this.generation) this.sendFailed('download', err instanceof Error ? err.message : String(err), true);
    }
  }

  /** 等待全部 executor 退出（drain；默认无限——绝不打断在跑工作）；代际被取代 → 提前退出 */
  private async waitUntilIdle(gen: number): Promise<void> {
    const interval = this.deps.pollIntervalMs ?? 1000;
    while (this.deps.isBusy() && gen === this.generation) await sleep(interval);
  }

  /** 升级执行（§10）：下载（token 鉴权）→ sha256 校验 → 解压 staging → 升级核心（换包+依赖）→
   *  upgrade_done → 清 pending → 监督器重启。失败阶段映射：download/verify/swap/deps/restart；
   *  download/verify/swap/deps 失败保留 pending（重启自愈重试）；restart 失败清除（文件已换，人工重启生效）。 */
  private async execute(p: PendingUpgrade, _gen: number): Promise<void> {
    let staging: string | null = null;
    this.executeActive = true; // 执行窗口：帧入口互斥（换包不可中断）
    try {
      const fetchImpl = this.deps.fetchImpl ?? fetch;
      const url = p.src.startsWith('http') ? p.src : `${this.deps.httpBase.replace(/\/$/, '')}${p.src}`;
      this.deps.log(`downloading upgrade tarball ${url} (${p.version})`);
      const res = await fetchImpl(url, { headers: { authorization: `Bearer ${this.deps.agentToken}` } });
      if (!res.ok) {
        this.sendFailed('download', `tarball download failed: HTTP ${res.status}`, true);
        return;
      }
      const buf = Buffer.from(await res.arrayBuffer());
      if (!verifySha256(buf, p.sha256)) {
        this.sendFailed('verify', 'sha256 mismatch (tarball corrupted or tampered); aborting upgrade', true);
        return;
      }
      staging = mkdtempSync(join(tmpdir(), 'taskrelay-push-'));
      const tgzPath = join(staging, 'agent-src.tgz');
      writeFileSync(tgzPath, buf);
      const extract = this.deps.extractImpl ?? defaultExtract;
      if (!extract(tgzPath, staging)) {
        this.sendFailed('download', 'tarball extract failed', true);
        return;
      }
      const core = performUpgradeCore(staging, this.deps.npmRoot, { log: (l) => this.deps.log(l), spawnImpl: this.deps.spawnImpl });
      if (!core.ok) {
        this.sendFailed(core.stage === 'swap' ? 'swap' : 'deps', core.error ?? 'upgrade core failed', true);
        return;
      }
      // 升级完成：清 pending（重启后无残留）→ done 帧（即将重启重连）→ 监督器重启。
      // 顺序抗崩溃（验收①）：先清内存+盘、再发 done——两步之间进程死亡也无 pending 残留；
      // 清盘失败不翻整局（clearPendingFile 只记日志）：done 如实上报，残留文件由下次启动
      // resumeOnStartup 幂等守卫（installed >= pending → 清）重试收敛。
      this.pending = null;
      this.draining = false;
      this.clearPendingFile();
      this.deps.send({ type: 'upgrade_done', version: core.version ?? p.version });
      const restart = (this.deps.restartImpl ?? (() => restartAgent()))();
      if (!restart.restarted) {
        this.sendFailed('restart', restart.hint ?? 'supervisor restart failed', false);
        return;
      }
      this.deps.log('upgrade applied; supervisor restarting agent…');
    } finally {
      this.executeActive = false;
      if (staging) rmSync(staging, { recursive: true, force: true });
    }
  }

  /** upgrade_failed 帧 + 状态收尾。keepPending=true → 盘上保留（重启自愈重试）；
   *  false → 清盘（中止/人工恢复语义：旧代码继续运行，dist.old 未动或新代码待重启生效）。 */
  private sendFailed(stage: 'download' | 'verify' | 'swap' | 'deps' | 'rollback' | 'restart', error: string, keepPending: boolean): void {
    this.deps.log(`upgrade failed [${stage}]: ${error}`);
    this.draining = false;
    if (!keepPending) {
      this.pending = null;
      this.clearPendingFile();
    } else if (this.pending) {
      // 失败阶段+原因随 pending 持久化（根治③）：resume 重试上限帧的 stage 如实反映最后真实失败
      this.pending.last_failure = { stage, error };
      this.persistPending(this.pending, 'failure record persist');
    }
    this.deps.send({ type: 'upgrade_failed', stage, error });
  }

  /** pending 记录尽力而为持久化（计数/失败阶段）：失败只记日志，不翻整局 */
  private persistPending(p: PendingUpgrade, what: string): void {
    try {
      this.store.save(p);
    } catch (err) {
      this.deps.log(`pending-upgrade.json ${what} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** 清 pending 文件（尽力而为，验收①兜底）：失败只记日志——绝不把已完成的升级翻成 failed、
   *  绝不让 resumeOnStartup（void 调用）因未处理 rejection 崩进程；残留文件下次启动由幂等守卫重试清。 */
  private clearPendingFile(): void {
    try {
      this.store.clear();
    } catch (err) {
      this.deps.log(`pending-upgrade.json clear failed (retry on next startup): ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}