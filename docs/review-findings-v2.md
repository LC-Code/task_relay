# v2 规划文档二审发现汇总

> 二审面板（4 个独立 agent，2026-12-19）：closure-auditor（v1 发现闭环）、consistency-auditor
> （跨文档一致性）、v2-design-auditor（v2 新机制缺陷）、security-recheck（安全规格复核）。
> 本文件随报告到齐逐步补全；行号定位基于 v2 文档。

## 一、closure-auditor（65 项 v1 发现闭环审计）— 已回部分

判定分布（已回部分）：RESOLVED 占绝大多数；PARTIAL 8 项；UNRESOLVED 0（已回部分）。

### PARTIAL 清单（需 v2.1 修订）
1. **arch C-1 残留**：对账枚举（client-connection §1.5 ②）仅覆盖 assigned/running/interrupted，
   **waiting_confirm 不在其中**，看门狗 grace 也不处理它 → 问答等待中断线时任务永挂。
   修复：对账表补 waiting_confirm 分支（Hub 侧 waiting_confirm + Agent 无申报 → 保持等待；
   用户答复在断线期间到达 → 消息落库，Agent 重连后按答复恢复执行）。
2. **arch H-2 残留**：architecture.md §3 权威迁移枚举**缺 interrupted→done|failed**
   （client-connection §1.5 声称有）；shared schema 清单指向"§3 枚举"→ Phase 0 照单实现会复现卡死。
   修复：§3 枚举补 interrupted→done|failed 与 interrupted→pending，两文档对齐。
3. **arch M-2 残留**：max_concurrency 在 hello 字段与 agents 表均缺失 → Hub 派发并发数来源悬空。
   修复：agents 表加 max_concurrency 列（hello 上报更新，Agent 配置为单一事实源）。
4. **arch M-8 残留**：状态名漂移——PRD.md:54、client-connection.md:74 仍用 "queued"，规范态 pending。
   修复：全文统一 pending。
5. **product M②**：共享 Agent/任务转交/删除 Agent 时 running 任务处置未显性声明。
   修复：PRD §5 补"不做"三条；architecture 补删除 Agent 处置（running 任务→interrupted 待重派）。
6. **product M⑥**：follow-up 遇离线 Agent 的 UI 行为未定义。
   修复：PRD F3/Web UI 补"Agent 离线时任务显示'已排队，等待 Agent 上线'"提示。
7. **security M6**：data 卷权限/备份文档化缺失。修复：PRD F9/architecture §7 补卷权限+备份 runbook。
8. **security L1**：生产不回显堆栈/SQL 缺失；Phase 5 Cookie 化缺 SameSite/Secure 点名。
   修复：architecture §6 补错误处理规格；Phase 5 条目补全。

9. **sdk 假设 5 PARTIAL**：Playwright MCP 接入形状/allowedTools 含 mcp__* 未描述；#535 tools 硬限
   未处理；#436 子代理调 SDK-MCP 实测未入 task_list/M2 验收。
10. **sdk 假设 7 PARTIAL**：SDKResultError.subtype+startup_failure_reason(30+种)→用户可读+可重试性
    错误映射表未建（tasks.error 仅泛化列）；permission_denials 未采集。
