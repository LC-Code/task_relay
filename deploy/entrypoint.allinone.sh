#!/bin/sh
# TaskRelay all-in-one 容器入口：nginx（daemon）+ hub（前台 PID 1）
#
# 进程模型与故障语义：
# - hub 为 PID 1：崩溃/退出 → 容器退出 → --restart unless-stopped 拉起
# - nginx daemon 模式后台运行：配置校验失败即刻退出容器（fail fast）；
#   运行期 nginx 意外退出不会导致容器退出，但 HEALTHCHECK（:8082 全链路）会标 unhealthy
# - docker stop → SIGTERM 直达 node（PID 1）→ hub 优雅停机 → 容器停止 → 运行时回收 nginx
set -eu

: "${HUB_JWT_SECRET:?HUB_JWT_SECRET is required}"

NGINX_CONF=/etc/nginx/nginx-allinone.conf

# 配置校验失败时 nginx -t 非零退出，set -e 终止容器启动
nginx -t -c "$NGINX_CONF"
nginx -c "$NGINX_CONF"

exec node packages/hub/dist/index.js