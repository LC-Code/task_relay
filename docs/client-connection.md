# TaskRelay 客户端接入设计 v2.2（Agent / Web / 小程序）

> v2.1 变更：§1.5 重写为全分支对账判定表（含未申报分支/排除清单/握手/归属复查）；
> 4410 败者行为+实例锁；轮询降级补对账端点/scheme 强制/切换状态机；用户 WS 吊销；
> Key 砍除明文查看；§6 schema 清单补全帧（answer/ignored/pong/agent_ready/flush_done/reconcile）。
> schema 单一事实源 = packages/shared；迁移主表 = architecture §3。 **v2.2 补丁记录：review-findings-v2.md §六**。

## 0. 客户端分类

| 客户端 | 传输 | 认证 | 方向 |
|--------|------|------|------|
| Agent | WSS 主通道 + REST 轮询降级（同构语义） | Agent Token（Bearer 头 / X-Agent-Key） | Agent→Hub 反向 |
| Web | WSS + REST | JWT（REST Bearer；WS 一次性 ticket） | 浏览器→Hub |
| 小程序(未来) | WSS + REST | wx.login→JWT + ticket | 小程序→Hub |

Hub 单入口 443（反代）；**轮询降级不降低传输安全：Agent 侧 scheme 强校验，非 loopback 拒 ws://**。

## 1. Agent 接入

### 1.1 凭据发放
Web「Agent 管理」创建（选归属项目）→ **明文 Key 仅创建时一次性展示**；此后仅掩码列表；
**轮换走 reset（旧 Key 立即失效）**；Hub 存 token_hash（不存可逆/明文副本）。
吊销=删哈希；活连接 60s 周期重查。

### 1.2 Agent 配置（`~/.taskrelay/config.json` 0600；目录 0700）
```jsonc
{
  "hub_url": "wss://hub.example.com",        // 非 loopback 拒绝 ws://
  "agent_token": "tr_…",
  "project_id": 5,
  "allowed_workdirs": ["/home/lc/workspace"], // 段感知+双方 realpath
  "artifacts_dir": "<workdir>/.taskrelay/artifacts",
  "max_concurrency": 1,                       // hello 上报→agents 表（单一事实源）
  "permission_mode": "bypass",                // bypass|dontAsk|acceptEdits
  "sandbox": { "enabled": true, "failIfUnavailable": true },   // SDK settings 下发
  "browser_tools": false,                        // 可选: Playwright MCP 注入
  "task_timeout_s": 21600,                    // 墙钟兜底上限（T-102；缺省 6h，防空转死循环）
  "idle_timeout_s": 600,                      // 活性熔断阈值（T-102；缺省 600s，持续静默才熔断）
  "max_budget_usd": 5.0
}
```
非 root 强制（root 拒启动）；init 经 stdin/交互传 token；workdir 不存在=拒绝执行。

### 1.3 连接生命周期
```
Agent→Hub: WS upgrade + Authorization: Bearer tr_…  (401/403 拒升级→停重连+日志)
Agent→Hub: hello {protocol, hostname, version, project_id, allowed_workdirs,
                  max_concurrency, running_tasks:[…], completed_pending:[…], caps?:[…]}
Hub:  校验 token_hash/协议版本(4409)/
      **单连接：同 agent_id 有活跃连接 → 先处理旧连接已收帧，再关旧连接(4410 superseded)**
      更新 agents.status/last_seen/allowed_workdirs/max_concurrency/version/caps 入库（hostname 入库为 location）
      版本核对（caps 含 upgrade 时）：落后基线→推送 upgrade 帧（§1.9）；latest→清推送状态
Hub→Agent: hello_ok {agent_id, server_time, executor_type}
稳态: 下行 assign/chat_assign/cancel/answer/task_inject(T-δ 执行中指令注入)/pong/reconcile_reject/upgrade/
      cache_clear(T-113 清除附件缓存)；
      上行 started/event_batch/complete/fail/cancelled_ack/ignored/ping/agent_ready/flush_done/reconcile/chat_reply/chat_fail/
      chat_progress/task_inject_ack/upgrade_accepted/upgrade_deferred/upgrade_done/upgrade_failed/cache_cleared(T-113)
心跳: 30s ping；**连续 3 周期无 pong→判死→缓冲+退避重连**
看门狗: last_seen>90s→offline；自判 offline 起 grace 120s→running/waiting_confirm→interrupted、
      assigned→pending
**4410 败者行为：优雅退出——停止领取新任务、上报在途状态后退出进程（杜绝互踢 ping-pong）；
  Agent 跨进程实例锁（pidfile）+per-workdir 文件锁**
```

### 1.4 断线期间行为
本地任务不中断；事件+终态入每任务缓冲（≤10k，溢出丢最旧+gap 事件）；
断线期间完成的任务终态同样入缓冲；退避 1s→60s ±20%。

### 1.5 重连对账（全分支判定表）
```
① hello{running_tasks, completed_pending}
② 判定表（申报 × Hub 状态）:
   running_tasks × 终态/不存在        → reconcile_reject（Agent 本地终止+丢缓冲）
   running_tasks × assigned/running/interrupted → 置 running（记 started_at）
   running_tasks × pending            → 归属校验(Hub 派发/started 审计记录匹配) → pending→running
   running_tasks × waiting_confirm    → 保持等待（answer 后恢复）
   completed_pending × 终态/不存在     → reject
   completed_pending × 非终态          → 置"待终态确认"，**对账完成前禁止派发**；
                                        flush complete/fail 到达时归属复查→落终态
   **Hub running/waiting_confirm × Agent 在线 × 未申报 → 置 interrupted（僵尸分支）**
   **Hub assigned × 未申报 × 超宽限未 started（120s，看门狗 grace 同量级）→ 僵尸分支：
        限次自动回队（≤2 次 → pending 再派发，agent_id 保留作派发审计）；限次已尽 → failed
        （error+task_failed 通知浮出人工，防派发→丢失→重派无限循环）**
   Hub pending × 未申报                → 无操作（等派发/回退规则）
   assigned 僵尸判定与周期扫描（看门狗 tick 搭载，15s）共用同一判定函数——
   **宽限到期自动恢复不依赖 agent 重连**（hub 重启落在派发窗口内、agent 于宽限期内
   重连的场景，仅 hello 驱动永不收敛；bugreport-assigned-zombie-stuck §6.1 根治）
③ Agent 暂停实时上行 → 按 seq 有序补传缓冲（≤50 条/帧，含 gap）→ flush 缓冲终态（分帧）
④ Agent 发 flush_done（+agent_ready）→ Hub 派发 pending（≤max_concurrency，
   **排除 running_tasks+completed_pending**）
⑤ 恢复实时上行
重复 assign（本地在跑/已终态）→ ignored 帧{reason} 供 Hub 对账留痕；
其中 ignored{unknown_task}（接续上下文丢失，如 daemon 重启）→ Hub 兜底将该 agent 的
running 任务置 interrupted 浮出（用户可 requeue；T-28 缺口 C）
```
- **timeout 自 started 起算；waiting_confirm 期间暂停计时**
- Web 重连：REST 全量校准+after_seq 补传

### 1.6 消息封装
单帧单 JSON；大消息（complete/diff/补传批）分帧 ≤64KB；event_batch ≤50 条/帧；
协议版本 hello.protocol（不符 4409）。

### 1.7 轮询降级模式（--poll / 自动降级）
- 触发状态机：WS 退避耗尽 N=5 次→自动降级轮询；WS 恢复可达→自动回切；
  切换期本地任务续跑、缓冲保持、终态待回切或经轮询通道上报
- 端点（统一清单，architecture §4.2）：heartbeat(60s，响应带 executor_type/protocol/docs) ·
  tasks?status=pending · tasks/:pubId · **tasks/:pubId/state（取消探针 10s）** ·
  tasks/:pubId/context（前情拉取） · messages?after · claim(原子 409) ·
  PATCH status · POST messages · POST attachments · POST followups · **POST reconcile（申报
  running_tasks/completed_pending，等价 WS 对账）**
