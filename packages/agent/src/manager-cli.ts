import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { LABEL_RE, TOKEN_RE, validateManagerConfig, type ManagerConfig, type ManagerStateFile } from './manager.js';
import { normalizeHub } from './hub-url.js';

/**
 * `taskrelay-manager` 三命令 CLI（T-132，心智模型：看、加、删）：
 * - 无参            → 状态打印：key 清单（label / token 掩码）+ worker 状态（读 Manager 状态文件）
 * - --add-key       → 安全写入 manager.json（读改写 + 校验 + 备份 + 0600）；label 重复 = 覆盖轮换；
 *                     写后立即探测 key 有效性（GET /api/agent/install-config），401 回滚 fail-fast
 * - --remove-key    → 删除条目（拒绝删最后一把）；运行中的 Manager 热加载优雅停 worker（drain）
 *
 * 高级覆盖（allowed_workdirs / max_concurrency 等）不进 CLI：走 defaults 或手改 manager.json。
 * 复用既有 mtime 热加载与 60s 对账闭环，不引入本地 socket（YAGNI）——worker 状态经
 * Manager 落盘的 manager-state.json 只读呈现。
 */

export type ManagerCliCommand =
  | { kind: 'status'; configPath: string }
  | { kind: 'daemon'; configPath: string }
  | { kind: 'add-key'; configPath: string; label: string; token: string }
  | { kind: 'remove-key'; configPath: string; label: string }
  | { kind: 'help' };

export class ManagerCliUsageError extends Error {}

export const MANAGER_USAGE = `TaskRelay Manager CLI（一机一装，集中管理本机 Agent key 组）

用法：
  taskrelay-manager                            查看状态：key 清单（label / 掩码）+ worker 状态
  taskrelay-manager --add-key <label> <token>  添加 key（label 已存在 = 覆盖轮换）
  taskrelay-manager --remove-key <label>       删除 key（Manager 热加载优雅停对应 worker）

选项：
  --config <path>    manager.json 路径（缺省 ~/.taskrelay/manager.json）
  --daemon           前台运行 Manager 守护进程（systemd 单元用；位置参数路径为兼容旧形式）
  -h, --help         帮助

说明：写入前校验 + 备份 manager.json.bak + 权限 0600；--add-key 写后立即探测 key
有效性（401 即回滚报错）。高级项（allowed_workdirs / max_concurrency 等）不经 CLI：
改 manager.json 的 defaults 或 key 级覆盖。`;

export function defaultManagerConfigPath(): string {
  return `${process.env.HOME || homedir()}/.taskrelay/manager.json`;
}

/** 参数解析：无操作标志时位置参数路径 = 旧 systemd 形式（daemon）；无参 = status */
export function parseManagerCliArgs(argv: readonly string[]): ManagerCliCommand {
  let configPath: string | null = null;
  let mode: 'daemon' | 'add' | 'remove' | 'help' | null = null;
  let label = '';
  let token = '';
  const bare: string[] = [];
  const setMode = (m: 'daemon' | 'add' | 'remove' | 'help'): void => {
    if (mode) throw new ManagerCliUsageError('只能指定一种操作（--daemon / --add-key / --remove-key）');
    mode = m;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    switch (a) {
      case '--config': {
        const v = argv[++i];
        if (!v || v.startsWith('--')) throw new ManagerCliUsageError('--config 缺少路径参数');
        configPath = v;
        break;
      }
      case '--daemon':
        setMode('daemon');
        break;
      case '--help':
      case '-h':
        setMode('help');
        break;
      case '--add-key': {
        setMode('add');
        const l = argv[++i];
        const t = argv[++i];
        if (!l || !t || l.startsWith('--') || t.startsWith('--')) {
          throw new ManagerCliUsageError('--add-key 需要 <label> <token> 两个参数');
        }
        label = l;
        token = t;
        break;
      }
      case '--remove-key': {
        setMode('remove');
        const l = argv[++i];
        if (!l || l.startsWith('--')) throw new ManagerCliUsageError('--remove-key 需要 <label> 参数');
        label = l;
        break;
      }
      default:
        if (a.startsWith('--')) throw new ManagerCliUsageError(`未知参数 ${a}`);
        bare.push(a);
    }
  }
  const resolved = configPath ?? defaultManagerConfigPath();
  if (mode === 'help') return { kind: 'help' };
  if (mode === 'add') return { kind: 'add-key', configPath: resolved, label, token };
  if (mode === 'remove') return { kind: 'remove-key', configPath: resolved, label };
  if (mode === 'daemon') {
    if (bare.length > 1) throw new ManagerCliUsageError('--daemon 至多接受一个位置参数（config 路径）');
    return { kind: 'daemon', configPath: bare[0] ?? resolved };
  }
  if (bare.length > 1) throw new ManagerCliUsageError('无操作标志时只接受一个位置参数（config 路径 → daemon）');
  if (bare.length === 1) return { kind: 'daemon', configPath: bare[0]! };
  return { kind: 'status', configPath: resolved };
}

