# All-in-one 单容器部署（发布形态）

> 发布链路：构建镜像 → 推送私有仓库（47.94.48.220:5000）→ 服务器拉取并 `docker run`。
> 两容器开发/测试形态（`deploy/docker-compose.yml`：hub + web）保留不动，本文只描述单容器发布形态。

## 1. 镜像结构

单镜像双进程（`deploy/Dockerfile.allinone` + `deploy/entrypoint.allinone.sh`）：

| 组件 | 监听 | 职责 |
|------|------|------|
| nginx（Debian 包） | **8082**（容器对外唯一端口） | web 静态资源（SPA 回退）+ `/api/`、`/install` 反代到 127.0.0.1:8080 |
| hub（node，PID 1） | 8080（仅容器内 loopback） | Fastify API + WS + 安装产物分发（/opt/installer） |

- nginx 配置：`deploy/nginx/allinone-main.conf`（主配置，pid 落 /tmp 适配非 root）+ `deploy/nginx/allinone.conf`（站点，派生自 web.conf：listen 8082、proxy_pass 改 loopback、移除遗留 /ws 段——实际 WS 路径 `/api/ws`、`/api/agent/ws` 均由 `/api/` 覆盖）。
- 日志：nginx access/error 软链至容器 stdout/stderr，`docker logs taskrelay` 可见全部日志。
- 运行用户：`node`（非 root）；`/data` 为数据卷挂载点（SQLite + 产物存储）。
- 故障语义：hub 崩溃 → 容器退出 → `--restart unless-stopped` 拉起；nginx 意外退出 → 容器不退出但 HEALTHCHECK（8082 全链路：静态首页 + /api/health）标 unhealthy，需人工 `docker restart`。
- 应用代码零改动：与两容器版共用同一套 hub 构建与 nginx 规则，仅 runtime 层合并。

## 2. 构建与推送（发布机）

前置：发布机 docker `daemon.json` 的 `insecure-registries` 含 `47.94.48.220:5000`（WSL 已配置）。
基镜像走镜像源：本网络直连 Docker Hub 会黑洞（2026-12-24 实测 build 卡 55 分钟无进展、0.4% CPU），
与 §8 Caddy 同因——先 `docker pull docker.1ms.run/library/node:24-bookworm-slim` 再
`docker tag … node:24-bookworm-slim`，本地有镜像后 BuildKit 不再拉取，构建内 apt/npm 均可达。

**Agent 版本 bump 纪律（docs/agent-upgrade.md §3，发版必守）**：凡本次发版改动
`packages/agent` 或 `packages/shared` 代码，必须 bump `packages/agent/package.json` 版本（semver，
如 0.2.0 → 0.3.0）。版本在构建期注入（`BUILD_SHA` → agent `dist/version.json`，展示形态 `x.y.z+sha`），
tarball 内置 VERSION 文件，**hub 升级基线 = 自己下发 tarball 的 VERSION**——不 bump 则无法判定哪些
agent 落后（Agents 页徽章失准）。发布前跑自检脚本（一期仅警告不阻断）：

```bash
cd /home/lc/workspace/taskRelay
node deploy/release-check.mjs        # diff 触及 agent/shared 且版本未 bump → WARN（可传基线 ref 参数）

VER=$(node -p "require('./package.json').version")
SHA=$(git rev-parse --short HEAD)     # 构建期版本注入：镜像内 agent VERSION = agent 包版本+此 SHA

docker build -f deploy/Dockerfile.allinone \
  --build-arg BUILD_SHA="$SHA" \
  -t 47.94.48.220:5000/taskrelay:latest \
  -t 47.94.48.220:5000/taskrelay:$VER .

docker push 47.94.48.220:5000/taskrelay:latest
docker push 47.94.48.220:5000/taskrelay:$VER

# 发布后打 tag（下次 release-check 的基线；可选但建议）
git tag release-$VER && git push origin release-$VER
```

注：`.dockerignore` 已排除 node_modules/.git 等，构建上下文仅数 MB——容器内无仓库历史，
**不传 `--build-arg BUILD_SHA` 时 VERSION 退化为纯 `x.y.z`**（不影响比较语义，仅缺排查用 SHA）。
镜像包含未提交改动时以工作区为准——发布前建议先提交（发布镜像应可溯源）。

