import { describe, expect, it } from 'vitest';
import type { WorkReport } from '../src/api/types';
import { buildReportMarkdown, reportOverviewLine, reportRangeLabel } from '../src/reportMarkdown';

/**
 * 工作报告 Markdown 导出构建单测（T-138）：抬头范围句/总览句、四节结构（总览 →
 * AI 总结（有则插入）→ 已完成/失败与受阻/待跟进三段）、空段占位、条目正文取舍。
 * 导出与页面预览同构是验收标准之一——此处钉死文档骨架。
 */

function item(over: Partial<WorkReport['completed'][number]> = {}): WorkReport['completed'][number] {
  return {
    public_id: 'T-1',
    title: '示例任务',
    status: 'done',
    project_id: 1,
    project_name: 'proj-a',
    agent_id: 10,
    agent_name: 'agent-one',
    created_at: '2026-12-20T01:00:00.000Z',
    started_at: '2026-12-20T01:01:00.000Z',
    finished_at: '2026-12-20T02:00:00.000Z',
    result_summary: '### 结论\n完成了示例改版',
    error: null,
    ...over,
  };
}

function report(over: Partial<WorkReport> = {}): WorkReport {
  return {
    scope: 'mine',
    from: '2026-12-20',
    to: '2026-12-27',
    project_id: null,
    agent_id: null,
    generated_at: '2026-12-27T08:00:00.000Z',
    overview: { total: 3, done: 1, failed: 1, cancelled: 0, running: 0, waiting_confirm: 1, queued: 0, other: 0 },
    completed: [item()],
    failures: [item({ public_id: 'T-2', status: 'failed', result_summary: null, error: 'idle_timeout: 静默超限' })],
    pending: [item({ public_id: 'T-3', status: 'waiting_confirm', result_summary: null, finished_at: null })],
    ...over,
  };
}

describe('reportRangeLabel 范围说明', () => {
  it('区间/单日/单侧/全部四种形态', () => {
    expect(reportRangeLabel(report())).toBe('2026-12-20 ~ 2026-12-27');
    expect(reportRangeLabel(report({ from: '2026-12-20', to: '2026-12-20' }))).toBe('2026-12-20');
    expect(reportRangeLabel(report({ from: '2026-12-20', to: null }))).toBe('2026-12-20 起');
    expect(reportRangeLabel(report({ from: null, to: '2026-12-27' }))).toBe('截至 2026-12-27');
    expect(reportRangeLabel(report({ from: null, to: null }))).toBe('全部时间');
  });

  it('项目/Agent 过滤 → 名称注入（条目缺失时 id 占位）', () => {
    expect(reportRangeLabel(report({ project_id: 1, agent_id: 10 }))).toBe('2026-12-20 ~ 2026-12-27 · 项目 proj-a · Agent agent-one');
    expect(reportRangeLabel(report({ project_id: 9, agent_id: 99 }))).toBe('2026-12-20 ~ 2026-12-27 · 项目#9 · Agent#99');
  });
});

describe('reportOverviewLine 总览句', () => {
  it('基础句 + 余量括注（取消/执行中/排队/其他按需）', () => {
    expect(reportOverviewLine(report())).toBe('本期完成 1 项，失败 1 项，待确认 1 项');
    const withTail = report({
      overview: { total: 6, done: 1, failed: 1, cancelled: 1, running: 2, waiting_confirm: 1, queued: 1, other: 0 },
    });
    expect(reportOverviewLine(withTail)).toBe('本期完成 1 项，失败 1 项，待确认 1 项（共 6 项 · 取消 1 · 执行中 2 · 排队 1）');
  });
});

describe('buildReportMarkdown 文档骨架', () => {
  it('无 AI 版：抬头 → 总览 → 三段（无 AI 总结节）', () => {
    const md = buildReportMarkdown(report(), null);
    expect(md.startsWith('# 工作报告')).toBe(true);
    expect(md).toContain('> 2026-12-20 ~ 2026-12-27');
    expect(md).toContain('> 生成时间：2026-12-27T08:00:00.000Z');
    expect(md).toContain('## 总览');
    expect(md).toContain('本期完成 1 项，失败 1 项，待确认 1 项');
    expect(md).not.toContain('## AI 总结');
    expect(md).toContain('## 一、已完成工作');
    expect(md).toContain('### T-1 · 示例任务');
    expect(md).toContain('已完成 · 项目：proj-a · Agent：agent-one · 完成：2026-12-20');
    expect(md).toContain('结果摘要：');
    expect(md).toContain('### 结论\n完成了示例改版');
    expect(md).toContain('## 二、失败与受阻');
    expect(md).toContain('错误原因：');
    expect(md).toContain('idle_timeout: 静默超限');
    expect(md).toContain('## 三、待跟进');
    expect(md).toContain('- T-3 · 示例任务（待确认 · 项目：proj-a · Agent：agent-one）');
    // 节序（页面同构：总览 → 三段）
    expect(md.indexOf('## 一、')).toBeLessThan(md.indexOf('## 二、'));
    expect(md.indexOf('## 二、')).toBeLessThan(md.indexOf('## 三、'));
  });

  it('AI 版已生成：叙述正文插入「AI 总结」节（抬头之后、明细之前）', () => {
    const md = buildReportMarkdown(report(), '## 总体进展\n本期完成示例改版。');
    expect(md).toContain('## AI 总结');
    expect(md).toContain('## 总体进展\n本期完成示例改版。');
    expect(md.indexOf('## AI 总结')).toBeLessThan(md.indexOf('## 一、'));
    expect(md.indexOf('## AI 总结')).toBeGreaterThan(md.indexOf('## 总览'));
  });

  it('空白 AI 正文视同未生成（不插节）', () => {
    expect(buildReportMarkdown(report(), '   ')).not.toContain('## AI 总结');
  });

  it('空段 → 「无」占位；无结果摘要/错误信息 → 占位文案', () => {
    const empty = report({ completed: [], failures: [], pending: [] });
    const md = buildReportMarkdown(empty, null);
    expect((md.match(/^无$/gm) ?? []).length).toBe(3);
    const noBody = report({ completed: [item({ result_summary: null })], failures: [item({ public_id: 'T-2', status: 'failed', error: null })] });
    const md2 = buildReportMarkdown(noBody, null);
    expect(md2).toContain('（无结果摘要）');
    expect(md2).toContain('（无错误信息）');
  });
});