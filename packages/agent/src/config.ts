import { readFileSync } from 'node:fs';
import { PERMISSION_MODES } from '@taskrelay/shared';

/**
 * Agent 配置（client-connection §1.2）。
 * 段感知白名单 + scheme 强校验 + bypass 非 root 强制（security C1/H2）。
 */

export interface AgentConfig {
  hub_url: string;
  agent_token: string;
  project_id: number;
  allowed_workdirs: string[];
  max_concurrency: number;
  permission_mode: 'bypass' | 'dontAsk' | 'acceptEdits';
  task_timeout_s: number;
  /** 活性熔断阈值（秒，T-102 双轨超时）：距最近一条 SDK 消息持续静默超该时长 → abort +
   *  fail{idle_timeout}；缺省 600（shared DEFAULT_IDLE_TIMEOUT_S）。活性轨道只管「执行器失联」，
   *  墙钟（task_timeout_s）降级为防空转死循环的兜底上限——活跃推进的任务不受墙钟误杀以外的
   *  限制（墙钟仍绝对生效）。 */
  idle_timeout_s?: number;
  /** 单任务预算上限（USD）；缺省 = 不限预算（不向执行器传 --max-budget-usd）。显式设置时须为正数 */
  max_budget_usd?: number;
  sandbox_enabled?: boolean;
  /** 自定义 Claude 配置源文件（如 setting-qwen.json）；cli 启动时物化到 ~/.claude/settings.json */
  claude_settings_file?: string;
  /** SDK skills 选项：'all' 或名单（启用 ~/.claude/skills 与插件 skill） */
  claude_skills?: 'all' | string[];
  /** SDK 本地插件目录列表（marketplace 插件指向其安装目录） */
  claude_plugins?: string[];
  /** SDK mcpServers 透传表 */
  claude_mcp?: Record<string, unknown>;
  /** 指向本地 claude CLI 可执行文件（SDK pathToClaudeCodeExecutable 选项；缺省用 SDK 内置同版本原生 CLI） */
  claude_executable?: string;
  /** 追加 CLI 参数（SDK extraArgs 选项） */
  claude_extra_args?: string[];
  /** settings 由安装器从中枢生成（claude-root 已就位）；cli 仅传 projectConfigRoot，不再启动时物化 */
  claude_settings_managed?: boolean;
  /** 执行器后端：cli（默认，直接 spawn 原生 CLI + stream-json）| sdk（SDK 控制通道） */
  executor_backend?: 'cli' | 'sdk';
  /** 自定义 CLI 二进制路径（缺省：SDK 捆绑平台包原生二进制 → PATH claude） */
  claude_cli_path?: string;
  /** 附件缓存容量上限 MB（T-113 LRU 逐出阈值）；缺省 200（DEFAULT_ATTACH_CACHE_MAX_MB）。须为正数 */
  attach_cache_max_mb?: number;
  /** T-131 本地仓库路径自报（机器本地事实：本 agent 注册对应仓库在本机的绝对路径）。
   *  启动后经 REST 上报 hub（POST /api/agent/repo-path，弱校验警告随行）；派发取值链
   *  Web 覆盖 ?? 本自报值 ?? project.repo_path 的中枢位。缺省 = 不自报（hub 回落项目级回退） */
  repo_path?: string;
}

export function segmentAwareContains(root: string, target: string): boolean {
  const r = root.endsWith('/') ? root.slice(0, -1) : root;
  const t = target.endsWith('/') ? target.slice(0, -1) : target;
  return t === r || t.startsWith(`${r}/`);
}

export function assertWorkdirAllowed(target: string, roots: readonly string[]): void {
  if (!roots.some((root) => segmentAwareContains(root, target))) {
    throw new Error('workdir_not_allowed');
  }
}

export interface ValidateEnv {
  isRoot?: boolean;
}

export type ValidateResult = { ok: true; config: AgentConfig } | { ok: false; errors: string[] };

const TOKEN_RE = /^tr_[A-Za-z0-9_-]{20,}$/;
const LOOPBACK = /^(ws:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?)/;

