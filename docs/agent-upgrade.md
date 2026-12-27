# Agent 升级通道与任务取消回滚 设计

> 状态：设计定稿（2026-12-22，关键决策已由用户拍板：自动推送时机 / drain 门禁 / 强制升级=取消+回滚 / 回滚拓展到看板）。
> 落地分期与台账见 `docs/task_list.md`「Agent 升级通道与取消回滚」节。
> 关联：`docs/client-connection.md` §6 帧穷举 · `docs/agent-discipline.md` · `deploy/agent-install.mjs` · `docs/deploy-allinone.md`。

## 1. 背景与问题

Hub 发版高频（2026-12-21 单日 12+ 次），agent 升级链路空白：

- 无任何升级机制（agent/hub 代码零 upgrade/self-update）；存量升级靠手动（T-30 先例：
  原子 dist 换 + `dist.old` 回滚 + systemd-run 空闲检测重启脚本，ad-hoc 未产品化）。
- 版本不可见：hello 帧带 `version`、hub 落库 `agents.version`，但 agent 端硬编码 `'0.1.0'`
  （`packages/agent/src/cli.ts`），无法判定谁落后；AgentsPage 不展示版本。
- 功能演进要求 agent 侧配合（fcfa13e 需求沟通聊天需 chat-runner），旧 agent 收新帧行为未定义，
  不升级即功能不可用。

目标：**可见**（谁落后一目了然）· **落后自动推送** · **太旧手动兜底** · **绝不打断在跑工作** ·
**强制升级带取消+回滚闭环** · **回滚机制拓展到看板「取消并回滚」**。

## 2. 复用的现有机制

| 机制 | 位置 | 复用点 |
|------|------|--------|
| hello 帧 version 字段 + hub 落库 | `protocol.ts` HelloSchema / `gateway.ts` / agents.version | 接入时版本核对（每次连接/重连天然发生，零轮询） |
| tarball 分发通道 | hub installRoutes：`GET /install.mjs` + `/install/manager-install.sh` + `agent-src.tgz`（agent token 鉴权） | 升级包分发，无需新通道 |
| install-config 流程 | `PUT /api/agents/:id/install-config` + `GET /api/agent/install-config` | 手动升级指令生成 |
| 取消链路 | `task-service.cancelTask`（running→cancelled 为主表合法迁移，cancelled 终止态）+ WS cancel 帧 | 强制升级/看板取消回滚的任务取消，复用既有语义 |
| 执行前基线快照 | `agent/src/git.ts`（临时索引树，不触碰工作树/真实 index/HEAD）+ `captureChanges(workdir, baselineTree)` | §7 回滚核心模块的地基 |
| 持久化先例 | ActiveStateStore `active-tasks.json`（tmp+rename 原子写、启动重载） | `pending-upgrade.json` deferred 持久化 |
| chat busy 错误码 | `chatErrorText`（fcfa13e） | drain 期 chat_assign 拒绝语义 |
| 空闲检测先例 | T-30 `upgrade-restart.sh`（120s 无 claude 进程 → restart） | drain 门禁参考实现 |

## 3. 版本约定（一切的前提）

1. **改动 agent 代码的发版必须 bump agent 包版本**（semver，如 0.1.0 → 0.2.0）。纪律写入发布
   runbook（`docs/deploy-allinone.md` §2 + CLAUDE.md 部署速记）；发布脚本自检提示：
   本次发版 diff 触及 `packages/agent|packages/shared` → 必须 bump（一期先做脚本警告，不做硬门禁）。
2. 版本真实化：构建期注入（all-in-one Dockerfile `ARG BUILD_SHA` → agent dist 运行时可读），
   展示形态 `0.2.0+a0ff2ca`（SHA 仅供排查，不参与比较）。
3. tarball 内含 VERSION 文件（= agent 包版本 + SHA）；**hub 基线 = 自己下发的 tarball 的 VERSION**。
4. 比较语义：agent < 基线 → 落后（推送/手动升级）；== → 最新；**> → 本地开发版（不推送，防降级）**。

## 4. 可见性（Agents 页）

- 版本列 + 状态徽章：`最新 / 落后待升级 / 已下发 / 等待任务完成 / 升级中 / 升级失败 / 本地开发版 / 需手动升级`。
- 检测时机：hello 接入自动核对（gateway 已落库 agents.version），零新增轮询。
- hub 侧 `agents.upgrade_state` 列（新增）驱动徽章；状态迁移由 §6/§8/§9 帧与操作驱动。

