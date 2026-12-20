#!/usr/bin/env node
/**
 * TaskRelay Agent 跨平台安装器（Linux / macOS / Windows）。
 *
 * Agent 运行依赖 Node ≥ 18.14，安装器同样以 Node 为唯一运行时依赖——单一代码源覆盖三 OS：
 * Linux（root 时建专用用户 + systemd；非 root 当前用户）、macOS（当前用户 + launchd LaunchAgent）、
 * Windows（当前用户 + 任务计划程序；推荐 WSL2 内走 Linux 流程）。
 *
 * 用法：node agent-install.mjs --hub ws://host --token tr_x --project-id N --workdir DIR [--src URL] [--user taskrelay] [--no-service]
 * --no-service：跳过系统自启注册（systemd/launchd/任务计划），由调用方自带监控脚本拉起。
 * 远程下发：--src http(s)://hub 下载源码 tarball（agent token 鉴权）；缺省仓库 checkout 模式。
 */
import { chmodSync, copyFileSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const USAGE = 'usage: agent-install.mjs --token tr_x [--src URL] [--hub URL] [--project-id N] [--workdir DIR] [--user taskrelay] [--no-service] [--claude-settings FILE] [--permission-mode MODE] [--env-file FILE]（--src 模式缺省取中枢 agent 配置）';

export class UsageError extends Error {}

/** 参数解析（与 bash 版同构；--no-service 为无值布尔旗标） */
export function parseArgs(argv) {
  const out = { hub: '', token: '', projectId: '', workdir: '', src: '', user: 'taskrelay', noService: false, claudeSettings: '', permissionMode: '', envFile: '' };
  for (let i = 0; i < argv.length; ) {
    if (argv[i] === '--no-service') {
      out.noService = true;
      i += 1;
      continue;
    }
    const flag = argv[i];
    const val = argv[i + 1];
    switch (flag) {
      case '--hub':
        out.hub = val ?? '';
        break;
      case '--token':
        out.token = val ?? '';
        break;
      case '--project-id':
        out.projectId = val ?? '';
        break;
      case '--workdir':
        out.workdir = val ?? '';
        break;
      case '--src':
        out.src = val ?? '';
        break;
      case '--user':
        out.user = val || 'taskrelay';
        break;
      case '--claude-settings':
        out.claudeSettings = val ?? '';
        break;
      case '--permission-mode':
        out.permissionMode = val ?? '';
        break;
      case '--env-file':
        out.envFile = val ?? '';
        break;
      default:
        throw new UsageError(`unknown arg: ${flag}`);
    }
    i += 2;
  }
  if (!out.token) throw new UsageError(USAGE);
  // src 模式 hub/project/workdir 从中枢 install-config 取（旗标可覆盖）；repo 模式必填
  if (!out.src && (!out.hub || !out.projectId || !out.workdir)) throw new UsageError(USAGE);
  if (out.projectId !== '') {
    const pid = Number(out.projectId);
    if (!Number.isInteger(pid) || pid <= 0) throw new UsageError(USAGE);
  }
  return { ...out, projectId: Number(out.projectId || 0) };
}

/** config.json 内容（与既有 schema 一致；workdir 白名单根 = 其父目录） */
export function buildConfig({ hub, token, projectId, workdir, claudeSettings = '', permissionMode = '', claudeSettingsManaged = false }) {
  const cfg = {
    hub_url: hub,
    agent_token: token,
    project_id: projectId,
    allowed_workdirs: [dirname(workdir)],
    max_concurrency: 1,
    permission_mode: permissionMode || 'bypass',
    task_timeout_s: 3600,
    max_budget_usd: 5.0,
  };
  if (claudeSettings) cfg.claude_settings_file = claudeSettings;
  if (claudeSettingsManaged) cfg.claude_settings_managed = true;
  return cfg;
}

/** 中枢下发的 env 对象 → confDir/anthropic.env（KEY=VALUE 行，0600） */
export function writeEnvFile(env, confDir) {
  mkdirSync(confDir, { recursive: true });
  const dest = join(confDir, 'anthropic.env');
  const lines = Object.entries(env).map(([k, v]) => `${k}=${v}`);
  writeFileSync(dest, `${lines.join('\n')}\n`);
  if (process.platform !== 'win32') chmodSync(dest, 0o600);
  return { ok: true, count: lines.length };
}

/** 中枢下发的 settings 对象 → <rootDir>/.claude/settings.json（原子写；不碰用户 settings） */
export function writeSettingsObject(settings, rootDir) {
  const dir = join(rootDir, '.claude');
  mkdirSync(dir, { recursive: true });
  const target = join(dir, 'settings.json');
  const tmp = join(dir, `settings.json.tmp-${process.pid}`);
  writeFileSync(tmp, `${JSON.stringify(settings, null, 2)}\n`);
  renameSync(tmp, target);
  return { ok: true };
}

/** 物化 env 文件到 confDir/anthropic.env（0600；cli 启动自加载，不依赖监督器 EnvironmentFile） */
export function materializeEnvFile(src, confDir) {
  if (!existsSync(src)) return { ok: false, reason: 'source_missing' };
  mkdirSync(confDir, { recursive: true });
  const dest = join(confDir, 'anthropic.env');
  copyFileSync(src, dest);
  if (process.platform !== 'win32') chmodSync(dest, 0o600);
  return { ok: true };
}

/** Linux systemd 单元（内嵌模板，替代 deploy/systemd 文件渲染） */
export function renderSystemdUnit({ user, agentDir, confPath }) {
  return `# TaskRelay Agent systemd 单元（agent-install.mjs 渲染）
# 模型认证环境变量由 cli 启动自加载 ~/.taskrelay/anthropic.env（0600，--env-file 物化）
[Unit]
Description=TaskRelay Agent (Claude Code task runner)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${user}
ExecStart=/usr/bin/env node ${join(agentDir, 'dist', 'cli.js')} ${confPath}
Restart=always
RestartSec=5
# 资源护栏（architecture §5：每并发会话 ~1GiB RAM）
MemoryMax=2G
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
`;
}

/** macOS launchd LaunchAgent plist */
export function renderPlist({ nodeBin, agentDir, confPath, logPath }) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.taskrelay.agent</string>
  <key>ProgramArguments</key>
  <array>
    <string>${nodeBin}</string>
    <string>${join(agentDir, 'dist', 'cli.js')}</string>
    <string>${confPath}</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${logPath}</string>
  <key>StandardErrorPath</key><string>${logPath}</string>
</dict>
</plist>
`;
}

/** Windows 任务计划程序命令（登录时自启）；路径统一反斜杠（schtasks 语义） */
export function winTaskCommand({ nodeBin, agentDir, confPath }) {
  const cli = join(agentDir, 'dist', 'cli.js').replace(/\//g, '\\');
  return `schtasks /create /tn TaskRelayAgent /tr "\\"${nodeBin}\\" \\"${cli}\\" \\"${confPath}\\"" /sc onlogon /f`;
}

/** 安装主流程；平台行为见文件头注释 */
export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const platform = process.platform;
  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;

  const [maj, min] = process.versions.node.split('.').map(Number);
  if (maj < 18 || (maj === 18 && min < 14)) {
    throw new UsageError(`Node >= 18.14.0 required (found ${process.versions.node})`);
  }

  // 用户/家目录模型：Linux+root → 专用用户；其余 → 当前用户
  const baseHome = platform === 'linux' && isRoot ? `/home/${args.user}` : homedir();
  const confDir = join(baseHome, '.taskrelay');
  const confPath = join(confDir, 'config.json');

  if (platform === 'linux' && isRoot) {
    if (spawnSync('id', [args.user]).status !== 0) {
      const r = spawnSync('useradd', ['--system', '--create-home', '--home-dir', baseHome, args.user], { stdio: 'inherit' });
      if (r.status !== 0) throw new Error(`useradd failed for ${args.user}`);
    }
  }

  // 源码：--src tarball（hub 分发）或仓库 checkout
  let agentDir;
  let npmRoot;
  // src 模式：拉中枢侧 agent 配置（安装即生成 config/env/settings；旗标可覆盖）
  let serverCfg = null;
  if (args.src) {
    const cfgRes = await fetch(`${args.src.replace(/\/$/, '')}/api/agent/install-config`, {
      headers: { authorization: `Bearer ${args.token}` },
    });
    if (!cfgRes.ok) throw new Error(`install-config fetch failed: HTTP ${cfgRes.status}`);
    serverCfg = await cfgRes.json();
  }
  const wsFromSrc = (src) => (src.startsWith('https') ? 'wss' : 'ws') + `://${src.replace(/^https?:\/\//, '')}`;
  const effHub = args.hub || (serverCfg ? wsFromSrc(args.src) : '');
  const effProject = args.projectId || serverCfg?.project_id || 0;
  const effWorkdir = args.workdir || serverCfg?.workdir || '';
  const effPermission = args.permissionMode || serverCfg?.permission_mode || 'bypass';
  if (!effHub || !effProject || !effWorkdir) {
    throw new UsageError(`${USAGE}（--src 模式 hub/project/workdir 缺省取中枢配置，可用旗标覆盖）`);
  }

  if (args.src) {
    const root = platform === 'linux' && isRoot ? '/opt/taskrelay-agent' : join(baseHome, '.taskrelay-agent');
    const res = await fetch(`${args.src.replace(/\/$/, '')}/install/agent-src.tgz`, {
      headers: { authorization: `Bearer ${args.token}` },
    });
    if (!res.ok) throw new Error(`tarball download failed: HTTP ${res.status}`);
    rmSync(root, { recursive: true, force: true });
    mkdirSync(root, { recursive: true });
    const tgz = join(tmpdir(), 'taskrelay-agent-src.tgz');
    writeFileSync(tgz, Buffer.from(await res.arrayBuffer()));
    if (spawnSync('tar', ['-xzf', tgz, '-C', root], { stdio: 'inherit' }).status !== 0) throw new Error('tar extract failed');
    rmSync(tgz, { force: true });
    agentDir = join(root, 'packages', 'agent');
    npmRoot = root;
  } else {
    const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
    agentDir = join(repoRoot, 'packages', 'agent');
    if (!existsSync(agentDir)) throw new Error(`agent package not found at ${agentDir} (clone repo first or pass --src)`);
    npmRoot = agentDir;
  }

  // npm ci（--src 模式 dist 已内置免编译；禁 --omit=optional：平台原生 CLI 按 OS/CPU 选取）
  const npm = platform === 'win32' ? 'npm.cmd' : 'npm';
  const shell = platform === 'win32';
  const ciArgs = npmRoot === agentDir ? ['ci', '--omit=dev'] : ['ci', '--workspace', '@taskrelay/agent', '--omit=dev'];
  let r = spawnSync(npm, ciArgs, { cwd: npmRoot, stdio: 'inherit', shell });
  if (r.status !== 0) r = spawnSync(npm, ['ci'], { cwd: npmRoot, stdio: 'inherit', shell });
  if (r.status !== 0) throw new Error('npm ci failed');

  // 配置（unix 0600；Windows 无 unix 权限位，靠用户 profile 隔离）
  mkdirSync(confDir, { recursive: true, mode: 0o700 });
  const hasServerSettings = Boolean(serverCfg?.settings);
  writeFileSync(
    confPath,
    `${JSON.stringify(
      buildConfig({
        hub: effHub,
        token: args.token,
        projectId: effProject,
        workdir: effWorkdir,
        claudeSettings: args.claudeSettings,
        permissionMode: effPermission,
        claudeSettingsManaged: hasServerSettings,
      }),
      null,
      2,
    )}\n`,
  );
  if (serverCfg?.env && Object.keys(serverCfg.env).length > 0) {
    writeEnvFile(serverCfg.env, confDir);
    console.log(`env file generated from hub config (${Object.keys(serverCfg.env).length} vars)`);
  } else if (args.envFile) {
    const r = materializeEnvFile(args.envFile, confDir);
    console.log(r.ok ? `env file materialized to ${join(confDir, 'anthropic.env')} (0600)` : `env file not applied: ${r.reason}`);
  }
  if (hasServerSettings) {
    writeSettingsObject(serverCfg.settings, join(confDir, 'claude-root'));
    console.log(`claude settings generated from hub config → ${join(confDir, 'claude-root', '.claude', 'settings.json')}`);
  }
  if (platform !== 'win32') {
    chmodSync(confDir, 0o700);
    chmodSync(confPath, 0o600);
    if (platform === 'linux' && isRoot) {
      spawnSync('chown', ['-R', `${args.user}:${args.user}`, confDir, join(baseHome, '.taskrelay-agent')], { stdio: 'inherit' });
    }
  }

  // 自启：按平台（--no-service 跳过，交调用方自带监控脚本）
  const cliPath = join(agentDir, 'dist', 'cli.js');
  if (args.noService) {
    console.log(`--no-service: 跳过自启注册；手动拉起：node ${cliPath} ${confPath}`);
  } else if (platform === 'linux') {
    if (isRoot) {
      writeFileSync('/etc/systemd/system/taskrelay-agent.service', renderSystemdUnit({ user: args.user, agentDir, confPath }));
      spawnSync('systemctl', ['daemon-reload'], { stdio: 'inherit' });
      spawnSync('systemctl', ['enable', '--now', 'taskrelay-agent'], { stdio: 'inherit' });
      console.log('systemd service taskrelay-agent started.');
    } else {
      console.log(`WARN: not root; start manually: node ${cliPath} ${confPath}`);
    }
  } else if (platform === 'darwin') {
    const plistDir = join(baseHome, 'Library', 'LaunchAgents');
    mkdirSync(plistDir, { recursive: true });
    const plistPath = join(plistDir, 'com.taskrelay.agent.plist');
    writeFileSync(plistPath, renderPlist({ nodeBin: process.execPath, agentDir, confPath, logPath: join(confDir, 'agent.log') }));
    const uid = process.getuid?.();
    spawnSync('launchctl', ['bootout', `gui/${uid}`, plistPath], { stdio: 'ignore' });
    if (spawnSync('launchctl', ['bootstrap', `gui/${uid}`, plistPath], { stdio: 'inherit' }).status !== 0) {
      console.log(`WARN: launchctl bootstrap failed; load manually: launchctl load ${plistPath}`);
    } else {
      console.log(`launchd LaunchAgent com.taskrelay.agent started (log: ${join(confDir, 'agent.log')}).`);
    }
  } else {
    const cmd = winTaskCommand({ nodeBin: process.execPath, agentDir, confPath });
    if (spawnSync(cmd, { stdio: 'inherit', shell: true }).status !== 0) {
      console.log(`WARN: schtasks failed; start manually: node ${cliPath} ${confPath}`);
    } else {
      console.log('Task Scheduler task TaskRelayAgent created (onlogon).');
    }
  }

  if (platform === 'linux' && existsSync('/proc/mounts')) {
    const mounts = (await import('node:fs')).readFileSync('/proc/mounts', 'utf8');
    if (/\s\/mnt\/c\s/.test(mounts)) {
      console.log('WARN: /mnt/c 可读——Windows 侧凭据进入 executor 同用户爆炸半径，建议容器/沙箱部署或限制 workdir。');
    }
  }
  console.log(`NOTE: 确保 ${platform === 'linux' && isRoot ? args.user : '当前用户'} 进程环境含 ANTHROPIC_API_KEY（0600 env 文件），或已完成 claude login。`);
  console.log('done.');
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}