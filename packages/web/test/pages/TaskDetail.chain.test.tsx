import { describe, expect, it } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TaskDetailPage } from '../../src/pages/TaskDetailPage';
import { AuthProvider } from '../../src/state/auth';
import { ApiClient } from '../../src/api/client';
import { SocketProvider } from '../../src/ws/context';
import { fakeApi, routeTable, type FakeRouteResult } from '../helpers/fakeApi';
import { task } from '../helpers/fixtures';
import type { TaskChainNode } from '../../src/api/types';

/**
 * 任务链条（前置任务追溯）：详情返回的 chain（followup_of 谱系）渲染为可导航树——
 * 节点含编号/标题/状态徽章（状态色区分），当前任务高亮标「当前」；
 * 链仅自身（或旧版响应缺 chain 字段）→ 不渲染该区。
 */

function chainNode(over: Partial<TaskChainNode> = {}): TaskChainNode {
  return {
    public_id: 'T-1',
    title: '源任务',
    status: 'done',
    created_at: '2026-12-20T00:00:00.000Z',
    followup_of: null,
    ...over,
  };
}

function renderDetail(chain: TaskChainNode[] | undefined, current = 'T-2'): void {
  window.location.hash = '';
  const body: Record<string, unknown> = {
    task: task({ public_id: current, status: 'running', title: '接续 B' }),
    messages: [],
    artifacts: [],
  };
  if (chain !== undefined) body.chain = chain;
  const routes: Record<string, FakeRouteResult> = {
    [`GET /api/tasks/${current}`]: { body },
    [`GET /api/tasks/${current}/events`]: { body: { events: [] } },
    'GET /api/projects': { body: { projects: [] } },
  };
  fakeApi(routeTable(routes));
  render(
    <SocketProvider store={null}>
      <AuthProvider client={new ApiClient()}>
        <TaskDetailPage publicId={current} />
      </AuthProvider>
    </SocketProvider>,
  );
}

const linearChain = (): TaskChainNode[] => [
  chainNode({ public_id: 'T-1', title: '源任务', status: 'done' }),
  chainNode({ public_id: 'T-2', title: '接续 B', status: 'running', followup_of: 'T-1' }),
  chainNode({ public_id: 'T-3', title: '接续 C', status: 'pending', followup_of: 'T-2' }),
];

