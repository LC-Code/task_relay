import type { Agent, Artifact, Message, Notification, Project, Schedule, Task, TaskEvent, AuditLog } from '../../src/api/types';

export function notification(over: Partial<Notification> = {}): Notification {
  return {
    id: 1,
    type: 'task_done',
    task_public_id: 'T-1',
    task_title: '任务标题',
    body: '结果摘要摘录',
    read_at: null,
    created_at: '2026-12-21T08:00:00.000Z',
    ...over,
  };
}

export function project(over: Partial<Project> = {}): Project {
  return {
    id: 1,
    user_id: 1,
    name: 'proj-a',
    repo_path: '/srv/repos/a',
    base_branch: 'main',
    color: '#22c55e',
    description: null,
    created_at: '2026-12-01T00:00:00.000Z',
    ...over,
  };
}

export function agent(over: Partial<Agent> = {}): Agent {
  return {
    id: 10,
    user_id: 1,
    project_id: 1,
    name: 'agent-one',
    description: null,
    location: 'host-a',
    executor_type: 'claude',
    key_mask: 'tr_abc…cdef',
    allowed_workdirs: '[]',
    max_concurrency: 1,
    workdir: null,
    permission_mode: 'bypass',
    status: 'online',
    last_seen_at: '2026-12-18T00:00:00.000Z',
    version: '0.1.0',
    done_count: 3,
    created_at: '2026-12-01T00:00:00.000Z',
    ...over,
  };
}

export function task(over: Partial<Task> = {}): Task {
  return {
    id: 100,
    public_id: 'T-1',
    user_id: 1,
    project_id: 1,
    agent_id: null,
    schedule_id: null,
    followup_of: null,
    parent_source: null,
    kind: 'task',
    title: '示例任务',
    description: null,
    priority: 'medium',
    status: 'pending',
    timeout_s: null,
    max_budget_usd: null,
    auto_commit_push: 0,
    session_id: null,
    result_summary: null,
    error: null,
    tokens_in: null,
    tokens_out: null,
    cost_usd: null,
    num_turns: null,
    model_usage_json: null,
    diff_snapshot: null,
    commits_json: null,
    archived_at: null,
    starred_at: null,
    created_at: '2026-12-18T00:00:00.000Z',
    assigned_at: null,
    started_at: null,
    finished_at: null,
    ...over,
  };
}

export function message(over: Partial<Message> = {}): Message {
  return {
    id: 500,
    task_id: 100,
    author_type: 'agent',
    author_id: null,
    kind: 'comment',
    content: '你好',
    options_json: null,
    meta_json: null,
    created_at: '2026-12-18T00:00:00.000Z',
    ...over,
  };
}

export function questionMessage(over: Partial<Message> = {}): Message {
  return message({
    id: 501,
    author_type: 'agent',
    kind: 'question',
    content: '选择哪个方案？',
    options_json: JSON.stringify(['方案A', '方案B']),
    ...over,
  });
}

export function taskEvent(over: Partial<TaskEvent> = {}): TaskEvent {
  return {
    id: 900,
    task_id: 100,
    seq: 1,
    type: 'text',
    payload: JSON.stringify({ text: '开始执行' }),
    created_at: '2026-12-18T00:00:00.000Z',
    ...over,
  };
}

export function artifact(over: Partial<Artifact> = {}): Artifact {
  return {
    id: 300,
    task_id: 100,
    user_id: 1,
    filename: 'shot.png',
    title: null,
    kind: 'screenshot',
    mime_type: 'image/png',
    size: 2048,
    storage_path: 'artifacts/1/shot.png',
    sha256: 'a'.repeat(64),
    created_at: '2026-12-18T00:00:00.000Z',
    ...over,
  };
}

export function schedule(over: Partial<Schedule> = {}): Schedule {
  return {
    id: 20,
    user_id: 1,
    project_id: 1,
    agent_id: null,
    name: 'nightly',
    cron: '0 2 * * *',
    timezone: 'Asia/Shanghai',
    prompt_template: '跑一遍回归',
    enabled: 1,
    last_run_at: null,
    next_run_at: null,
    created_at: '2026-12-01T00:00:00.000Z',
    ...over,
  };
}

export function auditLog(over: Partial<AuditLog> = {}): AuditLog {
  return {
    id: 40,
    actor_id: 1,
    actor_type: 'user',
    action: 'login',
    target: '1',
    ip: '127.0.0.1',
    ts: '2026-12-18T00:00:00.000Z',
    ...over,
  };
}