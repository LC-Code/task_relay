import type { ReactElement } from 'react';
import { Icon } from '../Icon';
import { goBack } from '../../router';

export interface BackButtonProps {
  /** 无历史（深链/新开）时的落点路由 */
  fallback: string;
  testid?: string;
  label?: string;
}

/** 移动端返回键（‹）：goBack 优先回真实来源页，无历史落 fallback */
export function BackButton({ fallback, testid = 'mobile-back', label = '返回' }: BackButtonProps): ReactElement {
  return (
    <button type="button" className="mobile-back" data-testid={testid} aria-label={label} onClick={() => goBack(fallback)}>
      <Icon name="chevron-down" />
    </button>
  );
}