- X-Agent-Key；归属/限速桶与 WS 同等；终止态守卫兜底双通道并发写
- 取消：Hub 置 cancelled→Agent /state 探针发现→杀进程树→不回写；
  **无 ack 等价物：取消传播延迟≤探针间隔，文档声明为可接受**

### 1.8 需求沟通聊天通道（chat_assign / chat_reply / chat_fail）
- 场景：创建任务前与 Agent 对话澄清需求；转化后为任务**伴随频道**（绑定期间续聊补充需求，T-β）；独立于任务管道
  （不建任务行、不进状态机/看板/通知/执行记录），Agent 侧纯对话执行——**无产物上传、
  无成果裁定、无 git 提交**（chat-runner 与 runTask 分离）；标记行解析仅 TASK_RELAY_ASK/OPTION
  待确认提问（T-116，见下「待确认提问气泡」），TASK_RELAY_FILE/SPLIT 等其余标记不解析
- 派发：Hub `chat_assign {chat_id, message_id, prompt, workdir, session_id?, timeout_s?, images?}` →
  Agent 校验 workdir（不允许→chat_fail{workdir_not_allowed}）+ 升级 drain 门禁（待升级→chat_fail{busy}，
  §1.9）→ CLI/SDK 执行（`--resume session_id` 多轮接续）→
  `chat_reply {chat_id, message_id, session_id, result, cost_usd?, num_turns?, question?, options?}` /
  `chat_fail {chat_id, message_id, reason(timeout/executor_error/workdir_not_allowed/busy), detail?}`
