import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** 单任务活动状态：接续 run 与成果裁定所需的最小上下文 */
export interface ActiveTaskState {
  /** 执行器会话 id（answer 接续 run 经 --resume 复用原会话） */
  session_id: string;
  /** 任务工作区（question 退出时保留，接续 run 原地续跑） */
  workdir: string;
  /** 执行前基线树 sha（成果裁定基线；question→answer 接续复用原基线，null=快照曾失败降级 legacy） */
  baseline: string | null;
  /** 执行前基线提交 sha（docs/agent-upgrade.md §7 回滚锚点：界定执行期间提交 B..HEAD；
   *  可选字段——旧盘上文件无此键 → 回滚降级仅工作区恢复；null=执行前仓库无提交） */
  baseline_commit?: string | null;
}

export interface LoadResult {
  states: Map<string, ActiveTaskState>;
  /** 文件损坏/不可读时携带原因（调用方记日志；不阻断启动） */
  error?: string;
}

/**
 * 活动任务状态盘上持久化（T-28 缺口 B 修复）。
 *
 * 背景：question→answer 接续依赖内存 Map（session/workdir/baseline），daemon 重启即丢——
 * 此后用户答复送达时 agent 查不到上下文 → ignored{unknown_task} → 任务卡 running 无 surfaced。
 * 落盘后重启可恢复接续上下文（CLI 会话转录本与 workdir 本就在磁盘，--resume 可跨重启生效）。
 *
 * 写盘策略：tmp + rename 原子替换（崩溃不留半截文件）；0600（含 workdir 路径，不扩大读取面）。
 * 读盘策略：文件缺失=空状态（首启）；损坏=空状态 + error（可诊断，不阻断启动）。
 */
export class ActiveStateStore {
  constructor(private readonly filePath: string) {}

  load(): LoadResult {
    if (!existsSync(this.filePath)) return { states: new Map() };
    try {
      const raw: unknown = JSON.parse(readFileSync(this.filePath, 'utf8'));
      const states = new Map<string, ActiveTaskState>();
      if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
        for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
          if (value === null || typeof value !== 'object') continue;
          const e = value as Partial<ActiveTaskState>;
          if (typeof e.session_id !== 'string' || typeof e.workdir !== 'string') continue;
          if (e.baseline !== null && e.baseline !== undefined && typeof e.baseline !== 'string') continue;
          if (e.baseline_commit !== null && e.baseline_commit !== undefined && typeof e.baseline_commit !== 'string') continue;
          states.set(id, {
            session_id: e.session_id,
            workdir: e.workdir,
            baseline: e.baseline ?? null,
            ...(e.baseline_commit !== undefined ? { baseline_commit: e.baseline_commit } : {}),
          });
        }
      }
      return { states };
    } catch (err) {
      return { states: new Map(), error: err instanceof Error ? err.message : String(err) };
    }
  }

  save(states: Map<string, ActiveTaskState>): void {
    const obj: Record<string, ActiveTaskState> = {};
    for (const [id, s] of states) obj[id] = s;
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(obj), 'utf8');
    if (process.platform !== 'win32') chmodSync(tmp, 0o600);
    renameSync(tmp, this.filePath);
  }
}