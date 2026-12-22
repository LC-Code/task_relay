# 问题报告：任务卡死 assigned 无执行痕迹，永久独占并发槽（T-48 僵尸派发）

- **报告时间**：2026-12-22 01:05 CST（排查 T-49/T-50 不派发时发现；T-48「便签时间调整」00:45:14 创建，卡死至 01:05 人工修复）
- **严重级**：HIGH（可用性：单个僵尸任务独占 agent 并发槽 → 该 agent 全部后续任务永不派发；复现条件常见——任何 hub 重启落在 assign→started 窗口即触发，且全程静默无报错）
- **涉及版本**：生产 digest f2a209d99a09（第十三次发版）；对账/派发逻辑非本次发版引入，属既有缺口
- **状态**：已应急修复（T-48 恢复 running，见 §4）；**根治已落地（2026-12-22，见 §8）**

## 1. 症状

1. T-48 在板面显示「执行中」，但**零执行动态**：无线程消息、无进度事件、agent 侧无执行器进程。
2. Agent #1（`max_concurrency=1`）online、WS 连接健康（ping 心跳持续刷新 last_seen），但此后创建的
   T-49（high）/T-50（medium，T-49 接续）永远 pending，不派发。
3. 派发链路全程静默：hub 无错误日志，UI 无异常提示——静默失败是最隐蔽的形态。

## 2. 证据链（file:line + 生产数据）

1. Hub DB：T-48 `status=assigned, agent_id=1, started_at=NULL, session_id=NULL`——派发后 agent 从未回 started 帧。
2. Agent 侧：`~/.taskrelay/active-tasks.json` = `{}`（ActiveStateStore 空）；agent daemon（PID 140894，
   16:19 CST 起持续运行）进程树无 executor 子进程 → agent 从未收到/处理过该 assign 帧。
3. `packages/hub/src/ws/gateway.ts:485-491` `applyReconciliation` 僵尸扫描条件：
   `WHERE agent_id=? AND (status='running' OR (status='waiting_confirm' AND 无 question 消息))`
   ——**`assigned` 不在扫描范围**；agent 重连对账时 T-48 僵尸不可见，无人处置。
4. `packages/hub/src/services/task-service.ts` `dispatchNext` 候选查询仅 `status='pending'`——assigned 僵尸不会被重派。
5. `packages/hub/src/ws/scan.ts` 看门狗只判 agent offline（last_seen 超时）——agent 在线故不动作；
   T-48 `timeout_s=NULL`，无任务级超时兜底。
6. 时间线：T-48 00:45:14 CST 创建即派发（POST /api/tasks → dispatchProject → assign 帧发出）；
   ~00:5x 第十三次发版容器重建（此前 00:20 第十二次发版亦重建过）→ assign 帧落在断连窗口丢失；
   agent 重连 → hello → 对账不含 assigned → 永久卡死并独占槽位。

## 3. 影响

- **并发槽独占**：该 agent 全部后续任务被挡（本例 T-49/T-50），且无任何报错浮出。
- **复现条件常见**：发版即重启容器；任何 assign→started 窗口内的 hub 重启都会制造一个僵尸，无需 agent 侧异常。
- 小并发 agent 最脆弱：concurrency=1 时单点卡死 = 全阻塞。

## 4. 应急修复记录（2026-12-22 01:05 CST）

1. 单行手术（带状态守卫，仅当 status=assigned 才执行）：
   `UPDATE tasks SET status='interrupted' WHERE public_id='T-48'`——assigned 非 requeue 合法入口，
   interrupted→pending 是平台既有迁移。
2. 官方 API：`POST /api/tasks/T-48/requeue`（interrupted→pending + 清 agent_id + 路由内 dispatchProject 自动再派发）。
3. 结果：Agent #1 立即收到新 assign → 01:05:22 started → **running**（真实执行）；T-49/T-50 恢复排队。
- 教训：修复需手写 DB（无 assigned→pending/interrupted 的官方 API 入口）——本身即证明恢复路径缺失。

## 5. 既有机制为何全部漏过

- 对账「未申报僵尸分支」的设计假设是「assigned 是派发后瞬态、agent 很快会 started」——
  没有考虑 **assign 帧本身可能丢失**（断线缓冲/对账只解决 agent 已收到但未回传的帧，不解决未收到的帧）。
- 看门狗只覆盖 offline agent；任务无默认超时。
- dispatchNext 只认 pending，不重发 stale assigned。

## 6. 根治修复建议（供任务实施）

