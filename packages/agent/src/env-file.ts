import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export type EnvMap = Record<string, string>;

const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** 极简 dotenv 解析：注释/空行/非法行跳过；值剥成对引号；不做变量展开 */
export function parseEnvFile(text: string): EnvMap {
  const out: EnvMap = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!KEY_RE.test(key)) continue;
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

/** 读取 confDir/anthropic.env（约定路径，安装器 --env-file 物化处）；缺失/读失败 → 空对象 */
export function loadEnvFile(confDir: string): EnvMap {
  const p = join(confDir, 'anthropic.env');
  if (!existsSync(p)) return {};
  try {
    return parseEnvFile(readFileSync(p, 'utf8'));
  } catch {
    return {};
  }
}