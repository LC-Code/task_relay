import { useCallback, useEffect, useMemo, useState, type ReactElement } from 'react';
import type { Agent, Project, ReportSummaryResponse, ReportTaskItem, WorkReport } from '../api/types';
import { ApiError } from '../api/client';
import { useAuth } from '../state/auth';
import { Skeleton } from '../components/Skeleton';
import { Select } from '../components/Select';
import { Icon } from '../components/Icon';
import { Markdown } from '../components/Markdown';
import { STATUS_LABELS } from '../constants';
import { formatDateTime } from '../format';
import { buildReportMarkdown, reportOverviewLine, reportRangeLabel } from '../reportMarkdown';

/**
 * 工作报告页（T-138，定稿线框「报告布局」）：独立菜单项 → #/reports。
 * 筛选条（时间区间含单日快捷项 + 项目 + Agent 联动过滤 + 生成报告 + 导出 .md）→
 * 抬头（范围 + 总览句 + AI 总结按钮）→ 三段结构（一、已完成工作全宽；二、失败与受阻
 * 与 三、待跟进 双列并排）。两档形态：结构聚合版即时生成；AI 叙述版经 agent 纯对话
 * 链路生成（pending 轮询、ready 缓存、failed 可重试、agent 离线提示且聚合版不受影响）。
 * 导出 .md 与页面同构（AI 版已生成时含叙述正文）——构建在 reportMarkdown.ts 纯函数。
 */

type PresetKey = '7d' | '30d' | 'all';
/** 快捷项高亮态：手动改日期 → 'custom'（全部快捷项取消选中） */
type PresetState = PresetKey | 'custom';
const PRESETS: Array<{ key: PresetKey; label: string }> = [
  { key: '7d', label: '7天' },
  { key: '30d', label: '30天' },
  { key: 'all', label: '全部' },
];
const DAY_MS = 86_400_000;

/** 本地日键 'YYYY-MM-DD'（date input 值形态；服务端按 UTC 日键过滤——与统计板同特征） */
function dayKey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** 快捷项 → 显式日期区间（7d=最近 7 天含今日；all=双侧不限） */
function presetRange(key: PresetKey): { from: string; to: string } {
  const now = Date.now();
  if (key === '7d') return { from: dayKey(new Date(now - 6 * DAY_MS)), to: dayKey(new Date(now)) };
  if (key === '30d') return { from: dayKey(new Date(now - 29 * DAY_MS)), to: dayKey(new Date(now)) };
  return { from: '', to: '' };
}

/** AI 请求失败码 → 用户提示（agent_offline/workdir_not_configured 为 409 语义浮出） */
const AI_ERROR_TEXTS: Record<string, string> = {
  agent_offline: 'Agent 离线，无法生成 AI 总结——聚合版报告不受影响，待 Agent 上线后重试',
  workdir_not_configured: '派发 Agent 未配置本地仓库路径，无法执行总结回合——请先在 Agents 页配置',
};

