/** 工具调用事件目标提取键优先级（文件类优先，其后命令/检索类） */
const TARGET_KEYS = ['file_path', 'path', 'notebook_path', 'pattern', 'command', 'cmd', 'url', 'query', 'description'] as const;

/** 目标字符串截断长度（超出加省略号，避免事件 payload 膨胀） */
const MAX_TARGET_LEN = 200;

/**
 * 从工具 input 提取人类可读目标（文件路径/命令/检索词等）。
 * 无已知键或非对象输入 → null；agent 事件 payload 与 web 展示层共用。
 */
export function extractToolTarget(input: unknown): string | null {
  if (typeof input !== 'object' || input === null) return null;
  const rec = input as Record<string, unknown>;
  for (const key of TARGET_KEYS) {
    const v = rec[key];
    if (typeof v === 'string' && v.trim().length > 0) {
      const t = v.trim();
      return t.length > MAX_TARGET_LEN ? `${t.slice(0, MAX_TARGET_LEN)}…` : t;
    }
  }
  return null;
}