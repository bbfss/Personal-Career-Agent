#!/usr/bin/env bash
# 启动控制台。默认：构建前端 → 启动 uvicorn（:8787 同时提供 API 和页面）。
#   scripts/dev.sh            构建 web/ 后启动
#   scripts/dev.sh --dev      vite dev（:5173，热更新）+ uvicorn --reload
#   scripts/dev.sh --no-build 跳过前端构建
# 环境变量：PORT（默认 8787）、HOST（默认 127.0.0.1）、PYTHON（默认 .venv/bin/python）
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

PORT="${PORT:-8787}"
# 未显式指定 HOST 时，按「共享与访问 › 局域网访问」设置决定是否对局域网监听
if [ -z "${HOST:-}" ]; then
  NET="${PCA_DEVICE_DIR:-${PCA_WORKSPACE:-workspace}/.device}/network.json"
  if [ -f "$NET" ] && grep -q '"lan": *true' "$NET"; then HOST=0.0.0.0; else HOST=127.0.0.1; fi
fi
export PCA_BIND_HOST="$HOST"
PY="${PYTHON:-$ROOT/.venv/bin/python}"
[ -x "$PY" ] || PY="$(command -v python3)"

MODE=build
for arg in "$@"; do
  case "$arg" in
    --dev) MODE=dev ;;
    --no-build) MODE=nobuild ;;
    -h|--help) sed -n '2,6p' "$0"; exit 0 ;;
    *) echo "未知参数：$arg" >&2; exit 2 ;;
  esac
done

npm_install() {
  if [ -f package-lock.json ]; then npm ci; else npm install; fi
}

has_web() { [ -f web/package.json ] && command -v npm >/dev/null 2>&1; }

if [ "$MODE" = dev ]; then
  pids=()
  cleanup() { [ ${#pids[@]} -gt 0 ] && kill "${pids[@]}" 2>/dev/null || true; }
  trap cleanup EXIT INT TERM
  if has_web; then
    (cd web && { [ -d node_modules ] || npm_install; } && exec npm run dev -- --host "$HOST") &
    pids+=($!)
    echo "前端开发服务器：http://$HOST:5173"
  fi
  "$PY" -m uvicorn core.server:app --host "$HOST" --port "$PORT" \
    --reload --reload-dir core --reload-dir plugins &
  pids+=($!)
  wait "${pids[@]}"
  exit $?
fi

if [ "$MODE" = build ]; then
  if has_web; then
    (cd web && npm_install && npm run build)
  else
    echo "未找到 web/package.json 或 npm，跳过前端构建"
  fi
fi

echo "控制台：http://$HOST:$PORT"
exec "$PY" -m uvicorn core.server:app --host "$HOST" --port "$PORT" --timeout-graceful-shutdown 10
