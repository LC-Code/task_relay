# TaskRelay 架构设计 v2.2

> v2.1 变更：§3 迁移主表按"新机制每条路径走一遍"补全（二审 systemic 根源修复）；
> §5 补 SDK 原生 sandbox 主护栏/最小 env/标记语义定案/去重/洁净检查/abort 政策；
> §6 补审计日志/密钥管理/用户 WS 吊销/资源上限/生产 envelope；§4.2 轮询端点清单统一。
> 协议 schema 单一事实源 = packages/shared；接入生命周期细节见 client-connection.md。 **v2.2 补丁记录：review-findings-v2.md §六**。

## 1. 总体架构

```
┌──────────────┐  ┌──────────────┐  ┌─────────────┐
│  Web 前端     │  │ 微信小程序(未来)│  │ REST 客户端  │
└──────┬───────┘  └──────┬───────┘  └──────┬──────┘
       │ HTTPS+WSS(ticket)│                 │
       ▼                 ▼                 ▼
┌─────────────────────────────────────────────────┐
│                 Hub (单实例; 云服务器/WSL2 Docker) │
│  Fastify REST ─ JWT(token_version) ─ 限速+审计    │
│  WS Gateway ─ 用户推送(吊销主动关闭) / Agent 接入   │
│  cron 调度器(时区+DST 语义+幂等护栏)               │
│  SQLite(WAL, 单写者批量写队列) ─ users/agents/     │
│    projects/tasks/messages/task_events/artifacts/ │
│    schedules/wechat_bindings/audit_logs           │
│  产物存储 data/artifacts/{userId}/{taskId}/        │
└────────────────────┬────────────────────────────┘
                     │ WSS 主通道 (Agent 反向连接; 降级=轮询)
          ┌──────────┼──────────┐
          ▼          ▼          ▼
     ┌───────── ┌───────── ─────────┐
     │ Agent 本机│ │ Agent 机器B│ │ Agent 机器C│
     │ SDK runner│ │ SDK runner│ │ (CLI 未来) │
     └───────── └───────── ─────────┘
```

- **执行引擎**：`@anthropic-ai/claude-agent-sdk` 0.3.x。主包零 runtime 依赖；CLI 经平台
  optionalDependencies 原生包分发（linux-x64 ~324MB），peerDeps zod@^4 等；安装 **npm ci+lockfile**、
  禁 --omit=optional、磁盘预算 ~400MB。Node≥18.14.0；WSL2=glibc=linux-x64。
- **认证**：ANTHROPIC_API_KEY（systemd EnvironmentFile 600；SDK 不自动读 .env）；
  订阅 OAuth 登录对无人值守有风险（安装脚本警告）。

## 2. Monorepo（npm workspaces + TypeScript）

```
taskRelay/
├── docs/                      # 7 份规划/评审文档
├── packages/
│   ├── shared/                # zod 单一事实源: WS 帧/REST DTO/迁移主表/标记行解析
│   ├── hub/
│   │   ├── src/db/            # better-sqlite3+migration+repository((id,user_id) 双参)
│   │   ├── src/routes/        # auth/users/agents/projects/tasks/messages/artifacts/schedules
│   │   ├── src/ws/            # 用户推送(ticket+吊销关闭) / Agent 接入(单连接/对账/分帧)
│   │   ├── src/scheduler/     # cron-parser ticker+时区+DST 语义+幂等护栏
│   │   └── src/services/      # taskService(主表/守卫) markerService artifactService audit
│   ├── agent/
│   │   ├── src/runner/        # SDK query: started/abort/budget/sandbox/min-env/execPath
│   │   ├── src/marker/        # 三层捕获(流式预警/最终确认/存档补扫)+去重+顺序
│   │   ├── src/uploader/      # 缓冲+有序补传 / 产物上传(配额/归属/去重)
│   │   └── src/queue/         # Hub 派发制+per-workdir 文件锁+pidfile 实例锁
│   └── web/                   # React+Vite: 看板/详情/管理页; sanitizer 渲染
├── deploy/                    # Dockerfile/compose/nginx/agent-install.sh(npm ci)
```

## 3. 数据模型与状态机（SQLite）

