import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MessageThread } from '../../src/components/MessageThread';
import type { Message } from '../../src/api/types';

/**
 * 消息线程测试（T-129 补）：question 待答复态点选交互 / 终止态禁点；
 * 已答复态只读回顾（方案 A）——标记行保留 + 选项只读可见、点选高亮、自由说明置灰+高亮条目。
 */

const question = (over: Partial<Message> & { id: number }): Message => ({
  task_id: 7,
  author_type: 'agent',
  author_id: null,
  kind: 'question',
  content: '深色主题用哪种蓝色基调？',
  options_json: JSON.stringify(['深蓝', '藏蓝', '灰蓝']),
  meta_json: null,
  created_at: '2026-12-26 10:00:00',
  ...over,
});

const answeredMeta = (value: string | null): string => JSON.stringify({ answered: true, answered_option: value });

describe('MessageThread question 形态', () => {
  it('待答复：选项按钮可点，点选回传选项文本', async () => {
    const user = userEvent.setup();
    const onAnswer = vi.fn(async () => undefined);
    render(<MessageThread messages={[question({ id: 5 })]} terminal={false} onAnswer={onAnswer} onSend={async () => true} />);
    expect(screen.getByTestId('qopt-0')).toHaveTextContent('深蓝');
    expect(screen.getByTestId('qopt-2')).toHaveTextContent('灰蓝');
    await user.click(screen.getByTestId('qopt-1'));
    expect(onAnswer).toHaveBeenCalledWith(expect.objectContaining({ id: 5 }), '藏蓝');
    // 待答复态不渲染只读回顾
    expect(screen.queryByTestId('qrecap-5-opt-0')).toBeNull();
  });

  it('终止态：待答复选项按钮禁点（现状保持）', () => {
    render(<MessageThread messages={[question({ id: 5 })]} terminal onAnswer={async () => undefined} onSend={async () => true} />);
    expect(screen.getByTestId('qopt-0')).toBeDisabled();
    expect(screen.getByTestId('qopt-2')).toBeDisabled();
  });

  it('已答复点选：标记行保留 + 选项只读可见、匹配条目高亮、无按钮语义', () => {
    render(
      <MessageThread
        messages={[question({ id: 5, meta_json: answeredMeta('深蓝') })]}
        terminal={false}
        onAnswer={async () => undefined}
        onSend={async () => true}
      />,
    );
    expect(screen.getByTestId('answered-5')).toHaveTextContent('已答复：深蓝');
    const picked = screen.getByTestId('qrecap-5-opt-0');
    expect(picked).toHaveTextContent('✓ 深蓝');
    expect(picked).toHaveClass('qopt-recap-picked');
    expect(screen.getByTestId('qrecap-5-opt-1')).toHaveTextContent('藏蓝');
    expect(screen.getByTestId('qrecap-5-opt-1')).not.toHaveClass('qopt-recap-picked');
    expect(screen.getByTestId('qrecap-5-opt-2')).not.toHaveClass('qopt-recap-picked');
    expect(screen.queryByTestId('qrecap-5-note')).toBeNull();
    // 只读回顾形态：question 卡内无按钮（不可点击）
    const card = screen.getByTestId('msg-5');
    expect(card.querySelectorAll('button')).toHaveLength(0);
  });

  it('已答复自由输入无匹配：全部选项置灰只读 + 高亮「我的说明」条目（截断 60 字）', () => {
    const long = 'x'.repeat(80);
    render(
      <MessageThread
        messages={[question({ id: 6, meta_json: answeredMeta(long) })]}
        terminal={false}
        onAnswer={async () => undefined}
        onSend={async () => true}
      />,
    );
    for (const i of [0, 1, 2]) {
      expect(screen.getByTestId(`qrecap-6-opt-${i}`)).toHaveClass('qopt-recap-dim');
    }
    const note = screen.getByTestId('qrecap-6-note');
    expect(note).toHaveClass('qopt-recap-note');
    expect(note.textContent).toContain(`✓ 我的说明：${'x'.repeat(60)}…`);
    expect(note.textContent).not.toContain('x'.repeat(61));
  });

  it('已答复无选项：仅标记行，不渲染只读回顾条目', () => {
    render(
      <MessageThread
        messages={[question({ id: 8, options_json: null, meta_json: answeredMeta('都行') })]}
        terminal={false}
        onAnswer={async () => undefined}
        onSend={async () => true}
      />,
    );
    expect(screen.getByTestId('answered-8')).toHaveTextContent('已答复：都行');
    expect(screen.queryByTestId('qrecap-8-opt-0')).toBeNull();
    expect(screen.queryByTestId('qrecap-8-note')).toBeNull();
  });

  it('无选项待答复：「（等待输入答复）」提示（现状保持）', () => {
    render(
      <MessageThread messages={[question({ id: 9, options_json: null })]} terminal={false} onAnswer={async () => undefined} onSend={async () => true} />,
    );
    expect(screen.getByTestId('msg-9')).toHaveTextContent('（等待输入答复）');
  });
});