## 5. 推送能力声明（caps）

- hello 帧新增**可选**字段 `caps: string[]`（如 `["upgrade"]`）：新 agent 声明，旧 agent 没有。
- hub 以 caps 判定「可推送 / 仅手动」——机器判定靠能力声明，不靠版本算术（版本只用于排序与展示）。
- `.strict()` schema 两端同步（shared 先行，不变量 #3）；可选字段对旧 agent 向后兼容。
- 已知能力（shared `AGENT_CAPS`）：`upgrade`（推送升级/取消回滚）、`inject`（执行中指令注入，T-δ）、
  `cache_clear`（附件缓存清除，T-113）、`managed`（Manager 托管形态，T-136——纯展示语义：hub 只
  持久化/透出，Agents 页据此渲染「Manager 托管/独立运行」徽章并做机器归组，不驱动任何行为分支）。

## 6. 推送升级（帧与流程）

帧设计（client-connection.md §6 穷举同步，照 fcfa13e chat 帧先例）：

| 帧 | 方向 | 载荷 | 语义 |
|----|------|------|------|
| `upgrade` | hub→agent | `{version, src, sha256, force?}` | 推送升级指令；force=true 为强制升级（§8） |
| `upgrade_accepted` | agent→hub | `{version}` | 已受理，开始 drain |
| `upgrade_deferred` | agent→hub | `{running:[publicId], chat:n}` | 等待在跑工作完成 |
| `upgrade_done` | agent→hub | `{version}` | 升级完成，即将重启重连 |
| `upgrade_failed` | agent→hub | `{stage, error}` | stage: download/verify/swap/deps/rollback/restart |

流程：hello 检出落后 → `upgrade_state=pushed` + **派发候选排除** → 下发 `upgrade` 帧 →
agent 受理（`pending-upgrade.json` 持久化）→ drain（§10）→ 执行升级（§10 核心模块）→
重启重连 → hello 上报新版本 → 状态回「最新」。

对账与防死锁（2026-12-26 修复）：`pushed` 是唯一「hub 已发帧、无 agent 回执」的状态——
重连仍落后即 hello **重推**（帧丢失/agent 侧忽略的自校准出口；agent 侧幂等：同版忽略且由
resumeOnStartup 自愈、新版接管替换）。`accepted/draining` 有 agent 回执 → 不重推不打扰
（pending 持久化保证终局；卡死极端情况走 §8 force-upgrade 人工出口）。agent 侧 pending 守卫
只忽略**同版/更旧**帧——残留 pending 不再拦下更新版本推送（旧守卫曾致「hub 等回执 ↔ agent
等推送」互等死锁，靠 force-upgrade 解开）。升级完成后 pending 必清（内存+盘；先清盘再发
done 的抗崩溃顺序；清盘失败只记日志不翻整局，残留文件由下次启动幂等守卫重试清）。

安全：token 鉴权 WS 通道；tarball 下载 sha256 校验；`insertAuditLog` 记录推送
（action=`agent_upgrade_push`，target=agent_id）；永不降级。
不支持 caps 的旧 agent → UI 给可复制的**手动升级指令**（§10 入口 A）。

## 7. 回滚核心模块（两个消费方共享）★

输入：workdir + 该任务执行前基线树（git.ts 既有快照机制）。步骤：

1. **未提交变更**：工作树恢复至基线树（`.taskrelay/` 排除出回滚范围，不变量 #7）。
2. **执行期间产生的提交**：仅本地 → reset 至基线；**已被 auto-commit/执行器 push →
   `git revert` 相关提交后 push（绝不改写历史）**。
3. **结果上报**：成功/失败 + 摘要写入任务线程事件 + 审计日志（详情页回滚状态的数据源）。
4. **失败语义**：报 rollback_failed 及原因，由调用方决定后续——强制升级：中止升级（旧代码继续跑）；
   看板：任务已取消，回滚失败浮出人工介入。

消费方：§8 强制升级（升级前置清理）；§9 看板「取消并回滚」（用户主动发起，独立价值）。

## 8. 强制升级（人工决断 + 回滚闭环）★用户决策

场景：drain 等待过久（任务在跑数小时），管理员在 UI 点「强制升级」→ 确认框列出受影响在跑任务 →
下发 `upgrade{force:true}`：

