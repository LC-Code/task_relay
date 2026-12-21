# TaskRelay 项目整体评估报告（方案 D · 综合评估）

> 任务：T-27「项目整体评估」→ 接续 T-28 执行 · 评估日期 2026-12-21
> 决策记录：T-27 会话出具评估方案 A/B/C 并提问请用户裁定；用户于 2026-12-21 07:1x 答复
> **「D – 综合评估（A+B+C 组合，完整报告 + 改进路线图，成本高）」**。答复因 agent 侧
> question→answer 接续断链（修复提交 4dc8f62 未部署到运行中的 agent）被 Hub 丢弃
> （`ignored{unknown_task}`），任务停滞、对用户追问无响应；T-28 接续会话据此直接执行方案 D。

## 0. 评估方案回顾与决策

| 方案 | 范围 | 状态 |
|------|------|------|
| A | UI/视觉与组件一致性专项：视觉语言、信息架构、状态语义、组件覆盖、空/错/加载态 | 纳入 D |
| B | 用户操作动线主线专项：任务全生命周期（创建→派发→执行→提问/答复→交付→接续/归档）断点与摩擦 | 纳入 D |
| C | 移动端/响应式专项：断点体系、触控目标、横向溢出、移动可达性 | 纳入 D |
| D | A+B+C 综合 + 系统质量/安全/部署佐证 + 完整报告 + 改进路线图 | **用户选定，本报告执行范围** |

## 1. 评估方法与环境

- **被测实例**：本机一次性验证 hub（当前 HEAD 源码构建，`packages/hub/dist`），种子数据经真实服务路径
  写入（`handleComplete`/`handleFail`/`uploadArtifact`/`createTaskNotification`，见
  `.taskrelay/verify/eval-hub.mjs`）；web 为同 HEAD 构建产物经静态代理（8899）服务。**非生产实例**：
  生产 digest `9fe83349ae89` 与 HEAD 基本同代（T-26 通知模块+链条卡+灯箱翻页+toast 已上线）。
- **截图取证**：headless Chromium（playwright-core + 捆绑 chromium），桌面 1440×1000 与移动 390×844
  （DPR 2、触摸）共 17 张，存于 `.taskrelay/screenshots/eval-*`（清单见附录）。
- **代码级动线追踪**：web 组件→REST→Hub service→WS 帧全链路 Grep/Read 定向追踪（断点与缺陷均附 file:line）。
- **质量数据**：`npm run typecheck` 全仓干净；四包 vitest 全绿共 **1123 例**（hub 335 / web 387 /
  shared 310 / agent 91）；覆盖率（lines/branches/functions/statements）：hub **93.4/87.3/94.6/95.6**、
  web **92.5/82.1/92.0/94.0**、agent **92.3/80.0/92.5/93.2**、shared **94.5/80.6/94.1/94.8**
  （门槛 80/75/80/80，全部达标且有余量）。
- **局限**：种子为合成数据（任务链/通知/效果图为脚本注入）；未评估生产真实负载与多客户端并发；
  移动端为模拟视口而非真机。

## 2. 总评分卡

| 维度 | 得分 | 一句话结论 |
|------|------|-----------|
| A · UI/视觉 | 8.0/10 | 视觉语言成熟统一（便签看板+暗色主题+状态色语义），但时间显示存在真 bug、部分页面裸奔空态 |
| B · 操作动线 | 7.0/10 | 主链路闭环完整、断点均有显式入口；但 5 处人工断点中 1 处曾造成真实事故，多客户端同步缺失 |
| C · 移动端 | 7.0/10 | 断点体系与触控细节用心；顶栏导航横滚无指示、toast 遮挡看板内容 |
| D · 质量/安全 | 8.5/10 | 测试与覆盖率扎实、IDOR/加密纪律一致；安全模型边界（bypassPermissions）已明示 |
| E · 部署/运维 | 6.0/10 | 手工镜像重建+run-script 链路脆弱，版本漂移不可见，本次事故根因即在此 |
| **综合** | **7.4/10** | 工程完成度高的成熟内部平台；短板集中在「状态同步」与「部署可见性」两类系统性问题 |

