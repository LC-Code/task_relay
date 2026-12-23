# 设计定稿：任务详情页阅读体验重构（页头信息带 + 横向谱系 + 双栏 + 对话流 Markdown 与效果图消息化）

- **定稿时间**：2026-12-24（用户确认双栏方向后的 v2 方案）
- **范围**：仅 `packages/web`，不碰 shared/hub/agent 协议
- **依赖**：基于 T-59（聊天图片收发）合入后的 main——`Markdown.tsx` 含 SVG 围栏→data-URI `<img>` 渲染，本方案直接复用
- **闭环声明**：T-58（「给 markdown 文本展示区域太吝啬了吧」）由本任务一并交付
- **规模**：单任务，预计 4~6 小时

## 1. 背景与痛点

| 痛点 | 根因（锚点以符号为准，行号基于 2026-12 main） |
|---|---|
| 宽屏右侧大片空白 | `styles.css` `.task-detail { max-width: 960px; margin: 0 auto }`（~L1424）；列表页已有「铺满 app-main」先例（~L2083），详情页未跟上 |
| 大面积文字看着累 | 对话流纯文本直出：进度叙述气泡 `EventsPanel.tsx` `ProgressBubble` text 组 `{group.text}`；任务消息 `MessageThread.tsx` `MessageBubble` `{m.content}`。T-56 的共享 Markdown 组件只覆盖 `result_summary` 与聊天面板 Agent 回复 |
| markdown 区域太窄（T-58） | 气泡再收窄 `.msg { max-width: 78% }`（~L1591）+ result_summary 折叠在窄 `details` 里 |
| 信息层级埋得深 | 状态时间线（StatusTimeline）压在页面最底部；耗时/成本/tokens 散在 meta；任务链条为纵向递归树占高 |

## 2. 目标结构

```
┌─ 页头（横跨两栏）───────────────────────────────────────────────┐
│ [标题 T-xx …]                       [编辑][接续][取消][…] 按钮行  │
│ ── 属性行：状态徽章 · 优先级 · 项目 · Agent · 创建→完成(耗时) ──  │
├─ 接续谱系带（横跨两栏，横向 pill 链，仅接续任务渲染）─────────────┤
│ T-7 → T-14 → ●T-56(当前) → T-58                                │
├─ 左主栏（消息区）──────────────┬─ 右栏（任务信息区, sticky）─────┤
│ ① 任务描述（Markdown）          │ ① 里程碑时间线                  │
│ ② 对话流：                      │    创建 → 认领 → 确认(问答)     │
│    进度叙述(Markdown)           │    → 开始执行 → 完成/失败       │
│    agent 消息(Markdown)         │ ② 信息卡：成本/tokens/轮次/     │
│    用户消息(纯文本)              │    session_id/自动提交状态       │
│    参考图(用户气泡)              │ ③ 产物 gallery（文档类附件）     │
│    ★效果图(agent 气泡, 新)       │                                │
│ ③ 成果区：result_summary        │                                │
│    (Markdown) + diff + commits  │                                │
└────────────────────────────────┴────────────────────────────────┘
```

**断点分级**：

- `≥1440px`：双栏 grid，主栏弹性 + 右栏固定 340px、`position: sticky`
- `1000~1439px`：单栏，`max-width` 960 → 1080
- `<1000px`：沿用现有媒体查询降级（`styles.css` ~L1404 先例），右栏内容堆叠回主栏之后

## 3. 区块设计细节

### 3.1 页头属性行（横跨）

- 标题行 + 动作按钮行（现有 `detail-actions` 保留）+ 新增**属性行**：状态徽章、优先级徽章、所属项目、所属 Agent、创建→完成时间与耗时（`created_at/finished_at` 差值，沿用看板便签的 UTC 复算口径防 8h 偏差）
- 接续任务在属性行加「接续自 T-xx」链接（`navigate` 跳转，与谱系带呼应）
- **项目/Agent 名数据来源（web 端映射，零后端改动）**：Task DTO 不带名字——项目名用页面既有 `projects` state 映射；Agent 名拉一次 `GET /api/agents` 建映射（看板便签同源机制，`AgentsPage` 在用该端点）；查不到回退显示 id

### 3.2 接续谱系带（TaskChain 横向化重设计）

