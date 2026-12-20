#!/usr/bin/env bash
# Linux 便捷入口（仓库 checkout 模式）：转发跨平台安装器 agent-install.mjs
# 用法与参数见 agent-install.mjs（--hub/--token/--project-id/--workdir [--src URL] [--user]）
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
[[ -f "$DIR/agent-install.mjs" ]] || { echo "ERROR: agent-install.mjs not found next to this script"; exit 1; }
exec node "$DIR/agent-install.mjs" "$@"