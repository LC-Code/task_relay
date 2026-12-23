# 问题报告：Agent 无视 auto_commit_push —— 任务完成即 `git add -A` 提交整个工作区

- **报告时间**：2026-12-20 22:35 CST（接入会话产出，移交修复会话）
- **严重级**：CRITICAL（数据完整性：无关未提交变更会被吞进任务提交；当前靠「agent 已停机」临时 mitigation，任何任务在脏工作区上执行都会触发）
- **涉及版本**：bug 在最新 HEAD（2a19c81）与 22:11 镜像构建中均存在（已对当前工作树 grep 验证）
- **现状**：T-1 已于 22:32 被重建后 hub 的 hello 自动派发并失败（`executor_error`，详见 §7）；agent 用户单元已停止并 **disabled**（22:37 移除自启）；Hub 镜像已于 22:32 重建（含 §5 看门狗补丁，**不含** §4 修复）；仓库零损害（无 `taskrelay:` 提交）

## 1. 症状

用户在 Web 创建任务时明确关闭自动提交推送（T-1「描述项目技术栈」，DB 行 `auto_commit_push=0`）。但 agent 执行完任务后仍会在 workdir 执行 `git add -A && git commit -m "taskrelay: T-1"`，把**所有**脏文件（含并行开发的未提交 WIP、untracked 文件）卷入一个本地提交；随后 `git push origin HEAD` 因无 remote 失败——**提交已落盘**，失败仅被记录。旗标被静默无视，用户意图未生效。

## 2. 证据链（file:line）

1. **Hub 派发载荷不带旗标**：`packages/hub/src/services/task-service.ts` `dispatchNext()`（~L107-131）返回字段仅 `task_id / prompt / workdir / session_id / timeout_s / max_budget_usd`——无 `auto_commit_push`。旗标只在创建时落库（同文件 L69：`input.auto_commit_push === false ? 0 : 1`）。
2. **Agent 侧零引用**：`grep -rn auto_commit_push packages/agent/src` → **0 命中**（含最新提交 1658b5d 之后）。
3. **无条件提交**：`packages/agent/src/runner.ts` L144-148：
   ```ts
   let commits = changes?.commits ?? [];
   if (commits.length === 0 && deps.commitAndPush) {
     const pushRes = await deps.commitAndPush(assign.workdir, `taskrelay: ${assign.task_id}`);
   ```
4. **commits 恒为空 + 提交语义过宽**：`packages/agent/src/git.ts` L48 `const commits = status.length > 0 ? [] : [];`（恒 `[]`）；`commitAndPush()` L53-84：`git add -A` → `git commit` → `push origin HEAD`（3 次重试，non-fast-forward 时 `pull --rebase`）。
5. **注入点**：`packages/agent/src/cli.ts` `depsFor()`（L42-52）无条件携带 `commitAndPush`。

## 3. 复现

1. 任一 git 项目工作区留脏文件（tracked 修改或 untracked）。
2. Web 创建任务，关闭自动提交推送（`auto_commit_push=false`），派给在线 agent。
3. 任务跑完 → `git log -1` 出现 `taskrelay: T-<id>` 提交，**包含全部脏文件**；无 remote 时 push 失败但本地提交保留。

## 4. 建议最小修复

- **Hub**：`dispatchNext` 载荷增加 `auto_commit_push: next.auto_commit_push === 1`；若 assign 下行帧有 zod 严格 schema（shared `AGENT_DOWN` 相关），同步加可选字段。
- **Agent**：`runner.ts` L145 条件改为 `assign.auto_commit_push !== false` 时才调 `commitAndPush`；`AssignFrame` 接口加可选字段；`cli.ts` 已 spread `assign`，预计无需改（验证即可）。
- **测试**：runner 用例——旗标 false → `commitAndPush` 不被调用；hub 用例——`dispatchNext` 载荷含旗标。

## 5. 同场事故的另一半：看门狗误判（已由接入会话修复，未提交，勿回退）

T-1 创建时未被派发的直接原因是 **Hub 把活连接误判 offline**：

