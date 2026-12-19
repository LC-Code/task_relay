# 参考平台分析（TaskRelay·任务中继站，协议 v8）

> 来源：https://140.143.245.199/ 实测探索（2026-12-19，用户授权凭据，只读）。
> 协议文档 AGENT_INTEGRATION.md（v8）/ AGENT_ONBOARDING.md 全文 + Playwright 可视化截图
> （/tmp/pwexplore/shots/）+ API 响应形状。本文是 taskRelay v2 方案的设计输入。
> 结论先行：**借鉴其经过实战验证的产品模型与交互协议；执行器与实时通道按我们的决策替换。**

## 1. 产品模型

- **任务即线程**：task = 对话线程（messages: system/user/agent，kind=status/comment/question/result）
  + 状态机 + 附件 + 接续链。看板/列表/详情都围绕线程渲染。
- **看板**：按项目分列 × 状态泳道（待领/执行/待确认/交付/终止）；卡片含接续链、自动提交标记、耗时、消息数。
- **接续链（任务链）**：followup_of 自引用成链；详情页可视化整条链（节点可点击跳转）；
  接续任务自动注入源任务上下文（描述/结果≤800字 + 源线程最近10条≤300字 + 上层链路，`/context` 端点）。
  **不依赖 Claude session resume**——跨机器、跨重启可靠。
- **对话页（kind=chat）**：与 Agent 自由对话；Agent 提问带可点选方案按钮；「转为任务」把对话升级为开发单。
- **项目（project）**：repo_path（执行机器本地路径）+ base_branch + 颜色；按用户隔离；
  Agent 与项目 1:1 绑定，跨项目领取 403；项目目录不存在时 runner 用 TASK_RELAY_WORKDIR 兜底。
- **工作报告（kind=report）**：日报/周报生成单复用任务全套机制（认领/线程/状态机/runner）；只读约定。
- **用户体系**：注册→待启用→管理员审批；role(admin/user)；管理员端点 approve/reject/role/status/reset-password。
- **Agent Key**：`tr_`+20 字符；掩码展示 + 归属人/管理员可随时查看明文（眼睛图标，对照哈希补录旧密钥）；重置即失效。
  鉴权头 `X-Agent-Key`（与用户 JWT 分离）。
- **统计**：任务 token 用量（tokens_in/out）、done_count、在线状态、Runner 版本上报。

## 2. Agent 协议（v8，HTTP 轮询模型）

端点（前缀 /api/agent，头 X-Agent-Key）：

| 端点 | 语义 |
|------|------|
| POST /heartbeat | 心跳刷新在线；响应带 executor_type、protocol_version、docs_url、签名发布清单 |
| GET /tasks?status=pending | 可领列表（含 repo_path/base_branch） |
| GET /tasks/:pubId | 详情+线程+附件；接续单含 followup 摘要；报告单含 report 元数据 |
| GET /tasks/:pubId/state | 轻量探针 {public_id,status}——执行期 10s 轮询，发现 cancelled 杀进程树 |
| GET /tasks/:pubId/context | 接续前情注入源 |
| GET /tasks/:pubId/messages?after= | 增量线程 |
| POST /claim | 原子领取（UPDATE...WHERE status='pending'，冲突 409） |
| PATCH /tasks/:pubId/status | in_progress/waiting_confirm/done/failed；终止态 409 守卫 |
| POST /tasks/:pubId/messages | comment/question/result + options(2-8条)；question→自动转待确认 |
| POST /tasks/:pubId/attachments | multipart ≤20MB |
| POST /tasks/:pubId/followups | 批量建接续单 1-8 条，标题去重，仅认领中可调用 |
| GET /meta | 协议自描述：protocol_version/auth_header/docs[]/tools[] |
| GET /docs/:name, /tools/:name | 协议文档与执行工具分发（实时读盘最新版） |

状态联动（服务端自动）：question→待确认；用户答复→自动回进行中+标记 answered；
done→写 result_summary+系统消息；取消→runner 击杀进程树后**不回写**；终止态守卫拒迟到回写。

## 3. 标记行交互协议（执行器输出约定）

执行器（CLI 无头）最终输出中声明式带标记，runner 解析后调 API：

- `TASK_RELAY_ASK: <问题>` → 向用户提问（任务转待确认）
- `TASK_RELAY_OPTION: <选项>`（2-8 条，ASK 之后逐行）→ 网页渲染可点选按钮
- `TASK_RELAY_FILE: <绝对路径>` → 非代码交付物（效果图/文档）自动上传为线程附件
- `TASK_RELAY_SPLIT: <标题> :: <描述>`（1-8 条）→ 批量建接续单（自动拆分，源单完成附子任务清单）

**标记丢失恢复（T-1145，重要教训）**：执行器发标记后会话继续（Stop 钩子返工等）会丢标记。
runner 用结果信封的 session_id 定位 Claude 会话存档 `~/.claude/projects/<proj>/<sid>.jsonl`，
重扫 assistant 主链 text 块补回：FILE 无条件并集，ASK/OPTION/SPLIT 以最终输出优先、存档仅兜底
（不扫 thinking/工具结果/子链，防假阳）；best-effort。

