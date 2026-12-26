import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TaskDetailPage } from '../../src/pages/TaskDetailPage';
import { AuthProvider } from '../../src/state/auth';
import { ApiClient } from '../../src/api/client';
import { SocketProvider } from '../../src/ws/context';
import { fakeApi, routeTable, type FakeRouteResult } from '../helpers/fakeApi';
import { agent, message, project, questionMessage, task } from '../helpers/fixtures';

/**
 * 任务详情阅读体验重构（设计定稿 docs/design-task-detail-revamp.md）：
 * 双栏结构（类存在性；断点视觉由无头截图验收）、页头属性行（项目/Agent/耗时/接续自）、
 * 里程碑时间线（确认问答节点 + 终态收尾）、信息卡（成本/tokens/轮次/session）。
 */

function renderDetail(
  taskOver: Partial<ReturnType<typeof task>>,
  over: {
    messages?: ReturnType<typeof message>[];
    projects?: ReturnType<typeof project>[];
    agents?: ReturnType<typeof agent>[];
  } = {},
) {
  const routes: Record<string, FakeRouteResult> = {
    'GET /api/tasks/T-1': { body: { task: task({ public_id: 'T-1', ...taskOver }), messages: over.messages ?? [], artifacts: [] } },
    'GET /api/tasks/T-1/events': { body: { events: [] } },
    'GET /api/agents': { body: { agents: over.agents ?? [] } },
    'GET /api/projects': { body: { projects: over.projects ?? [project()] } },
  };
  fakeApi(routeTable(routes));
  return render(
    <SocketProvider store={null}>
      <AuthProvider client={new ApiClient()}>
        <TaskDetailPage publicId="T-1" />
      </AuthProvider>
    </SocketProvider>,
  );
}

