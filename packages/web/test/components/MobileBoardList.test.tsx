import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MobileBoardList } from '../../src/components/mobile/MobileBoardList';
import { agent, project, task } from '../helpers/fixtures';

const PROJECTS = [project({ id: 1, name: 'task_relay', color: '#38bdf8' }), project({ id: 2, name: 'fusion', color: '#a78bfa' })];
const AGENTS = [agent({ id: 7, name: 'Raisethink' })];
const TASKS = [
  task({ id: 1, public_id: 'T-1', title: '会话中心重构', status: 'running', project_id: 1, agent_id: 7, num_turns: 8 }),
  task({ id: 2, public_id: 'T-2', title: '消息重复修复', status: 'waiting_confirm', project_id: 2, agent_id: 7 }),
  task({ id: 3, public_id: 'T-3', title: '推送链路修复', status: 'done', project_id: 1, result_summary: '测试全绿 · diff +314' }),
  task({ id: 4, public_id: 'T-4', title: '升级联调', status: 'failed', project_id: 2, error: 'push_failed: origin rejected' }),
  task({ id: 5, public_id: 'T-5', title: '待认领任务', status: 'pending', project_id: 1 }),
];

describe('MobileBoardList（移动端任务列表）', () => {
  it('chips 渲染全部 + 各泳道计数；卡片含编号/标题/状态徽章/项目/进度提示', () => {
    render(<MobileBoardList tasks={TASKS} projects={PROJECTS} agents={AGENTS} />);
    expect(screen.getByTestId('m-chip-all')).toHaveTextContent('全部 5');
    expect(screen.getByTestId('m-chip-pending_claim')).toHaveTextContent('待认领 1');
    expect(screen.getByTestId('m-chip-executing')).toHaveTextContent('执行中 1');
    expect(screen.getByTestId('m-chip-waiting_confirm')).toHaveTextContent('待确认 1');
    expect(screen.getByTestId('m-chip-delivered')).toHaveTextContent('交付 1');
    expect(screen.getByTestId('m-chip-terminated')).toHaveTextContent('终止 1');

    expect(screen.getByTestId('m-task-T-1')).toHaveTextContent('会话中心重构');
    expect(screen.getByTestId('m-task-T-1')).toHaveTextContent('task_relay');
    expect(screen.getByTestId('m-task-T-1')).toHaveTextContent('第 8 回合');
    expect(screen.getByTestId('m-task-T-3')).toHaveTextContent('测试全绿 · diff +314');
  });

  it('点击泳道 chip 过滤列表；点「全部」恢复', async () => {
    const user = userEvent.setup();
    render(<MobileBoardList tasks={TASKS} projects={PROJECTS} agents={AGENTS} />);
    await user.click(screen.getByTestId('m-chip-delivered'));
    expect(screen.queryByTestId('m-task-T-1')).toBeNull();
    expect(screen.getByTestId('m-task-T-3')).toBeInTheDocument();
    await user.click(screen.getByTestId('m-chip-all'));
    expect(screen.getByTestId('m-task-T-1')).toBeInTheDocument();
  });

  it('空泳道显示空态；点击卡片导航到任务详情', async () => {
    const user = userEvent.setup();
    window.location.hash = '';
    render(<MobileBoardList tasks={TASKS.slice(0, 1)} projects={PROJECTS} agents={AGENTS} />);
    await user.click(screen.getByTestId('m-chip-delivered'));
    expect(screen.getByText('该状态下暂无任务')).toBeInTheDocument();
    await user.click(screen.getByTestId('m-chip-executing'));
    await user.click(screen.getByTestId('m-task-T-1'));
    expect(window.location.hash).toBe('#/task/T-1');
  });
});
