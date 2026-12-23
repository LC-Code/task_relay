import { describe, expect, it } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TaskDetailPage } from '../../src/pages/TaskDetailPage';
import { AuthProvider } from '../../src/state/auth';
import { ApiClient } from '../../src/api/client';
import { SocketProvider } from '../../src/ws/context';
import { fakeApi, routeTable } from '../helpers/fakeApi';
import { message, task } from '../helpers/fixtures';

function renderDetail(taskOver: Partial<ReturnType<typeof task>>, messages: ReturnType<typeof message>[] = []) {
  fakeApi(
    routeTable({
      'GET /api/tasks/T-1': {
        body: { task: task({ public_id: 'T-1', status: 'done', ...taskOver }), messages, artifacts: [] },
      },
      'GET /api/tasks/T-1/events': { body: { events: [] } },
    }),
  );
  return render(
    <SocketProvider store={null}>
      <AuthProvider client={new ApiClient()}>
        <TaskDetailPage publicId="T-1" />
      </AuthProvider>
    </SocketProvider>,
  );
}

describe('TaskDetailPage 全对话化（首条任务消息 / 末条结果消息）', () => {
  it('页面主体收敛为单一对话流：原「任务内容」「成果」独立区块不再渲染', async () => {
    renderDetail({ description: '把表单改一致', result_summary: '表单已对齐' });
    await screen.findByTestId('msg-task-prompt');
    expect(screen.queryByTestId('task-content')).toBeNull();
    expect(screen.queryByTestId('result-section')).toBeNull();
  });

  it('首条任务消息：任务描述作用户气泡居对话流首位（在消息/结果之前）', async () => {
    renderDetail(
      { description: '把表单改一致', result_summary: '已完成', created_at: '2026-12-18T07:00:00.000Z' },
      [message({ id: 500, author_type: 'agent', content: '执行中叙述', created_at: '2026-12-18T08:00:00.000Z' })],
    );
    const prompt = await screen.findByTestId('msg-task-prompt');
    expect(prompt).toHaveAttribute('data-author', 'user');
    expect(prompt).toHaveTextContent('把表单改一致');
    // 阅读动线：任务消息 → 普通消息 → 结果消息
    const msg = screen.getByTestId('msg-500');
    const result = screen.getByTestId('msg-result');
    expect(prompt.compareDocumentPosition(msg) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(msg.compareDocumentPosition(result) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('首条任务消息纯文本渲染（# 不成标题）；超长描述折叠 + 展开全文/收起', async () => {
    const user = userEvent.setup();
    const long = ['# 不是标题', ...Array.from({ length: 14 }, (_, i) => `第${i + 2}行`)].join('\n');
    renderDetail({ description: long });
    const prompt = await screen.findByTestId('msg-task-prompt');
    expect(prompt.querySelector('h1,h2,h3,h4,h5,h6')).toBeNull();
    expect(prompt.textContent).toContain('# 不是标题');
    // 折叠：仅前 10 行（第 1 行 # 不是标题 + 第2~10行）
    expect(prompt.textContent).toContain('第10行');
    expect(prompt.textContent).not.toContain('第11行');
    expect(prompt.textContent).not.toContain('第15行');
    await user.click(screen.getByTestId('prompt-expand'));
    expect(prompt.textContent).toContain('第15行');
    await user.click(screen.getByTestId('prompt-expand'));
    expect(prompt.textContent).not.toContain('第15行');
  });

  it('无描述 → 不渲染首条任务消息（也无占位提示）', async () => {
    renderDetail({ description: null });
    await screen.findByTestId('message-thread');
    expect(screen.queryByTestId('msg-task-prompt')).toBeNull();
    expect(screen.queryByText('未填写任务描述')).toBeNull();
  });

  it('末条结果消息：结果摘要（Markdown）+ 变更折叠卡（修改文件/提交记录）', async () => {
    renderDetail({
      description: '任务描述',
      result_summary: '## 完成\n表单已对齐',
      diff_snapshot: 'diff --git a/x.ts b/x.ts\n+line',
      commits_json: JSON.stringify([{ sha: 'abc1234', message: 'feat: x' }]),
      finished_at: '2026-12-18T10:00:00.000Z',
    });
    const result = await screen.findByTestId('msg-result');
    expect(result).toHaveAttribute('data-author', 'agent');
    expect(result.querySelector('h2')?.textContent).toBe('完成');
    const card = within(result).getByTestId('result-diff-card');
    expect(card).toHaveTextContent('变更与提交（1 文件 · 1 提交）');
    expect(within(card).getByTestId('changed-files')).toHaveTextContent('x.ts');
    expect(within(card).getByTestId('commits-list')).toHaveTextContent('abc1234');
  });

  it('超长结果摘要折叠为可展开块；短摘要直接展示', async () => {
    const first = renderDetail({ result_summary: '行内容。\n'.repeat(200) });
    const collapsed = await within(first.baseElement).findByTestId('result-summary');
    expect(collapsed.tagName).toBe('DETAILS');
    expect(collapsed).toHaveTextContent('结果摘要');
    first.unmount();

    const second = renderDetail({ result_summary: '简短结果' });
    const plain = await within(second.baseElement).findByTestId('result-summary');
    // 结果摘要经共享 Markdown 组件渲染（div.markdown-body，非纯文本 <p>）
    expect(plain.tagName).toBe('DIV');
    expect(plain).toHaveTextContent('简短结果');
  });

  it('结果摘要 Markdown 安全：raw HTML 丢弃不执行', async () => {
    renderDetail({
      result_summary: '## 完成\n```ts\nconst a = 1;\n```\n\n<script>window.__mdResultXss=1</script>',
    });
    const result = await screen.findByTestId('msg-result');
    expect(result.querySelector('pre code')?.textContent).toContain('const a = 1;');
    expect(result.querySelector('script')).toBeNull();
    expect((window as unknown as Record<string, unknown>).__mdResultXss).toBeUndefined();
  });

  it('失败任务：error 作红色错误气泡收尾', async () => {
    renderDetail({ status: 'failed', result_summary: null, error: 'executor crashed', finished_at: '2026-12-18T09:00:00.000Z' });
    const result = await screen.findByTestId('msg-result');
    expect(result.classList.contains('msg-result-error')).toBe(true);
    expect(within(result).getByTestId('result-error')).toHaveTextContent('错误：executor crashed');
    // 页面顶部不再重复渲染错误横幅
    expect(screen.queryByText('错误：executor crashed', { selector: 'p' })).toBeNull();
  });

  it('执行中且无成果数据 → 不渲染末条结果消息', async () => {
    renderDetail({ status: 'running', result_summary: null, diff_snapshot: null, commits_json: null, error: null });
    await screen.findByTestId('message-thread');
    expect(screen.queryByTestId('msg-result')).toBeNull();
  });
});
