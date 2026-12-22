import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * 升级执行核心（docs/agent-upgrade.md §10，一份实现、两个入口）：
 * - 入口 A（手动，一期）：安装器 `--upgrade` 下载 tarball 解压 staging 后运行本模块 CLI
 *   （`node <staging>/packages/agent/dist/upgrade.js --staged-root … --npm-root …`）；
 * - 入口 B（推送，二期）：agent upgrade 帧处理器进程内调用 performUpgrade。
 *
 * 硬约束：**零外部依赖（仅 node builtins）**——staged dist 尚无 node_modules（npm ci 在换包之后），
 * 且换包前必须能独立运行（新代码先自证可加载，旧树不动，失败零副作用）。
 *
 * 步骤：原子 dist 换（agent+shared；旧 dist → dist.old 保留回滚）→ root/workspace 清单同步
 * → package-lock 有变才 npm ci（无变跳过，T-30「deps identical 免装」先例）→ 三平台监督器重启。
 * confDir（config.json/.env/settings.json）升级全程不触碰——配置零迁移。
 */

export type UpgradeStage = 'verify' | 'swap' | 'deps' | 'restart';

export interface UpgradeResult {
  ok: boolean;
  /** 失败阶段（ok=false）；usage 错误无 stage */
  stage?: UpgradeStage;
  error?: string;
  /** 升级后新版本（x.y.z[+sha]，读自换入的 dist/version.json） */
  version?: string;
  /** 监督器是否重启成功；false = 旧代码继续内存运行，新代码待下次重启生效（hint 给手动命令） */
  restarted?: boolean;
  restartHint?: string;
}

export type SpawnLike = (cmd: string, args: string[], opts?: Record<string, unknown>) => { status: number | null };

export interface UpgradeDeps {
  /** 测试注入平台（缺省 process.platform） */
  platform?: NodeJS.Platform;
  /** 测试注入 spawn（缺省真实 spawnSync） */
  spawnImpl?: SpawnLike;
  log?: (line: string) => void;
}

/** 随包换代的 workspace dist（agent 本体 + 共享协议库；tarball 布局固定） */
const SWAP_PACKAGES = ['agent', 'shared'] as const;

/**
 * 安装树根解析（推送升级通道用）：本模块恒在 <root>/packages/agent/dist/（构建产物）或
 * <root>/packages/agent/src/（开发源码 tsx 直跑）——上溯三级即仓库根（npmRoot，升级核心换包目标）。
 */
export function resolveNpmRoot(moduleDir?: string): string {
  const dir = moduleDir ?? dirname(fileURLToPath(import.meta.url));
  return resolve(dir, '..', '..', '..');
}

const defaultSpawn: SpawnLike = (cmd, args, opts) => spawnSync(cmd, args, opts as never) as { status: number | null };

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** sha256 校验（大小写不敏感/空白容忍；expected 为 hex 摘要或 sha256sum 行首字段） */
export function verifySha256(content: Buffer, expectedHex: string): boolean {
  const actual = createHash('sha256').update(content).digest('hex');
  return actual === expectedHex.trim().toLowerCase();
}

/**
 * 单包原子 dist 换：staged dist → 拷贝 dist.new → 旧 dist rename 为 dist.old（保留回滚）
 * → dist.new rename 为 dist。两次 rename 同在包目录内（同文件系统）；进程已加载旧代码入内存，
 * 毫秒级窗口无实际影响。残留 dist.old/dist.new 先清理（幂等重跑）。
 */
export function swapPackageDist(pkgDir: string, stagedPkgDir: string): void {
  const stagedDist = join(stagedPkgDir, 'dist');
  if (!existsSync(stagedDist)) throw new Error(`staged dist missing: ${stagedDist}`);
  rmSync(join(pkgDir, 'dist.old'), { recursive: true, force: true });
  rmSync(join(pkgDir, 'dist.new'), { recursive: true, force: true });
  cpSync(stagedDist, join(pkgDir, 'dist.new'), { recursive: true });
  if (existsSync(join(pkgDir, 'dist'))) renameSync(join(pkgDir, 'dist'), join(pkgDir, 'dist.old'));
  renameSync(join(pkgDir, 'dist.new'), join(pkgDir, 'dist'));
}

/**
 * root/workspace 清单同步：staged 的 package.json / package-lock.json 及各 workspace 的 package.json
 * 覆盖安装树（npm ci 需全 workspace 清单与 lockfile 一致）。返回 lockfile 是否有变（决定要不要 npm ci）。
 */
