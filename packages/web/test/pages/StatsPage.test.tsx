/**
 * 统计看板页（T-110 一期，定稿线框 v10）：顶栏筛选联动（项目检索/时间范围/[全局|我的]
 * 仅管理员/手动刷新）、细摘要条（积压根点击跳详情）、热力图（纵=周横=星期、色阶指标切换、
 * hover 当日明细）、时间构成环形图、完成时长直方图、优先级横条、失败分布+待确认最久列表、
 * token 明细，与加载/空/错误三态。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StatsPage } from '../../src/pages/StatsPage';
import { AuthProvider } from '../../src/state/auth';
import { ApiClient, TOKEN_KEY } from '../../src/api/client';
import { fakeApi, type FakeHandler } from '../helpers/fakeApi';
import { project } from '../helpers/fixtures';
import type { StatsOverview } from '../../src/api/types';

const ADMIN = { id: 1, email: 'a@b.co', name: 'A', role: 'admin' as const };
const USER = { id: 2, email: 'u@b.co', name: 'U', role: 'user' as const };

/** 定稿 v10 形态夹具：数值对齐线框示意（18min 周期 / 14.1M tokens / 积压 3 最久 26h） */
function statsFixture(over: Partial<StatsOverview> = {}): StatsOverview {
  return {
    range: '30d',
    scope: 'global',
    project_id: null,
    generated_at: '2026-12-26T12:00:00.000Z',
    range_start: '2026-12-08',
    range_end: '2026-12-26',
    summary: {
      avg_cycle_s: 1080,
      median_cycle_s: 720,
      waiting_share: 0.42,
      total_tokens: 14_500_000,
      peak_day: { date: '2026-12-05', tokens: 900_000 },
      waiting_count: 3,
      waiting_longest_s: 93_600,
      waiting_avg_s: 40_000,
      waiting_oldest: { public_id: 'T-88', title: '卡住的任务' },
      completed_count: 110,
      failed_count: 10,
      cancelled_count: 1,
    },
    status_distribution: [
      { status: 'pending', count: 2 },
      { status: 'assigned', count: 0 },
      { status: 'running', count: 5 },
      { status: 'waiting_confirm', count: 3 },
      { status: 'done', count: 0 },
      { status: 'failed', count: 0 },
      { status: 'cancelled', count: 0 },
      { status: 'interrupted', count: 0 },
    ],
    daily: [
      { date: '2026-12-14', tasks: 12, done: 10, failed: 2, cancelled: 0, tokens: 412_000 },
      { date: '2026-12-20', tasks: 2, done: 1, failed: 1, cancelled: 0, tokens: 900_000 },
    ],
    duration_histogram: {
      buckets: [
        { label: '<10m', min_s: 0, max_s: 600, count: 40 },
        { label: '10-60m', min_s: 600, max_s: 3600, count: 35 },
        { label: '1-4h', min_s: 3600, max_s: 14_400, count: 20 },
        { label: '4-12h', min_s: 14_400, max_s: 43_200, count: 10 },
        { label: '>12h', min_s: 43_200, max_s: null, count: 5 },
      ],
      tail_share: 0.05,
    },
    priority_avg: [
      { priority: 'low', avg_s: 2280, count: 20 },
      { priority: 'medium', avg_s: 1320, count: 50 },
      { priority: 'high', avg_s: 840, count: 30 },
      { priority: 'urgent', avg_s: 360, count: 10 },
    ],
    failure_reasons: [
      { reason: 'idle_timeout', count: 4 },
      { reason: 'timeout', count: 3 },
      { reason: 'executor_error', count: 2 },
      { reason: 'cancelled', count: 1 },
    ],
    waiting_now: [
      { public_id: 'T-88', title: '卡住的任务', priority: 'high', project_id: 1, waiting_s: 93_600 },
      { public_id: 'T-91', title: '另一个', priority: 'medium', project_id: 1, waiting_s: 32_400 },
    ],
    time_composition: {
      segments: [
        { key: 'executing', seconds: 39_600, share: 0.55 },
        { key: 'waiting_confirm', seconds: 25_200, share: 0.35 },
        { key: 'queued', seconds: 5_760, share: 0.08 },
        { key: 'other', seconds: 1_440, share: 0.02 },
      ],
      exact_tasks: 40,
      approximate_tasks: 70,
    },
    tokens: {
      // T-125 合并口径：任务侧四列 14.1M + 对话侧 chat 400K = total 14.5M（与 summary.total_tokens 一致）
      by_model: [
        {
          model: 'claude-sonnet-4-5',
          input: 8_000_000,
          output: 900_000,
          cache_read: 5_000_000,
          cache_creation: 200_000,
          chat: 400_000,
          total: 14_500_000,
        },
      ],
      by_project: [
        { project_id: 1, name: 'proj-one', total: 14_500_000 },
        { project_id: 2, name: 'proj-two', total: 3_000 },
      ],
      total: { input: 8_000_000, output: 900_000, cache_read: 5_000_000, cache_creation: 200_000, chat: 400_000, total: 14_500_000 },
      cost_usd_ref: 8.4,
    },
    ...over,
  };
}

