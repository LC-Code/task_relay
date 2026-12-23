import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TaskDetailPage } from '../../src/pages/TaskDetailPage';
import { AuthProvider } from '../../src/state/auth';
import { ApiClient } from '../../src/api/client';
import { SocketProvider } from '../../src/ws/context';
import { fakeApi, routeTable, type FakeRouteResult } from '../helpers/fakeApi';
import { artifact, message, task } from '../helpers/fixtures';

/**
 * 效果图消息化（T-58 重构）：kind=effect 内联图不再独立 gallery，而是以 Agent 气泡
 * 按 artifact.created_at 时间序进入对话流执行末期，可灯箱放大；
 * 用户参考图（kind=screenshot）仍为我方气泡；其他产物留右栏「附件」区。
 */

const pngResponse = () => ({
  raw: new Response(new Uint8Array([137, 80, 78, 71]), { status: 200, headers: { 'Content-Type': 'image/png' } }),
});

function renderDetail(artifacts: ReturnType<typeof artifact>[]): void {
  const routes: Record<string, FakeRouteResult> = {
    'GET /api/tasks/T-1': {
      body: {
        task: task({ public_id: 'T-1', status: 'done', finished_at: '2026-12-18T10:00:00.000Z' }),
        messages: [message({ id: 500, author_type: 'agent', kind: 'result', content: '执行完成', created_at: '2026-12-18T09:00:00.000Z' })],
        artifacts,
      },
    },
    'GET /api/tasks/T-1/events': { body: { events: [] } },
    'GET /api/projects': { body: { projects: [] } },
  };
  for (const a of artifacts) routes[`GET /api/artifacts/${a.id}`] = pngResponse();
  fakeApi(routeTable(routes));
  render(
    <SocketProvider store={null}>
      <AuthProvider client={new ApiClient()}>
        <TaskDetailPage publicId="T-1" />
      </AuthProvider>
    </SocketProvider>,
  );
}

describe('TaskDetailPage 效果图消息化', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('kind=effect 图片以 Agent 气泡进入对话流（执行末期）；点击 → 灯箱；无独立效果图区', async () => {
    const user = userEvent.setup();
    renderDetail([artifact({ id: 310, filename: 'ui.png', kind: 'effect', mime_type: 'image/png', created_at: '2026-12-18T09:30:00.000Z' })]);
    const convo = await screen.findByRole('region', { name: '对话' });
    const img = await within(convo).findByAltText('ui.png');
    const bubble = img.closest('.msg');
    expect(bubble?.classList.contains('msg-agent')).toBe(true);
    expect(bubble).toHaveAttribute('data-author', 'agent');
    // 时间序：效果图（09:30）在 result 消息（09:00）之后 = 执行末期
    const resultMsg = within(convo).getByTestId('msg-500');
    expect(bubble!.compareDocumentPosition(resultMsg) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
    await user.click(img);
    const lightbox = screen.getByTestId('conv-image-lightbox');
    expect(within(lightbox).getByRole('img')).toBeInTheDocument();
    // 独立效果图 gallery 区块已移除
    expect(screen.queryByTestId('effect-images-gallery')).toBeNull();
    expect(screen.queryByRole('region', { name: /效果图/ })).toBeNull();
  });

  it('用户参考图（kind=screenshot）作首条任务消息附图，其他产物留右栏附件区，不混入对话', async () => {
    const ref = artifact({ id: 311, filename: 'ref.png', kind: 'screenshot', mime_type: 'image/png', created_at: '2026-12-18T07:00:00.000Z' });
    const pdf = artifact({ id: 312, filename: 'report.pdf', kind: 'document', mime_type: 'application/pdf' });
    const effect = artifact({ id: 313, filename: 'ui.png', kind: 'effect', mime_type: 'image/png', created_at: '2026-12-18T09:30:00.000Z' });
    renderDetail([ref, pdf, effect]);
    const convo = await screen.findByRole('region', { name: '对话' });
    const refImg = await within(convo).findByAltText('ref.png');
    // 参考图 = 首条任务消息（用户气泡）附图，不再是独立图气泡
    expect(refImg.closest('.msg')).toBe(within(convo).getByTestId('msg-task-prompt'));
    expect(await within(convo).findByAltText('ui.png')).toBeTruthy();
    const aside = screen.getByTestId('detail-aside');
    const attachSection = within(aside).getByRole('region', { name: '附件' });
    expect(within(attachSection).queryByAltText('ref.png')).toBeNull();
    expect(within(attachSection).queryByAltText('ui.png')).toBeNull();
    expect(within(attachSection).getByTestId('artifact-download-312')).toBeTruthy();
  });

  it('无 effect 产物 → 对话流无独立图气泡，参考图挂在首条任务消息内（附件区行为不变）', async () => {
    renderDetail([artifact({ id: 314, filename: 'ref.png', kind: 'screenshot', mime_type: 'image/png' })]);
    const convo = await screen.findByRole('region', { name: '对话' });
    const refImg = await within(convo).findByAltText('ref.png');
    expect(refImg.closest('.msg')).toBe(within(convo).getByTestId('msg-task-prompt'));
    expect(within(convo).queryAllByTestId(/msg-img-/)).toHaveLength(0);
    expect(screen.getByRole('region', { name: '附件' })).toBeTruthy();
  });
});
