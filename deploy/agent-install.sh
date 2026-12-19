#!/usr/bin/env bash
# TaskRelay Agent 一键安装（docs/task_list.md Phase 2 / PRD F9）
# 用法：sudo bash agent-install.sh --hub wss://hub.example.com --token tr_xxx --project-id 5 --workdir /home/u/proj [--user taskrelay]
set -euo pipefail

HUB="" ; TOKEN="" ; PROJECT_ID="" ; WORKDIR="" ; RUN_USER="${RUN_USER:-taskrelay}"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --hub) HUB="$2"; shift 2;;
    --token) TOKEN="$2"; shift 2;;
    --project-id) PROJECT_ID="$2"; shift 2;;
    --workdir) WORKDIR="$2"; shift 2;;
    --user) RUN_USER="$2"; shift 2;;
    *) echo "unknown arg: $1"; exit 1;;
  esac
done
[[ -n "$HUB" && -n "$TOKEN" && -n "$PROJECT_ID" && -n "$WORKDIR" ]] || { echo "usage: agent-install.sh --hub URL --token tr_x --project-id N --workdir DIR"; exit 1; }

# 1) Node >= 18.14.0
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
if [[ "$NODE_MAJOR" -lt 18 ]]; then
  echo "ERROR: Node >= 18.14.0 required (found $(node -v 2>/dev/null || echo none))"; exit 1
fi

# 2) 专用非 root 系统用户（security C1：bypass 模式 root 拒启动）
if ! id "$RUN_USER" >/dev/null 2>&1; then
  useradd --system --create-home --home-dir "/home/$RUN_USER" "$RUN_USER"
fi
if [[ "$(id -u)" -eq 0 ]]; then :; else echo "WARN: not root; user creation skipped"; fi

# 3) 安装 agent（npm ci + lockfile；禁 --omit=optional：平台原生 CLI 包 ~400MB）
AGENT_DIR="$(cd "$(dirname "$0")/.." && pwd)/packages/agent"
if [[ ! -d "$AGENT_DIR" ]]; then echo "ERROR: agent package not found at $AGENT_DIR (clone repo first)"; exit 1; fi
sudo -u "$RUN_USER" bash -c "cd '$AGENT_DIR' && npm ci --omit=dev 2>/dev/null || npm ci"

# 4) 配置（0600；token 经 stdin 传递不进 argv）
CONF_DIR="/home/$RUN_USER/.taskrelay"
sudo -u "$RUN_USER" mkdir -p "$CONF_DIR" && chmod 700 "$CONF_DIR"
printf '%s' "$TOKEN" | sudo -u "$RUN_USER" bash -c "umask 077 && cat > '$CONF_DIR/token.txt'"
TOKEN_VAL="$(sudo -u "$RUN_USER" cat "$CONF_DIR/token.txt")"
sudo -u "$RUN_USER" tee "$CONF_DIR/config.json" >/dev/null <<EOF
{
  "hub_url": "$HUB",
  "agent_token": "$TOKEN_VAL",
  "project_id": $PROJECT_ID,
  "allowed_workdirs": ["$(dirname "$WORKDIR")"],
  "max_concurrency": 1,
  "permission_mode": "bypass",
  "task_timeout_s": 3600,
  "max_budget_usd": 5.0
}
EOF
sudo -u "$RUN_USER" chmod 600 "$CONF_DIR/config.json"
rm -f "$CONF_DIR/token.txt"

# 5) Claude 认证 onboarding（PRD F9：SDK 不自动读 .env）
if sudo -u "$RUN_USER" test -n "${ANTHROPIC_API_KEY:-}"; then :; fi
echo "NOTE: 确保 $RUN_USER 进程环境含 ANTHROPIC_API_KEY（systemd EnvironmentFile，0600），或已完成 claude login。"
echo "      订阅 OAuth 登录对无人值守有风险（org_signin_ended 等启动拒绝）。"

# 6) WSL2 /mnt/c 可读性警告（security S-M9）
if grep -qE '^.*\s/mnt/c\s' /proc/mounts 2>/dev/null; then
  echo "WARN: /mnt/c 可读——Windows 侧凭据进入 executor 同用户爆炸半径，建议容器/沙箱部署或限制 workdir。"
fi

# 7) systemd 单元
SYSTEMD_SRC="$(dirname "$0")/systemd/taskrelay-agent.service"
if [[ -f "$SYSTEMD_SRC" ]]; then
  sed -e "s|@USER@|$RUN_USER|g" -e "s|@CONF@|$CONF_DIR/config.json|g" "$SYSTEMD_SRC" | sudo tee /etc/systemd/system/taskrelay-agent.service >/dev/null
  sudo systemctl daemon-reload && sudo systemctl enable --now taskrelay-agent
  echo "systemd service taskrelay-agent started."
else
  echo "WARN: systemd template missing; start manually: sudo -u $RUN_USER node $AGENT_DIR/dist/cli.js $CONF_DIR/config.json"
fi
echo "done."