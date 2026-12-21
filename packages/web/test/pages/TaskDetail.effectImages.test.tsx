import { describe, expect, it } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TaskDetailPage } from '../../src/pages/TaskDetailPage';
import { AuthProvider } from '../../src/state/auth';
import { ApiClient } from '../../src/api/client';
import { SocketProvider } from '../../src/ws/context';
import { fakeApi, routeTable, type FakeRouteResult } from '../helpers/fakeApi';
import { artifact, task } from '../helpers/fixtures';

/**
 * 效果图区（可视化验收回传）：kind=effect 的内联图片独立成区（缩略图+灯箱）；
 * 用户参考图（kind=screenshot）进入对话流（T-45），其他产物留「附件」区；无效果图不渲染该区。
 */

const pngResponse = () => ({
  raw: new Response(new Uint8Array([137, 80, 78, 71]), { status: 200, headers: { 'Content-Type': 'image/png' } }),
});

function renderDetail(artifacts: ReturnType<typeof artifact>[]): void {
  const routes: Record<string, FakeRouteResult> = {
    'GET /api/tasks/T-1': { body: { task: task({ public_id: 'T-1', status: 'done' }), messages: [], artifacts } },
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

describe('TaskDetailPage 效果图区（可视化验收回传）', () => {
  it('kind=effect 图片 → 「效果图 · 可视化验收」区缩略图；点击 → 灯箱', async () => {
    const user = userEvent.setup();
    const effect = artifact({ id: 310, filename: 'ui.png', kind: 'effect', mime_type: 'image/png' });
    renderDetail([effect]);
    const section = await screen.findByRole('region', { name: /效果图/ });
    expect(within(section).getByText('效果图 · 可视化验收（1）')).toBeTruthy();
    const img = await within(section).findByAltText('ui.png');
    expect(img.getAttribute('src')).toBe('blob:mock-object-url');
    await user.click(img);
    const lightbox = screen.getByTestId('lightbox');
    expect(within(lightbox).getByRole('img')).toBeInTheDocument();
  });

  it('用户参考图（kind=screenshot）进入对话流，其他产物留「附件」区，不混入效果图区', async () => {
    const ref = artifact({ id: 311, filename: 'ref.png', kind: 'screenshot', mime_type: 'image/png' });
    const pdf = artifact({ id: 312, filename: 'report.pdf', kind: 'document', mime_type: 'application/pdf' });
    const effect = artifact({ id: 313, filename: 'ui.png', kind: 'effect', mime_type: 'image/png' });
    renderDetail([ref, pdf, effect]);
    const effectSection = await screen.findByRole('region', { name: /效果图/ });
    expect(await within(effectSection).findByAltText('ui.png')).toBeTruthy();
    // T-45：参考图在对话流（我方气泡），附件区只留非截图产物
    const convo = screen.getByRole('region', { name: '对话' });
    expect(await within(convo).findByAltText('ref.png')).toBeTruthy();
    const attachSection = screen.getByRole('region', { name: '附件' });
    expect(within(attachSection).queryByAltText('ref.png')).toBeNull();
    expect(within(attachSection).queryByAltText('ui.png')).toBeNull();
    expect(within(attachSection).getByTestId('artifact-download-312')).toBeTruthy();
  });

  it('无 effect 产物 → 不渲染效果图区（附件区行为不变）', async () => {
    const ref = artifact({ id: 314, filename: 'ref.png', kind: 'screenshot', mime_type: 'image/png' });
    renderDetail([ref]);
    await screen.findByAltText('ref.png');
    expect(screen.queryByRole('region', { name: /效果图/ })).toBeNull();
    expect(screen.getByRole('region', { name: '附件' })).toBeTruthy();
  });
});