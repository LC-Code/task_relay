import { useEffect, useRef, type ReactElement } from 'react';

/** 活动条行：单次工具调用（工具名 + 目标/摘要；T-88 任务线程 / T-102 对话线程共用） */
export interface ToolActivityRow {
  seq: number;
  tool: string;
  target: string | null;
}

/**
 * 执行期工具活动条（T-88 任务线程「执行中 · 工具活动」；T-102 对话线程「思考中 · 工具活动」）：
 * 钉在 Agent 最新记录/思考气泡下——Agent 长时间无叙述回复时的活体信号。
 * 滚动小列表（可视区 4 行）+ 执行脉冲点；新事件自动滚到底部；每行 = 工具名 + 目标（弱化样式）。
 * 数据源：任务线程 = task_events REST + WS（events 经 summarizeProgress 聚合，页面刷新可恢复）；
 * 对话线程 = chat_tool_activity 帧合成行（回合内临时态、不落库、回合结束清除）。
 * 终态/回合结束由调用方隐藏（无摘要、无可展开明细入口——需求沟通明确「不要明细」）。
 */
export function ToolActivityBar({
  rows,
  head = '执行中 · 工具活动',
  testId = 'tool-activity',
  rowTestIdPrefix = 'tool-row',
}: {
  rows: ToolActivityRow[];
  /** 头部文案（对话线程传「思考中 · 工具活动」） */
  head?: string;
  /** 外层/列表 testid 前缀（对话线程传 'chat-tool-activity' 防与任务详情页同页 testid 冲突） */
  testId?: string;
  /** 行 testid 前缀（缺省 'tool-row' 与任务线程既有契约一致） */
  rowTestIdPrefix?: string;
}): ReactElement | null {
  const listRef = useRef<HTMLDivElement>(null);
  // 新事件 → 列表滚到底（活体信号恒见最新活动；依赖 rows 引用：事件增量合并产生新数组）
  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [rows]);
  if (rows.length === 0) return null;
  return (
    <div className="tool-activity" data-testid={testId} data-author="agent">
      <div className="tool-activity-head">
        <span className="tool-activity-dot" aria-hidden="true" />
        <span>{head}</span>
      </div>
      <div className="tool-activity-list" ref={listRef} data-testid={`${testId}-list`}>
        {rows.map((r) => (
          <div key={r.seq} className="tool-activity-row" data-testid={`${rowTestIdPrefix}-${r.seq}`} title={r.target ?? r.tool}>
            <span className="tool-activity-tool">{r.tool}</span>
            {r.target ? <span className="tool-activity-target">{r.target}</span> : null}
          </div>
        ))}
      </div>
    </div>
  );
}
