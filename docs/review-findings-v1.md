# v1 规划文档评审发现汇总（四份独立评审）

> 评审对象：docs/ 下 v1 四份文档（PRD/architecture/client-connection/task_list）。
> 评审员：product-reviewer / security-reviewer / arch-reviewer / sdk-feasibility（独立 agent，2026-12-19）。
> 本文件是 v2 文档重写的输入清单；行号定位基于 v1 文档。

## 一、product-reviewer（需求覆盖度）：3C/5H/6M/4L，结论=PRD 修订后开工

- **C1 产物触发单点故障**：save_artifact 全靠模型自觉，无 system prompt 约定；兜底扫描目录
  (~/.taskrelay/artifacts) 与任务 workdir 不一致（Claude 默认写 workdir，扫不到）。
  → v2：标记行协议 FILE 声明（prompt 约定）+ 兜底扫描目录置于 workdir 内 `.taskrelay/artifacts/`
- **C2 截图来源缺失**：无 headless browser 依赖/安装项，目标机可能产不出截图。
  → v2：Agent 配置可选启用 Playwright MCP/浏览器工具；prompt 约定截图落盘+FILE 声明
- **C3 S1 语义冲突未显性化**：用户原文"了解当前 Claude 进度"最自然指交互会话，决策是不监控；
  PRD 必须显性声明。→ v2：PRD S1/验收处显性写入
- **H1 diff 漏 untracked 新文件**：git diff 只覆盖已跟踪文件。→ v2：自动 commit&push +
  执行前快照裁定（参考平台方案）覆盖新文件；另留 diff 快照供展示
- **H2 多用户零验收项** → v2：PRD 验收补隔离测试项
- **H3 waiting_input 死状态**（与 arch H-1 同）→ v2：参考平台标记行 ASK→waiting_confirm→答复恢复，状态机激活
- **H4 安装只 Linux/systemd；WSL2 联调拓扑无验证步骤** → v2：task_list 补 WSL2 Docker 联调步骤
- **H5 目标机 Claude 认证未纳入 onboarding** → v2：安装脚本检查/配置 ANTHROPIC_API_KEY（见 sdk 报告）
- M：小程序 bind 端点与绑定表不在 API 表/数据模型；共享 Agent/任务转交/删除 Agent 处置未显式"不做"；
  产物上传缺 title/caption 字段；S1"实时进度"无可度量定义；cron 时区未指定（UTC 差 8h 风险）；
  follow-up 遇离线 Agent 的 UI 行为未定义

## 二、security-reviewer（OWASP）：1C/6H/6M/3L，结论=按当前文档不开工，设计层修复约半天

- **C1 bypassPermissions 收容主张错误**：workdir 白名单只约束目录"选择"，不限制 Claude 文件/命令
  访问面；提示注入（任务仓库内恶意指令）可读 ~/.ssh、~/.aws、~/.claude 凭据并外传；
  "Hub 被入侵也不能读写 Agent 机器路径"不成立。
  → v2：重写威胁模型章节；Agent 专用非 root 低权用户；v1 静态 deny 规则（deny 读 ~/.ssh、~/.aws、
  ~/.config/gcloud、~/.claude 凭据、/etc/shadow；启发式拦 curl|sh、rm -rf /）；容器/沙箱部署选项
  （root 运行强制警告/拒绝）；网络出口即攻击出口写入 README
- **H1 save_artifact 无路径校验** → 任意文件外传（config.json 含 agent token、id_rsa）。
  → v2：path realpath 必须落在当前任务 workdir 或 artifacts_dir 内；拒符号链接外部指向；
  单文件 ≤50MB；kind 枚举；单测覆盖 ../、绝对路径、符号链接、workdir 外合法路径
- **H2 白名单前缀匹配漏洞**：workspace-backup 兄弟目录绕过。
  → v2：段感知比较 `target===root || target.startsWith(root+sep)`；双方 realpath；workdir 不存在=拒绝；
  兄弟前缀/穿越单测
- **H3 JWT 无吊销**：泄露 7 天 JWT=7 天账号全权（可建 cron 持久化）；改密不失效；CSP 无定义。
  → v2：users.token_version（登出/改密 +1，每请求校验）或短 exp+refresh；具体 CSP
  （default-src 'self'、无 unsafe-inline、nonce）；jose 显式 algorithms:['HS256']
- **H4 产物渲染 XSS**：mime_type 上传字段不可信（SVG 内联脚本）；iframe allow-same-origin 击穿沙箱；
  服务端 CSP sandbox 与 iframe 需脚本矛盾。→ v2：png/jpeg/webp/gif 外一律 attachment；
  HTML 预览独立子域（无 Cookie + CSP sandbox allow-scripts）或 v1 直接下载；mime 服务端 kind→白名单推导
- **H5 Agent 上行缺 task 归属校验**：失陷 Agent 可对他人 task_id 注入事件/翻状态/注入 HTML 到受害者画廊。
  → v2：所有上行消息/上传/对账校验 task 属于当前连接 agent 且 user 一致；跨 agent/跨用户负向测试；
  吊销时效（活连接周期重查 token_hash 或承认连接级缓存）
