/**
 * 跨平台安装器（deploy/agent-install.mjs）纯函数单测：参数解析/配置/三 OS 自启渲染。
 * 安装主流程依赖真实 npm/systemd/launchd，不在单测范围（bash -n / 人工冒烟覆盖）。
 */
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  UsageError,
  parseArgs,
  buildConfig,
  renderSystemdUnit,
  renderPlist,
  winTaskCommand,
  materializeEnvFile,
  writeEnvFile,
  writeSettingsObject,
  installRootFor,
  parseSha256Line,
} from '../../../deploy/agent-install.mjs';

describe('agent-install.mjs', () => {
  it('parseArgs 完整参数 → 数值化 projectId', () => {
    const a = parseArgs([
      '--hub', 'ws://h:8081',
      '--token', 'tr_x',
      '--project-id', '3',
      '--workdir', '/home/u/proj',
      '--src', 'http://h:8081',
      '--user', 'relay',
    ]);
    expect(a).toMatchObject({ hub: 'ws://h:8081', token: 'tr_x', projectId: 3, workdir: '/home/u/proj', src: 'http://h:8081', user: 'relay' });
  });

  it('--no-service 布尔旗标（无值）解析', () => {
    const a = parseArgs([
      '--no-service',
      '--hub', 'ws://h:8081',
      '--token', 'tr_x',
      '--project-id', '3',
      '--workdir', '/home/u/proj',
    ]);
    expect(a.noService).toBe(true);
    expect(a.hub).toBe('ws://h:8081');
    const d = parseArgs(['--hub', 'ws://h', '--token', 'tr_x', '--project-id', '1', '--workdir', '/w']);
    expect(d.noService).toBe(false);
  });

  it('缺必填/未知 flag → UsageError', () => {
    expect(() => parseArgs(['--hub', 'ws://h'])).toThrow(UsageError);
    expect(() => parseArgs(['--bogus', '1'])).toThrow(UsageError);
    expect(() => parseArgs(['--hub', 'ws://h', '--token', 'tr_x', '--project-id', '0', '--workdir', '/w'])).toThrow(UsageError);
  });

  it('buildConfig 白名单根 = workdir 父目录', () => {
    const c = buildConfig({ hub: 'ws://h', token: 'tr_x', projectId: 1, workdir: '/home/u/proj' });
    expect(c).toMatchObject({ hub_url: 'ws://h', agent_token: 'tr_x', project_id: 1, allowed_workdirs: ['/home/u'], permission_mode: 'bypass' });
    expect(c).not.toHaveProperty('claude_settings_file');
    expect(c).not.toHaveProperty('max_budget_usd'); // 缺省不限预算：不再写死 5.0
  });

  it('--env-file 物化 anthropic.env（0600）；源缺失 no-op', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tr-envfile-'));
    const src = join(dir, 'src.env');
    writeFileSync(src, 'ANTHROPIC_API_KEY=sk-x\n');
    const confDir = join(dir, 'conf');
    const r = materializeEnvFile(src, confDir);
    expect(r.ok).toBe(true);
    expect(readFileSync(join(confDir, 'anthropic.env'), 'utf8')).toContain('sk-x');
    if (process.platform !== 'win32') {
      expect(statSync(join(confDir, 'anthropic.env')).mode & 0o777).toBe(0o600);
    }
    expect(materializeEnvFile(join(dir, 'nope.env'), confDir)).toMatchObject({ ok: false, reason: 'source_missing' });
    rmSync(dir, { recursive: true, force: true });
  });

  it('--src 模式仅必填 token（hub/project/workdir 取中枢配置）；repo 模式仍必填', () => {
    const a = parseArgs(['--token', 'tr_x', '--src', 'http://h:8081']);
    expect(a.token).toBe('tr_x');
    expect(a.projectId).toBe(0);
    expect(() => parseArgs(['--token', 'tr_x'])).toThrow(UsageError);
  });

  it('writeEnvFile 生成 KEY=VALUE 行；writeSettingsObject 原子写无残留', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tr-gen-'));
    expect(writeEnvFile({ A: '1', B: '2' }, dir)).toMatchObject({ ok: true, count: 2 });
    expect(readFileSync(join(dir, 'anthropic.env'), 'utf8')).toBe('A=1\nB=2\n');
    const root = join(dir, 'root');
    writeSettingsObject({ model: 'm' }, root);
    expect(readFileSync(join(root, '.claude', 'settings.json'), 'utf8')).toContain('"m"');
    expect(readdirSync(join(root, '.claude'))).toEqual(['settings.json']);
    rmSync(dir, { recursive: true, force: true });
  });

  it('buildConfig claudeSettingsManaged → claude_settings_managed', () => {
    const c = buildConfig({ hub: 'ws://h', token: 'tr_x', projectId: 1, workdir: '/u/p', claudeSettingsManaged: true });
    expect(c).toMatchObject({ claude_settings_managed: true });
  });

  it('--claude-settings / --permission-mode 落入 config', () => {
    const a = parseArgs([
      '--hub', 'ws://h',
      '--token', 'tr_x',
      '--project-id', '1',
      '--workdir', '/home/u/proj',
      '--claude-settings', '/home/u/.claude/setting-qwen.json',
      '--permission-mode', 'dontAsk',
    ]);
    expect(a.claudeSettings).toBe('/home/u/.claude/setting-qwen.json');
    expect(a.permissionMode).toBe('dontAsk');
    const c = buildConfig({ ...a, claudeSettings: a.claudeSettings, permissionMode: a.permissionMode });
    expect(c).toMatchObject({ claude_settings_file: '/home/u/.claude/setting-qwen.json', permission_mode: 'dontAsk' });
  });

  it('renderSystemdUnit 渲染用户/路径', () => {
    const u = renderSystemdUnit({ user: 'taskrelay', agentDir: '/opt/a/packages/agent', confPath: '/home/taskrelay/.taskrelay/config.json' });
    expect(u).toContain('User=taskrelay');
    expect(u).toContain('ExecStart=/usr/bin/env node /opt/a/packages/agent/dist/cli.js /home/taskrelay/.taskrelay/config.json');
    expect(u).toContain('Restart=always');
  });

  it('renderPlist 含 Label/KeepAlive/可执行路径', () => {
    const p = renderPlist({ nodeBin: '/usr/bin/node', agentDir: '/opt/a', confPath: '/c.json', logPath: '/l.log' });
    expect(p).toContain('<string>com.taskrelay.agent</string>');
    expect(p).toContain('<key>KeepAlive</key><true/>');
    expect(p).toContain('/opt/a/dist/cli.js');
    expect(p).toContain('/l.log');
  });

  it('winTaskCommand 生成 schtasks 登录自启命令', () => {
    const c = winTaskCommand({ nodeBin: 'C:\\node\\node.exe', agentDir: 'C:\\tr', confPath: 'C:\\u\\.taskrelay\\config.json' });
    expect(c).toContain('schtasks /create /tn TaskRelayAgent');
    expect(c).toContain('/sc onlogon');
    expect(c).toContain('C:\\tr\\dist\\cli.js');
  });
});

