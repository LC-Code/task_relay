import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Agent 版本真实化（docs/agent-upgrade.md §3）：弃用硬编码，构建期注入。
 * 解析链（moduleDir 缺省 = 本模块所在目录）：
 * 1. `<moduleDir>/version.json`——构建产物（scripts/gen-version.mjs 生成：{ version, sha? }，
 *    sha = BUILD_SHA 构建参数或 git 短 SHA，仅供排查不参与比较）；
 * 2. `<moduleDir>/../package.json`——开发源码模式（tsx src/cli.ts，dist 未生成）或安装树回落；
 * 3. '0.0.0' 兜底（正常安装不应出现）。
 */

export interface AgentVersionInfo {
  version: string;
  /** 构建期注入的 git 短 SHA（可选；展示形态 x.y.z+sha） */
  sha?: string;
}

export function readVersionInfo(moduleDir?: string): AgentVersionInfo | null {
  const dir = moduleDir ?? dirname(fileURLToPath(import.meta.url));
  try {
    const v = JSON.parse(readFileSync(join(dir, 'version.json'), 'utf8')) as { version?: unknown; sha?: unknown };
    if (typeof v.version === 'string' && v.version) {
      return { version: v.version, ...(typeof v.sha === 'string' && v.sha ? { sha: v.sha } : {}) };
    }
  } catch {
    /* 未生成（开发源码模式）或损坏 → 回落 package.json */
  }
  try {
    const p = JSON.parse(readFileSync(join(dir, '..', 'package.json'), 'utf8')) as { version?: unknown };
    if (typeof p.version === 'string' && p.version) return { version: p.version };
  } catch {
    /* 兜底 */
  }
  return null;
}

/** hello 上报版本（x.y.z[+sha]；共享比较语义剥离 +sha，见 shared/version.ts） */
export function readAgentVersion(moduleDir?: string): string {
  const info = readVersionInfo(moduleDir);
  if (!info) return '0.0.0';
  return info.sha ? `${info.version}+${info.sha}` : info.version;
}