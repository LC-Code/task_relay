import { describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ProjectTree, buildDefaultProjectTree, type SidebarProjectNode } from '../../src/components/ProjectTree';
import { project } from '../helpers/fixtures';

const PROJECTS = [
  project({ id: 1, name: 'taskRelay', color: '#3b82f6' }),
  project({ id: 2, name: 'Raisethink_TaskRelay', color: '#8b5cf6' }),
];

type TreeProps = Parameters<typeof ProjectTree>[0];

function renderTree(over: Partial<TreeProps> = {}) {
  const onSelectProject = vi.fn();
  const props: TreeProps = {
    nodes: buildDefaultProjectTree(PROJECTS, { onSelectLabel: () => onSelectProject(null), labelActive: false }),
    selectedProjectId: null,
    onSelectProject,
    ...over,
  };
  render(<ProjectTree {...props} />);
  return { onSelectProject, props };
}

describe('ProjectTree 父子树（T-95 方案 B）', () => {
  it('组父节点行无头像；叶子行带头像（字母=首字符、底色=color 字段）', () => {
    renderTree();
    const allLabel = screen.getByTestId('project-filter-all');
    const parentRow = allLabel.closest('.tree-group-row') as HTMLElement;
    expect(parentRow.querySelector('.entity-avatar')).toBeNull();

    const leaf = screen.getByTestId('project-filter-1');
    const avatar = within(leaf).getByTestId('project-avatar-1');
    expect(avatar).toHaveTextContent('T');
    expect(leaf).toHaveTextContent('taskRelay');
  });

  it('点组名文字=回全部筛选（onSelectProject(null)）；labelActive 控制 aria-pressed/active', async () => {
    const user = userEvent.setup();
    const { onSelectProject } = renderTree();
    await user.click(screen.getByTestId('project-filter-all'));
    expect(onSelectProject).toHaveBeenCalledWith(null);
    expect(screen.getByTestId('project-filter-all')).toHaveAttribute('aria-pressed', 'false');

    cleanup();
    renderTree({ nodes: buildDefaultProjectTree(PROJECTS, { onSelectLabel: vi.fn(), labelActive: true }) });
    expect(screen.getByTestId('project-filter-all')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('project-filter-all')).toHaveClass('active');
  });

  it('点组父箭头=折叠/展开子列表（组名与箭头交互分离）', async () => {
    const user = userEvent.setup();
    renderTree();
    const caret = screen.getByTestId('tree-caret-all');
    expect(caret).toHaveAttribute('aria-expanded', 'true');

    await user.click(caret);
    expect(caret).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('project-filter-1')).toBeNull();
    expect(screen.getByTestId('project-filter-all')).toBeInTheDocument(); // 组名仍在（回全部入口不丢）

    await user.click(caret);
    expect(screen.getByTestId('project-filter-1')).toBeInTheDocument();
  });

  it('叶子行点击=选中该项目筛选；选中项 aria-pressed', async () => {
    const user = userEvent.setup();
    const { onSelectProject } = renderTree({ selectedProjectId: 2 });
    expect(screen.getByTestId('project-filter-2')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('project-filter-1')).toHaveAttribute('aria-pressed', 'false');
    await user.click(screen.getByTestId('project-filter-1'));
    expect(onSelectProject).toHaveBeenCalledWith(1);
  });

  it('预留二级分组：组节点可嵌套挂载（内层组+叶子渲染、折叠逐层隔离）', async () => {
    const user = userEvent.setup();
    const nested: SidebarProjectNode[] = [
      {
        kind: 'group',
        key: 'outer',
        label: '外层组',
        children: [
          { kind: 'project', key: 'project-1', project: project({ id: 1, name: 'proj-backend' }) },
          {
            kind: 'group',
            key: 'inner',
            label: '内层组',
            children: [{ kind: 'project', key: 'project-2', project: project({ id: 2, name: 'proj-web' }) }],
          },
        ],
      },
    ];
    render(<ProjectTree nodes={nested} selectedProjectId={null} onSelectProject={vi.fn()} />);

    expect(screen.getByTestId('tree-group-outer')).toBeInTheDocument();
    expect(screen.getByTestId('tree-group-inner')).toBeInTheDocument();
    // 内层组挂在 leaves 容器内（深度缩进容器）
    expect(screen.getByTestId('tree-group-inner').closest('.tree-children')).not.toBeNull();
    expect(screen.getByTestId('project-filter-2')).toHaveTextContent('proj-web');
    // 组父节点一律无头像
    expect(screen.getByTestId('tree-label-outer').closest('.tree-group-row')?.querySelector('.entity-avatar')).toBeNull();

    // 折叠内层组：仅隐藏内层叶子；折叠外层：整棵子树隐藏
    await user.click(screen.getByTestId('tree-caret-inner'));
    expect(screen.queryByTestId('project-filter-2')).toBeNull();
    expect(screen.getByTestId('project-filter-1')).toBeInTheDocument();
    await user.click(screen.getByTestId('tree-caret-outer'));
    expect(screen.queryByTestId('project-filter-1')).toBeNull();
    expect(screen.queryByTestId('tree-group-inner')).toBeNull();
  });

  it('缺省树构建：单个「全部项目」组父节点携带全部项目叶子', () => {
    const nodes = buildDefaultProjectTree(PROJECTS);
    expect(nodes).toHaveLength(1);
    const root = nodes[0];
    expect(root.kind === 'group' && root.key === 'all' && root.children).toHaveLength(2);
  });
});