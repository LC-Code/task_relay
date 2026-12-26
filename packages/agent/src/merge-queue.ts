import { spawn } from 'node:child_process';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { commitPendingChanges, headSha, isNonFastForwardRejection } from './git.js';

const run = promisify(execFile);

/**
 * Agent 侧合并队列（T-114 单 Agent 多任务并行·合并与冲突全自动收敛）：
 * 任务执行完 → 入队（串行出队）→ 集成提交 → rebase 到最新基座 origin/<merge_branch>
 * → 冲突由原 Agent 会话（resume 原 session_id，带完整变更意图上下文）解决 → test_command
 * 测试门 → ff 推送 origin/<merge_branch> 成功才出队；任务保持 running 至推送成功（终态由
 * runner 的 complete/fail 帧收口，不加状态机新态），合并进度走任务线程 status 事件。
 *
 * 跨 Agent 串行：以 git remote 为全局串行点——ff 推送被拒（non-fast-forward，他 Agent 先落地）
 * → fetch → rebase 新基座再调整 → 重试；零新协议。调整轮次 ≤ MERGE_MAX_ADJUST（K=2），
 * 耗尽落人工兜底（fail 帧 detail 附完整上下文：双方提交列表、冲突文件、重试记录、worktree 路径）。
 */

/** 冲突/测试调整轮次上限（K=2）：首次合入之外最多 2 轮「会话内解决 + 测试门」调整 */
export const MERGE_MAX_ADJUST = 2;
/** 测试门超时（ms）：test_command 失控保护（超时 SIGKILL 判红） */
export const TEST_GATE_TIMEOUT_MS = 600_000;
/** 冲突解决/测试调整会话超时（ms）：单轮原会话 run 的墙钟上限 */
export const RESOLVE_RUN_TIMEOUT_MS = 1_800_000;
/** 上下文回填截断（尾段字节）：rebase 日志/测试输出进 prompt 与人工兜底 detail 的尾部预算 */
const CONTEXT_TAIL_MAX = 4000;
/** 测试门输出缓冲上限（保尾段）：长测试日志防内存膨胀 */
const TEST_OUTPUT_CAP = 131_072;
/** skip 链推进上限（补丁已应用等非冲突停留场景）：防异常状态死循环 */
const SKIP_CHAIN_MAX = 10;
/** 人工兜底 detail 封顶（tasks.error 列体积防御） */
const MANUAL_DETAIL_MAX = 20_000;

export interface MergeJob {
  /** 任务 public_id（T-<n>） */
  taskId: string;
  /** 主仓路径（worktree 管理命令 cwd） */
  mainRepo: string;
  /** 任务 worktree 路径（集成操作 cwd） */
  worktree: string;
  /** 任务分支 taskrelay/<task_id>（独立分支避免并行直推合入分支互撞） */
  branch: string;
  /** 合入分支有效值（hub 下发 merge_branch ?? base_branch；切点=落点单主干） */
  mergeBranch: string;
  /** 项目级测试门命令（缺省跳过测试门） */
  testCommand?: string;
  /** 原任务 CLI 会话 id（冲突解决/测试调整 run resume——带变更意图上下文） */
  sessionId?: string | null;
  /** 本任务结果摘要摘录（人工兜底上下文回填） */
  resultExcerpt?: string;
  /** 取消信号（runner abortController.signal）：阶段边界检查 + 解决会话/测试门联动中止 */
  signal?: AbortSignal;
  /** 冲突解决/测试调整会话工厂（cli.ts 接线 makeQuery：任务通道同权限模式/机器级选项） */
  resolveQuery: (input: {
    prompt: string;
    cwd: string;
    resume?: string;
    abortController: AbortController;
  }) => AsyncGenerator<unknown>;
  /** 合并进度事件（任务线程 status 事件；phase ∈ merge_status/merge_conflict/merge_test_failed/merge_done） */
  sendEvent: (phase: string, text: string) => void;
  log?: (msg: string) => void;
}

export interface MergeOutcome {
  ok: boolean;
  /** 落地提交 sha（ok=true 且有任务提交；无任务变更 → undefined） */
  sha?: string;
  /** 失败子类（ok=false，日志/diagnostic 用）：merge_commit_failed / merge_rebase_failed /
   *  merge_push_failed / merge_exhausted / merge_aborted。fail 帧 reason 统一 internal_error
   *  （FAIL_REASONS 第三方审计钉死不新增枚举），子类经 detail 首行标签携带 */
  reason?: string;
  /** 失败 detail（人工兜底完整上下文；runner 原样入 fail 帧 detail → tasks.error） */
  detail?: string;
}