1. agent 中断在跑 executor 进程；
2. hub 复用 cancelTask：running → cancelled（主表合法迁移）+ cancel 帧（既有 WS 路径）；
3. **回滚本次任务的更改**（§7 模块）：工作树恢复基线，已推送提交 revert；
4. 回滚失败 → 中止升级，`upgrade_failed{stage:'rollback'}`，旧代码继续运行；
5. 回滚完成后才换包重启（§10）。

强制期间在跑的聊天轮次同样中断（对话历史在 hub 侧零丢失，升级完成后用户可继续提问）。

**回滚范围对账（2026-12-26 孤儿执行态事故修复）**：帧 `tasks` = hub 被取消任务集（§8.2 查询
running/waiting_confirm，零命中 → 空集 → agent 侧视为缺省）。agent 回滚范围裁定（`force-scope.ts`）：

- 帧 `tasks` 非空 → 范围 = 帧 tasks（精确制，范围外持久化条目不扫不滚）；
- 帧 `tasks` 缺省/空 → 范围 = **活动申报源**（runningExecutions ∪ questionTasks，与 hello
  `running_tasks` 三源申报同源，过滤 chat- 轮次）——**active-tasks.json 持久化残留绝不是回滚
  范围源**：盘上在活动但非活动的条目 = hub 不知的孤儿（zombie_interrupt 只推用户不通知 agent /
  daemon 重启遗留 / 终态清理漏网），排除出回滚范围并就地清理（日志 `stale persisted active
  state ... pruned, NOT rolled back` 附 id）；
- 回滚完成的每个任务就地清理本地活动状态（与 §9 cancel+rollback 清理成对——防下次强制升级
  重复回滚 / answer 路径陈旧接续 run；事故中 T-49 两次被强制升级重复"回滚"即此复发路径）；
- **可观测性**：回滚日志附任务 id、逐项结果与范围来源（`force upgrade: N interrupted task(s)
  rolled back [scope=frame-tasks|live-fallback]: <id> → <摘要>; …`；零对象 → `no task(s) to
  roll back (scope=…)`）——旧版仅计数，无法定位回滚了哪个任务（本次事故的排查障碍）。

## 9. 看板拓展：取消并回滚 ★用户拓展决策

价值：回滚机制不依赖升级通道、独立可用——用户发现任务跑偏，一键取消 + 工作区恢复到执行前状态。

- **入口**：看板卡片 / 任务详情页取消确认框加「同时回滚本次任务的更改」复选框
  （仅 running / waiting_confirm 显示；pending / assigned 未执行无更改，普通取消）。
- **流程**：复用 cancelTask + cancel 帧扩展 `rollback:true`（shared 先行，可选字段向后兼容；
  旧 agent 无 caps → hub 隐藏复选框并提示「agent 版本过旧，不支持回滚」）。
- **agent 侧**：中断 executor → §7 回滚模块 → 结果写任务线程事件（详情页时间线可见）。
- **确认框**：一期为警示文案（说明将恢复至执行前基线、已推送提交将被 revert）；
  变更摘要预览（`rollback_preview` 帧，agent 按需 `captureChanges` 回传文件清单）列三期打磨。
- **终止态任务（done/failed）回滚更改**：风险更高（时间流逝/可能已推送/可能已人工介入），
  列未来开放问题，不做。

## 10. drain 门禁与升级执行

**drain 门禁（绝不打断在跑工作）★用户要求**：

- 停止领新活：hub 在 upgrade_state=pushed/upgrading 时派发候选排除该 agent；agent 侧 drain 期不发起新执行。
- drain 期 `chat_assign` → 回 busy（复用 chatErrorText.busy），前端/用户稍后重试。
- 等待全部在跑任务进程 + 在跑聊天轮次进程退出（默认无限等待；UI 显示「等待任务 T-xx 完成中」）。
- `pending-upgrade.json` 持久化（原子写 + 启动重载，ActiveStateStore 先例）——drain 中 agent
  收到重启信号（崩溃/重启机器/手动），deferred 不丢，重启后继续等空闲。
- **聊天会话无需保存/恢复**：会话本体在 hub 侧（chat 表 + 消息），agent 重启对话零丢失；
  任务在跑态已有 ActiveStateStore + hub 对账兜底，drain 模型下本就不会在任务执行中重启。

**升级执行核心模块（一份实现、两个入口，`packages/agent/src/upgrade.ts`）**：