11. **sdk 陷阱 8 PARTIAL**：structured_output/prewarm 未采用且未声明取舍。
12. **sdk 陷阱 10 UNRESOLVED**：transcripts 磁盘治理缺失——persistSession=true 下
    ~/.claude/projects/*.jsonl 无限增长；补保留/清理策略（避开近期 resume 会话）或列 Phase 5。

### 全量统计（closure-auditor，65 项）
RESOLVED 53（81.5%）/ PARTIAL 11 / UNRESOLVED 1 / 显性 DEFERRED 0。

### 备注（非缺陷）
- task_list Phase 2 安装脚本条目缺 PRD 所述"浏览器工具检测提示"一项 → 补条目。
- 产物 50MB→20MB 为对齐参考平台，全文一致，非矛盾。
- session_held_by_background 等 resume 拒绝子情形未点名（兜底原则可覆盖，建议补一句）。
- onFailure:'block' 硬护栏未采用（可选，建议记录取舍）。

### closure-auditor 补充：新矛盾 7 项 + 结论
1. [高] **Key 明文查看 vs 仅存 hash 矛盾**（PRD:40/arch:74,162/cc:21 承诺可随时查看明文，
   但存储仅 token_hash+key_mask，哈希不可逆）→ 三选一：(a) 砍查看留掩码+重置（推荐）；
   (b) AES-GCM 可逆加密+独立密钥+审计日志；(c) 存明文（不推荐）。与 security S-H2 同。
2. [中] queued/pending 漂移（PRD:54、cc:74）→ 统一 pending
3. [中] 迁移表不一致（arch:110 缺 interrupted→done|failed）→ 对齐
4. [中] waiting_confirm 生命周期三缺口：对账分支缺/看门狗不处理/**waiting_confirm→cancelled
   迁移缺失**（状态机声称全枚举）→ 补三处
5. [低] max_concurrency 来源悬空（hello/agents 表无字段）→ 补列+hello 上报
6. [低/观察] **cancel 帧 fire-and-forget 无断线补偿**：Agent 离线即丢，对账无取消意图补投
   → Hub 持久化取消意图、重连对账补投
7. [trivial] task_list:7 "docs 七份"实为 6 份 → 改文字

结论：**有条件通过**——完成 12 项补丁+新矛盾 #1-#5 消除后可宣布闭环开工 Phase 0/1；
低严重度项随对应 Phase 顺带落实。无架构返工。

## 二、security-recheck（已回部分；SDK 静态验证 0.3.353）
SDK 验证：deny 规则在 bypass 下确被评估（sdk.mjs 警告字符串）；**SDK 原生 sandbox 配置存在**
（sdk.d.ts L10288+：sandbox.enabled/failIfUnavailable/filesystem.denyRead/denyWrite/allowWrite/
network——OS 级强制，Bash 读同样被拦），v2 文档完全未提及。

- **S-H1 HIGH：deny 规则被高估**——Read deny 不覆盖 Bash（bypass 下 `cat ~/.ssh/id_rsa` 自动批准；
  config.json 内 agent_token、env 中 ANTHROPIC_API_KEY 均可读可外传；curl|sh 启发式可绕过）。
  修复：① deny 定位改写为"best-effort 减速带，不防 Bash 读"；② **采纳 SDK 原生 sandbox 为主护栏**
  （enabled+failIfUnavailable 硬门+filesystem.denyRead 含 ~/.taskrelay/~/.ssh/~/.aws/
  ~/.config/gcloud/~/.claude；Phase 2 实测 linux-x64/WSL2 依赖可用性）；③ 容器升格 README 默认推荐；
  ④ **runner 向 executor 传最小 env（不盲目 spread process.env）**——与 sdk-feasibility
  "手动 spread" 并不矛盾：显式构造最小白名单 env；⑤ 威胁模型列 executor 同用户可读资产清单。
- **S-H2 HIGH：Key 明文查看矛盾**（同 closure 矛盾 #1）→ (a) 砍查看（推荐）或 (b) 可逆加密+审计
- **S-H3 HIGH：body 引用实体 ID 无归属校验**——followup_of/parent_source/重派来源/project_id/
  agent_id 在 body 中，路径 :id 双参规则管不到 → 跨用户上下文注入泄露。修复：总规则"请求体/查询
  引用的一切实体 ID 必须按调用者 user 校验"+负向测试覆盖 body 引用。
### security-recheck S-M*/S-L*（已回部分）
- S-M1 用户 WS 无吊销路径+无 logout/改密端点 → 用户 WS 挂 60s token_version 重查；补路由
- S-M2 对账/轮询四缺口：reconcile 缺 Hub=pending 分支（易实现出非法 pending→running）；
  completed_pending flush 到达不重验归属（重派后迟到 complete 落错终态）；轮询端点归属/限速/
  claim_token 未同等化；arch §3 枚举缺 interrupted→done|failed（单一事实源自相矛盾）
