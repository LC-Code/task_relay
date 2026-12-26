import type { ReactElement } from 'react';
import type { FailureCategory, StatsTokens, TimeCompositionKey } from '../../api/types';
import type { Priority } from '@taskrelay/shared';
import { formatCycleS, formatShare, formatTokens } from './statsFormat';

/**
 * 统计看板图表族（T-110 定稿 v10）：时间构成环形图 / 完成时长直方图 /
 * 各优先级平均完成时长横条 / 失败原因分布横条 / token 明细表。
 * 配色为暗色面 dataviz 校验集：环形图=分类槽 1-3（蓝/橙/青，全对 CVD ΔE≥8）+ 中性灰「其他」；
 * 优先级=蓝单色序数 ramp（urgent 最亮）；失败=红色槽（语义组内单色 + 直接标签，非身份编码）。
 */

/* ---------- 时间构成环形图 ---------- */

const COMP_COLORS: Record<TimeCompositionKey, string> = {
  executing: '#338ced',
  waiting_confirm: '#e76624',
  queued: '#00a888',
  other: '#64748b',
};
const COMP_LABELS: Record<TimeCompositionKey, string> = {
  executing: '执行',
  waiting_confirm: '待确认',
  queued: '排队/待认领',
  other: '其他',
};

const DONUT_R = 42;
const DONUT_CIRC = 2 * Math.PI * DONUT_R;
const DONUT_GAP = 2.5; // 扇区间 2px 面隙（dataviz 间隔规范）

interface DonutProps {
  segments: Array<{ key: TimeCompositionKey; seconds: number; share: number | null }>;
  exactTasks: number;
  approximateTasks: number;
}

export function TimeDonut({ segments, exactTasks, approximateTasks }: DonutProps): ReactElement {
  const total = segments.reduce((a, s) => a + s.seconds, 0);
  let acc = 0;
  const arcs =
    total > 0
      ? segments
          .filter((s) => s.seconds > 0)
          .map((s) => {
            const len = (s.seconds / total) * DONUT_CIRC;
            const dash = Math.max(0.5, len - DONUT_GAP);
            const offset = -acc;
            acc += len;
            return { key: s.key, dash, offset, share: s.share };
          })
      : [];

  return (
    <div className="stats-donut" data-testid="stats-donut">
      <div className="stats-card-head">
        <h3>周期时间构成</h3>
        <span className="hint stats-card-sub">各阶段时长占比</span>
      </div>
      <div className="donut-body">
        <svg viewBox="0 0 120 120" className="donut-svg" aria-hidden="true">
          {total > 0 ? (
            <g transform="rotate(-90 60 60)">
              {arcs.map((a) => (
                <circle
                  key={a.key}
                  cx="60"
                  cy="60"
                  r={DONUT_R}
                  fill="none"
                  stroke={COMP_COLORS[a.key]}
                  strokeWidth="16"
                  strokeDasharray={`${a.dash} ${DONUT_CIRC - a.dash}`}
                  strokeDashoffset={a.offset}
                />
              ))}
            </g>
          ) : (
            <circle cx="60" cy="60" r={DONUT_R} fill="none" stroke="#2a3950" strokeWidth="16" />
          )}
          <text x="60" y="64" textAnchor="middle" className="donut-center">
            {total > 0 ? formatCycleS(total) : '暂无'}
          </text>
        </svg>
        <ul className="donut-legend">
          {segments.map((s) => (
            <li key={s.key}>
              <span className="legend-chip" style={{ background: COMP_COLORS[s.key] }} aria-hidden="true" />
              <span className="legend-label">{COMP_LABELS[s.key]}</span>
              <span className="legend-value">{total > 0 ? formatShare(s.share) : '—'}</span>
            </li>
          ))}
        </ul>
      </div>
      <p className="hint donut-note">
        口径：state_log 流转记录聚合{approximateTasks > 0 ? `；${approximateTasks} 个存量任务近似（精确 ${exactTasks}）` : ''}
      </p>
    </div>
  );
}

/* ---------- 完成时长分布直方图 ---------- */

interface HistogramProps {
  buckets: Array<{ label: string; count: number }>;
  tailShare: number | null;
}

