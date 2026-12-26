import { describe, expect, it } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TaskDetailPage } from '../../src/pages/TaskDetailPage';
import { AuthProvider } from '../../src/state/auth';
import { ApiClient } from '../../src/api/client';
import { queryCacheClear } from '../../src/cache/queryCache';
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

describe('TaskDetailPage 全对话化（首条任务消息 / 收尾完成总结卡 · T-93）', () => {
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

  it('终态信息架构（T-93）：对话流收尾总结卡（摘要 Markdown + 统计指引）+ 右侧边栏最终变更卡原位接力', async () => {
    const user = userEvent.setup();
    renderDetail({
      description: '任务描述',
      result_summary: '## 完成\n表单已对齐',
      diff_snapshot: 'diff --git a/x.ts b/x.ts\n+line',
      commits_json: JSON.stringify([{ sha: 'abc1234dead', message: 'feat: x' }]),
      started_at: '2026-12-18T09:00:00.000Z',
      finished_at: '2026-12-18T10:00:00.000Z',
      cost_usd: 1.5,
      num_turns: 12,
    });
    // 对话流：完成总结卡（独立报告卡，无变更折叠卡）
    const result = await screen.findByTestId('msg-result');
    expect(result.classList.contains('task-summary-card')).toBe(true);
    expect(result.querySelector('h2')?.textContent).toBe('完成');
    expect(within(result).getByTestId('summary-stats')).toHaveTextContent('本次变更 1 文件 · 1 提交 → 见右侧「变更」卡');
    expect(within(result).getByTestId('summary-meta')).toHaveTextContent('耗时 1h 0m');
    expect(screen.queryByTestId('result-diff-card')).toBeNull();
    // 右侧边栏：最终变更卡（文件列表 + 提交简表），点文件开弹窗高亮大视图
    const aside = screen.getByTestId('detail-aside');
    const finalCard = within(aside).getByTestId('changes-panel');
    expect(finalCard.getAttribute('data-final')).toBe('1');
    expect(within(finalCard).getByTestId('changes-final-count')).toHaveTextContent('（1 文件 · 1 提交）');
    const file = within(finalCard).getByTestId('final-file-0');
    expect(file).toHaveTextContent('x.ts');
    expect(within(finalCard).getByTestId('changes-commits')).toHaveTextContent('abc1234');
    await user.click(within(file).getByTestId('final-file-0-expand'));
    expect(screen.getByTestId('diff-modal')).toBeInTheDocument();
  });

  it('超长结果摘要折叠为可展开块；短摘要直接展示', async () => {
    const first = renderDetail({ result_summary: '行内容。\n'.repeat(200) });
    const collapsed = await within(first.baseElement).findByTestId('result-summary');
    expect(collapsed.tagName).toBe('DETAILS');
    expect(collapsed).toHaveTextContent('结果摘要');
    first.unmount();
    // T-117：查询缓存跨渲染存活（SWR——同 publicId 二次渲染先呈现旧数据）；
    // 本用例两个场景需相互独立，第二渲染前清空缓存（模拟全新会话首访）
    queryCacheClear();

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

  it('失败任务：红色「执行失败」总结卡收尾（错误标题 + 详情）', async () => {
    renderDetail({ status: 'failed', result_summary: null, error: 'executor crashed', finished_at: '2026-12-18T09:00:00.000Z' });
    const result = await screen.findByTestId('msg-result');
    expect(result.classList.contains('task-summary-card')).toBe(true);
    expect(result.classList.contains('summary-fail')).toBe(true);
    expect(within(result).getByText('执行失败')).toBeInTheDocument();
    expect(within(result).getByTestId('result-error')).toHaveTextContent('executor crashed');
    // 页面顶部不再重复渲染错误横幅
    expect(screen.queryByText('executor crashed', { selector: 'p' })).toBeNull();
  });

  it('执行中且无成果数据 → 不渲染末条结果消息', async () => {
    renderDetail({ status: 'running', result_summary: null, diff_snapshot: null, commits_json: null, error: null });
    await screen.findByTestId('message-thread');
    expect(screen.queryByTestId('msg-result')).toBeNull();
  });
});