## 3. 维度 A：UI/视觉与组件层

**做得好**（eval-02/04/05/06/08/09/12）：暗色主题 + 便签式看板（胶带/图钉拟物）视觉识别度高；
状态色语义一致（黄=执行中、粉=高优/终止、蓝=低优）；通知未读角标、右下 toast 堆叠、待确认常驻 toast
三套反馈层齐备；灯箱翻页（上一张/下一张+页码 `2 / 3`+Esc/方向键，eval-05/06）与 diff/commits 面板
（修改文件行 + 原始 diff 折叠 + commit 列表）信息密度合理。

**问题**：

- **A1（P1）时间显示时区不一致——真 bug**。Hub 以 SQLite `datetime('now')` 写 naive UTC 字符串
  （`db/schema.ts:78` 等 DEFAULT），而 `started_at/assigned_at/finished_at` 为 ISO-Z；前端
  `format.ts:19` 用 `Date.parse(started_at ?? assigned_at ?? created_at)` 混合两种源：
  未开始便签的排队时长被本地时区偏移放大（eval-02 中 T-6 显示「8h 0m」，实际创建仅数秒；
  偏移量 = UTC+8）。同因：详情页/线程的「创建/消息时间」按裸 UTC 渲染（用户手机截图设备时间
  15:19、任务创建显示 07:02:58）。**修复点**：hub 统一输出 ISO-Z，或前端解析时一律补 Z；
  工作量小（≤0.5d），收益高（用户可感知）。
- **A2（P2）效果图区 blob 加载无失败态**。`ArtifactsGallery` 缩略图经 `fetch /api/artifacts/:id`
  转 blob URL（`api/client.ts:339`），加载失败/超时永远停留「预览加载中…」（本次种子环境曾
  复现：文件缺失时 500 → 三张缩略图卡死 loading）。**修复点**：fetch 失败显示重试/错误占位。
- **A3（P2）空态覆盖不全**。Board/Archive/Notifications 有显式空态，Agents/Projects/Schedules/
  TaskDetail 无（eval-13 调度页空数据时近乎空白；详情页「实时进度/暂无事件」有文案但附件区裸）。
- **A4（确认项，非缺陷）**：看板链条标签（「接续 T-1」「下级 T-7」）、编辑/归档按钮按状态正确出现
  （eval-02）；归档任务正确脱板入归档区（eval-12）。

## 4. 维度 B：用户操作动线

**主链路**（代码级）：新建任务（NewTaskDialog→`POST /api/tasks`→WS `task.created`+即派 assign 帧）→
看板入板 → 执行（`started`→running 推送、`event_batch` 增量进度）→ 提问（ASK 标记→question 帧→
waiting_confirm+通知）→ 答复（选项按钮→`POST messages`→answerQuestion→answer 帧下发 agent）→
完成/失败（done/failed+通知）→ 归档/接续（手动按钮）。推送制派发（`ClaimRequestSchema` 已定义但
无调用点，`shared/protocol.ts:326`）。

**人工断点**（系统设计中「必须等用户」的节点，本身合理，但需配套可达性）：① waiting_confirm 等答复；
② interrupted 等手动 requeue（`TaskDetailPage.tsx:238`）；③ 终态等手动归档；④ 注册等管理员启用；
⑤ agent 接入等人工安装。**断点①在本次造成真实事故**：agent 侧接续修复未部署 → 答复帧被丢弃 →
任务停滞且对用户追问无响应（即 T-27 现场）。**修复点**：部署 4dc8f62+beafe91 到运行 agent
（in-flight 任务结束后 restart）；并见 E1 的部署可见性建议。

**问题**：

