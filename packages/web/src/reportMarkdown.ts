import type { ReportTaskItem, WorkReport } from './api/types';
import { STATUS_LABELS } from './constants';

/**
 * 工作报告 Markdown 导出构建（T-138）：与页面预览同构——抬头（范围+总览）→
 * AI 叙述正文（已生成时）→ 一、已完成工作 → 二、失败与受阻 → 三、待跟进。
 * 纯函数（无 DOM/时钟依赖的可测部分由入参承载：generated_at 取报告自带值）。
 */

/** 范围说明（抬头行）：时间窗 + 项目 + Agent（缺省维度显示「全部」/省略） */
export function reportRangeLabel(report: WorkReport): string {
  const span =
    report.from !== null && report.to !== null
      ? report.from === report.to
        ? report.from
        : `${report.from} ~ ${report.to}`
      : report.from !== null
        ? `${report.from} 起`
        : report.to !== null
          ? `截至 ${report.to}`
          : '全部时间';
  const parts = [span];
  if (report.project_id !== null) {
    const name =
      report.completed.find((t) => t.project_id === report.project_id)?.project_name ??
      report.failures.find((t) => t.project_id === report.project_id)?.project_name ??
      report.pending.find((t) => t.project_id === report.project_id)?.project_name ??
      null;
    parts.push(name !== null ? `项目 ${name}` : `项目#${report.project_id}`);
  }
  if (report.agent_id !== null) {
    const name =
      report.completed.find((t) => t.agent_id === report.agent_id)?.agent_name ??
      report.failures.find((t) => t.agent_id === report.agent_id)?.agent_name ??
      report.pending.find((t) => t.agent_id === report.agent_id)?.agent_name ??
      null;
    parts.push(name !== null ? `Agent ${name}` : `Agent#${report.agent_id}`);
  }
  return parts.join(' · ');
}

/** 总览句（与页面抬头同文）：本期完成 N 项，失败 M 项，待确认 K 项 + 余量括注 */
export function reportOverviewLine(report: WorkReport): string {
  const o = report.overview;
  const tail =
    o.cancelled > 0 || o.running > 0 || o.queued > 0 || o.other > 0
      ? `（共 ${o.total} 项${o.cancelled > 0 ? ` · 取消 ${o.cancelled}` : ''}${o.running > 0 ? ` · 执行中 ${o.running}` : ''}${o.queued > 0 ? ` · 排队 ${o.queued}` : ''}${o.other > 0 ? ` · 其他 ${o.other}` : ''}）`
      : '';
  return `本期完成 ${o.done} 项，失败 ${o.failed} 项，待确认 ${o.waiting_confirm} 项${tail}`;
}

/** 条目 meta 行（状态/项目/Agent/完成日） */
function metaLine(item: ReportTaskItem): string {
  const parts = [STATUS_LABELS[item.status] ?? item.status, `项目：${item.project_name}`];
  if (item.agent_name !== null) parts.push(`Agent：${item.agent_name}`);
  if (item.finished_at !== null) parts.push(`完成：${item.finished_at.slice(0, 10)}`);
  return parts.join(' · ');
}

/** 明细块（已完成/失败共用）：### 编号 · 标题 + meta 行 + 正文（result_summary/error） */
function detailBlock(item: ReportTaskItem, body: string | null, bodyLabel: string, emptyText: string): string[] {
  const lines = [`### ${item.public_id} · ${item.title}`, `- ${metaLine(item)}`, ''];
  if (body !== null && body.trim() !== '') lines.push(bodyLabel, '', body.trim(), '');
  else lines.push(emptyText, '');
  return lines;
}

/**
 * 完整导出文档。summary（AI 叙述正文）非空时插入「AI 总结」节（抬头之后、明细之前——
 * 阅读动线：先叙述后明细）；各段为空时保留节标题 + 「无」占位（结构与页面同构）。
 */
export function buildReportMarkdown(report: WorkReport, summary: string | null): string {
  const lines: string[] = ['# 工作报告', '', `> ${reportRangeLabel(report)}`, `> 生成时间：${report.generated_at}`, '', '## 总览', '', reportOverviewLine(report), ''];
  if (summary !== null && summary.trim() !== '') {
    lines.push('## AI 总结', '', summary.trim(), '');
  }
  lines.push('## 一、已完成工作', '');
  if (report.completed.length === 0) lines.push('无', '');
  for (const item of report.completed) lines.push(...detailBlock(item, item.result_summary, '结果摘要：', '（无结果摘要）'), '');
  lines.push('## 二、失败与受阻', '');
  if (report.failures.length === 0) lines.push('无', '');
  for (const item of report.failures) lines.push(...detailBlock(item, item.error, '错误原因：', '（无错误信息）'), '');
  lines.push('## 三、待跟进', '');
  if (report.pending.length === 0) lines.push('无', '');
  for (const item of report.pending) {
    const extra = item.agent_name !== null ? ` · Agent：${item.agent_name}` : '';
    lines.push(`- ${item.public_id} · ${item.title}（${STATUS_LABELS[item.status] ?? item.status} · 项目：${item.project_name}${extra}）`);
  }
  if (report.pending.length > 0) lines.push('');
  return lines.join('\n');
}