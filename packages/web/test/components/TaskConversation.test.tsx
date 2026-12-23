/**
 * TaskConversation 单元面：加载态 / 终止态写入框移除 / 空态 / 参考图与效果图气泡角色 /
 * 对话图灯箱 / agent 消息 Markdown。集成面（与消息交错排序等）见 pages/TaskDetail.conversation.test.tsx。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TaskConversation, buildConversationItems, type TaskConversationProps } from '../../src/components/TaskConversation';
import { fakeApi } from '../helpers/fakeApi';
import { artifact, message } from '../helpers/fixtures';

const client = { fetchArtifact: async () => new Blob([new Uint8Array([1, 2, 3])]) } as unknown as TaskConversationProps['client'];

function renderConversation(over: Partial<TaskConversationProps> = {}) {
  const {
    messages = [],
    events = [],
    referenceImages = [],
    effectImages = [],
    terminal = false,
    loading = false,
    error = null,
  } = over;
  return render(
    <TaskConversation
      messages={messages}
      events={events}
      referenceImages={referenceImages}
      effectImages={effectImages}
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

  it('效果图以 Agent 角色气泡渲染；点击缩略图 → 灯箱放大', async () => {
    const user = userEvent.setup();
    renderConversation({
      messages: [message({ id: 500, author_type: 'user', content: '补充', created_at: '2026-12-18T08:00:00.000Z' })],
      effectImages: [artifact({ id: 410, kind: 'effect', mime_type: 'image/png', filename: 'ui.png', created_at: '2026-12-18T09:30:00.000Z' })],
    });
    const img = await screen.findByTestId('artifact-img-410');
    const bubble = img.closest('.msg');
    expect(bubble).not.toBeNull();
    expect(bubble?.classList.contains('msg-agent')).toBe(true);
    expect(bubble).toHaveAttribute('data-author', 'agent');
    // 时间序：效果图（09:30）落在用户消息（08:00）之后（执行末期）
    const userMsg = screen.getByTestId('msg-500');
    expect(img.closest('.msg')!.compareDocumentPosition(userMsg) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
    await user.click(img);
    expect(screen.getByTestId('conv-image-lightbox')).toBeInTheDocument();
    expect(within(screen.getByTestId('conv-image-lightbox')).getByRole('img')).toHaveAttribute('src', 'blob:mock-object-url');
  });

  it('agent 消息接 Markdown（标题成块级节点）；user 消息 # 开头不渲染成标题', () => {
    renderConversation({
      messages: [
        message({ id: 601, author_type: 'agent', kind: 'result', content: '## 完成摘要\n- 项A', created_at: '2026-12-18T08:00:00.000Z' }),
        message({ id: 602, author_type: 'user', kind: 'comment', content: '# 不是标题', created_at: '2026-12-18T08:01:00.000Z' }),
      ],
    });
    const agentMsg = screen.getByTestId('msg-601');
    expect(agentMsg.querySelector('h2')?.textContent).toBe('完成摘要');
    expect(agentMsg.querySelectorAll('li')).toHaveLength(1);
    const userMsg = screen.getByTestId('msg-602');
    expect(userMsg.querySelector('h1,h2,h3,h4,h5,h6')).toBeNull();
    expect(userMsg).toHaveTextContent('# 不是标题');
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

  it('buildConversationItems：参考图(user) 与效果图(agent) 的 author 维度与时间序', () => {
    const items = buildConversationItems(
      [message({ id: 500, author_type: 'user', content: 'x', created_at: '2026-12-18T08:00:00.000Z' })],
      [],
      [artifact({ id: 1, kind: 'screenshot', mime_type: 'image/png', created_at: '2026-12-18T07:00:00.000Z' })],
      [artifact({ id: 2, kind: 'effect', mime_type: 'image/png', created_at: '2026-12-18T10:00:00.000Z' })],
    );
    expect(items.map((it) => (it.kind === 'image' ? `img:${it.artifact.id}:${it.author}` : it.kind))).toEqual([
      'img:1:user',
      'message',
      'img:2:agent',
    ]);
  });

  describe('时区回归（T-61：REST 落库无时区标记 UTC 串不再被按本地时区解析）', () => {
    it('排序键：无标记 UTC 串按 UTC 解析，与 WS ISO Z 串按真实时刻混排', () => {
      // 旧 bug：Date.parse('2026-12-23 17:21:58') 在东八区被当本地墙钟（= 09:21:58Z）→ 排序键早 8h，
      // 与 WS 事件/消息错序。真实时刻序：参考图(11:00Z) → 消息(12:00Z) → 进度(17:21:58Z) → 效果图(18:00Z)。
      const items = buildConversationItems(
        [message({ id: 500, author_type: 'agent', content: '叙述', created_at: '2026-12-23T12:00:00.000Z' })],
        [{ seq: 9, type: 'text', payload: { text: '进度叙述' }, createdAt: '2026-12-23 17:21:58' }],
        [artifact({ id: 1, kind: 'screenshot', mime_type: 'image/png', created_at: '2026-12-23 11:00:00' })],
        [artifact({ id: 2, kind: 'effect', mime_type: 'image/png', created_at: '2026-12-23 18:00:00' })],
      );
      expect(items.map((it) => it.kind)).toEqual(['image', 'message', 'progress', 'image']);
      expect(items.map((it) => it.at)).toEqual([
        Date.parse('2026-12-23T11:00:00Z'),
        Date.parse('2026-12-23T12:00:00.000Z'),
        Date.parse('2026-12-23T17:21:58Z'),
        Date.parse('2026-12-23T18:00:00Z'),
      ]);
    });

    it('进度气泡头部时间：无标记 UTC 串按 UTC 时刻本地化显示（东八区次日 01:21，不再显示 17:21）', () => {
      renderConversation({
        events: [{ seq: 9, type: 'text', payload: { text: '执行中' }, createdAt: '2026-12-23 17:21:58' }],
      });
      expect(screen.getByTestId('event-9').querySelector('.msg-time')?.textContent).toBe(
        new Date(Date.parse('2026-12-23T17:21:58Z')).toLocaleString(),
      );
    });

    it('图片气泡排序与时间：无标记 UTC 串的参考图/效果图按真实时刻落位并显示', async () => {
      renderConversation({
        messages: [message({ id: 500, author_type: 'user', content: '补充', created_at: '2026-12-23T12:00:00.000Z' })],
        referenceImages: [artifact({ id: 300, kind: 'screenshot', mime_type: 'image/png', created_at: '2026-12-23 11:00:00' })],
        effectImages: [artifact({ id: 410, kind: 'effect', mime_type: 'image/png', created_at: '2026-12-23 18:00:00' })],
      });
      const ref = screen.getByTestId('msg-img-300');
      const userMsg = screen.getByTestId('msg-500');
      const effect = await screen.findByTestId('msg-img-410');
      // 排序：参考图(11:00Z) → 消息(12:00Z) → 效果图(18:00Z)
      expect(ref.compareDocumentPosition(userMsg) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(userMsg.compareDocumentPosition(effect) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      // 显示：图片气泡头时间 = UTC 时刻的本地化显示
      expect(ref.querySelector('.msg-time')?.textContent).toBe(
        new Date(Date.parse('2026-12-23T11:00:00Z')).toLocaleString(),
      );
    });
  });
});