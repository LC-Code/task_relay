import type { AgentRow, ProjectRow } from '../db/types.js';

/**
 * T-131 派发 workdir 三级链解析（任务派发与聊天线程派发共用；独立模块防 chat-service ↔
 * task-service 循环导入）。
 *
 * 仓库绝对路径是机器本地事实（同项目两台机器目录约定不同，项目级单值覆盖不了）——
 * 取值链：agent 本地路径（Web 覆盖 ?? config 自报）?? project.repo_path（可选回退缺省）。
 * 字符串级取值：不做盘符/平台格式假设；agent 侧白名单门禁 assertWorkdirAllowed 不变。
 */
export function nonEmptyPath(v: string | null | undefined): string | null {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : null;
}

/** 三级链解析；皆缺抛错、信息明确（派发被拒语义，调用方决定浮出方式） */
export function resolveAssignWorkdir(agent: AgentRow, project: ProjectRow | null): string {
  const workdir = nonEmptyPath(agent.repo_path) ?? nonEmptyPath(agent.repo_path_self) ?? nonEmptyPath(project?.repo_path);
  if (workdir === null) {
    throw new Error(
      `workdir_not_configured: agent#${agent.id}(${agent.name}) project#${project?.id ?? 'null'}` +
        ` 未配置本地仓库路径——请在 Web Agents 页覆盖本地路径、或由 agent config 自报 repo_path、或登记项目 repo_path 回退`,
    );
  }
  return workdir;
}

/** 聊天线程派发 workdir：同三级链，但皆缺不抛错（返回 '' 由 agent 侧 ChatAssignSchema
 *  min(1) 校验拒收浮出——聊天侧无派发报错通道，保持现状错误浮出语义） */
export function chatAssignWorkdir(agent: AgentRow | null, project: ProjectRow | null): string {
  if (!agent) return nonEmptyPath(project?.repo_path) ?? '';
  try {
    return resolveAssignWorkdir(agent, project);
  } catch {
    return '';
  }
}