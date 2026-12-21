#!/usr/bin/env node
/**
 * 发布自检（docs/agent-upgrade.md §3.1，一期仅警告——不做硬门禁）：
 * 本次发版 diff 触及 packages/agent 或 packages/shared → 必须 bump agent 包版本
 * （packages/agent/package.json，semver）。版本是「谁落后」判定的地基：构建期注入 dist/version.json，
 * hub 基线 = 自己下发 tarball 的 VERSION；不 bump 则无法判定哪些 agent 落后。
 *
 * 用法：node deploy/release-check.mjs [base-ref]
 * 基线 ref 解析优先级：命令行参数 → $RELEASE_BASE → 最近 git tag（git describe --tags --abbrev=0）。
 * 无法确定基线（无 tag/参数）→ 提示后退出 0；建议发布后打 tag（git tag release-<VER>）供下次自检。
 * diff 口径 = 基线 → 工作区（含未提交改动——发布镜像以工作区为准，见 docs/deploy-allinone.md §2）。
 * 退出码恒 0（警告不阻断；发布硬门禁列三期评估）。
 */
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const AGENT_PKG_PATH = 'packages/agent/package.json';

/** 变更文件清单是否触及 agent/shared（发版需 bump 的判定域） */
export function touchedAgentOrShared(files) {
  return files.some((f) => f.startsWith('packages/agent/') || f.startsWith('packages/shared/'));
}

/** package.json 文本 → version 字段（畸形/缺失 → ''） */
export function versionFromPkgJson(text) {
  try {
    return String(JSON.parse(text).version ?? '');
  } catch {
    return '';
  }
}

/** 基线 ref 解析：argv[0] → $RELEASE_BASE → 最近 tag；均无 → ''（跳过自检） */
export function resolveBaseRef(argv = [], env = process.env, spawnImpl = spawnSync) {
  if (argv[0]) return argv[0];
  if (env.RELEASE_BASE) return env.RELEASE_BASE;
  const r = spawnImpl('git', ['describe', '--tags', '--abbrev=0'], { cwd: REPO_ROOT, encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : '';
}

/** 自检主流程（警告语义：任何分支都正常返回，不抛错） */
export function main(argv = process.argv.slice(2)) {
  const log = console.log;
  const base = resolveBaseRef(argv);
  if (!base) {
    log('INFO: 无法确定发版基线（无参数/$RELEASE_BASE/git tag），跳过 agent 版本 bump 自检。');
    log('      建议：发布后打 tag（git tag release-<VER> && git push --tags）供下次自检作基线。');
    return;
  }
  if (spawnSync('git', ['rev-parse', '--verify', `${base}^{commit}`], { cwd: REPO_ROOT, encoding: 'utf8' }).status !== 0) {
    log(`WARN: 基线 ref "${base}" 不存在，跳过自检（请检查参数或先打 tag）。`);
    return;
  }
  const diff = spawnSync('git', ['diff', '--name-only', base], { cwd: REPO_ROOT, encoding: 'utf8' });
  const files = diff.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
  if (!touchedAgentOrShared(files)) {
    log(`OK: 本次发版 diff（基线 ${base}）未触及 packages/agent|shared，无需 bump agent 版本。`);
    return;
  }
  const touched = files.filter((f) => f.startsWith('packages/agent/') || f.startsWith('packages/shared/'));
  const current = versionFromPkgJson(readFileSync(join(REPO_ROOT, AGENT_PKG_PATH), 'utf8'));
  const show = spawnSync('git', ['show', `${base}:${AGENT_PKG_PATH}`], { cwd: REPO_ROOT, encoding: 'utf8' });
  const previous = show.status === 0 ? versionFromPkgJson(show.stdout) : '';
  if (current && current !== previous) {
    log(`OK: agent/shared 有变更且 agent 版本已 bump：${previous || '?'} → ${current}。`);
    return;
  }
  log(`WARN: 本次发版 diff 触及 packages/agent|packages/shared，但 agent 版本未 bump（当前 ${current || '未知'}；基线 ${previous || '未知'}）。`);
  log('      发布纪律：改动 agent 代码的发版必须 bump agent 包版本（semver）——docs/agent-upgrade.md §3 / docs/deploy-allinone.md §2。');
  log(`      触及文件（${touched.length}）：${touched.slice(0, 10).join(', ')}${touched.length > 10 ? ' …' : ''}`);
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) main();