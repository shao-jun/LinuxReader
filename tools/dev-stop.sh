#!/usr/bin/env bash
# 停掉某个端口的 dev 实例（只匹配 dev 启动形式，不影响 /opt 安装版和试用版）。
# 用法：tools/dev-stop.sh [端口=9319]
set -uo pipefail
PORT="${1:-9319}"
pkill -f "node_modules/electron/dist/electron .*--remote-debugging-port=${PORT}" 2>/dev/null || true
sleep 1
if curl -sf --noproxy '*' "http://127.0.0.1:${PORT}/json/version" >/dev/null 2>&1; then
  echo "still up on $PORT"
  exit 1
fi
echo "stopped port $PORT"
