/**
 * 可用性说明文字（T-40）：各功能模块/页面/表单字段配一行浅色小字说明，
 * 解释模块用途、字段含义与数据读法。三级样式类：
 * .page-desc = 页面级模块说明；.field-hint = 表单字段/分区说明；.lane-desc = 看板泳道说明。
 * 本测试只断言「说明存在 + 关键语义关键词」，不锁死完整文案（文案可微调）。
 */
import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactElement } from 'react';
import type { TaskStatus } from '@taskrelay/shared';
import { AdminPage } from '../src/pages/AdminPage';
import { AgentsPage } from '../src/pages/AgentsPage';
import { ArchivePage } from '../src/pages/ArchivePage';
import { BoardPage } from '../src/pages/BoardPage';
import { LoginPage } from '../src/pages/LoginPage';
import { NotificationsPage } from '../src/pages/NotificationsPage';
import { ProjectsPage } from '../src/pages/ProjectsPage';
import { RegisterPage } from '../src/pages/RegisterPage';
import { SchedulesPage } from '../src/pages/SchedulesPage';
import { TaskDetailPage } from '../src/pages/TaskDetailPage';
import { AgentConnectModal } from '../src/components/AgentConnectModal';
import { AgentEditModal } from '../src/components/AgentEditModal';
import { EditTaskDialog } from '../src/components/EditTaskDialog';
import { NewTaskDialog } from '../src/components/NewTaskDialog';
import { UserPanel } from '../src/components/UserPanel';
import { LANE_ORDER } from '../src/constants';
import { ApiClient } from '../src/api/client';
import { AuthProvider } from '../src/state/auth';
import { SocketProvider } from '../src/ws/context';
import { fakeApi, routeTable } from './helpers/fakeApi';
import { agent, project, task } from './helpers/fixtures';
import type { NotificationCenter } from '../src/state/notifications';

function renderWith(ui: ReactElement) {
  return render(
    <SocketProvider store={null}>
      <AuthProvider client={new ApiClient()}>{ui}</AuthProvider>
    </SocketProvider>,
  );
}

// T-42：Modal 门控到 document.body 后，模态内内容不在 render container 作用域内，
// 说明文字检索统一以 ownerDocument.body 为根（每测试单组件渲染，作用域仍等价于单组件）。
function searchRoot(container: HTMLElement): HTMLElement {
  return container.ownerDocument.body;
}

function hintIncludes(container: HTMLElement, keyword: string, selector = '.field-hint'): boolean {
  return Array.from(searchRoot(container).querySelectorAll(selector)).some((el) => (el.textContent ?? '').includes(keyword));
}

function countHints(container: HTMLElement, selector = '.field-hint'): number {
  return searchRoot(container).querySelectorAll(selector).length;
}

const NOT_FOUND = () => ({ status: 404, body: { error: 'not_found' } });

