# TaskRelay 任务清单 v2.2（分阶段）

> TDD：先测试后实现；阶段末全量测试+覆盖率 ≥80%+conventional commit。
> 一审/二审修复项已嵌入验收条件；带 ⚙ 为评审修复对应项。 **v2.2 补丁记录：review-findings-v2.md §六**。

## Phase 0 — 脚手架与 shared 协议包
- [x] git init、目录骨架、docs 七份
- [ ] 根 package.json（workspaces）、tsconfig、.gitignore、.env.example
- [ ] packages/shared zod 单一事实源 + 单测：
      ⚙ 迁移主表（architecture §3 v2.1 全枚举，含 waiting_confirm 四出口/interrupted→done|failed/
      pending→running/flush 落点）全迁移单测；终止态守卫常量；
      ⚙ WS 帧穷举清单（含 answer/ignored/pong/agent_ready/flush_done/reconcile/reconcile_reject）；
      ⚙ 轮询降级 12 端点 DTO；标记行 parseMarkers 单测（假阳/跨 chunk 尾缓冲/去重键/顺序保证）；
      fail 原因枚举；zod .strict()+长度上限；推送 7 事件名统一；wire↔列映射表；关闭码语义表；timeout_s/配置键映射

## Phase 1 — Hub 核心
- [x] db：better-sqlite3+migration+repository((id,user_id) 双参)+⚙ audit_logs 表 + 单测
      ⚙ 验收残留项知悉：sha256 入库统一 lowercase；messages?after 须分页（≤1000/页）；
      /context recent_messages content≤300 截断属有意设计（烘 prompt 场景）
- [ ] auth：注册→待启用→审批；role；JWT+token_version 每请求校验；logout/改密路由；
      scrypt 参数显式；限速（IP+邮箱）；统一文案 + 单测
- [ ] ⚙ 用户 WS 吊销：user_id→连接映射+token_version 变更主动关闭(4401)+WS 最大寿命 + 单测
- [ ] taskService：主表流转+started 触发+终止守卫+followup/上下文烘 prompt+重派(新建)/重排队(同任务)+cancel 回执+
      可取消集合含 waiting_confirm + **cancel 受理即置终态+迟到 complete/fail 拒绝帧(reconcile_reject) 测试** + 单测（主表全覆盖）
- [ ] ⚙ IDOR 总规则：body/查询引用实体 ID（followup_of/parent_source/project_id/agent_id…）
      归属校验 404 + 跨用户负向测试组（含 body 引用）
- [x] WS Gateway：用户推送（ticket 原子+脱敏）+ Agent 接入
      （单连接 superseded：先处理旧连接在途帧再关+4410；⚙ 对账全分支判定表（含未申报僵尸分支/
      completed_pending 排除/待终态确认/归属复查）；agent_ready/flush_done 握手后派发；
      有序补传 ≤50 帧+gap+分帧；看门狗 90s/grace 120s 自判 offline；pong×3 判死（Agent 侧）；
      握手限速桶；Origin/maxPayload/消息限速 + 单测
- [x] artifactService：配额/20MB/归属/realpath 限 workdir/魔数 vs kind 校验/服务端 mime/
      (task_id,sha256) UNIQUE 去重/attachment 白名单+nosniff/RFC5987/storage_path 服务端生成 +
      单测（../、符号链接、魔数不符、跨用户）
- [x] scheduler：cron-parser ticker+时区+⚙ DST 语义（不存在顺延同日有效时刻/歧义取首次，每日一次）+⚙ 幂等护栏（last_run_at 窗口）+
      调度/活跃任务上限+cron 最小间隔 + 单测（含 DST 切换日）
- [ ] ⚙ 资源上限：重组 ≤5MB/每任务事件上限/task_events 保留策略（终态 N 天压缩）/
      event_batch 单事务批量写+写队列化 + 单测
