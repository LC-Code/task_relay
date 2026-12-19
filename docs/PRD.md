# TaskRelay PRD v2.2 — 多机 Claude Code 任务中继系统

> v2.1 变更：吸收二审全部发现（review-findings-v2.md）——状态机主表补全、对账全分支、
> 标记行语义定案、abort 提交政策、SDK 原生 sandbox 主护栏、Key 查看功能砍除（用户决策）、
> 审计日志、资源上限、DST 语义、轮询对账与 scheme 强制、用户 WS 吊销、workdir 洁净检查。 **v2.2 补丁记录：review-findings-v2.md §六**。

## 1. 背景与目标

用户希望在离开电脑后仍能掌握/续派本机 Claude Code 的工作，并能从 Web 端向其他机器上的
Claude 下发任务、接收执行结果与变更内容，还支持定时任务；未来计划接入微信小程序。

**定位**：全新 TypeScript 实现的 Hub-and-Spoke 任务中继系统。Hub 部署在云服务器（API-first，
Web/小程序只是客户端）；每台目标机器运行 Agent 守护进程，经 WebSocket 反向连接 Hub
（无需开端口，NAT 后可用），以 Claude Agent SDK 无头执行任务。产品模型与交互协议借鉴
参考平台经实战验证的设计（任务即线程、接续链、标记行协议、项目绑定、自动提交推送），
执行器与实时通道按本方案决策替换。

## 2. 用户场景

| # | 场景 | 覆盖方式 |
|---|------|---------|
| S1 | 离开电脑前，远程查看本机 Claude 任务进度 / 续派任务 | 本机装 Agent，任意设备浏览器访问 Hub。**显性声明：不监控用户手动开启的交互式终端会话**（v1 决策）；"查看进度"指经 Agent 无头执行任务的实时进度流与线程消息 |
| S2 | Web 端下发任务到其他机器的 Claude，接收完成情况、变更内容，并下发接续任务 | Hub 任务队列 + WS 派发 + Agent 执行回传（线程消息/进度流/产物/diff/自动提交推送）+ followup 接续链（上下文注入，跨机器可靠） |
| S3 | Claude 定时接收 Web 端下发的任务并执行 | Hub 内置 cron 调度器（时区显式配置+DST 语义+幂等护栏），到点自动建任务并派发 |
| S4 (未来) | 微信小程序下发/查看任务 | API-first 设计；wx.login→openid 绑定（bind 须认证目标账号） |

## 3. 功能需求

### F1 用户与认证（多用户）
- 注册→**待启用**→管理员启用；role(admin/user)；管理员端点 approve/reject/role/status/reset-password
- 登录 JWT（7d）+ **token_version 吊销**（登出/改密/禁用 +1；REST 每请求校验；
  **用户 WS 连接：Hub 维护 user_id→连接映射，token_version 变更时主动关闭全部连接(4401)，
  另设 WS 最大寿命强制重取 ticket 兜底**）
- `POST /api/auth/logout` 与自助改密路由；密码 scrypt（参数显式）；最小 10 字符；
  注册/登录统一文案防枚举；认证端点 IP+邮箱双维度限速
- **审计日志**：audit_logs 表（actor/action/target/ip/ts），覆盖 auth+admin+key 操作
- 预留 `POST /api/auth/wechat` + bind：**bind 必须携带有效 JWT（v1 不开密码+邮箱验证码途径，避免验证码基础设施）**，
  openid 永不接受客户端传入；bind_ticket 服务端缓存 5min 单次

### F2 Agent 与项目管理
- 项目：name/repo_path/base_branch/颜色；**按用户隔离**
- Agent：名称/描述/归属项目（1:1 绑定，跨项目 403）/所在地/执行器类型（v1: claude）；
  **API Key 创建时一次性展示明文，此后仅掩码列表；轮换走 reset（旧 Key 立即失效）**
  ——不存储可逆/明文副本（哈希不可逆是事实，"随时查看明文"不承诺）；Hub 存 token_hash
- Agent 注册 token 与用户 JWT 分离；吊销=删哈希；活连接 60s 周期重查
- agents 表存 **allowed_workdirs + max_concurrency**（hello 上报更新，Agent 配置为单一事实源）
- Web 展示：在线/离线、last_seen、done_count、版本；删除 Agent 时其 running 任务→interrupted 待重派

### F3 任务生命周期（线程模型）
- **任务即线程**：messages（system/user/agent × comment/question/result/status）+ 状态机 + 附件 + 接续链
- 状态机主表见 architecture §3（**全部合法迁移显式枚举**，含 v2.1 补全的
  waiting_confirm 四出口、interrupted→done|failed、pending→running、flush 落点等）；
  **终止态守卫**：done/failed/cancelled 后一切状态/消息写入 409
