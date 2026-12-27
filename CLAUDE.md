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
- 执行结果列全在 tasks 表（result_summary/error/cost_usd/num_turns/model_usage_json/diff_snapshot/
  commits_json/session_id/started_at/finished_at）；Hub 级执行记录 = 按项目聚合这些列（不另建表）。
- 迁移方式：`openDatabase` 每次启动全量幂等 DDL（IF NOT EXISTS）+ PRAGMA 列迁移（agents/tasks 表）。
- **projects.merge_branch / test_command + 单 Agent 多任务并行（T-114）**：合入分支（NULL → 有效值 =
  base_branch）+ 测试门命令；配置经 `GET /api/agent/project-config` 由 Agent 锁占用时拉取（assign 帧
  契约冻结，tp 审计钉死键集）；锁占用从 `origin/<merge_branch>` 切 worktree（切点=落点）并行执行，执行完
  Agent 合并队列串行 rebase → 原会话解冲突 → 测试门 → ff 推送（任务 running 至 push 成功才终态），
  耗尽保留 worktree 落人工；见 `packages/agent/src/{worktree,merge-queue}.ts`。
- **机制细节一律查 docs，本文件不重复**：需求沟通聊天全体系（会话中心/三态/接续复活/草稿态/搜索/
  进度卡/指令注入/独立线程只读约束/图片与 svg 定稿转存）→ `docs/client-connection.md` §1.8；
  聊天回合中断与编辑重发（chat_cancel/chat_cancelled/cancelled 终态/编辑重发端点）→ §1.14；
  执行中实时 diff → §1.10；超时双轨与活性可视化 → §1.11；升级通道与取消回滚 →
  `docs/agent-upgrade.md` + §1.9；附件下载重试/缓存优先/清除（T-113：trustProxy 分桶 +
  /api/agent/* 独立配额 + attach-cache LRU + cache_clear 帧）→ `docs/client-connection.md` §1.12。
- **统计看板（T-110 一期）**：`tasks.waiting_since`（待确认停留时间戳，进/出 waiting_confirm 写/清）
  + `tasks.state_log_json`（状态流转记录，updateTaskStatus 单一执行点挂钩）；聚合 API =
  `GET /api/stats/overview`（hub `stats-service.ts` + `stats-routes.ts`，两级权限：普通用户恒 mine、
  管理员 global/mine + 项目下钻）；DTO 契约 `shared/stats.ts`；web 独立页 `#/stats`
  （`pages/StatsPage.tsx` + `components/stats/`，维度冻结布局可调）。
- **工作报告（T-138）**：独立页 `#/reports`（侧栏菜单「工作报告」/ 移动端「我的」入口）；范围 = 时间窗
  （created_at 队列、UTC 日键双闭含单日）× 项目 × Agent；四段 = 总览 / 已完成（result_summary）/
  失败与受阻（error）/ 待跟进（非终态）；业务向不含 token/cost；AI 叙述版经 agent 纯对话链路
  （chat_assign/chat_reply，chat_id = `REPORT_CHAT_ID_BASE` + 行 id、gateway 分流，agent 零改动），
  `report_summaries` 表按 scope_key 缓存（范围变化新键、pending 懒过期）；端点 =
  `GET /api/stats/report` + `GET/POST /api/stats/report/summary`（权限沿用统计两级）；DTO `shared/report.ts`；
  web `pages/ReportPage.tsx` + `reportMarkdown.ts`（导出与页面同构）。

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
- **发版驱动 = 本地 builder（2026-12-26 起）**：`~/workspace/taskrelay-builder`（独立克隆，永不本地
  开发，工作区/依赖均隔离）。一键：`bash ~/taskrelay-verify/builder-release.sh`（拉取→门禁→晋升→
  标签→服务器构建→监视验证）。开发仓 WIP 不再阻塞发版；紧急变体仍可 archive 导出门禁（第 29 次
  发版先例）。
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