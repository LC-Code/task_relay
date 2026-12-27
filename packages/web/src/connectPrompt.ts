/** 接入形态：single = 单 Agent daemon（一注册一独立进程，缺省）；manager = 机器级 Manager（一机一装集中管 key 组，T-131/T-132） */
export type ConnectForm = 'single' | 'manager';

export interface ConnectPromptInput {
  /** Agent Key 明文（接入弹窗取回/预填的值）；模板用占位符字符串 */
  token: string;
  /** Web 入口 HTTP 基址（http://host:port，分发安装器与 tarball） */
  httpBase: string;
  /** Hub 连接地址（ws:// 或 wss://；路径缺省由 agent 侧补 /api/agent/ws） */
  wsUrl: string;
  projectId: number | string;
  workdir: string;
  agentId: number | string;
  agentName: string;
  /** 接入形态（缺省 single）；manager 分支生成 Manager 安装 + key 注入提示词 */
  form?: ConnectForm;
  /** Manager key 标签（manager 形态用；缺省 `agent-<agentId>`，须匹配 ^[A-Za-z0-9_.-]{1,64}$） */
  label?: string;
}

/** Manager key 标签缺省派生：agent-<id>（安装器 label 字符集约束下恒安全） */
export function managerKeyLabel(agentId: number | string): string {
  return `agent-${agentId}`;
}

/**
 * Manager 形态安装命令块（弹窗复制区与自接入提示词共用）：
 * ① curl 分发端点取 manager-install.sh（agent token 鉴权）；② curl 取 agent 包 tarball
 * （/install/agent-src.tgz 需鉴权，先带 Bearer 落本地）；③ bash 安装——--src 用 file:// 本地包
 * （manager-install.sh 内 curl 不带鉴权头）。Linux only（systemd user unit）。
 */
export function buildManagerCommand(i: ConnectPromptInput): string {
  const label = i.label ?? managerKeyLabel(i.agentId);
  return [
    `curl -fsSL -H "Authorization: Bearer ${i.token}" ${i.httpBase}/install/manager-install.sh -o /tmp/manager-install.sh`,
    `curl -fsSL -H "Authorization: Bearer ${i.token}" ${i.httpBase}/install/agent-src.tgz -o /tmp/agent-src.tgz`,
    `bash /tmp/manager-install.sh --hub ${i.wsUrl} \\`,
    `    --keys "${label}=${i.token}" \\`,
    `    --workdirs "${label}=${i.workdir}" \\`,
    `    --src file:///tmp/agent-src.tgz`,
  ].join('\n');
}

/**
 * Agent 自接入提示词（双形态分发）：预填全部参数后供用户粘进目标机的 Claude Code 会话，
 * 由该机会话的 Agent 自行下载安装、安装、验证并回报——免用户手动拼命令。
 * 纯函数：参数全部来自接入弹窗当前值（host/key/workdir/形态可被用户修改后再生成）。
 */
export function buildConnectPrompt(i: ConnectPromptInput): string {
  return (i.form ?? 'single') === 'manager' ? buildManagerPrompt(i) : buildSingleAgentPrompt(i);
}

