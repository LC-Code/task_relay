/**
 * 工作报告页（T-138，定稿线框「报告布局」）：筛选条（快捷项/手动日期/项目×Agent 联动）、
 * 抬头（范围+总览句）、三段结构渲染、AI 总结全状态机（ready 缓存/pending 轮询/failed 重试/
 * agent_offline 提示且聚合版不受影响）、导出 .md（Blob 内容与页面同构、文件名）、加载错误态。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ReportPage } from '../../src/pages/ReportPage';
import { AuthProvider } from '../../src/state/auth';
import { ApiClient, TOKEN_KEY } from '../../src/api/client';
import { fakeApi, type FakeCall, type FakeHandler, type FakeRouteResult } from '../helpers/fakeApi';
import { agent, project } from '../helpers/fixtures';
import type { ReportSummaryResponse, WorkReport } from '../../src/api/types';

const USER = { id: 1, email: 'u@b.co', name: 'U', role: 'user' as const };

function reportFixture(over: Partial<WorkReport> = {}): WorkReport {
  const base = {
    public_id: '',
    title: '',
    status: 'done' as const,
    project_id: 1,
    project_name: 'proj-a',
    agent_id: 10,
    agent_name: 'agent-one',
    created_at: '2026-12-20T01:00:00.000Z',
    started_at: '2026-12-20T01:01:00.000Z',
    finished_at: '2026-12-20T02:00:00.000Z',
    result_summary: null,
    error: null,
  };
  return {
    scope: 'mine',
    from: '2026-12-20',
    to: '2026-12-27',
    project_id: null,
    agent_id: null,
    generated_at: '2026-12-27T08:00:00.000Z',
    overview: { total: 3, done: 1, failed: 1, cancelled: 0, running: 0, waiting_confirm: 1, queued: 0, other: 0 },
    completed: [{ ...base, public_id: 'T-1', title: '会话卡片紧凑化', result_summary: '### 结论\n完成了紧凑化改版' }],
    failures: [{ ...base, public_id: 'T-2', title: '升级通道修复', status: 'failed', finished_at: '2026-12-21T02:00:00.000Z', error: 'idle_timeout: 静默超限' }],
    pending: [{ ...base, public_id: 'T-3', title: '接入提示词重写', status: 'waiting_confirm', finished_at: null }],
    ...over,
  };
}

function summaryFixture(status: ReportSummaryResponse['status'], over: Partial<ReportSummaryResponse> = {}): ReportSummaryResponse {
  return {
    scope: 'mine',
    from: '2026-12-20',
    to: '2026-12-27',
    project_id: null,
    agent_id: null,
    status,
    summary: status === 'ready' ? '## 总体进展\n本期完成紧凑化改版一项工作。' : null,
    error: status === 'failed' ? 'timeout' : null,
    generated_at: status === 'ready' ? '2026-12-27T08:05:00.000Z' : null,
    ...over,
  };
}

const NONE_SUMMARY = summaryFixture('none');

interface RoutesOver {
  report?: FakeRouteResult | ((call: FakeCall) => FakeRouteResult);
  postSummary?: FakeRouteResult | ((call: FakeCall) => FakeRouteResult);
  getSummary?: FakeRouteResult | ((call: FakeCall) => FakeRouteResult);
}

function reportRoutes(over: RoutesOver = {}): FakeHandler {
  return (call) => {
    if (call.method === 'GET' && call.path === '/api/auth/me') return { body: { user: USER } };
    if (call.method === 'GET' && call.path === '/api/projects') {
      return { body: { projects: [project({ id: 1, name: 'proj-a' }), project({ id: 2, name: 'proj-b' })] } };
    }
    if (call.method === 'GET' && call.path === '/api/agents') {
      return { body: { agents: [agent({ id: 10, project_id: 1, name: 'agent-one' }), agent({ id: 20, project_id: 2, name: 'agent-two' })] } };
    }
    // 顺序敏感：summary 端点先于聚合端点（前缀重叠）
    if (call.method === 'GET' && call.path.startsWith('/api/stats/report/summary')) {
      return over.getSummary === undefined ? { body: NONE_SUMMARY } : typeof over.getSummary === 'function' ? over.getSummary(call) : over.getSummary;
    }
    if (call.method === 'POST' && call.path === '/api/stats/report/summary') {
      return over.postSummary === undefined ? { body: summaryFixture('pending') } : typeof over.postSummary === 'function' ? over.postSummary(call) : over.postSummary;
    }
    if (call.method === 'GET' && call.path.startsWith('/api/stats/report')) {
      return over.report === undefined ? { body: reportFixture() } : typeof over.report === 'function' ? over.report(call) : over.report;
    }
    return { status: 404, body: { error: 'not_found' } };
  };
}

function renderPage(handler: FakeHandler) {
  const fa = fakeApi(handler);
  localStorage.setItem(TOKEN_KEY, 'tok-test');
  render(
    <AuthProvider client={new ApiClient()}>
      <ReportPage />
    </AuthProvider>,
  );
  return fa;
}

/** 本地日键（与页面 presetRange 同口径——断言快捷项请求参数用） */
function dayKey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const DAY_MS = 86_400_000;
let anchorClicks: string[] = [];
let capturedBlob: Blob | null = null;
const origAnchorClick = HTMLAnchorElement.prototype.click;