- **H6 微信 bind 账号接管**：bind 不认证目标账号=接管。→ v2：bind 必须携带有效 JWT 或密码+邮箱验证码；
  openid 永不客户端传入；短时效 bind_ticket 关联
- M1 IDOR：repository 签名强制 (id, user_id) 双参；A 访问 B 资源→404 测试组
- M2 ticket 原子单次（UPDATE...WHERE used=0）；timingSafeEqual；nginx log_format 脱敏 ?ticket=；
  多实例 ticket 存 DB
- M3 WS 加固：Origin 白名单；Hub maxPayload（1MB/帧）；每连接消息限速；zod .strict()+长度上限；
  停重连只信 WS close code（反代错误页勿误判 4401）
- M4 限速覆盖 Agent 端点（按 agent_id 独立桶+全局上限）；上传 maxFileSize/磁盘配额；
  nginx setTrustedProxy 正确配置；注册邮箱维度限速
- M5 凭据卫生：config.json 0600（目录 0700）；init --token 改交互/stdin（argv/ps/history 泄露）；日志禁打 token
- M6 部署：测试期端口绑 127.0.0.1（LAN 明文传 JWT 仅本机调试标注）；nginx client_max_body_size、
  proxy_read_timeout>心跳；data/ 不静态挂载；CORS 显式白名单永不 * + HSTS；data 卷权限/备份文档化
- L1 生产不回显堆栈/SQL；注册登录统一文案防枚举；密码 ≥10 字符；Phase 5 Cookie 化同步 SameSite/Secure/CSRF
- L2 sha256 字段定义用途（下载完整性/去重/审计）或删
- L3 文档一致性：?token= vs ?ticket= 统一；CSP 矛盾消除；"前缀" vs "之内" 表述统一

## 三、arch-reviewer（架构/协议）：1C + 5H（H-3 起剩余待补），结论=状态机/对账/派发三块断链不能直接实现

- **C-1 状态机断链**：① 无消息触发 assigned→running（happy path 任务永停 assigned）；
  ② 对账表缺 queued/assigned 分支（看门狗 assigned→queued 后 Agent 重连上报 running 无规则→
  卡死或同 workdir 双重执行）；③ "重连重发 assign"与对账/事件补传时序未定义，重复 assign 处理未定义。
  → v2：Agent 收到 system/init 即上行 `started{task_id,session_id}` → Hub assigned→running；
  对账表补全任何非终态；重连时序=①hello/对账②补传缓冲事件+缓冲 complete/fail③派发 queued
  （≤max_concurrency，排除 running_tasks）④恢复实时流；重复 assign 回明确 ignored 事件；
  全部合法迁移显式枚举入文档+单测
- **H-1 waiting_input 死状态**（同 product H3）→ v2 标记行协议解决
- **H-2 断线期间完成的 complete/fail 上报时机未定义** → Hub 状态永久错误+用户重复派工。
  → v2：缓冲含终态消息；重连后对账清单含已完成任务（Hub 侧非终态+Agent 报 completed → 落终态）；
  迁移表补 interrupted→completed/failed
- **H-3 未规定每 agent_id 仅一条活跃连接**：同 token 被僵尸进程/复制到第二台机器→双执行者。
  → v2：last-writer-wins，hello_ok 时关闭旧连接（关闭码 4410 superseded）
- **H-4 allowed_workdirs 不入库**：hello 上报无处存放→F2 展示与 Hub 预校验无法实现。
  → v2：agents 表加 allowed_workdirs JSON 列，hello 时更新；Hub 创建时预校验+Agent 侧强校验双层
- **H-5 save_artifact 无路径约束**（同 security H1）→ v2：marker FILE 上传同样 realpath 限 workdir 内；
  修正安全措辞：白名单防路径穿越而非进程沙箱
- M-1 cancel 端到端语义不完整（取消后报 fail 会落 failed 污染状态；queued/assigned 可否取消、
  cancel 与 complete 竞态未定义）→ v2：专用取消回执；queued/assigned 可取消；终态 cancel 返 409
- M-2 max_concurrency 执行点含糊/双重事实源/同 workdir 无互斥 → v2：Hub 按并发数派发（余留 queued）；
  Agent 配置为单一事实源+hello 同步；Agent 侧 per-workdir 互斥
- M-3 timeout 无存储列无 API 入口；重派无端点 → v2：tasks.timeout_s 列+创建 API 字段
  （task 参数>Agent 默认）；重派=创建接口支持来源任务参数
- M-4 产物上传治理缺失（大小/配额/归属校验/断线行为/title 列）→ v2：multipart limit+每任务配额+
  task→agent 归属校验+断线时工具返回失败回执+title 列
- M-5 补传与实时流无顺序/分帧保证；gap 无协议表示；MB 级 complete 无分帧 → v2：重连后暂停实时上行、
  按 seq 有序合并补传完毕再恢复；补传 ≤50 条/帧；gap 特殊事件；大消息统一分帧
