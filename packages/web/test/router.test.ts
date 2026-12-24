import { describe, expect, it } from 'vitest';
import { parseRoute } from '../src/router';

describe('parseRoute', () => {
  it('空 hash → board', () => {
    expect(parseRoute('')).toEqual({ name: 'board' });
    expect(parseRoute('#')).toEqual({ name: 'board' });
    expect(parseRoute('#/')).toEqual({ name: 'board' });
    expect(parseRoute('#/board')).toEqual({ name: 'board' });
  });

  it('login/register', () => {
    expect(parseRoute('#/login')).toEqual({ name: 'login' });
    expect(parseRoute('#/register')).toEqual({ name: 'register' });
  });

  it('任务详情带 publicId 参数', () => {
    expect(parseRoute('#/task/T-42')).toEqual({ name: 'task', params: { publicId: 'T-42' } });
  });

  it('资源页', () => {
    expect(parseRoute('#/agents')).toEqual({ name: 'agents' });
    expect(parseRoute('#/projects')).toEqual({ name: 'projects' });
    expect(parseRoute('#/schedules')).toEqual({ name: 'schedules' });
    expect(parseRoute('#/admin')).toEqual({ name: 'admin' });
    expect(parseRoute('#/archive')).toEqual({ name: 'archive' });
  });

  it('通知中心页（系统通知模块）', () => {
    expect(parseRoute('#/notifications')).toEqual({ name: 'notifications' });
    expect(parseRoute('#/notifications/x')).toEqual({ name: 'notfound' });
  });

  it('移动端「我的」页（App 壳 Tab 路由）', () => {
    expect(parseRoute('#/more')).toEqual({ name: 'more' });
    expect(parseRoute('#/more/x')).toEqual({ name: 'notfound' });
  });

  it('未知路由 → notfound', () => {
    expect(parseRoute('#/nope')).toEqual({ name: 'notfound' });
    expect(parseRoute('#/task/')).toEqual({ name: 'notfound' });
    expect(parseRoute('#/archive/x')).toEqual({ name: 'notfound' });
  });
});