beforeEach(() => {
  localStorage.clear();
  anchorClicks = [];
  capturedBlob = null;
  HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement): void {
    anchorClicks.push(this.download);
  };
  (URL as unknown as Record<string, unknown>).createObjectURL = vi.fn((blob: Blob) => {
    capturedBlob = blob;
    return 'blob:mock';
  });
  (URL as unknown as Record<string, unknown>).revokeObjectURL = vi.fn();
});

afterEach(() => {
  HTMLAnchorElement.prototype.click = origAnchorClick;
  vi.restoreAllMocks();
});

/** 打开 Select 弹层并选中标签项（trigger=占位/选中名按钮 → listbox option） */
async function pickOption(user: ReturnType<typeof userEvent.setup>, triggerName: RegExp, optionName: RegExp): Promise<void> {
  await user.click(screen.getByRole('button', { name: triggerName }));
  const listbox = await screen.findByRole('listbox');
  await user.click(within(listbox).getByRole('option', { name: optionName }));
}

describe('ReportPage 初始渲染与三段结构（定稿线框）', () => {
  it('缺省 7d 快捷项：请求带 from/to；抬头=范围+总览句；三段齐全', async () => {
    const { calls } = renderPage(reportRoutes());
    // 聚合版即时加载（缺省 7d=最近 7 天含今日）
    await waitFor(() => expect(calls.some((c) => c.method === 'GET' && c.path.startsWith('/api/stats/report?'))).toBe(true));
    const reportCall = calls.find((c) => c.method === 'GET' && c.path.startsWith('/api/stats/report?'))!;
    expect(reportCall.url).toContain(`from=${dayKey(new Date(Date.now() - 6 * DAY_MS))}`);
    expect(reportCall.url).toContain(`to=${dayKey(new Date())}`);
    // 抬头块：范围句 + 总览句 + AI 总结按钮
    expect(await screen.findByTestId('report-headline')).toBeInTheDocument();
    expect(screen.getByTestId('report-range')).toHaveTextContent('工作报告 · 2026-12-20 ~ 2026-12-27');
    expect(screen.getByTestId('report-overview')).toHaveTextContent('本期完成 1 项，失败 1 项，待确认 1 项');
    expect(screen.getByTestId('report-ai-summary')).toBeInTheDocument();
    // 一、已完成工作：标题 + result_summary（Markdown 渲染）
    const done = screen.getByTestId('report-done-T-1');
    expect(within(done).getByText('会话卡片紧凑化')).toBeInTheDocument();
    expect(within(done).getByText('完成了紧凑化改版')).toBeInTheDocument();
    expect(within(done).getByText(/已完成 · 项目：proj-a · Agent：agent-one/)).toBeInTheDocument();
    // 二、失败与受阻：error 原文
    const failure = screen.getByTestId('report-failure-T-2');
    expect(within(failure).getByText('idle_timeout: 静默超限')).toBeInTheDocument();
    // 三、待跟进：状态徽章 + 跳详情链接
    const pendingRow = screen.getByTestId('report-pending-row-T-3');
    expect(within(pendingRow).getByText('待确认')).toBeInTheDocument();
    expect(within(pendingRow).getByRole('link', { name: 'T-3' })).toHaveAttribute('href', '#/task/T-3');
  });

  it('空报告 → 三段「无」占位', async () => {
    const emptyReport = reportFixture({
      completed: [],
      failures: [],
      pending: [],
      overview: { total: 0, done: 0, failed: 0, cancelled: 0, running: 0, waiting_confirm: 0, queued: 0, other: 0 },
    });
    renderPage(reportRoutes({ report: { body: emptyReport } }));
    expect(await screen.findByTestId('report-completed-empty')).toHaveTextContent('无');
    expect(screen.getByTestId('report-failures-empty')).toHaveTextContent('无');
    expect(screen.getByTestId('report-pending-empty')).toHaveTextContent('无');
  });

  it('加载失败 → 错误提示', async () => {
    renderPage(reportRoutes({ report: { status: 500, body: { error: 'boom' } } }));
    expect(await screen.findByTestId('reports-error')).toHaveTextContent('报告加载失败：boom');
    expect(screen.getByTestId('report-export')).toBeDisabled();
  });
});

