import { describe, expect, it } from 'vitest';
import { buildConnectPrompt, buildManagerCommand, hubHttpBase, managerKeyLabel, PROMPT_TEMPLATE } from '../src/connectPrompt';

const INPUT = {
  token: 'tr_x_1',
  httpBase: 'http://h:8081',
  wsUrl: 'ws://h:8081',
  projectId: 3,
  workdir: '/home/u/proj',
  agentId: 7,
  agentName: 'ag7',
};

describe('buildConnectPrompt', () => {
  it('含预填参数：token/hub/install.mjs/project-id/workdir/agent 标识', () => {
    const p = buildConnectPrompt(INPUT);
    expect(p).toContain('tr_x_1');
    expect(p).toContain('http://h:8081/install.mjs');
    expect(p).toContain('--hub ws://h:8081');
    expect(p).toContain('--project-id 3');
    expect(p).toContain('--workdir /home/u/proj');
    expect(p).toContain('agent #7');
    expect(p).toContain('ag7');
    expect(p).toContain('agent 进程本身不以 root 运行');
  });

  it('含执行器说明、第三方模型网关变量与 --no-service 自定义监控路径', () => {
    const p = buildConnectPrompt(INPUT);
    expect(p).toContain('Claude Code CLI');
    expect(p).toContain('executor_backend');
    expect(p).toContain('anthropic.env');
    expect(p).toContain('--no-service');
  });

  it('高级项指向 Web agent 编辑而非命令行参数', () => {
    const p = buildConnectPrompt(INPUT);
    expect(p).toContain('Agents');
    expect(p).toContain('中枢加密存储');
    expect(p).not.toContain('--claude-settings');
    expect(p).not.toContain('claude_skills');
    expect(p).not.toContain('--env-file');
  });

  it('PROMPT_TEMPLATE 为占位符版（主界面展示用），端口对齐 all-in-one 缺省 8082', () => {
    expect(PROMPT_TEMPLATE).toContain('<Agent Key>');
    expect(PROMPT_TEMPLATE).toContain('<project ID>');
    expect(PROMPT_TEMPLATE).toContain('<workdir>');
    expect(PROMPT_TEMPLATE).toContain('install.mjs');
    expect(PROMPT_TEMPLATE).toContain('http://<hub-host>:8082');
    expect(PROMPT_TEMPLATE).not.toContain('8081');
  });

  it('form 缺省 / single → 单 Agent 分支（不含 Manager 内容）', () => {
    const p = buildConnectPrompt(INPUT);
    const s = buildConnectPrompt({ ...INPUT, form: 'single' });
    expect(s).toBe(p);
    expect(p).toContain('install.mjs');
    expect(p).not.toContain('manager-install.sh');
    expect(p).not.toContain('taskrelay-manager');
  });

  it('含三 OS 自启验证步骤与安全约束', () => {
    const p = buildConnectPrompt(INPUT);
    expect(p).toContain('systemctl');
    expect(p).toContain('launchctl');
    expect(p).toContain('schtasks');
    expect(p).toContain('不要');
  });
});

describe('buildConnectPrompt · manager 形态（T-134 双形态）', () => {
  const M = { ...INPUT, form: 'manager' as const };

  it('含 Manager 安装链路：manager-install.sh 分发 + tarball 预下载 + file:// 喂 --src', () => {
    const p = buildConnectPrompt(M);
    expect(p).toContain('机器级 Manager');
    expect(p).toContain('http://h:8081/install/manager-install.sh');
    expect(p).toContain('http://h:8081/install/agent-src.tgz');
    expect(p).toContain('bash /tmp/manager-install.sh --hub ws://h:8081');
    expect(p).toContain('--keys "agent-7=tr_x_1"');
    expect(p).toContain('--workdirs "agent-7=/home/u/proj"');
    expect(p).toContain('--src file:///tmp/agent-src.tgz');
    // 单 Agent 分支内容不混入
    expect(p).not.toContain('install.mjs');
  });

  it('含已有 Manager 增量注入分支（--add-key）与上线对账验证', () => {
    const p = buildConnectPrompt(M);
    expect(p).toContain('taskrelay-manager --add-key agent-7 tr_x_1');
    expect(p).toContain('manager.json');
    expect(p).toContain('对账');
    expect(p).toContain('systemctl --user status taskrelay-manager');
  });

  it('含升级/对账/key 生命周期/worktree 并行治理说明与平台约束', () => {
    const p = buildConnectPrompt(M);
    expect(p).toContain('升级通道');
    expect(p).toContain('60s');
    expect(p).toContain('--remove-key');
    expect(p).toContain('worktree');
    expect(p).toContain('Linux');
    expect(p).toContain('bypassPermissions 不是沙箱');
  });

  it('label 可自定义覆盖（缺省 agent-<id>）', () => {
    const p = buildConnectPrompt({ ...M, label: 'my-box' });
    expect(p).toContain('--keys "my-box=tr_x_1"');
    expect(p).not.toContain('agent-7=');
    expect(managerKeyLabel(42)).toBe('agent-42');
  });

  it('buildManagerCommand 与提示词内命令同源（弹窗复制区复用）', () => {
    const cmd = buildManagerCommand(M);
    expect(cmd).toContain('/install/manager-install.sh');
    expect(cmd).toContain('--keys "agent-7=tr_x_1"');
    expect(cmd.split('\n')).toHaveLength(6);
  });

  it('https 基址随 httpBase 正确携带 scheme', () => {
    const p = buildConnectPrompt({ ...M, httpBase: 'https://h:8443', wsUrl: 'wss://h:8443' });
    expect(p).toContain('https://h:8443/install/manager-install.sh');
    expect(p).toContain('--hub wss://h:8443');
    expect(p).not.toContain('http://h:8443');
  });
});

describe('hubHttpBase', () => {
  it('https 页面 → https 基址（TLS 入口下 install.mjs 可下载）', () => {
    expect(hubHttpBase('https:', '47.94.48.220')).toBe('https://47.94.48.220');
    expect(hubHttpBase('https:', 'hub.example.com:8443')).toBe('https://hub.example.com:8443');
  });

  it('http 页面（本地开发）→ http 基址，不误伤明文入口', () => {
    expect(hubHttpBase('http:', 'localhost:8081')).toBe('http://localhost:8081');
  });

  it('其他协议回退 http', () => {
    expect(hubHttpBase('file:', 'h')).toBe('http://h');
  });

  it('生成的接入提示词随 httpBase 携带正确 scheme', () => {
    const p = buildConnectPrompt({ ...INPUT, httpBase: 'https://h:8443' });
    expect(p).toContain('https://h:8443/install.mjs');
    expect(p).toContain('--src https://h:8443');
    expect(p).not.toContain('http://h:8443');
  });
});
