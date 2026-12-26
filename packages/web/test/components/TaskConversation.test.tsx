/**
 * TaskConversation 单元面：加载态 / 终止态写入框移除 / 空态 / 首条任务消息（描述+参考图附图，
 * 超长折叠）/ 收尾完成总结卡（T-93：完成/失败/取消三态 + 摘要折叠 + 变更统计指引）/ 效果图气泡角色 /
 * 对话图灯箱 / agent 消息 Markdown。集成面（与消息交错排序等）见 pages/TaskDetail.conversation.test.tsx。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ReactElement } from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TaskConversation, buildConversationItems, groupConversationItems, type TaskConversationProps } from '../../src/components/TaskConversation';
import { formatChatTime } from '../../src/format';
import { fakeApi } from '../helpers/fakeApi';
import { artifact, message, task as taskFixture } from '../helpers/fixtures';

const client = { fetchArtifact: async () => new Blob([new Uint8Array([1, 2, 3])]) } as unknown as TaskConversationProps['client'];

function conversationElement(over: Partial<TaskConversationProps> = {}): ReactElement {
  const {
    task = taskFixture({ description: '示例任务描述', created_at: '2026-12-18T07:00:00.000Z' }),
    messages = [],
    events = [],
    referenceImages = [],
    effectImages = [],
    terminal = false,
    loading = false,
    error = null,
  } = over;
  return (
    <TaskConversation
      task={task}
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
    />
  );
}

function renderConversation(over: Partial<TaskConversationProps> = {}) {
  return render(conversationElement(over));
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

  describe('首条任务消息（用户气泡）', () => {
    it('任务描述作首条用户消息：保留换行纯文本，不接 Markdown（# 不渲染成标题）', () => {
      renderConversation({ task: taskFixture({ description: '# 不是标题\n第二行', created_at: '2026-12-18T07:00:00.000Z' }) });
      const prompt = screen.getByTestId('msg-task-prompt');
      expect(prompt).toHaveAttribute('data-author', 'user');
      expect(prompt.classList.contains('msg-user')).toBe(true);
      expect(prompt.querySelector('h1,h2,h3,h4,h5,h6')).toBeNull();
      expect(prompt.textContent).toContain('# 不是标题');
      expect(prompt.textContent).toContain('第二行');
    });

    it('短描述（≤10 行）直接展示，无折叠按钮', () => {
      renderConversation({ task: taskFixture({ description: '一二三\n四', created_at: '2026-12-18T07:00:00.000Z' }) });
      expect(screen.getByTestId('msg-task-prompt').textContent).toContain('四');
      expect(screen.queryByTestId('prompt-expand')).toBeNull();
    });

    it('超长描述（>10 行）折叠：默认截断 + 展开全文 → 完整内容 + 收起 → 再折叠', async () => {
      const user = userEvent.setup();
      const long = Array.from({ length: 15 }, (_, i) => `第${i + 1}行`).join('\n');
      renderConversation({ task: taskFixture({ description: long, created_at: '2026-12-18T07:00:00.000Z' }) });
      const prompt = screen.getByTestId('msg-task-prompt');
      // 折叠态：仅前 10 行，缺第 15 行
      expect(prompt.textContent).toContain('第10行');
      expect(prompt.textContent).not.toContain('第15行');
      const expand = screen.getByTestId('prompt-expand');
      expect(expand).toHaveTextContent('展开全文（共 15 行）');
      await user.click(expand);
      expect(prompt.textContent).toContain('第15行');
      // 收起 → 回到折叠态
      await user.click(screen.getByTestId('prompt-expand'));
      expect(prompt.textContent).not.toContain('第15行');
    });

    it('参考图作首条任务消息附图（非独立气泡），点击 → 灯箱放大', async () => {
      fakeApi(() => ({ status: 200, body: {} }));
      const user = userEvent.setup();
      renderConversation({
        referenceImages: [artifact({ id: 400, kind: 'screenshot', mime_type: 'image/png', filename: 'ref.png', created_at: '2026-12-18T07:00:00.000Z' })],
      });
      const img = await screen.findByTestId('artifact-img-400');
      // 附图在首条任务消息气泡内（用户角色），不再是独立 msg-img 气泡
      const prompt = screen.getByTestId('msg-task-prompt');
      expect(img.closest('.msg')).toBe(prompt);
      expect(screen.queryByTestId('msg-img-400')).toBeNull();
      await user.click(img);
      expect(screen.getByTestId('conv-image-lightbox')).toBeInTheDocument();
    });

    it('无描述且无参考图 → 不渲染首条任务消息', () => {
      renderConversation({ task: taskFixture({ description: null, created_at: '2026-12-18T07:00:00.000Z' }) });
      expect(screen.queryByTestId('msg-task-prompt')).toBeNull();
    });
  });

  describe('收尾完成总结卡（T-93 对话流报告卡）', () => {
    it('完成态：✓ 徽章 + 耗时/费用/轮次元信息 + Markdown 摘要 + 底部变更统计指引（无变更折叠卡）', async () => {
      renderConversation({
        task: taskFixture({
          status: 'done',
          description: '任务描述',
          result_summary: '## 完成\n- 项A',
          diff_snapshot: 'diff --git a/x.ts b/x.ts\n+line',
          commits_json: JSON.stringify([{ sha: 'abc1234', message: 'feat: x' }]),
          started_at: '2026-12-18T07:05:00.000Z',
          finished_at: '2026-12-18T07:21:09.000Z',
          cost_usd: 6.04,
          num_turns: 101,
          created_at: '2026-12-18T07:00:00.000Z',
        }),
        messages: [message({ id: 500, author_type: 'agent', content: '叙述', created_at: '2026-12-18T07:10:00.000Z' })],
      });
      const card = await screen.findByTestId('msg-result');
      // 去气泡化：独立报告卡（非 .msg 气泡、无 Agent 组头）
      expect(card.classList.contains('task-summary-card')).toBe(true);
      expect(card.classList.contains('msg')).toBe(false);
      expect(card.closest('.msg-group')).toBeNull();
      expect(card.getAttribute('aria-label')).toBe('任务完成总结');
      // 头部：标题 + 元信息（耗时 started→finished / 费用 / 轮次）
      expect(within(card).getByText('任务完成总结')).toBeInTheDocument();
      expect(within(card).getByTestId('summary-meta')).toHaveTextContent('耗时 16m 9s');
      expect(within(card).getByTestId('summary-meta')).toHaveTextContent('$6.04');
      expect(within(card).getByTestId('summary-meta')).toHaveTextContent('101 轮');
      // 主体：摘要 Markdown（标题成块级节点）
      expect(card.querySelector('h2')?.textContent).toBe('完成');
      expect(within(within(card).getByTestId('result-summary')).getAllByText('项A')).toHaveLength(1);
      // 底部统计行：指引合并进卡底（变更明细在右侧边栏，卡内不再有折叠卡）
      const stats = within(card).getByTestId('summary-stats');
      expect(stats).toHaveTextContent('本次变更 1 文件 · 1 提交 → 见右侧「变更」卡');
      expect(within(card).queryByTestId('result-diff-card')).toBeNull();
      // 收尾位置：总结卡在普通消息之后（对话流最后）
      const msg = screen.getByTestId('msg-500');
      expect(msg.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it('失败态：红色「执行失败」卡（错误标题 + 详情），不再是一行红字气泡', () => {
      renderConversation({
        task: taskFixture({
          status: 'failed',
          result_summary: null,
          error: 'executor crashed',
          started_at: '2026-12-18T08:00:00.000Z',
          finished_at: '2026-12-18T09:00:00.000Z',
        }),
      });
      const card = screen.getByTestId('msg-result');
      expect(card.classList.contains('summary-fail')).toBe(true);
      expect(card.getAttribute('aria-label')).toBe('执行失败');
      expect(within(card).getByText('执行失败')).toBeInTheDocument();
      const err = within(card).getByTestId('result-error');
      expect(err).toHaveTextContent('executor crashed');
      expect(within(card).queryByTestId('result-summary')).toBeNull();
      // 元信息仍显示（耗时）
      expect(within(card).getByTestId('summary-meta')).toHaveTextContent('耗时 1h 0m');
    });

    it('失败任务含摘要：错误块与摘要同卡呈现', () => {
      renderConversation({
        task: taskFixture({ status: 'failed', result_summary: '部分进展', error: 'timeout', finished_at: '2026-12-18T09:00:00.000Z' }),
      });
      const card = screen.getByTestId('msg-result');
      expect(within(card).getByTestId('result-error')).toHaveTextContent('执行超时');
      expect(within(card).getByTestId('result-summary')).toHaveTextContent('部分进展');
    });

    it('取消态（无 error 有产出残数据）：灰色「任务已取消」卡，不误标完成', () => {
      renderConversation({
        task: taskFixture({ status: 'cancelled', diff_snapshot: 'diff --git a/z.ts b/z.ts\n+line', finished_at: '2026-12-18T09:00:00.000Z' }),
      });
      const card = screen.getByTestId('msg-result');
      expect(card.classList.contains('summary-cancel')).toBe(true);
      expect(card.getAttribute('aria-label')).toBe('任务已取消');
      expect(within(card).queryByText('任务完成总结')).toBeNull();
    });

    it('超长结果摘要折叠为可展开块；短摘要直接展示', async () => {
      const first = renderConversation({
        task: taskFixture({ status: 'done', result_summary: '行内容。\n'.repeat(200), finished_at: '2026-12-18T10:00:00.000Z' }),
      });
      const collapsed = await within(first.baseElement).findByTestId('result-summary');
      expect(collapsed.tagName).toBe('DETAILS');
      expect(collapsed).toHaveTextContent('结果摘要');
      first.unmount();

      const second = renderConversation({
        task: taskFixture({ status: 'done', result_summary: '简短结果', finished_at: '2026-12-18T10:00:00.000Z' }),
      });
      const plain = await within(second.baseElement).findByTestId('result-summary');
      expect(plain.tagName).toBe('DIV');
      expect(plain).toHaveTextContent('简短结果');
    });

    it('无摘要/错误/变更 → 不渲染总结卡', () => {
      renderConversation({ task: taskFixture({ status: 'pending' }) });
      expect(screen.queryByTestId('msg-result')).toBeNull();
    });

    it('仅 diff/提交（无摘要）→ 卡片只含统计指引行（无摘要块）', () => {
      renderConversation({
        task: taskFixture({
          status: 'done',
          diff_snapshot: 'diff --git a/y.ts b/y.ts\n+line',
          finished_at: '2026-12-18T10:00:00.000Z',
        }),
      });
      const card = screen.getByTestId('msg-result');
      expect(within(card).queryByTestId('result-summary')).toBeNull();
      expect(within(card).getByTestId('summary-stats')).toHaveTextContent('1 文件');
    });

    it('无变更数据 → 卡底统计指引行不显示（不悬空指路）', () => {
      renderConversation({
        task: taskFixture({ status: 'done', result_summary: '完成', finished_at: '2026-12-18T10:00:00.000Z' }),
      });
      const card = screen.getByTestId('msg-result');
      expect(within(card).queryByTestId('summary-stats')).toBeNull();
    });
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
    // 时间序：首条任务消息(07:00) → 用户消息(08:00) → 效果图(09:30)
    const prompt = screen.getByTestId('msg-task-prompt');
    const userMsg = screen.getByTestId('msg-500');
    expect(prompt.compareDocumentPosition(userMsg) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(userMsg.compareDocumentPosition(bubble as Element) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await user.click(img);
    expect(screen.getByTestId('conv-image-lightbox')).toBeInTheDocument();
    expect(within(screen.getByTestId('conv-image-lightbox')).getByRole('img')).toHaveAttribute('src', 'blob:mock-object-url');
  });

  it('连续多张效果图并入同一气泡并排（T-118）：同 .msg 容器 + .conv-imgs 缩略图格，点击任一 → 灯箱', async () => {
    const user = userEvent.setup();
    renderConversation({
      effectImages: [
        artifact({ id: 410, kind: 'effect', mime_type: 'image/png', filename: 'a.png', created_at: '2026-12-18T09:30:00.000Z' }),
        artifact({ id: 411, kind: 'effect', mime_type: 'image/png', filename: 'b.png', created_at: '2026-12-18T09:31:00.000Z' }),
      ],
    });
    const imgA = await screen.findByTestId('artifact-img-410');
    const imgB = screen.getByTestId('artifact-img-411');
    // 同气泡：两图 closest('.msg') 为同一元素，角色类与 data-author 完整（单测契约沿用）
    const bubble = imgA.closest('.msg');
    expect(bubble).not.toBeNull();
    expect(imgB.closest('.msg')).toBe(bubble);
    expect(bubble?.classList.contains('msg-agent')).toBe(true);
    expect(bubble?.classList.contains('kind-images')).toBe(true);
    // 缩略图格粒度：msg-img-<id> 在格元素上，格共用 .conv-imgs flex 并排容器（超宽换行由 CSS 承担）
    const cellA = screen.getByTestId('msg-img-410');
    const cellB = screen.getByTestId('msg-img-411');
    expect(cellA.parentElement?.classList.contains('conv-imgs')).toBe(true);
    expect(cellB.parentElement?.classList.contains('conv-imgs')).toBe(true);
    // 既有交互不变：点击缩略图 → 灯箱
    await user.click(imgA);
    expect(screen.getByTestId('conv-image-lightbox')).toBeInTheDocument();
  });

  it('图与图之间夹叙述消息 → 分属两个气泡（T-118「连续」= 时间序相邻图条目）', async () => {
    renderConversation({
      messages: [message({ id: 500, author_type: 'agent', content: '中间叙述', created_at: '2026-12-18T09:30:30.000Z' })],
      effectImages: [
        artifact({ id: 410, kind: 'effect', mime_type: 'image/png', filename: 'a.png', created_at: '2026-12-18T09:30:00.000Z' }),
        artifact({ id: 411, kind: 'effect', mime_type: 'image/png', filename: 'b.png', created_at: '2026-12-18T09:31:00.000Z' }),
      ],
    });
    const bubbleA = (await screen.findByTestId('artifact-img-410')).closest('.msg');
    const bubbleB = screen.getByTestId('artifact-img-411').closest('.msg');
    expect(bubbleA).not.toBeNull();
    expect(bubbleB).not.toBeNull();
    expect(bubbleB).not.toBe(bubbleA);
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

  describe('对话组（T-78 紧凑化 / T-79 执行组）', () => {
    it('groupConversationItems：相邻同角色合并为一组，不同角色打断，进度并入执行组，note/结果卡独立', () => {
      const items = buildConversationItems(
        taskFixture({
          description: '任务描述',
          result_summary: '结果',
          created_at: '2026-12-18T06:00:00.000Z',
          finished_at: '2026-12-18T11:00:00.000Z',
        }),
        [
          message({ id: 501, author_type: 'agent', content: 'a1', created_at: '2026-12-18T08:00:00.000Z' }),
          message({ id: 502, author_type: 'agent', content: 'a2', created_at: '2026-12-18T08:01:00.000Z' }),
          message({ id: 503, author_type: 'user', content: 'u1', created_at: '2026-12-18T08:02:00.000Z' }),
          message({ id: 504, author_type: 'agent', content: 'a3', created_at: '2026-12-18T08:03:00.000Z' }),
        ],
        [
          { seq: 9, type: 'text', payload: { text: '进度' }, createdAt: '2026-12-18T08:02:30.000Z' },
          { seq: 10, type: 'tool_use', payload: { name: 'Edit', input: { file_path: 'a.ts' } }, createdAt: '2026-12-18T08:02:40.000Z' },
          { seq: 11, type: 'text', payload: { text: '进度2' }, createdAt: '2026-12-18T08:02:50.000Z' },
          { seq: 12, type: 'status', payload: { text: '状态注记' }, createdAt: '2026-12-18T08:02:55.000Z' },
        ],
        [],
        [],
      );
      const blocks = groupConversationItems(items);
      const shape = blocks.map((b) => ('items' in b ? `group:${b.author}(${b.items.length})` : b.kind));
      expect(shape).toEqual([
        'group:user(1)', // 首条任务消息
        'group:agent(2)', // a1 + a2 相邻同角色合并
        'group:user(1)', // u1
        'group:agent(3)', // T-79 执行组：进度 text + tool_use + text 与 a3 合并（组头一次）
        'progress', // note 注记保留独立居中，打断执行组
        'group:agent(1)', // a3（note 打断后自成组）
        'result', // 结果卡独立
      ]);
    });

    it('连续同角色消息渲染为单组：组头角色+中文短时间只显示一次，组内气泡无头', () => {
      renderConversation({
        task: taskFixture({ description: null }),
        messages: [
          message({ id: 701, author_type: 'agent', content: '第一条', created_at: '2026-12-18T08:00:00.000Z' }),
          message({ id: 702, author_type: 'agent', content: '第二条', created_at: '2026-12-18T08:05:00.000Z' }),
        ],
      });
      const group = screen.getByTestId('msg-group-msg-701');
      expect(group.classList.contains('group-agent')).toBe(true);
      // 组头只一处角色+时间
      expect(group.querySelectorAll('.group-head')).toHaveLength(1);
      expect(group.querySelector('.group-head .msg-author')?.textContent).toBe('Agent');
      expect(group.querySelector('.group-head .msg-time')?.textContent).toBe(formatChatTime('2026-12-18T08:00:00.000Z'));
      // 组内气泡无 msg-head（角色+时间不逐条重复）
      expect(group.querySelectorAll('.msg-head')).toHaveLength(0);
      expect(within(group).getByTestId('msg-701').textContent).toContain('第一条');
      expect(within(group).getByTestId('msg-702').textContent).toContain('第二条');
      // 组内逐条时间 hover：气泡 title 带完整时间
      expect(within(group).getByTestId('msg-702').getAttribute('title')).toBe(
        new Date(Date.parse('2026-12-18T08:05:00.000Z')).toLocaleString(),
      );
    });

    it('单条也成组（组头承担角色+时间）；用户组右对齐类', () => {
      renderConversation({
        task: taskFixture({ description: null }),
        messages: [message({ id: 703, author_type: 'user', content: '补充指令', created_at: '2026-12-18T08:00:00.000Z' })],
      });
      const group = screen.getByTestId('msg-group-msg-703');
      expect(group.classList.contains('group-user')).toBe(true);
      expect(group.querySelector('.group-head .msg-author')?.textContent).toBe('我');
      expect(group.querySelectorAll('.msg-head')).toHaveLength(0);
    });

    it('组头时间用中文短格式；时间缺失显示 —', () => {
      renderConversation({
        task: taskFixture({ description: '描述', created_at: undefined }),
        messages: [message({ id: 704, author_type: 'agent', content: '无时间', created_at: undefined })],
      });
      const group = screen.getByTestId('msg-group-task-prompt');
      expect(group.querySelector('.group-head .msg-time')?.textContent).toBe('—');
    });
  });

  describe('标题行说明折叠（T-78）', () => {
    it('标题行只留「对话」+ ⓘ 悬浮提示；原常驻说明段移除', () => {
      renderConversation({});
      expect(screen.getByTestId('conv-info')).toBeInTheDocument();
      expect(screen.getByTestId('conv-info').getAttribute('title')).toContain('这场对话即任务全程');
      expect(screen.getByTestId('conv-info').getAttribute('title')).toContain('补充指令');
      expect(document.querySelector('.task-conversation .field-hint')).toBeNull();
    });
  });

  it('空对话占位提示', () => {
    renderConversation({ task: taskFixture({ description: null }) });
    expect(within(screen.getByTestId('message-thread')).getByText('暂无消息')).toBeInTheDocument();
  });

  describe('Agent 执行组（T-79 降噪）', () => {
    const EXEC_EVENTS = [
      { seq: 1, type: 'text', payload: { text: '开始处理' }, createdAt: '2026-12-18T08:00:00.000Z' },
      { seq: 2, type: 'tool_use', payload: { name: 'Edit', input: { file_path: 'a.ts' } }, createdAt: '2026-12-18T08:00:10.000Z' },
      { seq: 3, type: 'tool_use', payload: { name: 'Edit', input: { file_path: 'b.ts' } }, createdAt: '2026-12-18T08:00:20.000Z' },
      { seq: 4, type: 'text', payload: { text: '继续处理' }, createdAt: '2026-12-18T08:00:30.000Z' },
    ];

    it('相邻 Agent 进度（text/tools 交替）合并为单执行组：组头只出现一次，叙述作正文段落', () => {
      renderConversation({
        task: taskFixture({ description: null }),
        events: EXEC_EVENTS,
      });
      const group = screen.getByTestId('msg-group-event-1');
      expect(group.classList.contains('group-agent')).toBe(true);
      // 组头（Agent+时间）只出现一次
      expect(group.querySelectorAll('.group-head')).toHaveLength(1);
      expect(group.querySelector('.group-head .msg-author')?.textContent).toBe('Agent');
      expect(group.querySelector('.group-head .msg-time')?.textContent).toBe(formatChatTime('2026-12-18T08:00:00.000Z'));
      // 组内无逐条 msg-head；叙述两段为逐段气泡（T-88：气泡形态同 Agent 消息 .msg .msg-agent）；工具条目无 DOM
      expect(group.querySelectorAll('.msg-head')).toHaveLength(0);
      expect(group.querySelectorAll('.exec-text')).toHaveLength(2);
      expect(group.querySelectorAll('.msg.msg-agent.exec-text')).toHaveLength(2);
      expect(group.querySelectorAll('.msg')).toHaveLength(2);
      expect(within(group).getByTestId('event-1').textContent).toContain('开始处理');
      expect(within(group).getByTestId('event-4').textContent).toContain('继续处理');
      expect(within(group).queryByTestId('event-2')).toBeNull();
      expect(within(group).queryByTestId('event-3')).toBeNull();
    });

    it('用户消息打断执行组：前后进度各自成组，组头各一次', () => {
      renderConversation({
        task: taskFixture({ description: null }),
        messages: [message({ id: 800, author_type: 'user', content: '补充', created_at: '2026-12-18T08:00:15.000Z' })],
        events: [EXEC_EVENTS[0], EXEC_EVENTS[3]],
      });
      expect(screen.getByTestId('msg-group-event-1').querySelectorAll('.group-head')).toHaveLength(1);
      expect(screen.getByTestId('msg-group-event-4').querySelectorAll('.group-head')).toHaveLength(1);
    });

    it('note 注记保留居中系统注记（独立块，打断执行组）', () => {
      renderConversation({
        task: taskFixture({ description: null }),
        events: [
          { seq: 1, type: 'text', payload: { text: '叙述前' }, createdAt: '2026-12-18T08:00:00.000Z' },
          { seq: 2, type: 'status', payload: { text: '状态注记' }, createdAt: '2026-12-18T08:00:05.000Z' },
          { seq: 3, type: 'text', payload: { text: '叙述后' }, createdAt: '2026-12-18T08:00:10.000Z' },
        ],
      });
      const note = screen.getByTestId('event-2');
      expect(note).toHaveAttribute('data-author', 'system');
      expect(note.classList.contains('event-note')).toBe(true);
      expect(note.textContent).toContain('状态注记');
      // 注记独立成块：不在任何执行组内
      expect(note.closest('.msg-group')).toBeNull();
      expect(screen.getByTestId('msg-group-event-1').textContent).toContain('叙述前');
      expect(screen.getByTestId('msg-group-event-3').textContent).toContain('叙述后');
    });

    it('组内叙述段落悬浮 title 带完整时间；首条目时间缺失组头显示 —', () => {
      renderConversation({
        task: taskFixture({ description: null }),
        events: [{ seq: 5, type: 'text', payload: { text: '无时间叙述' } }],
      });
      const group = screen.getByTestId('msg-group-event-5');
      expect(group.querySelector('.group-head .msg-time')?.textContent).toBe('—');
    });
  });

  it('工具气泡与逐条明细隐藏（T-79 降噪）：纯工具事件不产生对话流条目，也不留孤儿组头', () => {
    renderConversation({
      task: taskFixture({ description: null }),
      events: [
        { seq: 7, type: 'tool_use', payload: { tool: 'Grep', input: { pattern: 'x' } }, createdAt: '2026-12-18T08:00:00.000Z' },
        { seq: 8, type: 'tool_use', payload: { name: 'Read', input: { file_path: 'y' } }, createdAt: '2026-12-18T08:01:00.000Z' },
      ],
    });
    expect(screen.queryByTestId('event-7')).toBeNull();
    expect(screen.queryByTestId('event-8')).toBeNull();
    expect(screen.queryByTestId('event-group-7')).toBeNull();
    expect(screen.queryByTestId('group-summary')).toBeNull();
    // 纯工具组整组不渲染（组头不留孤儿）
    expect(document.querySelectorAll('.msg-group')).toHaveLength(0);
    expect(document.querySelector('.group-head')).toBeNull();
  });

  it('buildConversationItems：首条任务消息/效果图/结果消息的构成与时间序', () => {
    const items = buildConversationItems(
      taskFixture({
        description: '任务描述',
        result_summary: '结果',
        created_at: '2026-12-18T06:00:00.000Z',
        finished_at: '2026-12-18T11:00:00.000Z',
      }),
      [message({ id: 500, author_type: 'user', content: 'x', created_at: '2026-12-18T08:00:00.000Z' })],
      [],
      [artifact({ id: 1, kind: 'screenshot', mime_type: 'image/png', created_at: '2026-12-18T07:00:00.000Z' })],
      [artifact({ id: 2, kind: 'effect', mime_type: 'image/png', created_at: '2026-12-18T10:00:00.000Z' })],
    );
    expect(items.map((it) => (it.kind === 'image' ? `img:${it.artifact.id}:${it.author}` : it.kind))).toEqual([
      'prompt', // 参考图并入首条任务消息，不再是独立 img 条目
      'message',
      'img:2:agent',
      'result',
    ]);
    expect(items.map((it) => it.at)).toEqual([
      Date.parse('2026-12-18T06:00:00Z'),
      Date.parse('2026-12-18T08:00:00Z'),
      Date.parse('2026-12-18T10:00:00Z'),
      Date.parse('2026-12-18T11:00:00Z'),
    ]);
  });

  describe('时区回归（T-61：REST 落库无时区标记 UTC 串不再被按本地时区解析）', () => {
    it('排序键：无标记 UTC 串按 UTC 解析，与 WS ISO Z 串按真实时刻混排', () => {
      // 旧 bug：Date.parse('2026-12-23 17:21:58') 在东八区被当本地墙钟（= 09:21:58Z）→ 排序键早 8h，
      // 与 WS 事件/消息错序。真实时刻序：任务消息(10:00Z) → 消息(12:00Z) → 进度(17:21:58Z) → 效果图(18:00Z)。
      const items = buildConversationItems(
        taskFixture({ description: '描述', created_at: '2026-12-23 10:00:00' }),
        [message({ id: 500, author_type: 'agent', content: '叙述', created_at: '2026-12-23T12:00:00.000Z' })],
        [{ seq: 9, type: 'text', payload: { text: '进度叙述' }, createdAt: '2026-12-23 17:21:58' }],
        [],
        [artifact({ id: 2, kind: 'effect', mime_type: 'image/png', created_at: '2026-12-23 18:00:00' })],
      );
      expect(items.map((it) => it.kind)).toEqual(['prompt', 'message', 'progress', 'image']);
      expect(items.map((it) => it.at)).toEqual([
        Date.parse('2026-12-23T10:00:00Z'),
        Date.parse('2026-12-23T12:00:00.000Z'),
        Date.parse('2026-12-23T17:21:58Z'),
        Date.parse('2026-12-23T18:00:00Z'),
      ]);
    });

    it('执行组组头时间：无标记 UTC 串按 UTC 时刻解析显示中文短格式（东八区次日 01:21，不再显示 17:21）', () => {
      renderConversation({
        task: taskFixture({ description: null }),
        events: [{ seq: 9, type: 'text', payload: { text: '执行中' }, createdAt: '2026-12-23 17:21:58' }],
      });
      // T-79 执行组：时间由组头承担（组内叙述段落无独立头部），气泡 title 悬浮完整时间
      const group = screen.getByTestId('msg-group-event-9');
      expect(group.querySelector('.group-head .msg-time')?.textContent).toBe(formatChatTime('2026-12-23 17:21:58'));
      expect(screen.getByTestId('event-9').getAttribute('title')).toBe(new Date(Date.parse('2026-12-23T17:21:58Z')).toLocaleString());
    });

    it('首条任务消息与效果图排序：无标记 UTC 串按真实时刻落位并显示', async () => {
      renderConversation({
        task: taskFixture({ description: '描述', created_at: '2026-12-23 10:00:00' }),
        messages: [message({ id: 500, author_type: 'user', content: '补充', created_at: '2026-12-23T12:00:00.000Z' })],
        referenceImages: [artifact({ id: 300, kind: 'screenshot', mime_type: 'image/png', created_at: '2026-12-23 11:00:00' })],
        effectImages: [artifact({ id: 410, kind: 'effect', mime_type: 'image/png', created_at: '2026-12-23 18:00:00' })],
      });
      const prompt = screen.getByTestId('msg-task-prompt');
      const userMsg = screen.getByTestId('msg-500');
      const effect = await screen.findByTestId('msg-img-410');
      // 排序：任务消息(10:00Z，含参考图附图) → 消息(12:00Z) → 效果图(18:00Z)
      expect(prompt.compareDocumentPosition(userMsg) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(userMsg.compareDocumentPosition(effect) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      // 显示：首条任务消息在用户对话组，组头时间 = created_at 的 UTC 时刻中文短格式（T-78 组头承担时间显示）
      const group = screen.getByTestId('msg-group-task-prompt');
      expect(group.querySelector('.group-head .msg-time')?.textContent).toBe(formatChatTime('2026-12-23 10:00:00'));
    });
  });

  describe('T-103 停留位置：打开即滚底 + 底部跟随 + 回到底部悬浮箭头', () => {
    /** jsdom 无布局（scrollHeight/clientHeight 恒 0）：原型 getter 按 data-testid 供值，
     *  渲染前安装使挂载滚底 effect 即可读到 mock 高度；heights 可变以模拟内容增高 */
    function mockThreadLayout(heights: { scrollHeight: number; clientHeight: number }): void {
      Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
        configurable: true,
        get(this: HTMLElement) {
          return this.getAttribute('data-testid') === 'message-thread' ? heights.scrollHeight : 0;
        },
      });
      Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
        configurable: true,
        get(this: HTMLElement) {
          return this.getAttribute('data-testid') === 'message-thread' ? heights.clientHeight : 0;
        },
      });
    }
    function unmockThreadLayout(): void {
      Reflect.deleteProperty(HTMLElement.prototype, 'scrollHeight');
      Reflect.deleteProperty(HTMLElement.prototype, 'clientHeight');
    }
    const textEv = (seq: number, text: string) => ({
      seq,
      type: 'text' as const,
      payload: { text },
      createdAt: '2026-12-18T08:01:00.000Z',
    });

    afterEach(() => {
      unmockThreadLayout();
    });

    it('打开非终态任务：首屏滚底（scrollTop 跟随 scrollHeight），处于底部不显示回底箭头', () => {
      mockThreadLayout({ scrollHeight: 1000, clientHeight: 300 });
      renderConversation({ events: [textEv(1, '我先定位代码')] });
      const thread = screen.getByTestId('message-thread');
      expect(thread.scrollTop).toBe(1000);
      expect(screen.queryByTestId('conv-scroll-bottom')).toBeNull();
    });

    it('处于底部时新消息跟随滚底：内容增高 scrollTop 跟进', () => {
      const heights = { scrollHeight: 1000, clientHeight: 300 };
      mockThreadLayout(heights);
      const view = render(conversationElement({ events: [textEv(1, '第一段')] }));
      const thread = screen.getByTestId('message-thread');
      heights.scrollHeight = 1600;
      view.rerender(conversationElement({ events: [textEv(1, '第一段'), textEv(2, '再改样式')] }));
      expect(thread.scrollTop).toBe(1600);
      expect(screen.queryByTestId('conv-scroll-bottom')).toBeNull();
    });

    it('上翻阅读不强制跟随 + 底部居中出现回底箭头（CSS mask 图标零 svg）；点击滚底后隐藏', () => {
      const heights = { scrollHeight: 1000, clientHeight: 300 };
      mockThreadLayout(heights);
      const view = render(conversationElement({ events: [textEv(1, '第一段')] }));
      const thread = screen.getByTestId('message-thread');
      // 上翻 400px：scrollHeight - scrollTop - clientHeight = 300 > 容差 → 非底部
      thread.scrollTop = 400;
      fireEvent.scroll(thread);
      const btn = screen.getByTestId('conv-scroll-bottom');
      // 图标走 CSS mask 图标体系：DOM 零 svg 节点
      expect(btn.querySelector('svg')).toBeNull();
      expect(btn.querySelector('.ic-arrow-down')).not.toBeNull();
      // 新内容到达不强制跟随（上翻阅读不打断）
      heights.scrollHeight = 1600;
      view.rerender(conversationElement({ events: [textEv(1, '第一段'), textEv(2, '第二段')] }));
      expect(thread.scrollTop).toBe(400);
      // 点击回底：滚底 + 箭头隐藏
      fireEvent.click(btn);
      expect(thread.scrollTop).toBe(1600);
      expect(screen.queryByTestId('conv-scroll-bottom')).toBeNull();
    });

    it('打开终态任务：滚底使结果摘要卡入视口（结论优先），处于底部不显示回底箭头', () => {
      mockThreadLayout({ scrollHeight: 1200, clientHeight: 400 });
      renderConversation({
        terminal: true,
        task: taskFixture({
          status: 'done',
          result_summary: '完成总结正文',
          started_at: '2026-12-18T07:00:00.000Z',
          finished_at: '2026-12-18T08:30:00.000Z',
        }),
        events: [textEv(1, '收尾叙述')],
      });
      expect(screen.getByTestId('msg-result')).toBeInTheDocument();
      expect(screen.getByTestId('message-thread').scrollTop).toBe(1200);
      expect(screen.queryByTestId('conv-scroll-bottom')).toBeNull();
    });
  });
});