- S-M3 watch 通道 TOCTOU（FileChanged→读文件窗口符号链接外指）+ **.taskrelay/ 产物在 git 仓库内
  会被 F6 快照裁定 commit+push 进 origin** + watch 归属取任务上下文 → 快照排除 .taskrelay/；
  O_NOFOLLOW/fstat；两通道校验同源
- S-M4 4410 败者行为未定义→同 token 双进程 ping-pong 互踢 DoS → 败者长退避/退出+WS 握手限速
- S-M5 资源耗尽上限缺失：重组后 complete/diff 无上限、每任务事件存储无上限、schedule 数/
  cron 最小间隔无上限（N 个 * * * * * × budget 成本无界）→ 补重组上限 5MB/事件上限/计划上限
- S-M6 **审计日志整体缺失**+admin 端点规格弱 → audit_logs 表(actor/action/target/ip/ts)
  覆盖 auth+admin+key 操作；admin 中间件+负向测试
- S-M7 v1 M6/L1 修复在 v2 **回归丢失**（备份 runbook/卷权限/生产错误 envelope）→ 写回 Phase 4
- S-M8 附件预下载缓存零规格：可预测路径+无防链接写→符号链接写穿 config.json/.bashrc →
  taskrelay home 0700+per-task 随机子目录+O_NOFOLLOW/原子 rename+任务后清理；下载鉴权+归属
- S-M9 git 推送凭据架构缺失（per-repo deploy key 0600）+ executor 同用户可读资产清单未入威胁
  模型 + WSL2 /mnt/c 默认可读（Windows 凭据入爆炸半径）→ 安装脚本检测警告
- S-M10 产物加固：魔数 vs kind 一致性校验、nosniff、filename RFC5987、storage_path 服务端生成、
  缩略图解码器选型（sharp/libvips）+内存时间界限
- S-L1 密钥管理规格缺口：JWT secret 生成/轮换 runbook、token 熵 ≥120bit、ticket 存储声明、
  scrypt 参数、access log 脱敏、参数化查询声明
- S-L2 供应链：安装改 npm ci+提交 lockfile；base image 固定；README 信任模型
- S-L3 Web 渲染 Agent 可控内容消毒未显性（markdown html passthrough/dangerouslySetInnerHTML）
- S-L3 补完：Agent 可控内容渲染一律 sanitizer/禁 HTML passthrough，禁 dangerouslySetInnerHTML 直插；
  CSP 定位纵深防御；Phase 3 补"恶意标记渲染不执行"组件测试
- 复核确认清单（v1 修复落实正确）：H2 段感知白名单/H4 产物渲染/H6 bind/M2 ticket/M3 WS 加固/
  M5 凭据卫生/C1 威胁模型诚实化/M4 限速主体/H5 归属主体/L2/L3 主体/cancel 单向性/无 SSRF 面
- ⚠️ 主体在位但缺口另行立项：H3（→S-M1）、H1（→S-M3/M10）、M1（→S-H3）、M6/L1（→S-M7）、C1 缓解2（→S-H1）

### security-recheck 结论：**有条件 GO**（修完 3 项 HIGH 即达开工水平；无 CRITICAL）
必须先修（文档级约半天）：
1. S-H1：deny 降格措辞 + **采纳 SDK 原生 sandbox 为进程内主护栏**（credentials.preset:'standard'/
   credentials.files/network.allowedDomains/failIfUnavailable:true，经 SDK `settings` 选项下发、
   绝不依赖 project settings）+ runner 对 executor 最小 env spread
