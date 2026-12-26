/**
 * ChatToasts：会话回复 toast 卡（T-115）。
 * 独立数据源（chat.event 帧驱动入队，不入通知中心）；渲染进 NotificationToasts 共用
 * 堆叠容器；30s 自动消失；点击跳会话并消失；topic 缺省回退文案。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { act } from '@testing-library/react';
import { ChatToasts, CHAT_TOAST_AUTO_DISMISS_MS } from '../../src/components/ChatToasts';
import type { ChatReplyToast } from '../../src/state/chatUnread';

const toast = (over: Partial<ChatReplyToast> & { key: number }): ChatReplyToast => ({
  sessionId: 7,
  topic: '拆分收口方案',
  snippet: '收到，已按两提交收口并推送',
  ...over,
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('ChatToasts（T-115 会话回复 toast）', () => {
  it('渲染 toast 卡：标题=Agent 回复了「主题」+ 内容预览；空队列不渲染', () => {
    const { container } = render(<ChatToasts toasts={[]} onDismiss={vi.fn()} />);
    expect(container).toBeEmptyDOMElement();
    render(<ChatToasts toasts={[toast({ key: 1 })]} onDismiss={vi.fn()} />);
    expect(screen.getByTestId('chat-toast-1')).toHaveTextContent('Agent 回复了「拆分收口方案」');
    expect(screen.getByTestId('chat-toast-1')).toHaveTextContent('收到，已按两提交收口并推送');
  });

  it('topic 缺省 → 「Agent 回复了一条消息」回退文案', () => {
    render(<ChatToasts toasts={[toast({ key: 2, topic: null })]} onDismiss={vi.fn()} />);
    expect(screen.getByTestId('chat-toast-2')).toHaveTextContent('Agent 回复了一条消息');
  });

  it('点击卡片 → 跳对应会话（#/chats/:id 链接）并 dismiss', async () => {
    const user = userEvent.setup();
    const onDismiss = vi.fn();
    render(<ChatToasts toasts={[toast({ key: 3, sessionId: 42 })]} onDismiss={onDismiss} />);
    const link = screen.getByTestId('chat-toast-main-3');
    expect(link).toHaveAttribute('href', '#/chats/42');
    await user.click(link);
    expect(onDismiss).toHaveBeenCalledWith(3);
  });

  it('关闭按钮 → dismiss', async () => {
    const user = userEvent.setup();
    const onDismiss = vi.fn();
    render(<ChatToasts toasts={[toast({ key: 4 })]} onDismiss={onDismiss} />);
    await user.click(screen.getByTestId('chat-toast-close-4'));
    expect(onDismiss).toHaveBeenCalledWith(4);
  });

  it('30s 自动消失（onDismiss 回调）', async () => {
    vi.useFakeTimers();
    const onDismiss = vi.fn();
    render(<ChatToasts toasts={[toast({ key: 5 })]} onDismiss={onDismiss} />);
    expect(onDismiss).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(CHAT_TOAST_AUTO_DISMISS_MS + 1);
    });
    expect(onDismiss).toHaveBeenCalledWith(5);
  });
});
