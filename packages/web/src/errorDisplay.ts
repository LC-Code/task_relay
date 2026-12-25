/**
 * 任务失败错误的展示文案（T-73 复盘：error 落库为 `reason[: detail]`，裸 `timeout`
 * 无上下文、用户无法判断是卡死还是超限截断）。agent ≥ 本次发版起 timeout 携带
 * detail（上限/实际运行/最后活动/事件数）；本映射兼容历史存量裸词形态。
 */
export interface ErrorDisplay {
  title: string;
  /** 补充说明（建议动作等）；缺省无 */
  body?: string;
}

const TIMEOUT_FALLBACK_BODY = '通常为任务体量超出预估而非卡死——可「接续任务」续跑，或重建任务时调大超时';

export function errorDisplay(error: string | null | undefined): ErrorDisplay | null {
  if (!error) return null;
  if (error === 'timeout') return { title: '⏱ 执行超时：达到超时上限被截断', body: TIMEOUT_FALLBACK_BODY };
  if (error.startsWith('timeout: ')) {
    const body = error.slice('timeout: '.length);
    return { title: '⏱ 执行超时', body };
  }
  return { title: error };
}
