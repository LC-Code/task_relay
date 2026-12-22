import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * 升级基线（docs/agent-upgrade.md §3）：hub 基线 = 自己下发 tarball 的 VERSION 文件。
 * 镜像构建期生成（= agent 包版本 [+BUILD_SHA 短 SHA]，与 tarball 内 VERSION 同源）；
 * 缺失（开发源码运行 / 旧镜像）→ null——基线比对退化为 unknown，不妄判最新/落后。
 */

/** 安装产物目录（与 install/routes.ts 同源；测试经 INSTALLER_DIR 注入 fixture） */
export function installerDir(): string {
  return process.env.INSTALLER_DIR ?? '/opt/installer';
}

/** 读基线版本（x.y.z[+sha]；文件缺失/为空/不可读 → null）。每次调用现读——文件极小，免缓存失效问题 */
export function loadBaselineVersion(): string | null {
  try {
    const p = join(installerDir(), 'VERSION');
    if (!existsSync(p)) return null;
    const v = readFileSync(p, 'utf8').trim();
    return v || null;
  } catch {
    return null;
  }
}

/**
 * 读 tarball sha256 校验和（agent-src.tgz.sha256 首字段，小写 hex 归一；docs/agent-upgrade.md §6 安全）。
 * 缺失/畸形 → null——无校验和不推送升级（推送路径强制 sha256 校验；手动安装器路径同理由自身校验）。
 */
export function loadBaselineSha256(): string | null {
  try {
    const p = join(installerDir(), 'agent-src.tgz.sha256');
    if (!existsSync(p)) return null;
    const first = readFileSync(p, 'utf8').trim().split(/\s+/)[0] ?? '';
    return /^[0-9a-f]{64}$/.test(first) ? first : null;
  } catch {
    return null;
  }
}