function harness(
  user: typeof ADMIN | typeof USER,
  statsHandler: FakeHandler | StatsOverview = statsFixture(),
): { calls: ReturnType<typeof fakeApi>['calls'] } {
  const { calls } = fakeApi((call) => {
    if (call.method === 'GET' && call.path === '/api/auth/me') return { body: { user } };
    if (call.method === 'GET' && call.path === '/api/projects') {
      return { body: { projects: [project({ id: 1, name: 'proj-one' }), project({ id: 2, name: 'proj-two' })] } };
    }
    if (call.method === 'GET' && call.path.startsWith('/api/stats/overview')) {
      return typeof statsHandler === 'function' ? statsHandler(call) : { body: statsHandler };
    }
    return { status: 404, body: { error: 'not_found' } };
  });
  localStorage.setItem(TOKEN_KEY, 'tok-test');
  render(
    <AuthProvider client={new ApiClient()}>
      <StatsPage />
    </AuthProvider>,
  );
  return { calls };
}

function queryOf(call: { path: string }): URLSearchParams {
  return new URLSearchParams(call.path.split('?')[1] ?? '');
}

function statsCalls(calls: ReturnType<typeof fakeApi>['calls']): string[] {
  return calls.filter((c) => c.path.startsWith('/api/stats/overview')).map((c) => c.path);
}

beforeEach(() => {
  localStorage.clear();
});

