/* 由 scripts/gen-icons.mjs 生成——勿手改。图标名清单与 icons.css 规则同源。 */
export const ICON_NAMES = [
  'archive',
  'archive-restore',
  'ban',
  'check',
  'check-check',
  'circle-check',
  'circle-x',
  'copy',
  'copy-x',
  'download',
  'git-branch',
  'image-plus',
  'key-round',
  'log-out',
  'plug',
  'plus',
  'rotate-ccw',
  'send',
  'shield-check',
  'square-pen',
  'trash-2',
  'user',
  'x',
] as const;

export type IconName = (typeof ICON_NAMES)[number];
