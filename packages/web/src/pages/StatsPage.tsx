import { useCallback, useEffect, useMemo, useState, type ReactElement } from 'react';
import type { Project, StatsOverview, StatsRange, StatsScope } from '../api/types';
import { ApiError } from '../api/client';
import { cacheKeys } from '../cache/keys';
import { queryCacheGet, queryCacheSet } from '../cache/queryCache';
import { useAuth } from '../state/auth';
import { useCachedState } from '../hooks/useCachedState';
import { Skeleton } from '../components/Skeleton';
import { Heatmap } from '../components/stats/Heatmap';
import { DurationHistogram, FailureBars, PriorityBars, TimeDonut, TokenTable } from '../components/stats/Charts';
import { formatCycleS, formatDayShort, formatShare, formatTokens } from '../components/stats/statsFormat';

/**
 * 统计看板（T-110 一期，定稿线框 v10）：一页看清平台健康度——交付质量、周期瓶颈、资源消耗。
 * 两级权限：普通用户仅自己的任务（服务端强制 mine）；管理员 [全局|我的] 可切 + 项目下钻。
 * 顶栏筛选（项目检索 + 时间范围 + 范围切换）作用于其下全部区块；刷新保留旧帧（refreshing 降透明度）。
 * 布局为指引、实现可调；维度与口径冻结（shared/stats.ts DTO 契约）。
 */

const RANGES: Array<{ key: StatsRange; label: string }> = [
  { key: '7d', label: '7天' },
  { key: '30d', label: '30天' },
  { key: 'all', label: '全部' },
];