- `started{task_id, session_id}` 上行触发 assigned→running；session_id 早回传使 interrupted 可续接
- **接续任务**：followup_of 链；**上下文注入机制定案：Hub 建任务时把源任务摘要+源线程最近消息
  烘进 assign.prompt（WS 主路径）；`GET /context` 端点仅供轮询降级 Agent 拉取**；任务链可视化
- **取消传播**：WS cancel 帧→abortController 杀执行器→不回写终态；**可取消集合=pending/assigned/
  running/waiting_confirm**；终态取消 409；cancelled_ack 专用回执；**cancel×本地状态行为矩阵**
  （complete 在途→Agent 回 ignored 帧{terminal_state} 留痕；提交阶段取消=best-effort+线程留痕）。**Hub 受理取消即置 cancelled；cancel 帧尽力投递；已终止任务的迟到 complete/fail 收 reconcile_reject 拒绝帧后丢弃**
- 看板泳道与状态映射：待领=pending；执行=assigned+running；待确认=waiting_confirm；交付=done；终止=failed+cancelled+interrupted；过滤（状态/项目/关键词/归档/星标）
- **重派语义定案：重派=新建任务**（parent_source 记来源+注入上下文）；另有**「重排队」**（interrupted→pending，同任务回队）供旧任务手动回队——两机制并列、各自命名
- 参数：priority、**timeout_s 自 started 起算**（排队不计；**waiting_confirm 期间暂停计时**——用户答复耗时不占执行预算，弃置等待靠取消/重排队处置）、max_budget_usd、auto_commit_push；
  **permission_mode 仅 Agent 本地配置**（tasks.permission_mode 列为 assign 时审计快照，非创建参数）
- 离线 Agent 的 followup：落 pending，UI 显示"已排队，等待 Agent 上线"，上线自动派发

### F4 交互协议（标记行，引擎无关）
- 标记行：`TASK_RELAY_ASK:` / `TASK_RELAY_OPTION:`（2-8 条）/ `TASK_RELAY_FILE:` /
  `TASK_RELAY_SPLIT:`（1-8 条）
- **状态迁移语义定案：ASK/OPTION/SPLIT 仅以"最终输出层"解析确认状态迁移；流式增量层仅作
  UI 预警（防代码块内标记示例假阳）；流式层只认行首完整行+跨 chunk 尾块缓冲**
- **三层捕获**：流式预警→最终输出解析→会话存档补扫兜底（FILE 无条件并集；ASK/SPLIT 最终优先）
- **顺序保证：SPLIT 的 followups POST 先于 complete（重试 3 次）；全失败→complete 结果附
  split_failed 警告+线程留痕（不使任务失败）**
- 用户答复→任务回 running→Agent 下轮优先恢复执行（带最新线程重跑）
- **waiting_confirm 期间收到 complete：接受落 done（问题作废）**；timeout 在 waiting_confirm 期间暂停

### F5 产物存储（截图/文档/HTML）
- 上传通道：FILE 标记自动上传（主路径）+ workdir 内 `.taskrelay/artifacts/<taskId>/`
  FileChanged watch 兜底（**watch 跳过已被 FILE 标记覆盖的路径；文件稳定检测（size 两次采样一致）
  后才上传；#401 实测门禁：内置工具写入不触发 FileChanged 时兜底降级为目录轮询扫描**）
- **去重定案：Hub 上传按 (task_id, sha256) 唯一约束，重复返回已有 artifact id**
- 路径强校验：realpath 落在当前任务 workdir 内，拒符号链接外部指向（读文件 O_NOFOLLOW/fstat）；
  ≤20MB；每任务配额；task→agent 归属校验；断线时上传工具向执行器返回失败回执
- **kind 校验：服务端魔数与 kind 一致性校验（不符拒收/降级 other）；mime 由 kind→白名单推导；
  响应 nosniff；filename RFC5987 编码；storage_path 服务端生成；缩略图用 sharp/libvips 且设
  内存/时间界限**
- 渲染：png/jpeg/webp/gif 内联+缩略图；其余一律 attachment；HTML v1 直接下载（子域预览列 Phase 5）
- 截图来源：Agent 配置可选启用 Playwright MCP（allowedTools 含 mcp__playwright__*）；prompt 约定
  截图落盘声明路径+FILE 标记；无浏览器工具不承诺截图
- 用户参考图上传（JWT）；**执行前预下载到 taskrelay home 0700 下 per-task 随机子目录，
  O_NOFOLLOW/原子 rename，任务后清理；下载端点 agent 鉴权+归属校验**

