import type { ReactElement } from 'react';
import '../icons.css';
import type { IconName } from '../icons.gen';

export type { IconName } from '../icons.gen';

export interface IconProps {
  name: IconName;
  /** 边长 px（缺省 14，匹配常规按钮字号；便签小按钮 12、模态关闭 16） */
  size?: number;
}

/**
 * 装饰性图标（CSS mask 方案）：DOM 仅 <span>，零 <svg> 元素——第三方 XSS 审计
 * （test/third-party/xss.tp.test.tsx）断言受审组件树内无 svg 节点（防注入 <svg onload> 被解析）。
 * 颜色跟随 currentColor（深浅按钮底色自适应）；图标一律 aria-hidden，语义由按钮文字/aria-label 承载。
 * 几何源 lucide-react（MIT），名称清单由 scripts/gen-icons.mjs 生成（src/icons.gen.ts）；
 * 新增图标：gen-icons.mjs 的 ICONS 加一名后 `npm run gen:icons`。
 */
export function Icon({ name, size = 14 }: IconProps): ReactElement {
  return <span className={`ic ic-${name}`} style={{ width: size, height: size }} aria-hidden="true" />;
}