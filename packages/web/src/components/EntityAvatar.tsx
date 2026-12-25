import type { CSSProperties, ReactElement } from 'react';

/**
 * 首字母圆点头像（T-95）：agent/项目统一视觉身份。
 * 参考侧栏底部用户头像的首字母做法，泛化为通用组件：
 * - 字母 = 名字首字符（拉丁大写、中文取首字）；
 * - 底色 = 显式 color（项目 color 字段）优先，缺省按名字哈希确定性派生（同名同色、跨会话稳定）；
 * - 仅叶子节点（项目/Agent）使用；组父节点一律不带头像。
 */

/** 名字哈希派生底色的确定性色板（无 color 字段的实体，如 Agent） */
export const ENTITY_PALETTE = ['#3b82f6', '#10b981', '#8b5cf6', '#f59e0b', '#ef4444', '#06b6d4', '#ec4899', '#84cc16'];

/** 空名/无名实体的兜底底色 */
export const ENTITY_FALLBACK_COLOR = '#64748b';

/** 名字首字符：拉丁大写、中文取首字；空白名兜底 '?' */
export function entityInitial(name: string): string {
  const first = Array.from(name.trim())[0];
  return first ? first.toUpperCase() : '?';
}

/** 底色：显式 color（项目字段）优先；否则名字哈希确定性派生（同名同色） */
export function entityColor(name: string, color?: string | null): string {
  const explicit = color?.trim();
  if (explicit) return explicit;
  const trimmed = name.trim();
  if (!trimmed) return ENTITY_FALLBACK_COLOR;
  // FNV-1a 32bit：确定性、跨会话稳定（Math.imul 防 32 位溢出）
  let hash = 0x811c9dc5;
  for (const ch of trimmed) {
    hash ^= ch.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return ENTITY_PALETTE[hash % ENTITY_PALETTE.length];
}

export interface EntityAvatarProps {
  /** 实体名（项目/Agent 名）：首字母与派生色来源 */
  name: string;
  /** 显式底色（项目 color 字段）；缺省/空 → 名字哈希派生 */
  color?: string | null;
  /** 直径 px（缺省 18，与定稿线框 r=9 一致） */
  size?: number;
  className?: string;
  testId?: string;
}

export function EntityAvatar({ name, color, size = 18, className, testId }: EntityAvatarProps): ReactElement {
  const style: CSSProperties = {
    background: entityColor(name, color),
    width: size,
    height: size,
    fontSize: Math.max(9, Math.round(size * 0.55)),
  };
  return (
    <span className={className ? `entity-avatar ${className}` : 'entity-avatar'} style={style} aria-hidden="true" data-testid={testId}>
      {entityInitial(name)}
    </span>
  );
}