describe('TaskDetailPage 阅读体验重构（双栏/属性行/里程碑）', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('属性行项目/Agent meta 项带首字母圆点头像（T-95）', async () => {
    renderDetail({ status: 'running', agent_id: 10 }, { agents: [agent({ id: 10, name: 'agent-one' })] });
    await screen.findByTestId('detail-columns');
    expect(screen.getByTestId('meta-project-avatar')).toHaveTextContent('P'); // proj-a → P
    // T-108：项目头像颜色取自项目 color 字段（#22c55e），与看板分组头/便签项目行同口径（不再哈希派生）
    expect(screen.getByTestId('meta-project-avatar')).toHaveStyle({ background: 'rgb(34, 197, 94)' });
    expect(screen.getByTestId('meta-agent-avatar')).toHaveTextContent('A'); // agent-one → A
  });

  it('标题栏（T-67）：返回看板常驻 + 编号/标题 + 状态徽标 + 动作组同栏，点击返回看板', async () => {
    const user = userEvent.setup();
    window.location.hash = '';
    renderDetail({ status: 'running', title: '标题栏改版验证' });
    await screen.findByTestId('detail-columns');
    const bar = screen.getByTestId('task-detail').querySelector('.detail-titlebar') as HTMLElement;
    expect(bar).not.toBeNull();
    // 返回看板入口（桌面+移动统一，不再仅移动端渲染）
    const back = within(bar).getByTestId('detail-back');
    expect(back.getAttribute('aria-label')).toBe('返回任务看板');
    // 编号 + 标题 + 状态徽标 + 动作组收进标题栏
    const title = within(bar).getByTestId('detail-title');
    expect(within(title).getByText('T-1')).toBeTruthy();
    expect(within(title).getByText('标题栏改版验证')).toBeTruthy();
    expect(within(bar).getByTestId('task-status')).toHaveTextContent('执行中');
    expect(within(bar).getByTestId('followup-task')).toBeTruthy();
    // 钉死无历史分支（goBack 依 history.length 分流）：落 fallback → 返回任务看板
    vi.spyOn(window.history, 'length', 'get').mockReturnValue(1);
    await user.click(back);
    expect(window.location.hash).toBe('#/board');
  });

  it('双栏结构：主栏 = 单一对话流（首条任务消息 → … → 末条结果消息），右栏含里程碑/信息卡/附件', async () => {
    renderDetail({ status: 'done', description: '任务描述', result_summary: 'R', agent_id: 10 });
    await screen.findByTestId('detail-columns');
    const main = screen.getByTestId('detail-columns').querySelector('.detail-main');
    const aside = screen.getByTestId('detail-aside');
    expect(main).not.toBeNull();
    // 主栏全对话化：对话流内首条任务消息 + 末条结果消息（原任务内容/成果独立区块移除）
    expect(within(main as HTMLElement).getByTestId('message-thread')).toBeInTheDocument();
    expect(within(main as HTMLElement).getByTestId('msg-task-prompt')).toBeInTheDocument();
    expect(within(main as HTMLElement).getByTestId('msg-result')).toBeInTheDocument();
    expect(screen.queryByTestId('task-content')).toBeNull();
    expect(screen.queryByTestId('result-section')).toBeNull();
    // 右栏：里程碑时间线 + 信息卡
    expect(within(aside).getByTestId('status-timeline')).toBeInTheDocument();
    expect(within(aside).getByTestId('task-info-card')).toBeInTheDocument();
  });

  it('页头属性行：状态/优先级/项目/Agent/创建→完成（耗时）', async () => {
    renderDetail(
      {
        status: 'done',
        priority: 'high',
        agent_id: 10,
        created_at: '2026-12-18T08:00:00.000Z',
        finished_at: '2026-12-18T09:30:00.000Z',
      },
      { projects: [project({ id: 1, name: 'proj-x' })] },
    );
    await screen.findByTestId('detail-columns');
    const header = screen.getByTestId('task-detail').querySelector('header.detail-header') as HTMLElement;
    expect(header).not.toBeNull();
    expect(within(header).getByTestId('task-status')).toHaveTextContent('已完成');
    expect(header).toHaveTextContent('优先级：高');
    expect(header).toHaveTextContent('项目：proj-x');
    expect(header).toHaveTextContent('创建：');
    expect(header).toHaveTextContent('完成：');
    expect(header).toHaveTextContent('耗时 1h 30m');
    // Agent 映射缺失（GET /api/agents 空）→ 回退 id
    expect(header).toHaveTextContent('Agent：agent#10');
  });

  it('接续任务属性行渲染「接续自 T-x」链接，点击导航源任务详情', async () => {
    const user = userEvent.setup();
    window.location.hash = '';
    const routes: Record<string, FakeRouteResult> = {
      'GET /api/tasks/T-2': {
        body: {
          task: task({ public_id: 'T-2', id: 101, followup_of: 100 }),
          messages: [],
          artifacts: [],
          chain: [
            { public_id: 'T-1', title: '源', status: 'done', created_at: '2026-12-18T08:00:00.000Z', followup_of: null },
            { public_id: 'T-2', title: '接续', status: 'pending', created_at: '2026-12-18T09:00:00.000Z', followup_of: 'T-1' },
          ],
        },
      },
      'GET /api/tasks/T-2/events': { body: { events: [] } },
      'GET /api/agents': { body: { agents: [] } },
      'GET /api/projects': { body: { projects: [] } },
    };
    fakeApi(routeTable(routes));
    render(
      <SocketProvider store={null}>
        <AuthProvider client={new ApiClient()}>
          <TaskDetailPage publicId="T-2" />
        </AuthProvider>
      </SocketProvider>,
    );
    const link = await screen.findByTestId('followup-parent-link');
    expect(link).toHaveTextContent('接续自 T-1');
    await user.click(link);
    expect(window.location.hash).toBe('#/task/T-1');
  });

  it('属性行（T-β 互链）：chat_session_id 非空渲染「沟通会话」链接跳会话页（伴随频道）；空缺不渲染', async () => {
    const user = userEvent.setup();
    window.location.hash = '';
    renderDetail({ status: 'running', chat_session_id: 7 });
    await screen.findByTestId('detail-columns');
    const link = screen.getByTestId('chat-session-link');
    expect(link).toHaveTextContent('沟通会话');
    expect(link.getAttribute('title')).toBe('查看本任务的需求沟通会话（伴随频道）');
    await user.click(link);
    expect(window.location.hash).toBe('#/chats/7');
  });

  it('里程碑时间线：创建→认领→确认问答（选项回显）→开始执行→已完成，次级 status 记录小字插入', async () => {
    renderDetail(
      {
        status: 'done',
        created_at: '2026-12-18T08:00:00.000Z',
        assigned_at: '2026-12-18T08:05:00.000Z',
        started_at: '2026-12-18T08:10:00.000Z',
        finished_at: '2026-12-18T09:00:00.000Z',
      },
      {
        messages: [
          questionMessage({ id: 501, created_at: '2026-12-18T08:07:00.000Z', meta_json: JSON.stringify({ answered: true, answered_option: '方案A' }) }),
          message({ id: 502, author_type: 'system', kind: 'status', content: '中断后重派', created_at: '2026-12-18T08:30:00.000Z' }),
        ],
      },
    );
    const timeline = await screen.findByTestId('status-timeline');
    // 固定骨架节点
    expect(within(timeline).getByTestId('milestone-created')).toHaveTextContent('创建');
    expect(within(timeline).getByTestId('milestone-assigned')).toHaveTextContent('认领');
    expect(within(timeline).getByTestId('milestone-started')).toHaveTextContent('开始执行');
    expect(within(timeline).getByTestId('milestone-terminal')).toHaveTextContent('已完成');
    // 确认问答节点：回显所选选项
    const q = within(timeline).getByTestId('milestone-question-501');
    expect(q).toHaveTextContent('确认问答');
    expect(q).toHaveTextContent('所选：方案A');
    // 次级 status 记录保留
    expect(within(timeline).getByTestId('status-item-502')).toHaveTextContent('中断后重派');
    // 时间顺序：创建 → 认领 → 问答 → 开始执行 → 次级记录 → 已完成
    const order = ['milestone-created', 'milestone-assigned', 'milestone-question-501', 'milestone-started', 'status-item-502', 'milestone-terminal'];
    for (let i = 1; i < order.length; i++) {
      const prev = within(timeline).getByTestId(order[i - 1] as string);
      const next = within(timeline).getByTestId(order[i] as string);
      expect(prev.compareDocumentPosition(next) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
  });

  it('信息卡：费用/tokens 汇总（model_usage_json）/轮次/session 截断展示', async () => {
    renderDetail({
      status: 'done',
      cost_usd: 0.42,
      num_turns: 12,
      session_id: 'sess-abcdef1234567890',
      model_usage_json: JSON.stringify({
        'sonnet': { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 500 },
        'haiku': { input_tokens: 10, output_tokens: 5 },
      }),
    });
    const card = await screen.findByTestId('task-info-card');
    expect(card).toHaveTextContent('费用');
    expect(card).toHaveTextContent('$0.42');
    expect(card).toHaveTextContent('入 1,510 · 出 205');
    expect(card).toHaveTextContent('轮次');
    expect(card).toHaveTextContent('12');
    expect(card).toHaveTextContent('sess-abcdef1234567890');
  });

  it('无谱系（chain 缺失/仅自身）→ 谱系带不渲染', async () => {
    renderDetail({});
    await screen.findByTestId('detail-columns');
    expect(screen.queryByTestId('task-chain')).toBeNull();
  });
});
