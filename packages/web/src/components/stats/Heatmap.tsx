import { useMemo, useRef, useState, type MouseEvent, type ReactElement } from 'react';
import type { StatsDailyRow } from '../../api/types';
import { formatTokens, parseUtcDay, weekdayZh, WEEKDAY_HEADERS } from './statsFormat';

/**
 * 每日活跃度热力图（T-110 定稿 v10 主图）：纵=周（周一起始）、横=星期（标签在顶部逐列）、
 * 行尾月份标签；色阶=任务量⇄Tokens 可切换；hover 出当日明细（日期+任务数+成/败+token）。
 * 色阶为暗色面蓝单色序数 ramp（dataviz 校验过：单调明度、步间差可见、浅端对面板 ≥2:1）——
 * 0 级=窗口内无活动（凹向面板色），1-4 级=按窗口最大值分位（越亮越多）。
 * tooltip 仅 hover（线框契约「hover 出明细」）；数值同时可在摘要条/直方图读取，非唯一通路。
 */

const HEAT_COLORS = ['#2a3950', '#1b64be', '#338ced', '#6aabf1', '#9dc8f7'] as const;
const DAY_MS = 86_400_000;
/** 'all' 窗口渲染周数上限：左列卡高度有限，超出截断并注明（聚合口径不受影响） */
const MAX_WEEKS = 18;

export type HeatMetric = 'tasks' | 'tokens';

interface HeatCell {
  date: string;
  row: StatsDailyRow | null;
  /** 是否在统计窗口内（窗外/未来 = 透明占位，保持网格对齐、无 hover） */
  inWindow: boolean;
  /** -1=窗外占位；0=窗口内无活动；1-4=量级分位 */
  level: number;
}

interface HeatWeek {
  key: string;
  cells: HeatCell[];
  monthLabel: string;
}

interface HeatmapProps {
  daily: StatsDailyRow[];
  rangeStart: string;
  rangeEnd: string;
}

function buildWeeks(daily: StatsDailyRow[], rangeStart: string, rangeEnd: string, metric: HeatMetric): {
  weeks: HeatWeek[];
  truncated: boolean;
} {
  const dataMap = new Map(daily.map((d) => [d.date, d]));
  const startMs = parseUtcDay(rangeStart).getTime();
  const endMs = parseUtcDay(rangeEnd).getTime();
  if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs < startMs) return { weeks: [], truncated: false };

  // 窗口内最大值（色阶分位基准；全零 → 全部 0 级）
  let max = 0;
  for (const d of daily) {
    const inWin = d.date >= rangeStart && d.date <= rangeEnd;
    if (!inWin) continue;
    const v = metric === 'tasks' ? d.tasks : d.tokens;
    if (v > max) max = v;
  }

  // 网格起点 = rangeStart 所在周周一；周数按 rangeEnd 所在周对齐
  const startDay = parseUtcDay(rangeStart);
  const mondayOffset = (startDay.getUTCDay() + 6) % 7;
  let gridStartMs = startMs - mondayOffset * DAY_MS;
  const weekCount = Math.ceil((endMs - gridStartMs) / DAY_MS / 7);
  let truncated = false;
  if (weekCount > MAX_WEEKS) {
    gridStartMs = endMs - (MAX_WEEKS * 7 - 1) * DAY_MS;
    truncated = true;
  }

  const weeks: HeatWeek[] = [];
  let prevMonth = -1;
  for (let w = 0; w < (truncated ? MAX_WEEKS : weekCount); w++) {
    const mondayMs = gridStartMs + w * 7 * DAY_MS;
    const cells: HeatCell[] = [];
    for (let i = 0; i < 7; i++) {
      const dayMs = mondayMs + i * DAY_MS;
      const date = new Date(dayMs).toISOString().slice(0, 10);
      const inWindow = dayMs >= startMs && dayMs <= endMs;
      const row = dataMap.get(date) ?? null;
      let level = -1;
      if (inWindow) {
        const v = metric === 'tasks' ? (row?.tasks ?? 0) : (row?.tokens ?? 0);
        if (v <= 0 || max === 0) level = 0;
        else level = Math.min(4, Math.max(1, Math.ceil((v / max) * 4)));
      }
      cells.push({ date, row, inWindow, level });
    }
    const month = new Date(mondayMs).getUTCMonth();
    const monthLabel = month !== prevMonth ? `${month + 1}月` : '';
    prevMonth = month;
    weeks.push({ key: new Date(mondayMs).toISOString().slice(0, 10), cells, monthLabel });
  }
  return { weeks, truncated };
}