/** token 掩码：保留前缀与首尾少量字符供肉眼比对，中段打码 */
export function maskToken(token: string): string {
  if (token.length <= 12) return `${token.slice(0, 3)}****`;
  return `${token.slice(0, 7)}…${token.slice(-4)}`;
}

/** 添加/轮换 key（不可变）：label 已存在 = 覆盖 agent_token（保留 key 级高级覆盖项）；
 *  projectId 给定时同步写入（worker validateConfig 必需项，--add-key 探测自解析） */
export function upsertManagerKey(cfg: ManagerConfig, label: string, token: string, projectId?: number): ManagerConfig {
  const idx = cfg.keys.findIndex((k) => k.label === label);
  if (idx === -1) {
    return { ...cfg, keys: [...cfg.keys, projectId !== undefined ? { label, agent_token: token, project_id: projectId } : { label, agent_token: token }] };
  }
  const keys = cfg.keys.slice();
  keys[idx] = { ...keys[idx]!, agent_token: token, ...(projectId !== undefined ? { project_id: projectId } : {}) };
  return { ...cfg, keys };
}

/** 删除 key（不可变）：返回新配置与是否命中 */
export function removeManagerKey(cfg: ManagerConfig, label: string): { config: ManagerConfig; found: boolean } {
  const idx = cfg.keys.findIndex((k) => k.label === label);
  if (idx === -1) return { config: cfg, found: false };
  const keys = cfg.keys.slice();
  keys.splice(idx, 1);
  return { config: { ...cfg, keys }, found: true };
}

/** 安全写入：备份旧文件为 <path>.bak → 写入新内容 → 强制 0600（已存在文件 mode 参数不生效，须 chmod）。
 *  backup=false 跳过备份（同一次操作的二次精化写入，备份保持改动前原始态） */
