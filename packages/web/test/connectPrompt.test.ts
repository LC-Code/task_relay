import { describe, expect, it } from 'vitest';
import { buildConnectPrompt, hubHttpBase, PROMPT_TEMPLATE } from '../src/connectPrompt';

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

  it('PROMPT_TEMPLATE 为占位符版（主界面展示用）', () => {
    expect(PROMPT_TEMPLATE).toContain('<Agent Key>');
    expect(PROMPT_TEMPLATE).toContain('<project ID>');
    expect(PROMPT_TEMPLATE).toContain('<workdir>');
    expect(PROMPT_TEMPLATE).toContain('install.mjs');
  });

  it('含三 OS 自启验证步骤与安全约束', () => {
    const p = buildConnectPrompt(INPUT);
    expect(p).toContain('systemctl');
    expect(p).toContain('launchctl');
    expect(p).toContain('schtasks');
    expect(p).toContain('不要');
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
