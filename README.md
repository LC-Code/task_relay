# TaskRelay · 任务中继站

多机 Claude Code 任务中继系统：Web/小程序下发任务 → Hub 调度 → 各机器 Agent 用 Claude Code CLI 无头执行（stream-json；executor_backend 配置 cli/sdk，默认 cli）→ 线程消息/进度流/产物/diff/自动提交推送回传。支持接续链、提问-答复环、定时调度、多用户隔离。

功能全景见下方「核心功能」；规划与评审文档：`docs/`（PRD / architecture / client-connection / agent-discipline / agent-upgrade / deploy-allinone / task_list / reference-platform-analysis / review-findings-v1/v2）。

## 架构一览

```
Web/小程序 ──HTTPS+WSS──► Hub（云服务器/WSL2 Docker）──WSS（Agent 反向连接，NAT 友好）──► Agent×N
                          SQLite + cron 调度 + 产物存储        Claude Code CLI 无头执行
```

- **Hub**：Fastify REST + WS gateway + 调度器；SQLite(WAL)；多用户 JWT（token_version 吊销）
- **Agent**：零第三方 CLI 依赖（原生 CLI 随 SDK 平台包内置，linux-x64 ~400MB；cli 后端直接 spawn）；断线缓冲+重连对账；per-workdir 文件锁（独立聊天线程不取锁、与任务并发）
- **协议**：`packages/shared` 为单一事实源（状态机主表/WS 帧/DTO/标记行解析）
- **新会话上下文（T-8）**：assign prompt 统一烘入源任务摘要 + 项目近期执行记录（Hub 级）+ 探索纪律 + 可视化验收指令，新会话免通读全项目；详见 `docs/agent-discipline.md`
- **升级通道**：hub 基线 = 下发 tarball 的 VERSION（agent 包版本+构建 SHA）→ agent 落后自动推送 → 空闲 drain → sha256 校验 → dist 交换（dist.old 留回滚，绝不改写已推送历史）；详见 `docs/agent-upgrade.md`

## 核心功能

- **任务看板与治理**：看板泳道（待领取/待确认/进行中/待验收/终止态）、接续链与横向谱系带展示、归档任务、按优先级降序派发（urgent>high>medium>low，同级 FIFO）
- **执行与验收**：stream-json 进度线程、提问-答复环（选项回显）、可视化验收（效果图上传 + 魔数校验）、diff + 自动提交推送（失败不再静默：status 事件落任务线程 + daemon 日志留痕）
- **需求沟通聊天**：建任务前「聊一聊」侧栏讨论 → 会话中心页（`#/chats`）历史找回与续聊 → 「转为任务」建任务完整转存；**图片收发**（≤3 张/条、单张 ≤5MB）+ SVG 围栏代码块回复线框图；独立聊天线程与任务并发，安全兜底 = 只读硬约束 `CHAT_DISALLOWED_TOOLS`
- **通知**：通知中心 + 悬浮 toast（任务派发/终态等事件实时下行）
- **任务详情页**：页头信息带 + 横向谱系带 + ≥1440px 双栏（里程碑时间线/信息卡/产物画廊）+ 对话流 Markdown（任务内容 = 首条用户气泡、执行结果 = 末条 agent 气泡，失败红色错误块收尾）
- **移动端**：App 壳（底部五槽 Tab + 列表看板 + 全屏会话 + 我的页）、返回键全覆盖、全屏会话沉浸式滚动
- **定时任务**：cron 计划调度（时区显式配置；DST 语义：不存在时刻跳过/歧义取首次；50s 幂等护栏防双触发）
- **Agent 管理**：多机接入、token AES-256-GCM 加密落库、版本徽章（`x.y.z+sha`）与升级通道、跨平台安装器（Linux/macOS/Windows）

## 访问方式（交付产物如何打开）

| 入口 | 地址 | 说明 |
|------|------|------|
| **生产（主入口）** | `https://47.94.48.220/` | Caddy TLS 443 → loopback 8082 all-in-one 单容器（nginx 静态 + `/api` 反代）；库中无 admin 时首个注册用户即 admin |
| 本机 all-in-one | `http://localhost:8082` | 与生产同形态单容器（`deploy/Dockerfile.allinone`） |
| 本机两容器（开发/测试） | Web `http://localhost:8081` / Hub 直连 `http://localhost:8080` | `cd deploy && docker compose up -d --build`；**不作发布形态** |
| Agent 接入 | `wss://<host>/api/agent/ws` | Agent 的 `hub_url`；生产经 nginx 反代（443 → 8082，容器内 hub 仅 loopback 8080） |

代码/文档：本仓库 `packages/` 四工作区 + `docs/`。
发布形态与服务器端一键发版（标签先行契约）：`docs/deploy-allinone.md`（§2 构建推送 / §9 服务器端）。

## 快速开始

