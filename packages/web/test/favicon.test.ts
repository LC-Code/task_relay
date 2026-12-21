/**
 * T-47 站点图标（favicon）回归测试。
 * 浏览器标签页缺图标时会显示默认地球图标，形同「不正经网站」（用户投诉原话）。
 * 断言 index.html 声明图标链接 + public/ 静态资源就位 + SVG 资源无脚本注入面。
 * 经 vite ?raw/?url 导入（web 包 tsconfig 不含 node types）。
 */
import appleTouchIconUrl from '../public/apple-touch-icon.png?url';
import faviconPngUrl from '../public/favicon-32.png?url';
import faviconSvg from '../public/favicon.svg?raw';
import indexHtml from '../index.html?raw';
import { describe, expect, it } from 'vitest';

describe('站点图标 favicon（T-47）', () => {
  it('index.html 声明 svg/png favicon 与 apple-touch-icon 三类链接', () => {
    expect(indexHtml).toContain('<link rel="icon" type="image/svg+xml" href="/favicon.svg" />');
    expect(indexHtml).toContain('<link rel="icon" type="image/png" sizes="32x32" href="/favicon-32.png" />');
    expect(indexHtml).toContain('<link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png" />');
  });

  it('public/ 下图标资源就位且 favicon.svg 为无脚本纯矢量', () => {
    expect(faviconSvg).toContain('<svg');
    expect(faviconSvg).not.toContain('<script');
    expect(faviconSvg).not.toMatch(/\son\w+=/);
    expect(faviconPngUrl.length).toBeGreaterThan(0);
    expect(appleTouchIconUrl.length).toBeGreaterThan(0);
  });
});