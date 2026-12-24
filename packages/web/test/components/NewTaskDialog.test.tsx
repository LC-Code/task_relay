import { describe, expect, it } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NewTaskDialog } from '../../src/components/NewTaskDialog';
import { fakeApi } from '../helpers/fakeApi';
import { project, task } from '../helpers/fixtures';

const UPLOAD_OK = { status: 201, body: { upload: { id: 9, filename: 'p.png', mime_type: 'image/png', size: 8 }, duplicate: false } };

function renderDialog(): { created: string[]; calls: ReturnType<typeof fakeApi>['calls'] } {
  const created: string[] = [];
  const onCreated = (id: string): void => {
    created.push(id);
  };
  const { calls } = fakeApi((call) => {
    if (call.method === 'POST' && call.path === '/api/tasks') return { status: 201, body: { task: task({ public_id: 'T-77' }) } };
    if (call.method === 'POST' && call.path === '/api/uploads') return UPLOAD_OK;
    return { status: 404, body: { error: 'not_found' } };
  });
  render(
    <NewTaskDialog projects={[project({ id: 1, name: 'proj-a' }), project({ id: 2, name: 'proj-b' })]} onClose={() => undefined} onCreated={onCreated} />,
  );
  return { created, calls };
}

/** 构造带图片文件的 paste 事件（jsdom 无完整 DataTransfer：clipboardData 以属性注入） */
function pasteImage(form: HTMLElement, type = 'image/png', bytes: BlobPart = new Uint8Array([1, 2, 3])): void {
  const file = new File([bytes], 'p.png', { type });
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', {
    value: { items: [{ kind: 'file', type, getAsFile: () => file }] },
  });
  form.dispatchEvent(event);
}