- **图片收发**（聊一聊传图 + SVG 线框回复）：用户随消息上传图片（POST /api/uploads 预上传 →
  message POST 带 `image_ids` ≤3 张/条、单张 ≤5MB——归属违者 404 upload_not_found、超限 400
  image_too_large；纯图消息合法：content 空 + 带图）→ 落 `chat_messages.attachments_json`
  （元数据数组 [{id,filename,mime_type,size}]）→ `chat_assign.images?` 只带元数据**不内联 base64**
  （绕开 1MB WS 帧上限）→ Agent 按 id 经 `GET /api/agent/uploads/:id`（X-Agent-Key + 属主校验）
  下载至**仓库外**临时目录（confDir/chat-inputs/<chat_id>-<message_id>）、本地路径 prepend 进回合
  prompt（【参考图片】块）供 Read 查看——Read 在只读白名单内，T-54 只读硬约束与并发安全不变；
  回合结束（无论成败）清理临时目录。Agent 回复可用 ```svg 围栏输出线框示意图（角色块引导，纯文本
  透传零改动），Web 在 Markdown 组件将其渲染为 **data-URI `<img>`**（SVG 在 `<img>` 安全静态模式下
  脚本不执行；DOM 零 svg 节点，兼容第三方 XSS 审计）。Web 侧气泡缩略图经 `GET /api/uploads/:id`
  （用户 JWT）取 blob 显示、点击入灯箱；建任务转存后 uploads 行删除 → 404 回落文件名占位。
  Web 输入框支持选图与 **Ctrl+V 粘贴截图**（同一 pickImages 上传管线，校验同源）
- **SVG 围栏定稿约定与转存**（T-70）：角色块第 5 条约定**定稿图用 ```` ```svg final ```` 围栏（可多张）、
  探索/对比稿用普通 ```` ```svg ````**；Web 渲染 final 围栏加「定稿」徽章（会话内即可确认标记）。
  提取/净化/定稿判定单一事实源 = shared `svg.ts`（仅认 `<svg` 根、拒 `<script`、限长；web 渲染同源）。
  「从对话生成」建任务（带 chat_session_id）：POST /api/tasks 前置 `materializeChatSvgUploads`
  （按消息序提取 Agent 消息全部 svg 围栏 → 净化落盘 uploads 行，mime=image/svg+xml）→ 转任务附件
  （kind=screenshot；**定稿文件名 `final-<消息id>.svg`（同消息多张 `final-<消息id>-<序>.svg`）、
  草稿 `svg-<消息id>.svg`**，shared `isAcceptanceSvgFilename` 识别）；与 image_ids/聊天图片合并去重、
  总额 ≤20（截断优先级：显式图片 → 定稿 → 聊天图片 → 草稿）。assign 帧附件白名单 =
  `TASK_ATTACHMENT_MIMES`（内联四类位图 + svg——svg 不入 `INLINE_PREVIEW_MIMES`，任务详情保持
  attachment 下载）；`buildAssignPrompt` 追加【验收样例 · 需求沟通定稿图转存】块（定稿点名验收
  基线、草稿注参考）。下载安全双保险：净化拒 `<script` + 四个下载路由对 svg 加
  `Content-Security-Policy: sandbox`（直接打开不执行脚本）。无 final 标记的会话全部按草稿转存，
  不做启发式猜测（漏标回会话补发）
- **独立聊天线程（T-54）**：聊天回合**不取 per-workdir 文件锁**——与同仓库任务执行并发（T-53 之前
  二者共锁，任务执行期内所有沟通消息 chat_fail{busy} 红字失败）。串行语义收敛为**每会话串行**
  （Hub `turn_in_progress` 守卫已保证，跨会话天然独立），不新增任何锁。安全兜底从锁改为
  **只读硬约束**：聊天执行器注入 `disallowedTools`（`CHAT_DISALLOWED_TOOLS` = Bash/PowerShell/Edit/
  Write/NotebookEdit/Agent/Workflow——写类与委派类；读类 Read/Grep/Glob 保留，聊天仍可阅读项目代码
  辅助判断）。SDK 后端为原生选项（工具从模型上下文移除，**即便权限模式允许也不可用**——bypass 下
  同样生效）；CLI 后端拼 `--disallowedTools` 旗标。残余风险：机器级 MCP 工具（`claude_mcp`）不受
  deny 清单约束；聊天并发读可能读到任务写中间态（讨论场景可接受）
- 会话接续：Hub 存 chat_sessions.session_id（chat_reply 回传值）；常规回合 executor_error 失败→
  清空 session_id（resume 死会话自愈启发式）；「从对话生成」总结回合为独立新会话（对话转写直入
  prompt，不依赖 resume，不更新 session_id）
- **待确认提问气泡（T-116）**：聊天回合末 chat-runner `parseMarkers` 解析 TASK_RELAY_ASK/OPTION
  （选项 <2 项视为无选项）→ ask 存在时 chat_reply 携可选 `question`/`options` 上行；Hub
  `handleChatReply` 双行落库——叙述行（result 经 `stripAskMarkerLines` 剥离围栏外标记行，清洁后
  为空不落）+ `kind=question` 行（`chat_messages.options_json` 选项数组 JSON、无选项 NULL），
  返回 message=question 行 / extra=[叙述行]，gateway 按序推 `chat.event`（双行两帧）；
  Web `AgentChatPanel` 渲染 question 气泡（琥珀虚线框 `--warn`，与任务侧 MessageBubble 同形态——
  定稿「布局交互」线框两处通用）：待答复 → 选项按钮（点选=该选项作普通消息上行、经 session_id
  resume 接续下一回合）/ 无选项 →「（等待输入答复）」提示；**已答复态前端派生**（question 之后
  存在用户消息 → ✓ 已答复：\<答复\>，按钮收敛消失，不另立状态列）；终止态（converted/closed）
  按钮禁点置灰。chat 角色块要求 3 解除 ASK 禁令（允许标记提问、普通叙述提问不用）；
  总结回合（summarize_request）携 question 字段忽略不受染
- Web 实时性（P1 基线修订 7→8，经需求方批准）：**USER_PUSH 新增第 8 帧 `chat.event`**
  `{session_id, message=落库消息行 DTO}`——chat_reply/chat_fail 落库后 Hub 推给会话属主
  （推送对象=回传 agent 的 user_id，服务层已校验归属一致）；Web 面板按消息 id 去重合并，
  亚秒级到达。REST 轮询 `GET /api/chat/sessions/:id` 保留作断线重连校准/降级兜底
  （全量消息列表；懒过期：Hub 无定时器，读取/新发时把超宽限期
  （CHAT_EXPIRE_S=超时+60s）的 pending 回合置 failed{timeout}）
- REST 端点（用户 JWT；IDOR：非属主一律 404）：POST /api/chat/sessions（绑定项目，活跃上限
  CHAT_SESSION_CAP=20→429；**T-α 起支持可选 `first_message{content,image_ids?}`**：携带时
  原子完成建会话+落首条 pending 消息+派发 chat_assign——全部校验（项目归属/followup 归属/
  活跃上限/图片引用）前置通过才单事务落库，任一步失败零落库（**零孤儿**：草稿态首条消息
  才建会话，空会话不再产生）；无在线 Agent→409 no_agent_online（不建）；空 content 且无图
  →400（纯图合法）；不带 first_message 为旧调用兼容（仅建会话）。可选 `followup_of`
  （T-编号）=接续任务场景：归属+同项目校验（不存在/他人/跨项目
  → 404 source_not_found）后落库 `chat_sessions.source_task_id`（内部 id，无 FK 同
  tasks.chat_session_id 先例）→ 首轮 chat_assign prompt 角色块改「创建接续任务（接续自
  T-n『标题』）」并烘入【源任务上下文】块（编号/标题/描述/结果摘要/状态；描述与结果摘要各截断
  800、缺失字段省略；悬空 id 防御性回落普通角色块）——Web 接续入口预填与手动填编号统一随
  **首条消息**下发）· **GET /api/chat/sessions（T-63 会话列表：可选 `project_id`/
  `status=active|converted|closed` 过滤（T-β 三态），active 优先 + updated_at 倒序 ≤100 条；列表项含
  preview=最近一条对话消息单行截断 80 字、message_count、summary、**task 绑定任务引用
  {public_id,status}**（T-β 互链）；T-α 起 24h 懒回收已移除——结束仅显式操作）** ·
  GET /api/chat/sessions/:id · DELETE /api/chat/sessions/:id（**T-β 绑定守卫**：非终态任务绑定→
  409 chat_session_bound（伴随期禁人工结束，先处理任务）；converted→409 session_not_active（归档
  态不可弃置）；closed 幂等 204；未绑定 active→204；T-63 起语义=**人工弃置**（会话页「结束」
  按钮）——对话框卸载**不再**调用）· POST …/messages（无在线 Agent→409 no_agent_online；回合
  未消→409 turn_in_progress；会话非 active（converted/closed 只读）→409 session_closed；纯空白
  content 且无图→400；可选 `image_ids` ≤3：归属违者 404 upload_not_found、单张 >5MB/超张数
  →400 image_too_large）· POST …/summarize（409 no_messages；**仅 active 会话放行（T-β 收回
  T-63 放宽：busy 回合→409 turn_in_progress 提示稍候；converted/closed→409 session_closed——
  closed 无转化入口、converted 接续走源任务摘要通道）**；产物 {"title","description"}
  解析失败→请求行 failed{parse_failed}）
- 图片下载端点：`GET /api/uploads/:id`（用户 JWT，Web 缩略图/灯箱；IDOR 非属主 404）·
  `GET /api/agent/uploads/:id`（X-Agent-Key，聊天回合拉图；upload.user_id 须与 agent 属主一致，
  违者 404——先例 /api/agent/artifacts）；均仅图片魔数入库（POST /api/uploads 校验）→ inline + nosniff
- 回传消解语义：回合已消解后的迟到/重复回传 → 服务层返回 stale（gateway 降为 info 日志；
  not_found 仅归属不符/会话缺失 → warn）；updated_at 统一 SQL datetime('now') 格式
- 任务联动（T-β 建任务=转化）：POST /api/tasks 带 chat_session_id → 转化校验四守卫
  （① 归属+同项目，违者 404 chat_session_not_found——防错误仓库上下文烘入；② 会话须 active：
  converted/closed → 409 session_not_active；③ 无进行中回合 → 409 turn_in_progress；④ 未被
  其他非终态任务占用 → 409 chat_session_occupied）→ **会话保持 active 成为任务伴随频道**
  （不关闭；绑定期间可续聊补充需求），其他任务对同会话的残留引用清 NULL（转化独占绑定）→
  沟通记录烘入 assign prompt【需求沟通记录】块（带图消息注记文件名）→ **图片完整转存**：会话
  消息引用的 uploads 自动并入 image_ids（去重、上限 20 与任务附件 schema 对齐）转写为任务
  screenshot 附件（执行 Agent 经 assign 帧 attachments 直接可见；uploads 行随即删除）。
  **图片引用校验分档（T-91）**：客户端显式 `image_ids`（预上传）维持严格归属校验，
  缺失/他人 → 404 upload_not_found；服务端派生引用（会话图片、会话 svg 转存）在源任务转写
  删除 uploads 行后会话残留悬空 id——行缺失即跳过该引用、不报错（派生引用不占总额配额，
  否则已转化会话因悬空 id 永远无法再建接续任务）
- **任务进度进伴随会话（T-γ）**：绑定会话的任务执行期间，任务线程向伴随会话回传进度——会话时间线可见
  开始/里程碑/出错/取消/完成进度消息（与对话消息按时间交织；web 渲染为区别于对话气泡的「任务进度卡片」，
  可辨识来源任务与里程碑，经 `chat.event` 实时刷新）。
  ① 帧与消息：Agent→Hub `chat_progress {chat_id, task_id, content, milestone?}`（不耦合 message_id——进度为
  任务侧自发产出，非对某条用户消息的应答）；Hub 校验（agent 归属 + 任务↔会话绑定一致 + 会话 active +
  任务非终态 + 配额）→ 落 `chat_messages(kind=task_progress, role=system, status=replied, milestone?)` →
  经既有 `chat.event` 帧推会话属主（REST 轮询兜底不变——web 断线重连经 GET :id 校准可见全部进度）。
  纯下行：不触发 chat_assign 回合、不占会话 busy（hasActivePendingTurn/turn_in_progress 判定不受影响）、
  不影响转化校验；preview/message_count 只计 kind=message 不受污染。
  ② 两类来源：**固定事件**（模板生成零 LLM 成本）= started（runner 于 CLI 会话就绪即报）+ complete/failed/
  cancelled（**hub 生命周期同点落库**——终态收尾由 hub 拥有：取消终态 hub 先置、runner 帧无法回传；
  「先落库、会话后转 converted」由构造保证，收尾摘要重进会话可见；僵尸 failed 处置同覆盖，旧版 agent 亦有
  完整终态进度）；**内容里程碑** = assign prompt 烘入【伴随会话进度】纪律块（CHAT_PROGRESS_DISCIPLINE_BLOCK：
  探索完成/方案定稿/实现完成/测试通过/准备提交/遇到阻塞等节点输出标记行 `CHAT_PROGRESS: <一句话>`，句式
  「<里程碑>：<详情>」、全任务约 5-15 条），runner 最终输出层解析（围栏跳过/截断 300/去重/上限 30）逐条回传
  ——先于 complete/question 帧（任务存活期）。
  ③ 寻址与频控：`assign` 帧新增可选 `chat_id`（伴随会话内部 id；未绑定任务省略 → Agent 零 chat_progress 行为；
  answer 接续 run 经 agent 侧 taskChatIds 登记携带）；agent 上报配额 = 单会话 kind=task_progress 条数上限
  `CHAT_PROGRESS_MAX_PER_TASK=30`（超出丢弃 progress_cap；hub 固定事件不计入——状态机驱动无滥用向量）；
  milestone 枚举 `CHAT_MILESTONES=[started,complete,failed,cancelled]`（内容里程碑由 agent 自述不占枚举）。
- **执行中用户指令注入（T-δ）**：任务执行期（绑定会话有活跃非终态任务）用户在伴随会话发的消息**不再走普通对话
  回合**，而走「只读判定回合 → 人工确认 → 回合边界温和注入」管线，补齐伴随频道模型（终态后会话按 T-β 转
  converted）。
  ① 判定回合：`postChatMessageForUser` 检测活跃绑定任务 → 消息行落 `inject_state=judging`（status=pending，
  复用 chat_assign 通道派发**独立新会话**判定回合——不 resume 会话、只读工具约束沿用、不取 workdir 锁、busy
  守卫沿用；prompt=任务上下文 + 用户消息 + 严格 JSON 输出指令）；`chat_reply` 判定回执 → `inject_state=confirm` +
  `verdict_json={verdict,reason,suggestion?}`（verdict 三分类 task_instruction/task_question/irrelevant；
  解析容差三级兜底纯 JSON→围栏→花括号段，失败 → unclear 仍交人工）；判定失败 `chat_fail` → `dropped`（消息
  可重发重启判定）。web 渲染「判定卡片」（意图分类 + 依据 + 建议 + 注入/忽略按钮）——**不做自动意图分流**。
  ② 确认与注入：`POST /api/chat/sessions/:id/messages/:messageId/inject {action}`——inject 守卫链（会话/
  消息归属 404 → 非 confirm 态 409 invalid_state → 活跃绑定任务在 409 task_not_active → pending 频控
  `TASK_INJECT_PENDING_MAX=5` 429 inject_cap → agent 能力 409 inject_unsupported：caps 无 `inject` 的旧
  agent 不识别帧会永卡 queued，前置拒绝）→ 置 `queued` + **任务线程留痕**（comment 行 author=user、
  前缀【用户注入 · 来自伴随会话】、meta 携会话/消息寻址，`task.message` 帧推任务属主实时下行）+ 下发
  `task_inject {task_id,message_id,content}`（agent 离线不拒——queued 为持久真值，重连对账重发）。
  ignore → `ignored`（消息仅留会话）。注入内容包【用户注入】语境块写入任务**正在执行的同一 CLI 会话**
  stdin（cli 后端 `--input-format=stream-json` 双向 stdin，每行一回合；sdk 后端 `prompt: AsyncIterable<
  SDKUserMessage>` 每次 yield 一条开新回合，同形）——**回合边界温和生效**：不打断在跑回合、不做 interrupt，
  取消/打断由既有「取消并回滚」承接；runner 在 result 边界 `takePendingWrites()>0` → 跳过终态续消费
  （注入驱动下一回合），无写入 → `endInput()` 收尾输入流后定终态。
  ③ 注入桥（agent 侧）：`packages/agent/src/inject-bridge.ts` `TaskInjectBridge`——daemon 级按 task_id
  存续（assign 起至终态帧、跨 run 复用：question→waiting_confirm 期间到达的注入由桥持有，answer 接续 run
  attach 冲刷）；幂等去重按 message_id（重连对账重发：已写入重报 injected、持有重报 queued）。回执帧
  `task_inject_ack {task_id,message_id,state=queued|injected|dropped,reason?}`——hub 状态只前进不后退
  （queued 无迁移），经 `chat.event` 推会话属主（徽章实时收敛：待注入→已注入/已丢弃）。
  ④ 终态守卫与对账：任务终态（complete/fail/cancel/僵尸 failed/强制升级取消）同点把会话全部 `queued` 行 →
  `dropped`（未送达注入随任务结束作废；`chat.event` 下行收敛徽章）；断线对账 = hello 重连时 hub 重发该 agent
  名下全部 queued 注入（`queuedInjectFramesForAgent`），agent 桥幂等去重——**断线不丢指令**。
- **会话中心（T-63 + T-α 草稿态 + T-β 三态）**：聊一聊从「新建任务对话框的临时附属」升级为可管理会话体系——
  ① Web 侧栏新增「会话」页（`#/chats`）：按项目浏览全部会话（项目名/状态徽标/预览/消息数/时间，
  10s 轻轮询同步）；active 会话可继续聊（复用 AgentChatPanel，父层 status 下降沿即时转只读），
  converted/closed 只读。**三态操作（T-β）**：active=「转为任务」（**一步直接建任务**，busy
  回合提示稍候）+ 未绑定可「结束」（DELETE）；converted=「已转化 T-xx」徽章 +「接续任务」
  入口（followup 预填）；closed=无转化按钮；**绑定期「结束」禁用**（服务端 409
  chat_session_bound 守卫同源）。
  ② 新建任务对话框点「聊一聊」（T-α）：只开**草稿态面板**（不查/不建/不恢复会话——同项目已有
  active 会话时面板顶部轻提示「去会话中心继续」链接，不出现旧对话内容；**恢复/续聊仅由会话页
  承担**）；**首条消息发出才建会话**（POST first_message 原子路径），首条发出前项目可切换、发出后
  锁定；web 侧失败重试幂等（发送前快照项目 active 会话 id 集，失败重查、新增者即本次所建 →
  绑定复用不重复建）；移动端「聊一聊」跳 `#/chats?new[=<项目>]` 新建会话表单并预选当前项目
  （路由查询串仅 chats 路由认，其余带查询串 notfound）。③ 生命周期（T-β 三态全模型）：
  **建任务=转化绑定**——会话保持 active 成为伴随频道（不关闭）；任务终态（done/failed，
  含僵尸处置 failed 路径）→ 会话转 converted（active→converted，closed 不复活；只读+
  「接续任务」入口，上下文走源任务摘要通道）；取消（含取消并回滚/强制升级取消）→ **软解绑**
  回 active（任务行保留 chat_session_id 引用，可聊可改需求再转化）；cancelled→pending
  重新排队：原会话仍 active 且未被其他非终态任务占用 → 自动恢复绑定（伴随上下文延续），
  否则清引用无伴随重跑，重跑前重置执行结果列。**关闭对话框不删除会话**（会话页找回）；
  未绑定 active 会话经会话页显式 DELETE → closed（**T-α 起 24h 超时懒回收已移除**——空会话
  不再产生，其防孤儿使命消失；CHAT_SESSION_CAP=20 防堆积）。④ **搜索（T-81）**：列表 API
  `GET /api/chat/sessions?project_id=&status=&q=`——q 命中**主题 ∪ 消息正文**，命中行携 `match`
  片段；会话中心搜索框与建任务对话框「改用已有会话」弹窗共用同一 API。