- 入口 A（手动，太旧不支持推送的 agent）：UI 复制指令 → 安装器 `--upgrade` 幂等模式
  （检测已有安装 → 保留 confDir → 以下步骤）。
- 入口 B（推送）：agent upgrade 帧处理器。

步骤：下载 tarball（token 鉴权，同安装通道）→ sha256 校验 → 解压 staging →
**原子 dist 换**（dist → dist.new → rename；旧 dist → `dist.old` 保留）→
**lockfile 有变或 deps 标记不一致才 `npm ci`**（T-96）→
平台重启（Linux `systemctl --user restart taskrelay-agent` / macOS `launchctl kickstart -k` /
Windows schtasks end+start）→ 重连上报新版本。

**deps 阶段细节（T-96，2026-12-26）**：

- **npm 定位链**：systemd --user 单元 PATH 精简（不含 nvm bin），裸 `spawnSync('npm')` 同秒 ENOENT
  （2026-12-26 Task_Relay agent 实例：帧里只剩 "npm ci failed"，此前升级成功全靠「lock 无变跳过」蒙混）。
  修复 = **优先与 node 同目录找 npm**（`join(dirname(process.execPath), 'npm')`，Windows 为 `npm.cmd`；
  nvm/官方安装均成立），存在才用之，否则回落 PATH 裸命令（Windows shell 路径引号包裹）。
- **deps 标记幂等**：npm ci 成功后写 `node_modules/.taskrelay-deps-lock`（内容 = package-lock.json
  sha256，随 node_modules 同生共死，不碰 confDir）；免装判定从「lock 字节相等」改为「lock 哈希 ==
  标记哈希」——**失败重试（lock 已同步但标记缺失/不匹配）必重装**，堵住「带旧 node_modules 重启」
  的幂等隐患；旧安装树无标记视为需装（一次性补装，可接受）。
- **失败输出采集**：npm ci stdio 由 inherit 改 pipe，失败时截取 spawn 错误（如 ENOENT）+ stdout+
  stderr 合并**尾部 ≤2KB** 拼入 error → `upgrade_failed` 帧透传 hub（`upgrade_state_json`，
  shared TEXT_MAX=64KB 充裕）→ UI tooltip 可见真实报错；agent 本地日志同步记录尾部。

**deps 阶段根治（2026-12-26 事故复盘 · 三管齐下，agent 0.3.14）**：

事故：本机 0.3.11→0.3.12 强制升级换包成功但 deps 阶段失败——运行中 0.3.11 旧代码在受限 PATH 下
裸 spawn npm ENOENT（正是 T-96 修复的 bug），重试仍走内存中同一份旧代码永远无法自愈（鸡生蛋自锁，
须人工 `npm ci --ignore-scripts` + 重启解除）；Raisethink 实例同版成功因 lockfile 无变跳过 deps。
根治三件套：

1. **tarball 清单裁剪**（`deploy/trim-agent-lockfile.mjs`，镜像 builder 阶段运行，allinone/hub
   双形态同构）：tarball 清单从「仓库根完整四 workspace lockfile（496 条目）」收敛为
   **agent+shared 生产依赖闭包**（118 条目：root package.json 仅两 workspace + 闭包 lockfile +
   workspace 清单剥 devDeps——npm ci sync 检查是结构性的，三者缺一不可，npm 11.17 实测；平台可选
   二进制全保留、npm ci 按目标机选取）。效果：lockfile 只在 agent/shared 自身依赖变化时才变 →
   **deps 阶段默认跳过**；首次升级到裁剪版跑一次 npm ci（旧标记=完整 lock 哈希 ≠ 新 lock 哈希，
   T-96 标记语义天然收敛），此后全跳过。不可解析的非可选依赖边 → 抛错中断构建（绝不下发坏 tarball）。
2. **deps 失败 `--ignore-scripts` 降级**：installDeps 三级阶梯 = 主命令 → 裸 ci → `ci --ignore-scripts`。
   安全论证（lockfile 核验 + 实测）：闭包 118 条目**零 hasInstallScript**——降级不改变 agent 运行时
   所需产物；better-sqlite3 等原生模块是 hub 专属依赖、不在闭包内，agent 机不运行 hub；降级树经
   完整模块图导入实测（ws/zod/shared/sdk/runner.js 全部可加载）。降级成功记 NOTE 日志 + 标记照常写。