describe('NewTaskDialog', () => {
  it('最小提交 → POST /api/tasks 含 project_id+title+auto_commit_push:false（验收 B2：显式布尔）', async () => {
    const user = userEvent.setup();
    const { created, calls } = renderDialog();
    await user.selectOptions(screen.getByLabelText('项目'), '1');
    await user.type(screen.getByLabelText('标题'), 't');
    await user.click(screen.getByTestId('task-create-submit'));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.path === '/api/tasks')).toBe(true));
    expect(calls.find((c) => c.path === '/api/tasks')?.body).toEqual({ project_id: 1, title: 't', auto_commit_push: false });
    await waitFor(() => expect(created).toEqual(['T-77']));
  });

  it('完整表单 → 全字段映射（priority 按钮/图片 image_ids/auto_commit_push/followup_of；无 timeout/budget 字段）', async () => {
    const user = userEvent.setup();
    const { calls } = renderDialog();
    await user.selectOptions(screen.getByLabelText('项目'), '2');
    await user.type(screen.getByLabelText('标题'), 'full');
    await user.type(screen.getByLabelText('描述'), 'desc body');
    await user.click(screen.getByTestId('task-priority-urgent'));
    pasteImage(screen.getByTestId('task-form'));
    await waitFor(() => expect(screen.getByTestId('task-image-strip')).toBeInTheDocument());
    await user.click(screen.getByLabelText(/自动提交/));
    await user.type(screen.getByLabelText(/接续/), 'T-5');
    await user.click(screen.getByTestId('task-create-submit'));
    await waitFor(() => expect(calls.some((c) => c.path === '/api/tasks')).toBe(true));
    expect(calls.find((c) => c.path === '/api/tasks')?.body).toEqual({
      project_id: 2,
      title: 'full',
      description: 'desc body',
      priority: 'urgent',
      auto_commit_push: true,
      followup_of: 'T-5',
      image_ids: [9],
    });
    // 表单不再有 timeout/预算输入（超时与预算走 Agent 机器级配置缺省）
    expect(document.getElementById('nt-timeout')).toBeNull();
    expect(document.getElementById('nt-budget')).toBeNull();
  });

  it('优先级为分段按钮行（radiogroup）：点击切换选中态，默认选中「默认」', async () => {
    const user = userEvent.setup();
    renderDialog();
    const group = screen.getByTestId('task-priority');
    expect(group).toHaveAttribute('role', 'radiogroup');
    expect(within(group).getByTestId('task-priority-default')).toHaveAttribute('aria-checked', 'true');
    await user.click(within(group).getByTestId('task-priority-high'));
    expect(within(group).getByTestId('task-priority-high')).toHaveAttribute('aria-checked', 'true');
    expect(within(group).getByTestId('task-priority-default')).toHaveAttribute('aria-checked', 'false');
    expect(within(group).getByRole('radio', { name: '高' })).toBeInTheDocument();
  });

  it('Ctrl+V 粘贴图片 → POST /api/uploads 预上传 + 缩略图入条', async () => {
    const user = userEvent.setup();
    const { calls } = renderDialog();
    pasteImage(screen.getByTestId('task-form'));
    await waitFor(() => expect(calls.some((c) => c.path === '/api/uploads')).toBe(true));
    await waitFor(() => expect(screen.getByTestId('task-image-strip')).toBeInTheDocument());
    expect(screen.getAllByTestId('task-image-item')).toHaveLength(1);
    // 提交时携带 image_ids
    await user.selectOptions(screen.getByLabelText('项目'), '1');
    await user.type(screen.getByLabelText('标题'), 'paste');
    await user.click(screen.getByTestId('task-create-submit'));
    await waitFor(() => expect(calls.some((c) => c.path === '/api/tasks')).toBe(true));
    expect(calls.find((c) => c.path === '/api/tasks')?.body).toMatchObject({ image_ids: [9] });
  });

  it('粘贴非图片内容 → 不触发上传（文本粘贴放行）', async () => {
    const { calls } = renderDialog();
    const form = screen.getByTestId('task-form');
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', { value: { items: [{ kind: 'string', type: 'text/plain' }] } });
    form.dispatchEvent(event);
    await new Promise((r) => setTimeout(r, 0));
    expect(calls.some((c) => c.path === '/api/uploads')).toBe(false);
    expect(event.defaultPrevented).toBe(false);
  });

  it('文件选择上传 + 移除缩略图 → 提交不含已移除图片', async () => {
    const user = userEvent.setup();
    const { calls } = renderDialog();
    const file = new File([new Uint8Array([1])], 'shot.png', { type: 'image/png' });
    await user.upload(screen.getByTestId('task-image-input'), file);
    await waitFor(() => expect(screen.getAllByTestId('task-image-item')).toHaveLength(1));
    await user.click(screen.getByTestId('task-image-remove'));
    // 占位格行常驻：移除全部缩略图后 strip 仍在、item 归零（UI 改相册添加格形态）
    await waitFor(() => expect(screen.queryAllByTestId('task-image-item')).toHaveLength(0));
    await user.selectOptions(screen.getByLabelText('项目'), '1');
    await user.type(screen.getByLabelText('标题'), 'noimg');
    await user.click(screen.getByTestId('task-create-submit'));
    await waitFor(() => expect(calls.some((c) => c.path === '/api/tasks')).toBe(true));
    expect(calls.find((c) => c.path === '/api/tasks')?.body).not.toHaveProperty('image_ids');
  });

  it('上传失败（Hub 拒绝）→ 显示错误码，不阻断表单', async () => {
    fakeApi((call) => (call.path === '/api/uploads' ? { status: 400, body: { error: 'not_image' } } : { status: 404 }));
    render(<NewTaskDialog projects={[project()]} onClose={() => undefined} onCreated={() => undefined} />);
    pasteImage(screen.getByTestId('task-form'));
    await waitFor(() => expect(screen.getByTestId('new-task-dialog')).toHaveTextContent('not_image'));
  });

  it('标题为空 → 校验错误，不发 POST', async () => {
    const user = userEvent.setup();
    const { calls } = renderDialog();
    await user.selectOptions(screen.getByLabelText('项目'), '1');
    await user.click(screen.getByTestId('task-create-submit'));
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('对话框有关闭入口', async () => {
    const user = userEvent.setup();
    let closed = 0;
    const { calls } = fakeApi(() => ({ status: 404 }));
    render(<NewTaskDialog projects={[project()]} onClose={() => (closed += 1)} onCreated={() => undefined} />);
    const dialog = screen.getByTestId('new-task-dialog');
    await user.click(within(dialog).getByRole('button', { name: '取消' }));
    expect(closed).toBe(1);
    expect(calls).toHaveLength(0);
  });

  it('新建模式不抢占焦点（描述框保持未聚焦，聚焦定位仅接续模式）', () => {
    renderDialog();
    expect(document.activeElement).not.toBe(screen.getByLabelText('描述'));
  });

  it('创建失败（400）→ 显示错误信息', async () => {
    const user = userEvent.setup();
    fakeApi((call) => (call.path === '/api/tasks' ? { status: 400, body: { error: 'invalid_request' } } : { status: 404 }));
    render(<NewTaskDialog projects={[project()]} onClose={() => undefined} onCreated={() => undefined} />);
    await user.selectOptions(screen.getByLabelText('项目'), '1');
    await user.type(screen.getByLabelText('标题'), 'x');
    await user.click(screen.getByTestId('task-create-submit'));
    await waitFor(() => expect(screen.getByTestId('new-task-dialog')).toHaveTextContent('invalid_request'));
  });
});