export function syncManifests(npmRoot: string, stagedRoot: string): { lockChanged: boolean } {
  const stagedLock = readFileSync(join(stagedRoot, 'package-lock.json'));
  const lockPath = join(npmRoot, 'package-lock.json');
  const oldLock = existsSync(lockPath) ? readFileSync(lockPath) : null;
  const lockChanged = !oldLock || !oldLock.equals(stagedLock);
  copyFileSync(join(stagedRoot, 'package.json'), join(npmRoot, 'package.json'));
  writeFileSync(lockPath, stagedLock);
  const stagedPackages = join(stagedRoot, 'packages');
  if (existsSync(stagedPackages)) {
    for (const name of readdirSync(stagedPackages)) {
      const src = join(stagedPackages, name, 'package.json');
      if (!existsSync(src)) continue;
      mkdirSync(join(npmRoot, 'packages', name), { recursive: true });
      copyFileSync(src, join(npmRoot, 'packages', name, 'package.json'));
    }
  }
  return { lockChanged };
}

/** npm ci（--workspace @taskrelay/agent --omit=dev；失败回落裸 ci——与安装器同构）；Windows npm.cmd+shell */
export function installDeps(npmRoot: string, spawnImpl: SpawnLike = defaultSpawn): boolean {
  const isWin = process.platform === 'win32';
  const npm = isWin ? 'npm.cmd' : 'npm';
  const opts = { cwd: npmRoot, stdio: 'inherit', shell: isWin };
  if (spawnImpl(npm, ['ci', '--workspace', '@taskrelay/agent', '--omit=dev'], opts).status === 0) return true;
  return spawnImpl(npm, ['ci'], opts).status === 0;
}

/**
 * 三平台监督器重启（docs/agent-upgrade.md §10）：
 * Linux 用户级 systemd 优先（`systemctl --user`）→ 系统级兜底；macOS `launchctl kickstart -k`；
 * Windows schtasks /End + /Run。找不到监督器（--no-service 安装/自定义监控）→ restarted=false + 手动提示，
 * 不算升级失败——换包与依赖已就位，旧代码继续内存运行，新代码下次重启生效。
 */
export function restartAgent(deps: UpgradeDeps = {}): { restarted: boolean; hint?: string } {
  const spawn = deps.spawnImpl ?? defaultSpawn;
  const platform = deps.platform ?? process.platform;
  const manual = '请手动重启 agent 进程';
  if (platform === 'linux') {
    if (spawn('systemctl', ['--user', 'restart', 'taskrelay-agent'], { stdio: 'inherit' }).status === 0) return { restarted: true };
    if (spawn('systemctl', ['restart', 'taskrelay-agent'], { stdio: 'inherit' }).status === 0) return { restarted: true };
    return {
      restarted: false,
      hint: `systemd unit taskrelay-agent 重启失败；${manual}：systemctl --user restart taskrelay-agent（或 sudo systemctl restart taskrelay-agent）`,
    };
  }
  if (platform === 'darwin') {
    const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
    if (uid !== undefined && spawn('launchctl', ['kickstart', '-k', `gui/${uid}/com.taskrelay.agent`], { stdio: 'inherit' }).status === 0) {
      return { restarted: true };
    }
    return { restarted: false, hint: `launchctl kickstart 失败；${manual}：launchctl kickstart -k gui/<uid>/com.taskrelay.agent` };
  }
  const end = spawn('schtasks', ['/End', '/TN', 'TaskRelayAgent'], { stdio: 'inherit', shell: true }).status === 0;
  const run = spawn('schtasks', ['/Run', '/TN', 'TaskRelayAgent'], { stdio: 'inherit', shell: true }).status === 0;
  if (end && run) return { restarted: true };
  return { restarted: false, hint: `schtasks 失败；${manual}：任务计划程序重启 TaskRelayAgent` };
}

/** 读已换入/已安装版本（npmRoot/packages/agent/dist/version.json；缺失 → undefined 不报错） */
export function readInstalledVersion(npmRoot: string): string | undefined {
  try {
    const v = JSON.parse(readFileSync(join(npmRoot, 'packages', 'agent', 'dist', 'version.json'), 'utf8')) as {
      version?: unknown;
      sha?: unknown;
    };
    if (typeof v.version === 'string' && v.version) return typeof v.sha === 'string' && v.sha ? `${v.version}+${v.sha}` : v.version;
  } catch {
    /* 旧包无 version.json → 不上报版本 */
  }
  return undefined;
}

