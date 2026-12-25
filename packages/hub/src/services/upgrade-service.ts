import type Database from 'better-sqlite3';
import { AgentUpgradeInfoSchema, UPGRADE_INFLIGHT_STATES, agentUpgradeStatus, type AgentUpgradeInfo, type AgentUpgradeState } from '@taskrelay/shared';
import { loadBaselineSha256, loadBaselineVersion } from '../install/version.js';

/**
 * 升级通道 hub 侧服务（docs/agent-upgrade.md §5/§6/§8）：hello 接入版本核对与推送判定、
 * caps 能力解析、upgrade_state 状态读写与详情解析。
 *
 * 判定原则（§5）：机器判定靠能力声明（caps 含 'upgrade'），不靠版本算术——版本只用于
 * behind/latest/ahead 排序展示（agentUpgradeStatus，基线 = 自己下发 tarball 的 VERSION）。
 * 状态机（§6，last-writer-wins，hello 对账自校准）：
 *   hello behind+caps → pushed（下发 upgrade 帧）→ accepted（受理）→ draining（deferred 等待）
 *   → done（完成待重连）→ hello 报 latest → 清空；任一阶段 upgrade_failed → failed。
 *   pushed 无 agent 回执 + 重连仍落后 → 重推恢复（帧丢失/agent 忽略的死锁自校准出口）。
 * 派发排除：UPGRADE_INFLIGHT_STATES（pushed/accepted/draining）期间 dispatchForAgent 跳过该 agent。
 */

/** tarball 下发路径（install 路由既有端点；agent 与自身 httpBase 拼接下载，token 鉴权） */
export const UPGRADE_TARBALL_SRC = '/install/agent-src.tgz';

export interface HelloUpgradeInput {
  /** hello 落库版本（x.y.z[+sha]；null=畸形/缺失） */
  version: string | null;
  /** hello caps 声明（null=旧 agent） */
  caps: string[] | null;
  /** 当前 upgrade_state（DB 现值） */
  upgradeState: string | null;
}

export interface HelloUpgradeDecision {
  /** 应下发 upgrade 帧（force 缺省 false；§8 强制走 force-upgrade 端点） */
  push?: { version: string; src: string; sha256: string };
  /** 新状态：null=清空（版本已达基线）；undefined=不变（进行中/无需变更） */
  setState?: AgentUpgradeState | null;
  /** 判定原因（日志用） */
  reason: string;
}

/** hello 接入升级判定（gateway hello 处理器调用；纯函数便于测试——基线/校验和经 INSTALLER_DIR fixture 注入） */
export function decideHelloUpgrade(input: HelloUpgradeInput): HelloUpgradeDecision {
  const baseline = loadBaselineVersion();
  const status = agentUpgradeStatus(input.version, baseline);
  if (status === 'latest') {
    // 版本已达基线：升级完成重连（或人工对齐）→ 清空推送状态（含 done/failed 残留）
    return input.upgradeState !== null
      ? { setState: null, reason: 'version at baseline; upgrade state cleared' }
      : { reason: 'latest' };
  }
  if (status !== 'behind') {
    return { reason: `status=${status}（ahead 防降级不推送 / unknown 不妄判）` }; // ahead/unknown：不妄判
  }
  if (!(input.caps ?? []).includes('upgrade')) {
    return { reason: 'behind 但 agent 无 upgrade cap（旧版本 → 手动升级路径）' };
  }
  // 重推对账（死锁修复，2026-12-26 事故）：'pushed' = hub 已下发 upgrade 帧但未收到任何 agent
  // 回执（accepted/deferred/done/failed 皆 agent 上行帧）——帧可能传输中丢失或被 agent 侧
  // 忽略（如 pending-upgrade.json 残留拦帧）。重连仍落后 → 重推恢复；agent 侧幂等（同版忽略且
  // resumeOnStartup 自愈、新版接管替换——upgrade-push.ts）。这是「hub 等回执 ↔ agent 等推送」
  // 互相等待死锁的自校准出口。accepted/draining 有 agent 回执 = 已受理处理中（pending 持久化、
  // 重启续跑——§10 deferred 不丢）→ 不重推不打扰。
  const rePush = input.upgradeState === 'pushed';
  if (input.upgradeState !== null && UPGRADE_INFLIGHT_STATES.includes(input.upgradeState as AgentUpgradeState) && !rePush) {
    return { reason: `push in flight (${input.upgradeState}); no re-push (agent confirmed)` };
  }
  const sha256 = loadBaselineSha256();
  if (!baseline || !sha256) {
    return { reason: 'baseline VERSION/sha256 不可用（开发源码运行/镜像未内置）→ 不推送' };
  }
  return {
    push: { version: baseline, src: UPGRADE_TARBALL_SRC, sha256 },
    setState: 'pushed',
    reason: rePush
      ? 'behind + pushed without agent ack → re-push (hello reconciliation recovery; agent-side idempotent)'
      : 'behind + upgrade cap + 校验和可用 → 推送升级',
  };
}

/** caps_json 解析（畸形/缺失 → 空数组；hub 判定一律 includes('upgrade')） */
export function parseCaps(capsJson: string | null | undefined): string[] {
  if (!capsJson) return [];
  try {
    const raw = JSON.parse(capsJson) as unknown;
    if (!Array.isArray(raw)) return [];
    return raw.filter((c): c is string => typeof c === 'string' && c.length > 0);
  } catch {
    return [];
  }
}

/** upgrade_state_json 解析（DTO 校验兜底：畸形 → null；UI 详情缺失不崩） */
export function parseUpgradeInfo(json: string | null | undefined): AgentUpgradeInfo | null {
  if (!json) return null;
  try {
    const parsed = AgentUpgradeInfoSchema.safeParse(JSON.parse(json) as unknown);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** 写升级状态（state=null → 清空含详情；info → 随状态落 JSON） */
export function setUpgradeState(db: Database.Database, agentId: number, state: AgentUpgradeState | null, info?: Record<string, unknown> | null): void {
  db.prepare('UPDATE agents SET upgrade_state = ?, upgrade_state_json = ? WHERE id = ?').run(
    state,
    state !== null && info !== undefined && info !== null ? JSON.stringify(info) : null,
    agentId,
  );
}

/** 是否处于推送进行中（派发排除判定；gateway dispatchForAgent 调用） */
export function isInflightUpgrade(state: string | null | undefined): boolean {
  return state !== null && state !== undefined && UPGRADE_INFLIGHT_STATES.includes(state as AgentUpgradeState);
}