- **任务↔会话全生命周期（T-β）**：建任务=转化（伴随频道不关，其他任务残留引用清 NULL）；
  任务终态→会话 converted（只读+「接续任务」入口）；取消→软解绑回 active；cancelled→pending
  重新排队恢复绑定/清引用（重跑前重置执行结果列：result_summary/error/cost_usd/num_turns/
  model_usage_json/diff_snapshot/commits_json/session_id/started_at/finished_at 全清空 +
  agent_id 一并清）；会话↔任务互链（会话 DTO `task{public_id,status}` 绑定引用字段 + 任务详情
  chat_session_id 显示「沟通会话」入口 `#/chats/:id`）
- **接续复活（T-80）**：converted 会话可经接续任务**复活回 active**——建任务四校验仅接续场景
  （followup_of 非空）放行 converted，任务创建事务内复活+绑定原子生效；首条消息路径走
  `POST /api/chat/sessions/:id/revive`（复活+落首条原子；closed/active 拒 409
  session_not_active）。会话 DTO `task_chain` = 绑定任务链（followup_of 串接、链尾=当前绑定），
  会话头渲染接续链条（历史可点/当前高亮/超 3 折叠）；任务详情与会话中心两个接续入口按源会话
  现状分派（converted→继承复活；active 被占用/closed/拉取失败→降级新建+徽章提示）

### 1.9 升级通道与取消回滚（upgrade / upgrade_* 帧 + cancel.rollback；docs/agent-upgrade.md）
- **能力声明（caps）**：hello 可选字段 `caps:[…]`（现枚举 `["upgrade"]`，shared AGENT_CAPS）——
  Hub 以 caps 判定「可推送升级/可取消回滚」，**机器判定靠能力声明不靠版本算术**；旧 agent 无此字段
  → 仅手动升级路径（UI 复制幂等命令）+ 取消确认框隐藏回滚复选框（POST rollback → 409 rollback_unsupported）