- `gateway.ts` ping 分支只回 pong、不写 `last_seen_at`；看门狗（每 15s，`OFFLINE_AFTER_S=90`）据此把连上 90s 的 agent 置 offline（`scan.ts` L40-47，只改 status 不刷 last_seen——DB 指纹：offline 而 last_seen 冻结在 hello 时刻）。
- 建任务派发只挑 `status='online'`（`gateway.ts` `dispatchProject`，rest.ts L310 触发）→ T-1（22:21:29 创建）落在翻转（~22:21:0x）之后 → 无人派发。
- 连带危害：看门狗宽限段（`GRACE_S=120`）会把 `assigned→pending`、`running→interrupted`（scan.ts L56-68）——旧代码下任何任务在连接满 ~210s 后必被打断，与进度无关。
- **已打补丁（未提交）**：`packages/hub/src/ws/gateway.ts` ping 分支（现 L309-313）补 `updateAgentHeartbeat(db, agent.id, { status: 'online', last_seen_at: now })`。验证：`tsc -b` 干净；ws-scan / tp-watchdog / tp-remediation-ws(2) / tp-reconcile-matrix 共 39/39 绿（22:29）。
- **注意共存**：同一工作树中该文件还有修复会话的未提交 hunk（close/hello 分支 `seen` 提取 + `wsHub.pushUser` agent.status 推送；scan.ts `String(agent_id)`），与 AgentsPage 改动——**请保留双方 hunk，勿整文件回退**。

## 6. 修复后的恢复步骤（供修复会话/接入会话执行）

1. 修复 §4 后重建镜像：`cd deploy && docker compose up -d --build hub`（同时带上 §5 看门狗补丁；当前运行镜像为 22:11 构建，两者皆无）。
2. 重装 agent 以刷新已装 dist（`~/.taskrelay-agent` 现为 22:11 tarball）：重跑安装器（`--src` 模式，勿带 `--env-file` 以保留现有 `~/.taskrelay/anthropic.env`），或手动同步 `packages/agent/dist`。
3. 拉起：`systemctl --user enable --now taskrelay-agent`（单元 22:37 起已 **disabled**——自启符号链接已移除；仅 `start/restart` 也可立即运行但不持久自启）→ 重连 hello 即触发 `dispatchForAgent`。注意 T-1 已 failed（终态，见 §7），验证派发需先查清失败原因后新建任务（或手工改回 pending）。
4. 验证：T-1 pending→assigned→running→终态；`git log -1` **无** `taskrelay:` 提交（旗标=0 生效）；agent 保持 online 且 `last_seen_at` 随 ping 刷新（>90s 不翻转）。

## 7. 现场状态快照（22:38 CST）

- T-1：**failed**——22:32:41.6 assigned（hub 22:32 重建后 agent 重连 hello 自动派发）→ 22:32:42.7 finished，`error: executor_error: Claude Code process aborted by user`，`started_at=null`（SDK 启动阶段即被中止，非超时/任务逻辑失败；原因待修复会话排查，含 22:32:42 前后是否有人为取消操作）。auto_commit_push=0，project 1（taskRelay，repo_path=/home/lc/workspace/taskRelay，base main，无 origin remote）。仓库零损害。
- Agent #1：用户级安装（~/.taskrelay-agent + ~/.taskrelay/config.json 0600 + anthropic.env 0600 含 Qwen 网关 8 变量，进程级作用域，全局 ~/.claude/settings.json 未动）；**已装 dist 仍为 22:11 镜像构建**（§6 第 2 步重装未做）；单元 **disabled + inactive**（22:37 移除自启）；Hub 视图 offline（停机所致，非故障）。
- Hub/Web 容器：**22:32:34 重建**镜像运行中（healthy）——已含 §5 看门狗补丁（随工作树入镜像），不含 §4 修复。
- 仓库：HEAD=2a19c81；未提交 = 修复会话 WIP（gateway/scan/AgentsPage+test）+ 本会话 §5 补丁；无任务产生的提交。

## 8. 结案追记（2026-12-21 01:20 CST，T-26「自动提交幻觉」执行会话）

