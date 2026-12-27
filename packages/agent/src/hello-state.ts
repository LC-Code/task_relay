import { AGENT_CAPS, type AgentCap } from '@taskrelay/shared';

/**
 * hello.caps 能力声明构造（T-136）：基础集 = AGENT_CAPS 常量表；managed（Manager 托管形态）
 * 仅当进程由机器级 taskrelay-manager spawn（环境注入 TASKRELAY_MANAGER=1）时声明——
 * 独立 daemon 不携带（web 侧无标记缺省显示「独立运行」，旧 agent 行为不变）。
 */
export function buildHelloCaps(managed: boolean): AgentCap[] {
  return managed ? [...AGENT_CAPS] : AGENT_CAPS.filter((c) => c !== 'managed');
}

/**
 * hello.running_tasks 申报构造（T-55 假僵尸修复）。
 *
 * 原申报源 = 仅断线缓冲（bufferedRunningTaskIds：缓冲中有未 flush 事件的任务）。
 * 断线窗口内 executor 执行长命令静默（部署 ssh / 构建轮询不产事件）时缓冲为空，
 * hub 对账僵尸分支（running/waiting_confirm 未申报 → zombie_interrupt，无宽限期、
 * 无审计日志）会误杀实际在跑的任务（T-55：自身部署重启 hub → 重连申报空 → 假 interrupted）。
 *
 * 申报 = 三源并集（去重；过滤 chat- 轮次——聊天轮次非任务，hub 对账会 reject not_found）：
 * - buffer：断线窗口内有未 flush 事件的任务（flush 连续性）
 * - liveExecutions：在跑执行器（drain 门禁 runningExecutions；**崩溃重启后新进程天然为空
 *   → hub 真僵尸检测语义不变**）
 * - questionTasks：question 等待中任务（executor 已退出待 answer 接续；防 waiting_confirm 误杀）
 */
export function buildRunningDeclaration(
  buffered: Iterable<string>,
  liveExecutions: Iterable<string>,
  questionTasks: Iterable<string>,
): string[] {
  const out = new Set<string>();
  for (const source of [buffered, liveExecutions, questionTasks]) {
    for (const id of source) {
      if (!id.startsWith('chat-')) out.add(id);
    }
  }
  return [...out];
}