- **版本核对**：基线 = Hub 自己下发 tarball 的 VERSION（`/opt/installer/VERSION`）；比较语义
  agent<基线→behind（推送/手动）、==→latest、>→ahead（本地开发版，**防降级不推送**）、缺失→unknown（不妄判）；
  展示形态 `x.y.z[+sha]`（+SHA 仅排查不参与比较，shared version.ts）
- **推送帧**：Hub→Agent `upgrade {version, src:'/install/agent-src.tgz', sha256, force?}`（hello 检出
  behind+caps+校验和可用 → upgrade_state=pushed + 派发候选排除 + 审计 agent_upgrade_push）；
  Agent→Hub `upgrade_accepted {version}`（受理，drain 开始）/ `upgrade_deferred {running:[publicId], chat:n}`
  （等待在跑工作）/ `upgrade_done {version}`（完成即将重启重连）/ `upgrade_failed {stage, error}`
  （stage ∈ download/verify/swap/deps/rollback/restart）
- **hub 状态机**（agents.upgrade_state，last-writer-wins，hello 对账自校准）：pushed→accepted→draining→
  done→（重连报 latest）清空；任一阶段 failed。进行中（pushed/accepted/draining）派发候选排除（§10 停领新活）；
  agents.upgrade_state_json 存详情（draining 等待清单 / failed stage+error / done version）供 Agents 页徽章
- **drain 门禁（绝不打断在跑工作）**：Agent 受理→持久化 pending-upgrade.json（原子写+启动重载，deferred 不丢）→
  等待全部在跑任务进程+聊天轮次退出（默认无限）；drain 期 assign→ignored{already_running}、chat_assign→
  chat_fail{busy}、answer→ignored{unknown_task}（hub 置 interrupted 浮出）；升级执行=下载（token 鉴权）+
  **sha256 强校验** + 解压 staging + 原子 dist 换（旧 dist→dist.old 保留）+ lockfile 有变才 npm ci + 三平台重启
- **强制升级（force=true，§8 人工决断）**：POST /api/agents/:id/force-upgrade（属主；离线/无 caps/非落后→409）→
  hub 取消该 agent running/waiting_confirm 任务（复用 cancelTask + cancel 帧）+ 下发 upgrade{force:true, tasks:[被取消任务集]}
  → Agent 中断全部 executor → 仅回滚 tasks 范围任务更改（§7；范围内任务无回滚上下文 → 回滚失败中止升级，
  不误滚无关任务）→ **回滚失败中止升级**（upgrade_failed{rollback}，旧代码继续运行）→ 回滚成功才换包重启；审计 agent_upgrade_force
- **取消并回滚（§9 看板拓展）**：POST /api/tasks/:publicId/cancel 请求体 `{rollback?:boolean}`（CancelTaskRequestSchema）→
  cancel 帧携带 `rollback:true`（可选字段，旧 agent 按普通取消语义安全）→ Agent 中断 executor（在跑）或直接
  （waiting_confirm 无 executor）→ **回滚核心模块（agent/src/rollback.ts，§7）**：工作树恢复至执行前基线树
  （临时索引 read-tree+checkout-index；基线外新文件删除；`.taskrelay/` 排除——不变量 #7）+ 执行期间提交处置
  （已推送→`git revert` 后 push **绝不改写历史**；仅本地→`git reset --hard` 基线提交）→ 结果写任务线程事件
  （event_batch status {phase: rollback_done/rollback_failed/rollback_skipped, text}，seq 高水位避让去重）+
  审计 task_cancel_rollback；回滚锚点 = 执行前基线提交（captureBaselineCommit，active-tasks.json 持久化）
- 升级重启窗口帧：既有断线缓冲/对账语义覆盖（hello 报 running_tasks，hub 对账）；upgrade_* 帧断线期
  经 ws-client outbox 补传（≤8 帧）

### 1.10 执行中实时 diff（task_live_diff 上行 / task.live_diff 下行，T-79 乙；T-98 帧瘦身）
  web 右栏「文件改动」卡执行中体验的数据链路（「最新态」语义，非事件流水）：
- **上行**：Agent→Hub `task_live_diff {task_id, diff, truncated}`——执行期间基于执行前基线树的只读
  git diff（复用临时索引快照机制，不触碰真实 index/工作树/HEAD，执行器并发安全）；节流 ≥
  LIVE_DIFF_MIN_INTERVAL_MS(10s) 且内容有变化才发；diff 超 LIVE_DIFF_MAX_BYTES(64KB) 字节安全截断
  （truncateUtf8，不切半多字节字符）+ `truncated:true` 标注。断线期间帧不入缓冲（ws-client 只缓冲
  事件/终态/升级帧——「最新态」下发旧快照无意义），重连后下一周期发最新快照自然对账。
  **T-98 起上行帧不变**（agent 仍发全文，节流/截断机制原样）。
- **Hub 存储**：tasks.live_diff/live_diff_truncated/live_diff_at 三列覆盖式更新（last-writer-wins，
  迟到/竞态安全；全文存列供按需接口）；归属校验同 event_batch（ownsTask，越权回 reconcile_reject）；
  终态守卫——complete/fail/cancel 落 diff_snapshot 权威成果并清空 live_diff 三列（迟到帧
  terminal_state 降级丢弃）；requeue 重跑重置列。
- **下行（T-98 帧瘦身）**：Hub→Web 属主 `task.live_diff {task_id, files, truncated, updated_at}`
  （USER_PUSH 第 9 帧）——载荷=文件清单元数据（`LiveDiffFile{path,additions,deletions}`，Hub 收
  agent 全文帧时经 shared `parseDiffFileMeta` 解析），**diff 全文不再随帧下发**；断线重连兜底 =
  既有 REST 校准路径：GET /api/tasks/:publicId 任务行 live_diff 全文同样剥离 → 改携
  `live_diff_files` 清单（web load() 重拉即取最新清单，全文两条路都不传）。
- **按需全文（T-98）**：`GET /api/tasks/:publicId/diff` 一套接口两态通用——执行中回 tasks.live_diff
  快照全文、终态回 diff_snapshot 权威成果；响应 `{diff, truncated, updated_at}`（TaskDiffResponseSchema，
  归属校验 404 同详情接口）。web 仅在「变更详情」弹窗打开期间调用（打开即拉 + 每 10s 轮询与 agent
  节流对齐，关闭/卸载即停）。
- **web 呈现**：右栏 ChangesPanel——live_diff_files 清单非空 → 文件条目（路径 + 增删统计，无内联
  展开），点击条目打开「变更详情」弹窗（左文件锚点导航 + 右全量 diff；截断标注在卡片与弹窗均可见）；
  无 live diff（旧 agent/旧 hub）→ 甲阶段事件时间线（Edit/Write 事件聚合）；终态不渲染（结果卡
  「变更与提交」DiffCommitsPanel 承载，不重复）。

### 1.11 超时双轨与活性可视化（idle_timeout / chat_tool_activity / 等待提醒，T-102）
- **双轨语义**（任务与聊天两通道同构，agent 侧执行）：超时从「只看墙钟」改为
  **「活性熔断 + 墙钟兜底」**——① 活性轨道：runner/chat-runner 的 SDK 消息循环以**任一入站
  消息**（文本 / tool_use / tool_result / stream_event，长静默 bash 的存活证据同样计入）刷新
  last-active；持续静默超 `idle_timeout_s`（缺省 600s）→ abort + `fail{idle_timeout}`
  （聊天通道复用 `chat_fail{timeout}`，detail 标明活性熔断）——只管「执行器失联」，
  活跃任务永不误杀；② 墙钟轨道：`timeout_s` 降级为绝对兜底上限（自 run 起算、不随活性刷新，
  防「一直活跃但永不结束」的空转死循环）；未设置（任务行 NULL/帧缺省）用平台缺省
  `WALL_CLOCK_FALLBACK_S`=6h（shared 常量；安装器缺省同步放大）。两轨先熔断者 clearTimeout
  对方（语义唯一）。waiting_confirm 无计时器：question 即 run 定态收尾，answer 接续新 run
  重起两轨——**人类思考时间永不入预算**；回合结束（reply/fail）即清两轨。
