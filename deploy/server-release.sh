#!/usr/bin/env bash
# =============================================================================
# TaskRelay 服务器端一键发版（在生产服务器 47.94.48.220 上执行）
# =============================================================================
# 链路：拉取版本标签 → 构建 all-in-one 镜像（编译打包在镜像 builder 阶段内）
#       → 推送私仓 → 重新拉取镜像 → 重建容器 → 健康验证。
# 即 docs/deploy-allinone.md §2–§4 发布机流程在服务器本机的等价执行：
#   - 宿主机只需 git + docker + curl，**无需 node**——npm ci/tsc/vite 编译打包
#     全部发生在镜像 builder/proddeps 阶段内；
#   - 镜像双标签 latest + 根 package.json 版本（与私仓既有约定一致）；
#   - 容器重建委托 ~/taskrelay/run-taskrelay.sh（内存护栏/loopback/JWT env/
#     数据卷的单一事实源，避免两处维护 run 参数漂移）。
#
# 发版契约（先打标签、后部署——部署产物 = 被标签钉死的代码）：
#   1) 发布驱动端（任意有 push 权限的机器）给发布提交打标签并推送：
#        git tag release-<agent包版本>+<短SHA> <发布提交> && git push origin <标签>
#      标签名与容器 VERSION 一致（如 release-0.3.5+eeb7101），每次发版唯一——
#      agent 版本不变的连续发版靠 SHA 后缀区分（git 标签不可变，勿复用旧名）。
#   2) 服务器执行本脚本：默认取**最近创建**的 release-* 标签构建；
#      显式指定任意 ref（标签/分支/sha）：TAG=<ref> bash deploy/server-release.sh
#
# 用法（服务器）：
#   cd ~/codeRepositories/task_relay && bash deploy/server-release.sh
#   建议后台执行并盯日志（2 核机构建约 20–40 分钟）：
#   nohup bash deploy/server-release.sh > /tmp/server-release.log 2>&1 & tail -f /tmp/server-release.log
#
# 环境变量覆盖（均可选）：
#   TAG=                      显式发布 ref（默认最近创建的 release-* 标签）
#   REGISTRY=127.0.0.1:5000   私仓地址（服务器端必须走回环：EIP hairpin 黑洞）
#   BUILD_MEMORY=1g           构建容器内存护栏（主机 1.7GB 无 swap；best-effort，docs §9）
#   MIRROR=docker.1ms.run/library  Docker Hub 镜像源前缀（基镜像拉取；本网络直连黑洞）
#   EXPORT_DIR=/tmp/taskrelay-release-export  干净导出目录（git archive，可溯源）
#
# 前置条件：
#   - 本仓库已 clone 且 GitHub SSH key 已配置（git@github.com:LC-Code/task_relay.git）
#   - 发布提交已在 GitHub 打上 release-* 标签（或显式传 TAG）
#   - docker 可用；本机私仓（registry:2）运行中；~/taskrelay/run-taskrelay.sh 存在
#   - 质量门（测试/覆盖率）与 bump 自检（release-check.mjs）都在发布驱动端
#     （打标签前）完成——服务器宿主无 node、slim node 镜像无 git，不在服务器跑
# Runbook：docs/deploy-allinone.md §9（服务器端一键发版）
# =============================================================================
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
REGISTRY="${REGISTRY:-127.0.0.1:5000}"
IMAGE="$REGISTRY/taskrelay"
BASE_IMAGE="node:24-bookworm-slim"
MIRROR="${MIRROR:-docker.1ms.run/library}"
BUILD_MEMORY="${BUILD_MEMORY:-1g}"
EXPORT_DIR="${EXPORT_DIR:-/tmp/taskrelay-release-export}"
RUN_SCRIPT="$HOME/taskrelay/run-taskrelay.sh"
CONTAINER="taskrelay"

log() { printf '\n==> [%s] %s\n' "$(date '+%F %T')" "$*"; }
die() { printf '\nERROR: %s\n' "$*" >&2; exit 1; }

cd "$REPO_ROOT"

# ---------------------------------------------------------------- 0. 前置检查
log "0/5 前置检查"
command -v git    >/dev/null 2>&1 || die "git 不可用"
command -v docker >/dev/null 2>&1 || die "docker 不可用"
command -v curl   >/dev/null 2>&1 || die "curl 不可用"
docker info >/dev/null 2>&1       || die "docker daemon 不可达"
git rev-parse --is-inside-work-tree >/dev/null 2>&1 || die "$REPO_ROOT 不是 git 仓库"
curl -sf --max-time 5 "http://$REGISTRY/v2/" >/dev/null || die "私仓 http://$REGISTRY 不可达"
free -m | sed -n '2p' | awk '{printf "    主机内存: total %sMB / available %sMB\n", $2, $7}'

# ---------------------------------------- 1. 拉取标签 → 解析发布 ref → 干净导出（可溯源）
log "1/5 拉取标签并解析发布 ref → 干净导出 $EXPORT_DIR"
export GIT_TERMINAL_PROMPT=0
export GIT_SSH_COMMAND="${GIT_SSH_COMMAND:-ssh -o BatchMode=yes}"
git fetch origin --prune --tags
if [ -n "${TAG:-}" ]; then
  RELEASE_REF="$TAG"
  log "    使用显式 TAG=$TAG"
else
  mapfile -t RELEASE_TAGS < <(git tag -l 'release-*' --sort=-creatordate)
  RELEASE_REF="${RELEASE_TAGS[0]:-}"
  [ -n "$RELEASE_REF" ] || die "origin 上无 release-* 标签——请先在 GitHub 打标签再发版：
    git tag release-<agent包版本>+<短SHA> <发布提交> && git push origin <标签>
  （或显式指定：TAG=<ref> bash deploy/server-release.sh）"
