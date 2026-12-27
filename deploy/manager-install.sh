#!/usr/bin/env bash
# TaskRelay 机器级 Manager 安装器（T-131 安装形态收敛；Linux systemd 目标机）。
#
# 一机装一次：Manager 集中持有本机 key 组（每个机器×项目注册一把独立 Agent key），
# 按 key 拉起/对账 worker（复用 agent 单 daemon cli.js），连接/凭据生命周期/升级统一治理。
#
# 用法：
#   manager-install.sh --hub ws://host:8082/api/agent/ws \
#     --keys "workstation-a=tr_xxx,workstation-b=tr_yyy" \
#     [--workdirs "workstation-a=/home/u/repos/p1,workstation-b=/home/u/repos/p2"] \
#     [--concurrency 2] [--permission bypass] [--timeout 21600] \
#     [--src https://hub/install/agent-src.tgz | --from-dir /path/to/packages/agent] \
#     [--no-service]
#
# 产物：
#   ~/.taskrelay/manager.json          —— 机器级配置（hub_url + defaults + keys）
#   ~/.taskrelay/manager-dist/         —— agent 包（worker 同包 dist/cli.js）
#   ~/.local/bin/taskrelay-manager     —— CLI shim（转发 manager-dist/manager.js；T-132 三命令入口）
#   systemd user unit taskrelay-manager（--no-service 跳过）
#
# key 生命周期（T-132 CLI，无需手改 JSON）：
#   taskrelay-manager                        查看状态（key 清单掩码 + worker 状态）
#   taskrelay-manager --add-key <label> <token>   添加/轮换 key（label 重复 = 覆盖；校验 + 备份 + 0600，
#                                                 写后探测有效性，401 即回滚报错；热加载自动拉起/重启 worker）
#   taskrelay-manager --remove-key <label>   删除 key（热加载优雅停对应 worker）
#   新 key 获取：Web Agents 页属主取回（明文只出现一次）。
#   project_id（worker 必需项）：CLI --add-key 经 install-config 探测自解析写入；本安装器手写
#   配置可省略——Manager 对账闭环（60s）自动回填自愈。
set -euo pipefail

HUB=""
KEYS=""
WORKDIRS=""
CONCURRENCY=1
PERMISSION="bypass"
TIMEOUT=21600
SRC=""
FROM_DIR=""
NO_SERVICE=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --hub) HUB="$2"; shift 2 ;;
    --keys) KEYS="$2"; shift 2 ;;
    --workdirs) WORKDIRS="$2"; shift 2 ;;
    --concurrency) CONCURRENCY="$2"; shift 2 ;;
    --permission) PERMISSION="$2"; shift 2 ;;
    --timeout) TIMEOUT="$2"; shift 2 ;;
    --src) SRC="$2"; shift 2 ;;
    --from-dir) FROM_DIR="$2"; shift 2 ;;
    --no-service) NO_SERVICE=1; shift ;;
    *) echo "ERROR: unknown arg $1" >&2; exit 1 ;;
  esac
done

[[ -n "$HUB" && -n "$KEYS" ]] || { echo "ERROR: --hub 与 --keys 必填" >&2; exit 1; }

CONF_DIR="$HOME/.taskrelay"
DIST_DIR="$CONF_DIR/manager-dist"
mkdir -p "$CONF_DIR"

# ---- agent 包就位：--from-dir（本地 checkout）优先于 --src（hub 下发 tarball） ----
if [[ -n "$FROM_DIR" ]]; then
  [[ -f "$FROM_DIR/dist/manager.js" && -f "$FROM_DIR/dist/cli.js" ]] || { echo "ERROR: $FROM_DIR/dist 缺 manager.js/cli.js" >&2; exit 1; }
  mkdir -p "$DIST_DIR"
  cp -r "$FROM_DIR/dist" "$DIST_DIR/"
elif [[ -n "$SRC" ]]; then
  TMP="$(mktemp -d)"
  curl -fsSL "$SRC" -o "$TMP/agent-src.tgz"
  mkdir -p "$DIST_DIR"
  tar -xzf "$TMP/agent-src.tgz" -C "$TMP"
  # dist 布局探测：npm pack 形态（package/dist）→ hub 分发 tarball 形态（packages/agent/dist）→ 裸 dist
  INNER="$TMP/package"
  [[ -d "$INNER/dist" ]] || INNER="$TMP/packages/agent"
  [[ -d "$INNER/dist" ]] || INNER="$TMP"
  [[ -d "$INNER/dist" ]] || { echo "ERROR: tarball 内未找到 dist（package/、packages/agent/ 或裸布局均不匹配）" >&2; exit 1; }
  cp -r "$INNER/dist/." "$DIST_DIR/"
  rm -rf "$TMP"