export function ReportPage(): ReactElement {
  const { user, client } = useAuth();
  const [preset, setPreset] = useState<PresetState>('7d');
  const [from, setFrom] = useState(() => presetRange('7d').from);
  const [to, setTo] = useState(() => presetRange('7d').to);
  const [projectId, setProjectId] = useState<number | null>(null);
  const [agentId, setAgentId] = useState<number | null>(null);
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [agents, setAgents] = useState<Agent[] | null>(null);
  const [report, setReport] = useState<WorkReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [summary, setSummary] = useState<ReportSummaryResponse | null>(null);
  const [aiError, setAiError] = useState<string | null>(null);

  // 项目/Agent 下拉源（加载失败静默降级为无过滤项）
  useEffect(() => {
    let cancelled = false;
    client
      .listProjects()
      .then((p) => {
        if (!cancelled) setProjects(p);
      })
      .catch(() => undefined);
    client
      .listAgents()
      .then((a) => {
        if (!cancelled) setAgents(a);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [client]);

  const filterParams = useMemo(
    () => ({ from: from === '' ? null : from, to: to === '' ? null : to, projectId, agentId }),
    [from, to, projectId, agentId],
  );

  // 筛选变化 → AI 总结状态重置（范围变化 = 新缓存键，旧叙述不匹配当前筛选）
  useEffect(() => {
    setSummary(null);
    setAiError(null);
  }, [from, to, projectId, agentId]);

  // 聚合版加载（筛选变化自动重取——即时生成；「生成报告」按钮 = 手动重取）
  useEffect(() => {
    if (!user) return;
    let cancelled = false;
    setLoading(true);
    client
      .getReport(filterParams)
      .then((r) => {
        if (cancelled) return;
        setReport(r);
        setError(null);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof ApiError ? err.code : 'load_failed');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [client, user, filterParams, reloadTick]);

  // AI 总结 pending 轮询（3s 间隔；ready/failed 即停——状态迁移由 effect 重跑收敛）
  useEffect(() => {
    if (summary?.status !== 'pending' || !user) return;
    const timer = setInterval(() => {
      client
        .getReportSummary(filterParams)
        .then((s) => setSummary(s))
        .catch(() => undefined); // 瞬态错误下轮再取（终态由服务端懒过期保证）
    }, 3000);
    return () => clearInterval(timer);
  }, [summary?.status, client, user, filterParams]);

  const applyPreset = (key: PresetKey): void => {
    const r = presetRange(key);
    setPreset(key);
    setFrom(r.from);
    setTo(r.to);
  };

  /** 项目切换（Agent 联动：新范围内不存在已选 Agent → 清空） */
  const handleProjectChange = (id: number | null): void => {
    setProjectId(id);
    if (agentId !== null && agents !== null && id !== null && !agents.some((a) => a.id === agentId && a.project_id === id)) {
      setAgentId(null);
    }
  };

  const handleAiSummary = useCallback(
    (force: boolean) => {
      setAiError(null);
      client
        .requestReportSummary({ ...filterParams, force })
        .then((s) => setSummary(s))
        .catch((err: unknown) => setAiError(err instanceof ApiError ? err.code : 'ai_failed'));
    },
    [client, filterParams],
  );

  const handleExport = useCallback((): void => {
    if (report === null) return;
    const md = buildReportMarkdown(report, summary?.status === 'ready' ? summary.summary : null);
    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `工作报告-${report.from ?? '全部'}-${report.to ?? '至今'}.md`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
  }, [report, summary]);

  const projectOptions = useMemo(
    () => [
      { value: '', label: '全部项目' },
      ...(projects ?? []).map((p) => ({ value: String(p.id), label: p.name })),
    ],
    [projects],
  );
  const agentOptions = useMemo(() => {
    const visible = (agents ?? []).filter((a) => projectId === null || a.project_id === projectId);
    return [{ value: '', label: '全部 Agent' }, ...visible.map((a) => ({ value: String(a.id), label: a.name }))];
  }, [agents, projectId]);

  return (
    <div className="page reports-page" data-testid="reports-page">
      <header className="page-head">
        <h1>工作报告</h1>
        <p className="page-desc" data-testid="reports-page-desc">
          按时间段 × 项目 × Agent 汇总工作内容：结构聚合版即时生成，AI 叙述版经 Agent 撰写（缓存复用），支持导出 Markdown。
        </p>
      </header>
      <div className="page-body">
        <div className="report-filters" data-testid="report-filters">
          <span className="report-filter-label">时间</span>
          <input
            type="date"
            aria-label="开始日期"
            data-testid="report-from"
            value={from}
            max={to === '' ? undefined : to}
            onChange={(e) => {
              setPreset('custom');
              setFrom(e.target.value);
            }}
          />
          <span className="hint">至</span>
          <input
            type="date"
            aria-label="结束日期"
            data-testid="report-to"
            value={to}
            min={from === '' ? undefined : from}
            onChange={(e) => {
              setPreset('custom');
              setTo(e.target.value);
            }}
          />
          <div className="stats-seg" role="group" aria-label="时间快捷项">
            {PRESETS.map((p) => (
              <button key={p.key} type="button" aria-pressed={preset === p.key} data-testid={`report-preset-${p.key}`} onClick={() => applyPreset(p.key)}>
                {p.label}
              </button>
            ))}
          </div>
          <Select
            value={projectId === null ? '' : String(projectId)}
            options={projectOptions}
            onChange={(v) => handleProjectChange(v === '' ? null : Number(v))}
            placeholder="全部项目"
            selectId="report-project"
            testId="report-project-select"
          />
          <Select
            value={agentId === null ? '' : String(agentId)}
            options={agentOptions}
            onChange={(v) => setAgentId(v === '' ? null : Number(v))}
            placeholder="全部 Agent"
            selectId="report-agent"
            testId="report-agent-select"
          />
          <button type="button" data-testid="report-generate" disabled={loading} onClick={() => setReloadTick((t) => t + 1)}>
            <Icon name="rotate-ccw" />
            生成报告
          </button>
          <button type="button" data-testid="report-export" disabled={report === null} onClick={handleExport}>
            <Icon name="download" />
            导出 .md
          </button>
        </div>

        {error ? (
          <p role="alert" className="form-error" data-testid="reports-error">
            报告加载失败：{error}
          </p>
        ) : null}
        {loading && report === null ? <Skeleton testId="reports-loading" rows={5} /> : null}

        {report !== null ? (
          <div data-testid="report-frame">
            <section className="report-headline" data-testid="report-headline">
              <div className="report-headline-text">
                <strong data-testid="report-range">工作报告 · {reportRangeLabel(report)}</strong>
                <span data-testid="report-overview">{reportOverviewLine(report)}</span>
              </div>
              <button
                type="button"
                data-testid="report-ai-summary"
                disabled={summary?.status === 'pending'}
                onClick={() => handleAiSummary(false)}
              >
                <Icon name="sparkles" />
                AI 总结
              </button>
            </section>

            <AiSummaryPanel summary={summary} aiError={aiError} onRegenerate={() => handleAiSummary(true)} onRetry={() => handleAiSummary(false)} />

            <section className="report-section" data-testid="report-completed">
              <h2>一、已完成工作（{report.completed.length}）</h2>
              {report.completed.length === 0 ? (
                <p className="hint" data-testid="report-completed-empty">
                  无
                </p>
              ) : (
                report.completed.map((item) => <ReportDoneItem key={item.public_id} item={item} />)
              )}
            </section>

            <div className="report-two-col">
              <section className="report-section" data-testid="report-failures">
                <h2>二、失败与受阻（{report.failures.length}）</h2>
                {report.failures.length === 0 ? (
                  <p className="hint" data-testid="report-failures-empty">
                    无
                  </p>
                ) : (
                  report.failures.map((item) => <ReportFailureItem key={item.public_id} item={item} />)
                )}
              </section>
              <section className="report-section" data-testid="report-pending">
                <h2>三、待跟进（{report.pending.length}）</h2>
                {report.pending.length === 0 ? (
                  <p className="hint" data-testid="report-pending-empty">
                    无
                  </p>
                ) : (
                  <ul className="report-pending-list">
                    {report.pending.map((item) => (
                      <li key={item.public_id} data-testid={`report-pending-row-${item.public_id}`}>
                        <a className="task-pid" href={`#/task/${item.public_id}`}>
                          {item.public_id}
                        </a>
                        <span className="report-pending-title">{item.title}</span>
                        <span className={`status-badge status-${item.status}`}>{STATUS_LABELS[item.status]}</span>
                        <span className="hint report-pending-meta">
                          项目：{item.project_name}
                          {item.agent_name !== null ? ` · Agent：${item.agent_name}` : ''}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** AI 总结面板：none 不渲染；pending 生成中提示；ready 叙述正文（Markdown）+ 重新生成；
 *  failed 原因 + 重试；POST 409（agent 离线/未配置仓库）错误提示——聚合版报告不受影响 */
function AiSummaryPanel({
  summary,
  aiError,
  onRegenerate,
  onRetry,
}: {
  summary: ReportSummaryResponse | null;
  aiError: string | null;
  onRegenerate: () => void;
  onRetry: () => void;
}): ReactElement | null {
  if (aiError !== null) {
    return (
      <div className="report-ai-error" data-testid="report-ai-error">
        <p role="alert" className="form-error">
          {AI_ERROR_TEXTS[aiError] ?? `AI 总结生成失败：${aiError}`}
        </p>
        <button type="button" data-testid="report-ai-retry" onClick={onRetry}>
          重试
        </button>
      </div>
    );
  }
  if (summary === null || summary.status === 'none') return null;
  if (summary.status === 'pending') {
    return (
      <p className="hint report-ai-pending" data-testid="report-ai-pending">
        AI 总结生成中…（Agent 正在撰写，通常数秒至数十秒）
      </p>
    );
  }
  if (summary.status === 'failed') {
    return (
      <div className="report-ai-error" data-testid="report-ai-failed">
        <p role="alert" className="form-error">
          AI 总结生成失败（{summary.error ?? '未知原因'}），可重试。
        </p>
        <button type="button" data-testid="report-ai-retry" onClick={onRetry}>
          重试
        </button>
      </div>
    );
  }
  return (
    <section className="report-ai" data-testid="report-ai-ready">
      <div className="report-ai-head">
        <strong>AI 总结</strong>
        <span className="hint">{summary.generated_at !== null ? `生成于 ${formatDateTime(summary.generated_at)}` : ''}</span>
        <button type="button" data-testid="report-ai-regenerate" onClick={onRegenerate}>
          <Icon name="rotate-ccw" />
          重新生成
        </button>
      </div>
      <Markdown content={summary.summary ?? ''} />
    </section>
  );
}

/** 条目 meta 行（状态/项目/Agent/完成日——与导出同构） */
function itemMeta(item: ReportTaskItem): string {
  const parts = [STATUS_LABELS[item.status] ?? item.status, `项目：${item.project_name}`];
  if (item.agent_name !== null) parts.push(`Agent：${item.agent_name}`);
  if (item.finished_at !== null) parts.push(`完成：${item.finished_at.slice(0, 10)}`);
  return parts.join(' · ');
}

/** 已完成条目：标题行 + result_summary（Markdown 渲染——与任务详情同安全路径） */
function ReportDoneItem({ item }: { item: ReportTaskItem }): ReactElement {
  const summary = item.result_summary?.trim() ?? '';
  return (
    <article className="report-item" data-testid={`report-done-${item.public_id}`}>
      <header className="report-item-head">
        <a className="task-pid" href={`#/task/${item.public_id}`}>
          {item.public_id}
        </a>
        <span className="report-item-title">{item.title}</span>
        <span className="hint report-item-meta">{itemMeta(item)}</span>
      </header>
      {summary !== '' ? <Markdown content={summary} /> : <p className="hint">（无结果摘要）</p>}
    </article>
  );
}

/** 失败/受阻条目：标题行 + error 原文（等宽换行呈现——错误文本非 Markdown 语义） */
function ReportFailureItem({ item }: { item: ReportTaskItem }): ReactElement {
  const error = item.error?.trim() ?? '';
  return (
    <article className="report-item" data-testid={`report-failure-${item.public_id}`}>
      <header className="report-item-head">
        <a className="task-pid" href={`#/task/${item.public_id}`}>
          {item.public_id}
        </a>
        <span className="report-item-title">{item.title}</span>
        <span className="hint report-item-meta">{itemMeta(item)}</span>
      </header>
      {error !== '' ? <p className="report-item-error">{error}</p> : <p className="hint">（无错误信息）</p>}
    </article>
  );
}