### 1. Hub（云服务器或本机 Docker）
```bash
cp .env.example .env   # 填 HUB_JWT_SECRET（≥32 字符随机）
cd deploy && docker compose up -d --build   # 开发/测试两容器形态
# 发布形态 = all-in-one 单容器（deploy/Dockerfile.allinone，nginx 8082 = 静态 + /api 反代）：
#   构建传 --build-arg BUILD_SHA=$(git rev-parse --short HEAD)（agent VERSION = x.y.z+sha 注入）
# 服务器端一键发版（标签先行）：先 git tag release-<agentVER>+<短SHA> && git push origin <标签>，
#   再在服务器执行 bash deploy/server-release.sh（拉标签→构建→push 私仓→重建容器→验证）
```

### 2. Agent（目标机器）
```bash
# 前置：Node ≥20、ANTHROPIC_API_KEY（或 claude login，无人值守不推荐）
sudo bash deploy/agent-install.sh --hub wss://your-domain --token tr_xxx --project-id 1 --workdir /home/u/proj
# 脚本：建专用非 root 用户 → npm ci → 0600 配置 → systemd 单元 → /mnt/c 可读性警告
# 目标机无仓库时用 hub 下发跨平台 node 安装器（agent token 鉴权；Linux/macOS/Windows 同一代码源）：
curl -fsSL -H "Authorization: Bearer tr_xxx" https://<hub-host>/install.mjs -o /tmp/agent-install.mjs
node /tmp/agent-install.mjs --src https://<hub-host> --hub wss://your-domain --token tr_xxx --project-id 1 --workdir /home/u/proj
# Linux 加 sudo（root 时建专用用户 + systemd）；macOS 去掉 sudo（当前用户 + launchd）；
# 自定义监控脚本替代系统自启：追加 --no-service（之后 cron/tmux/自有 supervisor 拉起）；
# Windows 用 curl.exe 下载 + node 运行（任务计划程序自启），或推荐 WSL2 内走上述 Linux 流程
```

### 3. Web
浏览器访问 Hub 地址 → 注册（待启用）→ 管理员在「用户管理」启用 → 登录 → 建项目/Agent/任务。
Agent 管理页创建/重置时展示明文 token；落库为 AES-256-GCM 密文，属主可在列表「接入」弹窗自动取回
（加密存储上线前的旧行不可恢复，用「重置」轮换）；重置即轮换旧 Key 失效。

### 4. 定时任务
调度管理页建 cron 计划（时区显式配置；DST 语义：不存在时刻跳过/歧义取首次；50s 幂等护栏防双触发）。

## 安全注意事项（威胁模型摘要）

- **bypassPermissions 不是沙箱**：workdir 白名单只约束目录选择，不限制 Claude 文件/命令访问面；任务仓库内提示注入可读取/外传 Agent 机器凭据。缓解：专用非 root 用户 + 静态 deny 规则 + SDK sandbox 配置 + 容器部署（推荐）+ maxBudgetUsd 熔断。**README 必须随部署分发此节**（PRD F9）。
- executor 同用户可读资产：ANTHROPIC_API_KEY（env）、agent_token（config 0600）、git 凭据、WSL2 /mnt/c Windows 凭据。
- agent Key 落库为 AES-256-GCM 密文（密钥派生自 HUB_JWT_SECRET，与 DB 同机为信任边界）；认证校验仍走
  sha256 哈希。DB+密钥同机泄露=全部 agent Key 泄露；需更强隔离应外接 KMS。取回端点仅属主可访问且留审计（agent_token_reveal）。
- 传输：生产强制 HTTPS/WSS；测试期 `ws://` 仅允许 loopback（Agent 侧 scheme 强校验）。
- 升级通道：agent-src.tgz 附 sha256 校验和（安装器 `--upgrade` 验证）；升级前 drain 门禁（不打断在跑任务）；
  旧 dist 保留可回滚（dist.old；已推送提交只 revert 不改写历史）。升级不改变上述「非沙箱」前提。
- 备份 runbook：WAL checkpoint 后文件级备份 SQLite + data/ 卷（卷属主 0700）；恢复=停服→拷回→起服。
- 密钥轮换：HUB_JWT_SECRET 轮换=全员重登；agent token 重置即失效。

## 微信小程序（Phase 5 预留）

域名要求：`wss://` + HTTPS 证书 + **ICP 备案** + 小程序后台 socket 合法域名白名单。
契约：`POST /api/auth/wechat`（code2session）+ `bind`（须有效 JWT 或密码+邮箱验证码，openid 永不客户端传入）。

## 轮询降级模式

WS 不可用时 Agent `--poll`：heartbeat/claim/messages/status/attachments/followups/reconcile（与 v8 同构）；传输安全要求不降级。

## 开发

```bash
npm install && npm run test          # 全 workspace 测试
npm run test:coverage -w @taskrelay/hub   # 覆盖率门槛 80/75/80/80 硬编码
npm run typecheck
```

发版纪律：diff 触及 `packages/agent|shared` 必须 bump agent 版本（`node deploy/release-check.mjs` 自检）；
发布/回滚 runbook 见 `docs/deploy-allinone.md`。