describe('StatsPage 摘要条与区块齐全（定稿 v10 冻结维度）', () => {
  it('摘要条：平均周期(中位·待确认占比) / 累计Tokens(峰值日) / 待确认积压(最久跳详情)', async () => {
    harness(ADMIN);
    await waitFor(() => expect(screen.getByTestId('stats-frame')).toBeInTheDocument());
    expect(screen.getByTestId('stats-avg-cycle')).toHaveTextContent('18m');
    expect(screen.getByTestId('stats-summary')).toHaveTextContent('中位 12m');
    expect(screen.getByTestId('stats-summary')).toHaveTextContent('待确认占 42%');
    expect(screen.getByTestId('stats-total-tokens')).toHaveTextContent('14.5M');
    expect(screen.getByTestId('stats-summary')).toHaveTextContent('峰值 12/5');
    expect(screen.getByTestId('stats-waiting-count')).toHaveTextContent('3 个');
    const link = screen.getByTestId('stats-waiting-link');
    expect(link).toHaveAttribute('href', '#/task/T-88');
    expect(link).toHaveTextContent('1d');
  });

  it('环形图：四阶段图例占比 + 近似口径注记', async () => {
    harness(ADMIN);
    await waitFor(() => expect(screen.getByTestId('stats-donut')).toBeInTheDocument());
    const donut = screen.getByTestId('stats-donut');
    expect(donut).toHaveTextContent('执行');
    expect(donut).toHaveTextContent('55%');
    expect(donut).toHaveTextContent('待确认');
    expect(donut).toHaveTextContent('35%');
    expect(donut).toHaveTextContent('排队/待认领');
    expect(donut).toHaveTextContent('8%');
    expect(donut).toHaveTextContent('其他');
    expect(donut).toHaveTextContent('2%');
    expect(donut).toHaveTextContent('70 个存量任务近似');
  });

  it('直方图：五桶轨道条行（桶名左/轨道宽按计数占比/计数右对齐）+ 尾部占比；优先级条 urgent→low 序与时长', async () => {
    harness(ADMIN);
    await waitFor(() => expect(screen.getByTestId('stats-histogram')).toBeInTheDocument());
    const hist = screen.getByTestId('stats-histogram');
    for (const label of ['<10m', '10-60m', '1-4h', '4-12h', '>12h']) {
      expect(hist).toHaveTextContent(label);
    }
    // 轨道条行结构：与优先级/失败分布同款行模式（listitem = 桶名 + 轨道 + 右对齐计数）
    const histRows = within(hist).getAllByRole('listitem');
    expect(histRows).toHaveLength(5);
    expect(screen.getByTestId('hist-count-<10m')).toHaveTextContent('40');
    expect(screen.getByTestId('hist-count->12h')).toHaveTextContent('5');
    // 轨道宽按桶计数占最大值比例（max=40：40→100%、35→88%、5→13%）
    expect(screen.getByTestId('hist-row-<10m').querySelector('.hist-bar')).toHaveStyle({ width: '100%' });
    expect(screen.getByTestId('hist-row-10-60m').querySelector('.hist-bar')).toHaveStyle({ width: '88%' });
    expect(screen.getByTestId('hist-row->12h').querySelector('.hist-bar')).toHaveStyle({ width: '13%' });
    expect(hist).toHaveTextContent('尾部 >12h 占 5%');

    const prio = screen.getByTestId('stats-priority');
    const rows = within(prio).getAllByRole('listitem');
    expect(rows.map((r) => r.getAttribute('data-testid')?.replace('prio-row-', ''))).toEqual(['urgent', 'high', 'medium', 'low']);
    expect(screen.getByTestId('prio-value-urgent')).toHaveTextContent('6m');
    expect(screen.getByTestId('prio-value-medium')).toHaveTextContent('22m');
    expect(screen.getByTestId('prio-value-low')).toHaveTextContent('38m');
  });

  it('直方图：零值桶空轨道（宽 0%）且计数显 0', async () => {
    const f = statsFixture();
    harness(
      ADMIN,
      statsFixture({
        duration_histogram: {
          ...f.duration_histogram,
          buckets: f.duration_histogram.buckets.map((b) => ({ ...b, count: b.label === '>12h' ? 0 : b.count })),
          tail_share: 0,
        },
      }),
    );
    await waitFor(() => expect(screen.getByTestId('stats-histogram')).toBeInTheDocument());
    expect(screen.getByTestId('hist-row->12h').querySelector('.hist-bar')).toHaveStyle({ width: '0%' });
    expect(screen.getByTestId('hist-count->12h')).toHaveTextContent('0');
  });

  it('失败分布四桶计数 + 待确认最久列表（跳详情/平均停留）+ token 明细表', async () => {
    harness(ADMIN);
    await waitFor(() => expect(screen.getByTestId('stats-failure')).toBeInTheDocument());
    expect(screen.getByTestId('fail-value-idle_timeout')).toHaveTextContent('4');
    expect(screen.getByTestId('fail-value-timeout')).toHaveTextContent('3');
    expect(screen.getByTestId('fail-value-executor_error')).toHaveTextContent('2');
    expect(screen.getByTestId('fail-value-cancelled')).toHaveTextContent('1');

    const waiting = screen.getByTestId('stats-waiting-list');
    const w88 = screen.getByTestId('waiting-link-T-88');
    expect(w88).toHaveAttribute('href', '#/task/T-88');
    expect(w88).toHaveTextContent('卡 1d');
    expect(screen.getByTestId('waiting-link-T-91')).toHaveTextContent('卡 9h');
    expect(screen.getByTestId('waiting-avg')).toHaveTextContent('11h');
    expect(waiting).toBeInTheDocument();

    const tokens = screen.getByTestId('stats-tokens');
    expect(screen.getByTestId('token-row-claude-sonnet-4-5')).toBeInTheDocument();
    expect(screen.getByTestId('token-grand-total')).toHaveTextContent('14.5M');
    // T-125 对话列：模型行对话侧小计 + 合计行对话总计（合并口径 total=任务+对话）
    expect(screen.getByTestId('token-chat-claude-sonnet-4-5')).toHaveTextContent('400K');
    expect(screen.getByTestId('token-total-claude-sonnet-4-5')).toHaveTextContent('14.5M');
    expect(screen.getByTestId('token-grand-chat')).toHaveTextContent('400K');
    expect(tokens).toHaveTextContent('≈$8.40');
    expect(tokens).toHaveTextContent('proj-one 14.5M');
    expect(tokens).toHaveTextContent('合计=任务+对话');
  });
});