- **对话线程工具活动帧**：`chat_tool_activity {chat_id, message_id, tool, summary}`（Agent→Hub）——
  chat_assign 回合执行期间以 ≥ `CHAT_TOOL_ACTIVITY_MIN_INTERVAL_MS`（10s）节流上报最近一次
  工具调用（仅工具名+单行摘要，窗口内多次调用合并「最新态」到点补发）。Hub 校验会话归属/active +
  回合 pending 后**合成 chat.event 行转发会话属主**：`kind='tool_activity'`、`id=-(回合 message_id)`
  负数合成 id（与真实行永不冲突，前端据此反解回合）、`tool` 列携工具名、content 携摘要——
  **不落库**（REST 响应不含该 kind），回合结束由前端清除；web 于「Agent 正在思考」气泡下渲染
  实时工具活动条（复用任务线程面板组件）。拒绝帧（归属/归档/stale）debug 日志丢弃（best-effort）。
- **waiting_confirm 等待提醒**（只提醒不熔断）：Hub 搭载看门狗周期扫描（缺省 15s tick）——
  停留 waiting_confirm 超 `HUB_WAITING_REMIND_S`（秒，缺省 86400=24h）且绑定 active 会话的任务
  → 落一条 `WAITING_REMIND_MARKER`（【等待确认提醒】）前缀的 task_progress 系统提醒（milestone=null）
  并经 chat.event 下行会话属主。**每轮 waiting 恰好一条**：本轮 question 之后已有提醒行则跳过
  （时间戳序判定）；回答后离开 waiting_confirm 不再扫到；新一轮 question → 时间晚于旧提醒 →
  再提醒一次。任务状态不变、无自动取消/熔断；未绑定会话/会话归档的任务自然跳过。

### 1.12 附件下载可靠性与缓存（T-113：限速分桶 / 下载重试 / 缓存优先 / 清除）
- **根因**：Hub 全局限速 120 次/分且生产 Caddy 反代未开 trustProxy——web 与各 agent 共用反代单 IP 桶，
  并发任务/聊天回合拉附件（`GET /api/agent/uploads|artifacts/:id`）撞线 → agent 单次 429 即整体判失败。
- **Hub 限速分桶**：`trustProxy` 回跳谓词（只信 loopback 代理跳——生产 allinone Caddy→hub 同容器；
  req.ip = 自右剥可信跳后首个不可信地址 = 代理所见真实客户端 IP；**不 trust-all**：Caddy 对客户端
  自带 XFF 是追加而非覆盖，trust-all 取最左伪造值可绕过全部 IP 限速）；`/api/agent/*` 机器流量独立配额
  **600 次/分**（rest.ts `AGENT_RATE_LIMIT_CONFIG` 路由级覆盖）；登录等严格限速路由级覆盖不动。
- **Agent 下载重试**（attachments.ts `fetchWithRetry`）：429/5xx/网络错有界指数退避（≤4 次尝试，
  base 500ms ×2^n，尊重 `Retry-After`（秒/HTTP-date，上限 30s））；404/403 等即失败不重试；
  重试耗尽保持原失败码语义（`http_<status>` / 网络错误消息）。
- **T-121 演进（认证感知限速 + 前端轮询治理）**：T-113 修复后正常浏览器流量仍能打穿全局 120/分
  （聊天面板 2s 全量轮询 ~30 次/分 + sessions/notifications 反复拉取）——全局限速改认证感知：
  持有效 JWT（keyGenerator 内 `verifySession` 纯验签）→ `u:<user_id>` 桶 **600/分**（max 为
  `(req,key)` 函数按桶前缀取配额）；无/坏 token → `ip:` 桶维持 120/分（攻击者无 token，防攻击
  语义完整保留）；`/api/agent/*`（agent tr_ token 非 JWT 验签失败落 ip 桶）与 auth 严格限速仍走
  路由级覆盖（独立 store 桶，语义不变）。前端同步治理：AgentChatPanel 2s 全量轮询降级为**断线
  兜底**（WS open 零轮询，帧驱动 + 帧后单轮 REST 校准；closed/connecting 期启轮，重连校准后停）；
  会话未读（chatUnread）撤 10s 定时轮询改帧驱动 + 重连校准（与通知中心同构）；notifications
  本就帧驱动（首屏一次 REST），未动。
- **Agent 缓存优先**（attach-cache.ts）：持久根 `<配置目录>/attach-cache/<channel>/<id>/`
  （channel=artifacts|uploads 前缀消歧——两表 id 命名空间独立可撞）；任务/聊天两通道共用机制；
  命中直拷 destDir 免回源，未命中回源并回写；逐出=容量 LRU（entry 目录 mtime 为使用时间，
  缺省上限 **200MB**，agent config `attach_cache_max_mb` 可调）；缓存 best-effort（FS 异常不阻断主流程）。
- **清除缓存**：Agents 页行内「清除缓存」按钮（caps 含 cache_clear 才显示）→
  `POST /api/agents/:id/clear-cache`（IDOR：属主/管理员可点、他人 404；前置在线+caps，
  否则 409 agent_offline/cache_clear_unsupported）→ hub 下发 `cache_clear` 帧 → agent 删目录回
  `cache_cleared{ok,freed_bytes?,error?}` → hub 收敛 REST（断线 409、重复请求 409、ack 超时 504、
  agent 报失败 502）→ UI 横幅提示释放字节数或错误码。在途等待期间 agent 重连/supersede：旧连接迟到
  close 不结算等待（仅当前连接才结算），hub 在新连接 hello 时**补发 cache_clear** 收敛 ack。

### 1.13 项目级远程仓库清单、Agent 本地路径与机器级 Manager（T-131）

仓库绝对路径是**机器本地事实**（同项目两台机器目录约定不同，项目级单值覆盖不了）——
本任务把「是哪个仓库」收归项目级、「在我机器上在哪」收归 Agent 注册级，并把安装形态收敛为机器级 Manager。

- **项目级远程地址清单**：`projects.remotes_json`（JSON 数组字符串：有序，首 = 主地址，其余 = 镜像/多协议
  回退序；如 GitHub SSH/HTTPS 与 Gitee 并存）。**只存 URL 不存凭据**（凭据完全靠各机本地 git 环境：
  SSH key / credential helper）；hub REST 层以 `isRemoteUrlSafe` 拒绝 `scheme://user:pass@` 口令形态。
  `projects.repo_path` 降为**可选回退缺省**（'' = 未配置；语义 = 「Agent 未自报本地路径时的缺省工作目录」）。
- **Agent 本地路径**（数据模型保持单项目绑定、token 全表唯一不动；新增双列）：
  `agents.repo_path` = Web 手动覆盖（优先）；`agents.repo_path_self` = agent config `repo_path` 自报
  （**REST 上报通道** `POST /api/agent/repo-path`，X-Agent-Key——hello/assign WS 帧键集被 tp 审计钉死不动）；
  `agents.repo_path_warnings` = 最近一次自报的弱校验警告 JSON 数组。
  **弱校验**（agent 侧 `repo-clone.ts validateLocalRepo`）：目录存在 + 是 git 仓库 + `git remote` 与项目
  远程清单归一匹配（剥 scheme/userinfo/.git 后比 host/path，多协议归一）；**不匹配仅警告不阻断**；
  不做盘符/平台格式假设，字符串级校验。
- **派发三级链**（hub `services/workdir.ts resolveAssignWorkdir`，任务与聊天线程共用）：
  `workdir = agent.repo_path ?? agent.repo_path_self ?? project.repo_path`；皆缺派发被拒、信息明确
  （任务保持 pending 不产僵尸 assigned；聊天侧皆缺 '' 由 agent 侧 ChatAssignSchema min(1) 拒收浮出）。
  agent 侧 `assertWorkdirAllowed` 白名单门禁不变。