describe('NewTaskDialog 接续模式', () => {
  const source = { publicId: 'T-1', title: '看板优化', description: '调整泳道布局', projectId: 1 };

  function renderFollowup(): { created: string[]; calls: ReturnType<typeof fakeApi>['calls'] } {
    const created: string[] = [];
    const { calls } = fakeApi((call) => {
      if (call.method === 'POST' && call.path === '/api/tasks') return { status: 201, body: { task: task({ public_id: 'T-2' }) } };
      return { status: 404, body: { error: 'not_found' } };
    });
    render(
      <NewTaskDialog
        projects={[project({ id: 1, name: 'proj-a' })]}
        onClose={() => undefined}
        onCreated={(id) => created.push(id)}
        followupSource={source}
      />,
    );
    return { created, calls };
  }

  it('表单与新建一致 + 描述预填源标号/标题/工作内容 + 末尾【本次要做】标签；项目与接续引用锁定', () => {
    renderFollowup();
    expect(screen.getByTestId('followup-dialog')).toBeInTheDocument();
    expect(screen.getByLabelText('描述')).toHaveValue(
      '【源任务】T-1\n【任务标题】看板优化\n【工作内容】\n调整泳道布局\n\n【本次要做】',
    );
    const projectSelect = screen.getByLabelText('项目');
    expect(projectSelect).toBeDisabled();
    expect(projectSelect).toHaveValue('1');
    const followupInput = screen.getByTestId('task-followup');
    expect(followupInput).toBeDisabled();
    expect(followupInput).toHaveValue('T-1');
    // 优先级/图片/自动提交等新建表单字段齐全
    expect(screen.getByTestId('task-priority')).toBeInTheDocument();
    expect(screen.getByTestId('task-image-pick')).toBeInTheDocument();
    expect(screen.getByTestId('task-autocommit')).toBeInTheDocument();
  });

  it('源任务无描述 → 预填省略工作内容块', () => {
    fakeApi(() => ({ status: 404 }));
    render(
      <NewTaskDialog
        projects={[project()]}
        onClose={() => undefined}
        onCreated={() => undefined}
        followupSource={{ publicId: 'T-1', title: 't', description: null, projectId: 1 }}
      />,
    );
    expect(screen.getByLabelText('描述')).toHaveValue('【源任务】T-1\n【任务标题】t\n\n【本次要做】');
  });

  it('提交 → POST /api/tasks 含 followup_of=源编号 + 锁定项目；按钮文案「创建接续」', async () => {
    const user = userEvent.setup();
    const { created, calls } = renderFollowup();
    const submit = screen.getByTestId('task-create-submit');
    expect(submit).toHaveTextContent('创建接续');
    await user.type(screen.getByLabelText('标题'), '继续优化');
    await user.click(submit);
    await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.path === '/api/tasks')).toBe(true));
    expect(calls.find((c) => c.path === '/api/tasks')?.body).toEqual({
      project_id: 1,
      title: '继续优化',
      description: '【源任务】T-1\n【任务标题】看板优化\n【工作内容】\n调整泳道布局\n\n【本次要做】',
      auto_commit_push: false,
      followup_of: 'T-1',
    });
    await waitFor(() => expect(created).toEqual(['T-2']));
  });

  it('打开即聚焦描述框、光标落在末尾（【本次要做】标签后）', () => {
    renderFollowup();
    const textarea = screen.getByLabelText('描述') as HTMLTextAreaElement;
    expect(document.activeElement).toBe(textarea);
    expect(textarea.value.endsWith('\n\n【本次要做】')).toBe(true);
    expect(textarea.selectionStart).toBe(textarea.value.length);
    expect(textarea.selectionEnd).toBe(textarea.value.length);
  });

  it('聚焦状态下直接键入 → 接续描述追加在【本次要做】标签之后', async () => {
    const user = userEvent.setup();
    renderFollowup();
    await user.keyboard('修复登录 bug');
    const textarea = screen.getByLabelText('描述') as HTMLTextAreaElement;
    expect(textarea.value).toBe('【源任务】T-1\n【任务标题】看板优化\n【工作内容】\n调整泳道布局\n\n【本次要做】修复登录 bug');
  });
});