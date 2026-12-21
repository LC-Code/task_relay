import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ArtifactsGallery } from '../../src/components/ArtifactsGallery';
import { ApiClient } from '../../src/api/client';
import { fakeApi, routeTable, type FakeRouteResult } from '../helpers/fakeApi';
import { artifact } from '../helpers/fixtures';

/**
 * 产物画廊灯箱翻页：多张 inline 图片可在灯箱内上一张/下一张（按钮+键盘方向键），
 * 带页码指示（x / n），首尾循环；非 inline 产物不参与翻页；单张时不显示翻页控件。
 */

const pngResponse = (): FakeRouteResult => ({
  raw: new Response(new Uint8Array([137, 80, 78, 71]), { status: 200, headers: { 'Content-Type': 'image/png' } }),
});

function renderGallery(arts: ReturnType<typeof artifact>[]): void {
  const routes: Record<string, FakeRouteResult> = {};
  for (const a of arts) routes[`GET /api/artifacts/${a.id}`] = pngResponse();
  fakeApi(routeTable(routes));
  render(<ArtifactsGallery artifacts={arts} client={new ApiClient()} />);
}

async function openLightboxAt(filename: string): Promise<HTMLElement> {
  await screen.findByAltText(filename);
  const user = userEvent.setup();
  await user.click(screen.getAllByAltText(filename)[0] as HTMLElement);
  return screen.getByTestId('lightbox');
}

describe('ArtifactsGallery 灯箱翻页', () => {
  it('多张 inline 图 → 下一张/上一张按钮 + 页码指示，首尾循环', async () => {
    const user = userEvent.setup();
    renderGallery([
      artifact({ id: 1, filename: 'a.png' }),
      artifact({ id: 2, filename: 'b.png' }),
      artifact({ id: 3, filename: 'c.png' }),
    ]);
    const lightbox = await openLightboxAt('a.png');
    expect(within(lightbox).getByAltText('a.png')).toBeInTheDocument();
    expect(within(lightbox).getByTestId('lightbox-counter')).toHaveTextContent('1 / 3');

    await user.click(within(lightbox).getByTestId('lightbox-next'));
    expect(within(lightbox).getByAltText('b.png')).toBeInTheDocument();
    expect(within(lightbox).getByTestId('lightbox-counter')).toHaveTextContent('2 / 3');

    // 上一张 ×2：2 → 1 → 循环到 3
    await user.click(within(lightbox).getByTestId('lightbox-prev'));
    await user.click(within(lightbox).getByTestId('lightbox-prev'));
    expect(within(lightbox).getByAltText('c.png')).toBeInTheDocument();
    expect(within(lightbox).getByTestId('lightbox-counter')).toHaveTextContent('3 / 3');

    // 末尾再下一张 → 循环回第 1 张
    await user.click(within(lightbox).getByTestId('lightbox-next'));
    expect(within(lightbox).getByAltText('a.png')).toBeInTheDocument();
    expect(within(lightbox).getByTestId('lightbox-counter')).toHaveTextContent('1 / 3');
  });

  it('键盘方向键翻页，Escape 关闭灯箱', async () => {
    const user = userEvent.setup();
    renderGallery([
      artifact({ id: 4, filename: 'x.png' }),
      artifact({ id: 5, filename: 'y.png' }),
    ]);
    const lightbox = await openLightboxAt('x.png');
    expect(within(lightbox).getByTestId('lightbox-counter')).toHaveTextContent('1 / 2');

    await user.keyboard('{ArrowRight}');
    expect(within(lightbox).getByAltText('y.png')).toBeInTheDocument();
    expect(within(lightbox).getByTestId('lightbox-counter')).toHaveTextContent('2 / 2');

    await user.keyboard('{ArrowLeft}');
    expect(within(lightbox).getByAltText('x.png')).toBeInTheDocument();

    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('lightbox')).toBeNull();
  });

  it('单张 inline 图 → 灯箱不显示翻页控件与页码，仍有关闭按钮', async () => {
    const user = userEvent.setup();
    renderGallery([artifact({ id: 6, filename: 'solo.png' })]);
    const lightbox = await openLightboxAt('solo.png');
    expect(within(lightbox).queryByTestId('lightbox-prev')).toBeNull();
    expect(within(lightbox).queryByTestId('lightbox-next')).toBeNull();
    expect(within(lightbox).queryByTestId('lightbox-counter')).toBeNull();
    await user.click(within(lightbox).getByRole('button', { name: '关闭' }));
    expect(screen.queryByTestId('lightbox')).toBeNull();
  });

  it('点击灯箱遮罩空白处关闭', async () => {
    renderGallery([artifact({ id: 10, filename: 'a.png' })]);
    const lightbox = await openLightboxAt('a.png');
    fireEvent.click(lightbox);
    expect(screen.queryByTestId('lightbox')).toBeNull();
  });

  it('被展示产物从 props 移除 → 灯箱关闭，刷新恢复后不自动重开', async () => {
    const a = artifact({ id: 11, filename: 'a.png' });
    const b = artifact({ id: 12, filename: 'b.png' });
    fakeApi(
      routeTable({
        [`GET /api/artifacts/${a.id}`]: pngResponse(),
        [`GET /api/artifacts/${b.id}`]: pngResponse(),
      }),
    );
    const client = new ApiClient();
    const { rerender } = render(<ArtifactsGallery artifacts={[a, b]} client={client} />);
    await openLightboxAt('a.png');
    expect(screen.getByTestId('lightbox')).toBeTruthy();

    rerender(<ArtifactsGallery artifacts={[b]} client={client} />);
    await waitFor(() => expect(screen.queryByTestId('lightbox')).toBeNull());

    rerender(<ArtifactsGallery artifacts={[a, b]} client={client} />);
    await waitFor(() => expect(screen.queryByTestId('lightbox')).toBeNull());
  });

  it('缩略图键盘可达：Tab 聚焦 + Enter 打开灯箱', async () => {
    const user = userEvent.setup();
    renderGallery([artifact({ id: 13, filename: 'k.png' })]);
    await screen.findByAltText('k.png');
    await user.tab();
    await user.keyboard('{Enter}');
    expect(screen.getByTestId('lightbox')).toBeTruthy();
  });

  it('非 inline 产物（pdf）不参与翻页', async () => {
    const user = userEvent.setup();
    renderGallery([
      artifact({ id: 7, filename: 'p.png', mime_type: 'image/png' }),
      artifact({ id: 8, filename: 'doc.pdf', kind: 'document', mime_type: 'application/pdf' }),
      artifact({ id: 9, filename: 'q.png', mime_type: 'image/png' }),
    ]);
    const lightbox = await openLightboxAt('p.png');
    expect(within(lightbox).getByTestId('lightbox-counter')).toHaveTextContent('1 / 2');
    await user.click(within(lightbox).getByTestId('lightbox-next'));
    expect(within(lightbox).getByAltText('q.png')).toBeInTheDocument();
    expect(within(lightbox).getByTestId('lightbox-counter')).toHaveTextContent('2 / 2');
  });
});