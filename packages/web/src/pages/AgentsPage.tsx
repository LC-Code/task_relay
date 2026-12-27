import { Fragment, useCallback, useEffect, useState, type FormEvent, type ReactElement } from 'react';
import { Icon } from '../components/Icon';
import { EntityAvatar } from '../components/EntityAvatar';
import { BackButton } from '../components/mobile/BackButton';
import { useIsMobile } from '../hooks/useIsMobile';
import { ApiError } from '../api/client';
import { cacheKeys } from '../cache/keys';
import { formatDateTime } from '../format';
import { useAuth } from '../state/auth';
import { useCachedState } from '../hooks/useCachedState';
import { useWsStore } from '../ws/context';
import type { UserPushFrame } from '../api/types';
import { Modal } from '../components/Modal';
import { Select } from '../components/Select';
import { Skeleton } from '../components/Skeleton';
import { TokenReveal } from '../components/TokenReveal';
import { AgentConnectModal } from '../components/AgentConnectModal';
import { AgentEditModal } from '../components/AgentEditModal';
import { AgentForceUpgradeModal } from '../components/AgentForceUpgradeModal';
import { AgentUpgradeModal } from '../components/AgentUpgradeModal';
import { PROMPT_TEMPLATE } from '../connectPrompt';
import { useCopyFeedback } from '../clipboard';
import type { Agent, Project } from '../api/types';

/** 推送进行中状态（§6 状态机；派发排除同集合）——强制升级按钮与轮询判定源 */
const UPGRADE_INFLIGHT = new Set(['pushed', 'accepted', 'draining']);

/**
 * 升级状态徽章（docs/agent-upgrade.md §4 + §6 二期推送状态机）：
 * 推送状态优先：pushed → 已下发；accepted/done → 升级中；draining → 等待任务完成（tooltip 等待清单）；
 * failed → 升级失败（tooltip stage/error）。无推送状态时按版本比对：
 * latest → 最新；behind + 在线 → 落后待升级；behind + 离线 → 需手动升级（离线收不到任何下发，只能手动）。
 * ahead（本地开发版）/ unknown（从未连接/基线缺失）不点亮。
 */
function UpgradeBadge({ agent }: { agent: Agent }): ReactElement | null {
  const testId = `agent-upgrade-badge-${agent.id}`;
  const state = agent.upgrade_state ?? null;
  if (state === 'pushed') {
    return (
      <span className="status-badge upgrade-pushed" data-testid={testId} title="升级指令已下发，等待 Agent 受理">
        已下发
      </span>
    );
  }
  if (state === 'accepted' || state === 'done') {
    return (
      <span className="status-badge upgrade-accepted" data-testid={testId} title={state === 'done' ? '升级完成，等待重启重连' : '已受理，drain 后即将升级'}>
        升级中
      </span>
    );
  }
  if (state === 'draining') {
    const info = agent.upgrade_info;
    const waiting = info?.running && info.running.length > 0 ? `等待任务完成：${info.running.join('、')}` : '等待在跑任务完成';
    const chat = info?.chat ? `、聊天 ${info.chat} 轮` : '';
    return (
      <span className="status-badge upgrade-draining" data-testid={testId} title={`${waiting}${chat}（升级绝不打断在跑工作）`}>
        等待任务完成
      </span>
    );
  }
  if (state === 'failed') {
    const info = agent.upgrade_info;
    return (
      <span
        className="status-badge upgrade-failed"
        data-testid={testId}
        title={info?.stage ? `升级失败[${info.stage}]：${info.error ?? ''}（旧代码继续运行；重跑手动升级命令或修复后重连自动重推）` : '升级失败（旧代码继续运行）'}
      >
        升级失败
      </span>
    );
  }
  if (agent.upgrade_status === 'behind') {
    const manual = agent.status !== 'online';
    return (
      <span
        className={`status-badge ${manual ? 'upgrade-manual' : 'upgrade-behind'}`}
        data-testid={testId}
      >
        {manual ? '需手动升级' : '落后待升级'}
      </span>
    );
  }
  if (agent.upgrade_status === 'latest') {
    return (
      <span className="status-badge upgrade-latest" data-testid={testId}>
        最新
      </span>
    );
  }
  return null;
}

/** T-136 机器归组：location = agent hello 上报的 hostname（hub gateway 落库；未连接/未上报为空） */
const UNKNOWN_MACHINE = '未知机器';

interface AgentMachineGroup {
  /** 归组键（location 原值；空 = 未知机器组） */
  key: string;
  title: string;
  agents: Agent[];
}

