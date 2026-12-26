# CLAUDE.md · TaskRelay 项目地图

> 本文件会被 Claude 会话启动时自动加载（执行器 `settingSources` 含 project 源）。
> 用途：让新会话开局就有项目地图，**不要通读全项目**；细节按文末指引跳转 docs/。
> 维护约定：架构级变化时同步更新本文件（保持精炼，≤150 行）。

## 语言纪律（所有会话强制，与 T-97 hub 侧语言纪律块双保险）

1. **面向用户的一切自然语言输出一律简体中文**：任务回复、进度叙述、验收说明、聊天对话、
   结果摘要、错误解释；**`think`（extended thinking）同样用简体中文**，不中英混排。
2. **不翻译的对象**：代码/标识符/命令/日志原文/报错引用保持原样（证据不转写）；
   无合适中文译名的技术名词可用英文原词，但整句框架必须是中文。
3. 提交信息沿用既有约定：中文 conventional commits。

## 这是什么

TaskRelay = 多机 Claude Code 任务中继系统：Web 下发任务 → Hub 调度 → 各机器 Agent 用
Claude Code CLI/SDK 无头执行（stream-json）→ 线程消息/进度流/产物/diff/自动提交推送回传。

```
Web/小程序 ──HTTPS+WSS──► Hub（Fastify + SQLite WAL + cron 调度）──WSS（Agent 反向连接，NAT 友好）──► Agent×N
```

## Monorepo 结构（npm workspaces + TypeScript，Node ≥20）

| 目录 | 职责 | 关键文件 |
|------|------|----------|
| `packages/shared` | **协议单一事实源**：状态机主表/WS 帧/DTO/标记行解析 | `constants.ts`、`state-machine.ts`、`protocol.ts`、`dto.ts`、`markers.ts` |
| `packages/hub` | Fastify REST + WS 网关 + 调度器 + SQLite | `services/task-service.ts`（状态机唯一执行点 + assign prompt 烘入）、`services/chat-service.ts`（需求沟通聊天编排）、`services/execution-history.ts`（Hub 级执行记录）、`ws/gateway.ts`、`db/schema.ts`、`routes/rest.ts`、`routes/chat-routes.ts`、`scheduler/` |
| `packages/agent` | 目标机 runner：WS 反连 + 无头执行 + 断线缓冲/对账 | `runner.ts`（SDK/cli 统一执行循环）、`chat-runner.ts`（聊天回合纯对话执行）、`cli-executor.ts`（缺省后端，直接 spawn CLI）、`ws-client.ts`、`queue.ts`、`config.ts`、`git.ts` |
| `packages/web` | React 19 + Vite 管理 UI | `pages/`、`components/`、`ws/useTaskEvents.ts` |
| `deploy/` | Docker/compose/nginx/systemd/跨平台安装器 | `docker-compose.yml`、`agent-install.sh`、`agent-install.mjs`、`Dockerfile.allinone` |
| `docs/` | PRD/架构/评审/纪律/bug 报告 | `architecture.md`（v2.2 最全）、`agent-discipline.md`（执行器纪律与新会话上下文机制） |

## 常用命令

```bash
npm install && npm run build            # 全 workspace 安装+构建
npm run test                            # 全 workspace vitest
npm run test -w @taskrelay/hub          # 单 workspace（hub | agent | web | shared）
npm run test:coverage -w @taskrelay/hub # 覆盖率门槛 80/75/80/80（硬编码于各 vitest.config）
npm run typecheck                       # tsc -b 全仓
git pull --rebase origin main           # 推送前同步（多机 Agent 自动推进 main）：先本地 commit 再变基，冲突 → git rebase --continue；勿手动 stash/pop
HUB_ORIGIN=http://127.0.0.1:8082 npm run dev -w @taskrelay/web  # 本地 UI 快速开发（日常迭代首选）：vite dev HMR 秒级生效，/api+WS 代理到 8082 allinone 的 hub，免重建镜像
cd deploy && docker compose up -d --build  # 本机一键全栈（hub 8080 + web 8081）
```

## 核心不变量（改动勿破）

