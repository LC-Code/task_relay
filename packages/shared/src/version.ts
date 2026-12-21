/**
 * Agent 版本比较（docs/agent-upgrade.md §3，协议单一事实源的一部分）。
 *
 * 版本展示形态 `x.y.z[+sha]`：+SHA 为构建期注入的 git 短 SHA，仅供排查，**不参与比较**。
 * 比较语义：agent < 基线 → behind（落后，推送/手动升级）；== → latest；> → ahead
 * （本地开发版，不推送，防降级）。任一侧缺失/畸形 → unknown（不妄判）。
 */

/** 升级状态（一期点亮 latest/behind；ahead/unknown 二期接徽章——本地开发版等） */
export type UpgradeStatus = 'latest' | 'behind' | 'ahead' | 'unknown';

const VERSION_CORE_RE = /^(\d+)\.(\d+)\.(\d+)$/;

/** 解析版本核心（剥离 +build 元数据与空白）；畸形/缺失返回 null */
export function parseVersionCore(version: string | null | undefined): [number, number, number] | null {
  if (!version) return null;
  const core = version.split('+', 1)[0]!.trim();
  const m = VERSION_CORE_RE.exec(core);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** 版本核心数值比较：a<b → -1；a==b → 0（+sha 差异不计）；a>b → 1；任一侧畸形 → null */
export function compareVersionCores(a: string | null | undefined, b: string | null | undefined): -1 | 0 | 1 | null {
  const ca = parseVersionCore(a);
  const cb = parseVersionCore(b);
  if (!ca || !cb) return null;
  for (let i = 0; i < 3; i += 1) {
    if (ca[i]! < cb[i]!) return -1;
    if (ca[i]! > cb[i]!) return 1;
  }
  return 0;
}

/**
 * Agent 升级状态判定（hub 基线比对；基线 = hub 自己下发 tarball 的 VERSION）。
 * agentVersion 为 hello 落库值（agents.version，可能 null=从未连接）；baseline 可能 null（镜像未内置 VERSION）。
 */
export function agentUpgradeStatus(agentVersion: string | null | undefined, baseline: string | null | undefined): UpgradeStatus {
  const cmp = compareVersionCores(agentVersion, baseline);
  if (cmp === null) return 'unknown';
  return cmp < 0 ? 'behind' : cmp > 0 ? 'ahead' : 'latest';
}