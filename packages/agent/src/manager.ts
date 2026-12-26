import { readFileSync, writeFileSync, mkdirSync, existsSync, statSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PERMISSION_MODES } from '@taskrelay/shared';
import { normalizeHub } from './hub-url.js';
import { loadEnvFile } from './env-file.js';

/**
 * 机器级 Manager（T-131 安装形态收敛）：一机装一次，集中持有本机 key 组
 * （每个机器×项目注册一把独立 key，同项目两机 = 两条注册 = 两把 key），
 * 按 key 拉起/对账 worker（复用 cli.ts 单 agent daemon），连接、凭据生命周期与升级统一治理。
 *
 * 配置 ~/.taskrelay/manager.json：
 *   { hub_url, defaults: {allowed_workdirs, max_concurrency, permission_mode, task_timeout_s, ...},
 *     keys: [{label, agent_token, allowed_workdirs?, max_concurrency?}] }
 * worker config 落 ~/.taskrelay/workers/<label>/config.json（Manager 生成：hub_url/agent_token +
 * defaults 底座 + key 级覆盖），worker = spawn 同包 dist/cli.js（TASKRELAY_MANAGER=1 注入升级重启钩子）。
 *
 * 治理闭环：
 * - 监督：worker exit → 退避重启（1s→30s 封顶）；exit 75 = 升级换包 → 立即重启全部 worker
 *   （机器级 dist 共享，升级影响同机全 worker）；
 * - 热加载：轮询 manager.json mtime（1s + 变更即重载）：加 key → 拉起；删 key → 停 worker；
 *   token 变更 → 重启 worker（凭据轮换）；
 * - key 对账：每 60s 按 token 探 install-config：401 = key 失效（Web 重置后）→ 停 worker + 告警
 *   （等新 key 注入 manager.json；网络错误不动作防误杀）；
 * - 关停：SIGINT/SIGTERM → 停全部 worker 后退出。
 */

export interface ManagerKey {
  /** 本机标识（worker 配置目录名；同机唯一） */
  label: string;
  /** Agent key（机器×项目注册一把；Web 重置后更新此处轮换） */
  agent_token: string;
  /** 覆盖 defaults.allowed_workdirs（白名单门禁；缺省回落 defaults） */
  allowed_workdirs?: string[];
  max_concurrency?: number;
}

export interface ManagerConfig {
  hub_url: string;
  /** worker config 底座（cli.ts validateConfig 必需集 + 可选项透传） */
  defaults?: Record<string, unknown>;
  keys: ManagerKey[];
}

export type ValidateResult = { ok: true; config: ManagerConfig } | { ok: false; errors: string[] };

const TOKEN_RE = /^tr_[A-Za-z0-9_-]{20,}$/;
const LABEL_RE = /^[A-Za-z0-9_.-]{1,64}$/;

function validWorkdirs(v: unknown): boolean {
  return Array.isArray(v) && v.length > 0 && v.every((d) => typeof d === 'string' && d.length > 0);
}
function validConcurrency(v: unknown): boolean {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 8;
}
function validPermissionMode(v: unknown): boolean {
  return typeof v === 'string' && (PERMISSION_MODES as readonly string[]).includes(v);
}
function validTimeout(v: unknown): boolean {
  return typeof v === 'number' && v > 0;
}