```sql
users        (id, email UNIQUE, password_hash, name, role, status,
              token_version INT DEFAULT 1, created_at)
projects     (id, user_id, name, repo_path, base_branch, color, description, created_at)
agents       (id, user_id, project_id, name, description, location, executor_type DEFAULT 'claude',
              token_hash, key_mask, allowed_workdirs JSON, max_concurrency INT DEFAULT 1,
              status, last_seen_at, version, done_count, created_at)
tasks        (id, public_id UNIQUE, user_id, project_id, agent_id NULL, schedule_id NULL,
              followup_of NULL, parent_source NULL, kind DEFAULT 'task',
              chat_session_id NULL,                              -- 需求沟通聊天（无 FK 同 schedule_id 先例）：
                                                                 -- T-β 建任务=转化绑定：会话保持 active 成为任务
                                                                 -- 伴随频道（沟通记录烘入起始上下文，会话不关闭）
              title, description, priority, status,
              permission_mode,                                  -- assign 时审计快照（Agent 配置 only）
              timeout_s NULL, max_budget_usd NULL, auto_commit_push DEFAULT 1,
              session_id NULL, result_summary, error,
              tokens_in, tokens_out, cost_usd, num_turns, model_usage_json,
              diff_snapshot, commits_json, archived_at, starred_at,
              created_at, assigned_at, started_at, finished_at)
chat_sessions(id, user_id, project_id, session_id NULL,          -- 最近一轮 CLI 会话（resume 接续；
              status DEFAULT 'active', summary_json NULL,        -- executor_error 失败清空自愈）；
              created_at, updated_at)                            -- status 三态（T-β）：active=永活可转化/
                                                                 -- 绑定期伴随频道；converted=绑定任务终态
                                                                 -- 归档（只读+接续）；closed=人工弃置（只读）
                                                                 -- summary_json=「从对话生成」产物 {title,description}
chat_messages(id, chat_session_id, role, kind DEFAULT 'message', -- role=user/agent/system；
              content, status DEFAULT 'replied', error NULL,     -- kind=message/summarize_request/summary；
              created_at)                                        -- status=pending/replied/failed（懒过期置 timeout）
messages     (id, task_id, author_type, author_id NULL, kind, content, options_json, meta_json, created_at)
task_events  (id, task_id, seq INT, type, payload JSON, created_at)   -- 保留策略见 §6
artifacts    (id, task_id, user_id, filename, title, kind, mime_type, size, storage_path,
              sha256, created_at)                                    -- (task_id,sha256) UNIQUE
schedules    (id, user_id, project_id, agent_id NULL, name, cron, timezone,
              prompt_template, enabled, last_run_at, next_run_at, created_at)
wechat_bindings (id, user_id, openid UNIQUE, created_at)
notifications  (id, user_id, task_id NULL, type, body, read_at NULL, created_at)
               -- 系统通知模块：type ∈ shared NOTIFICATION_TYPES（task_done/task_failed/task_waiting_confirm）；
               -- 创建与状态迁移同路径（handleComplete/handleFail/question 帧）；read_at NULL=未读
audit_logs   (id, actor_id, actor_type, action, target, ip, ts)
```

**状态机主表（全部合法迁移；终止态守卫：done/failed/cancelled 后写入一律 409——T-β 例外：cancelled→pending 手动重排队复活边，仅经「重新排队」入口放行）**：

| from | to | 触发 |
|------|----|----|
| pending | assigned | Hub 派发（≤max_concurrency，排除 running_tasks+completed_pending） |
| assigned | running | started{task_id,session_id} 上行 |
| assigned | pending | 看门狗（grace 内未 started）/ supersession 回退 |
| pending | running | 对账：running_tasks×pending 经归属校验（Hub 派发/started 审计记录匹配该 agent） |
| running | waiting_confirm | 最终输出层 ASK 确认（question 消息+options） |
| waiting_confirm | running | 用户答复（answer 下行→Agent 下轮优先恢复） |
| waiting_confirm | done | complete 到达（**问题作废接受落 done**） |
| waiting_confirm | failed | 执行错误/timeout（timeout 在 waiting_confirm 期间暂停） |
| waiting_confirm | cancelled | 用户取消（可取消集合含 waiting_confirm） |
| waiting_confirm | interrupted | 看门狗（Agent 离线超 grace） |
| running | done / failed | complete / fail |
| running | cancelled | 取消传播（abort 后不回写终态，cancelled_ack） |
| running | interrupted | 看门狗（离线超 grace）/ 对账"在线未申报"分支 |
| pending | cancelled / assigned | 取消 / 派发 |
| assigned | cancelled | 取消 |
| pending | done / failed | 对账 flush：断线期间完成的任务补传终态（归属复查后） |
| assigned | done / failed | 同上（grace 未到时 flush 到达） |
| interrupted | running | 对账恢复（Agent 重连申报） |
| interrupted | done / failed | 对账 flush 补传终态 |
| interrupted | pending | 手动重排队（同任务；重派=新建任务见 §4.1） |
| cancelled | pending | 手动重排队复活边（T-β 伴随频道模型：取消任务可「重新排队」重跑，重跑前重置执行结果列；绑定会话仍 active 且未占用则恢复绑定。其余终止守卫不变） |