## 4. Runner（零依赖 Node，HTTP 分发+自更新）

- 分发：`GET /api/agent/tools/agent-runner.js|task-agent.js|mime.js`；版本=源文件内容指纹；
  签名发布清单随心跳下发；自动更新=等任务结束→验签+SHA-256→备份→原子替换→重启→跨版本恢复状态；失败回滚；可关。
- 执行循环：心跳→扫描管理清单（state v2：多任务并行等待决策，登记不阻塞执行位 T-1079）→
  恢复已答复任务优先→空闲则 claim 一个 pending→项目目录内调执行器（stdin prompt）→解析标记/结果→回写。
- 同 Agent 串行执行（项目绑定，防互踩）；等待决策不占执行位；孤儿任务凭 assigned_agent_id 接管。
- 取消传播：执行期 10s 轮询 /state；cancelled→杀进程树（taskkill /F /T + PID 兜底 + 死亡确认）→不回写。
- 自动 commit&push（任务级开关，默认开）：执行前快照裁定变更→暂存→提交（信息=任务标题+编号）→推送
  origin 同名分支；3 次重试；非快进→临时工作区合并→安全快进→再推；冲突/权限拒绝停止恢复留痕；
  无变更跳过 commit 仍尝试 push；开关真实状态写入 prompt 防执行器行为漂移（T-1025）。
- 附件预下载：执行前把线程附件下载到本地缓存目录，绝对路径写进 prompt；失败回退 URL。
- 超时：TASK_RELAY_TIMEOUT_MINUTES 默认 30；同款进程树击杀路径。
- 手动 CLI：task-agent.js poll/show/claim/reply/ask(--option)/done/fail/attach/watch(--after)/heartbeat。

## 5. 多执行器注册表（T-1169）

executor_type 服务端下发（心跳/详情），runner 内置引擎注册表选命令模板与解析器：
claude（`claude -p`，JSON result 含缓存 token）、codex（JSONL turn.completed）、
cursor-agent（-p --mode ask / -p --force）、GLM（复用 Claude Code + 智谱 Anthropic 兼容端点）。
统一 stdin prompt；共用提问/附件/接续/取消/超时/自动提交逻辑。

## 6. Web 侧

- 实时：`wss://host/ws?token=<JWT 明文 query>`（Board 页 wsConnected 指示）；Agent 侧无 WS。
- 任务详情：任务链可视化、线程渲染（选项按钮）、状态时间线、附件缩略图、token 统计、「下达接续」。
- Agent 管理页内嵌接入指南全文渲染 + 接入提示词复制 + Runner 更新命令。
- 存储：localStorage（taskrelay_token/taskrelay_user/taskrelay_chat_reads）。

## 7. 借鉴 / 差异决策（taskRelay v2）

**借鉴（实战验证，保留）**：
1. 任务即线程 + 状态机（含 waiting_confirm 问答环、终止态守卫、取消传播）
2. 接续链 followup_of + /context 上下文注入（替代 session resume 作为接续主机制）
3. 标记行交互协议（ASK/OPTION/FILE/SPLIT）+ 会话存档补扫恢复
4. 项目绑定（repo_path/base_branch）+ 按用户隔离 + Agent-项目 1:1
5. 自动 commit&push + 执行前快照裁定
6. 用户审批流（注册→管理员启用）+ 角色
7. Runner/工具 HTTP 分发 + 签名自更新 + meta 协议自描述 + protocol_version 递增规则
8. 附件 multipart ≤20MB + 归属校验 + 缩略图
9. 看板泳道 + 任务链可视化 + 对话页选项按钮（产品 UX 基线）

**差异（我们的决策/改进）**：
1. **Agent 通道用 WS 长连接**（用户决策）：assign 推送零延迟 + 流式事件实时回传；
   保留参考平台的终止态守卫/取消语义（WS cancel 帧替代 /state 轮询）；断线对账/缓冲机制保留（client-connection.md §1.4-1.5）。
   轮询作为 WS 不可用时的降级模式（runner --poll 模式，协议同构）。
2. **执行器：Agent SDK 为主**（用户决策）：claude 引擎用 @anthropic-ai/claude-agent-sdk
   （自带 CLI 免安装、includePartialMessages 流式进度、进程内能力、abort 控制）；
   多执行器注册表设计保留（codex/cursor 未来接入，CLI 引擎走标记行协议不变）。
   SDK 执行器同样解析最终输出的标记行（交互协议引擎无关）。
3. **Web WS 认证用一次性 ticket**（替代参考平台明文 JWT query）。
4. **API-first + 小程序预留**（参考平台无）：/api/auth/wechat + 绑定表。
5. 技术栈 TypeScript monorepo（参考平台为私有 Node 仓库）；全新重写，不兼容其存储。
6. 产物截图来源显性化：Agent 配置可选启用 Playwright MCP/浏览器工具；prompt 约定截图落盘路径并 FILE 标记声明。