/** 单 Agent 形态：install.mjs 跨平台安装器 + 按 OS 自启（systemd / launchd / 任务计划程序） */
function buildSingleAgentPrompt(i: ConnectPromptInput): string {
  return `【TaskRelay Agent 自接入指令】
你现在是目标机上的接入执行者。TaskRelay 是多机任务中继站；本机将作为它的执行 Agent 接入（agent #${i.agentId}「${i.agentName}」，项目 #${i.projectId}）。请按下列步骤顺序执行；任何一步失败就停下，把错误输出原样报告给我，不要猜测重试。

1. 识别本机操作系统：uname -s（Linux / Darwin）；Windows 优先建议 WSL2 内执行，或按原生分支。
2. 下载跨平台安装器（命令中的 token 是 Agent Key，属敏感信息：仅用于下面两条命令与安装器配置，不要单独展示、不要写入其他文件）：
   curl -fsSL -H "Authorization: Bearer ${i.token}" ${i.httpBase}/install.mjs -o /tmp/agent-install.mjs
   （Windows PowerShell：curl.exe -fsSL -H "Authorization: Bearer ${i.token}" ${i.httpBase}/install.mjs -o "$env:TEMP\\agent-install.mjs"）
3. 执行安装（按第 1 步识别的 OS 选一条；sudo 仅用于安装时刻建专用非 root 用户与系统级自启，agent 进程本身不以 root 运行；不愿用 sudo 选用户级分支）：
   Linux root（建专用用户 + systemd）：sudo node /tmp/agent-install.mjs --src ${i.httpBase} --hub ${i.wsUrl} --token ${i.token} --project-id ${i.projectId} --workdir ${i.workdir}
   Linux 非 root / macOS（用户级）：node /tmp/agent-install.mjs --src ${i.httpBase} --hub ${i.wsUrl} --token ${i.token} --project-id ${i.projectId} --workdir ${i.workdir}
   Windows 原生：node "$env:TEMP\\agent-install.mjs" --src ${i.httpBase} --hub ${i.wsUrl} --token ${i.token} --project-id ${i.projectId} --workdir ${i.workdir}
   （可选）自定义监控脚本替代系统自启：安装命令追加 --no-service，之后用你的 supervisor/cron/tmux 自行拉起。
   高级选项（权限模式 / 自定义 settings / 环境变量 / skills 插件 / MCP / 本地 CLI 指向等）在 Web「Agents」页的 agent 编辑里按 agent 管理（高级项，中枢加密存储）；--src 模式安装器自动拉取中枢配置生成 config/env/settings，无需命令行参数。
   执行器为 Claude Code CLI 无头执行（stream-json；executor_backend 配置 cli/sdk，默认 cli）；模型接入环境变量写中枢侧 agent env（Web 编辑）或本地 ~/.taskrelay/anthropic.env（CLI 子进程继承 daemon 环境）。
4. 验证自启与连接（按 OS 选一条，日志出现 WS 连接建立且无重复报错即成功）：
   Linux：systemctl status taskrelay-agent --no-pager；journalctl -u taskrelay-agent -n 20 --no-pager
   macOS：launchctl print gui/$(id -u)/com.taskrelay.agent | head -20；tail -20 ~/.taskrelay/agent.log
   Windows：schtasks /query /tn TaskRelayAgent
5. 向我回报：「TaskRelay Agent 已接入（agent #${i.agentId} · 项目 #${i.projectId}）」，并提醒我刷新 Web Agents 页确认「在线」状态。

安全约束：
- token 不要出现在对话、截图、或安装器配置以外的任何地方。
- 只在 ${i.workdir} 及其父目录白名单内操作；bypassPermissions 不是沙箱。
- 不要修改安装器或配置以外的系统文件。`;
}

/**
 * 机器级 Manager 形态（T-131/T-132）：一机装一次，Manager 集中持有本机 key 组
 * （每机器×项目一把独立 Agent key），按 key 拉起/对账 worker（复用单 agent daemon）。
 * 覆盖：安装 → key 注入（已有 Manager 走 --add-key）→ 上线对账 → 升级/对账/key 生命周期说明。
 */