- **自动 clone**（agent `repo-clone.ts ensureRepoCloned`）：派发/聊天/重 clone 三入口共用——本地缺失
  按远程清单序 clone（主优先、镜像回退；父目录递归创建）；已是 git 仓库**幂等跳过不碰本地更改**；
  存在非 git → 报错不破坏现场（人工处置）。remotes 经 `GET /api/agent/project-config`（扩展 `remotes` 键）
  拉取缓存；clone 失败 fail 帧 `repo_unavailable` 浮出。Web 手动兜底：Agents 编辑弹窗「重新 clone」→
  `POST /api/agents/:id/reclone` → hub 下发 **`repo_sync` 帧**（workdir 三级链解析值 + 清单；新下行帧先例
  同 cache_clear，旧 agent unknown-frame 安全忽略）。
- **机器级 Manager**（agent `manager.ts`，`deploy/manager-install.sh` 安装；T-134 起经
  `GET /install/manager-install.sh` 分发——与 install.mjs 同 agent token 鉴权，allinone 镜像
  `/opt/installer` 收录，目标机会话可 curl 自装；tarball 端点需鉴权而安装器内 curl 不带鉴权头，
  故提示词先带 Bearer 预下载 `agent-src.tgz` 再以 `--src file://…` 喂安装器）：一机装一次，
  `~/.taskrelay/manager.json` = {hub_url, defaults, keys:[{label, agent_token, allowed_workdirs?}]}
  ——集中持本机 key 组（每机器×项目注册一把独立 key，同项目两机 = 两条注册 = 两把 key）。
  按 key 生成 worker config（`workers/<label>/config.json`）并 spawn 同包 `dist/cli.js`（worker = 既有
  单 agent daemon，零改动复用）。治理闭环：worker 退避重启（1s→30s 封顶）；**升级换包**（worker 见专用
  退出码 75 自退——`TASKRELAY_MANAGER=1` 注入 restartImpl）→ Manager 重启全部 worker（机器级 dist 共享）；
  manager.json mtime 热加载（加 key 拉起 / 删 key 停 / token 轮换重启）；**key 对账**每 60s 按 token 探
  install-config，401（Web 重置后）→ worker 暂停告警待新 key 注入（网络错误不动作防误杀）。
  **三命令 CLI**（T-132，`manager-cli.ts`，无需手改 JSON）：`taskrelay-manager` 无参 → 状态打印
  （key 清单 label/掩码 + worker 状态，读 Manager 落盘的 `manager-state.json`〔pid + 各 worker
  running/invalid/stopped，pid 活性判定 Manager 是否运行〕）；`--add-key <label> <token>` → 安全写入
  （读改写 + 写前校验 + 备份 .bak + 0600；label 重复 = 覆盖轮换、保留 key 级高级覆盖项；写后即探
  install-config，401 回滚 fail-fast；200 响应顺带解析 `project_id` 二次写入——worker validateConfig
  必需项）；`--remove-key <label>` → 删条目（拒绝删最后一把）热加载优雅停 worker。手改配置缺
  project_id 时对账闭环（60s install-config）内存回填自愈（不写回文件防热加载竞态；reload 保留
  回填值）。daemon 经 `--daemon`（位置参数路径为兼容旧 systemd 单元形式）；高级覆盖（workdirs/concurrency）
  不进 CLI（defaults / 手改 JSON）；不引入本地 socket。
- **托管形态识别与机器归组**（T-136）：worker 由 Manager spawn 时注入 `TASKRELAY_MANAGER=1`，
  hello caps 随之声明 `managed`（shared `AGENT_CAPS` 常量表追加；走既有 caps 通道——可选字符串数组，
  任意新旧 hub 的 `.strict()` schema 均接受，零协议偏斜；hub 仅持久化/透出 `caps_json`，不以该 cap
  做行为分支，零改动）。Web Agents 页按 hostname（`location` 列）归组渲染，组内行徽章「Manager 托管 /
  独立运行」（无标记缺省「独立运行」——Manager 是 T-131 后形态，不设「未知」态；未连接/未上报归
  「未知机器」组）。机器侧 `taskrelay-agent status` 子命令（`argv[2]==='status'` 分发，裸参数 daemon
  语义不变；`agent-status.ts`）纯本地判定运行形态——读 `manager.json`/`manager-state.json`（复用
  manager-cli 的加载/pid 活性判定/渲染，与 `taskrelay-manager` 无参输出同源）+ 独立 daemon 启动时落盘
  `agent-state.json`（pid/hub_url/project_id/version/updated_at，与 manager-state.json 同模式，跨平台
  不依赖 systemd/launchd；Manager worker 同样落盘于 `workers/<label>/`）；pid 死亡 → 「已停止（残留
  状态文件）」；两形态同机并存都呈现；不查 Hub、不要 token（YAGNI）。

### 1.14 聊天回合中断与编辑重发（chat_cancel / chat_cancelled，T-137）

- **中断交互**：Agent 回复期间（会话有 pending 回合）web 发送按钮切换为中断按钮；点击 →
  `POST /api/chat/sessions/:id/cancel`（hub 归属校验 + 可派发 Agent caps 判定）→ 用户行置
  `status='cancelled'` + 下发 `chat_cancel {chat_id, message_id}` → agent 终止当前回合 CLI
  子进程（aborts key=`chat-<chat_id>`）→ 回 `chat_cancelled {chat_id, message_id, session_id?,
  partial_result?}`（partial=中断时已收集不完整回复原文）→ hub 落 cancelled agent 行（保留原文
  标记）+ session_id 回写 → `chat.event` 推属主。回合结束按钮恢复发送。
- **旧 agent 降级**：无 `chat_cancel` cap → cancel 端点 409 `cancel_unsupported` 不下发帧、会话
  详情 `cancel_supported=false`（web 隐藏中断入口）——防「用户行已 cancelled 而 agent 仍在跑」半态；
  旧会话兼容不受影响（cancelled 为新增终态枚举值，旧行不受染）。
- **编辑重发**：用户气泡「编辑重发」入口（role=user + kind=message + 非 pending + 会话可写）→
  原地 textarea 编辑 → `POST /api/chat/sessions/:id/messages/:messageId/edit {content}` → 原址覆盖
  （content + `edited_at` 标记）+ status 重置 pending + 新回合派发（chat_assign 带 resume）；
  在跑回合不可编辑（409 `turn_in_progress`——先中断再编辑）。
- **上下文语义**：多轮上下文由 CLI session resume 承载（chat-runner 回传 session_id、hub 保存、
  下轮 chat_assign 带 resume）——起新回合不丢上下文；中断回合的旧消息与不完整内容留在会话与
  时间线（cancelled agent 行页面折叠标记、可展开），Agent 感知措辞变更（可接受）；不废弃会话重建。

## 2. Web 接入
- 登录→JWT（localStorage v1 取舍）；REST Bearer；WS 一次性 ticket（POST /api/ws/ticket→
  30s 单次原子→wss://…/api/ws?ticket=；nginx 日志脱敏；timingSafeEqual）
- **用户 WS 吊销：Hub 维护 user_id→连接映射；token_version 变更（登出/改密/禁用）主动关闭
  全部连接(4401)；另设 WS 最大寿命（24h）强制重取 ticket**
- 推送 8 事件名统一（shared；P1 起 +chat.event 聊天实时下行）；断线重连退避 1s→30s+REST 校准+after_seq 补传
- 订阅模型：推送该用户全部实时事件，前端过滤

## 3. 微信小程序预留契约（Phase 5）
wx.login→code→POST /api/auth/wechat→code2session（env）→openid 查绑定：已绑定→JWT；
未绑定→409{need_bind, bind_ticket(5min 单次)}；**bind 须有效 JWT（v1 不开密码+邮箱验证码途径）**
（防接管；openid 永不客户端传入）。WS=ticket 模式；后台断 socket→onShow REST 校准+详情页 30s
轮询兜底。域名 wss+HTTPS+ICP 备案+小程序后台白名单。

