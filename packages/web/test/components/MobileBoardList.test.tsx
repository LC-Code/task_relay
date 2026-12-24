import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MobileBoardList } from '../../src/components/mobile/MobileBoardList';
import { task } from '../helpers/fixtures';

/** T-69 移动端列表精简：卡片只留 编号 + 标题单行 + 状态徽章 + 耗时（看板口径）+ 相对时间；
 * 摘要正文 / 项目·Agent meta / 回合进度行全部下沉详情页。 */

const NOW = Date.parse('2026-12-18T02:00:00.000Z');

const TASKS = [
  task({
    id: 1,
    public_id: 'T-1',
    title: '会话中心重构',
    status: 'running',
    project_id: 1,
    agent_id: 7,
    num_turns: 8,
    created_at: '2026-12-18T01:50:00.000Z',
    started_at: '2026-12-18T01:55:00.000Z',
  }),
  task({ id: 2, public_id: 'T-2', title: '消息重复修复', status: 'waiting_confirm', project_id: 2, agent_id: 7, created_at: '2026-12-18T01:00:00.000Z', started_at: '2026-12-18T01:10:00.000Z' }),
  task({ id: 3, public_id: 'T-3', title: '推送链路修复', status: 'done', project_id: 1, result_summary: '测试全绿 · diff +314', created_at: '2026-12-17T16:00:00.000Z', finished_at: '2026-12-17T16:10:00.000Z' }),
  task({ id: 4, public_id: 'T-4', title: '升级联调', status: 'failed', project_id: 2, error: 'push_failed: origin rejected', created_at: '2026-12-17T15:00:00.000Z', finished_at: '2026-12-17T15:30:00.000Z' }),
  task({ id: 5, public_id: 'T-5', title: '待认领任务', status: 'pending', project_id: 1, created_at: '2026-12-18T01:00:00.000Z' }),
];

describe('MobileBoardList（移动端任务列表）', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('chips 渲染全部 + 各泳道计数', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    render(<MobileBoardList tasks={TASKS} />);
    expect(screen.getByTestId('m-chip-all')).toHaveTextContent('全部 5');
    expect(screen.getByTestId('m-chip-pending_claim')).toHaveTextContent('待认领 1');
    expect(screen.getByTestId('m-chip-executing')).toHaveTextContent('执行中 1');
    expect(screen.getByTestId('m-chip-waiting_confirm')).toHaveTextContent('待确认 1');
    expect(screen.getByTestId('m-chip-delivered')).toHaveTextContent('交付 1');
    expect(screen.getByTestId('m-chip-terminated')).toHaveTextContent('终止 1');
  });

  it('卡片精简形态：编号 + 标题 + 状态徽章 + 耗时（看板口径）+ 相对时间', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    render(<MobileBoardList tasks={TASKS} />);

    // 执行中：已进行（created→now）+ started_at 相对时间
    expect(screen.getByTestId('m-task-T-1')).toHaveTextContent('T-1');
    expect(screen.getByTestId('m-task-T-1')).toHaveTextContent('会话中心重构');
    expect(screen.getByTestId('m-task-T-1')).toHaveTextContent('执行中');
    expect(screen.getByTestId('m-task-T-1')).toHaveTextContent('已进行 10m 0s');
    expect(screen.getByTestId('m-task-T-1')).toHaveTextContent('5 分钟前');
    // 终态：耗时（创建→完成）+ finished_at 相对时间
    expect(screen.getByTestId('m-task-T-3')).toHaveTextContent('已完成');
    expect(screen.getByTestId('m-task-T-3')).toHaveTextContent('耗时 10m 0s');
    expect(screen.getByTestId('m-task-T-3')).toHaveTextContent('9 小时前');
    // 待认领：未认领时长（created→now）+ created_at 相对时间
    expect(screen.getByTestId('m-task-T-5')).toHaveTextContent('等待认领');
    expect(screen.getByTestId('m-task-T-5')).toHaveTextContent('未认领 1h 0m');
    expect(screen.getByTestId('m-task-T-5')).toHaveTextContent('1 小时前');
  });

  it('精简掉的内容：摘要正文 / 项目·Agent meta / 回合进度不在卡面', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    render(<MobileBoardList tasks={TASKS} />);

    // 正文摘要（结果/错误）与进度提示行
    expect(screen.queryByText('测试全绿 · diff +314')).toBeNull();
    expect(screen.queryByText(/push_failed: origin rejected/)).toBeNull();
    expect(screen.queryByText('第 8 回合')).toBeNull();
    expect(screen.queryByText('等待 Agent 认领')).toBeNull();
    expect(screen.queryByText('Agent 等待你的确认 · 点击处理')).toBeNull();
    // 项目 / Agent meta 行（卡片不再消费 projects/agents）
    expect(screen.queryByText('task_relay')).toBeNull();
    expect(screen.queryByText('fusion')).toBeNull();
    expect(screen.queryByText('Raisethink')).toBeNull();
  });

  it('点击泳道 chip 过滤列表；点「全部」恢复', async () => {
    const user = userEvent.setup();
    render(<MobileBoardList tasks={TASKS} />);
    await user.click(screen.getByTestId('m-chip-delivered'));
    expect(screen.queryByTestId('m-task-T-1')).toBeNull();
    expect(screen.getByTestId('m-task-T-3')).toBeInTheDocument();
    await user.click(screen.getByTestId('m-chip-all'));
    expect(screen.getByTestId('m-task-T-1')).toBeInTheDocument();
  });

  it('空泳道显示空态；点击卡片导航到任务详情', async () => {
    const user = userEvent.setup();
    window.location.hash = '';
    render(<MobileBoardList tasks={TASKS.slice(0, 1)} />);
    await user.click(screen.getByTestId('m-chip-delivered'));
    expect(screen.getByText('该状态下暂无任务')).toBeInTheDocument();
    await user.click(screen.getByTestId('m-chip-executing'));
    await user.click(screen.getByTestId('m-task-T-1'));
    expect(window.location.hash).toBe('#/task/T-1');
  });
});