describe('页面级模块说明（.page-desc）', () => {
  it('看板：说明泳道结构与便签读法', async () => {
    fakeApi(
      routeTable({
        'GET /api/projects': { body: { projects: [project({ id: 1 })] } },
        'GET /api/agents': { body: { agents: [] } },
        'GET /api/tasks': { body: { tasks: [] } },
      }),
    );
    const { container } = renderWith(<BoardPage />);
    await waitFor(() => expect(container.querySelector('.board-wall')).toBeInTheDocument());
    const desc = container.querySelector('.page-desc');
    expect(desc).toBeInTheDocument();
    expect(desc?.textContent).toContain('生命周期');
  });

  it('项目：说明项目=仓库+基线分支', async () => {
    fakeApi(routeTable({ 'GET /api/projects': { body: { projects: [] } } }));
    const { container } = renderWith(<ProjectsPage />);
    await waitFor(() => expect(container.querySelector('.page-desc')).toBeInTheDocument());
    expect(container.querySelector('.page-desc')?.textContent).toContain('代码仓库');
  });

  it('Agents：说明 Agent=目标机常驻执行进程', async () => {
    fakeApi(
      routeTable({
        'GET /api/projects': { body: { projects: [] } },
        'GET /api/agents': { body: { agents: [] } },
      }),
    );
    const { container } = renderWith(<AgentsPage />);
    await waitFor(() => expect(container.querySelector('.page-desc')).toBeInTheDocument());
    expect(container.querySelector('.page-desc')?.textContent).toContain('常驻执行进程');
  });

  it('调度：说明 cron 自动建任务', async () => {
    fakeApi(
      routeTable({
        'GET /api/schedules': { body: { schedules: [] } },
        'GET /api/projects': { body: { projects: [] } },
        'GET /api/agents': { body: { agents: [] } },
      }),
    );
    const { container } = renderWith(<SchedulesPage />);
    await waitFor(() => expect(container.querySelector('.page-desc')).toBeInTheDocument());
    expect(container.querySelector('.page-desc')?.textContent).toContain('自动创建任务');
  });

  it('归档：说明归档区语义与解档', async () => {
    fakeApi(
      routeTable({
        'GET /api/projects': { body: { projects: [] } },
        'GET /api/tasks': { body: { tasks: [] } },
      }),
    );
    const { container } = renderWith(<ArchivePage />);
    await waitFor(() => expect(container.querySelector('.page-desc')).toBeInTheDocument());
    expect(container.querySelector('.page-desc')?.textContent).toContain('留档');
  });

  it('系统通知：说明三类通知事件', async () => {
    const center: NotificationCenter = { items: [], unreadCount: 0, error: null, refresh: vi.fn(), markRead: vi.fn(), markAllRead: vi.fn() };
    const { container } = render(<NotificationsPage center={center} />);
    expect(container.querySelector('.page-desc')?.textContent).toContain('关键事件');
  });

  it('管理员工具：说明仅管理员可见 + 两个分区说明', async () => {
    fakeApi(
      routeTable({
        'GET /api/users': { body: { users: [] } },
        'GET /api/audit-logs': { body: { logs: [] } },
      }),
    );
    const { container } = renderWith(<AdminPage />);
    await waitFor(() => expect(container.querySelector('.page-desc')).toBeInTheDocument());
    expect(container.querySelector('.page-desc')?.textContent).toContain('管理员');
    // 用户审批 + 审计日志两个分区各有一行说明
    expect(countHints(container)).toBeGreaterThanOrEqual(2);
    expect(hintIncludes(container, '待启用')).toBe(true);
    expect(hintIncludes(container, '来源 IP')).toBe(true);
  });
});

describe('看板泳道说明（.lane-desc）', () => {
  it('每条泳道标题下都有一行浅色说明', async () => {
    fakeApi(
      routeTable({
        'GET /api/projects': { body: { projects: [project({ id: 1 })] } },
        'GET /api/agents': { body: { agents: [] } },
        'GET /api/tasks': { body: { tasks: [task({ public_id: 'T-1', status: 'pending', project_id: 1 })] } },
      }),
    );
    renderWith(<BoardPage />);
    await waitFor(() => expect(screen.getByTestId('task-T-1')).toBeInTheDocument());
    for (const lane of LANE_ORDER) {
      const laneEl = screen.getByTestId(`lane-${lane}`);
      expect(laneEl.querySelector('.lane-desc')).toBeInTheDocument();
    }
    // 待认领泳道说明点出「认领」语义（限定 .lane-desc，避免命中泳道标题「待认领」）
    expect(screen.getByTestId('lane-pending_claim').querySelector('.lane-desc')?.textContent).toContain('认领');
  });
});

