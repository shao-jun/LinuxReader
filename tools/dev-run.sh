#!/usr/bin/env bash
# 启动一个隔离的 dev 实例（LR_DATA/LR_PROFILE 都在 /tmp），完全脱离终端。
# 目的：终端调用立刻返回 0，Electron 在 setsid 里跑，失败也不会再弹「后台任务失败」。
#
# 用法：
#   tools/dev-run.sh [端口=9319] [名字=dev]
#   tools/dev-run.sh 9319 pdf2        -> LR_DATA=/tmp/lrdata_pdf2 LR_PROFILE=/tmp/lrdev_pdf2
# 默认 LR_HEADLESS=1：窗口不显示、不进任务栏，不会打断用户干活；要肉眼看界面才传 LR_HEADLESS=0。
# 停止：tools/dev-stop.sh [端口]
set -euo pipefail
cd "$(dirname "$0")/.."

PORT="${1:-9319}"
NAME="${2:-dev}"
DATA="${LR_DATA:-/tmp/lrdata_$NAME}"
PROFILE="${LR_PROFILE:-/tmp/lrdev_$NAME}"
LOG="/tmp/app${PORT}.log"

mkdir -p "$DATA" "$PROFILE"
: >"$LOG"

# 端口已被占用就别再起第二个（同一个 profile 也会 SingletonLock）
if curl -sf --noproxy '*' "http://127.0.0.1:${PORT}/json/version" >/dev/null 2>&1; then
  echo "already running: http://127.0.0.1:${PORT}  log=$LOG"
  exit 0
fi

setsid env \
  DISPLAY="${DISPLAY:-:0}" \
  XAUTHORITY="$HOME/.Xauthority" \
  LR_DATA="$DATA" \
  LR_PROFILE="$PROFILE" \
  LR_HEADLESS="${LR_HEADLESS:-1}" \
  ./node_modules/.bin/electron . --no-sandbox --remote-debugging-port="$PORT" \
  >>"$LOG" 2>&1 </dev/null &

echo "started: pid=$! port=$PORT data=$DATA profile=$PROFILE log=$LOG"
