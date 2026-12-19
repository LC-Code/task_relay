import { useCallback, useEffect, useState, type FormEvent, type ReactElement } from 'react';
import { ApiError } from '../api/client';
import { useAuth } from '../state/auth';
import type { Project } from '../api/types';

/**
 * 项目管理：创建 + 列表。
 * 契约偏差：后端 Phase 3 未提供 PUT/DELETE /api/projects（见交付报告），故无编辑/删除入口。
 */
export function ProjectsPage(): ReactElement {
  const { client } = useAuth();
  const [projects, setProjects] = useState<Project[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [repoPath, setRepoPath] = useState('');
  const [baseBranch, setBaseBranch] = useState('');
  const [color, setColor] = useState('');
  const [description, setDescription] = useState('');
  const [formError, setFormError] = useState<string | null>(null);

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

  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    setFormError(null);
    if (!name.trim() || !repoPath.trim() || !baseBranch.trim()) {
      setFormError('名称/仓库路径/基线分支为必填');
      return;
    }
    try {
      await client.createProject({
        name: name.trim(),
        repo_path: repoPath.trim(),
        base_branch: baseBranch.trim(),
        color: color.trim() || undefined,
        description: description.trim() || undefined,
      });
      setName('');
      setRepoPath('');
      setBaseBranch('');
      setColor('');
      setDescription('');
      load();
    } catch (err) {
      setFormError(err instanceof ApiError ? err.code : 'create_failed');
    }
  };

  return (
    <div className="projects-page" data-testid="projects-page">
      <h1>项目</h1>
      {error ? (
        <p role="alert" className="form-error">
          加载失败：{error}
        </p>
      ) : null}

      <form className="project-form" onSubmit={(e) => void submit(e)} noValidate>
        <h2>创建项目</h2>
        <label htmlFor="pr-name">名称</label>
        <input id="pr-name" data-testid="project-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={200} />
        <label htmlFor="pr-repo">仓库路径</label>
        <input id="pr-repo" data-testid="project-repo-path" value={repoPath} onChange={(e) => setRepoPath(e.target.value)} maxLength={4096} />
        <label htmlFor="pr-branch">基线分支</label>
        <input id="pr-branch" data-testid="project-base-branch" value={baseBranch} onChange={(e) => setBaseBranch(e.target.value)} maxLength={200} />
        <label htmlFor="pr-color">颜色（可选）</label>
        <input id="pr-color" data-testid="project-color" value={color} onChange={(e) => setColor(e.target.value)} maxLength={20} placeholder="#64748B" />
        <label htmlFor="pr-description">描述（可选）</label>
        <input id="pr-description" data-testid="project-description" value={description} onChange={(e) => setDescription(e.target.value)} maxLength={2000} />
        {formError ? (
          <p role="alert" className="form-error">
            {formError}
          </p>
        ) : null}
        <button type="submit" data-testid="project-create-submit">
          创建
        </button>
      </form>

      <table className="projects-list">
        <thead>
          <tr>
            <th>名称</th>
            <th>仓库路径</th>
            <th>基线分支</th>
            <th>描述</th>
          </tr>
        </thead>
        <tbody>
          {projects.map((p) => (
            <tr key={p.id} data-testid={`project-row-${p.id}`}>
              <td>
                <span className="color-dot" style={{ background: p.color }} aria-hidden />
                {p.name}
              </td>
              <td>
                <code>{p.repo_path}</code>
              </td>
              <td>{p.base_branch}</td>
              <td>{p.description ?? ''}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="hint">后端暂未提供项目更新/删除接口（Phase 3 契约），如需编辑请联系管理员。</p>
    </div>
  );
}