import { describe, expect, it } from 'vitest';
import {
  downgradeSvgFilename,
  extractSvgFences,
  isAcceptanceSvgFilename,
  isDraftSvgFilename,
  isSupersededSvgFilename,
  sanitizeSvgDocument,
  SVG_DEFAULT_ASPECT,
  SVG_FENCE_MAX_CHARS,
  TASK_ATTACHMENT_MIMES,
  INLINE_PREVIEW_MIMES,
} from '../src/index.js';

/**
 * 聊天 SVG 围栏约定（shared svg.ts 单一事实源）：提取/净化/定稿判定/验收样例文件名识别。
 * hub 转存与 web 渲染共用本模块——两侧规则同源，本文件钉住边界行为。
 */

const SVG_A = '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="80"><rect x="10" y="10" width="80" height="40" /></svg>';
const SVG_B = '<svg xmlns="http://www.w3.org/2000/svg"><text x="10" y="20">方案B</text></svg>';

describe('sanitizeSvgDocument', () => {
  it('合法 <svg> 根文档 → trim 后原文返回', () => {
    expect(sanitizeSvgDocument(`\n${SVG_A}\n`)).toBe(SVG_A);
  });

  it('允许 <?xml?> 声明与前置注释（仍以 <svg 根为合法形状）', () => {
    const doc = '<?xml version="1.0"?>\n<!-- wire -->\n<svg xmlns="http://www.w3.org/2000/svg"><rect /></svg>';
    expect(sanitizeSvgDocument(doc)).toBe(doc);
  });

  it('非 <svg> 根（纯文本/其他元素/片段）→ null', () => {
    expect(sanitizeSvgDocument('这不是 svg 文档')).toBeNull();
    expect(sanitizeSvgDocument('<div><svg></svg></div>')).toBeNull();
    expect(sanitizeSvgDocument('<rect />')).toBeNull();
    expect(sanitizeSvgDocument('<svgfoo />')).toBeNull(); // <svg 后须空白或 >
  });

  it('含 <script（任意大小写/属性形态）→ null（双保险，回落普通内容）', () => {
    expect(sanitizeSvgDocument('<svg xmlns="x"><script>alert(1)</script></svg>')).toBeNull();
    expect(sanitizeSvgDocument('<svg xmlns="x"><SCRIPT src="a.js"></SCRIPT></svg>')).toBeNull();
  });

  it('空/超长 → null', () => {
    expect(sanitizeSvgDocument('   ')).toBeNull();
    expect(sanitizeSvgDocument(`${'<a>'.repeat(64)}${'x'.repeat(SVG_FENCE_MAX_CHARS)}`)).toBeNull();
  });
});

describe('extractSvgFences', () => {
  it('按出现序提取；final/普通围栏区分正确', () => {
    const text = [
      '先两个方案：',
      '```svg',
      SVG_A,
      '```',
      '中间说明',
      '```svg final',
      SVG_B,
      '```',
      '定稿如上',
    ].join('\n');
    const fences = extractSvgFences(text);
    expect(fences).toHaveLength(2);
    expect(fences[0]).toEqual({ final: false, svg: SVG_A, aspect: '' });
    expect(fences[1]).toEqual({ final: true, svg: SVG_B, aspect: SVG_DEFAULT_ASPECT });
  });

  it('同消息多张定稿 + final 大小写不敏感 + final 后附加词 = 方面词', () => {
    const text = ['```SVG FINAL', SVG_A, '```', '```svg final v2', SVG_B, '```'].join('\n');
    const fences = extractSvgFences(text);
    expect(fences).toHaveLength(2);
    expect(fences.map((f) => f.final)).toEqual([true, true]);
    expect(fences.map((f) => f.aspect)).toEqual([SVG_DEFAULT_ASPECT, 'v2']);
  });

  it('方面词解析：多词以空格连接；非定稿围栏 aspect 为空', () => {
    const text = ['```svg final 布局 结构', SVG_A, '```', '```svg', SVG_B, '```'].join('\n');
    const fences = extractSvgFences(text);
    expect(fences[0]).toMatchObject({ final: true, aspect: '布局 结构' });
    expect(fences[1]).toMatchObject({ final: false, aspect: '' });
  });

  it('非 svg 语言围栏跳过；svg-final（连字符）不属约定围栏（两侧一致跳过）', () => {
    const text = ['```ts', 'const a = 1;', '```', '```svg-final', SVG_A, '```'].join('\n');
    expect(extractSvgFences(text)).toHaveLength(0);
  });

  it('净化失败的内容跳过（含 <script / 非 <svg 根），合法围栏不受影响', () => {
    const evil = '<svg xmlns="x"><script>alert(1)</script></svg>';
    const text = ['```svg', evil, '```', '```svg final', SVG_A, '```', '```svg', '纯文本', '```'].join('\n');
    const fences = extractSvgFences(text);
    expect(fences).toHaveLength(1);
    expect(fences[0]).toEqual({ final: true, svg: SVG_A, aspect: SVG_DEFAULT_ASPECT });
  });

  it('未闭合围栏跳过（Agent 中断输出场景）；空 info 围栏跳过', () => {
    expect(extractSvgFences(`\`\`\`svg\n${SVG_A}`)).toHaveLength(0);
    expect(extractSvgFences(`\`\`\`\n${SVG_A}\n\`\`\``)).toHaveLength(0);
  });

  it('\\r\\n 换行归一化（info 词尾不残留 \\r）', () => {
    expect(extractSvgFences(`\`\`\`svg final\r\n${SVG_A}\r\n\`\`\``)).toEqual([
      { final: true, svg: SVG_A, aspect: SVG_DEFAULT_ASPECT },
    ]);
  });
});

