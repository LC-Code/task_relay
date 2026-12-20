import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface MaterializeResult {
  materialized: boolean;
  reason?: 'source_missing' | 'invalid_json';
}

/**
 * 用户自定义 Claude 配置源文件物化（SDK 无任意 --settings 入口）。
 * 写入 TaskRelay 自管根 <rootDir>/.claude/settings.json——SDK projectConfigRoot 项目级 source 读取处；
 * **不触碰用户 ~/.claude/settings.json**（自管路径无需备份/恢复语义）；
 * 原子写（temp + rename）消除崩溃窗口：settings.json 要么旧要么新，绝不缺失。
 */
export function materializeClaudeSettings(
  sourcePath: string,
  rootDir: string = join(homedir(), '.taskrelay', 'claude-root'),
): MaterializeResult {
  if (!existsSync(sourcePath)) return { materialized: false, reason: 'source_missing' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(sourcePath, 'utf8'));
  } catch {
    return { materialized: false, reason: 'invalid_json' };
  }
  if (typeof parsed !== 'object' || parsed === null) return { materialized: false, reason: 'invalid_json' };
  const dir = join(rootDir, '.claude');
  mkdirSync(dir, { recursive: true });
  const target = join(dir, 'settings.json');
  const tmp = join(dir, `settings.json.tmp-${process.pid}`);
  writeFileSync(tmp, `${JSON.stringify(parsed, null, 2)}\n`);
  renameSync(tmp, target);
  return { materialized: true };
}