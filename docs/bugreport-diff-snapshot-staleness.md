# 问题报告：任务成果「修改文件」显示工作区当前全部变更，而非任务期间变更（T-30）

- **报告时间**：2026-12-21 01:37 CST（TaskRelay 任务 T-30「任务成果中显示的修改不对版问题」）
- **严重级**：HIGH（成果可信度：任务成果视图失真——既有 WIP 混入成果、执行器任务中提交的变更漏出成果）
- **涉及版本**：HEAD a3dc724 + 工作树 WIP（`captureChanges` 以「完成时刻工作树 vs HEAD」裁定）
- **状态**：已修复（本会话，T-30 执行会话产出；未提交待审；dist 已同步，agent 重启后生效）

## 1. 症状

成果区「修改文件」= **成果快照时刻工作区的全部未提交变更**，与任务实际所做变更不对版。两个方向同时失真：

1. **既有 WIP 混入**：T-28/T-29（重部署冒烟/派发诊断，任务本身零变更）的 `diff_snapshot` 逐字节相同
   （15221B，含 `docs/architecture.md` 等）——即当时修复会话留在工作区的未提交 WIP，被记进了这两个任务的成果。
2. **任务中已提交的变更漏出**：执行器在任务中自行 `git commit` 后，`git diff HEAD` 已看不到这些变更——
   T-20/22/23/24 的 `diff_snapshot` 仅剩 201B 的 `.taskrelay/workdir.lock`（「自动提交幻觉」的直接成因，
   见 bugreport-agent-auto-commit-push.md §8；锁文件本身已由锁迁移+快照排除修复）。

## 2. 证据链（file:line，修复前）

1. `packages/agent/src/git.ts` `captureChanges`：`git diff HEAD` + untracked `/dev/null` 对比——HEAD 与工作树
   均为**完成时刻**状态：执行前脏变更全部计入（症状 1），执行器任务中提交的变更全部漏掉（症状 2）。
2. `packages/agent/src/runner.ts`：仅在 `result` 时刻调用一次 `captureChanges`，**无执行前基线**。
3. Hub DB（/data/hub.sqlite）：T-28 与 T-29 `diff_snapshot` 相同（15221B）；T-20/22/23/24 仅锁文件（201B）。
4. 附带缺陷：**空仓库**（无提交）`git diff HEAD` fatal → `captureChanges` reject → runner 把已完成任务
   记为 `fail{executor_error}`。
5. Web 侧无责：`DiffCommitsPanel.tsx` 忠实渲染 `task.diff_snapshot`（DB 存量），`task-service.ts` 仅在
   complete 时写入——失真发生在 agent 快照裁定层。

## 3. 复现

1. 任一 git 工作区留未提交脏文件（用户 WIP）。
2. 派发一个**零变更**任务（或任意小任务）；完成后成果区「修改文件」列出全部脏文件。
3. 反之：任务中让执行器 `git commit` 其修改；完成后成果区 diff 为空（变更已在 HEAD，`git diff HEAD` 不可见）。

## 4. 修复：基线裁定（非侵入，替代架构原 auto-stash 提案）

- **git.ts**：新增 `captureBaseline(workdir)`——执行前用**临时索引**（`GIT_INDEX_FILE` 落 `.git` 内、
  随用随删）`add -A` + `write-tree` 把工作区快照成 tree 对象；**不触碰工作树/真实 index/HEAD**；含
  untracked（受 .gitignore 约束）、排除 `.taskrelay/`。`captureChanges(workdir, baselineTree?)` 传基线时做
  **基线树→终态工作区树** diff：任务中已提交+未提交+untracked 变更全部进成果，执行前既有 WIP 在两树中
  相互抵消不进成果；无基线回退 legacy 裁定。
- **runner.ts**：`query` 启动前捕获基线（在 timeout race 覆盖内；快照期间已 abort 则不再启动执行器）；
  `result` 时把基线传给 `captureChanges`。
- **cli.ts**：`activeBaselines` 按 task_id 记忆化——question→answer 接续复用原任务基线（成果覆盖整个任务
  生命周期）；终态帧（complete/fail/cancelled_ack）删除。
