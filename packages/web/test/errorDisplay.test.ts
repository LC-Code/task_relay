import { describe, expect, it } from 'vitest';
import { errorDisplay } from '../src/errorDisplay';

/** T-73 复盘：任务失败错误的人话展示——历史存量裸 timeout / 新版 timeout: detail / 其他原样 */

describe('errorDisplay（失败错误文案映射）', () => {
  it('空值 → null', () => {
    expect(errorDisplay(null)).toBeNull();
    expect(errorDisplay(undefined)).toBeNull();
    expect(errorDisplay('')).toBeNull();
  });

  it('历史存量裸 timeout → 超时标题 + 建议动作', () => {
    const e = errorDisplay('timeout');
    expect(e?.title).toContain('执行超时');
    expect(e?.title).toContain('上限');
    expect(e?.body).toContain('接续任务');
  });

  it('新版 timeout: detail → 标题 + detail 原文作补充说明', () => {
    const e = errorDisplay('timeout: 执行超时：达到 timeout=3600s 上限被截断（实际运行 3598s，最后活动 2026-12-24T20:44:50.000Z，已发 120 个事件）');
    expect(e?.title).toBe('⏱ 执行超时');
    expect(e?.body).toContain('timeout=3600s');
    expect(e?.body).toContain('120 个事件');
  });

  it('其他错误原样透传（仅标题，无补充）', () => {
    const e = errorDisplay('executor_error: spawn ENOENT');
    expect(e).toEqual({ title: 'executor_error: spawn ENOENT' });
  });
});