describe('StatsPage 热力图（纵=周 横=星期）', () => {
  it('星期标签顶部逐列；有数据格 hover 出当日明细 tooltip', async () => {
    const user = userEvent.setup();
    harness(ADMIN);
    await waitFor(() => expect(screen.getByTestId('stats-heatmap')).toBeInTheDocument());
    const heat = screen.getByTestId('stats-heatmap');
    // 星期表头行：一..日 逐列（顶部）；7 标签 + 1 月份占位 = 8 子元素，与 8 列网格模板一致（标签正对数据列、无错位）
    const weekdayRow = heat.querySelector('.hm-weekdays');
    expect(weekdayRow?.textContent?.replace(/\s/g, '')).toBe('一二三四五六日');
    expect(weekdayRow?.children).toHaveLength(8);
    // 纵=周：2026-12-14（周一）位于其行首列
    const cell = screen.getByTestId('hm-cell-2026-12-14');
    const row = cell.parentElement;
    expect(row?.querySelectorAll('.hm-cell')[0]).toBe(cell);
    // hover 明细：日期+任务数+成/败+token
    await user.hover(cell);
    const tip = screen.getByTestId('hm-tooltip');
    expect(tip).toHaveTextContent('2026-12-14');
    expect(tip).toHaveTextContent('任务 12');
    expect(tip).toHaveTextContent('成10/败2');
    expect(tip).toHaveTextContent('412K tok');
  });

  it('色阶指标切换：任务量⇄Tokens 分位重算（level 交换）', async () => {
    const user = userEvent.setup();
    harness(ADMIN);
    await waitFor(() => expect(screen.getByTestId('stats-heatmap')).toBeInTheDocument());
    // tasks 口径：max=12 → 12-14 level4、12-20 level1
    expect(screen.getByTestId('hm-cell-2026-12-14')).toHaveAttribute('data-level', '4');
    expect(screen.getByTestId('hm-cell-2026-12-20')).toHaveAttribute('data-level', '1');
    await user.click(screen.getByTestId('hm-metric-tokens'));
    expect(screen.getByTestId('hm-metric-tokens')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('hm-metric-tasks')).toHaveAttribute('aria-pressed', 'false');
    // tokens 口径：max=900K → 12-14 level2、12-20 level4
    expect(screen.getByTestId('hm-cell-2026-12-14')).toHaveAttribute('data-level', '2');
    expect(screen.getByTestId('hm-cell-2026-12-20')).toHaveAttribute('data-level', '4');
  });

  it('窗外日期透明占位（网格对齐不渲染数据格）', async () => {
    harness(ADMIN);
    await waitFor(() => expect(screen.getByTestId('stats-heatmap')).toBeInTheDocument());
    const heat = screen.getByTestId('stats-heatmap');
    // range_start=2026-12-08（周二）→ 网格首格 12-07（周一）在窗外：透明占位保持列对齐
    expect(heat.querySelector('.hm-cell-out')).not.toBeNull();
    expect(screen.queryByTestId('hm-cell-2026-12-07')).toBeNull();
  });

  it("'all' 长窗口：仅显示最近 18 周注记", async () => {
    harness(ADMIN, statsFixture({ range: 'all', range_start: '2026-01-01', range_end: '2026-12-26' }));
    await waitFor(() => expect(screen.getByTestId('stats-heatmap')).toBeInTheDocument());
    expect(screen.getByTestId('stats-heatmap')).toHaveTextContent('仅显示最近 18 周');
  });
});