interface GitRes {
  ok: boolean;
  out: string;
}

async function gitRes(cwd: string, args: string[]): Promise<GitRes> {
  try {
    const { stdout } = await run('git', args, { cwd, maxBuffer: 16 * 1024 * 1024 });
    return { ok: true, out: stdout };
  } catch (err) {
    const e = err as { message?: string; stdout?: string; stderr?: string };
    return { ok: false, out: `${e.message ?? ''}\n${e.stdout ?? ''}\n${e.stderr ?? ''}`.trim() };
  }
}

const tail = (s: string, max: number = CONTEXT_TAIL_MAX): string => (s.length > max ? s.slice(-max) : s);

/** rebase 是否进行中（.git/rebase-merge 目录存在；rev-parse --git-path 相对/绝对皆兼容） */
async function rebaseInProgress(wt: string): Promise<boolean> {
  try {
    const p = (await gitRes(wt, ['rev-parse', '--git-path', 'rebase-merge'])).out.trim();
    return p.length > 0 && existsSync(resolve(wt, p));
  } catch {
    return false;
  }
}

/** 未合并（冲突）文件清单（rebase/merge 冲突态判别） */
async function unmergedFiles(wt: string): Promise<string[]> {
  const r = await gitRes(wt, ['diff', '--name-only', '--diff-filter=U']);
  return r.ok ? r.out.split('\n').filter((s) => s.length > 0) : [];
}

/**
 * 冲突解决/测试调整会话（原任务 session resume——它最清楚自己改动的意图）。
 * 消息仅消费不转发任务线程（合并内部 run；进度由 phase 事件表达）；
 * 自有墙钟超时 + 外部取消信号联动 abort。
 */