- **附带**：legacy 路径 `git diff HEAD` 改 `gitSafe`（空仓库降级空串而非 reject，修附带缺陷 4）；移除
  `commits` 死代码（`status.length > 0 ? [] : []` 恒空）。
- **文档**：architecture.md §5「workdir 洁净检查（auto-stash）」条改写为基线裁定条款（auto-stash 不采纳：
  侵入用户工作树，且 T-1 事故已证明脏工作区上激进 git 操作的风险）。

## 5. 验证

- **TDD**：git.test.ts 新增基线裁定 8 例（任务中提交进 diff / 既有 WIP 排除 / untracked 增删 / .taskrelay
  排除 / 不触碰真实 index+临时索引清理 / 空 diff / 空仓库+非 git 目录 / legacy 回退）+ runner.test.ts 接线
  3 例（基线先于 query / 无依赖传 null / 快照抛错不阻断）——RED 10 例确认后实现转 GREEN。
- **全量**：agent 83/83、shared 307/307、hub 283/283、web 302/302；`tsc -b` 净。
- **真实仓库冒烟**（脏工作区+node_modules/dist ignored）：baseline 16ms / 裁定 25ms；前后 `git status`
  逐字节一致（零侵入）；`.taskrelay/` 残留锁文件经 pathspec 排除不进快照。

## 6. 部署与生效说明

- dist 已同步 `~/.taskrelay-agent`；**agent 未重启**（重启会杀死在飞的本任务）——T-30 结束后
  `systemctl --user restart taskrelay-agent`，基线裁定与锁迁移修复一并生效（Hub/Web 无改动，无需重建镜像）。
- **T-30 自身的成果快照仍由在飞进程的旧代码裁定**（成果区会显示工作区全部脏变更）——预期现象，
  重启后下一个任务起生效。
- 残留清理：workdir `.taskrelay/workdir.lock`（pid 237524 已死）已手动删除；运行中锁在 `~/.taskrelay/locks/`。

## 7. 另案发现（不在本任务修复范围）

- **question→answer 接续断链（HIGH，既有）**：`cli.ts` assign 路径 `runTask(...).finally(...)` 在任务发
  `question` 返回后即删除 `activeWorkdirs`/`activeSessions` 条目；随后 answer 帧查不到 workdir →
  `ignored{unknown_task}`，任务卡 waiting_confirm。修复方向：finally 仅在终态帧后清理（可复用本次
  「终态帧清理基线」的同一信号）。
  - **已修复（2026-12-21）**：assign 路径以 `endedInQuestion` 标记 question 退出，`finally` 仅在非
    question 退出时清理 workdir/session（锁释放与 aborts 清理保持无条件）；answer 路径接续 run 在
    终态帧成对清理 workdir/session（接续 run 再次 question 则保留，支持多轮追问）。验证：一次性
    hub + 真实守护进程（cli.ts）+ 假 CLI 的端到端链路——修复前任务答复后卡死（执行器仅 1 次调用），
    修复后 waiting_confirm → 点选答复 → 接续 run → done 全链路贯通（执行器 2 次调用，第 2 次带答复）。
  - **T-28 残留缺口加固（2026-12-21）**：主断链修复后仍有两条「答复后任务卡 running」路径——
    ① daemon 重启丢 activeSessions/activeWorkdirs/activeBaselines 内存 Map，answer 到达即
    `ignored{unknown_task}`，任务永卡 running（看门狗只管离线 agent，在线但接续失败无人 surfacing）；
    ② Hub 收 `ignored{unknown_task}` 仅日志留痕，无兜底。修复：agent 新增 `ActiveStateStore`
    （confDir 下 `active-tasks.json`：tmp+rename 原子写、0600），session/workdir/baseline 落盘，
    重启后 answer 仍能 `--resume` 接续（成果基线同复用原基线）；Hub gateway 对
    `ignored{unknown_task}` 兜底——本 agent 的 running 任务置 interrupted + 用户推送（与僵尸分支
    同语义，用户可 requeue）。验证（真实守护进程 + 假 CLI e2e）：question 后杀 daemon 重启再答复 →
    接续至 done；删状态文件后答复 → 任务浮出 interrupted。注：「agent 离线期间答复 → answer 帧不
    送达」为平台既定语义（看门狗宽限期置 interrupted，tp-watchdog 钉死），不在此改动范围。