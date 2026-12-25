#!/usr/bin/env node
/**
 * Agent tarball 清单裁剪（docs/agent-upgrade.md §10「deps 阶段根治」方向①）。
 *
 * 背景（2026-12-26 事故）：tarball 原携带仓库根完整 lockfile（四 workspace 全覆盖）。任何 workspace
 * 的依赖变化都会改变 lockfile 哈希 → agent 升级 deps 阶段必然 npm ci → 若运行中旧代码的 deps 阶段
 * 有 bug（≤0.3.11 受限 PATH 裸 spawn npm ENOENT），重试仍走内存中同一份旧代码，永远无法自愈
 * （鸡生蛋自锁，须人工 npm ci + 重启解除）。裁剪 = 把 tarball 清单收敛为 agent+shared 生产依赖
 * 闭包：lockfile 只在 agent/shared 自身依赖变化时才变 → deps 阶段默认跳过。
 *
 * 三项输出（npm ci sync 检查是结构性的，缺一不可——2026-12-26 npm 11.17 实测）：
 * 1. root package.json：workspaces 仅保留 agent+shared（未裁剪 root + 裁剪 lock → EUSAGE）；
 * 2. package-lock.json：仅保留闭包条目（dependencies + optionalDependencies + peerDependencies
 *    边遍历；workspace link 条目保留；dev 条目全剔——目标机 dist 预构建免编译，devDeps 用不到）；
 * 3. agent/shared package.json：剥离 devDependencies（manifest 声明而 lockfile 缺失 → EUSAGE
 *    Missing，--omit=dev 也不例外）。
 *
 * 硬约束：零外部依赖（仅 node builtins）；确定性输出——纯从仓库已提交 lockfile 派生，不联网、
 * 不经 registry 解析、无版本漂移；不可解析的非可选依赖边 → 抛错（构建失败好过下发坏 tarball）。
 * 平台可选二进制（claude-agent-sdk 的 8 个 os/cpu 变体）经 optionalDependencies 边全量保留，
 * npm ci 按目标机平台自行选取（实测 linux-x64 只装 1 个）。
 *
 * 用法：node deploy/trim-agent-lockfile.mjs [--repo-root DIR] [--out DIR]
 * Dockerfile builder 阶段调用（allinone + hub 双形态），产物 COPY 进 tarball staging。
 * 首次升级到裁剪版会跑一次 npm ci（旧标记=完整 lock 哈希 ≠ 新 lock 哈希），此后收敛（T-96
 * 标记语义天然覆盖）；此后 lockfile 仅在 agent/shared 依赖变化时才变。
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** tarball 保留的 workspace（与 packages/agent/src/upgrade.ts SWAP_PACKAGES 一一对应；改则同改） */
export const AGENT_TARBALL_WORKSPACES = ['packages/agent', 'packages/shared'];

/** lockfile 条目依赖边字段（devDependencies 不遍历——dev 条目不进生产闭包） */
const DEP_EDGE_FIELDS = ['dependencies', 'optionalDependencies', 'peerDependencies'];

const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

/**
 * 从条目 key 解析依赖名 → lockfile 条目 key（npm node_modules 就近向上查找语义）：
 * 对 fromKey 的每个祖先目录前缀 P（含自身），候选 P/node_modules/<name>，命中即返。
 * 例：'node_modules/ajv/node_modules/fast-uri' → 依次候选
 * node_modules/ajv/node_modules/fast-uri/node_modules/<name> → node_modules/ajv/node_modules/node_modules/<name>（不存在）
 * → node_modules/ajv/node_modules/<name> → … → node_modules/<name>。找不到 → null。
 */
function resolveEntryKey(name, fromKey, entries) {
  let dir = fromKey;
  while (true) {
    const cand = (dir ? `${dir}/` : '') + `node_modules/${name}`;
    if (has(entries, cand)) return cand;
    if (dir === '') return null;
    const idx = dir.lastIndexOf('/');
    dir = idx === -1 ? '' : dir.slice(0, idx);
  }
}

/**
 * 纯函数：输入仓库清单（已解析 JSON），输出裁剪后的 tarball 清单三件套 + 统计。
 * @param {{ rootPkg: object, lock: object, workspaceManifests: Record<string, object> }} input
 * @returns {{ packageJson: object, packageLock: object, workspacePackageJsons: Record<string, object>,
 *   stats: { kept: number, total: number, skippedOptional: string[] } }}
 */