export function validateManagerConfig(raw: unknown): ValidateResult {
  const errors: string[] = [];
  if (typeof raw !== 'object' || raw === null) return { ok: false, errors: ['config_not_object'] };
  const c = raw as Record<string, unknown>;
  const hubUrl = typeof c.hub_url === 'string' ? c.hub_url : '';
  try {
    const u = new URL(hubUrl);
    if (u.protocol !== 'wss:' && !(u.protocol === 'ws:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname))) {
      errors.push('hub_url_scheme');
    }
  } catch {
    errors.push('hub_url_scheme');
  }
  if (c.defaults !== undefined && (typeof c.defaults !== 'object' || c.defaults === null || Array.isArray(c.defaults))) {
    errors.push('defaults');
  }
  const defaults = (typeof c.defaults === 'object' && c.defaults !== null && !Array.isArray(c.defaults)
    ? c.defaults
    : {}) as Record<string, unknown>;
  if (!Array.isArray(c.keys) || c.keys.length === 0) errors.push('keys');
  else {
    const labels = new Set<string>();
    (c.keys as unknown[]).forEach((k, i) => {
      if (typeof k !== 'object' || k === null) {
        errors.push(`keys[${i}]`);
        return;
      }
      const key = k as Record<string, unknown>;
      if (typeof key.label !== 'string' || !LABEL_RE.test(key.label)) errors.push(`keys[${i}].label`);
      else if (labels.has(key.label)) errors.push(`keys[${i}].label_duplicate`);
      else labels.add(key.label);
      if (typeof key.agent_token !== 'string' || !TOKEN_RE.test(key.agent_token)) errors.push(`keys[${i}].agent_token`);
      if (key.allowed_workdirs !== undefined && !validWorkdirs(key.allowed_workdirs)) errors.push(`keys[${i}].allowed_workdirs`);
      if (key.max_concurrency !== undefined && !validConcurrency(key.max_concurrency)) errors.push(`keys[${i}].max_concurrency`);
      // worker validateConfig 必需集：key 覆盖 ?? defaults 底座，两者皆缺 → worker 起不来
      const wd = key.allowed_workdirs ?? defaults.allowed_workdirs;
      if (!validWorkdirs(wd)) errors.push(`keys[${i}].allowed_workdirs_effective`);
      const mc = key.max_concurrency ?? defaults.max_concurrency;
      if (!validConcurrency(mc)) errors.push(`keys[${i}].max_concurrency_effective`);
      if (!validPermissionMode(defaults.permission_mode)) errors.push(`defaults.permission_mode`);
      if (!validTimeout(defaults.task_timeout_s)) errors.push(`defaults.task_timeout_s`);
    });
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, config: raw as ManagerConfig };
}

/** worker config 生成：hub_url/agent_token + defaults 底座 + key 级覆盖 */
export function buildWorkerConfig(cfg: ManagerConfig, key: ManagerKey): Record<string, unknown> {
  const defaults = (cfg.defaults ?? {}) as Record<string, unknown>;
  return {
    ...defaults,
    hub_url: cfg.hub_url,
    agent_token: key.agent_token,
    allowed_workdirs: key.allowed_workdirs ?? defaults.allowed_workdirs,
    ...(key.max_concurrency !== undefined ? { max_concurrency: key.max_concurrency } : {}),
  };
}

/** 退避序列：1s,2s,4s,...,30s 封顶 */
export function backoffDelay(restarts: number): number {
  return Math.min(1000 * 2 ** Math.max(0, restarts - 1), 30_000);
}

/** 升级换包退出码（cli.ts restartImpl 注入专用码）：Manager 见码立即重启全部 worker */
export const UPGRADE_RESTART_EXIT_CODE = 75;

export interface ManagerProc {
  on(ev: 'exit', cb: (code: number | null) => void): void;
  kill(): void;
}

export type SpawnLike = (cmd: string, args: readonly string[], opts: { env: Record<string, string> }) => ManagerProc;

const defaultSpawn: SpawnLike = (cmd, args, opts) => {
  const p = spawn(cmd, args, { env: opts.env, stdio: 'inherit' });
  return { on: (ev, cb) => p.on(ev, cb), kill: () => p.kill() };
};

const realFetch: typeof fetch = (input, init) => fetch(input, init);

export interface ManagerDeps {
  spawnImpl?: SpawnLike;
  fetchImpl?: typeof fetch;
  /** 对账与热加载轮询间隔（ms；测试可缩短） */
  reconcileIntervalMs?: number;
  watchIntervalMs?: number;
  log?: (msg: string) => void;
}

interface WorkerState {
  label: string;
  token: string;
  proc: ManagerProc | null;
  restarts: number;
  invalid: boolean;
  stopping: boolean;
}

export class ManagerController {
  private workers = new Map<string, WorkerState>();
  private cfg: ManagerConfig;
  private confDir: string;
  private deps: Required<Pick<ManagerDeps, 'spawnImpl' | 'fetchImpl' | 'reconcileIntervalMs' | 'watchIntervalMs' | 'log'>>;
  private reconcileTimer: NodeJS.Timeout | null = null;
  private watchTimer: NodeJS.Timeout | null = null;
  private lastMtimeMs = 0;
  private shuttingDown = false;
  private signalHooksInstalled = false;

  constructor(cfg: ManagerConfig, confDir: string, deps: ManagerDeps = {}) {
    this.cfg = cfg;
    this.confDir = confDir;
    this.deps = {
      spawnImpl: deps.spawnImpl ?? defaultSpawn,
      fetchImpl: deps.fetchImpl ?? realFetch,
      reconcileIntervalMs: deps.reconcileIntervalMs ?? 60_000,
      watchIntervalMs: deps.watchIntervalMs ?? 1_000,
      log: deps.log ?? ((m) => console.error(`[taskrelay-manager] ${m}`)),
    };
  }

  get workerLabels(): string[] {
    return [...this.workers.keys()];
  }

  isInvalid(label: string): boolean {
    return this.workers.get(label)?.invalid ?? false;
  }

  start(): void {
    for (const key of this.cfg.keys) this.spawnWorker(key);
    this.reconcileTimer = setInterval(() => void this.reconcile(), this.deps.reconcileIntervalMs);
    this.watchTimer = setInterval(() => this.pollWatch(), this.deps.watchIntervalMs);
    if (!this.signalHooksInstalled) {
      this.signalHooksInstalled = true;
      for (const sig of ['SIGINT', 'SIGTERM'] as const) {
        process.once(sig, () => void this.shutdown());
      }
    }
    this.deps.log(`manager started with ${this.cfg.keys.length} key(s): ${this.cfg.keys.map((k) => k.label).join(', ')}`);
  }

  /** 热加载入口：diff 旧新 key 组——加→拉起、删→停、token 变→重启（凭据轮换） */
  reload(next: ManagerConfig): void {
    const nextKeys = new Map(next.keys.map((k) => [k.label, k]));
    for (const [label, w] of [...this.workers]) {
      const nk = nextKeys.get(label);
      if (!nk) {
        this.stopWorker(w);
        this.workers.delete(label);
        this.deps.log(`worker ${label} removed (key dropped from manager.json)`);
        continue;
      }
      if (nk.agent_token !== w.token) {
        this.deps.log(`worker ${label} token rotated; restarting worker`);
        this.stopWorker(w);
        this.workers.delete(label);
        this.spawnWorker(nk);
      }
    }
    for (const [label, nk] of nextKeys) {
      if (!this.workers.has(label)) this.spawnWorker(nk);
    }
    this.cfg = next;
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    if (this.reconcileTimer) clearInterval(this.reconcileTimer);
    if (this.watchTimer) clearInterval(this.watchTimer);
    this.reconcileTimer = null;
    this.watchTimer = null;
    for (const w of this.workers.values()) this.stopWorker(w);
    this.workers.clear();
    this.deps.log('manager shutting down; all workers stopped');
  }

  /** key 对账：按 token 探 install-config；401 = key 失效（Web 重置轮换后）→ 停 worker 告警待新 key */
  async reconcile(): Promise<void> {
    const { httpBase } = normalizeHub(this.cfg.hub_url);
    for (const w of this.workers.values()) {
      if (w.invalid) continue;
      let status: number;
      try {
        const r = await this.deps.fetchImpl(`${httpBase}/api/agent/install-config`, {
          headers: { authorization: `Bearer ${w.token}` },
        });
        status = r.status;
      } catch {
        continue; // 网络错误不动作（防误杀）；下轮再探
      }
      if (status === 401) {
        w.invalid = true;
        this.stopWorker(w);
        this.deps.log(`worker ${w.label} key rejected (401, reset on Web?): worker paused until new key injected`);
      }
    }
  }

  /** 热加载轮询（mtime 变更即重载；测试可直接调 pollWatch 或 reload） */
  pollWatch(): void {
    const path = join(this.confDir, 'manager.json');
    try {
      const mtime = statSync(path).mtimeMs;
      if (mtime !== this.lastMtimeMs) {
        this.lastMtimeMs = mtime;
        this.reloadFromFile();
      }
    } catch {
      /* 配置不可读：保持现状（启动时已校验过一份） */
    }
  }

  private reloadFromFile(): void {
    try {
      const raw = JSON.parse(readFileSync(join(this.confDir, 'manager.json'), 'utf8')) as unknown;
      const res = validateManagerConfig(raw);
      if (!res.ok) {
        this.deps.log(`manager.json reload rejected (${res.errors.join(', ')}); keeping previous key set`);
        return;
      }
      this.reload(res.config);
    } catch (err) {
      this.deps.log(`manager.json reload unreadable: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private spawnWorker(key: ManagerKey): void {
    if (this.shuttingDown) return;
    const dir = join(this.confDir, 'workers', key.label);
    mkdirSync(dir, { recursive: true });
    const configPath = join(dir, 'config.json');
    writeFileSync(configPath, `${JSON.stringify(buildWorkerConfig(this.cfg, key), null, 2)}\n`);
    const cliEntry = join(dirname(fileURLToPath(import.meta.url)), 'cli.js');
    const proc = this.deps.spawnImpl(process.execPath, [cliEntry, configPath], {
      env: { ...process.env, TASKRELAY_MANAGER: '1' } as Record<string, string>,
    });
    const w: WorkerState = { label: key.label, token: key.agent_token, proc, restarts: 0, invalid: false, stopping: false };
    this.workers.set(key.label, w);
    proc.on('exit', (code) => this.onWorkerExit(w, key, code));
  }

  private onWorkerExit(w: WorkerState, key: ManagerKey, code: number | null): void {
    w.proc = null;
    if (this.shuttingDown || w.stopping || w.invalid) return;
    if (code === UPGRADE_RESTART_EXIT_CODE) {
      // 升级换包（机器级 dist 共享）：停全部 worker 后统一重启载入新包；
      // 旧 WorkerState 标记 stopping——其 kill 触发的 exit 回调不再个体重启（防双拉竞态）
      this.deps.log(`worker ${w.label} exited for upgrade swap; restarting all workers`);
      for (const other of this.workers.values()) {
        other.stopping = true;
        other.proc?.kill();
        other.proc = null;
      }
      setTimeout(() => {
        for (const k of this.cfg.keys) this.spawnWorker(k);
      }, 300);
      return;
    }
    w.restarts += 1;
    const delay = backoffDelay(w.restarts);
    this.deps.log(`worker ${w.label} exited (code ${code ?? 'null'}); restart in ${delay}ms (#${w.restarts})`);
    setTimeout(() => {
      if (this.shuttingDown || w.invalid) return;
      if (this.workers.get(w.label) !== w) return; // 热加载已替换该 worker
      this.spawnWorker(key);
    }, delay);
  }

  private stopWorker(w: WorkerState): void {
    w.stopping = true;
    w.proc?.kill();
    w.proc = null;
  }
}

/** Manager 入口：config 路径 argv[2] 或 ~/.taskrelay/manager.json（bin 守护：仅直接执行时跑） */
export async function main(): Promise<void> {
  const cfgPath = process.argv[2] ?? `${process.env.HOME ?? ''}/.taskrelay/manager.json`;
  if (!existsSync(cfgPath)) {
    console.error(`[taskrelay-manager] config not found at ${cfgPath}`);
    process.exit(1);
  }
  const confDir = dirname(cfgPath);
  for (const [k, v] of Object.entries(loadEnvFile(confDir))) {
    if (process.env[k] === undefined) process.env[k] = v;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(cfgPath, 'utf8'));
  } catch {
    console.error(`[taskrelay-manager] config unreadable at ${cfgPath}`);
    process.exit(1);
  }
  const res = validateManagerConfig(raw);
  if (!res.ok) {
    console.error(`[taskrelay-manager] config invalid at ${cfgPath}: ${res.errors.join(', ')}`);
    process.exit(1);
  }
  const controller = new ManagerController(res.config, confDir);
  controller.start();
}

// bin 入口守护：仅 `node dist/manager.js` 直接执行时启动（vitest import 不触发）
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main();
}