## 3. 服务器端部署（47.94.48.220，已部署 2026-12-21）

**公网入口：`https://47.94.48.220/`**（443，Caddy TLS 终结，见 §8）；taskrelay 容器只绑宿主机 loopback 8082。

服务器侧布局（`user@47.94.48.220`，SSH 免密；user 无免密 sudo）：

| 文件 | 说明 |
|------|------|
| `~/taskrelay/jwt-secret.env`（0600） | `HUB_JWT_SECRET=...`（openssl rand -hex 32 生成；勿入库勿回显；轮换见 architecture.md §6） |
| `~/taskrelay/run-taskrelay.sh`（0700） | 幂等部署/更新脚本：pull → rm -f → run（含内存护栏，见下；`-p 127.0.0.1:8082:8082` 仅 loopback） |
| `~/taskrelay/run-caddy.sh`（0700） | TLS 层幂等脚本（host 网络 443；证书/ACME 账户持久化在 caddy-data 卷） |
| `~/taskrelay/caddy/Caddyfile` | Caddy 站点配置（IP 证书要点见 §8，**default_sni 不可删**） |

**服务器拉镜像必须走 `127.0.0.1:5000`**：ECS 访问自身 EIP（47.94.48.220:5000）被公网 hairpin 黑洞——
实测 pull 挂死（rx 3KB/s 停滞）。registry:2 容器绑 0.0.0.0:5000，回环直达且秒级完成。
WSL 发布机推送则走 `47.94.48.220:5000`（insecure-registries 已配置）。

**资源护栏**（主机 1.7GB、**无 swap**，与 gupiao/registry 混部）：run 脚本带
`--memory=384m --memory-swap=384m` + `NODE_OPTIONS=--max-old-space-size=256`（taskrelay 稳态实测 ~75MB）。
教训：2026-12-21 无护栏部署曾触发主机内存耗尽（sshd/dockerd fork 卡死、nginx 仅存响应，重启才恢复）。
gupiao 是内存大头（重启后仍持续增长至 700MB+），建议后续为其设上限、加 swapfile 或迁走（需 root 操作）。

**首个管理员**：浏览器打开 `http://47.94.48.220:8082/` 注册第一个账号——引导规则
（`packages/hub/src/auth/routes.ts`）：库中无 admin 时首个注册用户自动为 admin+active。无需手动种库。

验证：
```bash
curl -s http://127.0.0.1:8082/api/health                    # {"status":"ok",...}（服务器本机，经 loopback）
curl -s https://47.94.48.220/api/health                     # 外网（TLS 全链路）
docker inspect -f '{{.State.Health.Status}}' taskrelay      # healthy
docker logs taskrelay --tail 20                             # nginx+hub 日志均入 docker logs
```
fuller 端到端（注册→审批→派单→WS→产物）：`node deploy/smoke.mjs http://47.94.48.220:8082`（需仓库 checkout + ws 模块）。

## 4. 升级发布

发布机按 §2 build+push 后，服务器一条命令：

```bash
ssh user@47.94.48.220 'sh ~/taskrelay/run-taskrelay.sh'
```

数据在命名卷 `taskrelay-data`，升级不丢；JWT 密钥不变 → 会话/agent token 不失效；秒级停启窗口。
回滚：把脚本中镜像 tag 改为旧版本（如 `:0.1.0`）后重跑。

**2026-12-24 起推荐**：服务器端一键发版 `deploy/server-release.sh`（§9）——标签驱动、
服务器本机 build+push+run 全链路；本节发布机（WSL）流程仍有效，作应急/对照路径。

## 5. Agent 接入（服务器 hub）

Web UI 创建 Agent 获取 `tr_` token 后，在目标机执行安装器（hub 下发链路同源）。
**推荐**：Web「Agents」页列表行「接入」→ 复制接入提示词 → 粘进目标机 Claude Code 会话自装
（弹窗支持单 Agent / 机器级 Manager 双形态，参数自动填充）；手动形态：