describe('ReportPage 筛选条', () => {
  it('快捷项切换：30天 → from=今日-29；全部 → 无 from/to 参数', async () => {
    const user = userEvent.setup();
    const { calls } = renderPage(reportRoutes());
    await screen.findByTestId('report-frame');
    await user.click(screen.getByTestId('report-preset-30d'));
    await waitFor(() => {
      const call = calls.filter((c) => c.method === 'GET' && c.path.startsWith('/api/stats/report?')).pop();
      expect(call?.url).toContain(`from=${dayKey(new Date(Date.now() - 29 * DAY_MS))}`);
    });
    await user.click(screen.getByTestId('report-preset-all'));
    await waitFor(() => {
      const call = calls.filter((c) => c.method === 'GET' && c.path.startsWith('/api/stats/report')).pop();
      expect(call?.url).not.toContain('from=');
      expect(call?.url).not.toContain('to=');
    });
  });

  it('手动日期 → 快捷项全部取消选中、请求携带新日期', async () => {
    const { calls } = renderPage(reportRoutes());
    await screen.findByTestId('report-frame');
    fireEvent.change(screen.getByTestId('report-from'), { target: { value: '2026-12-01' } });
    await waitFor(() => {
      const call = calls.filter((c) => c.method === 'GET' && c.path.startsWith('/api/stats/report?')).pop();
      expect(call?.url).toContain('from=2026-12-01');
    });
    for (const key of ['7d', '30d', 'all']) {
      expect(screen.getByTestId(`report-preset-${key}`)).toHaveAttribute('aria-pressed', 'false');
    }
  });

  it('项目×Agent 联动：选项目 → Agent 选项过滤；已选 Agent 不在新范围 → 清空', async () => {
    const user = userEvent.setup();
    const { calls } = renderPage(reportRoutes());
    await screen.findByTestId('report-frame');
    // 先选 Agent（proj-a 的 agent-one）
    await pickOption(user, /全部 Agent/, /agent-one/);
    await waitFor(() => {
      const call = calls.filter((c) => c.method === 'GET' && c.path.startsWith('/api/stats/report?')).pop();
      expect(call?.url).toContain('agent_id=10');
    });
    // 切项目 proj-b → agent 联动清空（agent-one 属 proj-a，不在新范围）
    await pickOption(user, /全部项目/, /proj-b/);
    await waitFor(() => {
      const call = calls.filter((c) => c.method === 'GET' && c.path.startsWith('/api/stats/report?')).pop();
      expect(call?.url).toContain('project_id=2');
      expect(call?.url).not.toContain('agent_id');
    });
    // Agent 下拉只剩 proj-b 的 agent-two
    await user.click(screen.getByRole('button', { name: /全部 Agent/ }));
    const listbox = await screen.findByRole('listbox');
    expect(within(listbox).getByRole('option', { name: /agent-two/ })).toBeInTheDocument();
    expect(within(listbox).queryByRole('option', { name: /agent-one/ })).toBeNull();
  });

  it('生成报告按钮 → 手动重取聚合版', async () => {
    const user = userEvent.setup();
    const { calls } = renderPage(reportRoutes());
    await screen.findByTestId('report-frame');
    const before = calls.filter((c) => c.path.startsWith('/api/stats/report?')).length;
    await user.click(screen.getByTestId('report-generate'));
    await waitFor(() => expect(calls.filter((c) => c.path.startsWith('/api/stats/report?')).length).toBe(before + 1));
  });
});

