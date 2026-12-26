import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, posix, resolve, win32 } from 'node:path';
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
 * → lockfile 有变或 deps 标记不一致才 npm ci（T-96：成功后写 node_modules/.taskrelay-deps-lock
 * 标记 = lock sha256，随 node_modules 同生共死——失败重试 lock 已同步但标记缺失/不匹配必重装，
 * 堵住「带旧 node_modules 重启」的幂等隐患；旧树无标记一次性补装）→ 三平台监督器重启。
 * deps 阶段三级阶梯（主命令 → 裸 ci → `--ignore-scripts` 降级，2026-12-26 事故根治②）+ tarball
 * 清单裁剪为 agent+shared 闭包（deploy/trim-agent-lockfile.mjs，方向①——lockfile 大概率不再变化，
 * deps 阶段默认跳过）详见 installDeps 与 docs/agent-upgrade.md §10。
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

/** spawnSync 结果 agent 侧视图（stdio pipe 时含输出/错误；测试替身可只给 status） */
export interface SpawnResultLike {
  status: number | null;
  stdout?: string | Buffer;
  stderr?: string | Buffer;
  /** spawn 失败（如 ENOENT：受限 PATH 下找不到命令） */
  error?: Error;
}

export type SpawnLike = (cmd: string, args: string[], opts?: Record<string, unknown>) => SpawnResultLike;