- **§6 恢复已执行**：01:10 hub/web 镜像重建、agent 重装、单元 enable+start。§4 修复（aa51428）生产验证：T-20 以来任务 DB `auto_commit_push=0`，仓库**零 `taskrelay:` 提交**——旗标生效，本报告主 bug 关闭。
- **新缺陷（用户「自动提交幻觉」的实际来源）**：T-20/22/23/24 的 diff_snapshot 只含内部锁文件 `.taskrelay/workdir.lock`（其余变更已被执行器在任务中自行提交，如 T-24 事件日志自述 "Checking past commit style, then committing" → 7b2a9e5），成果区因此看似「系统自动提交了」。两个实现缺口：① 锁文件写入项目 workdir（queue.ts 旧 L14），污染 git status 与每个任务的快照；② `captureChanges` 未实现 architecture §5「快照裁定排除 `.taskrelay/`」条款。
- **已修复（未提交，待审/随 T-27 提交）**：锁迁 `~/.taskrelay/locks/<sha256(workdir)前16hex>.lock`（queue.ts 重写，`ensureLockDir` 移除，顺带修旧实现 ENOENT 分支无限递归隐患）；git.ts 快照排除 `.taskrelay/`；cli.ts 调用点；architecture.md §5 并发句同步；queue.test.ts 重写 + git.test.ts 新增（agent 72/72 绿，tsc -b 净）。dist 已同步 `~/.taskrelay-agent`；**agent 未重启**（重启会打断在飞任务）——本任务结束后 `systemctl --user restart taskrelay-agent` 生效。
- **语义澄清（非缺陷）**：auto_commit_push 只管 runner 任务后 `taskrelay:` 兜底提交+push，不约束执行器 LLM 任务中自行 `git commit`（T-27「提交工作区代码」正依赖该行为）。architecture L175「开关状态写 prompt」未实现；是否对执行器加显式提交约束留用户决策。
- 残留：workspace `.taskrelay/` 目录在本任务锁释放后为空目录（git 不可见，可手动删）；agent 重启后锁不再落 workdir。
## 9. 复发追记：勾选生效但提交静默失败（2026-12-24 调查，acac172 修复）

- **症状**：T-56 `auto_commit_push=1`（勾选生效、assign 旗标透传正常、runner 条件满足、`commitAndPush` 确被调用），但任务 done 后 `commits_json=null`、UI 零提示。用户 4 分钟后手动补提交（b1c19b3）。
- **证据链**：① 本机 reflog 在 T-56 执行窗口（12-23 23:41~00:03 CST）零 commit——若 commit 成功仅 push 失败，reflog 必有记录，故死在 `git add`/`git commit` 阶段（git.ts `commitAndPush` 首段 catch）；② 最后一条进度事件到 complete 仅数秒，排除 push 网络重试类慢失败；③ daemon journal 执行窗口完全静默——runner 拿到 `{ok:false, reason}` 后不发事件不记日志（原 runner.ts `if (pushRes.ok && pushRes.sha)` 失败分支为空操作）。
- **范围**：系统性回归——最后一次成功自动提交为 T-28（12-21 15:33）；此后所有「有工作区改动+勾选提交」的任务（T-36/37/40/56）全部失败，均靠用户手动补提交兜底（4522e5a/2124296/b1c19b3）。T-29~T-55 多数 `diff=null` 无法单独判定（执行器任务中自行 commit 后终态树情形另见下）。
- **已排除**（daemon 同款 `env -i` 环境 + 隔离 clone 真实 add+commit 复现成功）：git 身份/签名、hooks（无 husky/hooksPath）、PATH/HOME（systemd --user 环境）、.git 权限与 index.lock 残留、.gitignore 覆盖（node_modules/dist 均忽略）。
- **根因状态**：瞬态 git 写路径失败（最疑 add/commit 撞 `index.lock` 瞬时竞争），**确切原因因零可观测性不可回溯**——这正是本修复要解决的。
- **修复（acac172，分支 fix/auto-commit-failed-visibility）**：失败分支发 `status` 事件（`phase=auto_commit_failed`，`payload.text` 可读文案 + `reason` 原始报错截断 500 字符，web 进度流 note 渲染 `payload.text`）+ `console.error` 落 daemon journal；不阻断 complete 终态。新增 2 测试例（失败上报/成功回归，旧代码反证 RED），agent 182/182 绿，版本 0.3.3→0.3.4。web/shared/hub 零改动（event payload 本为开放 record）。
- **后续**：部署生效后若复发，任务进度流与 `journalctl --user -u taskrelay-agent` 均可见原因，届时按 reason 定位真根因。
- **次生观察（另案，不在本次修复）**：执行器任务中自行 commit 的任务（T-57 等）常 `diff_snapshot=null`——`captureChanges` 在该场景下产出空 diff 的路径（基线 null 回退 legacy：`git diff HEAD` 于干净工作区为空）值得复核，影响详情页成果区展示。