- 现状：纵向递归树（`ChainItem` 子链缩进挂左侧虚线），纵向占高、横跨后右侧空
- 改为**横向 pill 链**：节点 = `T-编号 + 状态徽章`，箭头连接，超长横向滚动；当前节点高亮不可点，其余点击 `navigate` 跳转
- 分叉（SPLIT 子任务谱系）不丢信息：分叉节点在 pill 内纵向堆叠（grid），谱系顺序保持祖先→当前→后代
- 无谱系（`chain ≤ 1` 节点）时整条带不渲染
- 既有 testid 保留（`chain-item-*` / `chain-node-*` / `chain-current`）

### 3.3 双栏与右栏内容

- 主栏（阅读动线）：任务描述（Markdown）→ 对话流 → 成果区（`result_summary` Markdown + `DiffCommitsPanel`，diff 需要宽度留主栏）
- 右栏 sticky 三块：
  1. **里程碑时间线**（StatusTimeline 升级，见 3.4）
  2. **信息卡**：`cost_usd`、tokens（`model_usage_json` 汇总）、`num_turns`、`session_id`（截断展示）、自动提交标记
  3. **产物 gallery**（文档类附件，现有 `otherArtifacts`）

### 3.4 里程碑时间线（StatusTimeline 升级）

- 现状：messages `kind=status` 系统记录平铺
- 升级为**固定骨架关键节点**：`创建 → 认领 → [每次确认：时间+所选选项] → 开始执行 → 完成/失败/取消`
- 确认节点数据现成：`kind='question'` 消息 + `meta_json.answered_option`（`MessageBubble` 已解析，复用 `optionsOf/answeredOf`）
- 视觉：竖线串联节点圆点，终态彩色收尾；非关键 status 记录（中断/重派等）作为节点间次级小字插入

### 3.5 对话流 Markdown 铺开

| 渲染点 | 改法 |
|---|---|
| 进度叙述气泡（`ProgressBubble` text 组） | `<Markdown content={group.text} className="msg-md" />` |
| 任务消息气泡（`MessageBubble`） | **仅 `author_type === 'agent'`** 接 Markdown；user/system 保持纯文本 |
| 任务描述（`detail-description`） | Markdown（「从对话生成」回填的描述天然是 agent 产 markdown） |
| note 注记 / 工具调用组 | 不动（短语性质） |

- **用户消息不接 Markdown 的理由**：沿用聊天面板 T-56 先例——Agent 可控内容才做格式解释，用户随手写的 `#`/`-`/缩进不该被意外渲染
- 新增 `.msg-md` 紧凑作用域：`p` margin 收敛、标题字号 clamp（气泡内 h1≈1.05em 递减）、`pre` 横向滚动、行内 `code` 背景色
- 气泡限宽分级：agent 气泡 78% → **92%**（叙述含代码块需宽）；user 气泡保持 78%
- `result_summary` 折叠逻辑（`RESULT_COLLAPSE_LEN`）保留不动，展开宽度随主栏自然受益（T-58 闭环）

### 3.6 效果图消息化

- `TaskConversation.buildConversationItems` 已有 `image` 条目类型（现只装用户参考图，`data-author="user"`）——扩展为**双图集**：参考图（author=user，流首）+ 效果图（**author=agent**，按 `artifact.created_at` 时间序自然落在执行末期——正是「Agent 交付成果图」的语义位置）
- 气泡复用 `conv-img` + 灯箱放大；blob 预取机制照抄 referenceImages 的 `useEffect`（认证取回 blob → objectURL）
- 原独立「效果图·可视化验收」gallery 区块**移除**（同一批图不再两处展示）；文档类产物仍留右栏 gallery

## 4. 安全边界（不变）

- `Markdown.tsx` 既有加固：raw HTML 丢弃、`javascript:` 协议中和、外链 `noopener noreferrer`、（T-59 起）SVG 围栏渲染为 data-URI `<img>`——DOM 零 `<svg>` 节点
- 第三方 `xss.tp.test.tsx` 受审树含 `MessageBubble`/`ProgressBubble`（组件注释标注为审计入口）：接入 ReactMarkdown 后断言应保持绿；**若有纯文本断言冲突，改实现不改 tp 测试**（如 `.msg-md` 作用域保持 textContent 语义）

## 5. 文件级改动清单

