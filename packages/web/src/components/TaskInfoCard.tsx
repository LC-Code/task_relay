import { type ReactElement } from 'react';
import { parseJsonSafe } from '../format';
import type { Task } from '../api/types';

/** CLI modelUsage 条目字段（result 帧透传；缺字段按 0 计） */
interface ModelUsageEntry {
  input_tokens?: unknown;
  output_tokens?: unknown;
  cache_creation_input_tokens?: unknown;
  cache_read_input_tokens?: unknown;
}

/** model_usage_json 汇总：输入/输出 tokens（cache 读写计入输入侧） */
export function summarizeTokens(modelUsageJson: string | null | undefined): { inTok: number; outTok: number } {
  const parsed = parseJsonSafe<Record<string, ModelUsageEntry>>(modelUsageJson, null);
  if (!parsed || typeof parsed !== 'object') return { inTok: 0, outTok: 0 };
  let inTok = 0;
  let outTok = 0;
  for (const entry of Object.values(parsed)) {
    if (!entry || typeof entry !== 'object') continue;
    const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
    inTok += num(entry.input_tokens) + num(entry.cache_creation_input_tokens) + num(entry.cache_read_input_tokens);
    outTok += num(entry.output_tokens);
  }
  return { inTok, outTok };
}

/** 千分位整数（tokens 展示） */
function fmtInt(n: number): string {
  return n.toLocaleString('en-US');
}

/**
 * 任务信息卡（详情页右栏）：成本 / tokens（model_usage_json 汇总）/ 轮次 / session_id（截断）/
 * 自动提交标记。仅在有任一数据时渲染行；全空时整卡不渲染。
 */
export function TaskInfoCard({ task }: { task: Task }): ReactElement | null {
  const { inTok, outTok } = summarizeTokens(task.model_usage_json);
  const rows: Array<{ key: string; label: string; value: string; mono?: boolean; title?: string }> = [];
  if (task.cost_usd !== null) rows.push({ key: 'cost', label: '费用', value: `$${task.cost_usd.toFixed(2)}` });
  if (inTok > 0 || outTok > 0) {
    rows.push({ key: 'tokens', label: 'Tokens', value: `入 ${fmtInt(inTok)} · 出 ${fmtInt(outTok)}`, mono: true });
  }
  if (task.num_turns !== null) rows.push({ key: 'turns', label: '轮次', value: `${task.num_turns}` });
  if (task.session_id) {
    rows.push({
      key: 'session',
      label: 'Session',
      value: task.session_id,
      mono: true,
      title: task.session_id,
    });
  }
  rows.push({ key: 'auto-commit', label: '自动提交', value: task.auto_commit_push === 1 ? '已开启' : '未开启' });
  if (rows.length === 0) return null;
  return (
    <section className="task-info-card" data-testid="task-info-card" aria-label="任务信息">
      <h3>任务信息</h3>
      <dl>
        {rows.map((r) => (
          <div key={r.key} className="info-row">
            <dt>{r.label}</dt>
            <dd className={r.mono ? 'info-mono' : undefined} title={r.title}>
              {r.value}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
