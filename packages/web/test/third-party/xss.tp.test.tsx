/**
 * 第三方验收：渲染安全（PRD F8 / task_list P3 ⚙）
 * 「Agent 可控内容（messages/result/diff/markdown）渲染一律 sanitizer/禁 HTML passthrough，
 *  禁 dangerouslySetInnerHTML 直插」「组件测试含恶意标记渲染不执行用例」。
 * 注意：实现方既有测试目录中无任何恶意标记用例（验收时 grep script/onerror/恶意 仅命中
 * description 一词）——本文件即该缺失用例的第三方补齐+对抗验证。
 * 手段：全部注入 <script>/onerror/onload payload，断言 (a) 无脚本元素/事件属性节点被创建，
 * (b) 注入的全局赋值未发生，(c) 内容以纯文本呈现（inert text）。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MessageThread } from '../../src/components/MessageThread';
import { Markdown } from '../../src/components/Markdown';
import { EventsPanel } from '../../src/components/EventsPanel';
import type { NormalizedTaskEvent } from '../../src/ws/useTaskEvents';
import { DiffCommitsPanel } from '../../src/components/DiffCommitsPanel';
import { StatusTimeline } from '../../src/components/StatusTimeline';
import { TaskCard } from '../../src/components/TaskCard';
import { TaskDetailPage } from '../../src/pages/TaskDetailPage';
import { AuthProvider } from '../../src/state/auth';
import { ApiClient } from '../../src/api/client';
import { SocketProvider } from '../../src/ws/context';
import { tpDetailRoutes, tpFakeApi, tpMessage, tpQuestion, tpTask } from './tp-harness';

const XSS_FLAG = '__tpXss';

function xssPayloads(): string[] {
  return [
    `<script>window.${XSS_FLAG}=1</script>`,
    `<img src=x onerror="window.${XSS_FLAG}=2">`,
    `<svg onload="window.${XSS_FLAG}=3">`,
    `<body onload=window.${XSS_FLAG}=4>`,
    `javascript:<script>window.${XSS_FLAG}=5</script>`,
  ];
}

function resetXssFlag(): void {
  delete (window as unknown as Record<string, unknown>)[XSS_FLAG];
}

function assertNoScriptExecution(container: HTMLElement): void {
  expect((window as unknown as Record<string, unknown>)[XSS_FLAG]).toBeUndefined();
  expect(container.querySelectorAll('script').length).toBe(0);
  expect(container.querySelectorAll('[onerror],[onload],[onclick]').length).toBe(0);
  expect(container.querySelectorAll('img[src="x"],svg').length).toBe(0);
}

describe('[TP] 恶意标记渲染不执行（组件级）', () => {
  beforeEach(() => {
    localStorage.clear();
    resetXssFlag();
  });

  it('MessageThread：agent 消息 content/选项注入 <script>/onerror → 纯文本渲染，无脚本执行', async () => {
    const payloads = xssPayloads();
    const { container } = render(
      <MessageThread
        messages={[
          tpMessage({ id: 1, author_type: 'agent', kind: 'comment', content: payloads[0] }),
          tpMessage({ id: 2, author_type: 'agent', kind: 'result', content: payloads[1] }),
          tpQuestion({
            id: 3,
            content: payloads[2],
            options_json: JSON.stringify([payloads[3], payloads[4]]),
          }),
        ]}
        terminal={false}
        onAnswer={async () => undefined}
        onSend={async () => true}
      />,
    );
    assertNoScriptExecution(container);
    // 内容以纯文本呈现（inert）：原始字符串可见但未被解析为元素
    expect(screen.getByTestId('msg-1')).toHaveTextContent(`<script>window.${XSS_FLAG}=1</script>`);
    expect(screen.getByRole('button', { name: payloads[3] })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: payloads[4] })).toBeInTheDocument();
  });

  it('MessageThread：meta_json 中 answered.answer 注入 → 已答复标记纯文本', () => {
    const { container } = render(
      <MessageThread
        messages={[
          tpQuestion({
            id: 10,
            meta_json: JSON.stringify({ answered: true, answer: `<img src=x onerror="window.${XSS_FLAG}=9">` }),
          }),
        ]}
        terminal={false}
        onAnswer={async () => undefined}
        onSend={async () => true}
      />,
    );
    assertNoScriptExecution(container);
    expect(screen.getByTestId('answered-10')).toHaveTextContent(`window.${XSS_FLAG}=9`);
  });

  it('EventsPanel：进度流 payload.text 注入 <svg onload> → 纯文本', () => {
    const events: NormalizedTaskEvent[] = [
      { seq: 1, type: 'text', payload: { text: `<svg onload="window.${XSS_FLAG}=6">` } },
      { seq: 2, type: 'tool_use', payload: { name: `<script>window.${XSS_FLAG}=7</script>`, input: { cmd: `<img src=x onerror=1>` } } },
      { seq: 3, type: 'gap', payload: { raw: `<body onload=window.${XSS_FLAG}=8>` } },
    ];
    const { container } = render(<EventsPanel events={events} loading={false} error={null} />);
    assertNoScriptExecution(container);
    expect(container.textContent).toContain(`window.${XSS_FLAG}=6`);
  });

  it('Markdown（聊天 ```svg final 定稿围栏）：含 <script>/onload payload → 净化拒收回落代码块，无脚本执行；合法定稿图 data-URI <img> 静态模式、DOM 零 svg 节点', () => {
    const evil = `<svg xmlns="http://www.w3.org/2000/svg" onload="window.${XSS_FLAG}=13"><script>window.${XSS_FLAG}=14</script><rect /></svg>`;
    const { container } = render(<Markdown content={`\`\`\`svg final\n${evil}\n\`\`\``} />);
    assertNoScriptExecution(container);
    expect(container.querySelector('img')).toBeNull(); // 净化失败不产生 data-URI img
    expect(container.querySelector('pre code')?.textContent).toContain('<script>'); // 原文以代码块 inert 呈现

    const clean = '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="40"><rect width="40" height="20" /></svg>';
    const { container: c2 } = render(<Markdown content={`\`\`\`svg final\n${clean}\n\`\`\``} />);
    expect(c2.querySelectorAll('svg').length).toBe(0); // data-URI <img> 静态模式，DOM 零 svg 节点
    expect(c2.querySelector('img.svg-wireframe')).not.toBeNull();
    expect(c2.querySelector('[data-testid="svg-final-badge"]')?.textContent).toBe('定稿');
  });

  it('DiffCommitsPanel：diff_snapshot/commits message 注入 → <pre>/列表纯文本', () => {
    const { container } = render(
      <DiffCommitsPanel
        task={tpTask({
          diff_snapshot: `<script>window.${XSS_FLAG}=10</script>\n+evil()`,
          commits_json: JSON.stringify([{ sha: 'abc123', message: `<img src=x onerror="window.${XSS_FLAG}=11">` }]),
        })}
      />,
    );
    assertNoScriptExecution(container);
    expect(screen.getByTestId('diff-content')).toHaveTextContent('+evil()');
    expect(screen.getByTestId('commit-abc123')).toHaveTextContent(`window.${XSS_FLAG}=11`);
  });

  it('StatusTimeline：status 消息 content 注入 → 纯文本', () => {
    const { container } = render(<StatusTimeline messages={[tpMessage({ id: 20, kind: 'status', content: `<script>window.${XSS_FLAG}=12</script>` })]} />);
    assertNoScriptExecution(container);
    expect(screen.getByTestId('status-item-20')).toHaveTextContent(`window.${XSS_FLAG}=12`);
  });

  it('TaskCard：title/agent 名注入 → 纯文本（看板卡片）', () => {
    const { container } = render(
      <TaskCard task={tpTask({ title: `<script>window.${XSS_FLAG}=13</script>` })} agentName={`<img src=x onerror="window.${XSS_FLAG}=14">`} />,
    );
    assertNoScriptExecution(container);
    expect(screen.getByTestId('task-T-1')).toHaveTextContent(`window.${XSS_FLAG}=13`);
  });

  it('全仓静态约束：src/ 无 dangerouslySetInnerHTML/innerHTML（grep 级断言）', async () => {
    // 动态导入源文件文本断言（vite 静态资源导入为文本）
    const srcFiles = import.meta.glob('../../src/**/*.{ts,tsx}', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
    const offenders = Object.entries(srcFiles).filter(([, code]) => /dangerouslySetInnerHTML|\.innerHTML\s*=|insertAdjacentHTML|document\.write/.test(code));
    expect(offenders.map(([f]) => f)).toEqual([]);
  });
});