describe('新建/编辑任务对话框字段说明（.field-hint）', () => {
  it('新建任务：每个字段下都有说明（≥7 条）且覆盖关键语义', () => {
    fakeApi(NOT_FOUND);
    const { container } = render(
      <NewTaskDialog projects={[project()]} onClose={() => undefined} onCreated={() => undefined} />,
    );
    expect(countHints(container)).toBeGreaterThanOrEqual(7);
    for (const kw of ['仓库目录', '看板便签', '具体工作内容', '紧急程度', '参考图', '自动提交并推送', '接续']) {
      expect(hintIncludes(container, kw)).toBe(true);
    }
  });

  it('接续模式：同一表单字段说明齐全', () => {
    fakeApi(NOT_FOUND);
    const { container } = render(
      <NewTaskDialog
        projects={[project()]}
        followupSource={{ publicId: 'T-5', title: 't', description: null, projectId: 1 }}
        onClose={() => undefined}
        onCreated={() => undefined}
      />,
    );
    expect(countHints(container)).toBeGreaterThanOrEqual(6);
  });

  it('编辑任务：可编辑字段都有说明（≥5 条）', () => {
    fakeApi(NOT_FOUND);
    const { container } = render(<EditTaskDialog task={task()} projects={[project()]} onClose={() => undefined} onSaved={() => undefined} />);
    expect(countHints(container)).toBeGreaterThanOrEqual(5);
    expect(hintIncludes(container, '具体工作内容')).toBe(true);
  });
});

describe('项目/Agent/调度表单字段说明', () => {
  it('项目创建表单：名称/仓库路径/基线分支/颜色/描述各有说明', async () => {
    const user = userEvent.setup();
    fakeApi(routeTable({ 'GET /api/projects': { body: { projects: [] } } }));
    const { container } = renderWith(<ProjectsPage />);
    await user.click(await screen.findByTestId('project-create-open'));
    expect(countHints(container)).toBeGreaterThanOrEqual(5);
    for (const kw of ['展示名称', '绝对路径', '基准分支', '色号', '用途说明']) {
      expect(hintIncludes(container, kw)).toBe(true);
    }
  });

  it('Agent 创建表单：名称/项目/描述/位置各有说明', async () => {
    const user = userEvent.setup();
    fakeApi(
      routeTable({
        'GET /api/projects': { body: { projects: [project({ id: 1 })] } },
        'GET /api/agents': { body: { agents: [] } },
      }),
    );
    const { container } = renderWith(<AgentsPage />);
    await user.click(await screen.findByTestId('agent-create-open'));
    expect(countHints(container)).toBeGreaterThanOrEqual(4);
    for (const kw of ['执行机器', '所属项目', '物理位置']) {
      expect(hintIncludes(container, kw)).toBe(true);
    }
  });

  it('调度表单：名称/cron/时区/prompt/项目/Agent 各有说明', async () => {
    const user = userEvent.setup();
    fakeApi(
      routeTable({
        'GET /api/schedules': { body: { schedules: [] } },
        'GET /api/projects': { body: { projects: [] } },
        'GET /api/agents': { body: { agents: [] } },
      }),
    );
    const { container } = renderWith(<SchedulesPage />);
    await user.click(await screen.findByTestId('schedule-create-open'));
    expect(countHints(container)).toBeGreaterThanOrEqual(6);
    for (const kw of ['分 时 日 月 星期', '时区解释', '任务内容', '待认领']) {
      expect(hintIncludes(container, kw)).toBe(true);
    }
  });
});

describe('Agent 编辑/接入弹窗字段说明', () => {
  it('编辑弹窗：基础字段 + 高级字段都有说明', () => {
    fakeApi(NOT_FOUND);
    const { container } = renderWith(
      <AgentEditModal agent={agent()} projects={[project()]} onDone={() => undefined} onClose={() => undefined} />,
    );
    expect(countHints(container)).toBeGreaterThanOrEqual(7);
    for (const kw of ['同时执行', '白名单', '权限模式', '加密存储']) {
      expect(hintIncludes(container, kw)).toBe(true);
    }
  });

  it('接入弹窗：Hub 地址/Key/工作目录/命令组装各有说明', () => {
    fakeApi(NOT_FOUND);
    const { container } = renderWith(
      <AgentConnectModal agent={agent()} initialToken="tr_test" onClose={() => undefined} />,
    );
    expect(countHints(container)).toBeGreaterThanOrEqual(4);
    for (const kw of ['自动填充', '身份凭证', '自动组装']) {
      expect(hintIncludes(container, kw)).toBe(true);
    }
  });
});