### F6 变更内容（自动提交推送）
- 任务级 auto_commit_push（默认开）：**执行前 workdir 洁净检查——git status 非空→auto-stash+
  线程留痕后继续（stash 冲突→fail{workdir_dirty}）**；执行前快照裁定（含 untracked，
  **排除 `.taskrelay/` 目录**）→暂存→提交（标题+编号）→推送 origin 同名分支；3 次重试；
  非快进→临时工作区合并→安全快进→再推；冲突/权限拒绝停止恢复留痕；开关真实状态写入 prompt
- **abort（预算/超时/取消）不触发 auto-commit**；线程记录"熔断未提交变更"清单
- 线程记录提交号/推送结果；详情展示 diff 快照（含新文件）+commit 列表

### F7 定时调度（S3）
- 调度计划：名称/cron/**时区显式配置（缺省服务器时区）**/项目/Agent/prompt 模板/启用开关
- **DST 语义（cron-parser 实测）：春季向前不存在的时刻顺延为同日偏移后首个有效时刻、秋季向后的歧义时刻取首次出现，均每日仅触发一次；幂等护栏：触发前检查 last_run_at 是否已在
  本周期窗口内，双触发跳过**
- 每用户调度计划上限+活跃任务上限+cron 最小间隔（5min）——成本与资源护栏
- 到点建任务（继承项目/优先级/开关）并派发；展示上次/下次与历史产出

### F8 Web UI
- 登录/注册（待启用提示）；管理员用户管理页
- 看板（项目列×状态泳道）、任务列表、任务详情（任务链/线程/进度流/时间线/附件画廊/diff/
  「下达接续」/取消/选项按钮/离线排队提示）、Agent 管理（一次性 Key+重置+接入提示词）、
  项目管理、调度管理
- **Agent 可控内容（messages/result/diff/markdown）渲染一律 sanitizer/禁 HTML passthrough，
  禁 dangerouslySetInnerHTML 直插；CSP 为纵深防御**；组件测试含"恶意标记渲染不执行"用例
- 实时：WS 推送（ticket）+ 断线 REST 校准 + after_seq 补传

### F9 部署与安装
- Hub：Docker Compose；nginx 反代模板（WSS/日志脱敏 ?ticket=/client_max_body_size/
  proxy_read_timeout/trustedProxy）；**data 卷属主 0700+备份 runbook（WAL checkpoint 后文件级
  备份+恢复步骤）**；生产 error handler 统一 envelope（不回显堆栈/SQL）
- Agent 安装脚本：Node≥18.14→**专用非 root 系统用户**→**npm ci+提交 lockfile（供应链确定性，
  禁 --omit=optional，~400MB 预算）**→认证 onboarding（ANTHROPIC_API_KEY 检查/订阅登录警告）→
  systemd（EnvironmentFile 600）→**WSL2 /mnt/c 可读性检测警告**→冒烟
- 测试期 Hub 端口绑 127.0.0.1；README 威胁模型章节+信任模型（自更新未签名列 Phase 5）

## 4. 非功能需求

### 4.1 威胁模型与安全
- **bypassPermissions 爆炸半径显性承认**：workdir 白名单只约束目录选择，**不是进程沙箱**；
  提示注入可读取/外传 Agent 机器凭据。缓解（v2.1）：
  1. 专用非 root 低权用户（SDK bypass 模式 root 拒启动）
  2. **SDK 原生 sandbox 为进程内主护栏**：`settings` 选项下发 sandbox.enabled+
     failIfUnavailable（硬门）+filesystem.denyRead（~/.taskrelay、~/.ssh、~/.aws、
     ~/.config/gcloud、~/.claude 凭据）——OS 级强制，Bash cat 同样被拦；Phase 2 实测
     linux-x64/WSL2 依赖可用性（preset 与 ENV_SCRUB 互斥 caveat、mask 代理注入行为）
  3. 工具级 deny 规则降格为"best-effort 减速带，不防 Bash 读"（SDK 静态证实 bypass 下仍评估，
     但覆盖面无 Bash）
  4. **runner 向 executor 传最小 env（显式最小白名单，不盲目 spread process.env）**——
     ANTHROPIC_API_KEY 等仅必需变量注入
  5. 容器/沙箱部署升格 README 默认推荐；root 运行强制拒绝
  6. **executor 同用户可读资产清单入威胁模型/README**：ANTHROPIC_API_KEY（env）、agent_token
     （config.json）、git 推送凭据（per-repo deploy key 0600 存 taskrelay home）、
     WSL2 /mnt/c Windows 凭据
  7. maxBudgetUsd/maxTurns 熔断
- 凭据卫生：config 0600/目录 0700；token 不进 argv/ps/日志；init 经 stdin/交互
- **密钥管理规格**：JWT secret 生成/长度/轮换 runbook（轮换=全员重登）；agent token 熵
  ≥120bit（crypto.randomBytes）；ticket 存储声明；scrypt 参数；access log 脱敏；参数化查询