3. **resumeOnStartup 幂等守卫细化（重试收敛）**：旧守卫「installed ≥ pending → 清」会把「换包成功但
   deps 失败」误判为已完成（dist/version.json 已报新版）。现同版本**且 deps 标记一致**才清；同版但
   标记缺失/不匹配 → 以盘上已换入的新 dist 重跑升级（重启后由新代码收敛 deps）；ahead（本地开发版）
   → 防降级照清。组合效果：**任何一次重启即可收敛 deps 失败的升级**，无需人工干预；force 帧接管
   仍是管理员侧兜底。

失败可见性不变：三级阶梯输出全部采集拼入 `upgrade_failed.error`（尾部 ≤2KB）→ `upgrade_state_json`
→ AgentsPage tooltip（T-96 语义保持）；帧结构不变（shared/hub/web 零改动）。
实测记录（2026-12-26，npm 11.17）：旧树→裁剪版首升（真实 npm ci 4s，闭包落位 + 标记写入）→
二次升级跳过 deps → 运行时导入通过；`ci --ignore-scripts` 降级树导入通过；未裁剪 root + 裁剪
lockfile / 清单留 devDeps + 裁剪 lockfile 均 EUSAGE（三项裁剪必要性的负向对照）。

**deps 阶段 PATH 增强（2026-12-26 第二十五次发版事故 · agent 0.3.16）**：

事故：T-100 定位链生效（npm 能被找到）后本机（WSL）发版升级暴露新失败面——真实 npm 是
`#!/usr/bin/env node` 脚本，内核解析 shebang 时 `env` 按**继承 PATH** 找 node；本机 node 装在
`~/.local/opt/node/bin`（不在 systemd daemon 受限 PATH 内）→ `/usr/bin/env: 'node': No such file
or directory`，npm 启动即挂；三级阶梯（含 `--ignore-scripts` 降级）全部同样失败——npm 本体根本没
跑起来，降级无从救起。Raisethink 机器 node 在系统路径故无感。

修复 = `buildDepsEnv`（upgrade.ts）：installDeps 构造子进程 env 时把 `dirname(process.execPath)`
（运行中 node 的目录必含 node）与 npm 所在 bin 目录（去重）前置入 PATH，原 PATH 条目保留在后；
win32 分隔符 `;`、键名沿用 base env 现有大小写（Path/PATH）、按目标平台取 path 语义
（`path.win32`/`path.posix`，host≠target 测试场景仍正确）。三级阶梯共用同一 spawnOpts
（单一构造点；入口 A 安装器 --upgrade / 入口 B 推送同获修复）。实测 A/B（本机活体）：
`env -i PATH=/usr/bin:/bin` 受限环境下修复前副本三级全败（error 与发版实录逐字一致），修复后
真实 npm ci 完成（第 1 级 --workspace 失败 → 第 2 级裸 ci 成功）+ 完整 PATH 对照组成功。

confDir（config.json / .env / settings.json）**升级不触碰**——配置零迁移。

**版本判定统一 + resume 重试上限（2026-12-26 午间事故 · pending 0.3.15+c19d379 重启循环）**：

事故：本机安装树无 VERSION 文件、旧 dist 无 version.json → `readInstalledVersion` 得 undefined →
resume 自检「版本不可解析」无条件重跑升级；swap 成功但 deps 挂（上一节 PATH 事故，tarball 内代码
尚无修复）→ pending 保留 → 每次重启重跑重发 `upgrade_failed`，把 hello 对账刚清的 hub `upgrade_state`
又打回 failed——重启循环、状态抖动。三处根治：

1. **VERSION 文件落盘统一（根治①）**：`performUpgradeCore` 换包后把 staged 根 `VERSION`（构建期与
   dist/version.json 同源生成）拷贝到安装树根（入口 A/B 共用；尽力而为，缺失/失败只记日志）。
   安装器 `--src` 模式 tarball 根含 VERSION，解压即落盘（既有行为）。
2. **版本读取链统一（根治②）**：`readInstalledVersion`（resume 自检/upgrade_done 报版）与
   `readVersionInfo`（hello 上报）同链 = `dist/version.json` → 安装树根 `VERSION`（x.y.z[+sha] 原样）
   → `packages/agent/package.json`（裸核心版本，旧树回落）。配合既有 `compareVersionCores`（忽略
   +sha）：裸 0.3.15 vs pending 0.3.15+c19d379 判**核心相等**——后缀差异不再触发误重试；hello
   即使 dist 缺 version.json 也经 VERSION 带后缀上报。
