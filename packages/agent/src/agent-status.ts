import { existsSync, readFileSync } from 'node:fs';
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { isPidAlive, loadManagerConfig, readStateFile, renderManagerStatus } from './manager-cli.js';
import type { ManagerConfig, ManagerStateFile } from './manager.js';

/**
 * `taskrelay-agent status` 子命令（T-136）：机器侧自查本机 Agent 运行形态与状态。
 *
 * 纯本地判定（YAGNI：不查 Hub、不要 token）——读 `~/.taskrelay/` 落盘状态文件：
 * - Manager 托管形态：`manager.json` + `manager-state.json`（复用 manager-cli 的加载/解析/
 *   pid 活性判定与状态渲染，与 `taskrelay-manager` 无参输出同源）；
 * - 独立 daemon：`agent-state.json`（daemon 启动时落盘，与 manager-state.json 同模式；
 *   跨平台不依赖 systemd/launchd/任务计划程序），pid 活性判定运行/已停止；
 * - 两者同机并存 → 两段都呈现；皆无 → 「未发现运行形态」提示（退出码 1）。
 */

/** 独立/worker daemon 运行时状态（agent-state.json 落盘形态；daemon 启动时写入） */
export interface AgentStateFile {
  pid: number;
  hub_url: string;
  project_id: number;
  version: string;
  updated_at: number;
}

/** agent-state.json 解析（宽松校验：必需键齐备且类型正确；畸形/非 JSON → null） */
export function parseAgentStateFile(rawText: string): AgentStateFile | null {
  try {
    const raw = JSON.parse(rawText) as unknown;
    if (typeof raw !== 'object' || raw === null) return null;
    const s = raw as Record<string, unknown>;
    if (
      typeof s.pid !== 'number' ||
      typeof s.hub_url !== 'string' ||
      typeof s.project_id !== 'number' ||
      typeof s.version !== 'string' ||
      typeof s.updated_at !== 'number'
    ) {
      return null;
    }
    return raw as AgentStateFile;
  } catch {
    return null;
  }
}

/** 运行状态落盘（best-effort，与 manager.ts writeStateFile 同语义）：写失败仅影响 status 展示，不中断 daemon */
export function writeAgentStateFile(path: string, state: AgentStateFile): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  } catch {
    /* 状态文件写失败静默（监督主流程不依赖它） */
  }
}

/** Manager 段采集结果：absent=本机无 manager.json（独立形态机器属正常）；error=存在但不可读/校验失败 */
export type ManagerSection =
  | { kind: 'absent' }
  | { kind: 'error'; message: string }
  | { kind: 'ok'; configPath: string; cfg: ManagerConfig; state: ManagerStateFile | null; alive: boolean };

/** 独立 daemon 段采集结果：absent=无 agent-state.json；error=存在但不可解析 */
export type StandaloneSection =
  | { kind: 'absent' }
  | { kind: 'error'; message: string }
  | { kind: 'ok'; statePath: string; state: AgentStateFile; alive: boolean };

export interface AgentStatusRenderInput {
  manager: ManagerSection;
  standalone: StandaloneSection;
}

/** 从配置目录（缺省 ~/.taskrelay）采集两段形态（纯读，无副作用） */
export function collectAgentStatus(confDir: string): AgentStatusRenderInput {
  const managerPath = join(confDir, 'manager.json');
  const statePath = join(confDir, 'agent-state.json');

  let manager: ManagerSection = { kind: 'absent' };
  if (existsSync(managerPath)) {
    const loaded = loadManagerConfig(managerPath);
    if (!loaded.ok) manager = { kind: 'error', message: loaded.message };
    else {
      const state = readStateFile(managerPath);
      manager = { kind: 'ok', configPath: managerPath, cfg: loaded.cfg, state, alive: state !== null && isPidAlive(state.pid) };
    }
  }

  let standalone: StandaloneSection = { kind: 'absent' };
  if (existsSync(statePath)) {
    let raw = '';
    try {
      raw = readFileSync(statePath, 'utf8');
    } catch {
      raw = '';
    }
    const state = parseAgentStateFile(raw);
    standalone =
      state === null
        ? { kind: 'error', message: `状态文件不可读: ${statePath}（损坏或权限不足）` }
        : { kind: 'ok', statePath, state, alive: isPidAlive(state.pid) };
  }

  return { manager, standalone };
}

/** 状态渲染（纯函数）：Manager 段复用 renderManagerStatus（与 taskrelay-manager 无参输出同源）；
 *  独立段呈现 pid 活性（运行中 / 已停止·残留状态文件）；两段皆无 → 单行未发现提示 */
export function renderAgentStatus(input: AgentStatusRenderInput): string {
  const blocks: string[] = [];
  if (input.manager.kind === 'ok') {
    blocks.push(
      renderManagerStatus({
        configPath: input.manager.configPath,
        cfg: input.manager.cfg,
        state: input.manager.state,
        managerAlive: input.manager.alive,
      }),
    );
  } else if (input.manager.kind === 'error') {
    blocks.push(`Manager 托管形态\n  ${input.manager.message}`);
  }
  if (input.standalone.kind === 'ok') {
    const sec = input.standalone;
    const s = sec.state;
    const lines = ['独立 daemon', `  状态文件: ${sec.statePath}`];
    lines.push(
      sec.alive
        ? `  Daemon:    运行中（pid ${s.pid}，Hub ${s.hub_url}，项目 ${s.project_id}，版本 ${s.version}，启动于 ${new Date(s.updated_at).toLocaleString()}）`
        : `  Daemon:    已停止（残留状态文件，pid ${s.pid}，更新于 ${new Date(s.updated_at).toLocaleString()}）`,
    );
    blocks.push(lines.join('\n'));
  } else if (input.standalone.kind === 'error') {
    blocks.push(`独立 daemon\n  ${input.standalone.message}`);
  }
  if (blocks.length === 0) {
    return '本机未发现 Agent 运行形态：无 manager.json（Manager 托管）也无 agent-state.json（独立 daemon）';
  }
  return blocks.join('\n\n');
}

export interface AgentStatusCliDeps {
  /** 配置目录（缺省 `<HOME>/.taskrelay`；测试注入临时目录） */
  confDir?: string;
  out?: (line: string) => void;
  err?: (line: string) => void;
}

/** CLI 编排入口：返回进程退出码（0 = 至少呈现一种形态；1 = 本机未发现任何形态） */
export function runAgentStatusCommand(deps: AgentStatusCliDeps = {}): number {
  const out = deps.out ?? ((s: string) => console.log(s));
  const err = deps.err ?? ((s: string) => console.error(s));
  const confDir = deps.confDir ?? `${process.env.HOME || homedir()}/.taskrelay`;
  try {
    const input = collectAgentStatus(confDir);
    out(renderAgentStatus(input));
    return input.manager.kind === 'absent' && input.standalone.kind === 'absent' ? 1 : 0;
  } catch (e) {
    err(`状态查询失败: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}