export function StatsPage(): ReactElement {
  const { user, client } = useAuth();
  const isAdmin = user?.role === 'admin';
  const [range, setRange] = useState<StatsRange>('30d');
  const [scope, setScope] = useState<StatsScope>('global');
  const [projectId, setProjectId] = useState<number | null>(null);
  const [projectQuery, setProjectQuery] = useState('');
  // T-117 查询缓存（共享键）：项目检索源命中即渲染，重进不空
  const [projects, setProjects] = useCachedState<Project[] | null>(cacheKeys.projects, null);
  // T-117 查询缓存：统计结果按 范围+口径+项目 组合键种子化——二次进入缺省筛选立即呈现
  // 旧数据（后台静默重取就地更新）；筛选切换保持「旧帧驻留 + refreshing 降透明度」既有手感
  // （不随键变化清空显示，故不用键控 hook，种子取挂载时缺省筛选组合）
  const [stats, setStats] = useState<StatsOverview | null>(() =>
    queryCacheGet(cacheKeys.stats('30d', isAdmin ? 'global' : 'mine', null)) ?? null,
  );
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [lastRefresh, setLastRefresh] = useState<Date | null>(null);

  // 项目检索源（顶栏下拉；加载失败静默降级为无过滤——保持 null 不写缓存，
  // 失败态不污染共享 'projects' 键）
  useEffect(() => {
    let cancelled = false;
    client
      .listProjects()
      .then((p) => {
        if (!cancelled) setProjects(p);
      })
      .catch(() => {
        /* 静默降级：下拉无过滤项，看板/侧栏同键数据不受影响 */
      });
    return () => {
      cancelled = true;
    };
  }, [client]);

  const load = useCallback(() => {
    setRefreshing(true);
    const effectiveScope: StatsScope = isAdmin ? scope : 'mine';
    client
      .getStats({ range, scope: effectiveScope, projectId })
      .then((s) => {
        // T-117：成功响应写查询缓存（组合键 = 本次筛选），重进同筛选直接种子化
        queryCacheSet(cacheKeys.stats(range, effectiveScope, projectId), s);
        setStats(s);
        setError(null);
        setLastRefresh(new Date());
      })
      .catch((err: unknown) => setError(err instanceof ApiError ? err.code : 'load_failed'))
      .finally(() => {
        setRefreshing(false);
        setLoading(false);
      });
  }, [client, range, scope, projectId, isAdmin]);

  // 筛选变化即重取（作用其下全部区块——数字永远一致）；
  // user 未就绪（认证校准中）不取数——isAdmin 裁定依赖 user.role，抢跑会以 mine 误发首取
  useEffect(() => {
    if (!user) return;
    load();
  }, [load, user]);

  const selectedProject = projectId !== null ? (projects?.find((p) => p.id === projectId) ?? null) : null;
  const matches = useMemo(() => {
    if (projectId !== null || projectQuery.trim() === '' || !projects) return [];
    const q = projectQuery.trim().toLowerCase();
    return projects.filter((p) => p.name.toLowerCase().includes(q)).slice(0, 8);
  }, [projects, projectQuery, projectId]);

  return (
    <div className="page stats-page" data-testid="stats-page">
      <header className="board-header stats-topbar">
        <h1>统计</h1>
        <div className="stats-controls">
          <div className="stats-project-search">
            {selectedProject ? (
              <span className="stats-project-chip" data-testid="stats-project-chip">
                {selectedProject.name}
                <button
                  type="button"
                  aria-label="清除项目过滤"
                  data-testid="stats-project-clear"
                  onClick={() => setProjectId(null)}
                >
                  ×
                </button>
              </span>
            ) : (
              <>
                <input
                  type="search"
                  placeholder="搜索项目…"
                  aria-label="项目检索"
                  data-testid="stats-project-input"
                  value={projectQuery}
                  onChange={(e) => setProjectQuery(e.target.value)}
                />
                {matches.length > 0 ? (
                  <ul className="stats-project-list" role="listbox" aria-label="项目匹配" data-testid="stats-project-list">
                    {matches.map((p) => (
                      <li key={p.id}>
                        <button
                          type="button"
                          role="option"
                          aria-selected={false}
                          data-testid={`stats-project-opt-${p.id}`}
                          onClick={() => {
                            setProjectId(p.id);
                            setProjectQuery('');
                          }}
                        >
                          {p.name}
                        </button>
                      </li>
                    ))}
                  </ul>
                ) : null}
              </>
            )}
          </div>
          <div className="stats-seg" role="group" aria-label="时间范围">
            {RANGES.map((r) => (
              <button
                key={r.key}
                type="button"
                aria-pressed={range === r.key}
                data-testid={`stats-range-${r.key}`}
                onClick={() => setRange(r.key)}
              >
                {r.label}
              </button>
            ))}
          </div>
          {isAdmin ? (
            <div className="stats-seg" role="group" aria-label="统计范围">
              <button type="button" aria-pressed={scope === 'global'} data-testid="stats-scope-global" onClick={() => setScope('global')}>
                全局
              </button>
              <button type="button" aria-pressed={scope === 'mine'} data-testid="stats-scope-mine" onClick={() => setScope('mine')}>
                我的
              </button>
            </div>
          ) : null}
          <span className="stats-refresh">
            <span className="hint" data-testid="stats-last-refresh">
              最近刷新 {lastRefresh ? lastRefresh.toLocaleTimeString() : '—'}
            </span>
            <button
              type="button"
              className="stats-refresh-btn"
              aria-label="刷新统计"
              data-testid="stats-refresh-btn"
              disabled={refreshing}
              onClick={load}
            >
              ⟳
            </button>
          </span>
        </div>
      </header>

      <div className="page-body stats-body">
        {error ? (
          <p role="alert" className="form-error" data-testid="stats-error">
            统计加载失败：{error}
          </p>
        ) : null}
        {loading && !stats ? (
          /* 首次进入无缓存：骨架屏占位（T-117；缓存命中时 stats 非空不进此分支） */
          <Skeleton testId="stats-loading" rows={6} />
        ) : null}
        {stats ? <StatsContent stats={stats} refreshing={refreshing} /> : null}
      </div>
    </div>
  );
}