3. **resume 重试上限（根治③）**：pending 记录新增 `resume_attempts`（连续重跑计数）与
   `last_failure{stage,error}`（sendFailed 随 pending 持久化）。resume 重跑只计**持久性失败**
   （deps/swap——包已换入，重跑必走同一路径）；transient（download/verify）中断计数清零（自愈
   原语义保留）。计数达 `MAX_RESUME_ATTEMPTS=3` → 停止重试：清 pending + 发**一帧**
   `upgrade_failed`（stage 如实取最后失败）置 hub failed 后状态安定；恢复 = 更新版本推送
   （onUpgradeFrame 新记录计数清零）或人工干预。tarball 自带 deps bug 时不再每次重启空转。

## 11. 失败与回滚语义

- 任一步失败 → `upgrade_failed{stage}` UI 浮出 + 审计日志；旧代码继续运行（dist.old 不删）。
  deps 阶段 error 携带 npm 输出尾部（≤2KB，T-96）——UI tooltip 直接可见真实报错，不再只报
  "npm ci failed" 空壳。
- 人工恢复：重跑手动升级指令（幂等）或 dist.old 恢复。
- deps 失败收敛路径（2026-12-26 根治）：pending 保留 → **任何一次重启**由 resumeOnStartup 以盘上已
  换入的新 dist 重跑（守卫要求同版且 deps 标记一致才判「已应用」，「换包成功但 deps 失败」不再误判）
  → 三级阶梯 `--ignore-scripts` 降级兜底；hub 侧强制升级帧为管理员兜底。stage/error 可见性保持。
  重跑有上限（`MAX_RESUME_ATTEMPTS=3`，只计 deps/swap 持久性失败）：tarball 自带 bug 时达限即停 +
  一帧 failed 置状态，不再每次重启空转打回 hub 状态（§10「版本判定统一 + resume 重试上限」）。
- 自回滚（新 dist 启动崩溃循环 → 自动换回 dist.old）→ 三期；签名分发 → 衔接 Phase 5 既有规划
  「Agent 签名自更新」（README 威胁模型「自更新未签名」注记在此之前不变）。

## 12. 分期与验收

- **一期 — 可见性 + 手动路径**：版本构建注入 / tarball+镜像 VERSION / AgentsPage 版本列与状态徽章 /
  幂等安装器（--upgrade）/ 手动升级指令 UI / 发布 runbook bump 纪律（脚本自检警告）。
  验收：UI 能区分最新/落后；Agent #1 经手动路径升级到最新版（解锁需求沟通聊天）。
- **二期 — 回滚模块 + 看板 + 推送闭环**：§7 回滚模块 → §9 看板取消并回滚（独立价值，可先行上线）→
  §5/§6 caps+帧+自动推送 + §8 drain/强制。
  验收：看板取消回滚实测（工作区干净恢复 + 已推送提交 revert）；带 agent 改动的发版 →
  在线 agent 自动升级无人工；强制升级取消+回滚闭环；tp- conform 测试绿。
- **三期 — 打磨**：自回滚 / 升级历史 UI / 自动推送开关 / rollback_preview 变更预览 /
  终止态任务回滚（开放问题）。

## 13. 边界情况与开放问题

- 升级重启窗口的帧：既有断线缓冲/对账语义覆盖（hello 报 running_tasks，hub 对账）。
- 一机多 agent：安装器目录固定（~/.taskrelay-agent），多 agent 隔离需另设计（开放问题）。
- 版本 bump 纪律靠 runbook + 脚本自检，非代码强制（发布硬门禁列三期评估）。
- WSL Agent #1（本机，可能承载在跑会话）：drain + 强制语义已覆盖；一期首个实操对象。
- 旧 agent 收到新帧（upgrade / cancel+rollback）：按既有 unknown-frame 语义忽略；
  hub 对无 caps agent 隐藏相应入口 → 不产生半态。

## 14. 测试策略

TDD 全程；覆盖率门槛 80/75/80/80 不变；新帧先走 shared 单一事实源（不变量 #3）；
协议扩展照 fcfa13e chat 帧先例（§6 穷举 + tp- conform 同步）；
drain/回滚/强制为重点测试对象（假 executor 进程 + 真 git 仓库 fixture：
执行中提交 / 已推送提交 / 脏 workdir / 执行器自行 push 场景）。