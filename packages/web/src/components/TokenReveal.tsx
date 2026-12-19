import { useState, type ReactElement } from 'react';

export interface TokenRevealProps {
  token: string;
  onDismiss: () => void;
}

/** Agent token 一次性展示面板（v2.2 定案：Hub 不存可逆副本，仅创建时返回） */
export function TokenReveal({ token, onDismiss }: TokenRevealProps): ReactElement {
  const [copied, setCopied] = useState(false);

  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(token);
      setCopied(true);
    } catch {
      /* 剪贴板不可用（权限/非安全上下文）：用户可手动选择复制 */
    }
  };

  return (
    <div className="token-panel" data-testid="agent-token-panel" role="alert">
      <p className="token-warning">该 token 仅展示一次，请立即复制保存；关闭或刷新后无法再次查看。</p>
      <code className="token-value" data-testid="agent-token-value">
        {token}
      </code>
      <div className="token-actions">
        <button type="button" data-testid="agent-token-copy" onClick={() => void copy()}>
          {copied ? '已复制' : '复制'}
        </button>
        <button type="button" onClick={onDismiss}>
          我已保存，关闭
        </button>
      </div>
    </div>
  );
}