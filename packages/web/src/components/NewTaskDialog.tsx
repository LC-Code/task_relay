import { useEffect, useRef, useState, type ClipboardEvent, type FormEvent, type ReactElement } from 'react';
import { Icon } from './Icon';
import { PRIORITIES, type Priority } from '@taskrelay/shared';
import { ApiClient, ApiError, getDefaultClient } from '../api/client';
import { PRIORITY_LABELS } from '../constants';
import type { Project } from '../api/types';
import { Modal } from './Modal';

export interface NewTaskDialogProps {
  projects: Project[];
  onClose: () => void;
  onCreated: (publicId: string) => void;
  /** 测试注入；缺省模块单例 */
  client?: ApiClient;
  /** 接续模式：项目锁定源项目 + 接续引用锁定源编号 + 描述预填源任务上下文；提交仍走 createTask(followup_of) */
  followupSource?: FollowupSourceInfo;
  /** 项目选择器预填（侧栏项目过滤下默认建到选中项目） */
  defaultProjectId?: number;
}

/** 接续源任务（详情页「接续任务」入口传入） */
export interface FollowupSourceInfo {
  /** 源任务编号（public_id） */
  publicId: string;
  /** 源任务标题 */
  title: string;
  /** 源任务描述（工作内容） */
  description: string | null;
  /** 源项目 id：接续任务与源任务同项目（表单项目锁定） */
  projectId: number;
}

/** 接续模式描述预填：源任务标号 + 任务标题 + 工作内容（源描述；源无描述时省略工作内容块）
 *  + 末尾【本次要做】标签（与 assign prompt 正文块同词；光标定位于标签后，可直接键入接续描述） */
export function buildFollowupDescription(source: FollowupSourceInfo): string {
  const lines = [`【源任务】${source.publicId}`, `【任务标题】${source.title}`];
  const body = source.description?.trim();
  if (body) lines.push('【工作内容】', body);
  lines.push('', '【本次要做】');
  return lines.join('\n');
}

/** 对话框内已预上传的图片（previewUrl 为本地 object URL，可能为空——环境不支持预览时回落文件名） */
interface DialogImage {
  id: number;
  filename: string;
  previewUrl: string;
}

/**
 * 新建任务对话框：字段与 CreateTaskRequestSchema 对齐（.strict() → 只发非空键）。
 * 图片：Ctrl+V 粘贴 / 文件选择 → POST /api/uploads 预上传 → 建任务时 image_ids 转写为附件。
 * 优先级：分段按钮行（替代下拉）；timeout/预算不进表单（Agent 机器级配置缺省兜底）。
 * 接续模式（followupSource）：复用同一表单——项目锁定源项目、接续引用锁定源编号、
 * 描述预填源任务标号/标题/工作内容 + 末尾【本次要做】标签（buildFollowupDescription），
 * 打开即聚焦描述框且光标在标签后——可直接键入接续描述；提交仍走 createTask(followup_of)。
 */