/** 按 hostname 归组（稳定分区：组按首现顺序、组内 agent 保持列表序） */
function groupAgentsByMachine(agents: Agent[]): AgentMachineGroup[] {
  const groups: AgentMachineGroup[] = [];
  const byKey = new Map<string, AgentMachineGroup>();
  for (const a of agents) {
    const key = a.location?.trim() || '';
    let g = byKey.get(key);
    if (!g) {
      g = { key, title: key || UNKNOWN_MACHINE, agents: [] };
      byKey.set(key, g);
      groups.push(g);
    }
    g.agents.push(a);
  }
  return groups;
}

/**
 * T-136 运行形态徽章：caps 含 managed = 机器级 taskrelay-manager 拉起的 worker（进程环境
 * TASKRELAY_MANAGER=1 时 hello 声明）；无标记（独立 daemon / T-131 前旧 agent）缺省显示
 * 「独立运行」——Manager 是 T-131 后才有的形态，不设「未知」态。
 */
function FormBadge({ agent }: { agent: Agent }): ReactElement {
  const managed = agent.caps?.includes('managed') === true;
  return (
    <span
      className={`status-badge agent-form-${managed ? 'managed' : 'standalone'}`}
      data-testid={`agent-form-badge-${agent.id}`}
      title={managed ? '由机器级 taskrelay-manager 拉起的 worker（TASKRELAY_MANAGER=1）' : '独立常驻 daemon（未上报 Manager 托管标记）'}
    >
      {managed ? 'Manager 托管' : '独立运行'}
    </span>
  );
}

/** 接入指导 Linux 列安装命令（跨平台 node 安装器；占位符需手填，按 agent 自动组装请用行内「接入」弹窗）。端口 = all-in-one 缺省 8082 */
const GUIDE_COMMAND = [
  'curl -fsSL -H "Authorization: Bearer <Agent Key>" http://<hub-host>:8082/install.mjs -o /tmp/agent-install.mjs',
  'sudo node /tmp/agent-install.mjs --src http://<hub-host>:8082 \\',
  '    --hub ws://<hub-host>:8082 --token <Agent Key> --project-id 1 --workdir /home/u/proj',
].join('\n');

/** macOS 列命令：用户级安装，无需 sudo（sudo 会把配置落进 root 家目录） */
const MAC_GUIDE_COMMAND = GUIDE_COMMAND.replace('sudo node', 'node');

/** Windows 列命令：curl.exe + node（任务计划程序自启；推荐 WSL2 走 Linux 流程） */
const WIN_GUIDE_COMMAND = [
  'curl.exe -fsSL -H "Authorization: Bearer <Agent Key>" http://<hub-host>:8082/install.mjs -o %TEMP%\\agent-install.mjs',
  'node %TEMP%\\agent-install.mjs --src http://<hub-host>:8082 \\',
  '    --hub ws://<hub-host>:8082 --token <Agent Key> --project-id 1 --workdir C:\\proj',
].join('\n');

/** 机器级 Manager 安装命令（T-131/T-134；Linux only；tarball 端点需鉴权 → 先带 Bearer 落本地再 file:// 喂安装器） */
const MANAGER_GUIDE_COMMAND = [
  'curl -fsSL -H "Authorization: Bearer <Agent Key>" http://<hub-host>:8082/install/manager-install.sh -o /tmp/manager-install.sh',
  'curl -fsSL -H "Authorization: Bearer <Agent Key>" http://<hub-host>:8082/install/agent-src.tgz -o /tmp/agent-src.tgz',
  'bash /tmp/manager-install.sh --hub ws://<hub-host>:8082 \\',
  '    --keys "label1=tr_xxx" --workdirs "label1=/home/u/proj" \\',
  '    --src file:///tmp/agent-src.tgz',
].join('\n');

/**
 * Agent 管理：创建表单弹窗化（一次性 token 展示，不持久化）+ 列表（掩码/在线/last_seen/done_count）
 * + 重置 Key（确认弹窗，旧 Key 立即失效）+ 删除（确认提示 running/waiting_confirm/assigned → interrupted）
 * + 列表下方接入指导。
 */