export function trimAgentLockfile({ rootPkg, lock, workspaceManifests }) {
  if (!lock || lock.lockfileVersion !== 3) {
    throw new Error(`trim-agent-lockfile: 仅支持 lockfileVersion 3（收到 ${lock?.lockfileVersion ?? 'none'}）`);
  }
  const entries = lock.packages ?? {};
  if (!Array.isArray(rootPkg?.workspaces)) {
    throw new Error('trim-agent-lockfile: root package.json 缺 workspaces 数组');
  }
  for (const ws of AGENT_TARBALL_WORKSPACES) {
    if (!workspaceManifests?.[ws]) throw new Error(`trim-agent-lockfile: 缺 workspace 清单 ${ws}/package.json`);
    if (!has(entries, ws)) throw new Error(`trim-agent-lockfile: lockfile 缺 workspace 条目 ${ws}`);
  }

  // 闭包计算：从 workspace 条目出发遍历生产依赖边；workspace link 条目（node_modules/@taskrelay/<name>）
  // 与 link 目标显式保留；dev 条目被生产边触及 = lockfile 异常（fail loud，不下发可疑产物）
  const keep = new Set(['', ...AGENT_TARBALL_WORKSPACES]);
  for (const ws of AGENT_TARBALL_WORKSPACES) {
    const linkKey = `node_modules/@taskrelay/${ws.split('/')[1]}`;
    if (has(entries, linkKey)) keep.add(linkKey);
  }
  const skippedOptional = [];
  const stack = [...AGENT_TARBALL_WORKSPACES];
  while (stack.length > 0) {
    const key = stack.pop();
    const entry = entries[key];
    if (!entry) continue;
    if (entry.link === true) {
      // workspace 链接条目 → 跟踪 resolved 目标目录
      const target = entry.resolved;
      if (typeof target === 'string' && !keep.has(target)) {
        keep.add(target);
        stack.push(target);
      }
      continue;
    }
    const peerMeta = entry.peerDependenciesMeta ?? {};
    for (const field of DEP_EDGE_FIELDS) {
      for (const [name] of Object.entries(entry[field] ?? {})) {
        const target = resolveEntryKey(name, key, entries);
        if (target === null) {
          // 未解析：可选边（optionalDependencies / 标记 optional 的 peer）静默跳过（如 ws 的
          // bufferutil/utf-8-validate 可选 peer——npm 本就不装）；其余 = lockfile 与清单失配 → 抛错
          const optional = field === 'optionalDependencies' || peerMeta[name]?.optional === true;
          if (optional) skippedOptional.push(`${name} (from ${key})`);
          else throw new Error(`trim-agent-lockfile: 依赖 ${name}（来自 ${key} 的 ${field}）在 lockfile 中不可解析`);
          continue;
        }
        if (entries[target]?.dev === true) {
          throw new Error(`trim-agent-lockfile: 生产依赖边解析到 dev 条目 ${target}（lockfile 异常，拒绝下发）`);
        }
        if (!keep.has(target)) {
          keep.add(target);
          stack.push(target);
        }
      }
    }
  }

  // 输出 lockfile：保留源条目相对顺序（确定性）；root 条目 workspaces 同步裁剪
  const trimmedPackages = {};
  for (const key of Object.keys(entries)) {
    if (!keep.has(key)) continue;
    if (key === '') {
      // root 条目 workspaces 按源顺序过滤（与裁剪后 root package.json 的 workspaces 顺序一致）
      trimmedPackages[key] = { ...entries[key], workspaces: (entries[key].workspaces ?? []).filter((ws) => AGENT_TARBALL_WORKSPACES.includes(ws)) };
    } else {
      trimmedPackages[key] = entries[key];
    }
  }
  const packageLock = { ...lock, packages: trimmedPackages };

  // root package.json：仅裁 workspaces（其余字段原样——scripts/allowScripts 等在安装树中惰性无害）
  const packageJson = { ...rootPkg, workspaces: rootPkg.workspaces.filter((ws) => AGENT_TARBALL_WORKSPACES.includes(ws)) };

  // workspace 清单：剥离 devDependencies（sync 检查结构性要求；dependencies/scripts/bin 等原样）
  const workspacePackageJsons = {};
  for (const ws of AGENT_TARBALL_WORKSPACES) {
    const m = { ...workspaceManifests[ws] };
    delete m.devDependencies;
    workspacePackageJsons[ws] = m;
  }

  return { packageJson, packageLock, workspacePackageJsons, stats: { kept: keep.size, total: Object.keys(entries).length, skippedOptional } };
}

/** CLI：读仓库清单 → 裁剪 → 写 out/{package.json,package-lock.json,packages/<name>/package.json} */
export function runTrimCli(argv, io = {}) {
  const get = (flag) => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolve(get('--repo-root') ?? resolve(scriptDir, '..', '..'));
  const out = resolve(get('--out') ?? join(tmpdir(), 'taskrelay-agent-trim'));
  const readJson = io.readJson ?? ((p) => JSON.parse(readFileSync(p, 'utf8')));
  const write = io.write ?? ((p, data) => {
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, data, 'utf8');
  });
  const log = io.log ?? ((line) => process.stdout.write(`${line}\n`));

  const rootPkg = readJson(join(repoRoot, 'package.json'));
  const lock = readJson(join(repoRoot, 'package-lock.json'));
  const workspaceManifests = {};
  for (const ws of AGENT_TARBALL_WORKSPACES) {
    workspaceManifests[ws] = readJson(join(repoRoot, ws, 'package.json'));
  }
  const { packageJson, packageLock, workspacePackageJsons, stats } = trimAgentLockfile({ rootPkg, lock, workspaceManifests });
  const serialize = (v) => `${JSON.stringify(v, null, 2)}\n`;
  write(join(out, 'package.json'), serialize(packageJson));
  write(join(out, 'package-lock.json'), serialize(packageLock));
  for (const ws of AGENT_TARBALL_WORKSPACES) {
    write(join(out, ws, 'package.json'), serialize(workspacePackageJsons[ws]));
  }
  const lockSha = createHash('sha256').update(serialize(packageLock)).digest('hex');
  log(`agent lockfile trimmed: ${stats.total} → ${stats.kept} entries（sha256 ${lockSha}）`);
  if (stats.skippedOptional.length > 0) log(`skipped unresolved optional edges: ${stats.skippedOptional.join(', ')}`);
  log(`output: ${out}`);
  return { ok: true, out, stats };
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  try {
    runTrimCli(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}