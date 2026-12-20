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

```bash
cd /home/lc/workspace/taskRelay
VER=$(node -p "require('./package.json').version")   # 当前 0.1.0

docker build -f deploy/Dockerfile.allinone \
  -t 47.94.48.220:5000/taskrelay:latest \
  -t 47.94.48.220:5000/taskrelay:$VER .

docker push 47.94.48.220:5000/taskrelay:latest
docker push 47.94.48.220:5000/taskrelay:$VER
```

注：`.dockerignore` 已排除 node_modules/.git 等，构建上下文仅数 MB。
镜像包含未提交改动时以工作区为准——发布前建议先提交（发布镜像应可溯源）。

## 3. 服务器端部署（47.94.48.220:8082，已部署 2026-12-21）

服务器侧布局（`user@47.94.48.220`，SSH 免密；user 无免密 sudo）：

| 文件 | 说明 |
|------|------|
| `~/taskrelay/jwt-secret.env`（0600） | `HUB_JWT_SECRET=...`（openssl rand -hex 32 生成；勿入库勿回显；轮换见 architecture.md §6） |
| `~/taskrelay/run-taskrelay.sh`（0700） | 幂等部署/更新脚本：pull → rm -f → run（含内存护栏，见下） |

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
curl -s http://127.0.0.1:8082/api/health                    # {"status":"ok",...}（服务器本机）
curl -s http://47.94.48.220:8082/api/health                 # 外网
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

## 5. Agent 接入（服务器 hub）

Web UI 创建 Agent 获取 `tr_` token 后，在目标机执行安装器（hub 下发链路同源）：

```bash
node agent-install.mjs --hub ws://47.94.48.220:8082 --token tr_xxx \
  --project-id N --workdir DIR --src http://47.94.48.220:8082
```

既有连本地 hub 的 agent 不受影响（各连各的 hub）；迁移到服务器 hub 需在服务器侧重新建 Agent 并重新 onboarding。

## 6. 安全注记（HTTP 明文部署的已知边界）

- **无 TLS**：8082 为 HTTP 明文，JWT/agent token 公网可被嗅探。当前为 IP+端口直连形态；
  后续有域名建议按 `deploy/nginx/taskrelay.conf.template` 在宿主加 443 反代（证书+HSTS），容器端口改绑 127.0.0.1。
- **限速桶共享**：nginx 反代后 hub 见 `request.ip=127.0.0.1`（未开 trustProxy），全局 120/分桶所有用户共享——
  与两容器版现状一致，非本次引入；如需按真实 IP 限速，hub 侧开 Fastify `trustProxy` 后再收紧。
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