describe('agent-install.mjs --upgrade（幂等升级模式，docs/agent-upgrade.md §10 入口 A）', () => {
  it('--upgrade 布尔旗标：仅需 --src + --token（hub/project/workdir 不适用——配置保留）', () => {
    const a = parseArgs(['--upgrade', '--src', 'http://h:8081', '--token', 'tr_x']);
    expect(a.upgrade).toBe(true);
    expect(a.src).toBe('http://h:8081');
    expect(a.token).toBe('tr_x');
    // 缺 --src → UsageError（tarball 下载源必需）
    expect(() => parseArgs(['--upgrade', '--token', 'tr_x'])).toThrow(UsageError);
    // 旗标可叠加（project-id 数值化不受影响）
    const d = parseArgs(['--upgrade', '--src', 'http://h', '--token', 'tr_x', '--project-id', '2']);
    expect(d.upgrade).toBe(true);
    expect(d.projectId).toBe(2);
  });

  it('缺省安装模式 upgrade=false（向后兼容）', () => {
    const a = parseArgs(['--hub', 'ws://h', '--token', 'tr_x', '--project-id', '1', '--workdir', '/w']);
    expect(a.upgrade).toBe(false);
  });

  it('installRootFor：Linux+root → /opt/taskrelay-agent；其余 → <home>/.taskrelay-agent（与安装模式同构）', () => {
    expect(installRootFor({ platform: 'linux', isRoot: true, home: '/root' })).toBe('/opt/taskrelay-agent');
    expect(installRootFor({ platform: 'linux', isRoot: false, home: '/home/u' })).toBe('/home/u/.taskrelay-agent');
    expect(installRootFor({ platform: 'darwin', isRoot: false, home: '/Users/u' })).toBe('/Users/u/.taskrelay-agent');
    expect(installRootFor({ platform: 'win32', isRoot: false, home: '/Users/u' })).toBe('/Users/u/.taskrelay-agent');
  });

  it('parseSha256Line：sha256sum 输出行取首字段（大小写归一；畸形 → 空串拒校验）', () => {
    const hex = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
    expect(parseSha256Line(`${hex}  /opt/installer/agent-src.tgz\n`)).toBe(hex);
    expect(parseSha256Line(` ${hex.toUpperCase()}\n`)).toBe(hex);
    expect(parseSha256Line(hex)).toBe(hex);
    expect(parseSha256Line('garbage')).toBe('');
    expect(parseSha256Line('')).toBe('');
    expect(parseSha256Line(undefined)).toBe('');
  });
});