export function validateConfig(raw: unknown, env: ValidateEnv = {}): ValidateResult {
  const errors: string[] = [];
  if (typeof raw !== 'object' || raw === null) return { ok: false, errors: ['config_not_object'] };
  const c = raw as Record<string, unknown>;
  const hubUrl = typeof c.hub_url === 'string' ? c.hub_url : '';
  if (!hubUrl.startsWith('wss://') && !(hubUrl.startsWith('ws://') && LOOPBACK.test(hubUrl))) {
    errors.push('hub_url_scheme');
  }
  if (typeof c.agent_token !== 'string' || !TOKEN_RE.test(c.agent_token)) errors.push('agent_token');
  if (typeof c.project_id !== 'number' || !Number.isInteger(c.project_id) || c.project_id < 0) errors.push('project_id');
  if (!Array.isArray(c.allowed_workdirs) || c.allowed_workdirs.length === 0 || !c.allowed_workdirs.every((d) => typeof d === 'string' && d.length > 0)) {
    errors.push('allowed_workdirs');
  }
  if (typeof c.max_concurrency !== 'number' || c.max_concurrency < 1 || c.max_concurrency > 8) errors.push('max_concurrency');
  if (typeof c.permission_mode !== 'string' || !(PERMISSION_MODES as readonly string[]).includes(c.permission_mode)) errors.push('permission_mode');
  if (typeof c.task_timeout_s !== 'number' || c.task_timeout_s <= 0) errors.push('task_timeout_s');
  if (c.idle_timeout_s !== undefined && (typeof c.idle_timeout_s !== 'number' || !Number.isInteger(c.idle_timeout_s) || c.idle_timeout_s <= 0)) {
    errors.push('idle_timeout_s');
  }
  if (c.max_budget_usd !== undefined && (typeof c.max_budget_usd !== 'number' || c.max_budget_usd <= 0)) {
    errors.push('max_budget_usd');
  }
  if (c.claude_settings_file !== undefined && (typeof c.claude_settings_file !== 'string' || c.claude_settings_file.length === 0)) {
    errors.push('claude_settings_file');
  }
  if (
    c.claude_skills !== undefined &&
    c.claude_skills !== 'all' &&
    !(Array.isArray(c.claude_skills) && c.claude_skills.every((s) => typeof s === 'string' && s.length > 0))
  ) {
    errors.push('claude_skills');
  }
  if (c.claude_plugins !== undefined && !(Array.isArray(c.claude_plugins) && c.claude_plugins.every((s) => typeof s === 'string' && s.length > 0))) {
    errors.push('claude_plugins');
  }
  if (c.claude_mcp !== undefined && (typeof c.claude_mcp !== 'object' || c.claude_mcp === null || Array.isArray(c.claude_mcp))) {
    errors.push('claude_mcp');
  }
  if (c.claude_executable !== undefined && (typeof c.claude_executable !== 'string' || c.claude_executable.length === 0)) {
    errors.push('claude_executable');
  }
  if (c.claude_extra_args !== undefined && !(Array.isArray(c.claude_extra_args) && c.claude_extra_args.every((s) => typeof s === 'string'))) {
    errors.push('claude_extra_args');
  }
  if (c.claude_settings_managed !== undefined && typeof c.claude_settings_managed !== 'boolean') {
    errors.push('claude_settings_managed');
  }
  if (c.executor_backend !== undefined && c.executor_backend !== 'cli' && c.executor_backend !== 'sdk') {
    errors.push('executor_backend');
  }
  if (c.claude_cli_path !== undefined && (typeof c.claude_cli_path !== 'string' || c.claude_cli_path.length === 0)) {
    errors.push('claude_cli_path');
  }
  if (
    c.attach_cache_max_mb !== undefined &&
    (typeof c.attach_cache_max_mb !== 'number' || !Number.isFinite(c.attach_cache_max_mb) || c.attach_cache_max_mb <= 0)
  ) {
    errors.push('attach_cache_max_mb');
  }
  // T-131 本地路径自报：字符串级校验（不做盘符/平台格式假设；存在性/git/remote 匹配为弱校验运行时判）
  if (c.repo_path !== undefined && (typeof c.repo_path !== 'string' || c.repo_path.trim() === '')) {
    errors.push('repo_path');
  }
  if (c.permission_mode === 'bypass' && env.isRoot === true) errors.push('bypass_requires_non_root');
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    config: {
      hub_url: hubUrl,
      agent_token: c.agent_token as string,
      project_id: c.project_id as number,
      allowed_workdirs: c.allowed_workdirs as string[],
      max_concurrency: c.max_concurrency as number,
      permission_mode: c.permission_mode as AgentConfig['permission_mode'],
      task_timeout_s: c.task_timeout_s as number,
      idle_timeout_s: typeof c.idle_timeout_s === 'number' ? c.idle_timeout_s : undefined,
      max_budget_usd: typeof c.max_budget_usd === 'number' ? c.max_budget_usd : undefined,
      sandbox_enabled: c.sandbox_enabled === true,
      claude_settings_file: typeof c.claude_settings_file === 'string' ? c.claude_settings_file : undefined,
      claude_skills: c.claude_skills as AgentConfig['claude_skills'],
      claude_plugins: Array.isArray(c.claude_plugins) ? (c.claude_plugins as string[]) : undefined,
      claude_mcp:
        typeof c.claude_mcp === 'object' && c.claude_mcp !== null && !Array.isArray(c.claude_mcp)
          ? (c.claude_mcp as Record<string, unknown>)
          : undefined,
      claude_executable: typeof c.claude_executable === 'string' ? c.claude_executable : undefined,
      claude_extra_args: Array.isArray(c.claude_extra_args) ? (c.claude_extra_args as string[]) : undefined,
      claude_settings_managed: c.claude_settings_managed === true,
      executor_backend: c.executor_backend === 'sdk' ? 'sdk' : 'cli',
      claude_cli_path: typeof c.claude_cli_path === 'string' ? c.claude_cli_path : undefined,
      attach_cache_max_mb: typeof c.attach_cache_max_mb === 'number' ? c.attach_cache_max_mb : undefined,
      repo_path: typeof c.repo_path === 'string' ? c.repo_path : undefined,
    },
  };
}

export function loadConfig(path: string): ValidateResult {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return { ok: false, errors: ['config_unreadable'] };
  }
  return validateConfig(raw, { isRoot: typeof process.getuid === 'function' ? process.getuid() === 0 : false });
}