- [x] REST 全量路由+集成测试（fastify.inject；跨用户 404 组；agent 端点独立限速桶；
      admin 中间件+users/* 负向测试；生产 error envelope 不回显堆栈/SQL）
- [ ] wechat 桩（code2session 形状+bind_ticket 单次+bind 认证契约）+ 单测

## Phase 2 — Agent 守护进程
- [x] config 加载+校验：段感知白名单（兄弟目录/穿越单测）/非 root 强制/0600/
      permission_mode 三选一展开（bypass→allowDangerouslySkipPermissions+prompts none）+ 单测
- [ ] ⚙ SDK sandbox 主护栏：settings 下发 enabled/failIfUnavailable/filesystem.denyRead +
      **实测门禁：linux-x64/WSL2 依赖可用性、preset 与 ENV_SCRUB 互斥 caveat、mask 代理注入** + 单测
- [ ] ⚙ 最小 env：runner 显式最小白名单构造（不盲目 spread）+ 单测（env 内容断言）
- [x] WS 客户端：重连退避+pong×3 判死+缓冲（含终态）+有序补传+⚙ 4410 败者优雅退出+
      pidfile 实例锁+per-workdir 文件锁 + 单测（mock ws 全场景+停重连语义）
- [x] runner SDK 封装：started 即报 session_id/abortController 定态（abort 后无 result）/
      ⚙ abort 不触发 auto-commit+残留清单/maxBudgetUsd/maxTurns/显式 pathToClaudeCodeExecutable/
      partial 两层去重/resume 同 workdir+target_not_found 兜底/⚙ timeout 自 started 起算+
      waiting_confirm 暂停 + 单测（mock SDK）
- [ ] ⚙ workdir 洁净检查：git status 非空→auto-stash+线程留痕；stash 冲突→fail{workdir_dirty}；
      快照裁定排除 .taskrelay/ + 单测（abort 残留不污染下一任务）
- [x] marker 三层捕获：流式仅预警（行首完整行+尾缓冲）/最终层确认/存档补扫 +
      ⚙ SPLIT 先于 complete（重试 3，全失败 split_failed 警告）+ FILE (task_id,sha256) 去重 +
      ⚙ watch settle 检测+跳过标记路径 + ⚙ #401 FileChanged 实测门禁（不通过降级目录轮询）+ 单测
- [x] queue：Hub 派发制（排除 running_tasks+completed_pending，agent_ready 触发）+per-workdir 互斥 +
      ⚙ max_concurrency 单一事实源（hello 上报入库）+ 单测
- [x] 自动 commit&push：快照裁定（含 untracked）/重试/非快进合并/冲突留痕/开关写 prompt + 单测
- [ ] uploader：配额/归属/断线失败回执/diff_snapshot/commits 上报 + 单测
- [ ] browser_tools 配置+Playwright MCP 注入（mcpServers+allowedTools）+安装脚本检测提示 + 单测
- [ ] ⚙ 轮询降级：reconcile 申报端点客户端/scheme 强校验（非 loopback 拒 ws://）/
      模式切换状态机（N=5 降级/恢复回切/切换期行为）/state 探针取消 + 单测
- [x] agent-install.sh：非 root 用户/⚙ npm ci+lockfile（~400MB 禁 --omit=optional）/
      认证 onboarding/stdin 传 token/systemd//mnt/c 检测警告/冒烟 + systemd 单元模板
- [ ] ⚙ transcripts 保留策略（终态 N 天清理，避开近期 resume 会话）+磁盘水位告警

## Phase 3 — Web UI
- [ ] Vite+React 脚手架、API client、WS hook（ticket+断线校准+after_seq）、auth 存储
- [ ] 登录/注册（待启用提示）；管理员用户管理页（approve/reject/role/status/reset）
- [ ] 看板：项目列×状态泳道+卡片（接续链/自动提交/耗时/消息数）
- [ ] 看板便签治理：终止态归档按钮 + 待认领编辑（PATCH /api/tasks/:id，已上线待部署）；
      ⚙ 编辑/归档无 WS 推送帧（task.updated 缺失）→ 他端看板陈旧至重连校准，需先改 shared 协议再补
- [ ] 任务列表：过滤+归档+星标+批量归档
- [ ] 任务详情：任务链/线程（选项按钮）/进度流/时间线/附件画廊/diff+commits/下达接续/取消/
      参考图上传/⚙ 离线 Agent 排队提示（"已排队，等待 Agent 上线"）
- [ ] Agent 管理（一次性 Key+reset+接入提示词+在线状态）、项目管理、调度管理（时区选择）
- [ ] ⚙ 渲染安全：Agent 可控内容 sanitizer/禁 HTML passthrough/禁 dangerouslySetInnerHTML 直插 +
      组件测试"恶意标记/脚本渲染不执行"；隔离负向（404 处理）

## Phase 4 — 部署与端到端验收
- [ ] Dockerfile+compose（卷 0700）+nginx 模板（WSS/?ticket= 脱敏/body/超时/trustedProxy）
- [x] ⚙ WSL2 Docker 联调（deploy/smoke.mjs 19 检查点容器化全绿；真机 Agent SDK 冒烟待 ANTHROPIC_API_KEY 凭据，列 M2 尾项）：Hub 容器（127.0.0.1）+本机 Agent→S1/S2/S3 全流程：下发→实时进度→
      ASK 选项答复→done（diff 含新文件+commit 推送）→FILE 产物缩略图→接续注入→cron 定时单；
      多用户 A/B 隔离负向；⚙ 脏 workdir 用例（abort 后下一任务 auto-stash 留痕）；
      ⚙ 禁用用户后其 WS 60s 内关闭
- [ ] ⚙ 备份 runbook：WAL checkpoint 后文件级备份 SQLite+data/ 卷+恢复步骤（README）
- [x] README：快速开始/威胁模型（bypass 爆炸半径/sandbox/deny 降格/最小 env/资产清单/
      /mnt/c/网络出口）/信任模型（自更新未签名列 Phase 5）/轮询降级说明/小程序域名要求
- [ ] 覆盖率 ≥80%；全量测试绿

## Phase 5（未来）
- [ ] 微信小程序客户端；对话页 kind=chat；工作报告 kind=report
- [ ] Agent 签名自更新；canUseTool 远程审批流；HTML 产物子域 iframe 预览；
      HttpOnly Cookie+SameSite/Secure+CSRF；Postgres/S3；多租户

## Agent 升级通道与取消回滚（设计定稿 2026-12-22，详见 docs/agent-upgrade.md）
- [x] 一期 — 版本可见性 + 手动升级（2026-12-22 落地，T-49）：版本构建注入（x.y.z+SHA，弃硬编码 0.1.0；
      BUILD_SHA → dist/version.json）+ tarball/镜像 VERSION（hub 基线 = 下发 tarball 的 VERSION）+
      AgentsPage 版本列与状态徽章（一期点亮：最新/落后待升级/需手动升级；其余状态二期接入）+
      幂等安装器 --upgrade（保留 confDir/原子 dist 换/dist.old/lockfile 检测/三平台重启；核心 = packages/agent/src/upgrade.ts 二期推送复用）+
      手动升级指令 UI（复用 install-config 取回流程）+ 发布 runbook「agent 代码变更必 bump 版本」纪律
      （deploy/release-check.mjs 脚本自检警告，agent 包版本 0.1.0 → 0.2.0）
- [x] 二期 — 回滚核心模块 + 看板取消并回滚 + 推送升级闭环（2026-12-22 落地，T-49）：
      回滚核心 `packages/agent/src/rollback.ts`（基线树恢复：临时索引 read-tree+checkout-index+基线外新文件删除、
      .taskrelay/ 排除；执行期间提交：已推送→revert 后 push 绝不改写历史 / 仅本地→reset --hard 基线；
      回滚锚点 = captureBaselineCommit 基线提交随 active-tasks.json 持久化；结果写任务线程事件 status{phase,text}
      seq 高水位避让 + 审计）；看板便签「取消」动作 + 详情页「取消并回滚」独立入口（tp- 契约：主按钮钉死即时
      普通取消）→ CancelTaskDialog 复选框（仅 running/waiting_confirm；agent 无 caps 隐藏并提示版本过旧）；
      cancel 帧 rollback 标志（shared 先行 CancelTaskRequestSchema，hub caps 守卫 409 rollback_unsupported）；
      hello caps + upgrade/upgrade_accepted/upgrade_deferred/upgrade_done/upgrade_failed 五帧（§6 穷举同步、
      tp- conform 绿）+ hello 检出落后自动推送（decideHelloUpgrade：进行中不重推/latest 清状态/校验和缺失不推送）
      + agents.upgrade_state(_json)/caps_json 列 + 派发排除（UPGRADE_INFLIGHT_STATES）+ drain 门禁
      （agent 停领 assign→ignored/chat busy/answer→interrupted；pending-upgrade.json 原子持久化+启动重载幂等守卫；
      upgrade_* 帧断线 outbox 补传）+ 强制升级（POST /api/agents/:id/force-upgrade：取消 running/waiting_confirm +
      upgrade{force:true} → 中断 executor → 回滚 → 回滚失败中止升级 upgrade_failed{rollback}）+ 安全
      （tarball sha256 强校验 + 审计 agent_upgrade_push/agent_upgrade_force/task_cancel_rollback）；
      AgentsPage 推送状态徽章（已下发/升级中/等待任务完成/升级失败，tooltip 等待清单与失败原因）+ 强制升级确认框
      （受影响任务清单）+ 升级进行中 5s 轮询（USER_PUSH 钉死 7 帧不新增）；agent 包 0.2.0 → 0.3.0
- [ ] 三期 — 打磨：新 dist 崩溃循环自回滚 + 升级历史 UI + 自动推送开关 + rollback_preview 变更预览 +
      终止态任务回滚（开放问题）
- [x] 推送升级 deps 阶段修复（T-96，2026-12-26）：受限 PATH（systemd --user 不含 nvm bin）下裸
      `spawnSync('npm')` ENOENT 同秒零输出失败（帧只剩 "npm ci failed"，此前成功全靠「lock 无变
      跳过」蒙混）→ upgrade.ts npm 定位链（node 同目录兄弟 npm/npm.cmd 优先，回落 PATH，Windows
      shell 引号包裹）+ stdio inherit→pipe 失败采集 spawn 错误/stdout/stderr 合并尾部 ≤2KB 拼入
      `upgrade_failed.error`（hub TEXT_MAX=64KB 充裕，UI tooltip 可见真实报错）+ deps 标记幂等
      （npm ci 成功写 node_modules/.taskrelay-deps-lock = lock sha256；免装判定改「lock 哈希 ==
      标记哈希」，失败重试 lock 已同步但标记缺失/不匹配必重装，旧树无标记一次性补装）；
      agent 包 0.3.10 → 0.3.12（0.3.11 已被 raisethink 实例占用，跳号防歧义）；帧结构不变
      （shared/hub/web 零改动）；存量卡住的 Task_Relay agent 发版后重推升级即收敛
- [x] 推送升级 deps 阶段根治（2026-12-26）：本机 0.3.11→0.3.12 force 升级换包成功但 deps 阶段
      ENOENT（旧代码 bug），重试走内存同一份旧代码无法自愈（鸡生蛋自锁，人工 npm ci + 重启解除）→
      三管齐下：① tarball 清单裁剪（`deploy/trim-agent-lockfile.mjs` 镜像构建期运行：agent+shared
      闭包 lockfile 496→118 条目 + root 仅两 workspace + 剥 devDeps——npm ci sync 检查结构性、三者
      缺一不可，npm 11.17 实测含负向对照；deps 阶段默认跳过，首升裁剪版跑一次 ci 后收敛）
      ② installDeps 三级阶梯（主命令→裸 ci→`--ignore-scripts` 降级；安全论证=闭包零 lifecycle
      脚本/原生模块 hub 专属，降级树模块图导入实测通过）③ resumeOnStartup 守卫细化（同版须标记
      一致才清盘，deps 失败重启后以盘上新代码重跑——重试收敛，任何一次重启即解自锁）；
      agent 包 0.3.13 → 0.3.14；帧结构不变（shared/hub/web 零改动）；E2E 实测：旧树首升（真实
      npm ci 4s 闭包落位）→ 稳态跳过 deps → 运行时导入全链路通过；allinone 镜像构建验证 tarball 裁剪
- [ ] 实操验收：Agent #1 经一期手动路径升级（解锁需求沟通聊天）；二期看板取消回滚实测在跑任务
      （工作区干净恢复 + 已推送提交 revert）；带 agent 改动的发版 → 在线 agent 自动升级重连上报

## 聊天功能优化四期（2026-12-22 需求沟通定稿）
- [x] P1 — 聊天实时推送 + 共享 Markdown 组件（2026-12-23 落地）：用户推送第 8 帧
      `chat.event{session_id,message=落库消息行}`（协议基线修订 7→8 经需求方批准；tp conform /
      doc-alignment 基线同步修订）；hub chat_reply/chat_fail 落库后推会话属主（归属校验在服务层）；
      web 面板按消息 id 去重合并 + 帧到达即时 REST 校准（summary 终态判定依赖 session.summary），
      轮询保留作断线重连兜底；共享 Markdown 组件 `components/Markdown.tsx`（react-markdown：
      raw HTML 丢弃 / 链接仅 http(s)+target=_blank rel=noopener / 图片不渲染属 P2）接入
      AgentChatPanel（Agent 回复）与任务详情 result_summary；过第三方 XSS 审计；
      agent 包 0.3.2 → 0.3.3（shared 变更 bump 纪律）
- [x] P2 — 聊天传图（2026-12-24 T-59 落地，commit d8becb3）：用户传图讨论 + SVG 线框回复 +
      建任务完整转存；Markdown.tsx 支持 ```svg 围栏 → data-URI `<img>`（DOM 零 svg 节点）
- [ ] P3 — 历史会话：会话列表接口 + 入口页，已关闭会话可回看/续聊（hub + web）
- [ ] P4 — 多 Agent 指派：项目多在线 Agent 时手动指派（hub + web，帧不改）

## 任务详情页阅读体验重构（2026-12-24 定稿，docs/design-task-detail-revamp.md；T-60 交付闭环 T-58）
- [x] 页头信息带（状态/优先级/项目/Agent 映射回退 id/创建→完成耗时/接续自 T-xx 链接）+
      TaskChain 横向 pill 谱系带（代数分列、分叉列内堆叠、超长横滚、当前高亮不可点）+
      ≥1440px 双栏（主栏=描述(MD)→对话流→成果区；右栏 340px sticky=里程碑时间线+信息卡+产物画廊；
      1000~1439 单栏 1080；<1000 既有降级）+ 对话流 Markdown 铺开（ProgressBubble text 组与
      agent MessageBubble 接共享 Markdown（.msg-md 紧凑作用域）；user/system 保持纯文本；agent 气泡
      78%→92%；对话区撤 52vh 内滚限制）+ 里程碑时间线（创建→认领→确认问答(选项回显)→开始执行→
      终态；status 消息降为次级小字；task 参数缺省退化纯消息时间线保 tp 审计）+ 效果图消息化
      （image 条目 author 维度：参考图=user 气泡、效果图=agent 气泡按 created_at 落执行末期，
      灯箱复用 ImageLightbox；独立效果图 gallery 移除）+ 信息卡 TaskInfoCard（费用/tokens 汇总/
      轮次/session/自动提交）；仅 packages/web，tp 审计与全量测试绿，覆盖率 91/82/91/93

## 会话中心：聊一聊历史找回与续聊 + 消息重复修复（2026-12-24；T-63 交付）
- [x] 会话页（`#/chats` + 侧栏「会话」菜单）：按项目浏览全部会话（项目名/状态徽标/预览/消息数/
      时间；10s 轻轮询）；active 复用 AgentChatPanel 续聊（父层 status 下降沿即时只读）、closed 只读；
      操作行 active=「结束会话」（DELETE）/ closed=「转为任务」（NewTaskDialog `initialChatSession`
      注入：会话绑定 + 面板展开 + 项目锁定）
- [x] hub：GET /api/chat/sessions 列表（`project_id`/`status` 过滤、preview 80 字单行截断 +
      message_count 聚合、active 优先 + updated_at 倒序 ≤100）；24h 懒回收扩展到列表读取路径；
      summarize 对 closed 放行（chatTurnGuard allowClosed——只读指不可续聊，不挡总结转任务）
- [x] NewTaskDialog：卸载不再 DELETE 会话（误触关闭可找回）；点「聊一聊」恢复同项目 active 会话
      （列表取首条 → GET 详情）而非新建；「新开沟通」显式入口保留（旧会话留 active）
- [x] 消息重复 bug 修复（任务详情页每次发送显示两条、刷新变一条）：根因 = hub 落库即推 WS
      task.message 帧（常先于 REST 响应到达）+ REST 分支裸 append 无去重；修复 = WS 帧与 REST 返回
      统一走 mergeMessage（按 id 去重 + 排序）；回归测试覆盖正反两种到达时序
- [x] shared：ChatSessionListItemSchema/ChatSessionsResponseSchema + CHAT_SESSION_PREVIEW_MAX/
      CHAT_SESSION_LIST_LIMIT 常量；全 workspace 测试绿（hub 481/web 576），覆盖率 hub 96/89/96/94、
      web 93/82/91/91；一次性 hub+playwright 截图验收 5 张

## 任务详情页全对话化（2026-12-24，design-task-detail-revamp.md §8；T-62 交付）
- [x] 主体收敛为单一对话流：首条任务消息（用户气泡 = description 原文纯文本保留换行 + 参考图作
      气泡附图；超 10 行折叠「展开全文/收起」）→ 执行过程（事件/进度/消息/效果图）→ 末条结果消息
      （Agent 收尾 = result_summary Markdown 沿用 300 字折叠 + 失败 error 红色错误块 +
      DiffCommitsPanel 收进消息内「变更与提交」折叠卡）；移除原「任务内容」「成果」独立区块与顶部
      错误横幅；页头信息带/谱系带/右栏不动；仅 packages/web，全量测试绿（566 用例），覆盖率 91/83/92/93

## 移动端聊一聊直达全屏会话（2026-12-24；桌面零改动）
- [x] 根因：NewTaskDialog 沟通面板走 Modal aside，窄屏（≤1000px 断点）纵排垫在长表单下方——
      移动端点「聊一聊」后界面几乎无变化，无法进入会话讨论
- [x] 路由新增 `#/chats/:id`（router.ts chats 路由带 sessionId 参数，数字形状校验）→ ChatsPage
      `sessionId` prop 路由注入：移动端自动进全屏详情、桌面左列选中；列表点击/‹/面板 ✕ 双向同步
      写 URL（openSession/closeSession 同写本地态与 hash，返回键与分享链接一致可达）
- [x] NewTaskDialog 移动端分支（useIsMobile）：「聊一聊」沿用恢复 active/新建会话逻辑拿到会话后
      跳 `#/chats/:id` 并关闭对话框（已绑定时按钮显「继续沟通」同跳；chatStarting 防双击重复建会话）；
      移动端不渲染内嵌 aside 与「从对话生成/新开沟通」行（新开 = 会话页结束后回来再发起）
- [x] 转为任务移动端闭环：initialChatSession 注入 → 挂载自动总结回填（已有 summary 直接回填）；
      总结终态判定抽取为共享纯函数 `chatSummary.ts`（detectChatSummarySettlement，AgentChatPanel
      与移动端对话框轮询单一事实源）+ 对话框自身轮询承接（桌面仍由内嵌面板轮询，零改动）
- [x] 空列表 + 选中并存门控修正（`visible.length === 0 && !selected`）：跳转/深链后会话列表未载
      或项目过滤不一致时详情仍可渲染
- [x] 仅 packages/web；全量测试绿（616 用例），覆盖率 92/83/92/94；一次性 hub+playwright 移动端
      （390×844）+ 桌面（1440×900）截图验收 7 张（对话关闭跳转/全屏会话/返回列表/回填锁定/提交后
      会话关闭/桌面列表选中/桌面 aside 完好）

## 会话中心新建会话 + 聊天图片 Ctrl+V 粘贴（2026-12-24；T-65 交付）
- [x] 会话页页头新增「新建会话」入口（桌面/移动端同按钮，窄屏可换行）：Modal 表单 =
      项目（Select 预选当前过滤项目，缺省首个）+ 会话主题（textarea，Enter 提交/Shift+Enter 换行，
      上限 CHAT_TEXT_MAX）；提交 = 建会话（POST /api/chat/sessions）→ 主题作为第一条用户消息发出
      （POST /:id/messages）→ 刷新列表并直接打开新会话（移动端进全屏、URL `#/chats/:id` 直达）
- [x] 首句失败幂等重试：409 no_agent_online 等被拒时表单保留主题 + chatErrorText 中文指引，
      createdRef 记住已建会话——重试只补发消息不重复建会话；换项目/关闭表单/成功后清空
      （遗留 active 会话可在列表找回，同 T-63 生命周期语义）；空主题/无项目客户端校验不发请求
- [x] AgentChatPanel 输入框支持 Ctrl+V 粘贴截图：clipboardData.items 图片文件 → 拦截默认粘贴
      （防占位文本入框）走统一 pickImages 上传管线（类型/≤5MB/≤3 张校验同源，随消息 image_ids 发送）；
      纯文本粘贴放行默认行为；选图按钮 title 与空态/字段提示同步「可粘贴」文案
- [x] 仅 packages/web；全量测试绿（624 用例），覆盖率 94/83/92/94；一次性 hub（8091）+ 静态代理
      （8090）+ 假 agent（WS 反连 hello/chat_reply）+ playwright 截图验收 8 张：桌面列表/表单/
      创建后会话（主题首句→Agent 回复）/粘贴入队/带图发送（气泡缩略图+看图回复）、移动端列表/
      表单/全屏会话

## 灯箱滚轮翻页回归修复 + 全灯箱缩放（2026-12-25）
- [x] 根因：T-62 全对话化把任务截图从 ArtifactsGallery（有滚轮翻页）挪进对话流 ImageLightbox
      （精简版无滚轮无缩放）→「滚轮翻页能力消失」；缩放则两个灯箱都从未有过
- [x] 新增共享钩子 `web/src/hooks/useLightboxView.ts`：视图变换（scale/translate，锚定缩放公式）+
      pointer 手势（单指平移/双指捏合/scale=1 单指横滑翻页 + 手势后 click 抑制）+ 滚轮钩子
      （普通滚轮累计阈值翻页，ctrl/cmd+滚轮光标锚定缩放，原生 non-passive 监听防穿透）
- [x] ImageLightbox/ArtifactsGallery 双灯箱接入：＋/－/比例按钮（点比例复位）+ 双击 250% +
      键盘 +/−/0 + 切图/关灯箱缩放复位；画廊滑动过渡与缩放互斥（放大即清 enter 态，防 animation
      fill 覆盖内联 transform）
- [x] 真浏览器两连修（jsdom 测不出的）：① pointer capture 会把 click/dblclick 重定向到捕获根节点
      → 控件点击全变「点遮罩」关闭——控件不进手势不捕获 + 关闭判定改 elementFromPoint 命中测试
      （jsdom 无实现回落 e.target）；② 放大图片（transform 层叠上下文）盖住底栏控件 → bar/箭头
      z-index:2 保持可点
- [x] 仅 packages/web；635 用例全绿，覆盖率 92/83/92/94；一次性 hub+playwright 真浏览器验收 9 张
      （滚轮翻页 2/4、横向滚轮翻页、ctrl+滚轮 173%、拖拽平移、键盘复位、双击 250%、放大态点图
      不关闭、画廊缩放+按钮不误关）

## 聊一聊草稿态：首条消息才建会话 + 移除 24h 懒回收（2026-12-25；T-α 交付）
- [x] 背景两大问题：① 旧会话与新任务语境无关却被带入（提交时旧对话烘入并消耗）；② 点开即建库
      产生孤儿空会话且是误恢复源头。定稿：点「聊一聊」只开空白草稿面板不建库；对话框不再恢复
      同项目 active 会话（恢复/续聊仅由 #/chats 会话中心承担）；移除服务端 24h 懒回收
      （空会话不再产生，CHAT_SESSION_CAP=20 保留兜底）
- [x] shared：CreateChatSessionRequestSchema 扩展可选 `first_message{content,image_ids?}`（≤3 张
      沿用 ChatMessagePostSchema 同形校验）
- [x] hub：POST /api/chat/sessions 携首条消息时原子完成建会话+落首条 pending+派发 chat_assign
      （项目/followup/cap/图片引用全部前置校验通过才单事务落库——任一步失败零落库；无在线
      Agent→409 不建；空文本无图→400 纯图合法；不带 first_message 旧调用兼容）；服务层新增
      createChatSessionWithFirstMessageForUser + chatSessionCreateGuards 抽取共用；删除
      reclaimStaleChatSessions 及创建/列表读取两处调用
- [x] web：NewTaskDialog toggleChat 纯开合面板（不查/不建/不恢复）；草稿态首次发送调原子接口、
      失败重试幂等（发送前快照项目 active 会话 id 集，失败重查新增者即本次所建→绑定复用不重复建）；
      首条发出前项目可切换/发出后锁定；移除「新开沟通」按钮与恢复逻辑；同项目有 active 会话时
      面板顶部轻提示「去会话中心继续 ›」（AgentChatPanel 支持 session=null 草稿态 + onFirstSend/
      draftProjectId/hasExistingActive，key=draft→会话id 重挂载过渡）；移动端聊一聊跳
      `#/chats?new=<项目>`（router 查询串仅 chats 路由认 + ChatsPage 打开新建表单预选项目）
- [x] 文案与文档：ChatsPage page-desc 删 24h 句、chat_session_cap 错误文案改指会话中心结束；
      CLAUDE.md T-63 段与 docs/client-connection.md §1.8 生命周期/端点描述同步
- [x] 全仓 1725 用例绿（shared 364/hub 505/agent 194/web 662），覆盖率 hub 94/89、web 92/84、
      shared 96/85 达标；tp- 第三方测试零改动；一次性 hub(8091)+静态代理+假 agent(WS hello/
      chat_reply)+playwright 真浏览器验收 6 张（草稿态未选项目/轻提示/首条消息绑定+回复、会话页、
      移动端跳新建表单预选、移动端全屏会话）

## 会话全生命周期伴随频道（T-β）：建任务转化绑定 + 三态 + 取消软解绑 + 重排队恢复绑定（2026-12-25）
- [x] 背景：旧模型「建任务即关会话」沟通通道一次性消耗——任务执行期无法继续补充需求；closed
  会话「转为任务/summarize」入口反成误操作源。定稿：建任务=转化——会话保持 active 成为
  任务伴随频道（绑定期间可续聊补充需求）；会话三态：active（未绑定=永活可转化；绑定期=
  伴随频道）/ converted（绑定任务终态 done/failed 含僵尸处置 → 归档：只读+「接续任务」
  入口，closed 不复活）/ closed（人工弃置：仅未绑定 active 可关，只读无转化入口——旧
  「closed 可转任务/可 summarize」设计废除）
- [x] shared：CHAT_SESSION_STATUSES 扩 'converted'（列表查询参数同扩）+ 会话 DTO 新增绑定
  任务引用 task?: {public_id,status} | null（ChatSessionTaskRefSchema；ChatSessionSchema.task 与
  ChatSessionListItemSchema.task）+ TASK_TRANSITIONS 主表新增 cancelled→pending 复活边（重新
  排队）+ 常量注释/state-machine.test.ts 防漂移锁同步；tp 转录测试（transitions.third-party/
  doc-alignment/tp-shared-conformance/tp-terminal-guards）按「批准的协议修订→tp 转录同步」
  先例最小同步（cancelled: ['pending'] 入主表、requeue 200 期望）
- [x] hub：POST /api/tasks 转化校验四守卫——会话须 active；进行中回合→409 turn_in_progress；
  被其他非终态任务占用→409 chat_session_occupied；不存在/他人/跨项目→404 chat_session_not_found；
  绑定后会话不关闭、其他任务残留引用清 NULL（转化独占）；handleComplete/handleFail（含
  assigned 僵尸处置 failed 路径）→ convertChatSession（active→converted）；cancelTask（取消并回滚/
  强制升级取消复用同路径）→ reactivateChatSession 软解绑回 active（任务行保留 chat_session_id
  引用）；requeueTask：原会话仍 active 且未被占用→恢复绑定（伴随上下文延续），否则清引用无
  伴随重跑，重跑前重置执行结果列（result_summary/error/cost_usd/num_turns/model_usage_json/
  diff_snapshot/commits_json/session_id/started_at/finished_at 全清空，agent_id 也清）；
  DELETE /api/chat/sessions/:id 绑定守卫（非终态绑定→409 chat_session_bound；converted→409
  session_not_active；closed 幂等 204）；summarize 仅 active 放行（converted/closed→409
  session_closed，收回 T-63 放宽）；会话 DTO/列表项带 task 绑定引用（latest-by-id）
- [x] web：会话中心三态操作——active 直接「转为任务」（一步建任务；busy 回合提示稍候）、
  converted「已转化 T-xx」徽章+「接续任务」入口（followup 预填）、closed 无转化按钮、
  绑定期「结束」禁用；会话↔任务互链（会话 DTO task 引用 + 任务详情「沟通会话」入口 #/chats/:id）
- [x] docs：CLAUDE.md 数据模型速记、client-connection.md §1.8（任务联动转化四守卫/DELETE 绑定
  守卫/summarize 放行范围/列表三态过滤+task 引用/会话中心三态操作/末尾 T-β 全生命周期要点）、
  architecture.md（§3 tasks.chat_session_id 注释+chat_sessions 三态注释+cancelled→pending
  复活边行、§4.1 tasks/chat 端点补转化/重新排队/三态）、task_list.md 本条目
- [x] 收尾（超时重派）：chat-lifecycle.test.ts 被截断的 requeue interrupted 用例重建 + 补 REST
  DELETE 结束守卫/列表 converted 过滤两 describe；修 countActiveBoundTasks 占用判定漏排除
  自身——重排队 interrupted 任务时把自己计成占用者导致伴随绑定被误清（新增 excludeTaskId：
  仅 requeue 排除自身，转化/DELETE 守卫的「他任务 interrupted 仍占用」语义不变，边界用例锁定）

## 任务里程碑进度进伴随会话（T-γ）：assign 携 chat_id + chat_progress 帧 + 任务进度卡片（2026-12-25；T-75 交付）
- [x] 背景：T-α/β 后会话成为任务全生命周期伴随频道，但执行期会话侧只见起止结果、过程黑盒。
  定稿：任务线程向伴随会话回传进度——纯下行不占回合（不触发 chat_assign、不入 busy 判定）、
  不影响转化校验；与对话消息按时间交织，web 渲染为区别于气泡的「任务进度卡片」
- [x] shared：chat_progress 帧 {chat_id,task_id,content,milestone?}（不耦合 message_id）+
  CHAT_MILESTONES=[started,complete,failed,cancelled] + CHAT_PROGRESS_MAX_LEN=300/
  CHAT_PROGRESS_MAX_PER_TASK=30 + CHAT_MESSAGE_KINDS 扩 'task_progress' + ChatMessageSchema
  milestone 字段 + markers CHAT_PROGRESS: <一句话> 标记行解析（围栏跳过/截断/去重/条数上限）
- [x] hub：chat_messages 补 milestone 列（PRAGMA 迁移）；handleChatProgress 校验链（agent
  归属+绑定一致+会话 active+非终态+配额）落 kind=task_progress 行经 chat.event 下行；固定事件
  = started（runner 于 CLI 就绪即报）+ complete/failed/cancelled（hub 生命周期同点落库——
  「先落库、会话后转 converted」构造保证，收尾摘要重进会话可见；僵尸 failed 处置同覆盖）；
  assign 派发帧携 chat_id（未绑定省略）；assign prompt 绑定任务烘入【伴随会话进度】纪律块
  （CHAT_PROGRESS_DISCIPLINE_BLOCK：探索完成/方案定稿/实现完成/测试通过等节点约定）
- [x] agent：runner assign.chat_id → sendProgress（init 即报 started + 最终输出层逐条回传
  标记行里程碑，先于 complete/question 帧）；answer 接续 run 经 taskChatIds 登记携带
- [x] web：AgentChatPanel task_progress 纳入可见集合渲染窄条进度卡（里程碑徽章+一句话+伴随
  任务链接 T-80 式寻址；chat.event 实时合并）+ CHAT_MILESTONE_LABELS/PROGRESS_ICONS
- [x] 测试：chat-progress.test.ts（校验链/配额/纯下行不占 busy/固定事件时序/未绑定零行为/
  纪律块烘入/派发帧 chat_id）+ runner chat_progress 回传 describe + web 进度卡渲染/实时/
  不占 busy 用例；docs client-connection.md §1.8/§6 帧穷举 + CLAUDE.md 速记

## 执行中用户指令注入（T-δ）：判定确认 + task_inject 新帧 + 回合边界同会话注入（2026-12-25；T-76 交付）
- [x] 背景：T-α/β/γ 后会话为全生命周期伴随频道，遗留缺口=执行期用户消息只走独立聊天回合、
  无法进执行中任务线程。定稿：执行期消息先经只读判定回合出意图分类卡片 → 人工点「注入/
  忽略」确认（不自动分流）→ 确认后排至任务当前回合结束边界、经 stdin 写入任务正在执行的
  同一 CLI 会话（温和生效不打断；打断由取消并回滚承接）
- [x] shared：task_inject 帧（Hub→Agent {task_id,message_id,content}）+ task_inject_ack（Agent→
  Hub queued/injected/dropped）+ CHAT_INJECT_STATES 六态生命周期（judging/confirm/queued/
  injected/dropped/ignored）+ CHAT_INJECT_VERDICTS 意图三分类 + TASK_INJECT_PENDING_MAX=5 +
  AGENT_CAPS 扩 'inject'（旧 agent 无此 cap → hub 前置 409 inject_unsupported 防永卡 queued）+
  ChatInjectVerdictSchema/ChatMessageSchema inject_state+verdict + 确认请求 schema
- [x] hub：执行期消息路由 postChatMessageForUser（活跃绑定任务在 → inject_state=judging 判定
  回合，复用 chat_assign 通道派发独立新会话只读判定——不 resume、不回写会话 session_id）；
  chat_reply 判定分支（verdict_json 三级容差解析，失败 unclear 仍交人工）/chat_fail → dropped；
  confirmChatInject 守卫链（404 归属→invalid_state→task_not_active 竞态兜底→429 inject_cap
  频控→inject_unsupported 能力）+ 置 queued + 任务线程留痕 comment（前缀【用户注入 · 来自
  伴随会话】+ meta 寻址，task.message 实时下行）+ task_inject 派发（离线不拒——queued 为真值）；
  handleTaskInjectAck 状态只前进不后退（经 chat.event 推属主徽章收敛）；dropQueuedInjects
  终态守卫（complete/fail/cancel/僵尸 failed/强制升级取消全部覆盖）；hello 重连对账
  queuedInjectFramesForAgent 重发（断线不丢指令）
- [x] agent：inject-bridge.ts 注入桥（daemon 级按 task_id 存续跨 run：attach 冲刷/写入失败转
  持有/幂等去重按 message_id/takePendingWrites 回合边界判定/endInput 收尾）+ handleTaskInjectFrame
  帧入口（无活动任务 → ack dropped）+ buildSteerStream（sdk 后端 prompt 异步 iterable，每次
  yield 一条开新回合）+ cli-executor steer 模式（--input-format=stream-json 双向 stdin：初始
  prompt 以 NDJSON user 行写入不关 stdin、注入行写入即回合边界排队、EPIPE 容错、进程退出
  卸载桥）+ runner 注入接线（steer 进 query options、result 边界 takePendingWrites>0 → 跳过
  终态续消费、终局 endInput）+ cli.ts task_inject 帧路由/终态桥卸载/answer 接续复用桥
- [x] web：判定卡片（意图分类徽章+判定依据+建议+注入/忽略按钮，warn 左缘区别进度卡）+
  生命周期徽章行（judging/queued/injected/dropped/ignored 语义配色+说明文案）+
  confirmChatInject 客户端方法（本地先行替换+chat.event 同帧冗余）+ 卡内错误行（429/409
  人话文案）+ chatErrorText 注入错误码族 + ws 实时收敛用例
- [x] 测试：chat-inject.test.ts（路由/判定回执/守卫链/留痕/ack/终态取消/对账清单）+
  ws-integration T-δ describe（判定→确认→下发→留痕推送/断线对账重发幂等/终态守卫收敛）+
  inject-bridge.test.ts（桥即写/持有/写入失败不回执/幂等/帧路由/steer iterable 挂起唤醒与
  end 排空）+ cli-executor stream-json 双向 stdin E2E（假 CLI 逐行回声：argv/初始行/注入
  第二回合/stdin 关闭后写入 false）+ runner 注入接线（ack injected/回合边界跳过终态/无
  injector 零影响）+ web 判定卡片/注入/忽略/徽章族/错误/前向兼容用例；coverage 达标
  （agent branches 75→78.74）；docs client-connection.md §1.8 T-δ 小节/§6 帧穷举 + CLAUDE.md 速记

## 统一 Agent 回复语言：语言纪律块烘入（2026-12-26；T-97 交付）
- [x] hub 单点（T-97，协议帧/DTO 零变化、Agent/Web 零改动）：任务线程与需求对话线程的
  Agent 回复统一简体中文叙述（代码/标识符/文件路径/命令/错误信息原文保留英文，技术名词
  中英混排可接受，禁止整段英文叙述）。① task-service `LANGUAGE_DISCIPLINE_BLOCK` 置
  assign prompt 末尾统一追加（探索纪律/可视化验收块同模式；措辞避开 `CHAT_PROGRESS`
  字面 token——未绑定任务不诱导输出进度行）；② chat-service `buildChatTurnPrompt` 续轮
  （resume 路径）prepend `CHAT_LANGUAGE_REMINDER` 一行轻提醒（首轮「用简体中文」只烘
  一次、长会话淡忘问题；带图续轮=提醒→附带图片说明→用户消息）；③ T-δ 注入帧 content
  尾行附 `TASK_INJECT_LANG_REMINDER`（`buildTaskInjectFrameContent` 确认注入/断线对账
  重发两处共用同形；任务线程留痕行保持用户原文不附加；判定回合已有约束不动）。
  测试：assign prompt 含语言块且置末尾、聊天首轮/续轮两路径断言、注入帧含提醒尾行 +
  留痕行不含提醒、5 处既有精确相等断言同步更新；hub 582 全绿 coverage 94%+，全仓 799
  绿；一次性 hub E2E（真 hub 进程+WS 协议假 agent，~/taskrelay-verify/e2e-language.mjs）
  25 断言全过：任务线程/聊天首轮/续轮/注入四路径 prompt 实收验证。

## 超时双轨：活性熔断 + 墙钟兜底 + 活性可视化（2026-12-26；T-102 交付）
- [x] shared 先行：FAIL_REASONS +`idle_timeout`（与 timeout 墙钟语义分离）；agent config 新增
  `idle_timeout_s`（缺省 600s，安装器 task_timeout_s 3600→21600 同步放大）；新增上行帧
  `chat_tool_activity{chat_id,message_id,tool,summary}`；CHAT_MESSAGE_KINDS +`tool_activity`
  （chat.event 合成行专用，永不落库）；ChatMessage DTO +`tool` 列（持久化行恒 null）；常量
  WALL_CLOCK_FALLBACK_S=6h / CHAT_TOOL_ACTIVITY_MIN_INTERVAL_MS=10s / WAITING_REMIND_DEFAULT_S=24h /
  WAITING_REMIND_MARKER（【等待确认提醒】前缀，每轮去重识别用）；第三方对齐测试随协议演进同步
  （T-79 乙先例）。
- [x] agent 双轨（runner/chat-runner 同构）：for-await 循环任一入站 SDK 消息（文本/tool_use/
  tool_result/stream_event）刷新 lastInboundAt——持续静默超 idle_timeout_s → abort +
  fail{idle_timeout}（聊天通道 chat_fail{timeout}，detail 标明活性熔断；假流测试镜像真 SDK
  abort 抛错语义）；timeout_s 降级为墙钟绝对兜底（不随活性刷新，防空转死循环），缺省
  WALL_CLOCK_FALLBACK_S；两轨先熔断者 clearTimeout 对方；question/reply 即 run 定态收尾清两轨
  （waiting_confirm 无计时器——人类思考时间不入预算，结构性保证）。chat-runner 回合内
  chat_tool_activity 帧 ≥10s 节流「最新态」（窗口内多次调用合并，到点补发最新一条）。
- [x] hub：gateway `chat_tool_activity` case——校验会话归属/active + 回合 pending 后合成
  chat.event 行（kind=tool_activity、id=-(回合 message_id)、tool 列）转发属主，不落库，
  迟到/越权帧 debug 丢弃；`sweepWaitingConfirmReminders` 搭载看门狗 tick（缺省 15s）——
  waiting_confirm 停留超阈值（HUB_WAITING_REMIND_S 秒，缺省 24h；HUB_WATCHDOG_S 可调周期）
  → WAITING_REMIND_MARKER 前缀 task_progress 提醒进绑定 active 会话 + chat.event 下行；
  每轮 waiting 恰好一条（本轮 question 之后已有提醒行则跳过，时间戳 UTC 显式解析——
  SQLite datetime('now') 空格式被 Date.parse 当本地时区的 +8h 偏差实测修正）；只提醒不熔断。
- [x] web：ToolActivityBar 抽独立组件（任务/对话两线程共用，head/testid 参数化）；
  AgentChatPanel 拦截 chat.event kind=tool_activity 合成行（不进消息流、不触发校准）→
  「Agent 正在思考」气泡下渲染实时活动条（回合结束 pending 消失即清除；新回合重置；
  上限 50 行）；样式复用任务线程面板（.chat-msg 宽度自适应覆盖）。
- [x] 测试：agent runner/chat-runner 双轨用例（静默熔断/活性心跳防误杀/假计时器墙钟 6h
  兜底/活动节流最新态/定态丢弃补发）+ hub waiting-remind.test.ts（校验链/恰好一条/多轮
  重提醒/未绑定归档跳过/合成行不落库）+ web 活动条三态（渲染/清除/回合切换重置）；
  全仓 2074 绿，覆盖率 lines 94-96%；一次性 hub E2E（~/taskrelay-verify/e2e-idle-timeout.mjs）
  17 断言全过（活动帧转发/负数合成 id/定态迟到帧丢弃/提醒恰好一条/回答后不再提醒/
  fail{idle_timeout} 落 failed）；可视化验收 2 图（思考中活动条 3 行 + 等待提醒卡片）。

## 会话中心卡片重排 + 会话未读角标/回复 toast（2026-12-26；T-115 交付）
- [x] shared 先行：`ChatSessionListItemDTO` +`topic`（summary.title 优先，回退首条用户消息
  单行截断，无来源 null）+`unread_count`（last_read_message_id 之后 role=agent 且 kind=message
  行数；旧 hub 缺省容错 default）；web `ChatSessionListItem` 类型镜像同步。
- [x] hub：`chat_sessions` +`last_read_message_id` 列（DDL 直含 + PRAGMA 幂等迁移）；列表
  聚合子查询补 first_user_message/unread_count（chat_fail 只置用户行 failed 不落 agent 行
  → 失败不计未读）；`POST /api/chat/sessions/:id/read` 已读上报（归属校验 404 语义、服务端
  自算 MAX(id) 防伪造、幂等只前进、不 bump updated_at 不影响排序）；用户发消息三路径
  （原子建会话/复活/普通发送）顺带推进游标——自发消息即已读。
- [x] web：`useChatUnread` 独立状态 hook（10s 轮询聚合 totalUnread + chat.event 帧驱动——
  正打开会话回复 → POST read 上报+即时刷新（toast 抑制）；其他会话回复 → toast 入队上限 5，
  topic 取自本地列表）；`ChatToasts` 卡序列复用 NotificationToasts 堆叠容器（children 注入
  防双 fixed 容器重叠；30s 自动消失、点击跳 `#/chats/:id`）；`isNotificationTrigger`
  +chat.event(kind=message) 同通道防抖刷新（通知中心本体仍纯任务类）。
- [x] web 卡片重排（T-115）：首行=主题+未读角标（红底计数 >99 折叠，正打开会话本地投影
  清零）；次行=项目 chip+状态徽章+任务号互跳（span role=link 承载——button 内禁嵌套交互
  元素，Enter 键盘可达，stopPropagation 不触发打开会话）；meta=消息数+相对时间（PC 弃带秒
  精确时间，详情栏同步）；移动端保持 T-69 精简形态仅加未读角标+任务号；侧栏「会话」入口
  与移动端 BottomTabs 会话 Tab 各加未读和角标（与通知角标互不干扰）。
- [x] 测试：hub chat-unread.test.ts 12 例（topic 四来源/未读计数口径/read 上报与幂等/非属主
  404/发消息推进游标/存量库 PRAGMA 迁移）+ web chatUnread hook 6 例（轮询聚合/帧驱动
  toast 与抑制/read 上报/上限裁剪/未认证惰性）+ ChatToasts 5 例 + ChatsPage 卡片 9 例 +
  SideNav/BottomTabs 角标；全仓全绿，覆盖率 lines 94-96%；可视化验收 3 图（列表重排形态/
  toast+卡片角标+侧栏角标三齐现/打开会话未读清零），假 agent WS 端到端 chat_reply 触发。

## 需求沟通聊天 Agent 待确认提问气泡（question）三端支持（2026-12-26；T-116 交付）
- [x] shared 先行：`CHAT_MESSAGE_KINDS` +`question`；`ChatMessageSchema` +`options_json`
  （question 行携选项数组 JSON、无选项/其余 kind 恒 null）；`ChatReplySchema` +可选
  `question`/`options`（选项 ≥1 字符串 ≤8 项，无 tp 审计钉死该帧键集 strict 扩展可行）；
  `markers.ts` +`stripAskMarkerLines`（围栏外 TASK_RELAY_ASK/OPTION 标记行剥离——标记已由
  协议字段消费不入气泡正文，围栏内假阳原样保留）。
- [x] agent：chat-runner 回合末 `parseMarkers` → ask 存在随 chat_reply 携 question/options
  上行（result 保持完整文本、清洁在 Hub 侧；选项 <2 项视为无选项走「等待输入答复」形态）；
  bump 0.3.19（release-check 自检通过）。
- [x] hub：chat 角色块要求 3 解除 ASK 禁令（允许标记提问、普通叙述提问不用）；
  `handleChatReply` 提问回合双行落库——叙述行（stripAskMarkerLines 清洁后非空才落）+
  question 行（options_json），返回 message=question 行 / extra=[叙述行]，gateway 按序推
  chat.event（双行两帧）；`chat_messages` +`options_json` 列（DDL 直含 + PRAGMA 幂等迁移）；
  tool_activity 合成行补键；总结回合（summarize_request）携 question 字段忽略不受染。
- [x] web：`AgentChatPanel` question 气泡（琥珀虚线框 --warn，与任务侧 MessageBubble 同形态
  ——定稿「布局交互」线框两处通用、不管辖配色）：待答复 → 选项按钮（点选=该选项作普通消息
  上行、经 session_id resume 接续下一回合）/ 无选项 →「（等待输入答复）」提示；已答复态
  前端派生（question 之后存在用户消息 → ✓ 已答复：\<答复\> 截断 60 字、按钮收敛消失、
  不另立状态列）；终止态（converted/closed）按钮禁点置灰；任务侧 `.msg.kind-question`
  对齐同一虚线框形态（仅 CSS，DOM 零改动保 tp 审计）。
- [x] 测试：shared（schema 键集/kind 枚举/stripAskMarkerLines 四态）、agent（四分支：带选项/
  无选项/无标记/围栏假阳）、hub（双行落库/叙述清洁/防御性选项过滤/普通回合不变/总结回合
  不受染/ws 双帧推送）、web（七态：待答复三按钮/点选答复/无选项提示/已答复截断/自由输入
  答复/只读禁点/交织渲染）全绿，覆盖率维持 80/75/80/80 门槛；tp 审计不改测试全绿；
  一次性 hub E2E（~/taskrelay-verify/t116-e2e.mjs）全断言过——聊天三回合（带选项提问 →
  点选「深蓝」→ 无选项提问 → 自由输入「圆角不变」→ 接续确认）+ 任务侧 waiting_confirm
  同形态 + --resume 接续链路；可视化验收 4 图与定稿「布局交互」线框对照核验（待答复三
  选项按钮/已答复 ✓+等待输入答复/两问已答复接续/任务详情虚线框同形态）。
## 里程碑验收
- M1（P0-P1）：Hub 启动；主表/对账全分支/守卫/IDOR(body 引用)/审计/DST 测试全绿
- M2（P2）：真机 Agent 跑通 SDK 任务（ASK 答复恢复/abort 取消/sandbox 硬门/洁净检查/降级切换）
- M3（P3-P4）：Web 全流程 + WSL2 Docker S1/S2/S3 端到端 + 部署/备份/威胁模型文档