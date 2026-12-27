# 执行器探索纪律与新会话上下文机制（T-8）

> 状态：①② 已实现并随 Hub 生效；③④ 为可选部署（零代码改动）。起草日期：2026-12-21；2026-12-27 更新（T-134：assign prompt 结构行对齐现状）。
> 关联：`docs/architecture.md` §4.2/§5、`packages/hub/src/services/task-service.ts`、
> `packages/hub/src/services/execution-history.ts`、仓库根 `CLAUDE.md`。
> Agent 安装/接入/治理现状（机器级 Manager、升级通道、worktree 并行、key 生命周期）见
> `docs/client-connection.md` §1.13（Manager 治理闭环）与 `docs/agent-upgrade.md`（升级通道）——本文只覆盖探索纪律与新会话上下文。

## 1. 背景与根因

TaskRelay 的任务由目标机 Agent 用 Claude Code 无头执行。**每个新任务 = 全新会话**：

1. 新任务 `session_id` 为 NULL → 派发帧不带 resume（`task-service.dispatchNext`）→ runner 以全新会话启动，对项目零了解；
2. prompt 原本只烘入任务描述（+接续任务的源摘要/最近消息），没有项目地图；
3. 执行器只能靠 `ls`/`grep`/逐文件阅读自行建立理解——**每个任务重复支付一遍探索成本**（典型症状：通读全项目、轮次高、耗时长）。

只有「提问→答复」流程会 resume 同一会话，所以老任务接续不探索，新任务每次通读。

## 2. 机制总览（四层，按性价比排序）

| 层 | 机制 | 状态 | 覆盖面 |
|----|------|------|--------|
| ① | Hub 烘入**探索纪律块**（DISCIPLINE_BLOCK） | ✅ 已实现 | 所有任务、所有机器 |
| ② | Hub 级**执行记录**烘入 + REST 查询端点 | ✅ 已实现 | 所有任务、所有机器 |
| ③ | **目标仓库 CLAUDE.md**（settingSources project 源自动加载） | 可选，按仓库维护 | 单仓库 |
| ④ | **机器级护栏** `~/.claude/CLAUDE.md`（user 源） | 可选，按机器维护 | 单机全部项目 |

### ① 探索纪律块（已生效）

- 位置：`packages/hub/src/services/task-service.ts` → `DISCIPLINE_BLOCK`（导出常量，与
  `VISUAL_ACCEPTANCE_BLOCK` 同样统一追加到**所有** assign prompt）。
- 纪律要点：
  1. 先用既有信息（执行记录/源摘要/CLAUDE.md）当项目地图，不重复验证其中已说明的内容；
  2. 定向搜索（Glob/Grep）定位任务相关文件，严禁通读全项目目录；
  3. 只读任务直接相关文件及其调用链；用 `git log --oneline -20` / `git show` 了解近期变更；
  4. 定位不到入口就停手，用 `TASK_RELAY_ASK`（可附 `TASK_RELAY_OPTION`）向发起方提问，不靠通读全库猜测。
- prompt 最终顺序（2026-12-27 对齐 `buildAssignPrompt` 现状）：
  `[任务标题行] → [上下文块：需求沟通记录 / 源任务摘要+最近线程消息(接续时) / 项目近期执行记录(有历史时)] →
  【本次要做】正文 → [验收样例块(配置了效果图时)] → [聊天进度纪律块(仅绑定会话的任务)] →
  探索纪律 DISCIPLINE_BLOCK → 可视化验收 VISUAL_ACCEPTANCE_BLOCK → 总结纪律 SUMMARY_DISCIPLINE_BLOCK → 语言纪律 LANGUAGE_DISCIPLINE_BLOCK`。

### ② Hub 级执行记录（已生效）

- 位置：`packages/hub/src/services/execution-history.ts`。
- 数据源：tasks 表既有执行结果列（`result_summary/error/commits_json/cost_usd/num_turns/finished_at`），
  **不新增表**；按项目聚合终态任务（done/failed/cancelled），`finished_at` 倒序。
- prompt 烘入（`buildExecutionHistoryBlock`）：最近 **5** 条，每条单行且截断（标题 40 / 摘要或错误 80 /
  提交短 sha 前 2 个，超出记 `+N`）；接续任务**排除源任务**（源摘要块已覆盖，避免重复烘入）；
  无终态历史时不烘入（空串）。块头为`【项目近期执行记录 · 自动生成】`。