- M-6 session_id 只在 complete 上报→中断任务无法续接 → v2：随 started 消息提前上报（init 即得）
- M-7 Agent 侧无连接活性检测（半开连接事件丢至 TCP 重传超时 ~15min）；grace 起算点含糊 → v2：
  连续 N 周期未收 pong 判死进入缓冲+退避重连；grace=自判 offline 时刻起 120s
- M-8 跨文档不一致 6 处（推送事件名三套、?token= vs ?ticket=、REST 表缺 ws-ticket、
  状态名、CSP、前缀/之内表述）→ v2：shared schema 单一事实源统一全部命名
- 结论（前半已给）：1C+5H 文档级修复约半天，须先于 Phase 0/1；MEDIUM 并入 Phase 0 shared schema 落地

## 四、sdk-feasibility（Agent SDK 0.3.353 核实）：方向全成立，三处照抄翻车

判定：1⚠️ 2✅(三条件) 3✅ 4⚠️ 5✅ 6✅ 7✅ 8✅ 9✅ 10✅

- **1⚠️ 非零依赖**：peerDeps @anthropic-ai/sdk>=0.3.0、@modelcontextprotocol/sdk ^1.29.0、zod ^4.0.0；
  optionalDependencies 8 平台原生 CLI 包（linux-x64 unpacked 324MB）；禁 --omit=optional；安装预算 ~400MB。
  认证：ANTHROPIC_API_KEY 环境变量（**不自动读 .env**）；~/.claude/.credentials.json 订阅登录对无人值守
  有风险（credential_expires_at、org_signin_ended、consumer_terms_review_in_terminal）。
  Options.env 设置即整体替换子进程环境（须手动 spread process.env）
- **2✅ resume**：session_id 从 system/init 即得；persistSession 默认 true（勿关），transcripts 在
  ~/.claude/projects/<cwd编码>/<sid>.jsonl；**resume 必须同 workdir**；resume_target_not_found 确定性
  失败→兜底新开 session 不重试；session_held_by_background 等拒绝情形
- **3✅ includePartialMessages**：stream_event 增量帧 + 完整 assistant 消息随后独立发出→**两层去重**；
  tool_use 输入增量流出（partial_json）勿重复上报
- **4⚠️ permissionMode**：bypassPermissions 必须连带 allowDangerouslySkipPermissions:true 且**非 root**
  （bypass_root 启动失败）；'default' 无头无 canUseTool=拒绝非阻塞；省略可能落 'auto'。
  无人值守三选一：(A) bypass+allowDangerouslySkipPermissions+permissionPrompts:'none'+非root；
  (B) dontAsk+allowedTools 预授权；(C) acceptEdits+canUseTool 回调。permission_mode 必须显式传
- **5✅ 进程内 MCP**：createSdkMcpServer+tool(zod) 经 mcpServers 传入；工具返回值即 tool_result 天然注入
  上下文；mcp__<server>__save_artifact 须入 allowedTools；#535 disallowedTools 不移除 SDK MCP 工具
  （硬限用 tools 选项）；#436 子代理调 SDK-MCP 回归已越过但须实测
- **6✅ 取消/超时**：abortController.abort() 主机制（timeout 与 cancel 共用）；interrupt() 有 #425 挂起坑；
  **abort 后无 result 消息**——以 abort 事件定态；迭代器"无 result 结束"也要兜底态（#533/#427）；
  catch 区分 AbortError 与执行错误
- **7✅ result 字段**：session_id、total_cost_usd（累计值读最新勿求和）、modelUsage（官方成本核算用）、
  num_turns、permission_denials；SDKResultError.subtype+startup_failure_reason(30+种) 建错误映射表；
  现成护栏：**maxBudgetUsd（成本熔断，建议必用）**、maxTurns、outputFormat json_schema→structured_output
- **8✅ hooks**：36 事件；FileChanged hook 可做产物实时 watch；**#401 内置工具 hooks 不触发**（仅 SDK-MCP
  可靠）→ tool_use 事件来源=消息流；onFailure:'block' 可作硬护栏
- **9✅ cwd/allowedTools**：cwd+additionalDirectories；allowedTools 命令级规则 Bash(git *)、MCP 级
  mcp__server__*；tools 选项硬限定工具基集；**deny 规则在 bypassPermissions 下依然生效**（护栏放 deny 侧）
- **10✅ 平台**：linux-x64 包（WSL2=glibc）；每平台二进制 315-348MB；**#391 每 query() 探测 libc 阻塞
  事件循环 0.5-5s → 启动时 resolve 一次、每 query 显式传 pathToClaudeCodeExecutable**；
  hosting：每会话 ~1GiB RAM/5GiB disk、N 并发=N 子进程、outbound HTTPS 到 api.anthropic.com
  → max_concurrency 上限≈RAM/1GiB
- 陷阱清单：认证章节缺失；非 root 必须；allowDangerouslySkipPermissions 配套；resume 同 workdir；
  取消后无 result；Options.env 整体替换；#391 规避；maxBudgetUsd/maxTurns/structured_output/prewarm 未利用；
  zod@^4 版本决策（SDK peer）；transcripts 磁盘治理；#401 hooks 限制