1. **对账僵尸扫描扩围 assigned + 宽限期**：`applyReconciliation` 查询纳入 `status='assigned'`；
   但 assigned+未申报是派发后数秒的正常瞬态，须加宽限（如超过 120s 未收到 started 才判僵尸，
   与看门狗 grace 同量级）。需要 assigned 时刻依据：tasks 表加列（走既有 PRAGMA 幂等列迁移）或复用 updated_at。
2. **处置动作**：僵尸 → 回队 pending 自动重派（限重试 N 次防无限循环）或置 interrupted + 线程事件浮出用户；
   `decideReconciliation`（`packages/hub/src/ws/reconcile.ts`，hub 本地、非 shared——不动协议、无需 §6 帧穷举同步）
   判定表与 hub 对账全分支单测同步扩展。
3. **可选防御**（独立评估，不强制随本修复）：任务级默认 timeout_s 平台兜底；agent_ready 后 hub 对
   stale assigned 补发一次 assign（agent 侧对已 started 任务幂等忽略，既有语义）。
4. **测试要点**：模拟 assign 帧丢失（派发窗口内重启 hub）→ agent 重连对账自动恢复；宽限期不误伤刚派发任务；
   处置路径写审计。

## 7. 复现步骤

1. 创建任务（pending）→ hub 即时派发给在线 agent（assign 帧发出，agent 进入执行准备）。
2. 在 assign→started 窗口内重启 hub 容器（docker restart taskrelay）。
3. agent 重连 → 任务永久卡 assigned（agent 侧无记录）、并发槽被独占，后续任务全部 pending。
- 生产巡检 SQL（根治后口径）：`SELECT public_id,status,agent_id,assigned_at,requeue_attempts FROM tasks WHERE status='assigned' AND started_at IS NULL`——
  assigned_at 超 120s 的存量应由对账/周期扫描自动处置（audit_logs 可见 task_zombie_requeue/task_zombie_fail）；
  巡检仅用于观察自动机制未覆盖的异常（如处置被人为回滚）。

## 8. 根治落地记录（2026-12-22）

按 §6 实施，落点与关键决策：

1. **assigned 时刻依据 = 既有 `assigned_at` 列**（§6.1 两案中取更稳者）：`assignTask` 每次派发必刷新、
   `updateTaskStatus` CASE 在 assigned_at IS NULL 时补写——两条写路径保证 assigned ⇒ assigned_at 新鲜，
   无需新列、不受 updated_at 被无关 UPDATE 刷新的干扰。缺失/非法值视为超宽限（数据异常宁可回队，
   不留静默僵尸）。
2. **处置 = 限次自动回队（§6.2 首选案）**：`decideAssignedZombie`（`ws/reconcile.ts`，对账与周期扫描共用
   同一判定函数）——超宽限(120s，`LIMITS.GRACE_S` 同量级)未 started 且未申报 → `requeue_attempts < 2`
   回队 pending（主表 assigned→pending 合法，看门狗同形：agent_id 保留作派发审计）并计数+审计；
   重派由对账后的 dispatchForAgent / 扫描后的 dispatchForAgent 立即执行（槽位释放，不阻塞后续派发）。
3. **限次已尽 → failed 而非 interrupted（对 §6.2 备选案的偏离，理由）**：`assigned→interrupted` 不在钉死
   主表内（`shared/test/third-party/transitions.third-party.test.ts` 8×8 全矩阵断言 canTransition=false，
   改测试违反第三方纪律）；`assigned→failed` 是主表合法落点——error 列写明处置经过 + `task_failed` 通知
   浮出属主 + 审计（task_zombie_fail），人工可新建接续任务（既定重跑路径）。
4. **周期扫描搭载看门狗 tick（15s）**：仅靠 hello 驱动对账存在缺口——hub 重启落在派发窗口内、agent 于
   宽限期内重连时，该次对账不判僵尸且此后无 hello 直到下次重连；周期扫描保证「宽限到期自动恢复」
   不依赖重连（`sweepAssignedZombies`，与对账共用判定函数，幂等守卫 from=['assigned']）。
5. **新增列 `tasks.requeue_attempts`**（PRAGMA 幂等迁移，db/index.ts）：自动回队计数，达上限不再自动重派。
6. **测试**：判定表单测（ws-reconcile.test.ts，含宽限边界/计数上限/申报互斥/离线不判）+ 对账集成
   （ws-integration.test.ts：assign 帧丢失重连恢复/宽限保护/限尽 failed/REST 真实派发端到端）+ 周期扫描
   集成（ws-zombie-sweep.test.ts：无重连自动恢复/限尽/宽限保护）。§6.3 可选项（默认 timeout_s/agent_ready
   补发 assign）独立评估，未随本修复。