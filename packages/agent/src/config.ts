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
  max_budget_usd: number;
  sandbox_enabled?: boolean;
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
  if (typeof c.max_budget_usd !== 'number' || c.max_budget_usd < 0) errors.push('max_budget_usd');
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
      max_budget_usd: c.max_budget_usd as number,
      sandbox_enabled: c.sandbox_enabled === true,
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