describe('TaskDetailPage 任务链条（前置任务追溯）', () => {
  /** T-67 布局改版：链条在固定头部默认折叠为一行摘要，先展开再见完整谱系带。
   *  展开/收起是两棵不同元素树（React 卸载重建 section），点击后须重新查询。 */
  async function expandChain(): Promise<HTMLElement> {
    const user = userEvent.setup();
    await screen.findByRole('region', { name: /任务链条/ });
    await user.click(screen.getByTestId('chain-toggle'));
    return screen.getByRole('region', { name: /任务链条/ });
  }

  it('折叠态（默认）：一行谱系摘要（pid → pid · +N 后续），当前任务强调；不含完整节点/标题', async () => {
    renderDetail(linearChain());
    const section = await screen.findByRole('region', { name: /任务链条/ });
    const summary = within(section).getByTestId('chain-summary');
    expect(within(summary).getByText('T-1')).toBeTruthy();
    expect(within(summary).getByText('T-2')).toBeTruthy();
    expect(within(summary).getByText('T-3')).toBeTruthy();
    // 当前任务（T-2）强调色标记
    expect(within(summary).getByText('T-2').className).toContain('chain-summary-current');
    // T-120：折叠一行态状态色点（可见节点每个一枚，data-status 驱动 CSS 映射）
    expect(section.querySelectorAll('.chain-dot').length).toBe(3);
    expect(section.querySelector('.chain-dot[data-status="done"]')).toBeTruthy();
    // 折叠态不渲染完整谱系带与标题/状态徽章
    expect(within(section).queryByTestId('chain-band')).toBeNull();
    expect(within(section).queryByText('源任务')).toBeNull();
  });

  it('折叠态摘要超限收敛：>4 节点收进「+N 后续」，展开后完整可见', async () => {
    const user = userEvent.setup();
    renderDetail([
      chainNode({ public_id: 'T-1', title: '一', status: 'done' }),
      chainNode({ public_id: 'T-2', title: '二', status: 'done', followup_of: 'T-1' }),
      chainNode({ public_id: 'T-3', title: '三', status: 'done', followup_of: 'T-2' }),
      chainNode({ public_id: 'T-4', title: '四', status: 'done', followup_of: 'T-3' }),
      chainNode({ public_id: 'T-5', title: '五', status: 'running', followup_of: 'T-4' }),
      chainNode({ public_id: 'T-6', title: '六', status: 'pending', followup_of: 'T-5' }),
    ]);
    const section = await screen.findByRole('region', { name: /任务链条/ });
    const summary = within(section).getByTestId('chain-summary');
    expect(within(summary).getByText('T-4')).toBeTruthy();
    expect(within(summary).queryByText('T-5')).toBeNull();
    expect(within(summary).getByText('+2 后续')).toBeTruthy();
    // 展开后 6 个节点完整可见，再点收起回到折叠摘要（section 重建 → 重新查询）
    await user.click(screen.getByTestId('chain-toggle'));
    const expanded = screen.getByRole('region', { name: /任务链条/ });
    expect(within(expanded).getByTestId('chain-band')).toBeTruthy();
    expect(within(expanded).getByTestId('chain-node-T-6')).toBeTruthy();
    await user.click(within(expanded).getByTestId('chain-toggle'));
    const collapsedAgain = screen.getByRole('region', { name: /任务链条/ });
    expect(within(collapsedAgain).queryByTestId('chain-band')).toBeNull();
    expect(within(collapsedAgain).getByTestId('chain-summary')).toBeTruthy();
  });

  it('展开态：节点含编号/标题/状态标签，状态色区分，当前任务标「当前」', async () => {
    renderDetail(linearChain());
    const section = await expandChain();
    expect(within(section).getByText('T-1')).toBeTruthy();
    expect(within(section).getByText('T-2')).toBeTruthy();
    expect(within(section).getByText('T-3')).toBeTruthy();
    expect(within(section).getByText('源任务')).toBeTruthy();
    expect(within(section).getByText('接续 C')).toBeTruthy();
    // 状态标签（STATUS_LABELS）+ 状态色 class（不同状态不同颜色）
    const doneBadge = within(section).getByText('已完成');
    expect(doneBadge.className).toContain('status-done');
    expect(within(section).getByText('执行中').className).toContain('status-running');
    expect(within(section).getByText('等待认领').className).toContain('status-pending');
    // 当前任务（T-2）高亮 + 「当前」标记
    const currentBtn = within(section).getByTestId('chain-node-T-2');
    expect(currentBtn.className).toContain('chain-node-current');
    expect(within(currentBtn).getByTestId('chain-current')).toBeTruthy();
    // 非当前节点不高亮
    expect(within(section).getByTestId('chain-node-T-1').className).not.toContain('chain-node-current');
    // T-120：节点边框跟随状态色（data-status → CSS 映射）
    expect(within(section).getByTestId('chain-node-T-1').getAttribute('data-status')).toBe('done');
    expect(currentBtn.getAttribute('data-status')).toBe('running');
    expect(within(section).getByTestId('chain-node-T-3').getAttribute('data-status')).toBe('pending');
    // T-120：代际细线连接（不再用 → 字符）
    expect(within(section).queryByText('→')).toBeNull();
    expect(section.querySelectorAll('.chain-link').length).toBe(2);
  });

  it('T-120：节点标题 hover 显全文（title 属性持完整标题，两行截断见 CSS line-clamp）', async () => {
    const longTitle = '长标题截断验证：'.repeat(8);
    renderDetail([
      chainNode({ public_id: 'T-1', title: '源任务', status: 'done' }),
      chainNode({ public_id: 'T-2', title: longTitle, status: 'running', followup_of: 'T-1' }),
    ]);
    const section = await expandChain();
    expect(within(section).getByText(longTitle).getAttribute('title')).toBe(longTitle);
  });

  it('T-120：展开时自动滚动定位当前节点（scrollIntoView 居中，纵向不拖页）', async () => {
    let scrolled: Element | null = null;
    Object.defineProperty(Element.prototype, 'scrollIntoView', {
      value: function (this: Element): void {
        scrolled = this;
      },
      configurable: true,
    });
    try {
      const user = userEvent.setup();
      renderDetail(linearChain());
      await screen.findByRole('region', { name: /任务链条/ });
      await user.click(screen.getByTestId('chain-toggle'));
      expect((scrolled as HTMLElement | null)?.getAttribute('data-testid')).toBe('chain-node-T-2');
    } finally {
      delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    }
  });

  it('点击非当前节点 → hash 导航到该任务详情', async () => {
    const user = userEvent.setup();
    renderDetail(linearChain());
    const section = await expandChain();
    await user.click(within(section).getByTestId('chain-node-T-1'));
    expect(window.location.hash).toBe('#/task/T-1');
  });

  it('分支 fan-out：同源多接续节点都渲染（树形，不丢分支）', async () => {
    renderDetail(
      [
        chainNode({ public_id: 'T-1', title: '源任务', status: 'done' }),
        chainNode({ public_id: 'T-2', title: '接续 B', status: 'done', followup_of: 'T-1' }),
        chainNode({ public_id: 'T-3', title: '接续 C', status: 'failed', followup_of: 'T-1' }),
      ],
      'T-1',
    );
    const section = await expandChain();
    expect(within(section).getByText('接续 B')).toBeTruthy();
    expect(within(section).getByText('接续 C')).toBeTruthy();
    expect(within(section).getByText('失败').className).toContain('status-failed');
  });

  it('链仅自身 → 不渲染任务链条区', async () => {
    renderDetail([chainNode({ public_id: 'T-2', title: '接续 B', status: 'running' })]);
    await screen.findByTestId('task-status'); // 等详情加载完成
    expect(screen.queryByRole('region', { name: /任务链条/ })).toBeNull();
  });

  it('旧版响应缺 chain 字段 → 不渲染也不崩溃', async () => {
    renderDetail(undefined);
    await screen.findByTestId('task-status');
    expect(screen.queryByRole('region', { name: /任务链条/ })).toBeNull();
  });
});