export function NewTaskDialog({ projects, onClose, onCreated, client, followupSource, defaultProjectId }: NewTaskDialogProps): ReactElement {
  const api = client ?? getDefaultClient();
  const isFollowup = followupSource !== undefined;
  const [projectId, setProjectId] = useState(
    followupSource ? String(followupSource.projectId) : defaultProjectId !== undefined ? String(defaultProjectId) : '',
  );
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState(followupSource ? buildFollowupDescription(followupSource) : '');
  const [priority, setPriority] = useState('');
  const [autoCommit, setAutoCommit] = useState(false);
  const [followupOf, setFollowupOf] = useState(followupSource?.publicId ?? '');
  const [images, setImages] = useState<DialogImage[]>([]);
  const [uploading, setUploading] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [serverError, setServerError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const descriptionRef = useRef<HTMLTextAreaElement>(null);
  const imagesRef = useRef<DialogImage[]>([]);
  imagesRef.current = images;

  // 接续模式：打开即聚焦描述框、光标置于末尾（【本次要做】标签后）——可直接键入接续描述。
  // 同时滚到文本框底部：程序化 setSelectionRange 不会触发浏览器自动滚动，不显式 scrollTop
  // 则打开瞬间视图停在预填开头、标签不可见。
  // 有意空依赖（仅挂载时定位一次）：TaskDetailPage 收到 WS 推送重渲染会重建 followupSource 对象，
  // 若依赖该对象会把光标反复拉回末尾、打断用户输入。
  useEffect(() => {
    if (followupSource === undefined) return;
    const el = descriptionRef.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
    el.scrollTop = el.scrollHeight;
  }, []);

  // 卸载时回收全部 object URL（removeImage 单独回收）
  useEffect(
    () => () => {
      for (const im of imagesRef.current) {
        if (im.previewUrl) URL.revokeObjectURL(im.previewUrl);
      }
    },
    [],
  );

  /** 预上传图片：类型客户端粗筛（Hub 魔数为准）；同内容幂等（Hub 去重返回同 id）→ 前端按 id 防重 */
  const uploadFiles = async (files: File[]): Promise<void> => {
    setServerError(null);
    setUploading(true);
    try {
      for (const f of files) {
        if (!f.type.startsWith('image/')) {
          setFormError('仅支持图片文件（png/jpeg/webp/gif）');
          continue;
        }
        try {
          const up = await api.uploadImage(f, f.name || 'image.png');
          let previewUrl = '';
          try {
            if (typeof URL.createObjectURL === 'function') previewUrl = URL.createObjectURL(f);
          } catch {
            /* jsdom 等环境不支持 object URL → 无预览回落文件名 */
          }
          setImages((prev) => (prev.some((im) => im.id === up.id) ? prev : [...prev, { id: up.id, filename: up.filename, previewUrl }]));
        } catch (err) {
          setServerError(err instanceof ApiError ? err.code : 'upload_failed');
        }
      }
    } finally {
      setUploading(false);
    }
  };

  /** Ctrl+V 粘贴截图：clipboardData 中图片文件 → 预上传（文本粘贴不受影响，事件自然落到焦点控件） */
  const onPaste = (e: ClipboardEvent<HTMLFormElement>): void => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const files: File[] = [];
    for (const item of Array.from(items)) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length === 0) return;
    e.preventDefault();
    void uploadFiles(files);
  };

  const removeImage = (index: number): void => {
    setImages((prev) => {
      const target = prev[index];
      if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl);
      return prev.filter((_, i) => i !== index);
    });
  };

  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    setFormError(null);
    setServerError(null);
    const trimmedTitle = title.trim();
    if (!projectId) {
      setFormError('请选择项目');
      return;
    }
    if (!trimmedTitle) {
      setFormError('标题不能为空');
      return;
    }
    if (uploading) {
      setFormError('图片上传中，请稍候…');
      return;
    }
    setBusy(true);
    try {
      const task = await api.createTask({
        project_id: Number(projectId),
        title: trimmedTitle,
        description: description.trim() || undefined,
        priority: (priority || undefined) as Priority | undefined,
        auto_commit_push: autoCommit,
        followup_of: followupOf.trim() || undefined,
        image_ids: images.length > 0 ? images.map((im) => im.id) : undefined,
      });
      onCreated(task.public_id);
    } catch (err) {
      setServerError(err instanceof ApiError ? err.code : 'create_failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal testId={isFollowup ? 'followup-dialog' : 'new-task-dialog'} title={isFollowup ? '接续任务' : '新建任务'} onClose={onClose}>
      <form onSubmit={(e) => void submit(e)} onPaste={onPaste} className="task-form" data-testid="task-form" noValidate>
        <label htmlFor="nt-project">项目</label>
        <select
          id="nt-project"
          data-testid="task-project"
          value={projectId}
          disabled={isFollowup}
          onChange={(e) => setProjectId(e.target.value)}
        >
          <option value="">选择项目…</option>
          {projects.map((p) => (
            <option key={p.id} value={String(p.id)}>
              {p.name}
            </option>
          ))}
        </select>
        <span className="field-hint">任务归属的项目：任务将在该项目的仓库目录内执行，看板按项目分组展示</span>

        <label htmlFor="nt-title">标题</label>
        <input id="nt-title" data-testid="task-title" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={500} />
        <span className="field-hint">一句话说明任务内容，展示于看板便签与通知列表</span>

        <label htmlFor="nt-description">描述</label>
        <textarea
          id="nt-description"
          ref={descriptionRef}
          data-testid="task-description"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          rows={4}
          placeholder="支持 Ctrl+V 粘贴截图"
        />
        <span className="field-hint">Agent 要执行的具体工作内容，描述越明确执行越准确；支持 Ctrl+V 粘贴参考截图</span>

        <span className="field-label" id="nt-priority-label">
          优先级
        </span>
        <div className="seg-group" role="radiogroup" aria-labelledby="nt-priority-label" data-testid="task-priority">
          <button type="button" role="radio" aria-checked={priority === ''} data-testid="task-priority-default" onClick={() => setPriority('')}>
            默认
          </button>
          {PRIORITIES.map((p) => (
            <button key={p} type="button" role="radio" aria-checked={priority === p} data-testid={`task-priority-${p}`} onClick={() => setPriority(p)}>
              {PRIORITY_LABELS[p]}
            </button>
          ))}
        </div>
        <span className="field-hint">任务紧急程度，影响处理顺序与便签标记；不选默认按「中」处理</span>

        <span className="field-label">图片附件</span>
        <span className="field-hint">随任务上传的参考图（截图/设计稿等），Agent 执行时可查看；支持 png/jpeg/webp/gif</span>
        <div className="img-upload-row">
          <button type="button" data-testid="task-image-pick" disabled={uploading} onClick={() => fileInputRef.current?.click()}>
            <Icon name="image-plus" />
            {uploading ? '上传中…' : '上传图片'}
          </button>
          <span className="hint">或直接 Ctrl+V 粘贴截图</span>
          <input
            ref={fileInputRef}
            data-testid="task-image-input"
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            multiple
            hidden
            onChange={(e) => {
              const files = Array.from(e.target.files ?? []);
              e.target.value = '';
              if (files.length > 0) void uploadFiles(files);
            }}
          />
        </div>
        {images.length > 0 ? (
          <div className="img-strip" data-testid="task-image-strip">
            {images.map((im, idx) => (
              <span className="img-item" key={`${im.id}-${idx}`} data-testid="task-image-item">
                {im.previewUrl ? <img src={im.previewUrl} alt={im.filename} /> : <span className="img-fallback">{im.filename}</span>}
                <button type="button" aria-label={`移除 ${im.filename}`} data-testid="task-image-remove" onClick={() => removeImage(idx)}>
                  <Icon name="x" />
                </button>
              </span>
            ))}
          </div>
        ) : null}

        <label className="check-label" htmlFor="nt-autocommit">
          <input id="nt-autocommit" data-testid="task-autocommit" type="checkbox" checked={autoCommit} onChange={(e) => setAutoCommit(e.target.checked)} />
          自动提交推送
        </label>
        <span className="field-hint">勾选后 Agent 执行完成自动提交并推送代码变更；不勾选则仅回传 diff 不入库</span>

        <label htmlFor="nt-followup">{isFollowup ? '接续来源' : '参考接续任务'}</label>
        <input
          id="nt-followup"
          data-testid="task-followup"
          value={followupOf}
          disabled={isFollowup}
          onChange={(e) => setFollowupOf(e.target.value)}
          placeholder="来源任务编号，如 T-5"
        />
        <span className="field-hint">填写已有任务编号（如 T-5）建立接续关系：新任务将继承来源任务的上下文继续工作</span>

        {formError ? (
          <p role="alert" className="form-error">
            {formError}
          </p>
        ) : null}
        {serverError ? <p className="form-error server-error">{serverError}</p> : null}

        <div className="form-actions">
          <button type="button" onClick={onClose}>
            <Icon name="x" />
            取消
          </button>
          <button type="submit" data-testid="task-create-submit" disabled={busy}>
            {isFollowup ? <Icon name="git-branch" /> : <Icon name="plus" />}
            {isFollowup ? '创建接续' : '创建'}
          </button>
        </div>
      </form>
    </Modal>
  );
}