2. S-H2：Key 明文查看矛盾二选一（推荐砍查看、创建一次性展示+reset 轮换）
3. S-H3：body/查询引用实体 ID 一律按调用者归属校验（404）总规则+跨用户负向用例
不阻塞但须入 task_list 验收：S-M1~M10+S-L1~L4；Phase 2 新增"SDK sandbox 能力实测"
（linux-x64/WSL2 依赖、preset 与 ENV_SCRUB 互斥 caveat、mask 代理注入行为）。
SDK 证据：/tmp/sdk-audit-20261219/pkg/package/（sdk.d.ts L10288-10560、sdk.mjs 警告字符串）

## 三、consistency-audit2（替代评审员；原 consistency-auditor 两次静默未交付）— 已回部分

HIGH：
- H1 arch §3 权威枚举缺 interrupted→done|failed（与 cc:81 断链；Phase 0 照 §3 实现→断线完成
  的任务永挂 interrupted）
- H2 waiting_confirm 生命周期三缺口：对账非终态集合不含它/看门狗不处置/缺 waiting_confirm→cancelled
  迁移（PRD:54 可取消集合也只有 pending/assigned）
- H3 **answer 帧缺失于 Phase 0 schema 交付清单**：cc §6 帧清单无 Answer；arch §4.2 缺
  answer/reconcile_reject/ignored；cc 上行清单漏 ignored、下行漏 pong → 答复→恢复主流程无协议定义
- H4 Key"可随时查看明文" vs "只存哈希"矛盾（PRD:40-41 相邻两行自相矛盾；cc §1.1 同节矛盾）
- H5 max_concurrency 派发来源悬空（agents 表/hello 均无字段）

MEDIUM（已回部分）：
- M1 轮询降级端点清单不完备且两文档不一致：缺 GET tasks/:pubId（详情=轮询模式取 prompt 唯一途径）、
  GET tasks/:pubId/state（取消探针依赖它却不在任何清单）、GET tasks/:pubId/context
- M2 /context 被引用为端点但注入机制未定义：WS assign 帧无 context 字段；需明确"Hub 建任务时烘进
  assign.prompt（WS 主路径）+/context 仅轮询降级拉取端点"（或反之）
- M3 ticket 端点前缀冲突：cc POST /api/ws/ticket vs arch 把 ws-ticket 列在 auth() 分组
- （M4 及之后、LOW、结论待补发）

## 四、v2-design-auditor（v2 新机制审计）— 已回：6H/6M，无 CRITICAL

**系统性根源**：v2 新机制（waiting_confirm 问答环/completed_pending 补传/interrupted 恢复/abort 定态/
双通道）引入的新状态路径未同步进 architecture §3 迁移主表，且 §1.5 与主表互相矛盾——按现文档实现，
对账补传与问答环会被自己的终止态守卫锁死。**阻塞 Phase 0 shared schema 定稿**（文档级修复 1-2 天）。

### HIGH（6）
1. **双通道**：轮询模式无对账申报通道（running_tasks/completed_pending 只在 WS hello）；WS→poll
   切换后 Hub 置 interrupted 而 Agent 本地续跑→永久分歧；模式切换触发/回切/切换期行为未定义；
   轮询取消无回执等价物（取消传播延迟≤10s+，期间 auto-commit 可能仍执行）
2. **对账双申报**：④派发排除清单漏 completed_pending→本地已完成未 flush 任务可被二次派发双执行；
   flush 所需迁移（interrupted→done|failed、pending→done）主表缺失→合法 flush 被自己守卫 409 锁死；
   缺"Hub running/waiting_confirm + Agent 在线 + 未申报"分支→崩溃重启后僵尸 running；
   ④派发无握手（补传未完即派发）；supersession 旧连接在途帧顺序未规定
