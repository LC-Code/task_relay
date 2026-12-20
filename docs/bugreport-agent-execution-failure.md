# 问题报告：Agent 任务执行失败 —— SDK 子进程零输出秒死（调试归档，根因未决）

- **报告时间**：2026-12-20 23:30 CST（接入会话产出，移交后续会话）
- **严重级**：CRITICAL（任务发布/派发/接收链路正常，执行环节必败；agent 在线但任务无法完成）
- **现场**：HEAD 含本会话全部修复；hub/web 容器运行中；agent #1 用户单元 active/enabled

## 0. 结案（2026-12-21 00:30 CST）：根因已决，管道跑通

- **根因 1（主）**：`runner.ts` 构造 SDK query options 时**从未传 `prompt`**（AssignFrame.prompt 字段悬空）——
  CLI 子进程收到空输入即退，零输出秒死，SDK 报 aborted by user。此前「同选项探针成功」的对照漏看了 prompt 键。
- **根因 2**：CLI 契约 `-p --output-format=stream-json` **必须搭配 `--verbose`**（exit 1 + 明确 stderr）。
- **方案切换（用户决策）**：执行器后端改为**直接 CLI**（`cli-executor.ts`：spawn 原生二进制 + NDJSON 解析为
  SDK 同形消息，runner 循环零改动；子进程 stdout/stderr 全可见可诊断）；`executor_backend` 配置项保留 sdk 可选。
- **验证**：T-19 全链路 done（发布→派发→接收→执行→完成，result_summary 为真实模型回答；events 流正常；
  auto_commit_push=0 生效无 taskrelay 提交；agent 在线）。提交见 git log。

## 1. 症状

任务发布（POST /api/tasks）→ 派发（assign 帧，状态 assigned）→ agent 接收启动 runner →
SDK spawn 的 Claude Code 子进程 **~1s 内死亡：零 stdout、零 stderr、零消息（连 system/init 都没有）**，
SDK 抛 `Claude Code process aborted by user`（子进程 exit 时内部 abortController.signal.aborted 为真），
runner 回 `fail executor_error` → 任务 failed。

## 2. 已排除项（实验矩阵）

| 假设 | 实验 | 结论 |
|---|---|---|
| unit 沙箱指令 | 移除 NoNewPrivileges/PrivateTmp/MemoryMax 逐一/组合 bisect | 非根因（移除后仍败） |
| systemd 上下文 vs shell | systemd-run transient / unit / shell 前台三上下文 | 均败 → 与上下文无关 |
| SDK env 选项 | 移除 env 选项（子进程继承 daemon 环境） | 仍败（早期 Not logged in 是 env 选项+空最小集的独立伪影） |
| settingSources | 探针带/不带 | 均成功 → 非根因 |
| 工具调用 prompt | 探针用 Read/Bash 工具 prompt | 成功 → 非根因 |
| node 二进制 | shell 与 unit 同一 node v24.19.0 | 排除 |
| SDK/native 版本 | 0.3.353 = 0.3.353 | 排除 |
| OOM | free 12.8G 可用、dmesg 无 OOM 记录 | 排除 |
| 单例锁/残留套接字 | ~/.claude、/tmp、安装树无 lock/sock | 排除 |
| cancel 帧/超时 | 无 cancel 发送者；timeout 3600s 而败于 ~1s | 排除 |
| supersede 竞态 | 停 unit 后 solo cli 仍败 | 排除 |

## 3. 关键矛盾（未决点）

- **独立探针**（直接调 SDK query，选项与 runner 逐键相同：cwd/resume:undefined/permissionMode:bypassPermissions/allowDangerouslySkipPermissions/permissionPrompts/includePartialMessages/settingSources/maxBudgetUsd/abortController）在 shell 与 systemd 下**多次成功**（含工具 prompt）。
- **runTask 独立调用**（假 conn + 真 SDK，shell 下）与**已安装 dist 经 cli/unit**均**多次失败**。
- runTask 实际传的 options 已 dump 核对与探针一致（含无 env）。
- 剩余未隔离差异：runner 的 `Promise.race([iterate, aborted])`（timeoutMs>0 时）、for-await 循环体内 conn.send 帧发送、deps 包装（aborts 注册）——均未单独证伪。

## 4. 复现命令

```bash
# 独立 runTask 复现（shell）：
cd ~/.taskrelay-agent/packages/agent && node --input-type=module -e "
import { runTask } from '<安装树>/dist/runner.js';
import { query } from '@anthropic-ai/claude-agent-sdk';
const conn = { send: (f) => console.log('FRAME', f.type, f.reason ?? '') };
const deps = { query: (o) => query(o), followups: async () => {}, captureChanges: async () => ({ diff: '', commits: [] }), now: () => Date.now() };
await runTask(conn, { task_id: 'T-X', prompt: 'read-only: reply OK', workdir: '/home/lc/workspace/taskRelay', session_id: undefined, permission_mode: 'bypass', timeout_s: 60, max_budget_usd: 5 }, deps);
"
# 对照探针（同选项直接 query）：成功。
```

## 5. 后续会话建议下一步

1. **patch SDK spawn 点打印子进程 exitCode/signal**（minified sdk.mjs 的 onexit 处理，~193 行附近）：区分外部信号杀（SIGKILL/SIGSEGV）与 CLI 自退（code 1 空输出）。
2. `strace -f -e trace=execve,signal` 跟踪子进程 spawn 与死亡信号。
3. 单独证伪 race：runTask 强制 `timeout_s: 0`（不走 Promise.race）复现对照。
4. 证伪循环体 send：deps.query 包装里把 for-await 首条消息前的 send 全部 noop 化复现对照。
5. 若外部信号杀：auditd/auditctl 或 cgroup events 查发送者。

## 6. 已修复并入库存档项（本轮）

- auto_commit_push 旗标透传与条件提交（见 bugreport-agent-auto-commit-push.md）
- minimalEnv 移除（SDK env 替换语义在网关部署下的认证伪影）
- agent 在线/离线实时推送 + 看门狗 ping last_seen
- 看板全幅阶段墙 + 便利贴 + 严格模态
