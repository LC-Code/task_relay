#!/usr/bin/env node
/**
 * 构建期版本注入（docs/agent-upgrade.md §3）：生成 dist/version.json = { version, sha? }。
 * version = agent 包版本（packages/agent/package.json）；sha 来源优先级：
 * BUILD_SHA 环境变量（docker build --build-arg 注入——.dockerignore 排除 .git，容器内无仓库历史）
 * → git rev-parse --short HEAD（仓库内构建）→ 省略（展示形态退化为纯 x.y.z）。
 * 随 `npm run build`（tsc -b 之后）执行；tarball 内置 dist/version.json，目标机免编译直读。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

const AGENT_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

/** 计算版本信息（纯函数可测）：env/spawnImpl 注入 */
export function computeVersionInfo({ cwd = AGENT_ROOT, env = process.env, spawnImpl = spawnSync } = {}) {
  const pkg = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'));
  let sha = typeof env.BUILD_SHA === 'string' ? env.BUILD_SHA.trim() : '';
  if (!sha) {
    const r = spawnImpl('git', ['rev-parse', '--short', 'HEAD'], { cwd, encoding: 'utf8' });
    if (r.status === 0 && typeof r.stdout === 'string') sha = r.stdout.trim();
  }
  return { version: String(pkg.version), ...(sha ? { sha } : {}) };
}

/** 写 dist/version.json（幂等覆盖；dist 缺失时自建——tsc -b 先行，正常已存在） */
export function writeVersionFile(cwd = AGENT_ROOT, info = computeVersionInfo({ cwd })) {
  mkdirSync(join(cwd, 'dist'), { recursive: true });
  writeFileSync(join(cwd, 'dist', 'version.json'), `${JSON.stringify(info, null, 2)}\n`);
  return info;
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  const info = writeVersionFile();
  console.error(`[gen-version] dist/version.json = ${info.version}${info.sha ? `+${info.sha}` : ''}`);
}