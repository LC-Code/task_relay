import { describe, expect, it } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AgentChatPanel } from '../../src/components/AgentChatPanel';
import { fakeApi } from '../helpers/fakeApi';
import { loadChatDraft, saveChatDraft, setChatDraftStorage } from '../../src/chat-draft';
import type { ChatMessage, ChatSession } from '../../src/api/types';

/**
 * AgentChatPanel 草稿持久化集成（T-124）：挂载恢复文本/图片种子、节流存、发送清草稿、
 * 状态限定（已结束/草稿态不存取）、会话间不串。
 */

const session = (over: Partial<ChatSession> = {}): ChatSession => ({
  id: 1,
  project_id: 1,
  status: 'active',
  session_id: null,
  summary: null,
  created_at: '2026-12-26 08:00:00',
  updated_at: '2026-12-26 08:00:00',
  ...over,
});

const msg = (over: Partial<ChatMessage> & { id: number }): ChatMessage => ({
  role: 'user',
  kind: 'message',
  content: 'c',
  status: 'replied',
  error: null,
  created_at: '2026-12-26 08:00:00',
  ...over,
});

function renderPanel(props: Partial<React.ComponentProps<typeof AgentChatPanel>> = {}, state: { messages?: ChatMessage[]; sess?: ChatSession } = {}) {
  const sess = state.sess ?? session();
  fakeApi((call) => {
    if (call.method === 'GET' && call.path === `/api/chat/sessions/${sess.id}`) {
      const messages = state.messages ?? [];
      return { status: 200, body: { session: sess, messages, last_id: messages.at(-1)?.id ?? null } };
    }
    if (call.method === 'POST' && call.path === `/api/chat/sessions/${sess.id}/messages`) {
      return { status: 201, body: { message: msg({ id: 100, role: 'user', content: String((call.body as { content?: string }).content ?? ''), status: 'pending' }) } };
    }
    return { status: 404, body: { error: 'not_found' } };
  });
  return render(<AgentChatPanel session={sess} pollIntervalMs={10} onClose={() => undefined} {...props} />);
}

/** 等过节流窗口（300ms）+ 余量 */
const settle = async (): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, 450));
};

describe('AgentChatPanel 草稿持久化（T-124）', () => {
  it('active 会话挂载恢复：文本回填输入框 + 待发送图缩略图（fetch 404 → 文件名占位）', async () => {
    saveChatDraft(1, { text: '半写草稿', images: [{ id: 7, filename: 'draft.png' }] });
    renderPanel();
    expect(screen.getByTestId('chat-input')).toHaveValue('半写草稿');
    await waitFor(() => expect(screen.getByText('draft.png')).toBeInTheDocument());
    expect(screen.getByTestId('chat-send')).toBeEnabled(); // 恢复后有内容可发
  });

  it('输入节流保存：停顿 300ms 后草稿落盘（文本 + 图片队列）', async () => {
    const user = userEvent.setup();
    renderPanel();
    await user.type(screen.getByTestId('chat-input'), '写一半');
    await waitFor(() => expect(loadChatDraft(1)?.text).toBe('写一半'), { timeout: 2000 });
  });

  it('发送成功 → 该会话草稿清空', async () => {
    const user = userEvent.setup();
    saveChatDraft(1, { text: '旧草稿', images: [] });
    renderPanel();
    expect(screen.getByTestId('chat-input')).toHaveValue('旧草稿');
    await user.click(screen.getByTestId('chat-send'));
    await waitFor(() => expect(loadChatDraft(1)).toBeNull());
  });

  it('复活态（converted + reviveOnFirstSend）恢复并回填', () => {
    saveChatDraft(1, { text: '复活草稿', images: [] });
    renderPanel({ reviveOnFirstSend: true, onFirstSend: async () => undefined }, { sess: session({ status: 'converted' }) });
    expect(screen.getByTestId('chat-input')).toHaveValue('复活草稿');
  });

  it('已结束会话（closed 非复活）：不恢复回填、不以空值覆盖旧草稿', async () => {
    saveChatDraft(1, { text: '旧草稿', images: [] });
    renderPanel({}, { sess: session({ status: 'closed' }) });
    expect(screen.getByTestId('chat-input')).toHaveValue(''); // 只读态不回填
    expect(screen.getByTestId('chat-input')).toBeDisabled();
    await settle();
    expect(loadChatDraft(1)?.text).toBe('旧草稿'); // 不存不覆盖
  });

  it('切换会话不串草稿：逐会话恢复各自草稿', () => {
    saveChatDraft(1, { text: '草稿 A', images: [] });
    saveChatDraft(2, { text: '草稿 B', images: [] });
    const view1 = renderPanel({}, { sess: session({ id: 1 }) });
    expect(screen.getByTestId('chat-input')).toHaveValue('草稿 A');
    view1.unmount();
    renderPanel({}, { sess: session({ id: 2 }) });
    expect(screen.getByTestId('chat-input')).toHaveValue('草稿 B');
  });

  it('草稿态面板（session=null）：键入不产生草稿存取', async () => {
    const user = userEvent.setup();
    // 注入自有内存存储：断言键入后无任何草稿落盘（草稿态无会话 id，不存不恢复）
    const mem = new Map<string, string>();
    setChatDraftStorage({
      getItem: (key) => mem.get(key) ?? null,
      setItem: (key, value) => {
        mem.set(key, value);
      },
    });
    render(<AgentChatPanel session={null} pollIntervalMs={10} draftProjectId={1} onFirstSend={async () => undefined} />);
    await user.type(screen.getByTestId('chat-input'), '草稿态首条');
    await settle();
    expect(mem.size).toBe(0);
  });
});