else
  echo "ERROR: --src 或 --from-dir 其一必填（agent 包来源）" >&2; exit 1
fi

# ---- manager.json 渲染（label/token 字符集受 Manager 校验 regex 约束，拼接安全） ----
KEYS_JSON=""
WD_MAP=""
IFS=',' read -ra PAIRS <<< "$KEYS"
for pair in "${PAIRS[@]}"; do
  label="${pair%%=*}"
  token="${pair#*=}"
  [[ "$label" =~ ^[A-Za-z0-9_.-]{1,64}$ ]] || { echo "ERROR: bad label $label" >&2; exit 1; }
  [[ "$token" =~ ^tr_[A-Za-z0-9_-]{20,}$ ]] || { echo "ERROR: bad token for $label" >&2; exit 1; }
  wd=""
  if [[ -n "$WORKDIRS" ]]; then
    IFS=',' read -ra WDS <<< "$WORKDIRS"
    for w in "${WDS[@]}"; do
      wl="${w%%=*}"; wp="${w#*=}"
      [[ "$wl" == "$label" ]] && wd="$wp"
    done
  fi
  [[ -n "$wd" ]] || { echo "ERROR: missing --workdirs entry for $label" >&2; exit 1; }
  [[ -n "$KEYS_JSON" ]] && KEYS_JSON+=", "
  KEYS_JSON+="{\"label\": \"$label\", \"agent_token\": \"$token\", \"allowed_workdirs\": [\"$wd\"]}"
done

cat > "$CONF_DIR/manager.json" <<EOF
{
  "hub_url": "$HUB",
  "defaults": {
    "max_concurrency": $CONCURRENCY,
    "permission_mode": "$PERMISSION",
    "task_timeout_s": $TIMEOUT
  },
  "keys": [$KEYS_JSON]
}
EOF
chmod 600 "$CONF_DIR/manager.json"

NODE_BIN="$(command -v node || true)"
[[ -n "$NODE_BIN" ]] || { echo "ERROR: node 不在 PATH（Manager/worker 需 node ≥20）" >&2; exit 1; }

# ---- CLI shim：taskrelay-manager 进 ~/.local/bin（bin 别名仅 npm install 形态有；安装形态需 shim 转发机器级 dist） ----
mkdir -p "$HOME/.local/bin"
cat > "$HOME/.local/bin/taskrelay-manager" <<EOF
#!/usr/bin/env bash
# TaskRelay 机器级 Manager CLI shim（manager-install.sh 渲染）：转发机器级 dist manager.js
exec "$NODE_BIN" "$DIST_DIR/manager.js" "\$@"
EOF
chmod +x "$HOME/.local/bin/taskrelay-manager"
case ":$PATH:" in
  *":$HOME/.local/bin:"*) ;;
  *) echo "hint: ~/.local/bin 不在 PATH——加入 shell profile 后可直接用 taskrelay-manager（或临时 node $DIST_DIR/manager.js）。" ;;
esac

# ---- systemd user unit（Manager 监督 worker；worker 升级换包自退 75 → Manager 全量重启） ----
if [[ "$NO_SERVICE" -eq 0 ]]; then
  UNIT_DIR="$HOME/.config/systemd/user"
  mkdir -p "$UNIT_DIR"
  cat > "$UNIT_DIR/taskrelay-manager.service" <<EOF
# TaskRelay 机器级 Manager systemd 单元（manager-install.sh 渲染）
[Unit]
Description=TaskRelay Manager (machine-level agent supervisor)
After=network-online.target

[Service]
ExecStart=$NODE_BIN $DIST_DIR/manager.js --daemon $CONF_DIR/manager.json
Restart=on-failure
RestartSec=5
Environment=HOME=$HOME

[Install]
WantedBy=default.target
EOF
  systemctl --user daemon-reload
  systemctl --user enable --now taskrelay-manager.service
  echo "systemd user service taskrelay-manager started."
fi

echo "Manager installed: $CONF_DIR/manager.json ($(grep -o '"label"' "$CONF_DIR/manager.json" | wc -l) key(s)); dist=$DIST_DIR"
echo "key 管理 CLI：taskrelay-manager（看状态）/ --add-key <label> <token>（加/轮换）/ --remove-key <label>（删）。"
echo "Web 重置 key 后：taskrelay-manager --add-key <label> <新token> 即轮换（旧 token 401 时 Manager 对账也会暂停该 worker 待新 key）。"