describe('文件名约定（草稿 / 降级旧定稿 / 定稿改名）', () => {
  it('isDraftSvgFilename：草稿名识别；定稿/旧定稿名不识别', () => {
    expect(isDraftSvgFilename('svg-12.svg')).toBe(true);
    expect(isDraftSvgFilename('svg-12-3.svg')).toBe(true);
    expect(isDraftSvgFilename('SVG-12.svg')).toBe(true);
    expect(isDraftSvgFilename('final-12.svg')).toBe(false);
    expect(isDraftSvgFilename('old-final-12.svg')).toBe(false);
    expect(isDraftSvgFilename('svg-x.svg')).toBe(false);
  });

  it('isSupersededSvgFilename：降级旧定稿名识别；定稿/草稿名不识别', () => {
    expect(isSupersededSvgFilename('old-final-12.svg')).toBe(true);
    expect(isSupersededSvgFilename('old-final-12-2.svg')).toBe(true);
    expect(isSupersededSvgFilename('final-12.svg')).toBe(false);
    expect(isSupersededSvgFilename('svg-12.svg')).toBe(false);
    expect(isSupersededSvgFilename('old-final-x.svg')).toBe(false);
  });

  it('downgradeSvgFilename：定稿名 → old-final 名（保留消息 id/序后缀）；非定稿名 → null', () => {
    expect(downgradeSvgFilename('final-12.svg')).toBe('old-final-12.svg');
    expect(downgradeSvgFilename('final-12-3.svg')).toBe('old-final-12-3.svg');
    expect(downgradeSvgFilename('svg-12.svg')).toBeNull();
    expect(downgradeSvgFilename('old-final-12.svg')).toBeNull();
  });

  it('降级名不再被验收/草稿判定误认（三类文件名互斥）', () => {
    const name = 'old-final-7.svg';
    expect(isAcceptanceSvgFilename(name)).toBe(false);
    expect(isDraftSvgFilename(name)).toBe(false);
    expect(isSupersededSvgFilename(name)).toBe(true);
  });
});

describe('isAcceptanceSvgFilename（定稿验收样例文件名约定）', () => {
  it('hub 转存生成的定稿名识别；草稿/异形名不识别', () => {
    expect(isAcceptanceSvgFilename('final-12.svg')).toBe(true);
    expect(isAcceptanceSvgFilename('final-12-2.svg')).toBe(true);
    expect(isAcceptanceSvgFilename('FINAL-12.svg')).toBe(true);
    expect(isAcceptanceSvgFilename('svg-12.svg')).toBe(false);
    expect(isAcceptanceSvgFilename('final-x.svg')).toBe(false);
    expect(isAcceptanceSvgFilename('final-12.png')).toBe(false);
    expect(isAcceptanceSvgFilename('finality-12.svg')).toBe(false);
  });
});

describe('TASK_ATTACHMENT_MIMES（assign 帧任务附件下发白名单）', () => {
  it('= 内联预览四类位图 + image/svg+xml（svg 转存附件可下发 Agent；内联白名单本身不含 svg）', () => {
    expect([...TASK_ATTACHMENT_MIMES]).toEqual([...INLINE_PREVIEW_MIMES, 'image/svg+xml']);
    expect(INLINE_PREVIEW_MIMES).not.toContain('image/svg+xml');
  });
});