3. **标记三层捕获**：waiting_confirm 全部出口未枚举（→done/failed/cancelled/interrupted），流式 ASK 后
   执行器自然结束发 complete 被 409 锁死；跨层 FILE 去重键未定义；流式层假阳（代码块内标记示例）与
   跨 chunk 断标记未处理；SPLIT followups 与 complete 顺序无保证（done 后 followups 被 409→拆单静默丢失）
4. **派发/互斥**：对账缺 running_tasks×Hub pending 分支（started 丢帧→看门狗回退 pending→申报无规则→
   started 被拒→僵尸执行）；max_concurrency 在 agents 表/hello 均无落点（v1 M-2 修复未落地）；
   排队 assigned 任务 timeout 起点未定义
5. **abort 与自动提交**：abort 后是否提交完全未声明（预算熔断发生在写文件中途→半截变更提交污染分支）；
   **abort 脏 workdir 被下一任务"执行前快照"吞并、以错误标题提交推送——确定性失败**；cancel 同族
6. **token_version 与活连接**：60s 重查只覆盖 Agent token；用户 WS 长连接 ticket 用尽后无失效路径，
   禁用/改密后推送连接可存活数天

### MEDIUM（6）
- cancelled_ack 对"complete 在途/提交阶段取消"的 Agent 侧分歧未处理（本地 done+origin 已提交 vs Hub
  cancelled 无对账路径）→ 需 cancel×本地状态行为矩阵+ignored{terminal_state} 留痕
- 4410 收到方行为未定义→互踢 ping-pong + 跨进程 workdir 锁失效致双执行→优雅退出+pidfile+文件锁
- 轮询明文只有声明无强制→Agent 侧 scheme 强校验（非 loopback 拒 ws://）
- cron DST 未声明+无幂等护栏（fall-back 双触发→重复任务+重复提交）→跳过不存在时刻/取首次+last_run_at 窗口护栏
- task_events 无保留策略（存储无界）+同步写库内联阻塞事件循环→保留策略+单事务批量写+单 Hub 实例约束声明
- FILE 标记与 FileChanged watch 双通道无去重（sha256 去重未定义为上传强制约束）+watch 无 settle 检测
  +④01 兜底通道未验证→(task_id,sha256) 唯一约束+watch 跳过标记路径+settle+#401 实测门禁（不通过降级目录轮询）

### 结论
骨架正确（终止守卫/claim 原子/对账+缓冲/标记行继承 v8 实战）；阻塞项=Phase 0 前三件事：
①以"新机制每条路径走一遍状态机"补全主表并同步 §1.5；②§1.5 重写为全分支判定表（申报×Hub 状态含未申报）；
③补 abort 提交政策+workdir 洁净检查。均文档级，不阻塞方向决策。

## 五、v2.1 修订记录（2026-12-19，二审后执行）

用户决策：**Agent Key 砍除明文查看**（创建一次性展示+掩码+reset 轮换）。

已落实（PRD/architecture/client-connection/task_list 四份 v2.1）：
1. architecture §3 迁移主表补全（waiting_confirm 四出口/interrupted→done|failed/pending→running/
   flush 落点 pending·assigned→done|failed）+"逐路径走表"方法声明；§1.5 重写为全分支判定表
   （含僵尸分支 running/waiting_confirm×在线×未申报→interrupted、running_tasks×pending 归属校验、
   completed_pending 排除+待终态确认+归属复查、agent_ready/flush_done 握手）
2. 标记行语义定案：ASK/OPTION/SPLIT 仅最终输出层确认迁移，流式层=UI 预警（行首完整行+尾块缓冲）；
   SPLIT 先于 complete（重试 3，全失败 split_failed 警告）；FILE (task_id,sha256) UNIQUE 去重；
   watch 跳过标记路径+settle 检测+#401 门禁降级目录轮询
3. abort 不触发 auto-commit+残留清单留痕；执行前 workdir 洁净检查（脏→auto-stash+留痕；
   stash 冲突→fail{workdir_dirty}）；快照裁定排除 .taskrelay/；timeout 自 started 起算+
   waiting_confirm 暂停