/** 升级核心（换包 + 清单同步 + 依赖）结果：stage ∈ swap/deps（restart 由调用方编排——
 *  推送路径需在核心与重启之间发 upgrade_done 帧，故拆分；入口 A 安装器路径走完整 performUpgrade） */
export interface UpgradeCoreResult {
  ok: boolean;
  stage?: 'swap' | 'deps';
  error?: string;
  /** 换入后的新版本（x.y.z[+sha]，读自 dist/version.json；旧包缺失 → undefined） */
  version?: string;
}

/** 升级核心步骤（§10）：原子 dist 换（agent+shared）→ 清单同步 → lockfile 有变才 npm ci。
 *  失败语义（§11）：ok=false + stage（dist.old 保留，重跑幂等或人工恢复）。 */
export function performUpgradeCore(stagedRoot: string, npmRoot: string, deps: UpgradeDeps = {}): UpgradeCoreResult {
  const log = deps.log ?? (() => undefined);
  try {
    for (const pkg of SWAP_PACKAGES) {
      swapPackageDist(join(npmRoot, 'packages', pkg), join(stagedRoot, 'packages', pkg));
    }
  } catch (err) {
    return { ok: false, stage: 'swap', error: errText(err) };
  }
  log('dist swapped（旧 dist 保留于 dist.old 供回滚）');
  let lockChanged = false;
  try {
    lockChanged = syncManifests(npmRoot, stagedRoot).lockChanged;
  } catch (err) {
    return { ok: false, stage: 'deps', error: `manifest sync failed: ${errText(err)}` };
  }
  if (lockChanged) {
    log('package-lock 有变 → npm ci');
    if (!installDeps(npmRoot, deps.spawnImpl)) return { ok: false, stage: 'deps', error: 'npm ci failed' };
  } else {
    log('package-lock 无变 → 跳过依赖安装');
  }
  return { ok: true, version: readInstalledVersion(npmRoot) };
}

/**
 * 升级编排（入口 A 安装器 CLI 共享）= 核心（换包+依赖）+ 监督器重启。
 * 失败语义（§11）：swap/deps 失败 → ok=false + stage（dist.old 保留，重跑幂等或人工恢复）；
 * restart 失败不翻整局（restarted=false + hint）。推送路径（入口 B）用 performUpgradeCore
 * 自行编排（核心与重启之间发 upgrade_done 帧）。
 */
export function performUpgrade(stagedRoot: string, npmRoot: string, deps: UpgradeDeps = {}): UpgradeResult {
  const log = deps.log ?? (() => undefined);
  const core = performUpgradeCore(stagedRoot, npmRoot, deps);
  if (!core.ok) return { ok: false, stage: core.stage, error: core.error };
  const restart = restartAgent(deps);
  if (!restart.restarted) log(`NOTE: ${restart.hint ?? 'restart failed'}`);
  return { ok: true, version: core.version, restarted: restart.restarted, ...(restart.hint ? { restartHint: restart.hint } : {}) };
}

/** CLI 参数解析（入口 A：安装器 spawn staged upgrade.js）；缺参 → usage 错误 */
export function parseUpgradeArgs(argv: string[]): { stagedRoot?: string; npmRoot?: string; error?: string } {
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const stagedRoot = get('--staged-root');
  const npmRoot = get('--npm-root');
  if (!stagedRoot || !npmRoot) return { error: 'usage: upgrade.js --staged-root DIR --npm-root DIR' };
  return { stagedRoot, npmRoot };
}

/** CLI 入口逻辑（可测）：解析参数 → performUpgrade；安装器据返回值定退出码 */
export function runUpgradeCli(argv: string[], deps: UpgradeDeps = {}): UpgradeResult {
  const parsed = parseUpgradeArgs(argv);
  if (parsed.error || !parsed.stagedRoot || !parsed.npmRoot) return { ok: false, error: parsed.error ?? 'usage' };
  return performUpgrade(parsed.stagedRoot, parsed.npmRoot, deps);
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  const result = runUpgradeCli(process.argv.slice(2));
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (!result.ok) process.stderr.write(`upgrade failed${result.stage ? ` [${result.stage}]` : ''}: ${result.error ?? 'unknown'}\n`);
  process.exitCode = result.ok ? 0 : 1;
}