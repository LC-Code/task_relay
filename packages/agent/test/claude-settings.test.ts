import { describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { materializeClaudeSettings } from '../src/claude-settings';

function mk(): string {
  return mkdtempSync(join(tmpdir(), 'tr-cs-'));
}

describe('materializeClaudeSettings', () => {
  it('源文件缺失 → no-op reason=source_missing', () => {
    const r = materializeClaudeSettings(join(mk(), 'nope.json'), mk());
    expect(r).toMatchObject({ materialized: false, reason: 'source_missing' });
  });

  it('非法 JSON → no-op reason=invalid_json', () => {
    const d = mk();
    const src = join(d, 's.json');
    writeFileSync(src, '{bad');
    expect(materializeClaudeSettings(src, mk()).reason).toBe('invalid_json');
  });

  it('有效 JSON → 原子写入 <root>/.claude/settings.json（自管路径，不碰用户 settings）', () => {
    const d = mk();
    const root = mk();
    const src = join(d, 'setting-qwen.json');
    writeFileSync(src, JSON.stringify({ model: 'qwen-max', permissions: { allow: ['Bash'] } }));
    const r = materializeClaudeSettings(src, root);
    expect(r.materialized).toBe(true);
    expect(readFileSync(join(root, '.claude', 'settings.json'), 'utf8')).toContain('qwen-max');
    // 自管路径无需备份产物
    expect(existsSync(join(root, '.claude', 'settings.json.pre-taskrelay'))).toBe(false);
  });

  it('幂等：重复物化内容稳定且不产生残留临时文件', () => {
    const d = mk();
    const root = mk();
    const src = join(d, 's.json');
    writeFileSync(src, '{"model":"x"}');
    materializeClaudeSettings(src, root);
    materializeClaudeSettings(src, root);
    expect(readFileSync(join(root, '.claude', 'settings.json'), 'utf8')).toContain('"x"');
    expect(readdirSync(join(root, '.claude'))).toEqual(['settings.json']);
  });
});