export function AgentsPage(): ReactElement {
  const { client } = useAuth();
  const isMobile = useIsMobile();
  // T-117 查询缓存（共享键）：二次进入命中即渲染旧列表，load() 后台静默重取；首访骨架屏
  const [projectsRaw, setProjects] = useCachedState<Project[] | null>(cacheKeys.projects, null);
  const projects = projectsRaw ?? [];
  const [agentsRaw, setAgents] = useCachedState<Agent[] | null>(cacheKeys.agents, null);
  const agents = agentsRaw ?? [];
  const [error, setError] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState('');
  const [projectId, setProjectId] = useState('');
  const [description, setDescription] = useState('');
  const [location, setLocation] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [createdToken, setCreatedToken] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Agent | null>(null);
  const [resetTarget, setResetTarget] = useState<Agent | null>(null);
  const [connectTarget, setConnectTarget] = useState<Agent | null>(null);
  const [editTarget, setEditTarget] = useState<Agent | null>(null);
  const [upgradeTarget, setUpgradeTarget] = useState<Agent | null>(null);
  const [forceTarget, setForceTarget] = useState<Agent | null>(null);
  // T-113 清除缓存结果提示（成功=释放字节数；失败=错误码），与加载失败横幅分离
  const [cacheNotice, setCacheNotice] = useState<{ text: string; kind: 'ok' | 'err' } | null>(null);
  const [lastRevealed, setLastRevealed] = useState<{ id: number; token: string } | null>(null);
  const { state: guideCopyState, run: runGuideCopy } = useCopyFeedback();
  const { state: macCopyState, run: runMacCopy } = useCopyFeedback();
  const { state: managerCopyState, run: runManagerCopy } = useCopyFeedback();
  const [guideOs, setGuideOs] = useState<'linux' | 'mac' | 'windows'>('linux');
  const selectedProject = projects.find((p) => String(p.id) === projectId);

  const store = useWsStore();

  const load = useCallback(() => {
    Promise.all([client.listProjects(), client.listAgents()])
      .then(([p, a]) => {
        setProjects(p);
        setAgents(a);
        setError(null);
      })
      .catch((err: unknown) => setError(err instanceof ApiError ? err.code : 'load_failed'));
  }, [client]);

  useEffect(() => {
    load();
  }, [load]);

  // 在线状态实时推送（agent.status 帧）+ 重连全量校准，免手动刷新；
  // 上线帧同时触发列表重取——agent 升级重连后 hello 已落库新版本，徽章/版本列随之校准
  useEffect(() => {
    if (!store) return;
    const offFrame = store.onFrame((frame) => {
      const f = frame as UserPushFrame;
      if (f.type !== 'agent.status') return;
      setAgents((prev) =>
        prev?.map((a) =>
          String(a.id) === String(f.agent_id) ? { ...a, status: f.status, last_seen_at: f.last_seen_at ?? a.last_seen_at } : a,
        ) ?? prev,
      );
      if (f.status === 'online') load();
    });
    const offReconnect = store.onReconnect(load);
    return () => {
      offFrame();
      offReconnect();
    };
  }, [store, load]);

  // 升级推送进行中（pushed/accepted/draining/done）→ 5s 轮询 agents（USER_PUSH 钉死 7 帧不新增，
  // 推送帧驱动不了徽章迁移；聊天模块 REST 轮询先例同构）。全部落定后自动停轮询。
  const upgradeActive = agents.some((a) => a.upgrade_state === 'pushed' || a.upgrade_state === 'accepted' || a.upgrade_state === 'draining' || a.upgrade_state === 'done');
  useEffect(() => {
    if (!upgradeActive) return;
    const timer = setInterval(() => {
      client.listAgents().then(setAgents).catch(() => undefined);
    }, 5000);
    return () => clearInterval(timer);
  }, [upgradeActive, client]);

  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    setFormError(null);
    if (!name.trim()) {
      setFormError('请填写 Agent 名称');
      return;
    }
    if (!projectId) {
      setFormError('请选择项目');
      return;
    }
    try {
      const res = await client.createAgent({
        name: name.trim(),
        project_id: Number(projectId),
        description: description.trim() || undefined,
        location: location.trim() || undefined,
      });
      // token 仅存内存：刷新/关闭后不可再得（Hub 不存可逆副本）
      setCreatedToken(res.token);
      setLastRevealed({ id: res.agent.id, token: res.token });
      setCreateOpen(false);
      setName('');
      setDescription('');
      setLocation('');
      load();
    } catch (err) {
      setFormError(err instanceof ApiError ? err.code : 'create_failed');
    }
  };

  const confirmReset = async (): Promise<void> => {
    if (!resetTarget) return;
    try {
      const res = await client.resetAgentKey(resetTarget.id);
      setLastRevealed({ id: resetTarget.id, token: res.token });
      setResetTarget(null);
      setCreatedToken(res.token);
      load();
    } catch (err) {
      setResetTarget(null);
      setError(err instanceof ApiError ? err.code : 'reset_failed');
    }
  };

  // T-113 清除附件缓存：hub 下发 cache_clear 帧等 agent ack 收敛（秒级），结果横幅提示
  const clearAgentCache = async (agent: Agent): Promise<void> => {
    setCacheNotice(null);
    try {
      const res = await client.clearCache(agent.id);
      const mb = (res.freed_bytes / (1024 * 1024)).toFixed(1);
      setCacheNotice({ text: `已清除 ${agent.name} 附件缓存（释放 ${mb} MB；后续执行按需重新拉取）`, kind: 'ok' });
    } catch (err) {
      setCacheNotice({ text: `清除缓存失败：${err instanceof ApiError ? err.code : 'clear_cache_failed'}`, kind: 'err' });
    }
  };

  const confirmDelete = async (): Promise<void> => {
    if (!deleteTarget) return;
    try {
      await client.deleteAgent(deleteTarget.id);
      setDeleteTarget(null);
      load();
    } catch (err) {
      setDeleteTarget(null);
      setError(err instanceof ApiError ? err.code : 'delete_failed');
    }
  };

  return (
    <div className="agents-page page" data-testid="agents-page">
      <div className="board-header">
      {isMobile ? <BackButton fallback="#/more" /> : null}
        <h1>Agents</h1>
        <button type="button" data-testid="agent-create-open" onClick={() => setCreateOpen(true)}>
          <Icon name="plus" />
          创建 Agent
        </button>
        {/* 页面级模块说明（T-40）：Agent 语义 + 列表关键列读法；T-123 收进标题栏横条固定不随内容滚走 */}
        <p className="page-desc" data-testid="agents-page-desc">
          Agent = 目标机上的常驻执行进程（无头运行 Claude Code）。创建后按下方接入指导安装到目标机，状态变「在线」即可派发任务；
          Key 掩码为凭证掩码（明文仅创建/重置时展示一次），完成数为累计成功执行的任务数。
          版本列 = Agent 上报的自身版本（x.y.z+构建SHA）与徽章：「最新」= 与 Hub 基线一致；「落后待升级」/「需手动升级」= 版本落后，
          行内「升级」按钮可复制幂等升级命令到目标机执行（配置保留、旧代码可回滚、服务自动重启）。
          新版 Agent 落后时自动推送升级（悬停徽章看进度：已下发 → 等待任务完成 → 升级中；drain 门禁绝不打断在跑工作），
          等待过久可用「强制升级」中断并回滚在跑任务后升级；「升级失败」悬停看阶段与原因。
        </p>
      </div>
      <div className="page-body">

      {error ? (
        <p role="alert" className="form-error">
          加载失败：{error}
        </p>
      ) : null}

      {cacheNotice ? (
        <p role="status" className={cacheNotice.kind === 'err' ? 'form-error' : 'hint'} data-testid="cache-clear-notice">
          {cacheNotice.text}
        </p>
      ) : null}

      {createdToken ? <TokenReveal token={createdToken} onDismiss={() => setCreatedToken(null)} /> : null}

      {createOpen ? (
        <Modal testId="agent-create-modal" title="创建 Agent" onClose={() => setCreateOpen(false)}>
          <form onSubmit={(e) => void submit(e)} noValidate>
            <label htmlFor="ag-name">名称</label>
            <input id="ag-name" data-testid="agent-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={200} />
            <span className="field-hint">Agent 展示名称，用于区分多台执行机器</span>
            <label htmlFor="ag-project">项目</label>
            <Select
              selectId="ag-project"
              testId="agent-project"
              value={projectId}
              placeholder="选择项目…"
              options={projects.map((p) => ({ value: String(p.id), label: p.name }))}
              onChange={setProjectId}
            />
            <span className="field-hint">Agent 所属项目：任务按项目匹配派发给它</span>
            {selectedProject ? (
              <p className="hint" data-testid="agent-project-path">
                项目目录：{selectedProject.repo_path}
              </p>
            ) : null}
            <label htmlFor="ag-description">描述（可选）</label>
            <input id="ag-description" value={description} onChange={(e) => setDescription(e.target.value)} maxLength={2000} />
            <span className="field-hint">机器用途或环境备注，便于团队识别；可留空</span>
            <label htmlFor="ag-location">位置（可选）</label>
            <input id="ag-location" value={location} onChange={(e) => setLocation(e.target.value)} maxLength={100} />
            <span className="field-hint">机器所在物理位置（如「工位 A」）；可留空</span>
            {formError ? (
              <p role="alert" className="form-error">
                {formError}
              </p>
            ) : null}
            <div className="form-actions">
              <button type="button" onClick={() => setCreateOpen(false)}>
                <Icon name="x" />
                取消
              </button>
              <button type="submit" data-testid="agent-create-submit">
                <Icon name="plus" />
                创建
              </button>
            </div>
          </form>
        </Modal>
      ) : null}

      {/* T-117 首次进入无缓存：骨架屏占位（二次进入缓存命中直接渲染表格） */}
      {agentsRaw === null ? <Skeleton testId="agents-skeleton" rows={5} /> : (
        <table className="agents-list" data-testid="agents-list">
          <thead>
            <tr>
              <th>名称</th>
              <th>Key 掩码</th>
              <th>状态</th>
              <th>版本</th>
              <th>最近在线</th>
              <th>完成数</th>
              <th>项目</th>
              <th>本地路径</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {/* T-136 机器归组：同 hostname 的 agent 聚在一组（组头行 = 机器名 + Agent 数），组内行带运行形态徽章 */}
            {groupAgentsByMachine(agents).map((g) => (
              <Fragment key={g.key || '__unknown__'}>
                <tr className="agent-group-row" data-testid={`agent-group-${g.key || 'unknown'}`}>
                  <td colSpan={9}>
                    {g.title}（{g.agents.length} 个 Agent）
                  </td>
                </tr>
                {g.agents.map((a) => (
                  <tr key={a.id} data-testid={`agent-row-${a.id}`}>
                    <td data-label="名称">
                      <span className="entity-cell">
                        <EntityAvatar name={a.name} testId={`agent-avatar-${a.id}`} />
                        {a.name} <FormBadge agent={a} />
                      </span>
                    </td>
                    <td data-label="Key 掩码">
                      <code>{a.key_mask}</code>{' '}
                      <button type="button" data-testid={`agent-reset-${a.id}`} onClick={() => setResetTarget(a)}>
                        <Icon name="key-round" />
                        重置
                      </button>
                    </td>
                    <td data-label="状态">{a.status === 'online' ? '在线' : '离线'}</td>
                    <td data-label="版本">
                      <code data-testid={`agent-version-${a.id}`}>{a.version ?? '—'}</code> <UpgradeBadge agent={a} />
                    </td>
                    <td data-label="最近在线">{formatDateTime(a.last_seen_at)}</td>
                    <td data-label="完成数">{a.done_count}</td>
                    <td data-label="项目">{projects.find((p) => p.id === a.project_id)?.name ?? `project#${a.project_id}`}</td>
                    <td data-label="本地路径">
                      <RepoPathCell agent={a} project={projects.find((p) => p.id === a.project_id)} />
                    </td>
                    <td>
                      <button type="button" data-testid={`agent-edit-${a.id}`} onClick={() => setEditTarget(a)}>
                        <Icon name="square-pen" />
                        编辑
                      </button>{' '}
                      <button type="button" data-testid={`agent-connect-${a.id}`} onClick={() => setConnectTarget(a)}>
                        <Icon name="plug" />
                        接入
                      </button>{' '}
                      {a.upgrade_status === 'behind' ? (
                        <>
                          <button type="button" data-testid={`agent-upgrade-${a.id}`} onClick={() => setUpgradeTarget(a)}>
                            <Icon name="circle-arrow-up" />
                            升级
                          </button>{' '}
                        </>
                      ) : null}
                      {a.upgrade_status === 'behind' && typeof a.upgrade_state === 'string' && UPGRADE_INFLIGHT.has(a.upgrade_state) ? (
                        /* §8 强制升级：drain 等待过久时人工决断（确认框列出受影响在跑任务；取消+回滚闭环） */
                        <button
                          type="button"
                          data-testid={`agent-force-upgrade-${a.id}`}
                          title="中断在跑工作强制升级（任务取消并回滚更改）"
                          onClick={() => setForceTarget(a)}
                        >
                          <Icon name="circle-arrow-up" />
                          强制升级
                        </button>
                      ) : null}
                      {a.caps?.includes('cache_clear') ? (
                        <>
                          <button
                            type="button"
                            data-testid={`agent-clear-cache-${a.id}`}
                            title="删除该机器上的附件缓存目录（平时按容量 LRU 自动逐出；清除后按需重新拉取）"
                            onClick={() => void clearAgentCache(a)}
                          >
                            <Icon name="eraser" />
                            清除缓存
                          </button>{' '}
                        </>
                      ) : null}
                      <button type="button" data-testid={`agent-delete-${a.id}`} onClick={() => setDeleteTarget(a)}>
                        <Icon name="trash-2" />
                        删除
                      </button>
                    </td>
                  </tr>
                ))}
              </Fragment>
            ))}
          </tbody>
        </table>
      )}

      <section className="agent-onboarding" data-testid="agent-onboarding" aria-label="Agent 接入指导">
        <h2>Agent 接入中继平台</h2>
        <div className="os-tabs" role="tablist" aria-label="目标操作系统">
          <button
            type="button"
            role="tab"
            aria-selected={guideOs === 'linux'}
            data-testid="guide-tab-linux"
            onClick={() => setGuideOs('linux')}
          >
            Linux
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={guideOs === 'mac'}
            data-testid="guide-tab-mac"
            onClick={() => setGuideOs('mac')}
          >
            macOS
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={guideOs === 'windows'}
            data-testid="guide-tab-windows"
            onClick={() => setGuideOs('windows')}
          >
            Windows
          </button>
        </div>
        <p className="hint">
          Agent 自接入（推荐）：列表行「接入」→「复制接入提示词」→ 粘进目标机 Claude Code 会话，Agent 自行下载安装、验证并回报；无需手动拼命令。
        </p>
        <p className="hint">
          说明：安装逻辑三 OS 共用单一代码源（下载/解压/依赖/配置）；仅自启机制按 OS 监督器适配（systemd / launchd /
          任务计划程序），自接入流程中用户无感。执行器为 Claude Code CLI 无头执行（stream-json；executor_backend 配置 cli/sdk，默认 cli）；第三方模型须 Anthropic
          协议兼容网关；自定义监控脚本替代系统自启时安装命令追加 --no-service。
        </p>
        <details className="guide-advanced">
          <summary>高级说明（默认折叠：持久化语义 / 定制执行环境 / 个人能力透传）</summary>
        <p className="hint">
            持久化语义：agent 是独立常驻进程（连接由进程持有，与 Claude 会话/终端无关）——进程存活即在线，关机或进程被终止才下线。
            用户级常驻（tmux/nohup/用户单元）零管理员权限但无开机自启与崩溃自愈；系统服务提供两者；会话级临时=前台运行，会话结束即下线。
          </p>
          <p className="hint">
            定制执行环境：--claude-settings &lt;file&gt; 指定自定义 Claude 配置（如第三方模型/权限规则）——cli 后端经 CLI 原生
            --settings 直传；sdk 后端校验并原子写入自管根 ~/.taskrelay/claude-root/.claude/settings.json（projectConfigRoot
            项目级 source），不修改你的 ~/.claude/settings.json；
            --permission-mode 指定权限模式（bypass / dontAsk / acceptEdits，任务帧可覆盖）；--env-file &lt;file&gt;
            放置认证/环境变量文件（复制写入 ~/.taskrelay/anthropic.env，0600，cli 启动自加载——不依赖监督器 EnvironmentFile，--no-service 亦生效）。
          </p>
          <p className="hint">
            个人能力透传（写 ~/.taskrelay/config.json，0600，cli 后端生效）：claude_cli_path: 自定义 CLI 二进制（缺省 SDK 捆绑
            平台包原生二进制 → PATH claude）；claude_plugins: 本地插件目录（--plugin-dir 逐个透传）；claude_mcp: MCP 服务器配置表
            （落 0600 文件经 --mcp-config 透传）；claude_extra_args: 追加 CLI 参数原样透传；claude_skills: 'all' 或名单
            （cli 后端原生发现 cwd .claude/skills；sdk 后端经 SDK 选项启用）；executor_backend: 'cli'（默认）| 'sdk'。
          </p>
          <div data-testid="guide-os-steps">
          {guideOs === 'linux' ? (
            <ol>
              <li>
                目标机准备：Node ≥ 18.14；配置模型接入（服务进程环境变量）：官方 ANTHROPIC_API_KEY，或第三方网关（Anthropic 协议兼容）
                ANTHROPIC_AUTH_TOKEN + ANTHROPIC_BASE_URL，或 Bedrock/Vertex 官方环境变量（claude login 订阅无人值守不推荐）。
              </li>
              <li>获取 Agent Key：创建/重置时一次性展示明文；属主可在「接入」弹窗自动取回，遗失用列表「重置」轮换。</li>
              <li>
                下发并安装（目标机无需仓库：hub 分发脚本与源码 tarball，用 Agent Key 鉴权）：
                <pre>
                  <code>{GUIDE_COMMAND}</code>
                </pre>
                <div className="form-actions">
                  <button type="button" data-testid="guide-copy" onClick={() => void runGuideCopy(GUIDE_COMMAND)}>
                    {guideCopyState === 'ok' ? '已复制' : guideCopyState === 'fail' ? '复制失败' : '复制命令'}
                  </button>
                </div>
                {guideCopyState === 'fail' ? (
                  <p className="copy-fail-hint">自动复制失败（非 HTTPS/localhost 上下文）：请手动选择命令复制。</p>
                ) : null}
                仓库 checkout 模式同理：sudo bash deploy/agent-install.sh --hub … --token … --project-id … --workdir …。测试期本机部署可用
                ws://&lt;host&gt;:8082（仅 loopback 允许）；生产必须 wss + 备案域名。
                sudo 仅用于安装时刻建专用非 root 用户与系统级自启（agent 进程不以 root 运行）；不愿用 sudo 走用户级分支（手动起/自有
                supervisor），或容器部署（见安全注意事项推荐）。
              </li>
              <li>安装完成后 systemd 守护进程自动 WSS 反向连接 Hub（NAT 友好）；列表「状态」变在线后即可派发任务。</li>
            </ol>
          ) : guideOs === 'mac' ? (
            <ol>
              <li>目标机准备：Node ≥ 18.14；模型接入环境变量同 Linux 栏（官方 Key / 第三方网关 / 云厂商）。</li>
              <li>获取 Agent Key：同 Linux 栏（创建/重置一次性明文；「接入」弹窗自动取回）。</li>
              <li>
                运行安装命令（macOS 用户级安装，<strong>无需 sudo</strong>——sudo 会把配置落进 root 家目录）：当前用户安装、不建专用系统用户，配置落
                ~/.taskrelay/config.json（0600），launchd LaunchAgent 自启。
                <pre>
                  <code>{MAC_GUIDE_COMMAND}</code>
                </pre>
                <div className="form-actions">
                  <button type="button" data-testid="guide-copy-mac" onClick={() => void runMacCopy(MAC_GUIDE_COMMAND)}>
                    {macCopyState === 'ok' ? '已复制' : macCopyState === 'fail' ? '复制失败' : '复制命令'}
                  </button>
                </div>
              </li>
              <li>launchctl 加载 LaunchAgent 后自动 WSS 反连 Hub；列表「状态」变在线后即可派发任务。</li>
            </ol>
          ) : (
            <ol>
              <li>
                <strong>推荐：WSL2</strong> —— Windows 内安装 Ubuntu 后进入 WSL2 按 Linux 栏安装；agent 跑在 WSL2 内，hub 地址用
                localhost 转发或 Windows 主机 IP。
              </li>
              <li>
                <strong>原生 Windows（实验性）</strong>：node ≥ 18.14；下载跨平台安装器并运行（配置落
                %USERPROFILE%\.taskrelay\config.json，任务计划程序登录自启）：
                <pre>
                  <code>{WIN_GUIDE_COMMAND}</code>
                </pre>
              </li>
              <li>SDK 的 win32 原生 CLI 由 npm 平台可选依赖自动安装；bypassPermissions 非沙箱，任何平台都见安全注意事项。</li>
            </ol>
          )}
          </div>
          <div className="prompt-preview">
            <h3 className="prompt-preview-title">接入提示词模板（实际参数由「接入」弹窗自动填充）</h3>
            <pre>
              <code data-testid="agent-guide-prompt-template">{PROMPT_TEMPLATE}</code>
            </pre>
          </div>
        </details>
        <details className="guide-advanced" data-testid="guide-manager">
          <summary>机器级 Manager 安装形态（一机多 Agent · key 组集中治理 · 仅 Linux）</summary>
          <p className="hint">
            一机装一次：Manager 集中持有本机 key 组（每机器×项目注册一把独立 Agent
            Key），按 key 拉起 worker（复用单 Agent daemon，零改动）并统一治理。一机多 Agent / 多项目复用同机时推荐；机制详解见
            docs/client-connection.md §1.13。
          </p>
          <pre>
            <code>{MANAGER_GUIDE_COMMAND}</code>
          </pre>
          <div className="form-actions">
            <button type="button" data-testid="guide-copy-manager" onClick={() => void runManagerCopy(MANAGER_GUIDE_COMMAND)}>
              {managerCopyState === 'ok' ? '已复制' : managerCopyState === 'fail' ? '复制失败' : '复制命令'}
            </button>
          </div>
          {managerCopyState === 'fail' ? (
            <p className="copy-fail-hint">自动复制失败（非 HTTPS/localhost 上下文）：请手动选择命令复制。</p>
          ) : null}
          <p className="hint">
            key 管理 CLI（无需手改配置）：<code>taskrelay-manager</code> 查看状态（key 清单掩码 + worker
            状态）；<code>--add-key &lt;label&gt; &lt;token&gt;</code> 添加/轮换（label 重复 = 覆盖，写后校验
            401 回滚，热加载自动拉起 worker）；<code>--remove-key &lt;label&gt;</code> 删除（拒绝删最后一把）。
          </p>
          <p className="hint">
            升级与对账：Hub 下发新版本 tarball（sha256 校验），worker 换包经专用退出码自退 → Manager
            重启全部 worker（机器级 dist 共享）；Manager 每 60s 按 key 对账中枢，Web「重置」后旧 key
            401 → 对应 worker 暂停待 <code>--add-key</code> 注入新 key。worktree
            并行：项目配置合入分支后，worker 锁占用切 worktree 并行执行，合并队列串行 rebase → 测试门 → 推送。
          </p>
          <p className="hint">
            逐 agent 自动组装（含本机 key 注入与对账验证指令）：列表行「接入」→ 弹窗切「机器级
            Manager」形态 →「复制接入提示词」粘进目标机 Claude Code 会话。
          </p>
        </details>
        <dl className="param-desc">
          <dt>--hub</dt>
          <dd>Agent 连接 Hub 的地址（ws:// 或 wss://；生产必须 wss + 备案域名）</dd>
          <dt>--src</dt>
          <dd>Hub 分发安装脚本/源码 tarball 的 HTTP 地址（与 Web 入口同主机）</dd>
          <dt>--token</dt>
          <dd>Agent Key（一次性明文；遗失用列表「重置」轮换）；行内「接入」弹窗可自动组装整条命令</dd>
          <dt>--project-id</dt>
          <dd>Agent 所属项目（「接入」弹窗按行自动填充）</dd>
          <dt>--workdir</dt>
          <dd>目标机工作目录（任务执行白名单根目录；「接入」弹窗默认带入所属项目目录路径）</dd>
          <dt>--user</dt>
          <dd>可选：专用非 root 运行用户（默认 taskrelay）</dd>
        </dl>
      </section>

      {editTarget ? (
        <AgentEditModal agent={editTarget} projects={projects} onDone={load} onClose={() => setEditTarget(null)} />
      ) : null}

      {resetTarget ? (
        <Modal testId="agent-reset-confirm" title={`重置 Agent「${resetTarget.name}」Key`} onClose={() => setResetTarget(null)}>
          <p>重置后旧 Key 立即失效，新 Key 仅一次性展示；仍在使用旧 Key 的 Agent 将断开，需重新配置。确认重置？</p>
          <div className="form-actions">
            <button type="button" onClick={() => setResetTarget(null)}>
              取消
            </button>
            <button type="button" data-testid="agent-reset-confirm-yes" onClick={() => void confirmReset()}>
              确认重置
            </button>
          </div>
        </Modal>
      ) : null}

      {connectTarget ? (
        <AgentConnectModal
          agent={connectTarget}
          initialToken={lastRevealed?.id === connectTarget.id ? lastRevealed.token : ''}
          defaultWorkdir={projects.find((p) => p.id === connectTarget.project_id)?.repo_path}
          onClose={() => setConnectTarget(null)}
        />
      ) : null}

      {upgradeTarget ? <AgentUpgradeModal agent={upgradeTarget} onClose={() => setUpgradeTarget(null)} /> : null}

      {forceTarget ? (
        <AgentForceUpgradeModal
          agent={forceTarget}
          onClose={() => setForceTarget(null)}
          onDone={() => {
            setForceTarget(null);
            load();
          }}
        />
      ) : null}

      {deleteTarget ? (
        <Modal testId="agent-delete-confirm" title={`删除 Agent「${deleteTarget.name}」`} onClose={() => setDeleteTarget(null)}>
          <p>删除后，该 Agent 上运行中/待确认/已派发（running / waiting_confirm / assigned）的任务将被置为 interrupted。确认删除？</p>
          <div className="form-actions">
            <button type="button" onClick={() => setDeleteTarget(null)}>
              取消
            </button>
            <button type="button" data-testid="agent-delete-confirm-yes" onClick={() => void confirmDelete()}>
              确认删除
            </button>
          </div>
        </Modal>
      ) : null}
      </div>
    </div>
  );
}
/** T-131 Agent 本地仓库路径单元格：有效值 + 来源（Web 覆盖 ?? agent 自报 ?? 项目回退）；
 *  皆缺 → 警告态（派发将报错，编辑弹窗内覆盖/接入自报补齐） */
function RepoPathCell({ agent, project }: { agent: Agent; project?: Project }): ReactElement {
  const effective = agent.repo_path ?? agent.repo_path_self ?? project?.repo_path;
  const source = agent.repo_path ? '覆盖' : agent.repo_path_self ? '自报' : project?.repo_path ? '回退' : null;
  if (!effective) {
    return (
      <span className="form-error" data-testid={`agent-repo-path-${agent.id}`}>
        未配置
      </span>
    );
  }
  return (
    <span data-testid={`agent-repo-path-${agent.id}`}>
      <code>{effective}</code> <span className="field-hint">（{source}）</span>
    </span>
  );
}
