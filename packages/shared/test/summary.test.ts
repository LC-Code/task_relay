import { describe, expect, it } from 'vitest';
import { parseSummaryJson } from '../src/summary.js';

/**
 * 总结产物解析（T-104 自 hub 迁入 shared）：三种输出形态兜底 + 形状/长度守卫。
 * hub（summary_json 落库/assign prompt 烘入）与 web（摘要记录行渲染创建信息卡）共用本函数。
 */
describe('parseSummaryJson', () => {
  it('裸 JSON → {title, description}', () => {
    // Arrange / Act / Assert
    expect(parseSummaryJson('{"title":"t","description":"d"}')).toEqual({ title: 't', description: 'd' });
  });

  it('```json 围栏 → 解析围栏内 JSON', () => {
    expect(parseSummaryJson('```json\n{"title":"t","description":"d"}\n```')).toEqual({ title: 't', description: 'd' });
  });

  it('叙述夹带 JSON → 首尾花括号切片兜底', () => {
    expect(parseSummaryJson('好的，总结如下：{"title":"t","description":"d"} 以上。')).toEqual({ title: 't', description: 'd' });
  });

  it('标题 trim 后直显；描述保留换行与 markdown 源码', () => {
    expect(parseSummaryJson('{"title":"  t  ","description":"- a\\n- b"}')).toEqual({ title: 't', description: '- a\n- b' });
  });

  it('形状不合 / 长度越界 → null（调用方按解析失败处理）', () => {
    expect(parseSummaryJson('不是 JSON')).toBeNull();
    expect(parseSummaryJson('[1,2]')).toBeNull();
    expect(parseSummaryJson('null')).toBeNull();
    expect(parseSummaryJson('{"description":"d"}')).toBeNull();
    expect(parseSummaryJson('{"title":"  ","description":"d"}')).toBeNull();
    expect(parseSummaryJson(`{"title":"${'t'.repeat(501)}","description":"d"}`)).toBeNull();
    expect(parseSummaryJson(`{"title":"t","description":"${'d'.repeat(65_537)}"}`)).toBeNull();
  });

  it('空串 → null（无候选可解析）', () => {
    expect(parseSummaryJson('')).toBeNull();
  });
});