import { describe, expect, it } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { TaskDetailPage } from '../../src/pages/TaskDetailPage';
import { AuthProvider } from '../../src/state/auth';
import { ApiClient } from '../../src/api/client';
import { SocketProvider } from '../../src/ws/context';
import { fakeApi, routeTable } from '../helpers/fakeApi';
import { task } from '../helpers/fixtures';

function renderDetail(taskOver: Partial<ReturnType<typeof task>>) {
  fakeApi(
    routeTable({
      'GET /api/tasks/T-1': {
        body: { task: task({ public_id: 'T-1', status: 'done', ...taskOver }), messages: [], artifacts: [] },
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

describe('TaskDetailPage 成果聚焦', () => {
  it('完成后成果区（结果摘要 + 修改文件）出现在主栏对话流之后（阅读动线：描述→对话→成果）', async () => {
    renderDetail({
      description: '把表单改一致',
      result_summary: '表单已对齐',
      diff_snapshot: 'diff --git a/x.ts b/x.ts\n+line',
    });
    const result = await screen.findByTestId('result-section');
    expect(result).toHaveTextContent('表单已对齐');
    expect(within(result).getByTestId('changed-files')).toHaveTextContent('x.ts');
    const panel = screen.getByTestId('message-thread');
    // 对话流在成果区之前（主栏阅读动线）
    expect(panel.compareDocumentPosition(result) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('任务内容区常驻展示描述（Markdown 渲染）', async () => {
    renderDetail({ description: '## 目标\n- 项A\n\n核心目标说明' });
    const content = await screen.findByTestId('task-content');
    expect(content).toHaveTextContent('核心目标说明');
    expect(content.querySelector('h2')?.textContent).toBe('目标');
    expect(content.querySelectorAll('li')).toHaveLength(1);
  });

  it('无描述时任务内容区给出占位提示', async () => {
    renderDetail({ description: null });
    expect(await screen.findByTestId('task-content')).toHaveTextContent('未填写任务描述');
  });

  it('超长结果摘要折叠为可展开块；短摘要直接展示', async () => {
    const first = renderDetail({ result_summary: '行内容。\n'.repeat(200) });
    const collapsed = await within(first.baseElement).findByTestId('result-summary');
    expect(collapsed.tagName).toBe('DETAILS');
    expect(collapsed).toHaveTextContent('结果摘要');
    first.unmount();

    const second = renderDetail({ result_summary: '简短结果' });
    const plain = await within(second.baseElement).findByTestId('result-summary');
    // P1：结果摘要经共享 Markdown 组件渲染（div.markdown-body，非纯文本 <p>）
    expect(plain.tagName).toBe('DIV');
    expect(plain).toHaveTextContent('简短结果');
  });

  it('P1：结果摘要以 Markdown 渲染（标题/列表/代码块为块级节点；raw HTML 丢弃不执行）', async () => {
    renderDetail({
      result_summary: '## 完成\n- 项A\n\n```ts\nconst a = 1;\n```\n\n<script>window.__mdResultXss=1</script>',
    });
    const result = await screen.findByTestId('result-section');
    expect(result.querySelector('h2')?.textContent).toBe('完成');
    expect(result.querySelectorAll('li')).toHaveLength(1);
    expect(result.querySelector('pre code')?.textContent).toContain('const a = 1;');
    expect(result.querySelector('script')).toBeNull();
    expect((window as unknown as Record<string, unknown>).__mdResultXss).toBeUndefined();
  });

  it('执行中且无成果数据 → 不渲染成果区', async () => {
    renderDetail({ status: 'running', result_summary: null, diff_snapshot: null, commits_json: null });
    await screen.findByTestId('message-thread');
    expect(screen.queryByTestId('result-section')).toBeNull();
  });
});