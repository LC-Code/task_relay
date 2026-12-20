/**
 * 第三方验收：新建任务对话框（PRD F3 创建参数 / F6 auto_commit_push 任务级开关）。
 * 契约对拍：hub task-service createTaskForUser——`auto_commit_push: input.auto_commit_push === false ? 0 : 1`
 * （缺省=开，PRD F6「任务级 auto_commit_push（默认开）」）。
 * 对抗点：UI 复选框状态必须真实表达开关——用户显式关闭时，请求体必须携带 false
 * （否则 Hub 缺省置 1，用户意图被静默反转：以为不自动提交推送，实际会向 origin 推代码）。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NewTaskDialog } from '../../src/components/NewTaskDialog';
import { ApiClient } from '../../src/api/client';
import { tpFakeApi, tpProject, tpTask } from './tp-harness';

function renderDialog(onCreated = (_id: string): void => undefined) {
  const { calls } = tpFakeApi((call) => {
    if (call.method === 'POST' && call.path === '/api/tasks') {
      return { status: 201, body: { task: tpTask({ public_id: 'T-77' }) } };
    }
    return { status: 404, body: { error: 'not_found' } };
  });
  render(
    <NewTaskDialog projects={[tpProject({ id: 1 })]} client={new ApiClient()} onClose={() => undefined} onCreated={onCreated} />,
  );
  return { calls };
}

async function fillAndSubmit(user: ReturnType<typeof userEvent.setup>, title = '新任务') {
  await user.selectOptions(screen.getByTestId('task-project'), '1');
  await user.type(screen.getByTestId('task-title'), title);
  await user.click(screen.getByTestId('task-create-submit'));
}

describe('[TP] 新建任务参数传递', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('必填校验：无项目/无标题 → 不发 POST', async () => {
    const user = userEvent.setup();
    const { calls } = renderDialog();
    await user.click(screen.getByTestId('task-create-submit'));
    expect(screen.getByRole('alert')).toHaveTextContent('请选择项目');
    await user.selectOptions(screen.getByTestId('task-project'), '1');
    await user.click(screen.getByTestId('task-create-submit'));
    expect(screen.getByRole('alert')).toHaveTextContent('标题不能为空');
    expect(calls.filter((c) => c.method === 'POST')).toEqual([]);
  });

  it('勾选自动提交推送 → body 携带 auto_commit_push:true', async () => {
    const user = userEvent.setup();
    const { calls } = renderDialog();
    await user.click(screen.getByTestId('task-autocommit'));
    await fillAndSubmit(user);
    await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.path === '/api/tasks')).toBe(true));
    const body = calls.find((c) => c.method === 'POST')?.body as Record<string, unknown>;
    expect(body.auto_commit_push).toBe(true);
  });

  it('完整参数透传：priority（分段按钮）/followup_of/image_ids（与 CreateTaskRequestSchema 对齐）', async () => {
    // 产品决策（2026-12-21）：timeout_s/max_budget_usd 移出新建表单——无任务级使用场景，
    // 执行超时/预算由 Agent 机器级配置缺省兜底（task_timeout_s/max_budget_usd）；
    // API/schema 仍支持两字段（hub 侧测试覆盖）。未认领任务等 Agent 下次上线即派发（dispatchOnConnect）。
    const user = userEvent.setup();
    const { calls } = tpFakeApi((call) => {
      if (call.method === 'POST' && call.path === '/api/tasks') return { status: 201, body: { task: tpTask({ public_id: 'T-77' }) } };
      if (call.method === 'POST' && call.path === '/api/uploads') {
        return { status: 201, body: { upload: { id: 4, filename: 'p.png', mime_type: 'image/png', size: 3 } } };
      }
      return { status: 404, body: { error: 'not_found' } };
    });
    render(<NewTaskDialog projects={[tpProject({ id: 1 })]} client={new ApiClient()} onClose={() => undefined} onCreated={() => undefined} />);
    await user.selectOptions(screen.getByTestId('task-project'), '1');
    await user.type(screen.getByTestId('task-title'), '带参任务');
    await user.click(screen.getByTestId('task-priority-high'));
    const paste = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(paste, 'clipboardData', {
      value: { items: [{ kind: 'file', type: 'image/png', getAsFile: () => new File([new Uint8Array([1])], 'p.png', { type: 'image/png' }) }] },
    });
    screen.getByTestId('task-form').dispatchEvent(paste);
    await waitFor(() => expect(screen.getByTestId('task-image-strip')).toBeInTheDocument());
    await user.type(screen.getByTestId('task-followup'), 'T-5');
    await user.click(screen.getByTestId('task-create-submit'));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.path === '/api/tasks')).toBe(true));
    const body = calls.find((c) => c.method === 'POST' && c.path === '/api/tasks')?.body as Record<string, unknown>;
    expect(body).toMatchObject({ project_id: 1, title: '带参任务', priority: 'high', followup_of: 'T-5', image_ids: [4] });
    expect(body).not.toHaveProperty('timeout_s');
    expect(body).not.toHaveProperty('max_budget_usd');
  });

  it('timeout/预算字段已移出表单（产品决策 2026-12-21）；priority 为 radiogroup 按钮行', async () => {
    renderDialog();
    expect(document.getElementById('nt-timeout')).toBeNull();
    expect(document.getElementById('nt-budget')).toBeNull();
    expect(screen.getByTestId('task-priority')).toHaveAttribute('role', 'radiogroup');
  });

  it('[缺陷复现 B2] 用户显式关闭自动提交（勾选后取消勾选）→ 请求体必须携带 auto_commit_push:false', async () => {
    // PRD F6：任务级 auto_commit_push 开关；Hub 缺省=true（默认开）。
    // 现状（验收时）：NewTaskDialog `auto_commit_push: autoCommit || undefined` + client.compact()
    // 剔除 undefined → 请求体无该键 → Hub 置 1（开）。用户显式关闭被静默反转：
    // 任务实际会向 origin 自动提交推送代码，与 UI 呈现（未勾选）相反。
    // 规格断言：显式 off 意图必须显式传输 false（或复选框缺省反映 Hub 缺省=勾选）。
    const user = userEvent.setup();
    const { calls } = renderDialog();
    await user.click(screen.getByTestId('task-autocommit')); // 开
    await user.click(screen.getByTestId('task-autocommit')); // 显式关
    await fillAndSubmit(user);
    await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.path === '/api/tasks')).toBe(true));
    const body = calls.find((c) => c.method === 'POST')?.body as Record<string, unknown>;
    expect(body.auto_commit_push).toBe(false);
  });

  it('创建成功 → onCreated(public_id)（BoardPage 据此跳转详情）', async () => {
    const user = userEvent.setup();
    const created: string[] = [];
    renderDialog((id) => created.push(id));
    await fillAndSubmit(user);
    await waitFor(() => expect(created).toEqual(['T-77']));
  });

  it('创建失败（400 invalid_request）→ 对话框保留并显示后端 code（不跳转）', async () => {
    const user = userEvent.setup();
    tpFakeApi(() => ({ status: 400, body: { error: 'invalid_request' } }));
    render(<NewTaskDialog projects={[tpProject({ id: 1 })]} client={new ApiClient()} onClose={() => undefined} onCreated={() => undefined} />);
    await fillAndSubmit(user);
    expect(await screen.findByText('invalid_request')).toBeInTheDocument();
    expect(screen.getByTestId('task-create-submit')).toBeInTheDocument();
  });
});