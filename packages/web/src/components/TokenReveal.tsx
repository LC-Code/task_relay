import type { ReactElement } from 'react';
import { Icon } from './Icon';
import { useCopyFeedback } from '../clipboard';

export interface TokenRevealProps {
  token: string;
  onDismiss: () => void;
}

/** Agent token 一次性展示面板（v2.2 定案：Hub 不存可逆副本，仅创建时返回） */
export function TokenReveal({ token, onDismiss }: TokenRevealProps): ReactElement {
  const { state, run } = useCopyFeedback();

  return (
    <div className="token-panel" data-testid="agent-token-panel" role="alert">
      <p className="token-warning">该 token 创建/重置时仅展示一次明文，属主可在列表「接入」再次取回；请立即复制保存。</p>
      <code className="token-value" data-testid="agent-token-value">
        {token}
      </code>
      <div className="token-actions">
        <button type="button" data-testid="agent-token-copy" onClick={() => void run(token)}>
          {state === 'ok' ? <Icon name="check" /> : state === 'fail' ? <Icon name="copy-x" /> : <Icon name="copy" />}
          {state === 'ok' ? '已复制' : state === 'fail' ? '复制失败' : '复制'}
        </button>
        <button type="button" onClick={onDismiss}>
          <Icon name="check" />
          我已保存，关闭
        </button>
      </div>
      {state === 'fail' ? <p className="copy-fail-hint">自动复制失败：请手动选择明文复制。</p> : null}
    </div>
  );
}