describe('StatsPage 顶栏筛选联动', () => {
  it('管理员：缺省 range=30d&scope=global；时间/范围切换触发重取', async () => {
    const user = userEvent.setup();
    const { calls } = harness(ADMIN);
    await waitFor(() => expect(screen.getByTestId('stats-frame')).toBeInTheDocument());
    const first = statsCalls(calls)[0] as string;
    expect(queryOf({ path: first }).get('range')).toBe('30d');
    expect(queryOf({ path: first }).get('scope')).toBe('global');

    await user.click(screen.getByTestId('stats-range-7d'));
    await waitFor(() => expect(statsCalls(calls).some((p) => p.includes('range=7d'))).toBe(true));
    await user.click(screen.getByTestId('stats-scope-mine'));
    await waitFor(() => expect(statsCalls(calls).some((p) => p.includes('scope=mine'))).toBe(true));
  });

  it('普通用户：无 [全局|我的] 切换；请求恒 scope=mine', async () => {
    const { calls } = harness(USER);
    await waitFor(() => expect(screen.getByTestId('stats-frame')).toBeInTheDocument());
    expect(screen.queryByTestId('stats-scope-global')).toBeNull();
    expect(screen.queryByTestId('stats-scope-mine')).toBeNull();
    const first = statsCalls(calls)[0] as string;
    expect(queryOf({ path: first }).get('scope')).toBe('mine');
  });

  it('项目检索：输入过滤 → 选中成 chip → 下钻参数 → × 清除', async () => {
    const user = userEvent.setup();
    const { calls } = harness(ADMIN);
    await waitFor(() => expect(screen.getByTestId('stats-frame')).toBeInTheDocument());

    await user.type(screen.getByTestId('stats-project-input'), 'two');
    const opt = await screen.findByTestId('stats-project-opt-2');
    expect(opt).toHaveTextContent('proj-two');
    await user.click(opt);
    expect(screen.getByTestId('stats-project-chip')).toHaveTextContent('proj-two');
    await waitFor(() => expect(statsCalls(calls).some((p) => p.includes('project_id=2'))).toBe(true));

    await user.click(screen.getByTestId('stats-project-clear'));
    expect(screen.getByTestId('stats-project-input')).toBeInTheDocument();
    await waitFor(() => {
      const last = statsCalls(calls).at(-1) as string;
      expect(queryOf({ path: last }).get('project_id')).toBeNull();
    });
  });

  it('手动刷新：重取 + 最近刷新时间更新', async () => {
    const user = userEvent.setup();
    const { calls } = harness(ADMIN);
    await waitFor(() => expect(screen.getByTestId('stats-frame')).toBeInTheDocument());
    expect(screen.getByTestId('stats-last-refresh')).not.toHaveTextContent('—');
    const before = statsCalls(calls).length;
    await user.click(screen.getByTestId('stats-refresh-btn'));
    await waitFor(() => expect(statsCalls(calls).length).toBe(before + 1));
  });
});

describe('StatsPage 三态与边界', () => {
  it('加载中 → 加载提示；到达后渲染数据框', async () => {
    let release: (v: { body: StatsOverview }) => void = () => {};
    const gate = new Promise<{ body: StatsOverview }>((resolve) => {
      release = resolve;
    });
    harness(ADMIN, () => gate);
    expect(screen.getByTestId('stats-loading')).toBeInTheDocument();
    release({ body: statsFixture() });
    await waitFor(() => expect(screen.getByTestId('stats-frame')).toBeInTheDocument());
  });

  it('空数据 → 空提示（非破版零态）', async () => {
    harness(
      ADMIN,
      statsFixture({
        daily: [],
        summary: {
          avg_cycle_s: null,
          median_cycle_s: null,
          waiting_share: null,
          total_tokens: 0,
          peak_day: null,
          waiting_count: 0,
          waiting_longest_s: null,
          waiting_avg_s: null,
          waiting_oldest: null,
          completed_count: 0,
          failed_count: 0,
          cancelled_count: 0,
        },
        status_distribution: statsFixture().status_distribution.map((s) => ({ ...s, count: 0 })),
        waiting_now: [],
      }),
    );
    await waitFor(() => expect(screen.getByTestId('stats-empty')).toBeInTheDocument());
  });

  it('有数据但无待确认积压 → 积压空提示（失败卡内）', async () => {
    const f = statsFixture();
    harness(ADMIN, statsFixture({ waiting_now: [], summary: { ...f.summary, waiting_count: 0, waiting_longest_s: null, waiting_oldest: null, waiting_avg_s: null } }));
    await waitFor(() => expect(screen.getByTestId('waiting-empty')).toBeInTheDocument());
  });

  it('加载失败 → role=alert 错误条', async () => {
    harness(ADMIN, () => ({ status: 500, body: { error: 'internal_error' } }));
    await waitFor(() => expect(screen.getByTestId('stats-error')).toBeInTheDocument());
    expect(screen.getByTestId('stats-error')).toHaveTextContent('internal_error');
    expect(screen.getByTestId('stats-error')).toHaveAttribute('role', 'alert');
  });
});