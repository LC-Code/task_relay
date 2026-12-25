/**
 * 强制升级回滚范围裁定（2026-12-26 孤儿执行态事故修复，docs/agent-upgrade.md §8）。
 *
 * 事故：force 帧 tasks=[]（hub 侧零 running/waiting_confirm 任务，§8.2 取消集为空）→ agent
 * 兜底范围误取 activeWorkdirs.keys()（= active-tasks.json 持久化活动状态）→ 把 hub 侧早已
 * 终止的任务（T-49，台账 2026-12-22 done）纳入回滚——本次因基线缺失跳过（no_baseline，无害），
 * 但若残留条目携带有效基线，将真实 revert/reset 已终止任务的交付成果（数据安全缺陷）。
 *
 * 对账裁定（与 hello 三源申报同一视图，见 hello-state.ts）：
 * - 帧 tasks（hub 被取消任务集，§8 精确制）非空 → 回滚范围 = 帧 tasks（唯一事实源）；
 * - 帧 tasks 缺省/空（hub 无可取消任务 / 旧 hub 不带字段 / 重启后 force 残留）→ 回滚范围 =
 *   **活动申报源**（runningExecutions ∪ questionTasks，过滤 chat- 轮次）——即 hub 对账眼中
 *   本 agent 唯一可能持有未落盘成果的任务；
 * - **active-tasks.json 持久化残留不是回滚范围源**：盘上在活动 Map 但不在活动申报源的条目
 *   = hub 不知的孤儿（僵尸处置/zombie_interrupt 不通知 agent、daemon 重启遗留、终态清理漏网），
 *   经 stale 返回，调用方就地清理本地活动状态（不回滚——回滚终止态任务的成果正是本事故要根治的）。
 */
export interface ForceScopeResolution {
  /** 回滚范围（任务 public_id 清单；可能为空 = 无可回滚对象） */
  scope: string[];
  /** 范围来源：frame-tasks = 帧显式 tasks；live-fallback = 活动申报源兜底 */
  source: 'frame-tasks' | 'live-fallback';
  /** 持久化残留孤儿（hub 不知；调用方清理本地活动状态，绝不回滚） */
  stale: string[];
}

/** 强制升级回滚范围裁定（纯函数；cli.ts interruptAll 消费，结果经捕获传递至 rollbackInterrupted） */
export function resolveForceScope(
  frameTasks: string[] | undefined,
  liveIds: Iterable<string>,
  persistedIds: Iterable<string>,
): ForceScopeResolution {
  if (frameTasks !== undefined && frameTasks.length > 0) {
    return { scope: [...frameTasks], source: 'frame-tasks', stale: [] };
  }
  const live = new Set<string>();
  for (const id of liveIds) {
    if (!id.startsWith('chat-')) live.add(id); // 聊天轮次非任务（无基线/回滚语义，同 hello 申报过滤）
  }
  const stale: string[] = [];
  for (const id of persistedIds) {
    if (!id.startsWith('chat-') && !live.has(id)) stale.push(id);
  }
  return { scope: [...live], source: 'live-fallback', stale };
}