```bash
# 单 Agent（跨平台；hub 分发安装器，agent token 鉴权）。生产公网入口 = Caddy 443（TLS）；
# 8082 仅绑容器 loopback，外部目标机不可用（本机 all-in-one 示例才用 http://127.0.0.1:8082）
curl -fsSL -H "Authorization: Bearer tr_xxx" https://47.94.48.220/install.mjs -o /tmp/agent-install.mjs
node /tmp/agent-install.mjs --hub wss://47.94.48.220 --token tr_xxx \
  --project-id N --workdir DIR --src https://47.94.48.220

# 机器级 Manager（一机一装集中管 key 组，Linux only；T-134 起 hub 分发）
curl -fsSL -H "Authorization: Bearer tr_xxx" https://47.94.48.220/install/manager-install.sh -o /tmp/manager-install.sh
curl -fsSL -H "Authorization: Bearer tr_xxx" https://47.94.48.220/install/agent-src.tgz -o /tmp/agent-src.tgz
bash /tmp/manager-install.sh --hub wss://47.94.48.220 \
  --keys "label1=tr_xxx" --workdirs "label1=/home/u/proj" --src file:///tmp/agent-src.tgz
# key 生命周期：taskrelay-manager [--add-key <label> <token> | --remove-key <label>]（安装器装 ~/.local/bin shim；
# 详见 docs/client-connection.md §1.13）
```

既有连本地 hub 的 agent 不受影响（各连各的 hub）；迁移到服务器 hub 需在服务器侧重新建 Agent 并重新 onboarding。

## 6. 安全注记

- **TLS 已上线**（2026-12-21）：Caddy 443 + Let's Encrypt IP 证书（§8），taskrelay 只绑 loopback，明文 HTTP 入口已关闭。
  遗留项：无 HSTS（Caddy 未加，IP 站点意义有限）；agent token 同样走 HTTPS ✓。
- **限速语义（T-121 后）**：hub 已开 `trustProxy` 回跳谓词（按真实客户端 IP 分桶）+ 认证感知配额——
  持有效 JWT 的请求按 `u:<user_id>` 桶 600/分，无/坏 token 按 IP 桶 120/分（匿名防攻击保留）；
  `/api/agent/*` 独立 600/分、登录严格限速路由级覆盖不动。反代单桶共享问题（T-113 前）已消除。
- **数据备份**：SQLite WAL checkpoint 后文件级备份 `/data` 卷，runbook 见 docs/architecture.md §7。

## 7. 本地验证（不动现有 8080/8081 两容器栈）

```bash
docker build -f deploy/Dockerfile.allinone -t taskrelay-allinone:dev .
docker run -d --name taskrelay-test -p 127.0.0.1:8099:8082 \
  -e HUB_JWT_SECRET="$(grep '^HUB_JWT_SECRET=' .env | cut -d= -f2)" \
  -v taskrelay-test-data:/data taskrelay-allinone:dev
# 验证后清理
docker rm -f taskrelay-test && docker volume rm taskrelay-test-data
```

## 8. TLS 层：Caddy + Let's Encrypt IP 证书（2026-12-21 上线）

无域名场景用 **LE IP 地址证书**（2026 年已 GA）：短命证书（~160h）+ TLS-ALPN-01 验证（只需 443，无需 80）+ 自动续期。

架构：`taskrelay-caddy` 容器（host 网络，绑 443）→ 反代 `127.0.0.1:8082`（taskrelay loopback）。
证书与 ACME 账户持久化在 `caddy-data` 卷；续期由 Caddy 内置完成（容器常驻即可，无需 cron）。

**Caddyfile 三个关键点（踩过坑，勿删改）**：
1. `tls { issuer acme <LE目录URL> { profile shortlived } }` 必须**显式指定**——Caddy 默认 issuer
   不给 IP 签公网证书，会自动退回内置 local CA（日志特征 `"issuer":"local"`），浏览器不信任。
2. 全局 `default_sni 47.94.48.220` 必须配置——浏览器按 RFC 对 IP 访问**不发 SNI**，
   无 SNI 时 CertMagic 匹配不到 IP 证书，握手直接 `alert internal error`（curl/浏览器均失败）。