fi
git rev-parse -q --verify "${RELEASE_REF}^{commit}" >/dev/null \
  || die "发布 ref 不存在: $RELEASE_REF（先 git fetch origin --tags 再试）"
RELEASE_SHA="$(git rev-parse "${RELEASE_REF}^{commit}")"
RELEASE_SHORT="$(git rev-parse --short "$RELEASE_SHA")"
# 标签落后生产分支仅警告不阻断（允许有意发布旧 ref，如回滚重发/hotfix）；
# 对照基准缺省 origin/production（发版只认生产分支晋升），不存在则退回 origin/main
BEHIND_BASE="origin/main"
git rev-parse -q --verify origin/production >/dev/null 2>&1 && BEHIND_BASE="origin/production"
BEHIND="$(git rev-list --count "${RELEASE_SHA}..${BEHIND_BASE}" 2>/dev/null || echo 0)"
if [ "$BEHIND" != "0" ]; then
  log "    WARN: $RELEASE_REF 落后 $BEHIND_BASE $BEHIND 个提交——若非有意（漏晋升 production），请先快进 production 再打标签"
fi
log "    发布 ref: $RELEASE_REF → $(git log --oneline -1 "$RELEASE_SHA")"
rm -rf "$EXPORT_DIR" && mkdir -p "$EXPORT_DIR"
git archive "$RELEASE_SHA" | tar -x -C "$EXPORT_DIR"

# ------------------------------------------- 2. 基镜像（镜像源拉取；直连 Docker Hub 黑洞）
log "2/5 基镜像 $BASE_IMAGE"
if ! docker image inspect "$BASE_IMAGE" >/dev/null 2>&1; then
  log "    本机缺失 → 经镜像源 $MIRROR/$BASE_IMAGE 拉取"
  timeout 900 docker pull "$MIRROR/$BASE_IMAGE" || die "镜像源拉取失败/超时（可用 MIRROR=<前缀> 覆盖）"
  docker tag "$MIRROR/$BASE_IMAGE" "$BASE_IMAGE"
fi

# --------------------- 3. 构建镜像（编译打包在 builder 阶段内；BUILD_SHA 注入 agent VERSION）
VER="$(sed -nE 's/^[[:space:]]*"version":[[:space:]]*"([^"]+)".*/\1/p' "$EXPORT_DIR/package.json" | head -1)"
[ -n "$VER" ] || die "无法从 $EXPORT_DIR/package.json 解析 version"
log "3/5 构建镜像: BUILD_SHA=$RELEASE_SHORT 标签=$IMAGE:latest,$IMAGE:$VER 内存护栏=$BUILD_MEMORY"
docker build \
  --progress=plain \
  -f "$EXPORT_DIR/deploy/Dockerfile.allinone" \
  --build-arg "BUILD_SHA=$RELEASE_SHORT" \
  --memory "$BUILD_MEMORY" --memory-swap "$BUILD_MEMORY" \
  -t "$IMAGE:latest" -t "$IMAGE:$VER" \
  "$EXPORT_DIR" \
  || die "镜像构建失败（若为 OOM：加大 BUILD_MEMORY 重试，如 BUILD_MEMORY=1200m）"

# ------------------------------------------------------------------ 4. 推送私仓
log "4/5 推送私仓: $IMAGE:latest + $IMAGE:$VER"
docker push "$IMAGE:latest"
docker push "$IMAGE:$VER"

# --------------------- 5. 重新拉取 + 重建容器（委托既有 run 脚本：护栏/env/卷单一事实源）
log "5/5 重建容器: 委托 $RUN_SCRIPT (pull→rm→run)"
[ -f "$RUN_SCRIPT" ] || die "缺少 $RUN_SCRIPT（服务器布局见 docs/deploy-allinone.md §3）"
sh "$RUN_SCRIPT"

# ------------------------------------------------------------------------ 验证
log "验证: health/digest/VERSION/health 端点"
health=""
for _ in $(seq 1 30); do
  health="$(docker inspect -f '{{.State.Health.Status}}' "$CONTAINER" 2>/dev/null || true)"
  [ "$health" = "healthy" ] && break
  sleep 2
done
[ "$health" = "healthy" ] || die "容器 60 秒内未 healthy: docker logs $CONTAINER --tail 50"

DIGEST="$(docker images --digests --format '{{.Digest}}' "$IMAGE:latest" | head -1)"
RUNNING="$(docker inspect -f '{{.Image}}' "$CONTAINER")"
VERSION_IN="$(docker exec "$CONTAINER" cat /opt/installer/VERSION)"
HEALTH_JSON="$(curl -sf --max-time 5 "http://127.0.0.1:8082/api/health")" || die "loopback health 端点失败"

log "发版完成 ✅"
cat <<EOF
  发布 ref     : $RELEASE_REF ($RELEASE_SHORT)
  发布提交     : $(git log --oneline -1 "$RELEASE_SHA")
  镜像 digest  : $DIGEST
  运行镜像     : $RUNNING
  Agent VERSION: $VERSION_IN
  健康端点     : $HEALTH_JSON
  健康状态     : $health
  构建导出目录 : $EXPORT_DIR（可删）
  回滚旧版     : 给旧提交打新标签（TAG=<旧提交> 重跑）或私仓旧 manifest 重打 latest
  后续观察     : hub 升级基线 = 本次 tarball VERSION；agent 落后会被推送升级，
                 经 Agents 页或 GET /api/agents 观察 upgrade_state
EOF