function buildManagerPrompt(i: ConnectPromptInput): string {
  const label = i.label ?? managerKeyLabel(i.agentId);
  return `【TaskRelay 机器级 Manager 自接入指令】
你现在是目标机上的接入执行者。TaskRelay 是多机任务中继站；本机将以「机器级 Manager」形态接入（agent #${i.agentId}「${i.agentName}」，项目 #${i.projectId}，key 标签 ${label}）：Manager 一机装一次、集中持有本机 key 组，按 key 拉起 worker（每个 worker = 一个独立 Agent daemon）并统一治理升级/对账/key 生命周期。本形态仅支持 Linux（systemd user unit）；Windows 请在 WSL2 内执行或改用单 Agent 形态。请按下列步骤顺序执行；任何一步失败就停下，把错误输出原样报告给我，不要猜测重试。

1. 检查本机是否已有 Manager：test -f ~/.taskrelay/manager.json && echo EXISTS。
   已存在（EXISTS）→ 跳过第 2 步，直接执行第 3 步注入本次 key；不存在 → 从第 2 步完整安装。
2. 安装 Manager（命令中的 token 是 Agent Key，属敏感信息：仅用于下面三条命令与 Manager 配置，不要单独展示、不要写入其他文件）：
   curl -fsSL -H "Authorization: Bearer ${i.token}" ${i.httpBase}/install/manager-install.sh -o /tmp/manager-install.sh
   curl -fsSL -H "Authorization: Bearer ${i.token}" ${i.httpBase}/install/agent-src.tgz -o /tmp/agent-src.tgz
   bash /tmp/manager-install.sh --hub ${i.wsUrl} --keys "${label}=${i.token}" --workdirs "${label}=${i.workdir}" --src file:///tmp/agent-src.tgz
   （--src 用本地文件是因为 tarball 分发端点需 Key 鉴权下载，而安装器内 curl 不带鉴权头；不想用 systemd user 自启追加 --no-service，之后用你的 supervisor 自行拉起；node 须 ≥20 且在 PATH。）
3. 向已有 Manager 注入本次 key（第 1 步已存在 Manager 时走这条）：
   taskrelay-manager --add-key ${label} ${i.token}
   （--add-key 自动探测并写入 project_id、写后校验有效性，401 即回滚报错；Manager 热加载自动拉起对应 worker。多台机器/多个项目复用本机 Manager 时，每台机器×项目各一把 key，逐个 --add-key。）
4. 验证上线与对账（worker 起来后 Hub 会把它标「在线」；Manager 每 60s 按 key 对账一次）：
   taskrelay-manager —— 状态打印：key 清单（label/掩码）+ 各 worker 状态（running/invalid/stopped）
   （安装器已把 taskrelay-manager shim 装进 ~/.local/bin；该目录不在 PATH 时临时用 node ~/.taskrelay/manager-dist/manager.js 带同样参数）
   systemctl --user status taskrelay-manager --no-pager
   刷新 Web Agents 页确认 agent #${i.agentId}「${i.agentName}」状态「在线」。
5. 向我回报：「TaskRelay Manager 已接入（agent #${i.agentId} · 项目 #${i.projectId} · key ${label}）」。

升级与治理说明（均自动，无需手工操作）：
- 升级通道：Hub 下发新版本（tarball + sha256 校验），worker 换包后经专用退出码自退 → Manager 重启全部 worker（机器级 dist 共享），升级一次全机生效。
- 对账闭环：Manager 每 60s 按 token 探测中枢 install-config；Web「重置」该 key 后旧 token 401 → 对应 worker 暂停待新 key（网络错误不动作，防误杀）；重置后在本机执行 taskrelay-manager --add-key ${label} <新token> 即恢复。
- key 生命周期：明文只在创建/重置时出现一次，属主可在 Web「接入」弹窗取回；--add-key 添加/轮换（label 重复 = 覆盖）、--remove-key 删除（拒绝删最后一把）；配置落 ~/.taskrelay/manager.json（0600，无需手改）。
- worktree 并行：项目配置合入分支（merge_branch）后，worker 锁占用从 origin/<合入分支> 切 worktree 并行执行多任务，执行完合并队列串行 rebase → 测试门 → 推送，同机多任务互不踩踏。

安全约束：
- token 不要出现在对话、截图、或安装器/Manager 配置以外的任何地方。
- 只在 ${i.workdir} 及其父目录白名单内操作；bypassPermissions 不是沙箱。
- 不要修改安装器或配置以外的系统文件。`;
}

/**
 * 由页面协议推导 HTTP 基址：https 页面 → https（生产 TLS 入口），其余 → http（本地开发/明文入口）。
 * 必须与 ws/wss 判定保持一致，否则接入指令会指向已关闭的明文端口（install.mjs 下载超时）。
 */
export function hubHttpBase(pageProtocol: string, host: string): string {
  return `${pageProtocol === 'https:' ? 'https' : 'http'}://${host}`;
}

/** 主界面展示的通用提示词模板（占位符版；真实参数由「接入」弹窗自动填充）。端口 = all-in-one 缺省 8082 */
export const PROMPT_TEMPLATE = buildConnectPrompt({
  token: '<Agent Key>',
  httpBase: 'http://<hub-host>:8082',
  wsUrl: 'ws://<hub-host>:8082',
  projectId: '<project ID>',
  workdir: '<workdir>',
  agentId: '<ID>',
  agentName: '<name>',
});