describe('ReportPage AI 总结状态机', () => {
  it('POST 即返 ready（缓存命中）→ 叙述正文 + 重新生成；重新生成 → force 派发回 pending', async () => {
    const user = userEvent.setup();
    const posts: FakeCall[] = [];
    renderPage(
      reportRoutes({
        postSummary: (call) => {
          posts.push(call);
          return { body: (call.body as { force?: boolean })?.force === true ? summaryFixture('pending') : summaryFixture('ready') };
        },
        // 重新生成后保持 pending（轮询不翻态——按钮禁用断言窗口内状态稳定）
        getSummary: { body: summaryFixture('pending') },
      }),
    );
    await screen.findByTestId('report-frame');
    await user.click(screen.getByTestId('report-ai-summary'));
    const ready = await screen.findByTestId('report-ai-ready');
    expect(within(ready).getByText('本期完成紧凑化改版一项工作。')).toBeInTheDocument();
    await user.click(screen.getByTestId('report-ai-regenerate'));
    expect(await screen.findByTestId('report-ai-pending')).toBeInTheDocument();
    expect(posts).toHaveLength(2);
    expect(posts[1]!.body).toMatchObject({ force: true });
    // pending 期间 AI 按钮禁用（防重复派发）
    expect(screen.getByTestId('report-ai-summary')).toBeDisabled();
  });

  it('POST body 键集 snake_case（与 hub strict schema 契约；驼峰键会被 400 拒收）', async () => {
    const user = userEvent.setup();
    const posts: FakeCall[] = [];
    renderPage(
      reportRoutes({
        postSummary: (call) => {
          posts.push(call);
          return { body: summaryFixture('ready') };
        },
      }),
    );
    await screen.findByTestId('report-frame');
    await pickOption(user, /全部项目/, /proj-b/);
    await pickOption(user, /全部 Agent/, /agent-two/);
    await user.click(screen.getByTestId('report-ai-summary'));
    await screen.findByTestId('report-ai-ready');
    expect(posts).toHaveLength(1);
    const body = posts[0]!.body as Record<string, unknown>;
    expect(body).toMatchObject({ project_id: 2, agent_id: 20 });
    expect(body.from).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(body.to).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    // 无驼峰键（strict schema 拒收未声明键——E2E 曾在此断链）
    expect(Object.keys(body).every((k) => !/[A-Z]/.test(k))).toBe(true);
  });

  it('pending 轮询 → ready 自动呈现（3s 间隔）', async () => {
    let getCalls = 0;
    renderPage(
      reportRoutes({
        postSummary: { body: summaryFixture('pending') },
        getSummary: () => {
          getCalls += 1;
          return { body: getCalls >= 1 ? summaryFixture('ready') : summaryFixture('pending') };
        },
      }),
    );
    await screen.findByTestId('report-frame');
    const user = userEvent.setup();
    await user.click(screen.getByTestId('report-ai-summary'));
    expect(await screen.findByTestId('report-ai-pending')).toBeInTheDocument();
    // 真实计时器轮询（缺省 3s 间隔）——ready 面板最终出现
    expect(await screen.findByTestId('report-ai-ready', {}, { timeout: 8000 })).toBeInTheDocument();
  });

  it('failed → 原因 + 重试按钮；重试再派发', async () => {
    const user = userEvent.setup();
    const posts: FakeCall[] = [];
    renderPage(
      reportRoutes({
        postSummary: (call) => {
          posts.push(call);
          return { body: posts.length >= 2 ? summaryFixture('pending') : summaryFixture('pending') };
        },
        getSummary: { body: summaryFixture('failed') },
      }),
    );
    await screen.findByTestId('report-frame');
    await user.click(screen.getByTestId('report-ai-summary'));
    const failed = await screen.findByTestId('report-ai-failed', {}, { timeout: 8000 });
    expect(within(failed).getByText(/生成失败（timeout）/)).toBeInTheDocument();
    await user.click(within(failed).getByTestId('report-ai-retry'));
    await waitFor(() => expect(posts.length).toBe(2));
  });

  it('agent 离线（409）→ 提示且聚合版报告不受影响', async () => {
    const user = userEvent.setup();
    renderPage(reportRoutes({ postSummary: { status: 409, body: { error: 'agent_offline' } } }));
    await screen.findByTestId('report-frame');
    await user.click(screen.getByTestId('report-ai-summary'));
    const err = await screen.findByTestId('report-ai-error');
    expect(err).toHaveTextContent('Agent 离线');
    expect(err).toHaveTextContent('聚合版报告不受影响');
    // 聚合版仍在（三段结构未受波及）
    expect(screen.getByTestId('report-done-T-1')).toBeInTheDocument();
  });
});

describe('ReportPage 导出 .md', () => {
  it('聚合版导出：文档与页面同构、文件名含范围', async () => {
    const user = userEvent.setup();
    renderPage(reportRoutes());
    await screen.findByTestId('report-frame');
    await user.click(screen.getByTestId('report-export'));
    expect(anchorClicks).toEqual(['工作报告-2026-12-20-2026-12-27.md']);
    expect(capturedBlob).not.toBeNull();
    const md = await capturedBlob!.text();
    expect(md).toContain('# 工作报告');
    expect(md).toContain('## 总览');
    expect(md).toContain('## 一、已完成工作');
    expect(md).toContain('完成了紧凑化改版');
    expect(md).toContain('## 二、失败与受阻');
    expect(md).toContain('idle_timeout: 静默超限');
    expect(md).toContain('## 三、待跟进');
    expect(md).not.toContain('## AI 总结');
  });

  it('AI 版已生成 → 导出含叙述正文', async () => {
    const user = userEvent.setup();
    renderPage(
      reportRoutes({
        postSummary: { body: summaryFixture('ready') },
      }),
    );
    await screen.findByTestId('report-frame');
    await user.click(screen.getByTestId('report-ai-summary'));
    await screen.findByTestId('report-ai-ready');
    await user.click(screen.getByTestId('report-export'));
    const md = await capturedBlob!.text();
    expect(md).toContain('## AI 总结');
    expect(md).toContain('本期完成紧凑化改版一项工作。');
  });
});