4. SDK 原生 sandbox 主护栏（settings 下发+failIfUnavailable+denyRead OS 级）+最小 env 白名单+
   deny 降格措辞；Phase 2 sandbox 实测门禁
5. 轮询降级：POST reconcile 申报端点+12 端点统一清单（含 /state /context /details）+scheme 强校验+
   切换状态机（N=5 降级/回切）；/context 注入定案（Hub 烘 assign.prompt 主路径+/context 轮询拉取）
6. 4410 败者优雅退出+pidfile 实例锁+per-workdir 文件锁；supersession 先处理旧连接在途帧
7. 用户 WS 吊销：user_id→连接映射+token_version 变更主动关闭(4401)+WS 最大寿命；logout/改密路由
8. 审计日志 audit_logs+admin 中间件+负向测试；IDOR 总规则（body/查询引用 ID 归属校验 404）
9. 资源上限：重组 ≤5MB/每任务事件上限/保留策略/调度上限/cron 最小间隔；批量写+写队列化+单 Hub 实例；
   transcripts 保留策略+磁盘水位
10. cron DST 语义（不存在跳过/歧义取首次）+幂等护栏；取消传播补 cancel×本地状态矩阵+
    ignored{terminal_state} 留痕+提交阶段取消 best-effort
11. 产物加固：魔数 vs kind 校验/nosniff/RFC5987/storage_path 服务端生成/缩略图 sharp+界限；
    附件预下载缓存 0700+随机子目录+O_NOFOLLOW+任务后清理
12. 部署/供应链：npm ci+lockfile；备份 runbook+卷 0700；生产 error envelope；/mnt/c 检测警告；
    密钥管理规格小节；Web sanitizer 规格+恶意渲染测试
13. Key 查看砍除（PRD F2/§5、architecture §4.1/§6、client-connection §1.1 同步）
14. queued→pending 残留统一；docs 份数表述核对（现 7 份，task_list 表述已正确）

待办：无。

## 六、v2.2 补丁记录（二审一致性尾部核对后）

consistency-audit2 尾部（M3-M11+L1-L13，审计对象为 v2 文档）与 v2.1 核对：queued 残留/
config_snapshot/pong=3/hello completed_pending 等已在 v2.1 修复；其余残留 v2.2 补丁：
- M3 ticket 路径：arch §4.1 ws-ticket 移出 auth 分组→独立全路径 POST /api/ws/ticket
- M4 重派语义定案：重派=新建任务（parent_source）；interrupted→pending 改名"手动重排队（同任务）"
- M5 permission_mode 血统：仅 Agent 本地配置；tasks.permission_mode=assign 审计快照；移出创建参数
- M6 claim_token 死列删除；对账归属校验改"Hub 派发/started 审计记录匹配"
- M7 取消定态触发点补规格：Hub 受理即置 cancelled；迟到 complete/fail 收 reconcile_reject 拒绝帧丢弃
- M8 看板映射表补全（待领=pending；执行=assigned+running；待确认=waiting_confirm；交付=done；终止=failed+cancelled+interrupted）
- M9 browser_tools：cc §1.2 字段+arch §5 注入机制+task_list Phase 2 检测条目
- M10 bind 降级为仅 JWT（v1 不开邮箱验证码途径）
- L2 timeout_s wire/DTO 统一+配置键 task_timeout_s 映射；L4 wire↔列映射表（tasks 加 model_usage_json 列）；
  L5 关闭码语义表；L6 ignored 帧统一；L9 hostname→location；L11 canUseTool 措辞；
  L12 waiting_confirm 暂停计时保留+理由补写；L13 :id/:pubId 措辞
- 审计结论"未达可开工"系针对 v2；v2.1+v2.2 后其 HIGH/MEDIUM 全部落实或显式推迟