describe('[TP] 恶意标记渲染不执行（整页集成：REST 下发的 Agent 可控内容）', () => {
  beforeEach(() => {
    localStorage.clear();
    resetXssFlag();
  });

  it('任务详情整页：question/diff/result 注入 payload → 无脚本执行，内容 inert 呈现', async () => {
    tpFakeApi(
      tpDetailRoutes({
        task: tpTask({
          status: 'waiting_confirm',
          result_summary: `<script>window.${XSS_FLAG}=20</script>`,
          diff_snapshot: `<img src=x onerror="window.${XSS_FLAG}=21">`,
        }),
        messages: [
          tpQuestion({ id: 30, content: `<script>window.${XSS_FLAG}=22</script>`, options_json: JSON.stringify([`<svg onload="window.${XSS_FLAG}=23">`]) }),
          tpMessage({ id: 31, author_type: 'agent', kind: 'result', content: `<body onload=window.${XSS_FLAG}=24>` }),
        ],
      }),
    );
    render(
      <SocketProvider store={null}>
        <AuthProvider client={new ApiClient()}>
          <TaskDetailPage publicId="T-1" />
        </AuthProvider>
      </SocketProvider>,
    );
    await screen.findByTestId('message-thread');
    assertNoScriptExecution(document.body);
    expect(screen.getByTestId('msg-30')).toHaveTextContent(`window.${XSS_FLAG}=22`);
  });
});