**迁移完整性方法**：每条新机制路径（问答环/补传/interrupted 恢复/abort 定态/双通道/对账）
逐路径走一遍上表；shared schema 以本表为唯一枚举源+全迁移单测。

## 4. 协议

### 4.1 REST（用户，JWT Bearer；**全部资源路由(:id/:pubId)** 与 body/查询引用 ID 一律 user 归属校验，违者 404）
auth(login/register/logout/wechat/wechat-bind/password) · **POST /api/ws/ticket（独立全路径）** · users(admin+audit) ·
agents(CRUD+reset-key；**无查看明文端点**) · projects(CRUD) ·
tasks(列表过滤[含 archived]/创建[来源任务参数/timeout/priority/auto_commit_push/max_budget_usd；带
chat_session_id=转化绑定伴随频道（T-β），不关会话，转化校验四守卫见 client-connection §1.8]/详情/
取消[含取消并回滚；绑定会话软解绑回 active]/重派/重新排队[interrupted|cancelled→pending 复活边
（T-β）：原会话仍 active 且未占用→恢复绑定、否则清引用；重跑前重置执行结果列+agent_id]/
归档·解档[仅终止态可归档；解档=重新放入看板，状态不变]) ·
tasks/:pubId/messages(列表/答复/参考图) · tasks/:pubId/artifacts · artifacts/:id(attachment 白名单) ·
notifications(列表[+unread_count]/单条已读[幂等]/全部已读；IDOR 同总规则) ·
chat(sessions 创建[绑定项目]/列表[status=active|converted|closed 过滤；列表项含 task 绑定任务引用]/
详情[全量消息，轮询主读路径]/关闭[仅未绑定 active 可关；绑定守卫 409]/messages 发送/
summarize 总结回合[仅 active 放行]；IDOR 同总规则；会话三态与全生命周期见 client-connection §1.8) ·
schedules(CRUD) · ws(ticket)

### 4.2 Agent 通道
**WS 帧（穷举以 client-connection §6 为准）**：下行 hello_ok/assign/chat_assign/cancel/answer/pong/reconcile_reject；
上行 hello(含 running_tasks+completed_pending)/started/event_batch/complete/fail/cancelled_ack/
ignored/ping/agent_ready/flush_done/reconcile/chat_reply/chat_fail。关闭码 4401/4403/4409/4410/4429。
**聊天通道（chat_*）**：需求沟通独立帧组（纯对话：无标记行/产物/成果裁定/git）；断线不缓冲，
Hub 懒过期兜底（client-connection §1.8）。
**轮询降级端点（统一清单，与 v8 同构）**：POST heartbeat · GET tasks?status=pending ·
GET tasks/:pubId · GET tasks/:pubId/state · GET tasks/:pubId/context ·
GET tasks/:pubId/messages?after · POST claim(原子 409) · PATCH tasks/:pubId/status ·
POST tasks/:pubId/messages · POST tasks/:pubId/attachments · POST tasks/:pubId/followups ·
**POST reconcile（对账申报等价物）**。X-Agent-Key 头；归属/限速与 WS 同等；
**/context 注入机制：WS 主路径由 Hub 烘进 assign.prompt；/context 仅轮询降级拉取**。

### 4.3 用户 WS 推送（统一命名）
task.created|task.status|task.message|task.event|task.artifact|agent.status|schedule.fired|chat.event
（事件名钉死 8 个——doc-alignment 漂移锁；**系统通知模块不新增帧**：通知落库后，
Web 端由既有 task.status / task.message(question) 帧驱动防抖 REST 校准刷新通知中心；
**需求沟通聊天（P1 基线修订 7→8，经需求方批准）**：chat_reply/chat_fail 落库后 Hub 推
`chat.event {session_id, message=落库消息行}` → 面板亚秒级合并去重（按消息 id）；
轮询 GET /api/chat/sessions/:id 保留作断线重连校准/降级兜底。）

## 5. Agent 执行设计（SDK）

