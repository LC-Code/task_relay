import { useCallback, useEffect, useState, type FormEvent, type ReactElement } from 'react';
import { Icon } from '../components/Icon';
import { EntityAvatar } from '../components/EntityAvatar';
import { BackButton } from '../components/mobile/BackButton';
import { useIsMobile } from '../hooks/useIsMobile';
import { ApiError } from '../api/client';
import { cacheKeys } from '../cache/keys';
import { useAuth } from '../state/auth';
import { useCachedState } from '../hooks/useCachedState';
import { Modal } from '../components/Modal';
import { Skeleton } from '../components/Skeleton';
import type { Project } from '../api/types';
import { isRemoteUrlSafe } from '@taskrelay/shared';

const DELETE_IN_USE = 'project_in_use';

/**
 * 项目管理：创建/编辑弹窗 + 列表 + 删除（hub 引用守卫：agents/tasks/schedules 任一引用 → 409 横幅提示）。
 */
export interface ProjectsPageProps {
  /** 项目增/改/删成功后的回调（侧栏中部项目过滤区同步刷新，T-39） */
  onProjectsChanged?: () => void;
}

export function ProjectsPage({ onProjectsChanged }: ProjectsPageProps): ReactElement {
  const { client } = useAuth();
  const isMobile = useIsMobile();
  // T-117 查询缓存（共享键）：二次进入命中即渲染旧列表，load() 后台静默重取；首访骨架屏
  const [projectsRaw, setProjects] = useCachedState<Project[] | null>(cacheKeys.projects, null);
  const projects = projectsRaw ?? [];
  const [error, setError] = useState<string | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<Project | null>(null);
  const [name, setName] = useState('');
  const [repoPath, setRepoPath] = useState('');
  /** T-131 远程地址清单（textarea 每行一个；首行=主地址，其余镜像/多协议回退序） */
  const [remotesText, setRemotesText] = useState('');
  const [baseBranch, setBaseBranch] = useState('');
  const [mergeBranch, setMergeBranch] = useState('');
  const [testCommand, setTestCommand] = useState('');
  const [color, setColor] = useState('');
  const [description, setDescription] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Project | null>(null);

  const load = useCallback(() => {
    client
      .listProjects()
      .then((p) => {
        setProjects(p);
        setError(null);
      })
      .catch((err: unknown) => setError(err instanceof ApiError ? err.code : 'load_failed'));
  }, [client]);

  useEffect(() => {
    load();
  }, [load]);

  const openCreate = (): void => {
    setEditing(null);
    setName('');
    setRepoPath('');
    setRemotesText('');
    setBaseBranch('');
    setMergeBranch('');
    setTestCommand('');
    setColor('');
    setDescription('');
    setFormError(null);
    setFormOpen(true);
  };

  const openEdit = (p: Project): void => {
    setEditing(p);
    setName(p.name);
    setRepoPath(p.repo_path);
    setRemotesText((p.remotes ?? []).join('\n'));
    setBaseBranch(p.base_branch);
    setMergeBranch(p.merge_branch ?? '');
    setTestCommand(p.test_command ?? '');
    setColor(p.color);
    setDescription(p.description ?? '');
    setFormError(null);
    setFormOpen(true);
  };

  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    setFormError(null);
    // T-131：repo_path 降为可选回退缺省（必填仅名称/基线分支）；远程清单每行一个地址
    if (!name.trim() || !baseBranch.trim()) {
      setFormError('名称/基线分支为必填');
      return;
    }
    const remotes = remotesText
      .split('\n')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    if (remotes.some((r) => !isRemoteUrlSafe(r))) {
      setFormError('远程地址不得携带凭据（user:pass@ 形态）——凭据靠各机本地 git 环境');
      return;
    }
    try {
      if (editing) {
        await client.updateProject(editing.id, {
          name: name.trim(),
          repo_path: repoPath.trim() || null,
          remotes,
          base_branch: baseBranch.trim(),
          merge_branch: mergeBranch.trim() || null,
          test_command: testCommand.trim() || null,
          color: color.trim() || null,
          description: description.trim() || null,
        });
      } else {
        await client.createProject({
          name: name.trim(),
          ...(repoPath.trim() ? { repo_path: repoPath.trim() } : {}),
          ...(remotes.length > 0 ? { remotes } : {}),
          base_branch: baseBranch.trim(),
          merge_branch: mergeBranch.trim() || undefined,
          test_command: testCommand.trim() || undefined,
          color: color.trim() || undefined,
          description: description.trim() || undefined,
        });
      }
      setFormOpen(false);
      load();
      onProjectsChanged?.();
    } catch (err) {
      setFormError(err instanceof ApiError ? err.code : editing ? 'update_failed' : 'create_failed');
    }
  };

  const confirmDelete = async (): Promise<void> => {
    if (!deleteTarget) return;
    try {
      await client.deleteProject(deleteTarget.id);
      setDeleteTarget(null);
      load();
      onProjectsChanged?.();
    } catch (err) {
      setDeleteTarget(null);
      setError(
        err instanceof ApiError && err.code === DELETE_IN_USE
          ? '项目被 Agent/任务/调度引用，无法删除'
          : err instanceof ApiError
            ? err.code
            : 'delete_failed',
      );
    }
  };

  return (
    <div className="projects-page page" data-testid="projects-page">
      <div className="board-header">
      {isMobile ? <BackButton fallback="#/more" /> : null}
        <h1>项目</h1>
        <button type="button" data-testid="project-create-open" onClick={openCreate}>
          <Icon name="plus" />
          创建项目
        </button>
        {/* 页面级模块说明（T-40）；T-123 收进标题栏横条固定不随内容滚走 */}
        <p className="page-desc" data-testid="projects-page-desc">
          项目 = 目标机上的一个代码仓库 + 基线分支。任务都在所属项目的仓库目录内执行；单 Agent
          多任务并行时各任务独立 worktree 隔离、自动合并推送到合入分支（缺省 = 基线分支）。看板分类板与侧栏项目过滤也按项目组织。
        </p>
      </div>
      <div className="page-body">

      {error ? (
        <p role="alert" className="form-error">
          {error}
        </p>
      ) : null}

      {formOpen ? (
        <Modal testId="project-form-modal" title={editing ? `编辑项目「${editing.name}」` : '创建项目'} onClose={() => setFormOpen(false)}>
          <form onSubmit={(e) => void submit(e)} noValidate>
            <label htmlFor="pr-name">名称</label>
            <input id="pr-name" data-testid="project-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={200} />
            <span className="field-hint">项目展示名称：看板分组、侧栏过滤与列表标识均用它</span>
            <label htmlFor="pr-remotes">远程仓库地址（每行一个）</label>
            <textarea
              id="pr-remotes"
              data-testid="project-remotes"
              value={remotesText}
              onChange={(e) => setRemotesText(e.target.value)}
              rows={3}
              placeholder={'git@github.com:LC-Code/task_relay.git\nhttps://gitee.com/mirror/task_relay.git'}
            />
            <span className="field-hint">
              项目级远程地址清单：首行 = 主地址（本地无仓库时派发自动 clone 源），其余行 = 镜像/多协议回退序；只存 URL 不存凭据（凭据靠各机本地 git 环境：SSH key / credential helper）
            </span>
            <label htmlFor="pr-repo">仓库路径（可选回退）</label>
            <input id="pr-repo" data-testid="project-repo-path" value={repoPath} onChange={(e) => setRepoPath(e.target.value)} maxLength={4096} />
            <span className="field-hint">
              Agent 未自报本地路径时的缺省工作目录（可选回退）——仓库绝对路径是机器本地事实，同项目多机目录约定不同时由 Agent 注册级本地路径各自维护
            </span>
            <label htmlFor="pr-branch">基线分支</label>
            <input id="pr-branch" data-testid="project-base-branch" value={baseBranch} onChange={(e) => setBaseBranch(e.target.value)} maxLength={200} />
            <span className="field-hint">Agent 执行前检出的基准分支；合入分支缺省值（不配合入分支 = 变更合回该分支）</span>
            <label htmlFor="pr-merge-branch">合入分支（可选）</label>
            <input id="pr-merge-branch" data-testid="project-merge-branch" value={mergeBranch} onChange={(e) => setMergeBranch(e.target.value)} maxLength={200} placeholder="缺省 = 基线分支" />
            <span className="field-hint">单 Agent 多任务并行的工作主干：并行任务各自独立 worktree（切点 = origin/合入分支最新），执行完经合并队列串行合入并推送该分支</span>
            <label htmlFor="pr-test-command">测试命令（可选）</label>
            <input id="pr-test-command" data-testid="project-test-command" value={testCommand} onChange={(e) => setTestCommand(e.target.value)} maxLength={2000} placeholder="如 npm run test" />
            <span className="field-hint">合并前测试门：在任务 worktree 内执行，未通过由原执行会话自动调整（至多 2 次），仍未通过转人工兜底</span>
            <label htmlFor="pr-color">颜色（可选）</label>
            <input id="pr-color" data-testid="project-color" value={color} onChange={(e) => setColor(e.target.value)} maxLength={20} placeholder="#64748B" />
            <span className="field-hint">十六进制色号（如 #22C55E）：看板分类板顶边与侧栏圆点用色，留空默认灰色</span>
            <label htmlFor="pr-description">描述（可选）</label>
            <input id="pr-description" data-testid="project-description" value={description} onChange={(e) => setDescription(e.target.value)} maxLength={2000} />
            <span className="field-hint">项目用途说明，展示于列表；可留空</span>
            {formError ? (
              <p role="alert" className="form-error">
                {formError}
              </p>
            ) : null}
            <div className="form-actions">
              <button type="button" onClick={() => setFormOpen(false)}>
                <Icon name="x" />
                取消
              </button>
              <button type="submit" data-testid="project-create-submit">
                {editing ? <Icon name="check" /> : <Icon name="plus" />}
                {editing ? '保存' : '创建'}
              </button>
            </div>
          </form>
        </Modal>
      ) : null}

      {/* T-117 首次进入无缓存：骨架屏占位（二次进入缓存命中直接渲染表格） */}
      {projectsRaw === null ? <Skeleton testId="projects-skeleton" rows={5} /> : (
        <table className="projects-list">
          <thead>
            <tr>
              <th>名称</th>
              <th>仓库路径</th>
              <th>基线分支</th>
              <th>描述</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {projects.map((p) => (
              <tr key={p.id} data-testid={`project-row-${p.id}`}>
                <td data-label="名称">
                  <span className="entity-cell">
                    <EntityAvatar name={p.name} color={p.color} testId={`project-avatar-${p.id}`} />
                    {p.name}
                  </span>
                </td>
                <td data-label="仓库路径">
                  {p.repo_path ? <code>{p.repo_path}</code> : <span className="field-hint">回退未配置</span>}
                </td>
                <td data-label="基线分支">{p.base_branch}</td>
                <td data-label="描述">{p.description ?? ''}</td>
                <td>
                  <button type="button" data-testid={`project-edit-${p.id}`} onClick={() => openEdit(p)}>
                    <Icon name="square-pen" />
                    编辑
                  </button>{' '}
                  <button type="button" data-testid={`project-delete-${p.id}`} onClick={() => setDeleteTarget(p)}>
                    <Icon name="trash-2" />
                    删除
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {deleteTarget ? (
        <Modal testId="project-delete-confirm" title={`删除项目「${deleteTarget.name}」`} onClose={() => setDeleteTarget(null)}>
          <p>被 Agent/任务/调度引用的项目将被拒绝删除（409）。确认删除？</p>
          <div className="form-actions">
            <button type="button" onClick={() => setDeleteTarget(null)}>
              <Icon name="x" />
              取消
            </button>
            <button type="button" data-testid="project-delete-confirm-yes" onClick={() => void confirmDelete()}>
              <Icon name="trash-2" />
              确认删除
            </button>
          </div>
        </Modal>
      ) : null}
      </div>
    </div>
  );
}