async function runResolveSession(job: MergeJob, prompt: string): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), RESOLVE_RUN_TIMEOUT_MS);
  const onAbort = (): void => controller.abort();
  job.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const stream = job.resolveQuery({
      prompt,
      cwd: job.worktree,
      ...(job.sessionId ? { resume: job.sessionId } : {}),
      abortController: controller,
    });
    let sawResult = false;
    for await (const msg of stream) {
      const m = msg as { type?: string } | null;
      if (m?.type === 'result') sawResult = true;
    }
    if (!sawResult) job.log?.('解决会话未见 result 消息（中止/异常退出）');
  } catch (err) {
    job.log?.(`解决会话异常结束: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    clearTimeout(timer);
    job.signal?.removeEventListener('abort', onAbort);
  }
}

/** 测试门执行（shell 语义；输出保尾段防膨胀；超时/信号 SIGKILL 判红） */
async function runTestGate(
  worktree: string,
  command: string,
  signal?: AbortSignal,
): Promise<{ red: boolean; code: number | null; output: string }> {
  return new Promise((resolvePromise) => {
    let out = '';
    let settled = false;
    const child = spawn(command, { cwd: worktree, shell: true, killSignal: 'SIGKILL', timeout: TEST_GATE_TIMEOUT_MS });
    const collect = (d: Buffer): void => {
      out += d.toString('utf8');
      if (out.length > TEST_OUTPUT_CAP) out = out.slice(-Math.floor(TEST_OUTPUT_CAP / 2)); // 保尾段
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    const onAbort = (): void => {
      child.kill('SIGKILL');
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    const done = (red: boolean, code: number | null): void => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      resolvePromise({ red, code, output: tail(out) });
    };
    child.on('error', (err) => done(true, null));
    child.on('close', (code) => done(code !== 0, code));
  });
}

function buildConflictPrompt(job: MergeJob, files: string[]): string {
  return [
    `【TaskRelay 合并冲突解决】任务 ${job.taskId} 已执行完毕进入合并队列，将任务分支 ${job.branch} rebase 到最新基座 origin/${job.mergeBranch} 时发生冲突。`,
    '你是本任务的原始执行会话，拥有本次改动的完整意图上下文。',
    '冲突文件（含 <<<<<<< / ======= / >>>>>>> 冲突标记）：',
    ...files.map((f) => `- ${f}`),
    '',
    '请在工作区完成冲突解决：',
    `1. 读取冲突文件，理解双方意图——rebase 标记语义：HEAD 一侧 = 最新基座（已合入 origin/${job.mergeBranch} 的变更），任务提交一侧 = 本任务的变更；解决时保全双方意图（任务变更通常叠加在基座新变更之上）；`,
    '2. 编辑文件消除全部冲突标记，正确融合双方变更；',
    '3. 完成后执行 `git add <已解决文件>` 与 `git rebase --continue` 完成 rebase（提交信息保持默认）；',
    '4. 只改与冲突相关的文件，不引入无关变更；不要执行 push（平台统一推送）。',
  ].join('\n');
}

function buildTestFixPrompt(job: MergeJob, test: { code: number | null; output: string }): string {
  return [
    `【TaskRelay 测试门未通过】任务 ${job.taskId} 的合并 rebase 已完成，但项目测试门失败。`,
    `命令：${job.testCommand}`,
    `退出码：${test.code ?? '超时/被杀'}`,
    '输出尾部：',
    test.output,
    '',
    '请在工作区做最小修复使测试通过（可自行运行测试验证）；不引入无关变更。',
    '修复后保存文件即可——平台会自动提交并继续合并流程（不要手动 commit/push）。',
  ].join('\n');
}

/** 人工兜底 detail：完整上下文（双方提交列表、冲突/状态现场、重试记录、摘要摘录、处置建议） */
async function manualFallback(job: MergeJob, attemptsLog: string[], extra: string[]): Promise<MergeOutcome> {
  const taskLog = await gitRes(job.worktree, ['log', '--oneline', '-20', 'HEAD']);
  const baseLog = await gitRes(job.worktree, ['log', '--oneline', '-10', `origin/${job.mergeBranch}`]);
  const status = await gitRes(job.worktree, ['status', '--porcelain']);
  const detail = [
    '【合并未收敛 → 人工兜底】自动收敛（首次 + 至多 2 轮调整）未成功，需人工裁决。',
    `任务分支：${job.branch}（worktree 保留于 ${job.worktree}，变更未丢失）`,
    `合入分支：origin/${job.mergeBranch}（切点=落点单主干）`,
    ...extra,
    taskLog.ok && taskLog.out.trim().length > 0 ? `本任务侧提交（HEAD 起）：\n${taskLog.out.trim()}` : '',
    baseLog.ok && baseLog.out.trim().length > 0 ? `基座侧最近提交（origin/${job.mergeBranch}）：\n${baseLog.out.trim()}` : '',
    status.ok && status.out.trim().length > 0 ? `工作区现场（git status）：\n${status.out.trim()}` : '',
    attemptsLog.length > 0 ? `重试记录：\n${attemptsLog.map((l) => `- ${l}`).join('\n')}` : '',
    job.resultExcerpt ? `本任务摘要摘录：\n${job.resultExcerpt}` : '',
    [
      '人工处置建议：',
      `1. 进入 ${job.worktree}，执行 git rebase origin/${job.mergeBranch} 并解决冲突；`,
      job.testCommand ? `2. 运行测试门：${job.testCommand}；` : '2.（项目未配置测试门）',
      `3. git push origin HEAD:refs/heads/${job.mergeBranch}；`,
      '4. 完成后在平台 requeue 本任务复核或人工标记处置完毕。',
    ].join('\n'),
  ]
    .filter((s) => s.length > 0)
    .join('\n');
  return { ok: false, reason: 'merge_exhausted', detail: detail.slice(0, MANUAL_DETAIL_MAX) };
}

type RebaseOutcome =
  | { kind: 'clean' } /** rebase 完成无冲突（含 skip 链推进完成） */
  | { kind: 'resolved' } /** 冲突经原会话解决且 rebase 完成 */
  | { kind: 'retry' } /** 本轮解决未完成：残留状态已清理，下一轮从干净状态重试 */
  | { kind: 'exhausted_manual'; context: string[] } /** 轮次耗尽 → 人工兜底 */
  | { kind: 'hard_error'; detail: string }; /** 非冲突错误 → 定态失败 */

/**
 * rebase 任务分支到 origin/<merge_branch>（基座漂移再调整）。三分支收敛：
 * ① 冲突（unmerged 文件）→ 轮次未尽则原会话解决 + 验证 rebase 完成；
 * ② 非冲突停留（补丁已应用等）→ skip 链推进（上限 SKIP_CHAIN_MAX）；
 * ③ 其余失败 → hard_error（引用缺失/仓库异常）。
 */
async function advanceRebase(job: MergeJob, wt: string, attempt: number, attemptsLog: string[]): Promise<RebaseOutcome> {
  const rebase = await gitRes(wt, ['rebase', `origin/${job.mergeBranch}`]);
  if (rebase.ok) return { kind: 'clean' };
  let unmerged = await unmergedFiles(wt);
  if (unmerged.length === 0 && (await rebaseInProgress(wt))) {
    for (let i = 0; i < SKIP_CHAIN_MAX && (await rebaseInProgress(wt)); i++) {
      const skip = await gitRes(wt, ['rebase', '--skip']);
      if (!skip.ok) break;
      unmerged = await unmergedFiles(wt);
      if (unmerged.length > 0) break; // skip 推进中出现冲突 → 交冲突分支
    }
    if (!(await rebaseInProgress(wt)) && (await unmergedFiles(wt)).length === 0) return { kind: 'clean' };
    unmerged = await unmergedFiles(wt);
  }
  if (unmerged.length > 0) {
    if (attempt === MERGE_MAX_ADJUST) {
      // 人工兜底前清理 rebase 残留状态：留干净现场（人工按处置建议从头 rebase，
      // 而非面对半程冲突态；上下文中的冲突文件清单/日志已固化进 detail）
      if (await rebaseInProgress(wt)) await gitRes(wt, ['rebase', '--abort']);
      return {
        kind: 'exhausted_manual',
        context: [`冲突文件：${unmerged.join('、')}`, `rebase 日志尾部：\n${tail(rebase.out, 1500)}`],
      };
    }
    job.sendEvent(
      'merge_conflict',
      `合并冲突（${unmerged.length} 个文件），原会话正带上下文解决：${unmerged.slice(0, 10).join('、')}`,
    );
    attemptsLog.push(`第 ${attempt + 1} 轮：rebase 冲突（${unmerged.length} 文件）→ 原会话解决`);
    await runResolveSession(job, buildConflictPrompt(job, unmerged));
    if ((await unmergedFiles(wt)).length > 0 || (await rebaseInProgress(wt))) {
      // 解决会话未完成 rebase：清理残留状态（abort 回到 rebase 前），本轮记失败下一轮重试
      if (await rebaseInProgress(wt)) await gitRes(wt, ['rebase', '--abort']);
      attemptsLog.push(`第 ${attempt + 1} 轮：解决会话未完成 rebase（残留已清理，将重试）`);
      job.log?.(`rebase 未完成（任务 ${job.taskId}），清理残留后重试`);
      return { kind: 'retry' };
    }
    job.sendEvent('merge_status', '冲突已解决，rebase 落到最新基座');
    return { kind: 'resolved' };
  }
  if (await rebaseInProgress(wt)) {
    await gitRes(wt, ['rebase', '--abort']);
    return { kind: 'retry' };
  }
  return {
    kind: 'hard_error',
    detail: `rebase 到 origin/${job.mergeBranch} 失败（非冲突）：${tail(rebase.out, 1500)}；任务分支 ${job.branch}，worktree ${wt}`,
  };
}

/** 单次合入全流程（队列串行消费；步骤与失败语义见模块头注释） */
async function integrate(job: MergeJob): Promise<MergeOutcome> {
  const wt = job.worktree;
  const attemptsLog: string[] = [];
  const commitMsg = `taskrelay: ${job.taskId}`;
  const aborted = (): MergeOutcome | null =>
    job.signal?.aborted === true
      ? { ok: false, reason: 'merge_aborted', detail: '合并被取消（任务取消信号）；worktree 保留供查验' }
      : null;

  // 0. 集成提交：执行器未提交变更提交到任务分支（已自行提交 → nothing to commit 无操作）
  const commitRes = await commitPendingChanges(wt, commitMsg);
  if (!commitRes.ok) {
    return { ok: false, reason: 'merge_commit_failed', detail: `合并前提交失败：${commitRes.reason}；worktree ${wt}` };
  }
  const cancel0 = aborted();
  if (cancel0) return cancel0;

  // 无任务提交（执行器无变更）→ 无需合并：直接成功（complete 帧不带 commits）
  const ahead = await gitRes(wt, ['rev-list', '--count', `origin/${job.mergeBranch}..HEAD`]);
  if (ahead.ok && ahead.out.trim() === '0') {
    job.sendEvent('merge_status', '本任务无代码变更，跳过合并');
    return { ok: true };
  }

  for (let attempt = 0; attempt <= MERGE_MAX_ADJUST; attempt++) {
    if (attempt > 0) {
      job.sendEvent('merge_status', `合并调整第 ${attempt}/${MERGE_MAX_ADJUST} 轮：重新获取最新基座重试…`);
    }
    const cancel = aborted();
    if (cancel) return cancel;
    // 1. fetch 最新基座（best-effort：网络失败退用既有引用，push 被拒循环会再 fetch 自愈）
    await gitRes(wt, ['fetch', 'origin', job.mergeBranch]);
    // 2. rebase 到最新基座（基座漂移再调整；冲突 → 原会话解决）
    const adv = await advanceRebase(job, wt, attempt, attemptsLog);
    if (adv.kind === 'exhausted_manual') return manualFallback(job, attemptsLog, adv.context);
    if (adv.kind === 'hard_error') {
      return { ok: false, reason: 'merge_rebase_failed', detail: `${adv.detail}\n重试记录：${attemptsLog.join('；') || '（无）'}` };
    }
    if (adv.kind === 'retry') continue;
    // 3. 测试门（项目配置了 test_command 才执行；红 → 原会话调整 ≤K 次）
    if (job.testCommand && job.testCommand.trim().length > 0) {
      job.sendEvent('merge_status', `测试门执行中：${job.testCommand}`);
      const test = await runTestGate(wt, job.testCommand, job.signal);
      if (test.red) {
        if (attempt === MERGE_MAX_ADJUST) {
          return manualFallback(job, attemptsLog, [
            `测试门红（命令：${job.testCommand}，退出码 ${test.code ?? '超时/被杀'}）：\n${test.output}`,
          ]);
        }
        job.sendEvent('merge_test_failed', `测试门未通过（退出码 ${test.code ?? '超时'}），原会话正调整：${tail(test.output, 200)}`);
        attemptsLog.push(`第 ${attempt + 1} 轮：测试门红（退出码 ${test.code ?? '超时'}）→ 会话调整`);
        await runResolveSession(job, buildTestFixPrompt(job, test));
        const fix = await commitPendingChanges(wt, `${commitMsg}（测试调整）`);
        if (!fix.ok) {
          return { ok: false, reason: 'merge_commit_failed', detail: `测试调整提交失败：${fix.reason}；worktree ${wt}` };
        }
        continue;
      }
      job.sendEvent('merge_status', '测试门通过');
    }
    // 取消信号边界检查（测试门/解决会话期间到达的取消在此收敛，不为已取消任务落地推送）
    const cancelPush = aborted();
    if (cancelPush) return cancelPush;
    // 4. ff 推送合入分支（跨 Agent 全局串行点：被拒 → 下一轮 fetch+rebase 再调整）
    const push = await gitRes(wt, ['push', 'origin', `HEAD:refs/heads/${job.mergeBranch}`]);
    if (push.ok) {
      const sha = await headSha(wt);
      job.sendEvent('merge_done', `已合并推送 origin/${job.mergeBranch}（任务分支 ${job.branch}）`);
      return { ok: true, sha };
    }
    attemptsLog.push(`第 ${attempt + 1} 轮：push origin/${job.mergeBranch} 被拒 — ${tail(push.out, 300)}`);
    if (!isNonFastForwardRejection(push.out)) {
      return {
        ok: false,
        reason: 'merge_push_failed',
        detail: `push origin/${job.mergeBranch} 失败（非快进拒绝以外）：${tail(push.out, 1500)}；任务分支 ${job.branch}，worktree ${wt}`,
      };
    }
    if (attempt === MERGE_MAX_ADJUST) {
      return manualFallback(job, attemptsLog, [`push 持续被拒（远端基座前进），最后拒绝：\n${tail(push.out, 800)}`]);
    }
    // non-fast-forward → 他 Agent/任务先落地 → 下一轮 fetch+rebase 基于新基座再调整（自愈）
  }
  // 循环内所有路径均已 return/continue 收敛——此处置信兜底（理论不可达）
  return manualFallback(job, attemptsLog, ['合并流程异常结束（轮次耗尽）']);
}

/**
 * 串行合并队列（daemon 级 FIFO）：任务执行完 → enqueue → 合并 + 推送成功才出队。
 * 前序 job 失败不断链（catch 归零后续继续消费）；队列深度供诊断。
 */
export class MergeQueue {
  private chain: Promise<void> = Promise.resolve();
  private depth = 0;

  enqueue(job: MergeJob): Promise<MergeOutcome> {
    this.depth += 1;
    const result = this.chain.then(() => integrate(job));
    const tracked = result.finally(() => {
      this.depth -= 1;
    });
    this.chain = tracked.then(
      () => undefined,
      () => undefined, // 前序 job 异常不断链（integrate 自身全量兜底，此处双保险）
    );
    return result;
  }

  /** 当前排队深度（含在途；drain/诊断用） */
  get queueDepth(): number {
    return this.depth;
  }
}