## 4. 端到端时序（S2 主流程）
```
Web→Hub: POST /api/tasks → pending
Hub→Agent: assign{…}(WS 主路径: **前情上下文已烘进 prompt**; 轮询降级: Agent 拉 /context)
Agent: 白名单校验→洁净检查(脏→auto-stash 留痕)→git 快照→query(cwd,mode,sandbox,min-env,budget)
Agent→Hub: started{task_id,session_id} → assigned→running
Agent→Hub: event_batch(流式预警仅 UI; 完整消息落进度流, 两层去重)
Agent: 最终输出层解析——含 ASK→question+options→waiting_confirm（**不发 complete**）;
        含 SPLIT→followups(先于 complete, 重试 3)→FILE→上传(sha256 去重)→complete
Web: 点选选项→answer→waiting_confirm→running→Agent 下轮优先恢复（带最新线程重跑）
Agent: 自动提交推送(排除 .taskrelay/)→complete{session_id,result,cost,modelUsage,diff,commits}
Hub: running→done+终止守卫; 线程记提交号/推送结果; Web 见 diff/附件/时间线
Web: 「下达接续」→POST tasks{followup_of}→新任务注入前情→闭环
```

## 5. 失败模式速查
| 故障 | 检测方 | 行为 |
|------|--------|------|
| token 错/吊销 | Hub 握手/60s 重查 | 401/403；停重连+日志 |
| 同 token 双连接 | Hub | 旧连接先处理在途帧再 4410；败者优雅退出 |
| 半开连接 | Agent pong×3 | 判死→缓冲+退避 |
| 网络断（执行中） | 双方 | 续跑+缓冲（含终态）；90s offline/grace 120s→interrupted；重连全分支对账 |
| Agent 崩溃重启 | 对账僵尸分支 | Hub running+在线+未申报→interrupted 供重派 |
| Hub 重启 | 重连 | 对账+REST 校准 |
| **assign 帧丢失（Hub 重启落派发窗口）** | 对账+周期扫描僵尸分支 | assigned 超宽限(120s)未 started→限次回队重派（≤2）；限尽→failed 浮出（bugreport-assigned-zombie-stuck 根治） |
| workdir 越界/兄弟目录 | Agent | 拒执行 fail{workdir_not_allowed}（段感知+realpath） |
| **workdir 脏（上次 abort 残留）** | Agent 洁净检查 | auto-stash+线程留痕继续；stash 冲突→fail{workdir_dirty} |
| resume_target_not_found | Agent | 不重试→上报→Hub 新开 session 重派 |
| 取消在途竞态 | Hub 终止守卫 | 先到先赢；**Hub 受理取消即置 cancelled**；已终止任务迟到 complete/fail→Hub 回 reconcile_reject(terminal_state) 帧后丢弃；Agent 回 ignored 帧留痕 |
| 提交阶段取消 | Agent | best-effort（提交可能已落）+线程留痕 |
| **completed_pending 未 flush 被重派** | 对账排除清单 | 禁止派发至 flush_done；flush 归属复查 |
| 产物上传失败/超限 | Agent/Hub | 重试 3 次退避；配额/20MB/魔数拒绝；断线回失败回执 |
| 超时/预算熔断 | Agent | abort→failed(timeout/budget)；**不触发 auto-commit**+残留清单留痕 |
| 标记丢失/假阳 | 三层捕获 | 流式仅预警；最终层确认；存档补扫兜底；(task_id,sha256) 去重 |
| WS 不可用 | 退避耗尽 N=5 | 自动降级轮询（含 reconcile 申报）；恢复自动回切 |

## 6. shared 协议 schema 交付清单（Phase 0）
- **迁移主表**（architecture §3 全枚举）+终止态守卫常量+单测
- WS 帧穷举：下行 hello_ok/assign(chat_id? 伴随会话寻址)/chat_assign(images? 图片元数据≤3，不内联 base64)/
  chat_cancel(T-137 {chat_id,message_id} 中断聊天回合——web 中断按钮经 REST 校验后下发，agent 终止当前回合
  CLI 子进程；旧 agent 安全忽略，hub 以 caps chat_cancel 前置拒绝防半态)/cancel(rollback?)/answer/task_inject(T-δ
  {task_id,message_id,content} 执行中指令注入——hello 重连对账重发，agent 按 message_id 幂等去重)/pong/reconcile_reject/upgrade/
  cache_clear(T-113 {type} 清除附件缓存——agent 删 attach-cache 目录回 cache_cleared ack；旧 agent 安全忽略，hub 以 caps cache_clear 前置拒绝)；
  上行 hello(caps?)/started/event_batch/complete/fail/question/cancelled_ack/ignored/ping/agent_ready/flush_done/reconcile/chat_reply/chat_fail/chat_progress(T-γ 任务进度)/
  chat_tool_activity(T-102 §1.11 对话线程回合内工具活动快照——Hub 合成 chat.event 行转发，不落库)/
  chat_cancelled(T-137 {chat_id,message_id,session_id?,partial_result?} 回合中断回执——partial=中断时已收集
  不完整回复原文（hub 落 cancelled agent 行保留标记）；session_id 回写保持 resume 接续性)/
  task_inject_ack(T-δ 注入状态回执 queued/injected/dropped)/task_live_diff(T-79 乙 §1.10 执行中实时 diff)/
  upgrade_accepted/upgrade_deferred/upgrade_done/upgrade_failed/cache_cleared(T-113 {ok,freed_bytes?,error?} 清除回执)；
  关闭码 4401/4403/4409/4410/4429（聊天/升级通道无独立关闭码：聊天断线由 Hub 懒过期兜底 §1.8，
  升级断线由 outbox 补传 + hello 对账兜底 §1.9）
- 轮询降级 DTO（12 端点含 reconcile/state/context）
- 用户推送 union（9 事件名：task.created/task.status/task.message/task.event/task.artifact/
  agent.status/schedule.fired + P1 新增 chat.event{session_id,message}——聊天 reply/failed/summary
  均以落库消息行为载荷 + T-79 乙新增 task.live_diff{task_id,files,truncated,updated_at}——执行中实时
  diff 最新态下行（T-98 帧瘦身：files=清单元数据 LiveDiffFile[]，diff 全文仅
  GET /api/tasks/:publicId/diff 按需返回），仅 Hub→Web。chat.event 载荷含 T-102 回合内合成行
  （kind='tool_activity'、id=-(回合 message_id) 负数、tool 列——不落库，REST 不含该 kind）
  与 T-126 已读合成行（kind='session_read'、id=-(会话 id) 负数、role=system——已读上报成功后
  推账号所有者全部在线连接，各端实时清零未读徽标跨端无滞后；不落库，REST 不含该 kind））
- 标记行解析 parseMarkers(text)→{ask?,options[],files[],splits[]}（三层共用+去重键+顺序保证）
- fail 原因枚举：workdir_not_allowed/workdir_dirty/timeout/idle_timeout（T-102 §1.11 活性熔断——
  与 timeout 墙钟兜底语义分离）/budget_exceeded/resume_not_found/split_failed/executor_error/internal_error（与 shared FAIL_REASONS 一致）
- Agent 配置超时键（T-102 §1.2/§1.11）：task_timeout_s=墙钟兜底（缺省 21600=6h）、
  idle_timeout_s=活性熔断阈值（缺省 600s）——双轨细节见 §1.11
- API DTO：CreateTask(来源任务/timeout/priority/auto_commit_push/max_budget_usd)、Followup、
  Message(options)、Artifact(title/kind/sha256)、Schedule(timezone)、WechatBind(bind_ticket)
- 全部 zod .strict()+长度上限；**architecture §4.2 帧概览非穷举，穷举以本清单为准**
- **wire↔列映射**（shared COMPLETE_FRAME_TO_TASK_COLUMNS 为单一事实源）：complete 帧 {session_id,result,cost_usd,model_usage,num_turns,diff,commits} ↔ tasks{session_id, result_summary, cost_usd, model_usage_json, num_turns, diff_snapshot, commits_json}（wire 侧 cost 字段名=cost_usd，与列同名；原写 cost 系笔误）
- **命名统一**：wire/DTO timeout_s；配置键 task_timeout_s（映射在 shared schema 注明）
- **关闭码语义**：4401=认证缺失/无效；4403=已吊销/无权；4409=协议版本不兼容；4410=被新连接取代（败者优雅退出）；4429=限速；升级后断连按握手失败原因用 4401/4403