1. **状态机**：任务状态迁移只经 `canTransition`（主表 `shared/constants.ts` TASK_TRANSITIONS）；
   hub `task-service` 是唯一执行点；终止态守卫 `isTerminal`。
2. **IDOR**：所有 `:id/:publicId` 资源路由先做 user 归属校验，违者一律 **404**（not_found 语义），不给 403。
3. **shared = 单一事实源**：协议帧/DTO/状态机改动必须先改 shared 再同步 Hub/Agent/Web 两端；
   `test/third-party/` 与 `tp-` 前缀文件是第三方 conform/审计测试——**改实现，不改测试**。
4. **assign prompt 烘入**：`buildAssignPrompt` = 源任务摘要（接续时）+ 项目近期执行记录（Hub 级，
   排除源任务）+ 探索纪律块（DISCIPLINE_BLOCK）+ 可视化验收块（VISUAL_ACCEPTANCE_BLOCK）；
   机制详解见 `docs/agent-discipline.md`（T-8：新会话免通读全项目）。
5. **最小 env**：runner 不 spread `process.env`；SDK `env` 选项为替换语义且在 systemd 上下文会破坏
   CLI 认证——认证变量由 daemon 进程环境继承（unit EnvironmentFile）。
6. **机密**：agent token 落库 AES-256-GCM 密文（密钥派生自 HUB_JWT_SECRET）+ sha256 哈希校验；
   明文只在创建/重置/属主取回时出现。bypassPermissions 不是沙箱（README 安全节随部署分发，PRD F9）。
7. **成果裁定**：执行前基线快照（临时索引 tree）→ 执行后工作区树 diff；`.taskrelay/` 排除出快照与自动提交。
8. **执行后端**：`executor_backend` 缺省 **cli**（spawn 原生 CLI + stream-json NDJSON，绕开 SDK 控制通道
   在 systemd 下秒死问题），`sdk` 可选；两者产出 SDK 同形消息，runner 循环零改动。
9. **超时双轨（T-102）**：任一入站 SDK 消息（含 stream_event）刷新活性锚点——持续静默超
   `idle_timeout_s`（agent config 缺省 600s）才 `fail{idle_timeout}`；`timeout_s` 降级墙钟兜底
   （缺省 6h，`timeout_s=NULL` 用平台缺省）；waiting_confirm 期间 run 已定态无计时器。对话线程
   活性可视化：`chat_tool_activity` 帧（≥10s 节流）→ hub 合成 chat.event 行（kind=tool_activity、
   id=-(回合 message_id)、不落库）→ web 思考气泡下活动条；waiting_confirm 超阈值（缺省 24h，
   `HUB_WAITING_REMIND_S`）提醒恰好一条进绑定会话（只提醒不熔断）。详见 docs/client-connection.md §1.11。

## 数据模型速记

- `tasks.followup_of / parent_source` 存**内部 id**（public_id `T-<n>` 只用于 API 边界与展示）。
- 执行结果列都在 tasks 表：`result_summary/error/cost_usd/num_turns/model_usage_json/diff_snapshot/commits_json/
  session_id/started_at/finished_at`；Hub 级执行记录 = 按项目聚合这些列（不另建表）。
- **执行中实时 diff（T-79 乙）**：tasks.`live_diff/live_diff_truncated/live_diff_at` 三列=agent
  `task_live_diff` 帧最新态（≥10s 节流+内容变化才发、64KB 字节截断）；下行 USER_PUSH 第 9 帧
  `task.live_diff`，断线重连走任务行 REST 兜底；终态清列（diff_snapshot 权威）；机制详见
  `docs/client-connection.md` §1.10。