```
修改  packages/web/src/pages/TaskDetailPage.tsx      重排双栏容器；页头属性行；agent 名映射；
                                                    chain 移入横跨带；效果图改传对话流；移除独立效果图 gallery
重设计 packages/web/src/components/TaskChain.tsx      纵向树 → 横向 pill 链（分叉堆叠；testid 保留）
升级  packages/web/src/components/StatusTimeline.tsx  里程碑骨架 + 确认问答节点 + 次级记录小字
修改  packages/web/src/components/TaskConversation.tsx image 条目支持 author 维度（双图集）
修改  packages/web/src/components/EventsPanel.tsx     ProgressBubble text 组接 Markdown
修改  packages/web/src/components/MessageThread.tsx   MessageBubble agent 分支接 Markdown
修改  packages/web/src/styles.css                     detail-layout grid/右栏 sticky/断点/谱系带/
                                                    里程碑时间线/.msg-md/气泡宽度分级
不动  packages/web/src/components/Markdown.tsx        T-59 后直接复用（className 透传已有）
不动  packages/web/src/components/TaskConversation 对话流整体结构（气泡原语内部变）
```

## 6. 测试与验收

**更新**：TaskChain/StatusTimeline/TaskConversation/MessageThread/EventsPanel 现有用例（DOM 断言随渲染变化）；`TaskDetail.result` 系列（result-section 仍在主栏、testid 不变则影响小）。

**新增**：

- agent 消息渲染 markdown（标题/列表成块级节点）；user 消息 `#` 开头**不**渲染成标题
- 效果图以 Agent 气泡出现（`data-author="agent"`）、按时间序落在执行末期、可灯箱放大
- 谱系带横向渲染、无谱系任务不渲染；里程碑时间线含确认问答节点（选项文本回显）
- 双栏断点：≥1440 出现右栏 / <1440 不出现（类存在性断言）

**验收标准**：

1. 宽屏(1920)双栏无右侧空白，右栏 sticky 不随对话滚动丢失；窄屏(1280)单栏、移动(390)降级无破版——3 视口无头浏览器截图
2. 进度叙述与 agent 消息 Markdown 渲染、user 消息保持纯文本；任务描述 Markdown
3. 效果图作为 Agent 消息出现在对话流执行末期，灯箱可用；页面不再有独立效果图 gallery
4. tp 审计（xss.tp）与既有测试全绿；覆盖率门槛 80/75/80/80 不破；typecheck 干净
5. 按部署纪律：测试全绿即任务完成，部署随发版节点

## 7. 建任务引用

建任务时 description 可直接写：「按 `docs/design-task-detail-revamp.md` 执行任务详情页阅读体验重构（含 T-58 闭环）」，源任务可挂 T-58。

## 8. 增补：详情页全对话化（T-62，2026-12-24）

> 上述 v2 交付后（commit 840ad0b）的后续收敛：页面主体只剩「一场对话」。

- **首条任务消息（用户气泡）**：`task.description` 原文（用户输入，不含执行纪律块）纯文本渲染
  （保留换行、不接 Markdown——沿用「用户内容不做格式解释」先例）；超 10 行折叠为前 10 行 +
  「展开全文（共 N 行）/收起」；创建任务时的参考图（kind=screenshot）作气泡附图（非独立图气泡），
  点击灯箱放大。描述与参考图均缺 → 不渲染该消息。
- **末条结果消息（Agent 气泡收尾）**：`result_summary` 沿用共享 Markdown 渲染与 300 字折叠阈值；
  失败任务 `error` 作红色错误块（气泡红调边框）收尾；`DiffCommitsPanel` 整体收进消息内折叠卡
  「变更与提交（N 文件 · M 提交）」。摘要/错误/diff/提交全缺 → 不渲染该消息。
- **移除区块**：原「任务内容」（`task-content`）、「成果」（`result-section`）独立区块及顶部错误横幅
  `错误：<error>` 全部移除；页头信息带、横向谱系带与右栏（里程碑时间线/信息卡/产物画廊）不动。
- **结构映射**：`buildConversationItems(task, …)` 新增 `prompt`（`created_at` 缺失 → -∞ 抢占流首）与
  `result`（`finished_at` 缺失 → +∞ 沉底收尾）两类条目；参考图不再是独立 `image` 条目（仅效果图保留，
  author=agent）。渲染集中在 `TaskConversation` 内 `TaskPromptBubble` / `TaskResultBubble`。