- 服务端：token_version 吊销（含用户 WS 主动关闭）；ticket 原子单次+timingSafeEqual+日志脱敏；
  WS Origin 白名单+maxPayload 1MB+消息限速+**WS 握手限速（每 agent_id/user 桶）**；
  zod .strict()+长度上限；停重连只信 WS close code
- **IDOR 总规则：请求体/查询引用的一切实体 ID（followup_of、parent_source、重派来源、
  project_id、agent_id、schedule/task 引用）必须按调用者 user_id 归属校验，违者 404**；
  路径 :id 路由双参签名；跨用户负向测试组覆盖 body 引用
- **Agent 上行/上传/对账/轮询写入一律 task→agent→user 归属校验**；轮询端点与 WS 同等鉴权+限速桶
- 产物渲染/上传规格见 F5；**资源上限：重组后消息 ≤5MB、每任务事件上限+保留策略、
  上传配额、调度/活跃任务上限**
- **轮询降级不降低传输安全：Agent 侧 scheme 强校验——非 loopback 拒 ws://（强制 wss/https）**

### 4.2 可靠性
- WS 断线：本地任务续跑+缓冲（含终态）；**重连对账=全分支判定表（architecture/client-connection
  §1.5：申报×Hub 状态，含"Hub running/waiting_confirm+在线+未申报→interrupted"与
  "running_tasks×pending→校验后置 running"分支）**；派发排除清单含 running_tasks+completed_pending；
  **agent_ready/flush_done 握手后才派发**；补传按 seq 有序（≤50 条/帧）+终态 flush 归属复查；
  gap 事件；大消息分帧 ≤64KB
- 半开连接：连续 3 周期无 pong 判死→缓冲+退避；grace 自判 offline 起 120s
- **每 agent_id 单活跃连接（4410 superseded）：败者=优雅退出（停领取+上报+退出），杜绝互踢；
  Agent 跨进程实例锁（pidfile）+per-workdir 文件锁（跨进程可见）**
- **轮询降级模式：对账申报端点（POST /api/agent/reconcile）+模式切换状态机（WS 退避耗尽 N 次
  自动降级；WS 恢复自动回切；切换期本地任务与缓冲行为定义）+取消经 /state 探针（≤10s）**
- Hub 重启：Agent/Web 重连+REST 校准；running 经对账恢复或 interrupted
- SDK 陷阱防护：abortController 定态（abort 后无 result）；显式 pathToClaudeCodeExecutable；
  env 最小化；partial 两层去重；resume 同 workdir+target_not_found 兜底；
  **task_events 单事务批量写+写队列化；单 Hub 实例约束**
- **transcripts 磁盘治理：~/.claude/projects/*.jsonl 保留策略（终态任务 N 天后清理，避开近期
  resume 会话）+磁盘水位告警**

### 4.3 可测试/性能
- vitest ≥80%；状态机主表全枚举单测；跨用户/跨 agent 负向测试组（含 body 引用）；
  DST 切换日调度单测；标记行三层捕获单测（假阳/跨 chunk/去重/顺序）
- 单 Hub ≥50 Agent、≥10 并发用户；每并发会话 ~1GiB RAM → max_concurrency 默认 1

## 5. 明确不做（v1 范围外）
- 交互式终端会话监控；团队多租户；微信小程序客户端实现（仅契约）
- 对话页 kind=chat UX；工作报告 kind=report；Agent 签名自更新；canUseTool 远程交互审批流（v1 仅本地自动决回调）
- HTML 产物子域 iframe 预览；S3 对象存储；**Agent Key 明文查看功能（v2.1 砍除）**
- 共享 Agent/任务转交（v1 不做；删除 Agent 处置见 F2）

## 6. 成功标准（可客观测试）
- S1：手机浏览器登录，看本机 Agent 任务实时进度流+线程消息，发 followup 成功注入前情上下文
- S2：向另一机器 Agent 下发任务→Web 见执行日志/提问选项按钮/答复后自动恢复→done 后见
  diff（含新文件）+commit 推送记录+截图产物缩略图；接续单自动注入前情
- S3：建 cron 计划（指定时区）→到点自动建任务并执行完成；DST 切换日不双触发
- 多用户：A 访问/引用 B 的 task/agent/artifact/schedule（含 body 引用）一律 404；
  B 的 Agent 无法写 A 的任务；禁用用户后其 WS 连接 60s 内关闭
- 产物链路：FILE 标记→附件入库（sha256 去重）→Web 缩略图/下载；workdir 外/魔数不符上传被拒
- 脏 workdir：abort 后下一任务 auto-stash 留痕继续，不吞并残留变更
- WSL2 Docker 端到端：Hub 容器+本机 Agent 走通 S1/S2/S3