- 迁移方式：`openDatabase` 每次启动全量幂等 DDL（IF NOT EXISTS）+ PRAGMA 列迁移（agents/tasks 表）。
- **需求沟通聊天**（建任务「聊一聊」侧栏 + **会话中心页 T-63**）：`chat_sessions/chat_messages` 表
  + Agent 帧 `chat_assign/chat_reply/chat_fail`（纯对话通道：无标记行/产物/git）+ 用户推送第 8 帧
  `chat.event{session_id,message}` 实时下行（回传落库后 hub 推会话属主；REST 轮询保留作断线
  重连兜底）；`tasks.chat_session_id`（无 FK 同 schedule_id 先例）→ 沟通记录烘入 assign prompt。
  **任务进度进伴随会话（T-γ）**：`chat_progress{chat_id,task_id,content,milestone?}` 帧 →
  `chat_messages(kind=task_progress, role=system, milestone 列)`（时间线交织=web「任务进度卡片」；
  纯下行不占回合）；`assign` 帧携 `chat_id?`（未绑定省略=零进度行为）；固定事件=started（runner）+
  complete/failed/cancelled（hub 终态同点先落库、会话后转 converted）；里程碑=纪律块
  `CHAT_PROGRESS: <一句话>` 标记行（shared markers 解析，配额 30/会话）；详见 client-connection.md §1.8。
  **执行中指令注入（T-δ）**：执行期用户消息先走只读**判定回合**（judging→confirm 卡片，人工
  「注入/忽略」确认，不自动分流；频控 5、agent caps 须有 inject）→ `task_inject` 帧 → **回合边界
  温和注入**同一 CLI 会话（cli 双向 stdin / sdk prompt 异步 iterable；桥按 message_id 幂等、
  waiting_confirm 持有续传）→ `task_inject_ack` 状态只前进；任务线程 comment 留痕 + chat.event
  徽章实时收敛；终态取消 pending；hello 重连对账重发（断线不丢）；详见 client-connection.md §1.8。
  **会话三态（T-β 全生命周期伴随频道）**：active=未绑定永活可转化，绑定任务存续期=伴随频道
  （可续聊补需求）；converted=绑定任务终态（done/failed 含僵尸处置）→ 归档只读+「接续任务」
  入口（closed 不复活）；closed=人工弃置（仅未绑定 active 可关），只读无转化入口。
  **接续复活（T-80）**：converted 会话可经接续任务复活回 active——建任务四校验仅接续场景
  （followup_of 非空）放行 converted，任务创建事务内复活+绑定原子生效；首条消息路径走
  POST /api/chat/sessions/:id/revive（复活+落首条原子，closed/active 拒 409 session_not_active）；
  会话 DTO `task_chain` = 绑定任务链（followup_of 串接，链尾=当前绑定），会话头渲染接续链条
  （历史可点/当前高亮/超 3 折叠）；任务详情与会话中心两个接续入口按源会话现状分派
  （converted→继承复活；active 被占用/closed/拉取失败→降级新建+徽章提示）。
  **建任务=转化**：带 chat_session_id 四校验（须 active，接续场景 converted 放行——T-80；
  进行中回合→409 turn_in_progress；被其他非终态任务占用→409 chat_session_occupied；
  跨项目/他人→404 chat_session_not_found）→
  会话保持 active **不关闭**，其他任务残留引用清 NULL（转化独占）；取消（含取消并回滚/强制
  升级取消）→ 软解绑回 active（任务行保留引用）；cancelled→pending 重新排队：原会话 active
  且未占用则恢复绑定、否则清引用，重跑前重置执行结果列（agent_id 一并清）。DELETE 会话守卫：
  非终态绑定→409 chat_session_bound；converted→409 session_not_active；closed 幂等 204。
  summarize 仅 active 放行（busy 回合 409 turn_in_progress；closed 放行旧设计已废除）；会话
  DTO 带 `task{public_id,status}` 绑定引用（+`task_chain` 绑定链，T-80），会话中心↔任务详情
  互链（「沟通会话」`#/chats/:id`）。
  T-α 草稿态：点「聊一聊」只开草稿面板、首条消息发出才建会话（POST 携 first_message 原子路径；
  24h 懒回收已移除，CHAT_SESSION_CAP=20 兜底）。列表 API
  `GET /api/chat/sessions?project_id=&status=[&q=]`（preview/message_count 聚合；q=主题∪消息正文
  检索，命中行携 match 片段——T-81 会话中心搜索 + 建任务对话框「改用已有会话」弹窗共用）。**独立聊天线程**（T-54）：聊天不取 per-workdir 锁、与任务
  并发，安全兜底 = 只读硬约束 `CHAT_DISALLOWED_TOOLS`（deny 写类/委派类，bypass 下仍生效）。
  **图片收发**：消息带 `image_ids`（≤3 张/条、单张 ≤5MB，uploads 表引用）→ `chat_messages.attachments_json`
  + `chat_assign.images?` 元数据（不内联 base64）；agent 经 `GET /api/agent/uploads/:id` 下载到仓库外
  临时目录供 Read（回合末清理），web 经 `GET /api/uploads/:id`（JWT）显示缩略图/灯箱；web 输入框
  支持选图与 **Ctrl+V 粘贴截图**（同一 pickImages 上传管线，校验同源）；Agent 可用
  svg 围栏代码块回复线框图（web 渲染为 data-URI `<img>`，DOM 零 svg 节点）；**定稿线框用
  ```` ```svg final ```` 围栏**（可多张，web 加「定稿」徽章）——「从对话生成」建任务时全部 svg 围栏
  经 shared `svg.ts` 净化转存为任务附件（定稿 `final-<消息id>.svg` 标识验收样例并烘入 assign
  prompt 验收块、草稿 `svg-<消息id>.svg` 仅参考；与图片合并 ≤20）；会话图片**完整转存**为任务
  screenshot 附件；svg 附件下载路由加 CSP sandbox（净化拒 `<script` 之外双保险）。机制详见
  `docs/client-connection.md` §1.8。
- **升级通道与取消回滚**（二期）：`agents.caps_json/upgrade_state/upgrade_state_json` 列 + 帧
  `upgrade`（下行）/`upgrade_accepted/deferred/done/failed`（上行）+ `cancel.rollback?`/`hello.caps?`
  可选字段；hub 基线 = 下发 tarball 的 VERSION，推送状态机 pushed→accepted→draining→done/failed，
  进行中派发排除；agent 回滚核心 `packages/agent/src/rollback.ts`（基线树恢复 + 已推送提交 revert 绝不改写
  历史）+ 推送通道 `upgrade-push.ts`（drain 门禁 + pending-upgrade.json 持久化）+ tarball 清单 =
  agent+shared 闭包裁剪（构建期 `trim-agent-lockfile.mjs`，deps 阶段默认跳过；ci 失败三级阶梯
  `--ignore-scripts` 降级兜底）。机制详解见 `docs/agent-upgrade.md` 与 `docs/client-connection.md` §1.9。

## 测试约定

- vitest + AAA 模式；hub 用临时目录真 SQLite（`openDatabase`）+ `app.inject`；执行器经 `RunnerDeps.query`
  测试替身注入；web 用 jsdom + testing-library（`test/helpers/` 有 fakeApi/mockSocket/fixtures）。
- 每包覆盖率门槛 lines 80 / branches 75 / functions 80 / statements 80，CI 级硬编码。

## 部署速记

- **任务完成标准（2026-12-22 放宽，原「任务完成即部署」强制约束废止）**：任务完成 = 单元/集成测试全绿
  （覆盖率达标）+ 行为变更类任务经一次性 hub E2E 验证；**不再要求每任务构建 all-in-one 镜像部署**。
  测试一律用轻量形态、不依赖 all-in-one：vitest（hub `app.inject` + 临时 SQLite / web jsdom）、一次性
  hub 进程（随机端口 + 假 CLI + 真 git fixture，脚本在 `~/taskrelay-verify/`）、无头浏览器截图。
- **部署分工（2026-12-24 起，用户决定）**：**发版 = 服务器端一键发版**（生产：标签先行 +
  `deploy/server-release.sh`，见下条）；**本地 WSL 8082 all-in-one 仅作开发测试实例，不再随发版同步**
  （本地镜像允许落后生产）。本地开发测试形态构建/运行步骤：
  `docker build -f deploy/Dockerfile.allinone --build-arg BUILD_SHA=$(git rev-parse --short HEAD) -t taskrelay-allinone:latest .`（仓库根目录）→
  `docker rm -f taskrelay`（如存在）→ `docker run -d --name taskrelay --restart unless-stopped
  -p 127.0.0.1:8082:8082 -e HUB_JWT_SECRET="$(grep '^HUB_JWT_SECRET=' deploy/.env | cut -d= -f2)"
  -v taskrelay-data:/data taskrelay-allinone:latest`；验证 `curl 127.0.0.1:8082/api/health`。
- **agent 版本 bump 纪律**：发版 diff 触及 `packages/agent|packages/shared` → 必须 bump
  `packages/agent/package.json` 版本（构建期 BUILD_SHA 注入 `x.y.z+sha`，hub 升级基线 = 下发 tarball 的
  VERSION；不 bump 则 Agents 页无法判定谁落后）。发版前跑 `node deploy/release-check.mjs` 自检（警告级）。
- **服务器端一键发版（2026-12-24 起）**：`deploy/server-release.sh` 在生产服务器本机跑全链路
  （拉标签→构建→push 私仓→重建容器→验证）；宿主只有 git+docker **无 node**（编译打包全在镜像内，
  测试/release-check 质量门在驱动端打标签前做）。**标签先行**：`git tag release-<agentVER>+<短SHA>
  <发布提交> && git push origin <标签>`（与容器 VERSION 一致、每次发版唯一），脚本默认取最近创建的
  `release-*` 标签，`TAG=<ref>` 覆盖。详见 `docs/deploy-allinone.md` §9。
- **分支晋升模型（2026-12-26 起）**：main=开发集成（Agent 自动推进，不受发版约束）；staging=已过
  质量门的确切提交（门禁跑通后 `git push origin staging:<已测SHA>` 对齐，main 后续冒进不影响）；
  production=发版点（发版时 `git push origin production:staging` **快进** → 在 production 顶端
  打标签 → 服务器照旧按标签构建）。指针晋升无合并提交、直线历史不破坏；脚本落后警告对照
  `origin/production`。发版前提不变：工作区干净（未提交内容进不了 `git archive` 快照）。
- 两种形态别混：`deploy/docker-compose.yml`（hub 8080 + web 8081 两容器）是**开发/测试**形态；
  **部署/发布**一律走 all-in-one（`Dockerfile.allinone`，单容器 nginx 8082 = 静态 + /api 反代，
  runbook 见 `docs/deploy-allinone.md`，生产服务器即此形态）。
- 生产（47.94.48.220）：Caddy TLS，公网入口 443，服务端口仅 loopback；服务器侧 git 拉取走 `127.0.0.1:5000`。
- Agent 安装：Linux `deploy/agent-install.sh`；无仓库目标机用 hub 下发的跨平台 `agent-install.mjs`
  （`GET /install.mjs`，agent token 鉴权）。

## 已知坑

- **WSL2 本机**：node 在 `~/.local/opt/node/bin`（非交互 shell 默认 PATH 没有，需先 export）；
  目标仓库放 `/mnt/c` 有性能与权限问题（安装器会警告）。
- **better-sqlite3 是原生模块**：node 大版本升级后需 rebuild（root package.json `allowScripts` 白名单）。
- 各包 `dist/` 是构建产物：grep/搜索时排除，避免读到过期副本。
- **web 图标 = CSS mask，DOM 零 `<svg>`**：第三方 XSS 审计 `test/third-party/xss.tp.test.tsx` 断言受审
  组件树内无 svg 节点，运行时图标库（如 lucide-react 组件）直接违规。几何源 lucide-react（web devDep），
  加图标在 `packages/web/scripts/gen-icons.mjs` 的 ICONS 加名后 `npm run gen:icons`
  （同批产出 `src/icons.css` + `src/icons.gen.ts`，勿手改）；组件 `components/Icon.tsx`。
- GitHub remote：`git@github.com:LC-Code/task_relay.git`（main，直线历史）；提交信息用中文 conventional commits。

## 文档指引

`docs/architecture.md`（架构 v2.2，改动前必读相关节）· `docs/agent-discipline.md`（执行器探索纪律、
Hub 级执行记录、CLAUDE.md 部署指南）· `docs/PRD.md` · `docs/client-connection.md`（协议帧穷举以其中 §6 为准）·
`docs/deploy-allinone.md` · `docs/task_list.md`（任务台账）。README「安全注意事项」节必须随部署分发。