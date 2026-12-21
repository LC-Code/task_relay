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
  "task_timeout_s": 3600, "max_budget_usd": 5.0
}
```
非 root 强制（root 拒启动）；init 经 stdin/交互传 token；workdir 不存在=拒绝执行。

### 1.3 连接生命周期
```
Agent→Hub: WS upgrade + Authorization: Bearer tr_…  (401/403 拒升级→停重连+日志)
Agent→Hub: hello {protocol, hostname, version, project_id, allowed_workdirs,
                  max_concurrency, running_tasks:[…], completed_pending:[…]}
Hub:  校验 token_hash/协议版本(4409)/
      **单连接：同 agent_id 有活跃连接 → 先处理旧连接已收帧，再关旧连接(4410 superseded)**
      更新 agents.status/last_seen/allowed_workdirs/max_concurrency 入库（hostname 入库为 location）
Hub→Agent: hello_ok {agent_id, server_time, executor_type}
稳态: 下行 assign/chat_assign/cancel/answer/pong/reconcile_reject；
      上行 started/event_batch/complete/fail/cancelled_ack/ignored/ping/agent_ready/flush_done/reconcile/chat_reply/chat_fail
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
   Hub pending/assigned × 未申报       → 无操作（等派发/回退规则）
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
- 场景：创建任务前与 Agent 对话澄清需求（Web 新建任务对话框「聊一聊」侧栏）；独立于任务管道
  （不建任务行、不进状态机/看板/通知/执行记录），Agent 侧纯对话执行——**无标记行解析、无产物上传、
  无成果裁定、无 git 提交**（chat-runner 与 runTask 分离）
- 派发：Hub `chat_assign {chat_id, message_id, prompt, workdir, session_id?, timeout_s?}` →
  Agent 校验 workdir（不允许→chat_fail{workdir_not_allowed}）+ per-workdir 文件锁（占用→chat_fail{busy}，
  与任务互斥）→ CLI/SDK 执行（`--resume session_id` 多轮接续）→
  `chat_reply {chat_id, message_id, session_id, result, cost_usd?, num_turns?}` /
  `chat_fail {chat_id, message_id, reason(timeout/executor_error/workdir_not_allowed/busy), detail?}`
- 会话接续：Hub 存 chat_sessions.session_id（chat_reply 回传值）；常规回合 executor_error 失败→
  清空 session_id（resume 死会话自愈启发式）；「从对话生成」总结回合为独立新会话（对话转写直入
  prompt，不依赖 resume，不更新 session_id）
- Web 实时性：**USER_PUSH 钉死 7 事件名不新增推送帧** → 聊天更新走 REST 轮询
  `GET /api/chat/sessions/:id`（全量消息列表；懒过期：Hub 无定时器，读取/新发时把超宽限期
  （CHAT_EXPIRE_S=超时+60s）的 pending 回合置 failed{timeout}）
- REST 端点（用户 JWT；IDOR：非属主一律 404）：POST /api/chat/sessions（绑定项目，活跃上限
  CHAT_SESSION_CAP=20→429；超 24h 无活动的孤儿 active 会话在下次创建时自动回收关闭——防 cap 死路）·
  GET /api/chat/sessions/:id · DELETE /api/chat/sessions/:id（对话框放弃路径关闭会话，幂等 204；
  Web 端对话框卸载时尽力调用）· POST …/messages（无在线 Agent→409 no_agent_online；回合未消→
  409 turn_in_progress；会话关闭→409 session_closed；纯空白 content→400）·
  POST …/summarize（409 no_messages；产物 {"title","description"} 解析失败→请求行 failed{parse_failed}）
- 回传消解语义：回合已消解后的迟到/重复回传 → 服务层返回 stale（gateway 降为 info 日志；
  not_found 仅归属不符/会话缺失 → warn）；updated_at 统一 SQL datetime('now') 格式
- 任务联动：POST /api/tasks 带 chat_session_id（归属+同项目校验，违者 404 chat_session_not_found——
  防错误仓库上下文烘入）→ 沟通记录烘入 assign prompt【需求沟通记录】块 → 会话即关闭（closed 历史只读）

## 2. Web 接入
- 登录→JWT（localStorage v1 取舍）；REST Bearer；WS 一次性 ticket（POST /api/ws/ticket→
  30s 单次原子→wss://…/api/ws?ticket=；nginx 日志脱敏；timingSafeEqual）
- **用户 WS 吊销：Hub 维护 user_id→连接映射；token_version 变更（登出/改密/禁用）主动关闭
  全部连接(4401)；另设 WS 最大寿命（24h）强制重取 ticket**
- 推送 7 事件名统一（shared）；断线重连退避 1s→30s+REST 校准+after_seq 补传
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
- WS 帧穷举：下行 hello_ok/assign/chat_assign/cancel/answer/pong/reconcile_reject；
  上行 hello/started/event_batch/complete/fail/question/cancelled_ack/ignored/ping/agent_ready/flush_done/reconcile/chat_reply/chat_fail；
  关闭码 4401/4403/4409/4410/4429（聊天通道无独立关闭码：断线由 Hub 懒过期兜底，§1.8）
- 轮询降级 DTO（12 端点含 reconcile/state/context）
- 用户推送 union（7 事件名）
- 标记行解析 parseMarkers(text)→{ask?,options[],files[],splits[]}（三层共用+去重键+顺序保证）
- fail 原因枚举：workdir_not_allowed/workdir_dirty/timeout/budget_exceeded/resume_not_found/split_failed/executor_error/internal_error（与 shared FAIL_REASONS 一致）
- API DTO：CreateTask(来源任务/timeout/priority/auto_commit_push/max_budget_usd)、Followup、
  Message(options)、Artifact(title/kind/sha256)、Schedule(timezone)、WechatBind(bind_ticket)
- 全部 zod .strict()+长度上限；**architecture §4.2 帧概览非穷举，穷举以本清单为准**
- **wire↔列映射**（shared COMPLETE_FRAME_TO_TASK_COLUMNS 为单一事实源）：complete 帧 {session_id,result,cost_usd,model_usage,num_turns,diff,commits} ↔ tasks{session_id, result_summary, cost_usd, model_usage_json, num_turns, diff_snapshot, commits_json}（wire 侧 cost 字段名=cost_usd，与列同名；原写 cost 系笔误）
- **命名统一**：wire/DTO timeout_s；配置键 task_timeout_s（映射在 shared schema 注明）
- **关闭码语义**：4401=认证缺失/无效；4403=已吊销/无权；4409=协议版本不兼容；4410=被新连接取代（败者优雅退出）；4429=限速；升级后断连按握手失败原因用 4401/4403