3. 站点地址用裸 IP（`47.94.48.220 { ... }`，issue #7399 验证过的形态）。

**镜像来源**：服务器本地 mirror（7htpccnv.mirror.aliyuncs.com）已停更（caddy:latest 只有 2.4.6，无 IP 证书支持）。
经 `docker.1ms.run/library/caddy:latest` 拉取（得 v2.11.9 ≥ 2.11.4 要求）后 re-tag 为 `caddy:2.11.9` 固定版本。
升级 Caddy 时同样走 1ms.run 前缀拉取；LE IP 证书支持要求 Caddy ≥ 2.11.4。

**运维**：
```bash
sh ~/taskrelay/run-caddy.sh                 # 幂等重建（证书在卷里，不重签）
docker logs taskrelay-caddy | grep -i obtain # 查看签发/续期记录
```
续期窗口由 LE 下发（证书到期前 ~3h），Caddy 自动完成；若连续续期失败（如 443 被安全组误关）会在日志报 error。
安全组 8082 规则可删除（宿主已只绑 loopback，公网本就不可达）；80 无需开放（TLS-ALPN-01 不用它）。

## 9. 服务器端一键发版（deploy/server-release.sh，2026-12-24 上线）

发版全链路在生产服务器本机执行（不再依赖 WSL 发布机）。服务器已 clone 仓库到
`~/codeRepositories/task_relay`（GitHub SSH key 已配），执行：

```bash
cd ~/codeRepositories/task_relay
nohup bash deploy/server-release.sh > /tmp/server-release.log 2>&1 & tail -f /tmp/server-release.log
```

链路：拉取标签 → 解析发布 ref → `git archive` 干净导出 → 基镜像（缺失时经
`docker.1ms.run` 镜像源拉取 re-tag，见 §2）→ 构建 all-in-one 镜像（BUILD_SHA 注入 +
构建容器内存护栏，默认 `BUILD_MEMORY=1g`）→ 推送私仓（127.0.0.1:5000，双标签
latest + 根 package.json 版本）→ 委托 `~/taskrelay/run-taskrelay.sh` 重建容器 →
验证 health/digest/VERSION。环境变量覆盖：`TAG` / `REGISTRY` / `BUILD_MEMORY` /
`MIRROR` / `EXPORT_DIR`。

**标签先行契约（部署产物 = 被标签钉死的代码）**：发布驱动端先在 GitHub 给发布提交
打标签并推送，服务器脚本再拉取构建：

```bash
git tag release-<agent包版本>+<短SHA> <发布提交> && git push origin <标签>
# 例：release-0.3.5+eeb7101——与容器 VERSION 一致、每次发版唯一；agent 版本不变的
# 连续发版靠 SHA 后缀区分（git 标签不可变，勿复用/强移旧名）
```

脚本默认取**最近创建**的 `release-*` 标签（`--sort=-creatordate`）；`TAG=<标签|分支|sha>`
显式覆盖。标签落后 origin/main 仅 WARN 不阻断（允许有意发布旧 ref，如回滚重发）。

**服务器环境边界**：宿主只有 git + docker + curl，**无 node**——编译打包全在镜像内
（builder/proddeps 阶段）；测试质量门与 `release-check.mjs` bump 自检都在发布驱动端
（打标签前）完成——slim node 镜像连 git 都没有，release-check 无法在容器内跑，
服务器脚本不含该步骤。

**运维注意**：
- 2 核机构建约 20–40 分钟，务必 nohup 后台执行盯日志；
- 主机 1.7GB 无 swap：`--memory` 为 best-effort 护栏（buildkit 尽力执行），构建 OOM
  时加大 `BUILD_MEMORY` 重试；根治仍建议加 swap / 给 gupiao 设限（§3，待用户决策）；
- 定期 `docker builder prune -f` 清理构建缓存（盘 40G，缓存随发版累积）；
- 回滚：`TAG=<旧提交>` 重跑（会给旧代码重新构建），或私仓旧 manifest 重打 latest。