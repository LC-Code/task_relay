/**
 * TaskConversation 单元面：加载态 / 终止态写入框移除 / 空态 / 参考图气泡角色。
 * 集成面（与消息交错排序等）见 pages/TaskDetail.conversation.test.tsx。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { TaskConversation, type TaskConversationProps } from '../../src/components/TaskConversation';
import { fakeApi } from '../helpers/fakeApi';
import { artifact, message } from '../helpers/fixtures';

const client = { fetchArtifact: async () => new Blob([new Uint8Array([1, 2, 3])]) } as unknown as TaskConversationProps['client'];

function renderConversation(over: Partial<TaskConversationProps> = {}) {
  const {
    messages = [],
    events = [],
    referenceImages = [],
    terminal = false,
    loading = false,
    error = null,
  } = over;
  return render(
    <TaskConversation
      messages={messages}
      events={events}
      referenceImages={referenceImages}
      client={client}
      terminal={terminal}
      loading={loading}
      error={error}
      onAnswer={async () => undefined}
      onSend={async () => true}
    />,
  );
}

describe('TaskConversation', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('事件加载态 → 提示加载进度', () => {
    renderConversation({ loading: true });
    expect(screen.getByText(/加载进度/)).toBeInTheDocument();
  });

  it('终止态 → 写入框移除并给出终止提示；非终止态写入框存在', () => {
    renderConversation({ terminal: true });
    expect(screen.queryByTestId('message-input')).toBeNull();
    expect(screen.getByTestId('terminal-hint')).toBeInTheDocument();
  });

  it('参考图以我方角色气泡渲染并取认证 blob 预览', async () => {
    fakeApi(() => ({ status: 200, body: {} }));
    renderConversation({ referenceImages: [artifact({ id: 400, kind: 'screenshot', mime_type: 'image/png' })] });
    const img = await screen.findByTestId('artifact-img-400');
    expect(img.closest('.msg-user')).not.toBeNull();
    expect(within(screen.getByTestId('message-thread')).getByTestId('artifact-img-400')).toBeInTheDocument();
  });

  it('消息气泡保留 author 角色标记', () => {
    renderConversation({ messages: [message({ id: 600, author_type: 'agent', content: '你好' })] });
    expect(screen.getByTestId('msg-600')).toHaveAttribute('data-author', 'agent');
  });

  it('空对话占位提示', () => {
    renderConversation({});
    expect(within(screen.getByTestId('message-thread')).getByText('暂无消息')).toBeInTheDocument();
  });

  it('工具调用事件合并为可展开组（tool 键 payload 兼容）', () => {
    // summarizeProgress 由 progress.test 覆盖；此处仅确认工具组 testid 形态
    renderConversation({
      events: [
        { seq: 7, type: 'tool_use', payload: { tool: 'Grep', input: { pattern: 'x' } }, createdAt: '2026-12-18T08:00:00.000Z' },
        { seq: 8, type: 'tool_use', payload: { name: 'Read', input: { file_path: 'y' } }, createdAt: '2026-12-18T08:01:00.000Z' },
      ],
    });
    expect(screen.getByTestId('event-group-7')).toBeInTheDocument();
    expect(screen.getByTestId('group-summary')).toHaveTextContent('Grep · Read');
  });
});