- **权限三选一**（config permission_mode）：(A) bypass 连带 allowDangerouslySkipPermissions:true+
  permissionPrompts:'none'+**非 root 强制**；(B) dontAsk+allowedTools；(C) acceptEdits+canUseTool。
  **permission_mode 显式传**；**血统：仅 Agent 本地配置，tasks.permission_mode=assign 时审计快照**。
- **SDK 原生 sandbox 为主护栏**（经 `settings` 选项下发，绝不依赖 project settings）：
  sandbox.enabled:true + failIfUnavailable:true（硬门）+ filesystem.denyRead[~/.taskrelay,
  ~/.ssh, ~/.aws, ~/.config/gcloud, ~/.claude 凭据]（OS 级，Bash 读同样被拦）；
  Phase 2 实测 linux-x64/WSL2 依赖（preset 与 ENV_SCRUB 互斥 caveat、mask 代理注入）。
  工具级 deny 规则降格 best-effort（不防 Bash 读）。
- **最小 env**：runner 向 executor 显式构造最小白名单 env（必需变量+ANTHROPIC_API_KEY），
  不盲目 spread process.env；SDK Options.env 语义=整体替换（已核实）。
- **query 封装**：cwd=workdir（段感知白名单）；显式 pathToClaudeCodeExecutable（启动 resolve 一次，
  规避 #391）；includePartialMessages（增量=实时进度+UI 预警；与完整消息两层去重）；
  maxBudgetUsd/maxTurns 熔断；persistSession 保持 true。
- **prompt 烘入（T-8）**：assign.prompt = 源任务摘要（接续时）+ 项目近期执行记录（Hub 级终态任务聚合，
  `services/execution-history.ts`，接续任务排除源任务防重复）+ 探索纪律块 + 可视化验收块；执行记录另经
  REST `GET /api/projects/:id/executions` 暴露（IDOR 同项目路由）。新会话开局即有地图，不再通读全项目
  （机制与可选的目标仓库/机器级 CLAUDE.md 部署详见 `docs/agent-discipline.md`）。
- **started**：system/init 即报 {task_id,session_id}→assigned→running。
- **取消/超时**：abortController.abort()（timeout 自 started 起算；waiting_confirm 期间暂停计时）；
  **abort 后无 result→以 abort 定态**；catch 区分 AbortError；迭代器无 result 结束兜底。
- **abort 提交政策：abort 不触发 auto-commit**；线程记录熔断未提交变更清单。
- **workdir 裁定（执行前基线快照）**：执行前经**临时索引**（GIT_INDEX_FILE 落 .git 内、随用随删）
  把工作区快照成 tree 对象——**不触碰工作树/真实 index/HEAD**（原 auto-stash 提案不采纳：侵入用户
  工作树）；含 untracked（受 .gitignore 约束）、排除 `.taskrelay/`；执行后按**基线树→工作区树**
  diff 裁定成果：执行前既有未提交变更不进成果、执行器任务中已提交的变更不漏；无基线（快照失败/
  旧调用方）回退 `git diff HEAD`+untracked。基线按 task_id 记忆化（question→answer 接续复用）。
- **标记行三层捕获**：①流式=行首完整行+跨 chunk 尾块缓冲，**仅 UI 预警**；②最终输出=状态迁移
  确认（ASK→waiting_confirm+question；SPLIT→followups **先于 complete**，重试 3 次，全失败→
  complete 附 split_failed 警告）；③存档补扫（~/.claude/projects/<cwd编码>/<sid>.jsonl 主链 text；
  FILE 并集、ASK/SPLIT 最终优先）。**FILE 上传按 (task_id,sha256) 唯一去重；realpath 限 workdir 内**。
- **watch 兜底**：FileChanged（settle 检测：size 两次采样一致）；跳过 FILE 标记已覆盖路径；
  **#401 门禁：内置工具写入不触发 FileChanged→兜底降级目录轮询扫描**。
- **可选浏览器工具**：config browser_tools→mcpServers 注入 Playwright MCP（allowedTools 含 mcp__playwright__*）；安装脚本检测提示
- **resume**：接续主机制=followup+上下文注入；同机 resume 必须同 workdir；
  target_not_found 确定性失败→兜底新开 session 不重试。
- **并发**：Hub 按 agents.max_concurrency 派发（hello 上报入库）；Agent 侧 per-workdir **文件锁**
  （跨进程；锁文件落自管根 `~/.taskrelay/locks/`，按 workdir 路径哈希命名，不写入项目 workdir）
  +pidfile 实例锁；timeout 排队不计。
