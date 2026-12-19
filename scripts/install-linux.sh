#!/usr/bin/env bash
# ServiceAgent Linux 无界面服务器一键安装、自动登录与常驻启动脚本
# 用法示例：
#   curl -fsSL https://raw.githubusercontent.com/bbfss/Personal-Career-Agent/main/scripts/install-linux.sh \
#     | bash -s -- --join '<enroll_token>'
set -euo pipefail

REPO_URL="${PCA_REPO_URL:-https://github.com/bbfss/Personal-Career-Agent.git}"
INSTALL_DIR="${PCA_DIR:-$HOME/Personal-Career-Agent}"
PORT="${PCA_PORT:-8787}"
JOIN_TOKEN=""
CONTROL_PLANE=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --join)
      JOIN_TOKEN="${2:-}"
      shift 2
      ;;
    --control-plane)
      CONTROL_PLANE="${2:-}"
      shift 2
      ;;
    --dir)
      INSTALL_DIR="${2:-}"
      shift 2
      ;;
    --port)
      PORT="${2:-}"
      shift 2
      ;;
    --repo)
      REPO_URL="${2:-}"
      shift 2
      ;;
    -h|--help)
      cat <<'EOF'
ServiceAgent Linux 一键安装与接入脚本
用法:
  install-linux.sh [--join <token>] [--control-plane <url>] [--dir <path>] [--port <8787>]
EOF
      exit 0
      ;;
    *)
      echo "未知参数: $1" >&2
      exit 1
      ;;
  esac
done

need_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "缺少依赖命令: $1。请先安装（例如 Ubuntu/Debian: sudo apt-get update && sudo apt-get install -y $2）。" >&2
    exit 1
  fi
}

need_cmd git git
need_cmd python3 "python3 python3-venv python3-pip"

PY_BIN="$(command -v python3)"
"$PY_BIN" -c 'import sys; assert sys.version_info >= (3, 10), f"需要 Python 3.10+，当前为 {sys.version}"'

echo "==> [1/4] 准备代码目录: $INSTALL_DIR"
if [[ -d "$INSTALL_DIR/.git" ]]; then
  if [[ -z "$(git -C "$INSTALL_DIR" status --porcelain)" ]] && [[ "$(git -C "$INSTALL_DIR" rev-parse --abbrev-ref HEAD)" == "main" ]]; then
    git -C "$INSTALL_DIR" fetch origin main
    git -C "$INSTALL_DIR" merge --ff-only origin/main || true
  else
    echo "    检测到本地目录有自定义更改或非 main 分支，跳过自动更新，直接沿用当前目录。"
  fi
else
  git clone --depth 1 "$REPO_URL" "$INSTALL_DIR"
fi

cd "$INSTALL_DIR"

echo "==> [2/4] 创建 Python 虚拟环境并安装依赖（无界面服务端无需 Node.js）"
if [[ ! -x "$INSTALL_DIR/.venv/bin/python" ]]; then
  if ! "$PY_BIN" -m venv "$INSTALL_DIR/.venv"; then
    echo "创建 venv 失败，请先安装 python3-venv（Ubuntu/Debian: sudo apt-get install -y python3-venv）。" >&2
    exit 1
  fi
fi
"$INSTALL_DIR/.venv/bin/pip" install -q --upgrade pip
"$INSTALL_DIR/.venv/bin/pip" install -q -r "$INSTALL_DIR/requirements.txt"

if [[ -n "$JOIN_TOKEN" ]]; then
  echo "==> [3/4] 自动登录并接入账号信任组..."
  JOIN_ARGS=(-m core.connector join "$JOIN_TOKEN")
  if [[ -n "$CONTROL_PLANE" ]]; then
    JOIN_ARGS+=(--control-plane "$CONTROL_PLANE")
  fi
  "$INSTALL_DIR/.venv/bin/python" "${JOIN_ARGS[@]}"
else
  echo "==> [3/4] 未传入 --join 令牌，跳过自动登录（稍后可在桌面客户端「添加环境 → 服务器 VPS」生成一键命令）。"
fi

echo "==> [4/4] 启动 ServiceAgent 后台服务端（127.0.0.1:$PORT）"
mkdir -p "$INSTALL_DIR/data"
UNIT_CONTENT="[Unit]
Description=ServiceAgent Headless AI Server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=$INSTALL_DIR
ExecStart=$INSTALL_DIR/.venv/bin/python -m core.host --mode agent --host 127.0.0.1 --port $PORT
Restart=always
RestartSec=3
Environment=PYTHONUNBUFFERED=1

[Install]
WantedBy=multi-user.target
"

STARTED_VIA="nohup"
if command -v systemctl >/dev/null 2>&1 && [[ -d /run/systemd/system ]]; then
  if [[ "$(id -u)" -eq 0 ]]; then
    printf '%s' "$UNIT_CONTENT" > /etc/systemd/system/serviceagent.service
    systemctl daemon-reload
    systemctl enable serviceagent.service >/dev/null 2>&1 || true
    systemctl restart serviceagent.service
    STARTED_VIA="systemd (system: serviceagent.service)"
  elif systemctl --user status >/dev/null 2>&1; then
    mkdir -p "$HOME/.config/systemd/user"
    printf '%s' "${UNIT_CONTENT/multi-user.target/default.target}" > "$HOME/.config/systemd/user/serviceagent.service"
    systemctl --user daemon-reload
    systemctl --user enable serviceagent.service >/dev/null 2>&1 || true
    systemctl --user restart serviceagent.service
    STARTED_VIA="systemd (--user: serviceagent.service)"
  fi
fi

if [[ "$STARTED_VIA" == "nohup" ]]; then
  nohup "$INSTALL_DIR/.venv/bin/python" -m core.host --mode agent --host 127.0.0.1 --port "$PORT" \
    >> "$INSTALL_DIR/data/serviceagent.log" 2>&1 </dev/null &
fi

for _ in $(seq 1 15); do
  if curl -fsS "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1; then
    break
  fi
  sleep 1
done

echo ""
echo "✅ ServiceAgent Linux 服务端已就绪！（运行方式: $STARTED_VIA）"
echo "   现在可直接在你的 Mac / Windows / 网页客户端 GUI 中选择这台服务器，配置模型、渠道、MCP 与 AI 员工。"
