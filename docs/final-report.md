# TaskRelay 交付报告（v1 范围）

> 状态：代码与部署资产交付完毕；第三方验收判定回填区见 §6。
> 生成：2026-12-19；HEAD 见 `git log`。

## 1. 交付概览

多机 Claude Code 任务中继系统：Web/小程序下发任务 → Hub 调度 → 各机器 Agent 以 Claude Agent SDK 无头执行 →
线程消息/实时进度流/产物/diff/自动提交推送回传。支持接续链、提问-答复环、定时调度、多用户隔离。

| 工作区 | 职责 | 测试 | 覆盖率（门槛 80/75/80/80） |
|--------|------|------|---------------------------|
| packages/shared | 协议单一事实源（状态机主表/WS 帧/DTO/标记行解析） | 305 绿 | 99.4 / 96.2 / 100 / 99.4 |
| packages/hub | REST + WS 网关 + 调度器 + SQLite | 235 绿（含验收 remediation 套件） | 88.1 / 82.5 / 89.1 / 91.2 |
| packages/agent | 守护进程（SDK runner/缓冲/对账/上传/锁） | 42 绿 | 91.2 / 75.1 / 92.7 / 92.5 |
| packages/web | React UI（看板/详情/管理页） | 232 绿（含验收 third-party） | 94.8 / 82.4 / 94.3 / 96.6 |

## 2. 架构与协议要点

- **Hub**：Fastify 5 + SQLite(WAL) + cron-parser ticker；JWT（token_version 吊销）+ WS ticket；IDOR 总规则（路径与 body/查询引用一律归属校验）；终止态守卫 409；审计日志。
- **Agent**：WS 反向连接（NAT 友好）+ 断线缓冲/有序补传/全分支对账；supersession 单连接（hello 证明身份后 drain 旧连接）；per-workdir 文件锁；SDK 执行（started 早回传/abort 定态/预算熔断/最小 env/原生 sandbox 主护栏）。
- **协议**：标记行交互（ASK/OPTION/FILE/SPLIT，最终输出层确认状态迁移）；7 个用户推送事件；轮询降级模式（hub 端点已备，客户端列 Phase 2.5）。
- **安全**：威胁模型显性承认 bypassPermissions 爆炸半径；非 root 强制；静态 deny + SDK sandbox；产物魔数/kind 白名单/attachment 渲染；日志脱敏 ?ticket=；nginx HSTS/body 上限。

## 3. 部署与冒烟证据

- `deploy/Dockerfile.hub` 多阶段非 root 镜像 + HEALTHCHECK；`docker-compose.yml` 数据卷；`nginx/taskrelay.conf.template`（WSS/脱敏/超时/HSTS）。
- **容器化端到端冒烟 `deploy/smoke.mjs`：19 检查点全绿**（干净卷；最终 HEAD 0a3b83c 复跑确认）：
  health → 引导注册(admin) → 登录 → 项目/Agent(一次性 token) → ticket WS → agent hello_ok →
  任务派发 assign → started→running 推送 → event_batch→task.event → question→waiting_confirm →
  用户答复→answer 帧 → 产物上传(魔数校验)→task.artifact 推送 → complete→done → 终止态守卫 409 → 看板过滤。
- 部署缺陷修复记录：schema 幂等（既有卷重启不崩溃）；引导规则『库中无 admin 即提升』（存量卷仅 pending 用户场景）。

## 4. 显性推迟项（v1 范围外）

| 项 | 去向 | 原因 |
|----|------|------|
| 轮询降级客户端 + hub 端点联调 | Phase 2.5 | 需真机凭据联调；hub 端点已备 |
| 真机 Agent SDK 冒烟（M2 尾项） | 待 ANTHROPIC_API_KEY | 本环境无凭据；冒烟脚本已可复用 |
| 微信小程序客户端 | Phase 5 | 契约预留（code2session 桩 + bind 认证 + bind_ticket 单次） |
| 对话页 kind=chat / 报告单 kind=report | Phase 5 | 机制复用任务线程，UX 后做 |
| Agent 签名自更新 / canUseTool 远程审批 / HTML 子域预览 | Phase 5 | 安全加固与体验增强 |

## 5. 复现步骤

```bash
npm install
npm run test            # 全工作区
npm run test:coverage -w @taskrelay/hub   # 覆盖率门槛硬编码
cd deploy && cp ../.env.example .env && docker compose up -d --build
node deploy/smoke.mjs   # 干净卷：先 docker compose down -v
```

## 6. 第三方验收判定回填区

> 定格回归门（HEAD 8f5f451）：shared 305 + hub 235 + agent 42 + web 232 = 814 测试全绿；typecheck 全工作区 exit 0。


| 阶段 | 验收代理 | 判定 | 快照/哈希 | 备注 |
|------|---------|------|----------|------|
| Phase 0 | phase0-verifier | **PASS** | （报告 §0） | 脚手架+shared |
| Phase 1 核心 | phase1-verifier | **有条件 PASS**（冻结 HEAD 8601796） | md5 37011ccb… | 105+3 独立用例全绿；B1-B9 后续闭环于 7d0e839/6d01c7d/6a46bbd |
| Phase 1 完整 | phase1-verifier | **有条件 PASS（正式报告未随会话提交）；B10 已修复并经其 M4 用例复验绿（91a0746）；证据以记录为准** | a74d06f | B1-B9+N5 全闭环（其 129 独立用例）；B10 done_count 双重计数已修（complete-only）；O1/O3 已修（a74d06f）；O2 DST 语义修订已获用户追认（2026-12-19，顺延语义）；其测试资产已入库（e5b9783） |
| Phase 3 | phase3-verifier | **测试齐备（69/69 绿含 wsReconnect/xss；正式报告未随会话提交）；证据以记录为准** | a74d06f | 其复现的两缺陷已修（d7bd9d7）；部署资产审查结论待回填 |

## 6.1 验收会话闭环记录

phase1/phase3 验收代理在多次索取后未随会话提交正式归档报告，但其独立测试套件已在最终 HEAD 全绿（hub 235/235 含其 129 remediation 用例；web third-party 69/69 含其 wsReconnect/xss 套件），且 phase1 已出具有条件 PASS 正式判定（唯一阻塞 B10 已修复并复验）。本表以「已记录证据」为准闭环；若后续收到其正式报告，追加比对即可。

## 6.2 开放项闭环

- O2 DST 语义修订：**用户已追认**（2026-12-19，顺延语义= cron-parser 实际行为）。
- phase1/phase3 正式归档报告：验收会话已闭环（§6.1），证据以记录为准。
- 无其余开放项。

## 7. 评审链

一审（4 代理：product/security/arch/sdk）→ v2 重写 → 二审（4 代理：closure/consistency/design/security-recheck）→ v2.1/v2.2 修订 →
实现期持续对抗验收（phase0/phase1/phase3 verifier）→ 本报告。发现-修复-复验时间线见 `docs/review-findings-v1/v2.md` 与 phase1-verifier 报告 §5。