export function writeManagerConfigSafe(path: string, cfg: ManagerConfig, backup = true): void {
  mkdirSync(dirname(path), { recursive: true });
  if (backup && existsSync(path)) copyFileSync(path, `${path}.bak`);
  writeFileSync(path, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
}

/** 回滚：从 .bak 恢复（--add-key 探测 401 fail-fast 用） */
export function restoreManagerConfigBackup(path: string): boolean {
  const bak = `${path}.bak`;
  if (!existsSync(bak)) return false;
  copyFileSync(bak, path);
  chmodSync(path, 0o600);
  return true;
}

export interface TokenProbe {
  status: 'valid' | 'rejected' | 'unknown';
  /** 200 响应体的 project_id（worker config 必需项；缺失/非 JSON 时 undefined） */
  projectId?: number;
}

/** key 有效性探测：与 Manager 对账同源端点（GET /api/agent/install-config）；
 *  200 有效（顺带解析 project_id）、401 拒收、其余/网络错误无法判定 */
export async function probeAgentToken(httpBase: string, token: string, fetchImpl: typeof fetch): Promise<TokenProbe> {
  try {
    const r = await fetchImpl(`${httpBase}/api/agent/install-config`, {
      headers: { authorization: `Bearer ${token}` },
    });
    if (r.status === 200) {
      let projectId: number | undefined;
      try {
        const body = (await r.json()) as { project_id?: unknown };
        if (typeof body.project_id === 'number') projectId = body.project_id;
      } catch {
        /* 响应非 JSON：仅有效性判定 */
      }
      return { status: 'valid', projectId };
    }
    if (r.status === 401) return { status: 'rejected' };
    return { status: 'unknown' };
  } catch {
    return { status: 'unknown' };
  }
}

export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM = 进程存在但属主不同（仍算活）；ESRCH = 不存在
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** manager-state.json 解析（T-136 起导出：`taskrelay-agent status` 复用同一形态判定） */
export function parseStateFile(rawText: string): ManagerStateFile | null {
  try {
    const raw = JSON.parse(rawText) as unknown;
    if (typeof raw !== 'object' || raw === null) return null;
    const s = raw as Record<string, unknown>;
    if (typeof s.pid !== 'number' || typeof s.updated_at !== 'number' || !Array.isArray(s.workers)) return null;
    return raw as ManagerStateFile;
  } catch {
    return null;
  }
}

const WORKER_STATUS_TEXT: Record<string, string> = {
  running: '运行中',
  invalid: '已失效（401，待新 key：--add-key 该 label 轮换）',
  stopped: '已停止',
};

function pad(s: string, w: number): string {
  return s.length >= w ? s : s + ' '.repeat(w - s.length);
}

/** 状态渲染（纯函数）：key 清单（掩码）+ worker 状态；state 为 Manager 落盘的最近状态 */
export function renderManagerStatus(input: {
  configPath: string;
  cfg: ManagerConfig;
  state: ManagerStateFile | null;
  managerAlive: boolean;
}): string {
  const lines: string[] = [];
  lines.push('TaskRelay Manager 状态');
  lines.push(`  配置文件: ${input.configPath}`);
  lines.push(`  Hub:      ${input.cfg.hub_url}`);
  if (input.state && input.managerAlive) {
    lines.push(`  Manager:  运行中（pid ${input.state.pid}，状态更新于 ${new Date(input.state.updated_at).toLocaleString()}）`);
  } else if (input.state) {
    lines.push(`  Manager:  未运行（残留状态文件，更新于 ${new Date(input.state.updated_at).toLocaleString()}）`);
  } else {
    lines.push('  Manager:  未运行（无状态文件）');
  }
  lines.push(`  Keys (${input.cfg.keys.length}):`);
  const byLabel = new Map((input.state?.workers ?? []).map((w) => [w.label, w]));
  for (const k of input.cfg.keys) {
    const w = byLabel.get(k.label);
    let workerText: string;
    if (!input.state) workerText = '未知（Manager 未运行）';
    else if (!w) workerText = '未拉起';
    else {
      workerText = WORKER_STATUS_TEXT[w.status] ?? w.status;
      if (w.restarts > 0) workerText += `（重启 ${w.restarts} 次）`;
    }
    lines.push(`    ${pad(k.label, 18)}${pad(maskToken(k.agent_token), 18)}${workerText}`);
  }
  return lines.join('\n');
}

export interface ManagerCliDeps {
  fetchImpl?: typeof fetch;
  out?: (line: string) => void;
  err?: (line: string) => void;
}

type LoadResult = { ok: true; cfg: ManagerConfig } | { ok: false; message: string };

/** manager.json 加载 + 校验（T-136 起导出：`taskrelay-agent status` 复用；文件不存在语义由调用方前置判定） */
export function loadManagerConfig(path: string): LoadResult {
  if (!existsSync(path)) {
    return { ok: false, message: `配置文件不存在: ${path}（先运行 manager-install.sh 安装 Manager）` };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    return { ok: false, message: `配置文件不可读: ${path}（${err instanceof Error ? err.message : String(err)}）` };
  }
  const res = validateManagerConfig(raw);
  if (!res.ok) return { ok: false, message: `配置校验失败: ${res.errors.join(', ')}` };
  return { ok: true, cfg: res.config };
}

/** manager-state.json 读取（与 config 同目录；不存在/不可解析 → null。T-136 起导出供 status 命令复用） */
export function readStateFile(configPath: string): ManagerStateFile | null {
  try {
    return parseStateFile(readFileSync(join(dirname(configPath), 'manager-state.json'), 'utf8'));
  } catch {
    return null;
  }
}

function runStatus(configPath: string, out: (s: string) => void, err: (s: string) => void): number {
  const loaded = loadManagerConfig(configPath);
  if (!loaded.ok) {
    err(loaded.message);
    return 1;
  }
  const state = readStateFile(configPath);
  const managerAlive = state !== null && isPidAlive(state.pid);
  out(renderManagerStatus({ configPath, cfg: loaded.cfg, state, managerAlive }));
  return 0;
}

async function runAddKey(
  configPath: string,
  label: string,
  token: string,
  deps: Required<Pick<ManagerCliDeps, 'fetchImpl' | 'out' | 'err'>>,
): Promise<number> {
  if (!LABEL_RE.test(label)) {
    deps.err(`label 不合法: ${label}（允许字符 A-Za-z0-9_.-，长度 1-64）`);
    return 1;
  }
  if (!TOKEN_RE.test(token)) {
    deps.err('token 格式不合法（须为 tr_ 前缀 + ≥20 位 [A-Za-z0-9_-]；Web Agents 页属主取回明文）');
    return 1;
  }
  const loaded = loadManagerConfig(configPath);
  if (!loaded.ok) {
    deps.err(loaded.message);
    return 1;
  }
  const existed = loaded.cfg.keys.some((k) => k.label === label);
  const next = upsertManagerKey(loaded.cfg, label, token);
  const res = validateManagerConfig(next);
  if (!res.ok) {
    deps.err(`写入被拒绝（新配置校验失败）: ${res.errors.join(', ')}`);
    deps.err('提示：新 key 需 defaults.allowed_workdirs / max_concurrency 底座或 key 级覆盖（高级项手改 manager.json）');
    return 1;
  }
  writeManagerConfigSafe(configPath, next);
  const { httpBase } = normalizeHub(next.hub_url);
  const probe = await probeAgentToken(httpBase, token, deps.fetchImpl);
  if (probe.status === 'rejected') {
    const rolledBack = restoreManagerConfigBackup(configPath);
    deps.err(`key 被 Hub 拒绝（401，token 无效或已在 Web 重置）；${rolledBack ? `已回滚 ${configPath}（自 .bak 恢复）` : '回滚失败：请手工核对'}`);
    return 1;
  }
  if (probe.status === 'unknown') {
    deps.err('警告：无法探测 key 有效性（Hub 不可达或非 2xx/401），条目已写入；Manager 对账闭环会持续复核');
  }
  let enriched = next;
  if (probe.status === 'valid' && probe.projectId !== undefined) {
    // 二次写入补齐 project_id（worker validateConfig 必需项；备份仍为改动前原始态）
    enriched = upsertManagerKey(next, label, token, probe.projectId);
    writeManagerConfigSafe(configPath, enriched, false);
  }
  deps.out(
    existed
      ? `已轮换 ${label} 的 key（覆盖旧 token，掩码 ${maskToken(token)}，备份 ${configPath}.bak）；Manager 热加载将重启对应 worker`
      : `已添加 key ${label}（掩码 ${maskToken(token)}，备份 ${configPath}.bak）；Manager 热加载将拉起 worker ${label}`,
  );
  if (probe.status === 'valid') {
    deps.out(probe.projectId !== undefined ? `key 有效性探测通过（200）；project_id=${probe.projectId} 已解析写入` : 'key 有效性探测通过（200）');
  }
  return 0;
}

function runRemoveKey(
  configPath: string,
  label: string,
  deps: Required<Pick<ManagerCliDeps, 'out' | 'err'>>,
): number {
  const loaded = loadManagerConfig(configPath);
  if (!loaded.ok) {
    deps.err(loaded.message);
    return 1;
  }
  if (!loaded.cfg.keys.some((k) => k.label === label)) {
    deps.err(`未找到 label ${label}（现有: ${loaded.cfg.keys.map((k) => k.label).join(', ')}）`);
    return 1;
  }
  if (loaded.cfg.keys.length === 1) {
    deps.err('不能删除最后一把 key（manager.json 校验要求至少一把）；如需停机请停止 Manager 服务（systemctl --user stop taskrelay-manager）');
    return 1;
  }
  const { config: next } = removeManagerKey(loaded.cfg, label);
  const res = validateManagerConfig(next);
  if (!res.ok) {
    deps.err(`删除被拒绝（新配置校验失败）: ${res.errors.join(', ')}`);
    return 1;
  }
  writeManagerConfigSafe(configPath, next);
  deps.out(`已删除 key ${label}（备份 ${configPath}.bak）；Manager 在运行中将热加载优雅停止该 worker（drain，不再重启）`);
  return 0;
}

/** CLI 编排入口（daemon/help 不在此处理）；返回进程退出码 */
export async function runManagerCli(cmd: ManagerCliCommand, deps: ManagerCliDeps = {}): Promise<number> {
  const out = deps.out ?? ((s: string) => console.log(s));
  const err = deps.err ?? ((s: string) => console.error(s));
  const fetchImpl = deps.fetchImpl ?? ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => fetch(input, init));
  switch (cmd.kind) {
    case 'status':
      return runStatus(cmd.configPath, out, err);
    case 'add-key':
      return runAddKey(cmd.configPath, cmd.label, cmd.token, { ...deps, fetchImpl, out, err });
    case 'remove-key':
      return runRemoveKey(cmd.configPath, cmd.label, { out, err });
    default:
      err(`不支持的操作: ${cmd.kind}`);
      return 2;
  }
}