- **B1（P1）编辑/归档/取消/重派无 WS 同步帧**。`PATCH /api/tasks/:id`、archive/unarchive、cancel、
  requeue 只写库/审计不向用户侧推帧（`rest.ts:366-415`）；`USER_PUSH` 联合无 task.updated/archived
  类型（`protocol.ts:237-245`）；cancel 仅向 agent 发 cancel 帧、用户侧看板不更新
  （`rest.ts:386-393`）。后果：多客户端/多标签页下他人操作陈旧至刷新或重连。**修复点**：先改 shared
  协议加帧，再 hub 推送、web 消费（符合「shared=单一事实源」纪律）。
- **B2（P2）通知实时性靠帧触发校准重拉**（`state/notifications.ts:27-34` 防抖重拉
  `GET /api/notifications`）：可用但非事件级实时；已读状态变化不跨客户端同步。
- **B3（P2）interrupted 无通知**。通知类型仅 done/failed/waiting_confirm（`shared/constants`
  NOTIFICATION_TYPES），断连看门狗判 interrupted 后用户无推送触达，只能靠自己看板上发现。
- **B4（P2）任务链呈现单薄**：链条仅详情页 `TaskChain` 渲染且 ≤1 节点不显示；`parent_source`
  （重派谱系）不在 chain 返回中；看板无链路视图。
- **B5（P3）死代码**：`client.followupTask`（`api/client.ts:304`）与 `REST /followup`
  （`rest.ts:417-430`）无任何 web 调用方（接续走 createTask+followup_of 路径），应清理或接线。

## 5. 维度 C：移动端与响应式

**做得好**（eval-m1..m4）：断点体系完整（≤900 侧栏折叠图标、≤720 归档行/通知主体/toast 宽度、
≤640 顶栏导航+表格卡片化、`auth.css:340` prefers-reduced-motion）；输入控件 ≥16px 防 iOS 聚焦放大、
按钮 ≥38px 触控目标；看板泳道纵向堆叠、卡片全宽可读（eval-m1）；待确认详情移动渲染完整
（eval-m2 已答复回显+追问可见）。

**问题**：

- **C1（P2）顶栏导航横滚无指示**。≤640 时 `.sidenav-menu` 为全宽横滚行（`styles.css:1378-1387`，
  滚动条样式化隐藏），「调度」「管理」需横滑触达且无渐变/箭头提示——用户生产截图第 6 项图标被右缘
  截断即为此态。生产可达性依赖用户发现横滑手势。
- **C2（P2）toast 遮挡看板内容**。移动 toast 宽 `min(340px,100vw-20px)` 近满屏，待确认常驻 toast
  覆盖「待确认」泳道卡片正文（eval-m1 中 toast 压住 T-5 卡）。建议移动态 toast 降为半透明或上移/可折叠。
- **C3（确认项）**：表格卡片化（agents/notifications）、灯箱与画廊移动渲染均正常。

## 6. 维度 D：质量、安全与部署

- **D1 测试/覆盖率**：见 §1 数据；1123 例全绿、typecheck 干净、门槛达标有余量。第三方 conform 测试
  （`test/third-party/`、`tp-` 前缀）纪律维持「改实现不改测试」。
- **D2 安全抽查**：IDOR→404 纪律一致（`rest.ts:137-140` 项目归属、`rest.ts:351-352` 任务归属、
  `rest.ts:515-519` 产物 `WHERE id=? AND user_id=?`）；agent token sha256 哈希校验 + AES-256-GCM
  可逆存储（`auth/tokens.ts:32-56`）；产物上传三重归属校验 + 魔数白名单 + inline/attachment 分流
  （`artifact-service.ts:76-111`、`rest.ts:521-526` nosniff）。残余风险已知悉并文档化：
  bypassPermissions 非沙箱（README 安全节随部署分发）。
- **D3（P1）部署链路脆弱、版本漂移不可见**。本次事故根因：agent 侧修复（4dc8f62）提交后未同步到
  运行 agent 的 dist（本机 `~/.taskrelay-agent` grep 无 `endedInQuestion`），而修复「需 in-flight 任务
  结束后 restart」的人工约定无跟踪机制；同时本机 compose 镜像落后 HEAD 14h（`/api/notifications` 404），
  生产与本地各自漂移。`/api/health` 不暴露版本。**修复点**：health 暴露 git sha/digest；agent 启动日志
  打印构建标识；部署清单化（hub/web/agent 三组件版本台账）。