/** 数据主体：摘要条 + 双列区块（左=热力图/时间构成；右=直方图/优先级/失败与待确认/token） */
function StatsContent({ stats, refreshing }: { stats: StatsOverview; refreshing: boolean }): ReactElement {
  const s = stats.summary;
  const noData =
    stats.daily.length === 0 &&
    s.waiting_count === 0 &&
    s.total_tokens === 0 &&
    s.completed_count === 0 &&
    s.failed_count === 0 &&
    s.cancelled_count === 0 &&
    stats.status_distribution.every((x) => x.count === 0);
  if (noData) {
    return (
      <p className="hint" data-testid="stats-empty">
        当前筛选范围内暂无任务数据
      </p>
    );
  }
  return (
    <div className={refreshing ? 'stats-frame refreshing' : 'stats-frame'} data-testid="stats-frame">
      <div className="stats-summary" data-testid="stats-summary">
        <div className="stats-sum-item">
          <span className="stats-sum-label">平均周期</span>
          <strong data-testid="stats-avg-cycle">{formatCycleS(s.avg_cycle_s)}</strong>
          <span className="stats-sum-note">
            中位 {formatCycleS(s.median_cycle_s)} · 待确认占 {formatShare(s.waiting_share)}
          </span>
        </div>
        <div className="stats-sum-item">
          <span className="stats-sum-label">累计Tokens</span>
          <strong data-testid="stats-total-tokens">{formatTokens(s.total_tokens)}</strong>
          <span className="stats-sum-note">{s.peak_day ? `峰值 ${formatDayShort(s.peak_day.date)}` : '暂无 token 数据'}</span>
        </div>
        <div className="stats-sum-item">
          <span className="stats-sum-label">待确认积压</span>
          <strong data-testid="stats-waiting-count">{s.waiting_count} 个</strong>
          <span className="stats-sum-note">
            {s.waiting_oldest && s.waiting_longest_s !== null ? (
              <>
                最久{' '}
                <a href={`#/task/${s.waiting_oldest.public_id}`} data-testid="stats-waiting-link">
                  {formatCycleS(s.waiting_longest_s)}
                </a>{' '}
                → 跳详情
              </>
            ) : (
              '无积压'
            )}
          </span>
        </div>
      </div>

      <div className="stats-grid">
        <div className="stats-col stats-col-left">
          <section className="stats-card">
            <Heatmap daily={stats.daily} rangeStart={stats.range_start} rangeEnd={stats.range_end} />
          </section>
          <section className="stats-card">
            <TimeDonut
              segments={stats.time_composition.segments}
              exactTasks={stats.time_composition.exact_tasks}
              approximateTasks={stats.time_composition.approximate_tasks}
            />
          </section>
        </div>
        <div className="stats-col stats-col-right">
          <section className="stats-card">
            <DurationHistogram buckets={stats.duration_histogram.buckets} tailShare={stats.duration_histogram.tail_share} />
          </section>
          <section className="stats-card">
            <PriorityBars priorityAvg={stats.priority_avg} />
          </section>
          <section className="stats-card stats-card-failure">
            <FailureBars failureReasons={stats.failure_reasons} />
            <WaitingList stats={stats} />
          </section>
          <section className="stats-card">
            <TokenTable tokens={stats.tokens} />
          </section>
        </div>
      </div>
    </div>
  );
}

/** 待确认最久列表（失败卡内）：top5 跳任务详情 + 平均停留（冻结维度「待确认停留均值」） */
function WaitingList({ stats }: { stats: StatsOverview }): ReactElement {
  const { waiting_now, summary } = stats;
  if (waiting_now.length === 0) {
    return (
      <p className="hint waiting-empty" data-testid="waiting-empty">
        无待确认积压
      </p>
    );
  }
  return (
    <div className="waiting-list" data-testid="stats-waiting-list">
      <span className="waiting-title">待确认最久</span>
      <ul>
        {waiting_now.map((w) => (
          <li key={w.public_id}>
            <a href={`#/task/${w.public_id}`} data-testid={`waiting-link-${w.public_id}`}>
              {w.public_id} 卡 {w.waiting_s !== null ? formatCycleS(w.waiting_s) : '—'}
            </a>
          </li>
        ))}
      </ul>
      {summary.waiting_avg_s !== null ? (
        <p className="hint" data-testid="waiting-avg">
          平均停留 {formatCycleS(summary.waiting_avg_s)}
        </p>
      ) : null}
    </div>
  );
}