describe('登录/注册/用户面板字段说明', () => {
  it('登录页：邮箱/密码字段说明', async () => {
    fakeApi(NOT_FOUND);
    const { container } = renderWith(<LoginPage />);
    await waitFor(() => expect(container.querySelectorAll('.field-hint').length).toBeGreaterThanOrEqual(2));
    expect(hintIncludes(container, '大小写')).toBe(true);
    expect(hintIncludes(container, '登录密码')).toBe(true);
  });

  it('注册页：昵称/邮箱/密码字段说明', async () => {
    fakeApi(NOT_FOUND);
    const { container } = renderWith(<RegisterPage />);
    await waitFor(() => expect(container.querySelectorAll('.field-hint').length).toBeGreaterThanOrEqual(3));
    expect(hintIncludes(container, '管理员启用')).toBe(true);
    expect(hintIncludes(container, '至少 10 位')).toBe(true);
  });

  it('用户面板：修改密码三字段说明', async () => {
    const user = userEvent.setup();
    fakeApi(NOT_FOUND);
    const { container } = render(
      <UserPanel
        user={{ id: 1, email: 'a@b.com', name: 'A', role: 'admin' }}
        wsStatus="open"
        client={new ApiClient()}
        onClose={() => undefined}
        onLogout={() => undefined}
      />,
    );
    // T-42：改密表单默认收起，说明文字随展开可见
    await user.click(screen.getByTestId('password-toggle'));
    expect(countHints(container)).toBeGreaterThanOrEqual(3);
    expect(hintIncludes(container, '验证身份')).toBe(true);
    expect(hintIncludes(container, '一致')).toBe(true);
  });
});

describe('任务详情分区说明', () => {
  function detailRoutes(status: TaskStatus, over: Partial<ReturnType<typeof task>> = {}) {
    return routeTable({
      'GET /api/tasks/T-1': { body: { task: task({ public_id: 'T-1', status, ...over }), messages: [], artifacts: [] } },
      'GET /api/tasks/T-1/events': { body: { events: [] } },
      'GET /api/projects': { body: { projects: [project()] } },
    });
  }

  it('done 任务：对话流说明（全对话化后成果并入末条消息，无独立成果区）+ 动作按钮图例', async () => {
    fakeApi(detailRoutes('done', { result_summary: '已完成全部工作' }));
    const { container } = renderWith(<TaskDetailPage publicId="T-1" />);
    await waitFor(() => expect(screen.getByTestId('msg-result')).toBeInTheDocument());
    // 全对话化：成果为对话流末条消息，原成果区及其说明移除
    expect(screen.queryByTestId('result-section')).toBeNull();
    expect(screen.queryByText(/回传的成果/)).toBeNull();
    // 对话流区说明（T-78：说明折叠为 ⓘ 悬浮提示，不再常驻 .field-hint）
    expect(container.querySelector('.task-conversation .field-hint')).toBeNull();
    // 对话流：可见标题 + ⓘ 悬浮提示（title 属性携带完整说明）
    expect(screen.getByText('对话')).toBeInTheDocument();
    expect(screen.getByTestId('conv-info').getAttribute('title')).toContain('补充指令');
    // 动作图例：done → 归档/接续
    const legend = container.querySelector('.detail-actions-hint');
    expect(legend).toBeInTheDocument();
    expect(legend?.textContent).toContain('归档');
    expect(legend?.textContent).toContain('接续');
  });

  it('pending 任务：图例覆盖编辑/取消', async () => {
    fakeApi(detailRoutes('pending'));
    const { container } = renderWith(<TaskDetailPage publicId="T-1" />);
    await waitFor(() => expect(screen.getByTestId('edit-task')).toBeInTheDocument());
    const legend = container.querySelector('.detail-actions-hint');
    expect(legend?.textContent).toContain('编辑');
    expect(legend?.textContent).toContain('取消');
  });

  it('interrupted 任务：图例覆盖重新排队', async () => {
    fakeApi(detailRoutes('interrupted'));
    const { container } = renderWith(<TaskDetailPage publicId="T-1" />);
    await waitFor(() => expect(screen.getByTestId('requeue-task')).toBeInTheDocument());
    expect(container.querySelector('.detail-actions-hint')?.textContent).toContain('重新排队');
  });
});