- REST 查询：`GET /api/projects/:id/executions?limit=`（JWT Bearer；非属主项目 404，与项目路由同 IDOR 语义；
  limit 默认 10、上限 50，非法值回落默认）。响应 `executions[]`：public_id/title/status/created_at/
  finished_at/cost_usd/num_turns/commits/result_summary(≤500)/error(≤200)。Web 展示可后续接入。
- 支撑索引：`idx_tasks_project_status (project_id, status)`（schema.ts，启动幂等 DDL 自动建）。

### ③ 目标仓库 CLAUDE.md（可选，活跃仓库建议做）

runner 显式传 `settingSources: ['user', 'project', 'local']`（`packages/agent/src/runner.ts`），
因此目标 workdir 的 `CLAUDE.md` 会在会话启动时**自动加载**进上下文——零代码改动的「项目地图」。

- 生成：在目标仓库跑 `/init` 自动生成后修剪；或参照本仓库根 `CLAUDE.md` 的体例手写。
- 内容红线：架构概览、关键目录、构建/测试命令、约定与坑；**≤150 行**（过长本身就会吃上下文）。
- 维护：架构级变化时更新；也可以约定执行 agent 在任务完成摘要里附带「建议追加到 CLAUDE.md 的一行」。
- 注意：CLAUDE.md 属于目标仓库内容，随该仓库的提交/回传走（auto_commit_push 开启时会一并提交）。

### ④ 机器级护栏（可选）

在 agent 机器的 `~/.claude/CLAUDE.md` 写入探索纪律（user 源），对该机**所有项目**的会话生效，
与①互补（①平台统一烘入，④可叠加机器本地规则，如「本机禁用全局搜索工具」）。模板见附录 A。

## 3. 验证方法

1. 下发任一**新任务**，在任务详情线程/Hub 日志查看 assign prompt：应含
   `【探索纪律 · 平台自动追加】`；项目有终态历史时还应含 `【项目近期执行记录 · 自动生成】`。
2. `curl -H "Authorization: Bearer <jwt>" https://<hub>/api/projects/<id>/executions` 返回近期终态记录。
3. 观察指标：同类新任务的 `num_turns`/工具调用次数/耗时应明显低于治理前（探索不再通读全项目）。

## 4. 修改指引

- 纪律措辞：`task-service.ts` `DISCIPLINE_BLOCK`（改动后同步本文档§2①要点）。
- 烘入条数/截断参数：`execution-history.ts` 顶部常量（`EXEC_PROMPT_LIMIT`、`PROMPT_*`、`REST_*`）。
- 测试：`packages/hub/test/execution-history.test.ts`（查询与块构建）、
  `task-service.test.ts` describe「buildAssignPrompt（T-8…）」（烘入与排除）、
  `rest.test.ts` describe「executions」（端点 IDOR/limit）。
- prompt 结构若变，注意 `docs/architecture.md` §4.2「/context 注入机制」一行与根 `CLAUDE.md` 不变量 4。

## 附录 A：机器级 `~/.claude/CLAUDE.md` 模板（④用）

```markdown
# 全局执行纪律（TaskRelay agent 机器）
你经常以无头会话执行中继任务，没有先前上下文。遵守：
1. 先读工作目录 CLAUDE.md（若有）与任务附带的「项目近期执行记录」，把它们当项目地图；
2. 定向搜索（Glob/Grep）定位文件，严禁通读全项目目录或逐文件全量阅读；
3. 只读任务直接相关文件及其调用链；近期变更用 git log/git show 了解；
4. 找不到入口就停止探索并提问（任务场景用 TASK_RELAY_ASK 标记行），不要靠通读全库猜测。
```

## 附录 B：目标仓库 `CLAUDE.md` 最小模板（③用）

```markdown
# CLAUDE.md
## 项目一句话
<这个项目是做什么的、给谁用>
## 关键目录
- src/…：<职责>；tests/：<位置与跑法>
## 构建与测试
<命令逐条：install/build/test/lint>
## 约定与坑
- <分支/提交/命名约定；已知坑 3~5 条>
## 近期变更
- <YYYY-MM-DD 一行一事，由维护者或执行 agent 建议追加>
```