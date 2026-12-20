export interface ConnectPromptInput {
  /** Agent Key 明文（接入弹窗取回/预填的值）；模板用占位符字符串 */
  token: string;
  /** Web 入口 HTTP 基址（http://host:port，分发安装器与 tarball） */
  httpBase: string;
  /** Hub 连接地址（ws:// 或 wss://） */
  wsUrl: string;
  projectId: number | string;
  workdir: string;
  agentId: number | string;
  agentName: string;
}

/**
 * Agent 自接入提示词：预填全部参数后供用户粘进目标机的 Claude Code 会话，
 * 由该机会话的 Agent 自行下载安装器、安装、验证并回报——免用户手动拼命令。
 * 纯函数：参数全部来自接入弹窗当前值（host/key/workdir 可被用户修改后再生成）。
 */
export function buildConnectPrompt(i: ConnectPromptInput): string {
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
 * 由页面协议推导 HTTP 基址：https 页面 → https（生产 TLS 入口），其余 → http（本地开发/明文入口）。
 * 必须与 ws/wss 判定保持一致，否则接入指令会指向已关闭的明文端口（install.mjs 下载超时）。
 */
export function hubHttpBase(pageProtocol: string, host: string): string {
  return `${pageProtocol === 'https:' ? 'https' : 'http'}://${host}`;
}

/** 主界面展示的通用提示词模板（占位符版；真实参数由「接入」弹窗自动填充） */
export const PROMPT_TEMPLATE = buildConnectPrompt({
  token: '<Agent Key>',
  httpBase: 'http://<hub-host>:8081',
  wsUrl: 'ws://<hub-host>:8081',
  projectId: '<project ID>',
  workdir: '<workdir>',
  agentId: '<ID>',
  agentName: '<name>',
});