/**
 * manager-install.sh 功能冒烟（T-134 分发链路）：hub 下发 tarball（packages/agent/dist 布局）
 * 经 --src file:// 喂入 → dist 提取到 manager-dist + manager.json 渲染 + taskrelay-manager shim 落 ~/.local/bin。
 * 真实 bash 执行（HOME 隔离临时目录；--no-service 不碰 systemd）。
 */
describe('manager-install.sh（机器级 Manager 安装链路）', () => {
  const SH = join(import.meta.dirname, '../../../deploy/manager-install.sh');

  it('--src hub 布局 tarball → dist 提取 + manager.json + CLI shim（--no-service）', () => {
    const home = mkdtempSync(join(tmpdir(), 'tr-mgr-home-'));
    const stage = mkdtempSync(join(tmpdir(), 'tr-mgr-stage-'));
    // tarball 输出必须在被归档目录外（tar 读到自己增长会 "file changed as we read it" 退出 1）
    const outDir = mkdtempSync(join(tmpdir(), 'tr-mgr-tgz-'));
    try {
      mkdirSync(join(stage, 'packages/agent/dist'), { recursive: true });
      writeFileSync(join(stage, 'packages/agent/dist/manager.js'), '// manager cli\n');
      writeFileSync(join(stage, 'packages/agent/dist/cli.js'), '// worker cli\n');
      const tgz = join(outDir, 'agent-src.tgz');
      execFileSync('tar', ['-czf', tgz, '-C', stage, '.']);
      const out = execFileSync(
        'bash',
        [
          SH,
          '--hub', 'ws://h:8082',
          '--keys', 'lab1=tr_fixture_fixture_fixture_1',
          '--workdirs', 'lab1=/home/u/proj',
          '--src', `file://${tgz}`,
          '--no-service',
        ],
        { env: { ...process.env, HOME: home }, encoding: 'utf8' },
      );
      expect(out).toContain('Manager installed');
      const conf = readFileSync(join(home, '.taskrelay/manager.json'), 'utf8');
      expect(conf).toContain('"label": "lab1"');
      expect(conf).toContain('tr_fixture_fixture_fixture_1');
      expect(conf).toContain('"hub_url": "ws://h:8082"');
      expect(existsSync(join(home, '.taskrelay/manager-dist/manager.js'))).toBe(true);
      expect(existsSync(join(home, '.taskrelay/manager-dist/cli.js'))).toBe(true);
      const shim = join(home, '.local/bin/taskrelay-manager');
      expect(existsSync(shim)).toBe(true);
      expect(readFileSync(shim, 'utf8')).toContain('manager.js');
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(stage, { recursive: true, force: true });
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  it('tarball 布局不匹配（无 dist）→ 明确报错退出（set -euo pipefail 不静默）', () => {
    const home = mkdtempSync(join(tmpdir(), 'tr-mgr-home-'));
    const stage = mkdtempSync(join(tmpdir(), 'tr-mgr-stage-'));
    const outDir = mkdtempSync(join(tmpdir(), 'tr-mgr-tgz-'));
    try {
      writeFileSync(join(stage, 'README'), 'no dist here\n');
      const tgz = join(outDir, 'agent-src.tgz');
      execFileSync('tar', ['-czf', tgz, '-C', stage, '.']);
      expect(() =>
        execFileSync(
          'bash',
          [
            SH,
            '--hub', 'ws://h:8082',
            '--keys', 'lab1=tr_fixture_fixture_fixture_1',
            '--workdirs', 'lab1=/home/u/proj',
            '--src', `file://${tgz}`,
            '--no-service',
          ],
          { env: { ...process.env, HOME: home }, encoding: 'utf8', stdio: 'pipe' },
        ),
      ).toThrow();
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(stage, { recursive: true, force: true });
      rmSync(outDir, { recursive: true, force: true });
    }
  });
});