interface TipState {
  x: number;
  y: number;
  /** 首行格子 tooltip 翻转到格下方（.hm-scroll 为滚动容器会垂直裁剪，朝上会切顶） */
  below: boolean;
  cell: HeatCell;
}

export function Heatmap({ daily, rangeStart, rangeEnd }: HeatmapProps): ReactElement {
  const [metric, setMetric] = useState<HeatMetric>('tasks');
  const [tip, setTip] = useState<TipState | null>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const { weeks, truncated } = useMemo(() => buildWeeks(daily, rangeStart, rangeEnd, metric), [daily, rangeStart, rangeEnd, metric]);

  const showTip = (e: MouseEvent<HTMLSpanElement>, cell: HeatCell): void => {
    const grid = gridRef.current;
    if (!grid) return;
    const gridRect = grid.getBoundingClientRect();
    const cellRect = e.currentTarget.getBoundingClientRect();
    // 水平钳制防溢出右缘；顶部余量不足（首行）时翻转到格下方
    const x = Math.max(0, Math.min(cellRect.left - gridRect.left + cellRect.width / 2 - 85, grid.clientWidth - 175));
    const above = cellRect.top - gridRect.top > 46;
    const y = above ? cellRect.top - gridRect.top : cellRect.bottom - gridRect.top + 4;
    setTip({ x, y, below: !above, cell });
  };

  return (
    <div className="stats-heatmap" data-testid="stats-heatmap">
      <div className="stats-card-head">
        <h3>每日活跃度</h3>
        <div className="stats-seg stats-seg-sm" role="group" aria-label="色阶指标切换">
          <button type="button" aria-pressed={metric === 'tasks'} data-testid="hm-metric-tasks" onClick={() => setMetric('tasks')}>
            任务量
          </button>
          <button type="button" aria-pressed={metric === 'tokens'} data-testid="hm-metric-tokens" onClick={() => setMetric('tokens')}>
            Tokens
          </button>
        </div>
      </div>
      <div className="hm-scroll">
        <div className="hm-grid" ref={gridRef} role="img" aria-label="每日活跃度热力图：纵轴为周、横轴为星期，色阶表示当前指标量级">
          <div className="hm-weekdays" aria-hidden="true">
            <span />
            {WEEKDAY_HEADERS.map((w) => (
              <span key={w}>{w}</span>
            ))}
            <span />
          </div>
          {weeks.map((week) => (
            <div className="hm-row" key={week.key}>
              {week.cells.map((cell) =>
                cell.level < 0 ? (
                  <span key={cell.date} className="hm-cell hm-cell-out" aria-hidden="true" />
                ) : (
                  <span
                    key={cell.date}
                    className="hm-cell"
                    data-testid={`hm-cell-${cell.date}`}
                    data-level={cell.level}
                    style={{ background: HEAT_COLORS[cell.level] }}
                    onMouseEnter={(e) => showTip(e, cell)}
                    onMouseLeave={() => setTip(null)}
                  />
                ),
              )}
              <span className="hm-month">{week.monthLabel}</span>
            </div>
          ))}
          {tip ? (
            <div
              className="hm-tip"
              data-testid="hm-tooltip"
              style={{ left: tip.x, top: tip.y, transform: tip.below ? 'none' : 'translateY(-100%)' }}
            >
              <span className="hm-tip-date">
                {tip.cell.date} {weekdayZh(tip.cell.date)}
              </span>
              <span className="hm-tip-body">
                任务 {tip.cell.row?.tasks ?? 0} · 成{tip.cell.row?.done ?? 0}/败{tip.cell.row?.failed ?? 0}
                {(tip.cell.row?.cancelled ?? 0) > 0 ? `/销${tip.cell.row?.cancelled}` : ''} · {formatTokens(tip.cell.row?.tokens ?? 0)} tok
              </span>
            </div>
          ) : null}
        </div>
      </div>
      <div className="hm-legend" aria-hidden="true">
        <span className="hint">少</span>
        {HEAT_COLORS.slice(1).map((c) => (
          <span key={c} className="hm-legend-chip" style={{ background: c }} />
        ))}
        <span className="hint">多</span>
        <span className="hint hm-legend-metric">色阶 = {metric === 'tasks' ? '任务量' : 'Tokens'}</span>
      </div>
      {truncated ? <p className="hint hm-note">仅显示最近 {MAX_WEEKS} 周（聚合口径不受影响）</p> : null}
    </div>
  );
}