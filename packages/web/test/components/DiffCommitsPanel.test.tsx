import { describe, expect, it } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DiffCommitsPanel, parseDiffFiles } from '../../src/components/DiffCommitsPanel';
import { task } from '../helpers/fixtures';

const TWO_FILE_DIFF = [
  'diff --git a/src/a.ts b/src/a.ts',
  'index 111..222 100644',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,2 +1,3 @@',
  ' ctx',
  '-old',
  '+new1',
  '+new2',
  'diff --git a/src/b.ts b/src/b.ts',
  '--- a/src/b.ts',
  '+++ b/src/b.ts',
  '@@ -1 +1 @@',
  '-x',
  '+y',
].join('\n');

describe('parseDiffFiles', () => {
  it('按 diff --git 边界切分并统计每文件增删行', () => {
    const files = parseDiffFiles(TWO_FILE_DIFF);
    expect(files.map((f) => f.path)).toEqual(['src/a.ts', 'src/b.ts']);
    expect(files[0]).toMatchObject({ additions: 2, deletions: 1 });
    expect(files[1]).toMatchObject({ additions: 1, deletions: 1 });
    expect(files[0].chunk).toContain('diff --git a/src/a.ts');
    expect(files[0].chunk).not.toContain('src/b.ts');
  });

  it('新建文件（b 侧 /dev/null 反向：a 侧 /dev/null）取存在侧路径', () => {
    const files = parseDiffFiles('diff --git a/README.md b/README.md\n--- /dev/null\n+++ b/README.md\n@@ -0,0 +1 @@\n+hi\n');
    expect(files[0]?.path).toBe('README.md');
    expect(files[0]?.additions).toBe(1);
  });

  it('无 diff --git 头 → 空列表（不猜测）', () => {
    expect(parseDiffFiles('+evil()\n<script>')).toEqual([]);
    expect(parseDiffFiles('')).toEqual([]);
  });
});

describe('DiffCommitsPanel', () => {
  it('修改文件列表：路径 + 增删统计，原始 diff 折叠可查', () => {
    render(<DiffCommitsPanel task={task({ diff_snapshot: TWO_FILE_DIFF })} />);
    const files = screen.getByTestId('changed-files');
    const f0 = within(files).getByTestId('changed-file-0');
    expect(f0).toHaveTextContent('src/a.ts');
    expect(f0).toHaveTextContent('+2');
    expect(f0).toHaveTextContent('-1');
    expect(within(files).getByTestId('changed-file-1')).toHaveTextContent('src/b.ts');
    expect(screen.getByTestId('diff-content')).toHaveTextContent('diff --git');
  });

  it('diff 无 diff --git 头 → 不渲染修改文件列表，原始 diff 仍可见', () => {
    render(<DiffCommitsPanel task={task({ diff_snapshot: '+evil()' })} />);
    expect(screen.queryByTestId('changed-files')).toBeNull();
    expect(screen.getByTestId('diff-content')).toHaveTextContent('+evil()');
  });

  it('展开按钮弹窗大视图：完整高亮 diff + Esc 关闭（T-89）', async () => {
    const user = userEvent.setup();
    render(<DiffCommitsPanel task={task({ diff_snapshot: TWO_FILE_DIFF })} />);
    await user.click(screen.getByTestId('changed-file-0-expand'));
    const modal = screen.getByTestId('diff-modal');
    expect(modal).toHaveTextContent('src/a.ts'); // 弹窗标题 = 文件路径
    expect(screen.getByTestId('diff-modal-body').querySelector('.diff-row-add')).toHaveTextContent('new1');
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('diff-modal')).toBeNull();
  });

  it('commits 列表保持原有 testid', () => {
    render(<DiffCommitsPanel task={task({ commits_json: JSON.stringify([{ sha: 'abc1234', message: 'fix bug' }]) })} />);
    expect(within(screen.getByTestId('commits-list')).getByTestId('commit-abc1234')).toHaveTextContent('fix bug');
  });

  it('无 diff 且无 commits → 不渲染', () => {
    const { container } = render(<DiffCommitsPanel task={task({})} />);
    expect(container.innerHTML).toBe('');
  });
});