import { useState, type CSSProperties, type ReactElement } from 'react';
import { Icon } from './Icon';
import { EntityAvatar } from './EntityAvatar';
import type { Project } from '../api/types';

/**
 * 侧栏项目过滤区父子树（T-95 方案 B）：
 * 组父节点 = 下箭头（折叠/展开）+ 文字（可点 = 选筛选入口），**无头像**；
 * 叶子 = EntityAvatar 头像 + 名字，带引导线挂靠父节点。
 * 节点树模型预留二级分组挂载：未来项目分组 = 再加一层组节点（同模式「下箭头+组名」），
 * 项目行挂其下（renderNodes 递归 + depth 缩进），结构天然可扩展。
 */
export type SidebarProjectNode =
  | {
      kind: 'group';
      key: string;
      label: string;
      children: SidebarProjectNode[];
      /** 组名可点（= 筛选入口，如「全部项目」回全部）；缺省组名仅静态文字 */
      onSelectLabel?: () => void;
      /** 组名选中态（仅 onSelectLabel 有意义） */
      labelActive?: boolean;
      labelTestId?: string;
    }
  | { kind: 'project'; key: string; project: Project };

/** 缺省树：「全部项目」组父节点 + 项目叶子（组名点击回全部筛选） */
export function buildDefaultProjectTree(
  projects: Project[],
  opts: { onSelectLabel?: () => void; labelActive?: boolean } = {},
): SidebarProjectNode[] {
  return [
    {
      kind: 'group',
      key: 'all',
      label: '全部项目',
      labelTestId: 'project-filter-all',
      onSelectLabel: opts.onSelectLabel,
      labelActive: opts.labelActive,
      children: projects.map((p) => ({ kind: 'project', key: `project-${p.id}`, project: p })),
    },
  ];
}

export interface ProjectTreeProps {
  nodes: SidebarProjectNode[];
  /** 当前选中项目 id（null = 全部） */
  selectedProjectId?: number | null;
  /** 选择回调（null = 全部） */
  onSelectProject?: (id: number | null) => void;
}

export function ProjectTree({ nodes, selectedProjectId, onSelectProject }: ProjectTreeProps): ReactElement {
  /** 组折叠状态（key → 折叠）；缺省展开 */
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const toggleGroup = (key: string): void => setCollapsed((prev) => ({ ...prev, [key]: !prev[key] }));

  const renderNodes = (list: SidebarProjectNode[], depth: number): ReactElement[] =>
    list.map((node) => {
      if (node.kind === 'group') {
        const isCollapsed = collapsed[node.key] === true;
        const labelTestId = node.labelTestId ?? `tree-label-${node.key}`;
        return (
          <div key={node.key} className="tree-group" data-testid={`tree-group-${node.key}`}>
            <div className="tree-group-row" style={{ marginLeft: depth * 16 }}>
              <button
                type="button"
                className="tree-caret"
                data-testid={`tree-caret-${node.key}`}
                aria-expanded={!isCollapsed}
                aria-label={isCollapsed ? `展开${node.label}项目列表` : `折叠${node.label}项目列表`}
                onClick={() => toggleGroup(node.key)}
              >
                <Icon name="chevron-down" size={12} />
              </button>
              {node.onSelectLabel ? (
                <button
                  type="button"
                  data-testid={labelTestId}
                  className={node.labelActive ? 'tree-group-label active' : 'tree-group-label'}
                  aria-pressed={node.labelActive === true}
                  onClick={node.onSelectLabel}
                >
                  {/* 图标导轨（≤900px）专用标记：名字隐藏时保留「全部」入口的可点 glyph */}
                  <span className="tree-all-mark" aria-hidden="true" />
                  <span className="sidenav-project-name">{node.label}</span>
                </button>
              ) : (
                <span className="tree-group-label" data-testid={labelTestId}>
                  <span className="sidenav-project-name">{node.label}</span>
                </span>
              )}
            </div>
            {!isCollapsed ? (
              <div className="tree-children" style={{ '--tree-depth': depth } as CSSProperties}>
                {renderNodes(node.children, depth + 1)}
              </div>
            ) : null}
          </div>
        );
      }
      const p = node.project;
      const active = (selectedProjectId ?? null) === p.id;
      return (
        <button
          key={node.key}
          type="button"
          data-testid={`project-filter-${p.id}`}
          className={active ? 'sidenav-project tree-leaf active' : 'sidenav-project tree-leaf'}
          aria-pressed={active}
          title={p.name}
          onClick={() => onSelectProject?.(p.id)}
        >
          <EntityAvatar name={p.name} color={p.color} testId={`project-avatar-${p.id}`} />
          <span className="sidenav-project-name">{p.name}</span>
        </button>
      );
    });

  return (
    <div className="project-tree" data-testid="project-tree">
      {renderNodes(nodes, 0)}
    </div>
  );
}