- **D4 已知 bug 文档化良好**：`docs/bugreport-diff-snapshot-staleness.md`、
  `bugreport-agent-execution-failure.md`、`bugreport-agent-auto-commit-push.md` 与修复状态可追溯。

## 7. 改进路线图

| 优先级 | 项 | 对应发现 | 修复点 | 估时 |
|--------|----|----------|--------|------|
| **P0** | 部署 agent 接续断链修复（4dc8f62+beafe91）并 restart（in-flight 结束后） | B0/E1 | `~/.taskrelay-agent` dist 同步 + `systemctl --user restart` | 0.5h |
| **P1** | 时间戳统一 ISO-Z（或前端统一按 UTC 解析） | A1 | hub schema/写入点或 `web/src/format.ts` | 0.5d |
| **P1** | 编辑/归档/取消/重派 WS 同步帧 | B1 | shared 协议加帧 → hub 推送 → web 消费 | 1-2d |
| **P1** | 部署版本可见性：health 暴露 sha/digest + 三组件版本台账 | D3 | hub health + 部署 runbook | 0.5d |
| **P1** | interrupted 状态纳入通知类型 | B3 | shared NOTIFICATION_TYPES + task-service | 0.5d |
| **P2** | 效果图 blob 加载失败态 | A2 | ArtifactsGallery fetch 错误分支 | 0.25d |
| **P2** | 补 Agents/Projects/Schedules/Detail 空态 | A3 | 各页 empty 组件复用 | 0.5d |
| **P2** | 移动顶栏导航横滚指示（渐变/箭头）或收纳菜单 | C1 | styles.css + SideNav | 0.5d |
| **P2** | 移动 toast 避让策略（降透明度/可折叠） | C2 | NotificationToasts 移动样式 | 0.25d |
| **P2** | 通知已读状态跨客户端同步 + 看板链路视图 | B2/B4 | 协议帧或校准帧 | 1d |
| **P3** | 清理 followup 死代码或接线 | B5 | client.ts/rest.ts | 0.25d |

## 8. 附录：效果图清单与验证方式

| 截图 | 验证内容 |
|------|----------|
| eval-01-login | 未登录访问 #/board 重定向登录页（认证边界） |
| eval-02-board | 看板五泳道全状态、便签卡、链条标签、编辑/归档按钮、待确认常驻 toast；**T-6「8h 0m」暴露 A1 时区 bug** |
| eval-03-toast-pinned | 待确认 toast 右下常驻（桌面） |
| eval-04-detail-done | 已完成详情：链条、成果、修改文件+原始 diff、commits、效果图区 |
| eval-05/06-lightbox | 灯箱打开与翻页：页码 `2 / 3`、左右箭头、关闭 |
| eval-07-detail-waiting | 待确认详情：question 卡 + 已答复回显（D 方案）+ 用户追问（复刻 T-27 现场） |
| eval-08-notifications | 通知中心列表 + 未读计数 + 全部已读 |
| eval-09-agents | Agents 列表（在线/离线）+ 操作按钮 |
| eval-10-connect-modal | agent 接入弹窗（host/token/workdir + 安装命令） |
| eval-11-projects | 项目列表（含空任务项目） |
| eval-12-archive | 归档区列表与解档入口 |
| eval-13-schedules-empty | 调度页空数据态（A3 空态缺失佐证） |
| eval-m1..m4 | 移动 390×844：看板堆叠+toast 遮挡（C2）、待确认详情、完成详情、通知中心 |

复现方式：`.taskrelay/verify/eval-hub.mjs`（种子 hub，8091）+ `serve.mjs`（代理，8899）+
`eval-shot.mjs`（截图）；该目录已排除出成果快照与自动提交。