export function DurationHistogram({ buckets, tailShare }: HistogramProps): ReactElement {
  // 行式轨道条（与优先级/失败分布同款视觉语言）：桶名左、轨道宽按计数占比、计数右对齐、零值空轨道
  const max = Math.max(1, ...buckets.map((b) => b.count));
  return (
    <div className="stats-hist" data-testid="stats-histogram">
      <div className="stats-card-head">
        <h3>完成时长分布</h3>
        <span className="hint stats-card-sub">{tailShare !== null ? `尾部 >12h 占 ${formatShare(tailShare)}` : '暂无完成样本'}</span>
      </div>
      <ul className="hist-list" aria-label="完成时长分布直方图，按五个时长分桶">
        {buckets.map((b) => (
          <li className="hist-row" key={b.label} data-testid={`hist-row-${b.label}`}>
            <span className="hist-label">{b.label}</span>
            <span className="hist-bar-slot">
              <span
                className="hist-bar"
                style={{ width: b.count > 0 ? `${Math.max(2, Math.round((b.count / max) * 100))}%` : '0%' }}
                title={`${b.label}：${b.count} 个`}
              />
            </span>
            <span className="hist-value" data-testid={`hist-count-${b.label}`}>
              {b.count}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/* ---------- 各优先级平均完成时长 ---------- */

/** 序数 ramp（暗色面校验过：单调、步间差、浅端 ≥2:1）：urgent 最亮 → low 最深 */
const PRIORITY_COLORS: Record<Priority, string> = {
  urgent: '#9dc8f7',
  high: '#6aabf1',
  medium: '#338ced',
  low: '#1757ac',
};

interface PriorityBarsProps {
  priorityAvg: Array<{ priority: Priority; avg_s: number | null; count: number }>;
}

export function PriorityBars({ priorityAvg }: PriorityBarsProps): ReactElement {
  // 展示序 = 紧迫降序（shared PRIORITIES 为 low→urgent，reverse 即 urgent→low）
  const rows = [...priorityAvg].reverse();
  const max = Math.max(1, ...rows.map((r) => r.avg_s ?? 0));
  return (
    <div className="stats-priority" data-testid="stats-priority">
      <div className="stats-card-head">
        <h3>各优先级平均完成时长</h3>
      </div>
      <ul className="prio-list">
        {rows.map((r) => (
          <li className="prio-row" key={r.priority} data-testid={`prio-row-${r.priority}`}>
            <span className="prio-label">{r.priority}</span>
            <span className="prio-bar-slot">
              <span
                className="prio-bar"
                style={{ width: r.avg_s !== null ? `${Math.max(2, Math.round(((r.avg_s ?? 0) / max) * 100))}%` : '0%', background: PRIORITY_COLORS[r.priority] }}
              />
            </span>
            <span className="prio-value" data-testid={`prio-value-${r.priority}`}>
              {r.avg_s !== null ? formatCycleS(r.avg_s) : `无样本`}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/* ---------- 失败原因分布 ---------- */

const FAILURE_LABELS: Record<FailureCategory, string> = {
  idle_timeout: 'idle_timeout',
  timeout: '超时',
  executor_error: '报错',
  cancelled: '取消',
};
// 失败条色 = 暗色面红槽 #eb6263（CSS .fail-bar）——语义组内单色：各类有直接标签承载身份，非颜色编码

interface FailureBarsProps {
  failureReasons: Array<{ reason: FailureCategory; count: number }>;
}

export function FailureBars({ failureReasons }: FailureBarsProps): ReactElement {
  const max = Math.max(1, ...failureReasons.map((f) => f.count));
  return (
    <div className="stats-failure" data-testid="stats-failure">
      <div className="stats-card-head">
        <h3>失败原因分布</h3>
      </div>
      <ul className="fail-list">
        {failureReasons.map((f) => (
          <li className="fail-row" key={f.reason} data-testid={`fail-row-${f.reason}`}>
            <span className="fail-label">{FAILURE_LABELS[f.reason]}</span>
            <span className="fail-bar-slot">
              <span className="fail-bar" style={{ width: f.count > 0 ? `${Math.max(2, Math.round((f.count / max) * 100))}%` : '0%' }} />
            </span>
            <span className="fail-value" data-testid={`fail-value-${f.reason}`}>
              {f.count}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/* ---------- token 明细（T-125 二期：任务+对话合并口径；对话列=对话侧小计） ---------- */

interface TokenTableProps {
  tokens: StatsTokens;
}

export function TokenTable({ tokens }: TokenTableProps): ReactElement {
  const hasModels = tokens.by_model.length > 0;
  return (
    <div className="stats-tokens" data-testid="stats-tokens">
      <div className="stats-card-head">
        <h3>Token 明细</h3>
        <span className="hint stats-card-sub">任务 + 对话</span>
      </div>
      {hasModels ? (
        <table className="token-table">
          <thead>
            <tr>
              <th>模型</th>
              <th>入</th>
              <th>出</th>
              <th>缓存读</th>
              <th>缓存写</th>
              <th>合计</th>
              <th>对话</th>
            </tr>
          </thead>
          <tbody>
            {tokens.by_model.map((m) => (
              <tr key={m.model} data-testid={`token-row-${m.model}`}>
                <td className="token-model">{m.model}</td>
                <td>{formatTokens(m.input)}</td>
                <td>{formatTokens(m.output)}</td>
                <td>{formatTokens(m.cache_read)}</td>
                <td>{formatTokens(m.cache_creation)}</td>
                <td data-testid={`token-total-${m.model}`}>{formatTokens(m.total)}</td>
                <td data-testid={`token-chat-${m.model}`}>{formatTokens(m.chat)}</td>
              </tr>
            ))}
            <tr className="token-sum-row">
              <td>合计</td>
              <td>{formatTokens(tokens.total.input)}</td>
              <td>{formatTokens(tokens.total.output)}</td>
              <td>{formatTokens(tokens.total.cache_read)}</td>
              <td>{formatTokens(tokens.total.cache_creation)}</td>
              <td data-testid="token-grand-total">{formatTokens(tokens.total.total)}</td>
              <td data-testid="token-grand-chat">{formatTokens(tokens.total.chat)}</td>
            </tr>
          </tbody>
        </table>
      ) : (
        <p className="hint" data-testid="tokens-empty">
          暂无 token 数据
        </p>
      )}
      {tokens.by_project.length > 1 ? (
        <p className="hint token-projects" data-testid="token-by-project">
          按项目：{tokens.by_project.map((p) => `${p.name} ${formatTokens(p.total)}`).join(' · ')}
        </p>
      ) : null}
      <p className="hint token-foot">
        {tokens.cost_usd_ref !== null ? `≈$${tokens.cost_usd_ref.toFixed(2)}（cost_usd 参考口径·任务侧）` : '成本数据缺失'} ·
        合计=任务+对话，对话列=对话线程小计
      </p>
    </div>
  );
}