export interface UpgradeDeps {
  /** 测试注入平台（缺省 process.platform） */
  platform?: NodeJS.Platform;
  /** 测试注入 node 可执行路径（npm 定位链基准；缺省 process.execPath） */
  execPath?: string;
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

const defaultSpawn: SpawnLike = (cmd, args, opts) => spawnSync(cmd, args, opts as never) as SpawnResultLike;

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

/** deps 幂等标记（T-96）：node_modules 内、内容 = package-lock.json sha256（hex）。
 *  放 node_modules 里随 npm ci 同生共死（npm ci 先清空 node_modules），不碰 confDir。 */
export const DEPS_LOCK_MARKER_REL = join('node_modules', '.taskrelay-deps-lock');
/** 失败诊断输出尾部上限（字节；upgrade_failed.error 拼入，hub TEXT_MAX=64KB 充裕） */
export const DEPS_ERROR_TAIL_BYTES = 2048;

/**
 * npm 定位链（T-96 根因修复）：systemd --user 单元 PATH 精简（不含 nvm bin），裸 `spawnSync('npm')`
 * ENOENT——但 ExecStart 钉了 node 绝对路径，故 **优先与 node 同目录找 npm**（Windows 为 npm.cmd；
 * nvm/官方安装均成立），存在才用之，否则回落 PATH 裸命令。Windows 路径可能含空格（Program Files），
 * 走 shell 时需整体加引号。
 */
export function resolveNpmCommand(execPath: string = process.execPath, platform: NodeJS.Platform = process.platform): string {
  const isWin = platform === 'win32';
  const sibling = join(dirname(execPath), isWin ? 'npm.cmd' : 'npm');
  if (existsSync(sibling)) return isWin ? `"${sibling}"` : sibling;
  return isWin ? 'npm.cmd' : 'npm';
}

/**
 * deps 子进程 env 构造（2026-12-26 第二十五次发版事故根治）：真实 npm 是 `#!/usr/bin/env node` 脚本——
 * T-100 定位链在受限 PATH 下能找到 npm 绝对路径，但内核解析 shebang 时 `env` 仍按**继承 PATH** 找 node，
 * 找不到即 `/usr/bin/env: 'node': No such file or directory`（npm 启动即挂，`--ignore-scripts` 降级
 * 救不了——npm 本体根本没跑起来；本机 WSL node 在 ~/.local/opt/node/bin 即此形态）。
 * 修复：PATH 前置 `dirname(execPath)`（运行中 node 的目录必含 node）与 npm 所在 bin 目录（去重），
 * 原 PATH 条目保留在后；installDeps 三级降级阶梯共用本构造（唯一 env 注入点）。
 * Windows：分隔符 `;`，键名沿用 base env 现有大小写（Path/PATH）。不可变：不 mutate baseEnv。
 */
export function buildDepsEnv(
  execPath: string = process.execPath,
  platform: NodeJS.Platform = process.platform,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const delim = platform === 'win32' ? ';' : ':';
  // 按目标平台显式取 path 语义（host≠target 时测试/交叉场景仍正确）
  const p = platform === 'win32' ? win32 : posix;
  const dirs = [p.dirname(execPath)];
  const npm = resolveNpmCommand(execPath, platform);
  const npmPath = npm.startsWith('"') ? npm.slice(1, -1) : npm; // Windows shell 引号路径剥引号
  if (npmPath.includes('/') || npmPath.includes('\\')) dirs.push(p.dirname(npmPath));
  const pathKey = Object.keys(baseEnv).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  const extra = [...new Set(dirs)].join(delim);
  const base = baseEnv[pathKey] ?? '';
  const path = [extra, base].filter((s) => s.length > 0).join(delim);
  return { ...baseEnv, [pathKey]: path };
}

const outputText = (v: string | Buffer | undefined): string => (v === undefined ? '' : typeof v === 'string' ? v : v.toString('utf8'));

/**
 * 失败诊断输出采集：合并各失败尝试的 spawn 错误（如 spawn npm ENOENT）+ stdout + stderr，
 * 截取**尾部** ≤maxBytes 字节（npm 报错在尾部；UTF-8 边界可能截出替换符，无害）。
 */
export function collectOutputTail(results: SpawnResultLike[], maxBytes: number = DEPS_ERROR_TAIL_BYTES): string {
  const parts: string[] = [];
  for (const r of results) {
    const seg = [r.error?.message ?? '', outputText(r.stdout), outputText(r.stderr)]
      .map((s) => s.trim())
      .filter((s) => s.length > 0)
      .join('\n');
    if (seg) parts.push(seg);
  }
  if (parts.length === 0) return '';
  const buf = Buffer.from(parts.join('\n'), 'utf8');
  return (buf.length > maxBytes ? buf.subarray(buf.length - maxBytes) : buf).toString('utf8');
}

/** lockfile sha256（hex）；缺失/不可读 → null */
export function depsLockHash(npmRoot: string): string | null {
  try {
    return createHash('sha256').update(readFileSync(join(npmRoot, 'package-lock.json'))).digest('hex');
  } catch {
    return null;
  }
}

/** deps 是否免装（T-96）：lock 哈希 == 标记哈希 → 免装；lock/标记缺失或不匹配 → 必装
 *  （失败重试 lock 已同步但标记缺失必重装；旧安装树无标记一次性补装）。 */
export function depsUpToDate(npmRoot: string): boolean {
  const hash = depsLockHash(npmRoot);
  if (!hash) return false;
  try {
    return readFileSync(join(npmRoot, DEPS_LOCK_MARKER_REL), 'utf8').trim().toLowerCase() === hash;
  } catch {
    return false;
  }
}

/** npm ci 成功后写 deps 标记（node_modules 由 npm ci 重建，必存在；测试替身场景 mkdir 兜底） */
export function writeDepsMarker(npmRoot: string): void {
  const hash = depsLockHash(npmRoot);
  if (!hash) throw new Error('package-lock.json missing; cannot write deps marker');
  mkdirSync(join(npmRoot, 'node_modules'), { recursive: true });
  writeFileSync(join(npmRoot, DEPS_LOCK_MARKER_REL), `${hash}\n`, 'utf8');
}

/**
 * npm ci 三级阶梯（docs/agent-upgrade.md §10「deps 阶段根治」方向②，2026-12-26 事故）：
 * 1. `ci --workspace @taskrelay/agent --omit=dev` —— 主命令（最小闭包；tarball 清单已裁剪为
 *    agent+shared 闭包，见 deploy/trim-agent-lockfile.mjs 方向①）；
 * 2. `ci` —— 裸命令回落（与安装器同构；覆盖 workspace 解析异常）；
 * 3. `ci --ignore-scripts` —— **降级**：跳过全部 lifecycle 脚本。
 *    安全论证（lockfile 核验 + 实测，2026-12-26）：agent+shared 生产闭包（claude-agent-sdk 及
 *    其 8 个平台可选二进制、ws、zod、@anthropic-ai/sdk、@modelcontextprotocol/sdk 及传递树，
 *    共 118 lock 条目）**零 hasInstallScript 条目**——降级不改变 agent 运行时所需产物；
 *    better-sqlite3 等原生模块是 hub 专属依赖、不在闭包内，agent 机不运行 hub（整树降级即使
 *    原生构件未构建也无影响）；事故当日人工 `npm ci --ignore-scripts` + 重启即实际生效的恢复路径，
 *    且降级树经完整模块图导入实测（ws/zod/shared/sdk 全部可加载）。降级成功记 NOTE 日志，
 *    标记照常写入（node_modules 已按 lockfile 落位，幂等语义不变）。
 * T-96：命令经定位链解析（受限 PATH 可用）；stdio 由 inherit 改 pipe 采集输出，
 * 失败时三级输出合并截尾拼入 error（upgrade_failed 帧透传 hub/UI，stage/error 可见性保持）
 * 并记 agent 本地日志。
 */
export function installDeps(
  npmRoot: string,
  opts: { spawnImpl?: SpawnLike; execPath?: string; platform?: NodeJS.Platform; log?: (line: string) => void } = {},
): { ok: boolean; error?: string } {
  const spawnImpl = opts.spawnImpl ?? defaultSpawn;
  const platform = opts.platform ?? process.platform;
  const execPath = opts.execPath ?? process.execPath;
  const npm = resolveNpmCommand(execPath, platform);
  const log = opts.log ?? (() => undefined);
  // env PATH 前置 node/npm 目录（三级阶梯共用）：npm shebang `#!/usr/bin/env node` 在受限 PATH 下
  // 解析不到 node 的根治（buildDepsEnv 注释含事故全貌）
  const spawnOpts = { cwd: npmRoot, stdio: 'pipe', shell: platform === 'win32', env: buildDepsEnv(execPath, platform) };
  const attempts: Array<{ args: string[]; degraded?: boolean }> = [
    { args: ['ci', '--workspace', '@taskrelay/agent', '--omit=dev'] },
    { args: ['ci'] },
    { args: ['ci', '--ignore-scripts'], degraded: true },
  ];
  const results: SpawnResultLike[] = [];
  for (const attempt of attempts) {
    const r = spawnImpl(npm, attempt.args, spawnOpts);
    results.push(r);
    if (r.status === 0) {
      if (attempt.degraded) {
        log(
          'NOTE: deps installed via --ignore-scripts degrade — lifecycle scripts skipped ' +
            '(agent+shared closure carries no script-bearing deps; native modules like better-sqlite3 are hub-only, irrelevant on agent machines)',
        );
      }
      return { ok: true };
    }
  }
  const tail = collectOutputTail(results);
  if (tail) log(`npm ci output tail:\n${tail}`);
  return { ok: false, error: tail ? `npm ci failed: ${tail}` : 'npm ci failed' };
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

/** 版本核心格式（x.y.z；+build 元数据可选）——VERSION 文件回落的合法性校验 */
const VERSION_CORE_RE = /^\d+\.\d+\.\d+(\+\S+)?$/;

/**
 * 读已换入/已安装版本（统一读取链，2026-12-26 事故根治①②）：
 * 1. `packages/agent/dist/version.json`——构建期注入（权威源，x.y.z[+sha]）；
 * 2. 安装树根 `VERSION` 文件——构建期同源生成、安装/升级换包落盘（performUpgradeCore 拷贝）；
 * 3. `packages/agent/package.json`——裸核心版本回落（旧树 dist 无 version.json 且根无 VERSION：
 *    resume 自检经 compareVersionCores 忽略 +sha，x.y.z 与 x.y.z+sha 判等，
 *    消除「installed 不可解析 → 无条件重跑升级」的误重试）。
 * 全部缺失 → undefined（不妄判不报错）。
 */
export function readInstalledVersion(npmRoot: string): string | undefined {
  try {
    const v = JSON.parse(readFileSync(join(npmRoot, 'packages', 'agent', 'dist', 'version.json'), 'utf8')) as {
      version?: unknown;
      sha?: unknown;
    };
    if (typeof v.version === 'string' && v.version) return typeof v.sha === 'string' && v.sha ? `${v.version}+${v.sha}` : v.version;
  } catch {
    /* 无 version.json → 回落 VERSION/package.json */
  }
  try {
    const v = readFileSync(join(npmRoot, 'VERSION'), 'utf8').trim();
    if (VERSION_CORE_RE.test(v)) return v;
  } catch {
    /* 无 VERSION → 回落 package.json */
  }
  try {
    const p = JSON.parse(readFileSync(join(npmRoot, 'packages', 'agent', 'package.json'), 'utf8')) as { version?: unknown };
    if (typeof p.version === 'string' && p.version) return p.version;
  } catch {
    /* 兜底 */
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

/** 升级核心步骤（§10）：原子 dist 换（agent+shared）→ 清单同步 → lockfile 有变或 deps 标记
 *  不一致才 npm ci（T-96；成功后写标记）。失败语义（§11）：ok=false + stage（dist.old 保留，重跑幂等或人工恢复）。 */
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
  // VERSION 文件落盘（根治①，2026-12-26 事故）：tarball 根 VERSION（= x.y.z[+sha]，构建期与
  // dist/version.json 同源生成）→ 安装树根——resume 自检与 hello 上报的统一可读版本源。
  // 尽力而为：staged 无 VERSION（旧 tarball）/ 拷贝失败 → 跳过记日志，不翻升级整局。
  try {
    const stagedVersion = join(stagedRoot, 'VERSION');
    if (existsSync(stagedVersion)) copyFileSync(stagedVersion, join(npmRoot, 'VERSION'));
  } catch (err) {
    log(`VERSION file copy skipped: ${errText(err)}`);
  }
  let lockChanged = false;
  try {
    lockChanged = syncManifests(npmRoot, stagedRoot).lockChanged;
  } catch (err) {
    return { ok: false, stage: 'deps', error: `manifest sync failed: ${errText(err)}` };
  }
  const depsFresh = !lockChanged && depsUpToDate(npmRoot);
  if (depsFresh) {
    log('package-lock 与 deps 标记一致 → 跳过依赖安装');
  } else {
    log(lockChanged ? 'package-lock 有变 → npm ci' : 'deps 标记缺失/不匹配 → npm ci（失败重试/旧树补装）');
    const depsResult = installDeps(npmRoot, {
      spawnImpl: deps.spawnImpl,
      execPath: deps.execPath,
      platform: deps.platform ?? process.platform,
      log,
    });
    if (!depsResult.ok) return { ok: false, stage: 'deps', error: depsResult.error ?? 'npm ci failed' };
    try {
      writeDepsMarker(npmRoot);
    } catch (err) {
      // 标记写失败 → 视为 deps 未就位（重试必重装）；pending 保留走重启自愈
      return { ok: false, stage: 'deps', error: `deps marker write failed: ${errText(err)}` };
    }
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