- **自动提交推送**：成果快照（基线裁定，见上）→commit→push（3 次重试/非快进合并/
  冲突留痕）；开关状态写 prompt；提交号/结果记线程。
- **写入治理**：event_batch 单事务批量写+写队列化（不阻塞事件循环）；task_events 保留策略
  （终态任务 N 天后压缩/归档）；transcripts 保留策略（避开近期 resume 会话）+磁盘水位告警。

## 6. 安全与治理

- JWT HS256 显式 algorithms；token_version 每请求校验；**用户 WS：user_id→连接映射，
  token_version 变更主动关闭(4401)+WS 最大寿命兜底**；secret 生成/轮换 runbook（轮换=全员重登）
- Agent token：tr_+≥120bit crypto.randomBytes；掩码+reset 轮换；**无明文查看**；活连接 60s 重查
- ticket：原子单次+timingSafeEqual+30s+nginx 日志脱敏；存储声明（单实例内存/多实例 DB）
- WS：Origin 白名单+maxPayload 1MB+每连接消息限速+**握手限速（每 agent_id/user 桶）**+
  zod .strict()+长度上限；停重连只信 close code
- IDOR 总规则（**全部资源路由(:id/:pubId)** 与 body/查询引用 ID 归属校验 404）+repository 双参+跨用户负向测试（含 body 引用）
- Agent 上行/上传/对账/轮询写入 task→agent→user 归属校验；轮询端点同等鉴权限速
- 产物：kind 魔数一致性校验+服务端 mime 推导+attachment 白名单+nosniff+RFC5987 filename+
  storage_path 服务端生成+sha256=(task_id) 唯一去重+下载完整性；缩略图 sharp/libvips+界限
- **审计日志 audit_logs**：auth+admin+key 操作全记录；admin 中间件+负向测试
- 凭据卫生：config 0600/0700；token 不进 argv/ps/日志；init stdin；**per-repo git deploy key
  0600 存 taskrelay home**；EnvironmentFile 600
- 限速：auth 5/分（IP+邮箱）；**API 认证感知分桶（T-121）：持有效 JWT → `u:<user_id>` 桶 600/分，
  无/坏 token → `ip:<req.ip>` 桶 120/分（匿名防攻击语义保留）**；agent 端点独立桶+全局上限；上传 maxFileSize+配额；
  trustedProxy；**资源上限：重组 ≤5MB/每任务事件上限/调度上限/cron 最小间隔 5min**
- 部署：测试期 127.0.0.1；nginx body/超时/脱敏/trustedProxy；CORS 白名单+HSTS；data/ 不静态挂载+
  **卷属主 0700+备份 runbook**；**生产 error envelope（不回显堆栈/SQL）**；CSP default-src 'self'
  无 unsafe-inline+nonce（纵深防御；Web 渲染 sanitizer 为主防线）
- **轮询 scheme 强校验：非 loopback 拒 ws://**；README 信任模型（自更新未签名列 Phase 5）

## 7. 部署

- Dockerfile（node:24 bookworm-slim 多阶段）+compose（卷 0700）+nginx 模板
- agent-install.sh：Node 检测→非 root 系统用户→**npm ci+lockfile（~400MB，禁 --omit=optional）**→
  认证 onboarding→systemd→/mnt/c 检测警告→冒烟；更新=v1 手动重跑（签名自更新列 Phase 5）
- 备份 runbook：WAL checkpoint 后文件级备份 SQLite+data/ 卷+恢复步骤

## 8. 选型理由（v2.1 增补）

| 选型 | 理由 |
|------|------|
| 迁移主表全枚举+单测 | 二审 systemic 根源：新机制路径与主表不同步会被终止守卫自锁 |
| SDK 原生 sandbox 主护栏 | OS 级 denyRead 拦 Bash 读；工具级 deny 不防 Bash（SDK 静态证实） |
| 最小 env | Options.env 整体替换语义下，盲目 spread 会把 API key 暴露给被注入执行器 |
| followup+上下文注入（Hub 烘 prompt） | 跨机器/跨重启可靠；/context 仅轮询降级 |
| (task_id,sha256) 唯一去重 | FILE/watch 双通道重叠是主路径；不强制去重=画廊重复附件 |
| abort 不提交+洁净检查 | 半截变更污染分支；脏残留被下一任务吞并=确定性失败 |