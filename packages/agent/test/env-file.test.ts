import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadEnvFile, parseEnvFile } from '../src/env-file';

describe('parseEnvFile', () => {
  it('解析 KEY=VALUE、引号值、注释与空行；跳过非法行', () => {
    const map = parseEnvFile(
      [
        '# comment line',
        'ANTHROPIC_API_KEY=sk-ant-123',
        'ANTHROPIC_BASE_URL="https://gw.example.com"',
        "SINGLE='v'",
        '',
        'bad line without equals',
        '1BAD=x',
      ].join('\n'),
    );
    expect(map).toEqual({
      ANTHROPIC_API_KEY: 'sk-ant-123',
      ANTHROPIC_BASE_URL: 'https://gw.example.com',
      SINGLE: 'v',
    });
  });
});

describe('loadEnvFile', () => {
  it('文件缺失 → 空对象', () => {
    expect(loadEnvFile(mkdtempSync(join(tmpdir(), 'tr-env-')))).toEqual({});
  });

  it('读取 confDir/anthropic.env', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tr-env-'));
    writeFileSync(join(dir, 'anthropic.env'), 'ANTHROPIC_API_KEY=sk-x\n');
    expect(loadEnvFile(dir)).toEqual({ ANTHROPIC_API_KEY: 'sk-x' });
  });
});