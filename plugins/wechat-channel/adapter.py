"""微信（MimicWX-Linux v0.6.1）渠道适配器插件。

特性：
1. 多账号完全隔离：每个账号独立维护 MimicWX 服务地址、API Token、HTTP 客户端、
   WebSocket 长连接线程及持久化状态文件（data/channel_sessions/<account_id>/state.json），
   无模块级全局可变状态。
2. 高可靠入站管线：
   - 优先通过 `GET /ws` 接收 `type == "db_message"` 实时推送（支持 30s Ping/Pong 与指数退避重连）；
   - 每次连接及重连后自动执行 `GET /messages/history` 分页补拉（保持 `since` 固定、推进 `offset=next_offset`
     直至 `has_more == false`，空页且 `has_more == true` 时继续翻页，完成后再落盘 `checkpoint_time`）；
   - 补拉期间缓存新到达的 WS 帧，补拉完成后按 `message_id` 去重回放；
   - WS 不可用时自动回退为定时轮询 `/messages/history`（DB 不可用时回退 `/messages` 环形缓冲），同时后台继续指数退避重连 WS。
3. 冷启动保护与防回环：
   - 新账号首次启动无历史 checkpoint 时自动将 `checkpoint_time` 与冷启动下限初始化为当前 Unix 秒，绝不重放旧微信记录；
   - 严格忽略 `direction != "incoming"`、`is_self == True`、`direction == "system"`；
   - `allow_groups` 默认关闭时自动跳过群聊消息。
4. 全功能出站与健康探活：
   - 文本发送（`POST /messages/send`，超时不盲目重试以防重复发信）；
   - 文件发送（`POST /messages/send-file`，强制校验 <= 1,500,000 字节以适配 MimicWX 2 MiB JSON 请求体限制）；
   - 定位默认作为高德文字链接投递；可为有稳定会话 ID 的账号显式配置 GeWe 卡片投递；
   - `GET /status` 实时探活（免鉴权），按实际登录态与 `db_available` 上报 `connected` / `qr_pending` / `connecting` / `error`。
"""

from __future__ import annotations

import asyncio
import base64
import collections
import hashlib
import hmac
import io
import ipaddress
import json
import logging
import os
import random
import re
import secrets
import shlex
import shutil
import subprocess
import threading
import time
import urllib.parse
import zipfile
from datetime import datetime
from pathlib import Path
from typing import Any

import httpx
import websockets

from . import _map_cards

from core.channels_adapter import (
    ChannelAdapter,
    ChannelCapabilities,
    ChannelConflict,
    ChannelDeliveryError,
    ChannelError,
    DeliveryReceipt,
    InboundEvent,
    LoginState,
    register_channel_driver,
)

log = logging.getLogger(__name__)

DEFAULT_BASE_URL = "http://127.0.0.1:8899"
DEFAULT_HISTORY_OVERLAP_SEC = 30
DEFAULT_POLL_INTERVAL_SEC = 5.0
MAX_FILE_BYTES = 1_500_000  # MimicWX Axum 默认 JSON body 限制 2 MiB（Base64 膨胀约 4/3）
MANAGED_STARTUP_GRACE_SEC = 60.0
MANAGED_STARTUP_POLL_SEC = 1.5
MAX_RECENT_IDS = 4096
MAX_OUTBOUND_ECHOES = 200
OUTBOUND_ECHO_TTL_SEC = 600
ECHO_TIME_BEFORE_SEC = 10
ECHO_TIME_AFTER_SEC = 120
MAX_HISTORY_PAGES = 500
HISTORY_PAGE_LIMIT = 100
WS_PING_INTERVAL = 30
WS_PING_TIMEOUT = 15

BRIDGE_HEARTBEAT_TIMEOUT_SEC = 45.0
BRIDGE_COMMAND_TIMEOUT_SEC = 45.0
BRIDGE_MAX_POLL_SEC = 25.0
BRIDGE_MAX_INBOUND_BATCH = 100
DEFAULT_BRIDGE_MIN_DELAY_SEC = 2.5
DEFAULT_BRIDGE_MAX_DELAY_SEC = 6.5
DEFAULT_BRIDGE_SAME_CHAT_GAP_SEC = 2.0
DEFAULT_BRIDGE_MAX_PER_MINUTE = 8
DEFAULT_BRIDGE_MAX_PER_HOUR = 60

IGNORED_CONVERSATION_IDS: frozenset[str] = frozenset({
    "filehelper",
    "weixin",
    "fmessage",
    "medianote",
    "newsapp",
    "floatbottle",
    "qmessage",
    "tmessage",
    "weibo",
    "qqmail",
})

IGNORED_BRIDGE_CHAT_NAMES: frozenset[str] = frozenset({
    "文件传输助手",
    "file transfer",
    "微信团队",
    "wechat team",
    "微信支付",
    "wechat pay",
    "服务通知",
    "service notifications",
    "订阅号消息",
    "订阅号",
    "腾讯新闻",
    "公众号",
    "折叠的群聊",
    "折叠置顶聊天",
    "微信运动",
    "新的朋友",
})

_BRIDGE_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{1,79}$")
_QUIET_HOURS_RE = re.compile(r"^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-3]):([0-5]\d)$")
_IGNORED_IFACE_PREFIXES = ("lo", "docker", "br-", "veth", "virbr", "cni", "flannel", "podman", "cali", "kube")
_TAILSCALE_NET = ipaddress.ip_network("100.64.0.0/10")
_DETECTED_URLS_CACHE: tuple[float, list[str]] = (0.0, [])
_DETECTED_URLS_LOCK = threading.Lock()
_BRIDGE_SCRIPT_PATH = Path(__file__).resolve().parents[2] / "scripts" / "wechat_gui_bridge.py"
_LAUNCHER_BAD_URL_CHARS = frozenset('\r\n\x00"%&|<>^!\'`$')


def _bridge_listen_port() -> int:
    for key in ("PCA_PORT", "PORT"):
        raw = str(os.environ.get(key) or "").strip()
        if raw.isdecimal():
            p = int(raw)
            if 1 <= p <= 65535:
                return p
    return 8787


def _detect_bridge_server_urls() -> list[str]:
    """自动发现本服务端可被家庭电脑直连的非回环地址（优先 Tailscale，其次局域网，自动跳过 Docker 虚拟网桥）。"""
    env_url = str(os.environ.get("PCA_BRIDGE_PUBLIC_URL") or "").strip().rstrip("/")
    if env_url:
        return [env_url]
    now = time.monotonic()
    with _DETECTED_URLS_LOCK:
        cached_at, cached_urls = _DETECTED_URLS_CACHE
        if cached_at > 0 and (now - cached_at) < 60.0:
            return list(cached_urls)

    port = _bridge_listen_port()
    tailscale_ips: list[str] = []
    lan_ips: list[str] = []
    public_ips: list[str] = []

    def _classify(ip_str: str, iface: str = "") -> None:
        try:
            addr = ipaddress.ip_address(ip_str)
        except ValueError:
            return
        if addr.version != 4 or addr.is_loopback or addr.is_link_local or addr.is_multicast:
            return
        iface_low = iface.lower()
        if any(iface_low.startswith(p) for p in _IGNORED_IFACE_PREFIXES):
            return
        if addr in _TAILSCALE_NET or iface_low.startswith("tailscale"):
            if ip_str not in tailscale_ips:
                tailscale_ips.append(ip_str)
        elif addr.is_private:
            if ip_str not in lan_ips:
                lan_ips.append(ip_str)
        elif addr.is_global:
            if ip_str not in public_ips:
                public_ips.append(ip_str)

    try:
        res = subprocess.run(["ip", "-o", "-4", "addr", "show"], capture_output=True, text=True, timeout=1.5)
        if res.returncode == 0:
            for line in res.stdout.splitlines():
                parts = line.split()
                if len(parts) >= 4 and parts[2] == "inet":
                    iface = parts[1].rstrip(":")
                    ip_str = parts[3].split("/", 1)[0]
                    _classify(ip_str, iface)
    except (OSError, subprocess.SubprocessError):
        pass

    if not tailscale_ips:
        try:
            res = subprocess.run(["tailscale", "ip", "-4"], capture_output=True, text=True, timeout=1.5)
            if res.returncode == 0:
                for line in res.stdout.splitlines():
                    _classify(line.strip(), "tailscale0")
        except (OSError, subprocess.SubprocessError):
            pass

    if not tailscale_ips and not lan_ips:
        try:
            from core.access import lan_addresses
            for ip_str in lan_addresses():
                _classify(ip_str)
        except Exception:
            pass

    ordered = [*tailscale_ips, *lan_ips, *public_ips]
    urls = [f"http://{ip}:{port}" for ip in ordered]
    with _DETECTED_URLS_LOCK:
        globals()["_DETECTED_URLS_CACHE"] = (now, urls)
    return list(urls)


def _default_bridge_server_url() -> str:
    urls = _detect_bridge_server_urls()
    return urls[0] if urls else ""


def _validate_launcher_server_url(raw: str) -> str:
    url = str(raw or "").strip().rstrip("/")
    if not url:
        raise ChannelError("请先填写家庭电脑可访问的服务端地址（如 Tailscale 或局域网地址）")
    if any(ch in url for ch in _LAUNCHER_BAD_URL_CHARS):
        raise ChannelError("服务端地址包含不支持的特殊字符")
    parsed = urllib.parse.urlsplit(url)
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        raise ChannelError("服务端地址必须是合法的 http:// 或 https:// 网址")
    if _is_loopback_url(url):
        raise ChannelError("服务端地址不能填写本机回环地址（127.0.0.1 / localhost），请填写局域网、Tailscale 或公网地址")
    return url


def _build_macos_launcher_zip(*, server_url: str, account_id: str, token: str, account_name: str) -> tuple[str, str]:
    """打包 Mac 双击即可运行的 .command 脚本（Zip 内保留 0755 可执行权限，双击解压后可直接运行）。"""
    safe_label = re.sub(r"[^A-Za-z0-9\u4e00-\u9fff._-]+", "-", account_name or account_id).strip("-")[:32] or account_id
    cmd_filename = f"连接微信-{safe_label}.command"
    zip_filename = f"连接微信-{safe_label}-Mac.zip"
    q_url = shlex.quote(server_url)
    q_aid = shlex.quote(account_id)
    q_tok = shlex.quote(token)
    script = f"""#!/bin/bash
set -u
export LANG=zh_CN.UTF-8

SERVER_URL={q_url}
ACCOUNT_ID={q_aid}
BRIDGE_TOKEN={q_tok}
APP_DIR="$HOME/.pca-wechat-bridge"
SCRIPT_PATH="$APP_DIR/wechat_gui_bridge.py"
TOKEN_FILE="$APP_DIR/token-$ACCOUNT_ID.txt"
VENV_DIR="$APP_DIR/venv"

clear
echo "=================================================="
echo "   ServiceAgent 本机微信连接器（Mac 防风控版）"
echo "=================================================="
echo "服务端地址：$SERVER_URL"
echo "微信账号 ID：$ACCOUNT_ID"
echo ""

mkdir -p "$APP_DIR"
chmod 700 "$APP_DIR"
umask 077
printf '%s\\n' "$BRIDGE_TOKEN" > "$TOKEN_FILE"
chmod 600 "$TOKEN_FILE"

echo "[1/4] 正在从服务端同步最新版微信连接器…"
if ! curl -fsSL --connect-timeout 10 -H "Authorization: Bearer $BRIDGE_TOKEN" \\
  "$SERVER_URL/api/channels/$ACCOUNT_ID/bridge/script" -o "$SCRIPT_PATH.tmp"; then
  rm -f "$SCRIPT_PATH.tmp"
  echo ""
  echo "❌ 无法连接到服务端：$SERVER_URL"
  echo "   请确认："
  echo "   1) 如果上方地址是 100.x 开头，请先在这台 Mac 打开并登录同一个 Tailscale 账号"
  echo "   2) 如果是 192.168 / 10.x 局域网地址，请确认与服务端在同一个 Wi-Fi / 路由器下"
  echo "   3) 若在控制台重置了密钥，请重新下载一键连接器"
  read -r -p "按回车键退出…" _
  exit 1
fi
mv "$SCRIPT_PATH.tmp" "$SCRIPT_PATH"
chmod +x "$SCRIPT_PATH"

find_python3() {{
  local cand
  for cand in \\
    "/opt/homebrew/bin/python3" \\
    "/usr/local/bin/python3" \\
    "/Library/Frameworks/Python.framework/Versions/Current/bin/python3" \\
    "$(command -v python3 2>/dev/null || true)"; do
    [ -n "$cand" ] && [ -x "$cand" ] || continue
    # 避免命中未安装命令行工具时的 /usr/bin/python3 系统占位符
    if [ "$cand" = "/usr/bin/python3" ] && ! xcode-select -p >/dev/null 2>&1; then
      continue
    fi
    if "$cand" -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 9) else 1)" >/dev/null 2>&1; then
      echo "$cand"
      return 0
    fi
  done
  return 1
}}

PYTHON_BIN="$(find_python3 || true)"
if [ -z "$PYTHON_BIN" ]; then
  echo ""
  echo "⚠️  当前 Mac 首次运行需要安装系统基础运行组件（Python 3）："
  echo "   1) 即将为您弹出苹果官方安装提示，请点「安装」等待完成"
  echo "   2) 或者访问 https://www.python.org/downloads/macos/ 下载安装包双击安装"
  echo "   3) 安装完成后，重新双击本「连接微信」文件即可自动连上"
  xcode-select --install >/dev/null 2>&1 || true
  read -r -p "按回车键退出…" _
  exit 1
fi

echo "[2/4] 正在检测本机微信版本并按版本准备控制依赖（首次约需 20–60 秒，请勿关闭窗口）…"
RUN_PY="$PYTHON_BIN"
if [ ! -x "$VENV_DIR/bin/python" ]; then
  "$PYTHON_BIN" -m venv "$VENV_DIR" >/dev/null 2>&1 || true
fi
if [ -x "$VENV_DIR/bin/python" ]; then
  RUN_PY="$VENV_DIR/bin/python"
  if ! "$RUN_PY" "$SCRIPT_PATH" --ensure-deps; then
    echo "⚠️  按版本自动安装 macOS 辅助组件未完全成功（将回退基础模式，建议检查网络或直接安装 ServiceAgent 桌面客户端）"
  fi
fi

echo "[3/4] 正在检查系统「辅助功能」权限与微信状态…"
if ! "$RUN_PY" "$SCRIPT_PATH" --doctor >/dev/null 2>&1; then
  echo ""
  echo "⚠️  需要授予「辅助功能」权限，才能像真人一样帮您收发微信："
  echo "   1) 即将为您自动打开「系统设置 → 隐私与安全性 → 辅助功能」"
  echo "   2) 请在列表中找到并勾选「终端」（英文名 Terminal）"
  echo "   3) 若列表里找不到「终端」，请点左下角「+」，在「应用程序 → 实用工具」里添加「终端」"
  open "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility" >/dev/null 2>&1 || true
  read -r -p "勾选完成后，请按回车键继续…" _
fi

echo "[4/4] 正在连接 ServiceAgent…"
echo "      · 请保持桌面版官方微信已登录"
echo "      · 连上后可将此窗口最小化（切勿点左上角红叉关闭）"
echo "      · 如需主动停止连接，按 Ctrl + C"
echo ""
"$RUN_PY" "$SCRIPT_PATH" --server "$SERVER_URL" --account "$ACCOUNT_ID" --token-file "$TOKEN_FILE" --save
EXIT_CODE=$?
echo ""
echo "连接器已退出（代码 $EXIT_CODE）。"
read -r -p "按回车键关闭窗口…" _
exit $EXIT_CODE
"""
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        info = zipfile.ZipInfo(cmd_filename)
        info.create_system = 3  # Unix
        info.external_attr = (0o100755 & 0xFFFF) << 16
        zf.writestr(info, script.encode("utf-8"))
    return zip_filename, base64.b64encode(buf.getvalue()).decode("ascii")


def _build_windows_launcher_bat(*, server_url: str, account_id: str, token: str, account_name: str) -> tuple[str, str]:
    """生成 Windows 双击即可运行的 .bat 连接器（零 git、自动拉脚本、自动装 uiautomation）。"""
    safe_label = re.sub(r"[^A-Za-z0-9\u4e00-\u9fff._-]+", "-", account_name or account_id).strip("-")[:32] or account_id
    bat_filename = f"连接微信-{safe_label}-Windows.bat"
    lines = [
        "@echo off",
        "chcp 65001 >nul",
        "setlocal EnableDelayedExpansion",
        f"set \"SERVER_URL={server_url}\"",
        f"set \"ACCOUNT_ID={account_id}\"",
        f"set \"BRIDGE_TOKEN={token}\"",
        "set \"APP_DIR=%USERPROFILE%\\.pca-wechat-bridge\"",
        "set \"SCRIPT_PATH=%APP_DIR%\\wechat_gui_bridge.py\"",
        "set \"TOKEN_FILE=%APP_DIR%\\token-%ACCOUNT_ID%.txt\"",
        "set \"VENV_DIR=%APP_DIR%\\venv\"",
        "",
        "cls",
        "echo ==================================================",
        "echo    ServiceAgent 本机微信连接器（Windows 防风控版）",
        "echo ==================================================",
        "echo 服务端地址：%SERVER_URL%",
        "echo 微信账号 ID：%ACCOUNT_ID%",
        "echo.",
        "",
        "if not exist \"%APP_DIR%\" mkdir \"%APP_DIR%\"",
        "powershell -NoProfile -Command \"Set-Content -Path '%TOKEN_FILE%' -Value '%BRIDGE_TOKEN%' -NoNewline -Encoding UTF8\"",
        "",
        "echo [1/4] 正在从服务端同步最新版微信连接器...",
        "powershell -NoProfile -Command \"$h=@{Authorization='Bearer %BRIDGE_TOKEN%'}; Invoke-WebRequest -UseBasicParsing -TimeoutSec 15 -Headers $h -Uri '%SERVER_URL%/api/channels/%ACCOUNT_ID%/bridge/script' -OutFile '%SCRIPT_PATH%'\"",
        "if errorlevel 1 (",
        "  echo.",
        "  echo [错误] 无法连接到服务端：%SERVER_URL%",
        "  echo 请确认：",
        "  echo   1. 若地址为 100.x 开头，请先在这台电脑打开并登录同一个 Tailscale 账号",
        "  echo   2. 若地址为 192.168 / 10.x，请确认与服务端在同一个 Wi-Fi / 局域网",
        "  echo   3. 若在控制台重置了密钥，请重新下载一键连接器",
        "  pause",
        "  exit /b 1",
        ")",
        "",
        "echo [2/4] 正在检查 Python 3 运行环境...",
        "call :find_python",
        "if not defined PY_EXE (",
        "  echo       未检测到 Python 3，正在尝试自动安装（首次约需 1-2 分钟，请稍候）...",
        "  where winget >nul 2>&1 && winget install -e --id Python.Python.3.12 --silent --accept-package-agreements --accept-source-agreements",
        "  call :find_python",
        ")",
        "if not defined PY_EXE (",
        "  echo.",
        "  echo [提示] 自动安装未成功，请按以下 2 步完成首次环境准备：",
        "  echo   1. 打开 https://www.python.org/downloads/windows/ 下载并运行安装包",
        "  echo   2. 安装界面最下方请勾选「Add python.exe to PATH」，装完后重新双击本文件即可",
        "  pause",
        "  exit /b 1",
        ")",
        "",
        "echo [3/4] 正在检测本机微信版本并按版本准备无障碍组件（首次约需 20-60 秒，请勿关闭窗口）...",
        r'if not exist "%VENV_DIR%\Scripts\python.exe" (',
        "  if defined PY_ARGS (",
        r'    "%PY_EXE%" %PY_ARGS% -m venv "%VENV_DIR%"',
        "  ) else (",
        r'    "%PY_EXE%" -m venv "%VENV_DIR%"',
        "  )",
        ")",
        r'set "RUN_PY=%VENV_DIR%\Scripts\python.exe"',
        r'set "RUN_ARGS="',
        r'if not exist "%RUN_PY%" (',
        r'  set "RUN_PY=%PY_EXE%"',
        r'  set "RUN_ARGS=%PY_ARGS%"',
        ")",
        r'"%RUN_PY%" %RUN_ARGS% "%SCRIPT_PATH%" --ensure-deps',
        "if errorlevel 1 (",
        "  echo       回退安装 uiautomation / pywin32，请耐心等待（窗口无刷屏属正常现象）...",
        r'  "%RUN_PY%" %RUN_ARGS% -m pip install -q --disable-pip-version-check -i https://pypi.tuna.tsinghua.edu.cn/simple uiautomation pywin32 || "%RUN_PY%" %RUN_ARGS% -m pip install -q --disable-pip-version-check uiautomation pywin32',
        ")",
        "",
        "echo [4/4] 正在连接 ServiceAgent...",
        "echo       - 请先打开并登录 Windows 官方微信客户端",
        "echo       - 连上后可将此窗口最小化（切勿点右上角红叉关闭）",
        "echo       - 如需主动停止连接，按 Ctrl + C",
        "echo.",
        r'"%RUN_PY%" %RUN_ARGS% "%SCRIPT_PATH%" --server "%SERVER_URL%" --account "%ACCOUNT_ID%" --token-file "%TOKEN_FILE%" --save',
        "echo.",
        "echo 连接器已停止。",
        "pause",
        "exit /b 0",
        "",
        ":find_python",
        r'set "PY_EXE="',
        r'set "PY_ARGS="',
        r'if exist "%SystemRoot%\py.exe" (',
        r'  "%SystemRoot%\py.exe" -3 -c "import sys; raise SystemExit(0 if sys.version_info >= (3,9) else 1)" >nul 2>&1 && (set "PY_EXE=%SystemRoot%\py.exe" & set "PY_ARGS=-3" & exit /b 0)',
        ")",
        r'where py >nul 2>&1 && py -3 -c "import sys; raise SystemExit(0 if sys.version_info >= (3,9) else 1)" >nul 2>&1 && (set "PY_EXE=py" & set "PY_ARGS=-3" & exit /b 0)',
        r'for /d %%D in ("%LocalAppData%\Programs\Python\Python3*" "%ProgramFiles%\Python3*") do (',
        r'  if exist "%%~D\python.exe" (',
        r'    "%%~D\python.exe" -c "import sys; raise SystemExit(0 if sys.version_info >= (3,9) else 1)" >nul 2>&1 && (set "PY_EXE=%%~D\python.exe" & exit /b 0)',
        "  )",
        ")",
        r'where python >nul 2>&1 && python -c "import sys; raise SystemExit(0 if sys.version_info >= (3,9) else 1)" >nul 2>&1 && (set "PY_EXE=python" & exit /b 0)',
        "exit /b 1",
        "",
    ]
    return bat_filename, "\r\n".join(lines)


def _parse_quiet_hours(raw: Any) -> tuple[int, int] | None:
    text = str(raw or "").strip()
    if not text:
        return None
    m = _QUIET_HOURS_RE.fullmatch(text)
    if not m:
        raise ChannelError("静默时段格式应为 HH:MM-HH:MM（例如 00:00-07:00）")
    start_min = int(m.group(1)) * 60 + int(m.group(2))
    end_min = int(m.group(3)) * 60 + int(m.group(4))
    if start_min == end_min:
        raise ChannelError("静默时段起止时间不能相同")
    return (start_min, end_min)


def _in_quiet_hours(window: tuple[int, int] | None, now: datetime | None = None) -> bool:
    if window is None:
        return False
    dt = now or datetime.now()
    cur = dt.hour * 60 + dt.minute
    start_min, end_min = window
    if start_min < end_min:
        return start_min <= cur < end_min
    return cur >= start_min or cur < end_min


def _parse_strict_float(raw: Any, default: float, *, field_label: str, minimum: float = 0.0, maximum: float | None = None) -> float:
    if raw is None or str(raw).strip() == "":
        return default
    try:
        val = float(raw)
    except (TypeError, ValueError) as exc:
        raise ChannelError(f"{field_label}必须是数字") from exc
    if val != val or val < minimum or (maximum is not None and val > maximum):
        bound = f"{minimum}–{maximum}" if maximum is not None else f">= {minimum}"
        raise ChannelError(f"{field_label}超出允许范围（{bound}）")
    return val


def _parse_strict_int(raw: Any, default: int, *, field_label: str, minimum: int = 1, maximum: int | None = None) -> int:
    if raw is None or str(raw).strip() == "":
        return default
    try:
        fval = float(raw)
        val = int(fval)
        if fval != val:
            raise ValueError("not integer")
    except (TypeError, ValueError) as exc:
        raise ChannelError(f"{field_label}必须是整数") from exc
    if val < minimum or (maximum is not None and val > maximum):
        bound = f"{minimum}–{maximum}" if maximum is not None else f">= {minimum}"
        raise ChannelError(f"{field_label}超出允许范围（{bound}）")
    return val


def _validate_bridge_config(config: dict[str, Any]) -> None:
    mode = str(config.get("connection_mode") or "mimicwx").strip().lower()
    if mode not in ("mimicwx", "home_bridge"):
        raise ChannelError(f"不支持的微信接入方式：{mode}")
    reply_mode = str(config.get("default_reply_mode") or "").strip().lower()
    if reply_mode and reply_mode not in ("bot", "draft", "human"):
        raise ChannelError(f"不支持的新消息默认回复方式：{reply_mode}")
    if mode != "home_bridge":
        return
    min_d = _parse_strict_float(
        config.get("min_reply_delay_sec"), DEFAULT_BRIDGE_MIN_DELAY_SEC,
        field_label="最小拟人回复延迟", minimum=0.0, maximum=120.0,
    )
    max_d = _parse_strict_float(
        config.get("max_reply_delay_sec"), DEFAULT_BRIDGE_MAX_DELAY_SEC,
        field_label="最大拟人回复延迟", minimum=0.0, maximum=180.0,
    )
    if max_d < min_d:
        raise ChannelError("最大回复延迟不能小于最小回复延迟")
    _parse_strict_float(
        config.get("min_same_chat_gap_sec"), DEFAULT_BRIDGE_SAME_CHAT_GAP_SEC,
        field_label="同联系人最小发送间隔", minimum=0.0, maximum=300.0,
    )
    per_min = _parse_strict_int(
        config.get("max_msgs_per_minute"), DEFAULT_BRIDGE_MAX_PER_MINUTE,
        field_label="每分钟发送上限", minimum=1, maximum=60,
    )
    per_hr = _parse_strict_int(
        config.get("max_msgs_per_hour"), DEFAULT_BRIDGE_MAX_PER_HOUR,
        field_label="每小时发送上限", minimum=1, maximum=1000,
    )
    if per_hr < per_min:
        raise ChannelError("每小时发送上限不能小于每分钟发送上限")
    _parse_quiet_hours(config.get("quiet_hours"))
    bound_id = str(config.get("bound_bridge_id") or "").strip()
    if bound_id and not _BRIDGE_ID_RE.fullmatch(bound_id):
        raise ChannelError("绑定桥接设备 ID 格式不合法")
    pub_url = str(config.get("bridge_public_url") or "").strip()
    if pub_url:
        if any(ch in pub_url for ch in ("\r", "\n", "\x00")):
            raise ChannelError("桥接接入服务端地址包含非法字符")
        parsed = urllib.parse.urlsplit(pub_url)
        if parsed.scheme not in ("http", "https") or not parsed.hostname:
            raise ChannelError("桥接接入服务端地址必须是合法的 http:// 或 https:// 地址")


def _parse_bool(value: Any, default: bool = False) -> bool:
    if value is None or value == "":
        return default
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return bool(value)
    text = str(value).strip().lower()
    if text in ("true", "1", "yes", "on", "y"):
        return True
    if text in ("false", "0", "no", "off", "n"):
        return False
    return default


def _parse_int(value: Any, default: int, *, minimum: int = 0) -> int:
    if value is None or value == "":
        return default
    try:
        parsed = int(float(value))
    except (TypeError, ValueError):
        return default
    return max(minimum, parsed)


def _parse_float(value: Any, default: float, *, minimum: float = 0.0) -> float:
    if value is None or value == "":
        return default
    try:
        parsed = float(value)
    except (TypeError, ValueError):
        return default
    return max(minimum, parsed)


def _is_loopback_url(url: str) -> bool:
    try:
        host = (urllib.parse.urlsplit(url).hostname or "").strip().lower()
    except ValueError:
        return False
    return host in ("127.0.0.1", "localhost", "::1")


def _build_ws_url(base_url: str, *, query_token: str = "") -> str:
    parts = urllib.parse.urlsplit(base_url.rstrip("/"))
    scheme = "wss" if parts.scheme == "https" else "ws"
    base_path = parts.path.rstrip("/")
    path = f"{base_path}/ws"
    query = parts.query
    if query_token:
        encoded = urllib.parse.urlencode({"token": query_token})
        query = f"{query}&{encoded}" if query else encoded
    return urllib.parse.urlunsplit((scheme, parts.netloc, path, query, ""))


def _extract_ws_db_message(frame: Any) -> dict[str, Any] | None:
    """仅接受 type == 'db_message' 的 WS 帧，兼容嵌套（message/data）与平铺两种结构。"""
    if not isinstance(frame, dict):
        return None
    if str(frame.get("type") or "").strip() != "db_message":
        return None
    for key in ("message", "data"):
        nested = frame.get(key)
        if isinstance(nested, dict):
            if "cursor" not in nested and frame.get("cursor") is not None:
                return {**nested, "cursor": frame.get("cursor")}
            return nested
    return frame


def _is_ignored_conversation(conversation_id: str, sender_id: str = "", *, is_group: bool = False) -> bool:
    """过滤微信系统会话（如 filehelper / weixin）与公众号（gh_*），绝不将其建为客户会话。"""
    cid = str(conversation_id or "").strip().lower()
    if cid and (cid in IGNORED_CONVERSATION_IDS or cid.startswith("gh_")):
        return True
    if not is_group:
        sid = str(sender_id or "").strip().lower()
        if sid and (sid in IGNORED_CONVERSATION_IDS or sid.startswith("gh_")):
            return True
    return False


def _normalize_echo_text(text: str) -> str:
    raw = str(text or "").replace("\r\n", "\n").replace("\r", "\n")
    return re.sub(r"\s+", " ", raw).strip()


def _is_raw_xml(text: str) -> bool:
    s = str(text or "").strip()
    if not s:
        return False
    if s.startswith("<?xml"):
        return True
    if s.startswith("<") and s.endswith(">") and ("</" in s or "/>" in s):
        return True
    if "<msg>" in s or "<appmsg" in s or "<sysmsg" in s:
        return True
    return False


def parse_mimicwx_message(item: dict[str, Any]) -> tuple[str, dict[str, Any]]:
    """将 MimicWX-Linux v0.6.1 消息条目的 parsed / attachment 归一化为可读文本与结构化元信息。

    兼容 MimicWX v0.6.1 Rust `#[serde(tag = "type", content = "data")]` 嵌套载荷
    （如 `{"type": "Text", "data": {"text": "..."}}`）及历史平铺结构。
    """
    parsed = item.get("parsed")
    attachment = item.get("attachment") if isinstance(item.get("attachment"), dict) else None
    extra: dict[str, Any] = {}
    if attachment:
        extra["wechat_attachment"] = {
            k: attachment.get(k)
            for k in ("id", "name", "size", "extension", "md5", "available", "download_url")
            if attachment.get(k) is not None
        }

    if isinstance(parsed, str):
        return parsed.strip(), extra

    if isinstance(parsed, dict):
        ptype = str(parsed.get("type") or parsed.get("msg_type") or "").strip().lower()
        payload = parsed.get("data") if isinstance(parsed.get("data"), dict) else parsed
        if ptype:
            extra["wechat_parsed_type"] = ptype

        if ptype in ("", "text"):
            text = str(
                payload.get("text")
                or payload.get("content")
                or item.get("text")
                or item.get("content")
                or ""
            ).strip()
            return text, extra

        if ptype in ("image", "img", "picture", "photo"):
            return "[图片]", extra

        if ptype == "video":
            return "[视频]", extra

        if ptype in ("emoji", "sticker"):
            return "[表情]", extra

        if ptype in ("voice", "audio"):
            transcript = str(
                payload.get("transcript")
                or payload.get("text")
                or payload.get("recognition")
                or payload.get("content")
                or ""
            ).strip()
            return (f"[语音] {transcript}" if transcript else "[语音]"), extra

        if ptype == "file":
            fname = str(
                payload.get("title")
                or payload.get("name")
                or payload.get("filename")
                or payload.get("file_name")
                or (attachment.get("name") if attachment else "")
                or ""
            ).strip()
            return (f"[文件: {fname}]" if fname else "[文件]"), extra

        if ptype == "location":
            parts: list[str] = []
            for key in ("poiname", "label", "name", "title", "address"):
                val = str(payload.get(key) or "").strip()
                if val and val not in parts:
                    parts.append(val)
            desc = " / ".join(parts)
            return (f"[位置: {desc}]" if desc else "[位置]"), extra

        if ptype in ("contactcard", "contact_card", "card"):
            name = str(
                payload.get("nickname")
                or payload.get("name")
                or payload.get("username")
                or ""
            ).strip()
            return (f"[名片: {name}]" if name else "[名片]"), extra

        if ptype == "app":
            raw_app_type = payload.get("app_type")
            app_type: int | None = None
            if raw_app_type is not None and not isinstance(raw_app_type, bool):
                try:
                    app_type = int(raw_app_type)
                except (TypeError, ValueError):
                    app_type = None
            if app_type is not None:
                extra["wechat_app_type"] = app_type
            title = str(payload.get("title") or "").strip()
            desc = str(payload.get("desc") or payload.get("description") or "").strip()
            url = str(payload.get("url") or "").strip()
            if app_type in (33, 36):
                label = title or desc or str(payload.get("app_name") or payload.get("name") or "").strip()
                return (f"[小程序: {label}]" if label else "[小程序]"), extra
            if app_type == 57:
                quote_text = title or str(payload.get("text") or payload.get("content") or "").strip() or desc
                return (quote_text if quote_text else "[引用回复]"), extra
            label = title or desc or url
            return (f"[链接: {label}]" if label else "[链接]"), extra

        if ptype in ("link", "url", "article", "share"):
            title = str(
                payload.get("title")
                or payload.get("name")
                or payload.get("desc")
                or payload.get("url")
                or ""
            ).strip()
            return (f"[链接: {title}]" if title else "[链接]"), extra

        if ptype in ("miniprogram", "mini_program", "applet", "weapp"):
            title = str(
                payload.get("title")
                or payload.get("app_name")
                or payload.get("name")
                or payload.get("source_display_name")
                or ""
            ).strip()
            return (f"[小程序: {title}]" if title else "[小程序]"), extra

        if ptype == "system":
            sys_text = str(payload.get("text") or payload.get("content") or "").strip()
            if sys_text and not _is_raw_xml(sys_text):
                return sys_text, extra
            return "[系统消息]", extra

        for candidate in (
            payload.get("text"),
            payload.get("content"),
            payload.get("title"),
            payload.get("summary"),
            payload.get("description"),
            item.get("text"),
            item.get("content"),
        ):
            clean = str(candidate or "").strip()
            if clean and not _is_raw_xml(clean):
                return clean, extra
        if ptype:
            return f"[微信消息: {ptype}]", extra

    for candidate in (item.get("text"), item.get("content")):
        raw_text = str(candidate or "").strip()
        if raw_text and not _is_raw_xml(raw_text):
            return raw_text, extra
    if attachment and attachment.get("name"):
        return f"[文件: {attachment['name']}]", extra
    return "", extra


# Runs with the distribution Python and python3-dbus inside the WeChat container.
_ATSPI_OBSERVER = """
import collections
import json
import os
import re
import subprocess
import sys
from pathlib import Path

import dbus
from dbus.bus import BusConnection

VERIFY_KEYWORDS = ("安全验证", "验证码", "拖动滑块", "拼图", "请在手机上完成验证", "辅助验证")
RISK_KEYWORDS = ("账号状态异常", "登录已失效", "存在风险", "限制登录", "安全提醒")
EXPIRED_KEYWORDS = ("二维码已失效", "二维码已过期", "点击刷新")

def bus_address():
    try:
        prop = subprocess.run(["xprop", "-root", "AT_SPI_BUS"], capture_output=True, text=True).stdout
    except OSError:
        prop = ""
    match = re.search(r'= "([^"]+)"', prop)
    if match:
        return match[1]
    env = dict(os.environ)
    path = Path("/home/wechat/.dbus_env")
    if path.is_file():
        for line in path.read_text().splitlines():
            key, _, value = line.removeprefix("export ").partition("=")
            if key in ("DBUS_SESSION_BUS_ADDRESS", "AT_SPI_BUS_ADDRESS"):
                env[key] = value.strip().rstrip(";").strip(chr(34) + chr(39))
    if env.get("AT_SPI_BUS_ADDRESS"):
        return env["AT_SPI_BUS_ADDRESS"]
    session = BusConnection(env["DBUS_SESSION_BUS_ADDRESS"])
    broker = session.get_object("org.a11y.Bus", "/org/a11y/bus", introspect=False)
    return broker.GetAddress(dbus_interface="org.a11y.Bus")

def observe_with_windows():
    bus = BusConnection(bus_address())
    acc = "org.a11y.atspi.Accessible"
    props = "org.freedesktop.DBus.Properties"
    comp = "org.a11y.atspi.Component"
    def obj(ref):
        return bus.get_object(*ref, introspect=False)
    def name(node):
        return str(node.Get(acc, "Name", dbus_interface=props))
    def extents(node):
        try:
            return [int(v) for v in node.GetExtents(dbus.UInt32(0), dbus_interface=comp)]
        except dbus.DBusException:
            return None
    def children(node, limit=200):
        count = int(node.Get(acc, "ChildCount", dbus_interface=props))
        result = []
        for idx in range(min(count, limit)):
            try:
                svc, path = node.GetChildAtIndex(dbus.Int32(idx), dbus_interface=acc)
                result.append((str(svc), str(path)))
            except dbus.DBusException:
                continue
        return result
    def is_showing(node):
        states = node.GetState(dbus_interface=acc)
        return bool(states and (int(states[0]) & (1 << 25)))
    root = obj(("org.a11y.atspi.Registry", "/org/a11y/atspi/accessible/root"))
    queue = collections.deque()
    win_bounds = {}
    for ref in children(root, 64):
        try:
            if name(obj(ref)).casefold() == "wechat":
                for win_idx, top_ref in enumerate(children(obj(ref), 64)):
                    top_node = obj(top_ref)
                    if is_showing(top_node):
                        b = extents(top_node)
                        if b and b[2] > 0 and b[3] > 0:
                            win_bounds[win_idx] = b
                        queue.append((top_ref, win_idx))
        except dbus.DBusException:
            continue
    widgets = []
    window_showing = False
    seen = set()
    while queue and len(seen) < 200:
        ref, win_idx = queue.popleft()
        ref = tuple(ref)
        if ref in seen:
            continue
        seen.add(ref)
        node = obj(ref)
        try:
            role = str(node.GetRoleName(dbus_interface=acc))
            if not is_showing(node):
                continue
            if role in ("label", "push button"):
                widget = {"role": role, "name": name(node), "win": win_idx}
                if role == "push button":
                    b = extents(node)
                    if b:
                        widget["bounds"] = b
                widgets.append(widget)
            else:
                if role in ("window", "frame", "dialog"):
                    window_showing = True
                for child in children(node, 200):
                    queue.append((child, win_idx))
        except dbus.DBusException:
            continue
    # [] denotes an application without a visible login window yet.
    return (widgets if widgets or not window_showing else None), win_bounds

def verified_click(expected_stage, names):
    widgets, win_bounds = observe_with_windows()
    if not widgets:
        print("CONFLICT:empty")
        sys.exit(3)
    labels = [w["name"] for w in widgets if w["role"] == "label"]
    if any(any(k in label for k in VERIFY_KEYWORDS) for label in labels):
        print("CONFLICT:verify")
        sys.exit(3)
    grouped = {}
    for w in widgets:
        grouped.setdefault(w.get("win"), []).append(w)
    matched_win = None
    for win_id, win_widgets in grouped.items():
        wl = [w["name"] for w in win_widgets if w["role"] == "label"]
        wb = {w["name"] for w in win_widgets if w["role"] == "push button"}
        if expected_stage == "risk_notice":
            if any(any(k in l for k in RISK_KEYWORDS) for l in wl) and wb.intersection(("我知道了", "确定")):
                matched_win = win_id
                break
        elif expected_stage == "qr_expired":
            if ("重新扫码" in wb or any(any(k in l for k in EXPIRED_KEYWORDS) for l in wl)) and wb.intersection(("重新扫码", "刷新")):
                matched_win = win_id
                break
        elif expected_stage == "quick_login":
            if {"登录", "切换账号"} <= wb:
                matched_win = win_id
                break
    if matched_win is None:
        print("CONFLICT:stage")
        sys.exit(3)
    target_xy = None
    for target_name in names:
        for w in grouped.get(matched_win, []):
            if w["role"] == "push button" and w["name"] == target_name:
                b = w.get("bounds")
                if b and len(b) == 4 and b[2] > 0 and b[3] > 0 and b[0] >= 0 and b[1] >= 0:
                    target_xy = (b[0] + b[2] // 2, b[1] + b[3] // 2)
                    break
        if target_xy is not None:
            break
    if target_xy is None:
        print("CONFLICT:button")
        sys.exit(3)
    cx, cy = target_xy
    for other_win, b in win_bounds.items():
        if other_win > matched_win and b[0] <= cx < b[0] + b[2] and b[1] <= cy < b[1] + b[3]:
            print("CONFLICT:occluded")
            sys.exit(3)
    subprocess.run(["xdotool", "mousemove", "--sync", str(cx), str(cy), "click", "1"], check=True)
    print(f"OK:{cx},{cy}")

if len(sys.argv) >= 4 and sys.argv[1] == "click":
    verified_click(sys.argv[2], json.loads(sys.argv[3]))
else:
    print(json.dumps(observe_with_windows()[0], ensure_ascii=False))
"""


def _group_widgets_by_window(widgets: list[dict[str, Any]]) -> list[tuple[Any, list[dict[str, Any]]]]:
    grouped: dict[Any, list[dict[str, Any]]] = {}
    for widget in widgets:
        grouped.setdefault(widget.get("win"), []).append(widget)
    return list(grouped.items())


def _classify_wechat_ui(widgets: list[dict[str, Any]]) -> dict[str, Any] | None:
    labels = [w["name"] for w in widgets if w["role"] == "label"]
    buttons = {w["name"] for w in widgets if w["role"] == "push button"}

    def matching_in(src_labels: list[str], *keywords: str) -> str:
        return next((label for label in src_labels if any(k in label for k in keywords)), "")

    # 1) Safety verification ALWAYS takes highest priority and NEVER offers automated clicks.
    verify_notice = matching_in(labels, "安全验证", "验证码", "拖动滑块", "拼图", "请在手机上完成验证", "辅助验证")
    if verify_notice:
        return dict(stage="verify", notice=verify_notice, message="请完成微信安全验证", actions=[])

    # 2) Risk notice dialog: require both notice text and dismiss button in the SAME visible window.
    for win_id, win_widgets in _group_widgets_by_window(widgets):
        win_labels = [w["name"] for w in win_widgets if w["role"] == "label"]
        win_buttons = {w["name"] for w in win_widgets if w["role"] == "push button"}
        notice = matching_in(win_labels, "账号状态异常", "登录已失效", "存在风险", "限制登录", "安全提醒")
        if notice and win_buttons.intersection(("我知道了", "确定")):
            actions = ["dismiss_notice"]
            if buttons.intersection(("登录", "切换账号")) or matching_in(labels, "当前登录用户"):
                actions.insert(0, "switch_to_qr")
            return dict(stage="risk_notice", notice=notice, message="微信登录提示", actions=actions, _action_win=win_id)

    if matching_in(labels, "扫码成功", "请在手机上确认", "在手机上确认登录", "请在手机上点击确认"):
        return dict(stage="confirm_on_phone", message="请在手机微信上确认登录", actions=[])

    for win_id, win_widgets in _group_widgets_by_window(widgets):
        win_labels = [w["name"] for w in win_widgets if w["role"] == "label"]
        win_buttons = {w["name"] for w in win_widgets if w["role"] == "push button"}
        if "重新扫码" in win_buttons or matching_in(win_labels, "二维码已失效", "二维码已过期", "点击刷新"):
            actions = ["refresh_qr"] if win_buttons.intersection(("重新扫码", "刷新")) else []
            return dict(stage="qr_expired", message="二维码已过期", actions=actions, _action_win=win_id)

    for win_id, win_widgets in _group_widgets_by_window(widgets):
        win_labels = [w["name"] for w in win_widgets if w["role"] == "label"]
        win_buttons = {w["name"] for w in win_widgets if w["role"] == "push button"}
        if {"登录", "切换账号"} <= win_buttons:
            result: dict[str, Any] = dict(
                stage="quick_login",
                message="可使用上次的微信账号登录",
                actions=["quick_login", "switch_to_qr"],
                _action_win=win_id,
            )
            nickname = matching_in(win_labels, "当前登录用户").partition("当前登录用户")[2].strip(" ：:")
            if nickname:
                result["nickname"] = nickname
            return result
    return None


@register_channel_driver("wechat-channel")
class WeChatChannelAdapter(ChannelAdapter):
    """微信（MimicWX-Linux v0.6.1）渠道驱动：每账号独立连接、持久化位点与去重集合。"""

    driver_id = "wechat-channel"
    channel_type = "wechat"
    capabilities_spec = ChannelCapabilities(
        text=True,
        file=True,
        image=True,
        location=True,
        webhook=False,
        long_connection=True,
        qr_login=True,
        group_chat=True,
    )

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        self._created_at = time.time()
        self._startup_inspected_at = float("-inf")
        self._managed_started_at: float | None = None
        self._login_action_lock = threading.Lock()
        self._click_gate = threading.Lock()
        self._stopped = True
        self._last_login_action = self._last_switch = float("-inf")
        self._last_login_stage = ""
        self._stop_event = threading.Event()
        self._worker_thread: threading.Thread | None = None
        self._ws_loop: asyncio.AbstractEventLoop | None = None
        self._ws_conn: Any = None
        self._ws_connected: bool = False
        self._state_io_lock = threading.RLock()
        self._initialized_at: int = 0
        self._checkpoint_time: int = 0
        self._message_cursor: int = 0
        self._recent_order: collections.deque[str] = collections.deque()
        self._recent_set: set[str] = set()
        self._outbound_echoes: list[dict[str, Any]] = []
        self._skip_first_overlap: bool = False
        self._last_probe: dict[str, Any] = {}
        self._http = self._make_http_client()
        # 家庭本机纯 GUI 桥接运行态（每账号完全隔离）
        self._bridge_cond = threading.Condition()
        self._bridge_send_lock = threading.Lock()
        self._bridge_queue: collections.deque[dict[str, Any]] = collections.deque()
        self._bridge_inflight: dict[str, dict[str, Any]] = {}
        self._bridge_poll_gen: int = 0
        self._bridge_active: dict[str, Any] = {}
        self._bridge_sent_times: collections.deque[float] = collections.deque()
        self._bridge_chat_last_sent: dict[str, float] = {}

    # ---- 配置属性 ----

    @property
    def connection_mode(self) -> str:
        mode = str(self.config.get("connection_mode") or "mimicwx").strip().lower()
        return "home_bridge" if mode == "home_bridge" else "mimicwx"

    @property
    def is_home_bridge(self) -> bool:
        return self.connection_mode == "home_bridge"

    @property
    def bridge_token(self) -> str:
        return str(self.config.get("bridge_token") or "").strip()

    @property
    def bound_bridge_id(self) -> str:
        return str(self.config.get("bound_bridge_id") or "").strip()

    @property
    def bound_bridge_host(self) -> str:
        return str(self.config.get("bound_bridge_host") or "").strip()

    @property
    def bridge_public_url(self) -> str:
        raw = str(self.config.get("bridge_public_url") or "").strip().rstrip("/")
        return raw or _default_bridge_server_url()

    @property
    def min_reply_delay_sec(self) -> float:
        return _parse_float(self.config.get("min_reply_delay_sec"), DEFAULT_BRIDGE_MIN_DELAY_SEC, minimum=0.0)

    @property
    def max_reply_delay_sec(self) -> float:
        return max(
            self.min_reply_delay_sec,
            _parse_float(self.config.get("max_reply_delay_sec"), DEFAULT_BRIDGE_MAX_DELAY_SEC, minimum=0.0),
        )

    @property
    def min_same_chat_gap_sec(self) -> float:
        return _parse_float(self.config.get("min_same_chat_gap_sec"), DEFAULT_BRIDGE_SAME_CHAT_GAP_SEC, minimum=0.0)

    @property
    def max_msgs_per_minute(self) -> int:
        return _parse_int(self.config.get("max_msgs_per_minute"), DEFAULT_BRIDGE_MAX_PER_MINUTE, minimum=1)

    @property
    def max_msgs_per_hour(self) -> int:
        return max(
            self.max_msgs_per_minute,
            _parse_int(self.config.get("max_msgs_per_hour"), DEFAULT_BRIDGE_MAX_PER_HOUR, minimum=1),
        )

    @property
    def quiet_hours_window(self) -> tuple[int, int] | None:
        try:
            return _parse_quiet_hours(self.config.get("quiet_hours"))
        except ChannelError:
            return None

    @classmethod
    def driver_info(cls, accounts: list[dict[str, Any]]) -> dict[str, Any]:
        return {
            "home_bridge": {
                "supported": True,
                "default_server_url": _default_bridge_server_url(),
                "bridges": [
                    {"id": "home_bridge", "name": "连接我电脑上的微信（推荐 · 不易封号）", "risk_level": "low"},
                    {"id": "mimicwx", "name": "云端微信容器 / MimicWX", "risk_level": "elevated"},
                ],
            }
        }

    @classmethod
    def prepare_account(
        cls, account_id: str, config: dict[str, Any], setup: str | None, accounts: list[dict[str, Any]]
    ) -> tuple[dict[str, Any], dict[str, Any]]:
        cfg = dict(config or {})
        _validate_bridge_config(cfg)
        _map_cards.validate(cfg, accounts, account_id)
        mode = str(cfg.get("connection_mode") or "mimicwx").strip().lower()
        if mode == "home_bridge":
            cfg["connection_mode"] = "home_bridge"
            if not str(cfg.get("bridge_token") or "").strip():
                cfg["bridge_token"] = secrets.token_urlsafe(32)
            cfg.setdefault("min_reply_delay_sec", DEFAULT_BRIDGE_MIN_DELAY_SEC)
            cfg.setdefault("max_reply_delay_sec", DEFAULT_BRIDGE_MAX_DELAY_SEC)
            cfg.setdefault("min_same_chat_gap_sec", DEFAULT_BRIDGE_SAME_CHAT_GAP_SEC)
            cfg.setdefault("max_msgs_per_minute", DEFAULT_BRIDGE_MAX_PER_MINUTE)
            cfg.setdefault("max_msgs_per_hour", DEFAULT_BRIDGE_MAX_PER_HOUR)
        return cfg, {}

    @classmethod
    def check_update(
        cls, current_config: dict[str, Any], updates: dict[str, Any], accounts: list[dict[str, Any]], account_id: str
    ) -> None:
        merged = dict(current_config or {})
        for k, v in (updates or {}).items():
            if v is None:
                merged.pop(k, None)
            else:
                merged[k] = v
        _validate_bridge_config(merged)
        if (current_config.get("gewe_token") and "gewe_api_origin" in updates
                and merged.get("gewe_api_origin") != current_config.get("gewe_api_origin")
                and updates.get("gewe_token") in (None, "***")):
            raise ChannelError("更改 GeWe 服务地址时需重新输入或清除 Token")
        _map_cards.validate(merged, accounts, account_id)

    @property
    def base_url(self) -> str:
        raw = str(self.config.get("base_url") or "").strip()
        return raw.rstrip("/") if raw else ""

    @property
    def api_token(self) -> str:
        return str(self.config.get("api_token") or "").strip()

    @property
    def novnc_url(self) -> str:
        return str(self.config.get("novnc_url") or "").strip()

    @property
    def allow_groups(self) -> bool:
        return _parse_bool(self.config.get("allow_groups"), default=False)

    @property
    def history_overlap_sec(self) -> int:
        return _parse_int(self.config.get("history_overlap_sec"), DEFAULT_HISTORY_OVERLAP_SEC, minimum=0)

    @property
    def poll_interval_sec(self) -> float:
        return _parse_float(self.config.get("poll_interval_sec"), DEFAULT_POLL_INTERVAL_SEC, minimum=0.2)

    def _make_http_client(self) -> httpx.Client:
        # 指向本机环回地址时关闭系统代理，避免容器/测试流量误走外部 HTTP_PROXY
        trust_env = not _is_loopback_url(self.base_url)
        return httpx.Client(timeout=20.0, trust_env=trust_env)

    def _auth_headers(self) -> dict[str, str]:
        if not self.api_token:
            return {}
        return {"Authorization": f"Bearer {self.api_token}"}

    # ---- 每账号位点与去重持久化（data/channel_sessions/<account_id>/state.json） ----

    @property
    def _state_file(self) -> Path:
        return self.session_dir / "state.json"

    def _prune_outbound_echoes_unlocked(self, now: float | None = None) -> None:
        ts = time.time() if now is None else float(now)
        cutoff = ts - OUTBOUND_ECHO_TTL_SEC
        kept = [
            e for e in self._outbound_echoes
            if isinstance(e, dict)
            and str(e.get("conversation_id") or "").strip()
            and str(e.get("text") or "").strip()
            and _parse_float(e.get("sent_at"), 0.0, minimum=0.0) >= cutoff
        ]
        if len(kept) > MAX_OUTBOUND_ECHOES:
            kept = kept[-MAX_OUTBOUND_ECHOES:]
        self._outbound_echoes = kept

    def _load_or_init_state(self, *, initial_cursor: int = 0) -> None:
        with self._state_io_lock:
            self.session_dir.mkdir(parents=True, exist_ok=True)
            loaded: dict[str, Any] = {}
            state_existed = self._state_file.is_file()
            if state_existed:
                try:
                    raw = json.loads(self._state_file.read_text(encoding="utf-8"))
                    if isinstance(raw, dict):
                        loaded = raw
                except (OSError, ValueError):
                    log.warning("读取微信账号位点文件失败（account_id=%s），重新初始化", self.account_id, exc_info=True)

            ckpt = _parse_int(loaded.get("checkpoint_time"), 0, minimum=0)
            init_at = _parse_int(loaded.get("initialized_at"), 0, minimum=0)
            cursor = _parse_int(loaded.get("message_cursor"), 0, minimum=0)
            recent_raw = loaded.get("recent_message_ids")
            recent_ids = [str(x).strip() for x in recent_raw if str(x).strip()] if isinstance(recent_raw, list) else []
            echoes_raw = loaded.get("outbound_echoes")

            if ckpt <= 0:
                # 冷启动保护：首次无已保存 checkpoint，直接锚定到当前时间，绝不重放历史微信聊天
                now_sec = int(time.time())
                self._initialized_at = now_sec
                self._checkpoint_time = now_sec
                self._message_cursor = max(0, int(initial_cursor))
                self._recent_order = collections.deque()
                self._recent_set = set()
                self._outbound_echoes = []
                self._skip_first_overlap = True
                self._save_state_unlocked()
                return

            self._checkpoint_time = ckpt
            self._initialized_at = init_at if init_at > 0 else ckpt
            self._message_cursor = cursor if cursor > 0 else max(0, int(initial_cursor))
            self._skip_first_overlap = False
            self._recent_order = collections.deque()
            self._recent_set = set()
            for mid in recent_ids[-MAX_RECENT_IDS:]:
                if mid not in self._recent_set:
                    self._recent_order.append(mid)
                    self._recent_set.add(mid)
            self._outbound_echoes = []
            if isinstance(echoes_raw, list):
                for entry in echoes_raw:
                    if not isinstance(entry, dict):
                        continue
                    cid = str(entry.get("conversation_id") or "").strip()
                    txt = _normalize_echo_text(str(entry.get("text") or ""))
                    sent_at = _parse_float(entry.get("sent_at"), 0.0, minimum=0.0)
                    if cid and txt and sent_at > 0:
                        self._outbound_echoes.append({
                            "conversation_id": cid,
                            "text": txt,
                            "sent_at": sent_at,
                        })
            self._prune_outbound_echoes_unlocked()

    def _save_state_unlocked(self) -> None:
        self.session_dir.mkdir(parents=True, exist_ok=True)
        self._prune_outbound_echoes_unlocked()
        payload = {
            "initialized_at": int(self._initialized_at),
            "checkpoint_time": int(self._checkpoint_time),
            "message_cursor": int(self._message_cursor),
            "recent_message_ids": list(self._recent_order),
            "outbound_echoes": list(self._outbound_echoes),
        }
        tmp = self._state_file.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(tmp, self._state_file)

    def _remember_message_id_unlocked(self, message_id: str) -> bool:
        clean = str(message_id or "").strip()
        if not clean:
            return True
        if clean in self._recent_set:
            return False
        self._recent_order.append(clean)
        self._recent_set.add(clean)
        while len(self._recent_order) > MAX_RECENT_IDS:
            evicted = self._recent_order.popleft()
            self._recent_set.discard(evicted)
        return True

    def _remember_message_id(self, message_id: str, *, persist: bool = True) -> bool:
        """若 message_id 尚未见过则登记并返回 True，重复则返回 False。"""
        with self._state_io_lock:
            added = self._remember_message_id_unlocked(message_id)
            if added and persist:
                self._save_state_unlocked()
            return added

    def _record_outbound_echo(self, conversation_id: str, text: str) -> dict[str, Any] | None:
        cid = str(conversation_id or "").strip()
        norm = _normalize_echo_text(text)
        if not cid or not norm:
            return None
        entry = {
            "conversation_id": cid,
            "text": norm,
            "sent_at": round(time.time(), 3),
        }
        with self._state_io_lock:
            self._prune_outbound_echoes_unlocked()
            self._outbound_echoes.append(entry)
            if len(self._outbound_echoes) > MAX_OUTBOUND_ECHOES:
                self._outbound_echoes = self._outbound_echoes[-MAX_OUTBOUND_ECHOES:]
            self._save_state_unlocked()
        return entry

    def _remove_outbound_echo(self, entry: dict[str, Any] | None) -> None:
        if entry is None:
            return
        with self._state_io_lock:
            for idx, existing in enumerate(self._outbound_echoes):
                if existing is entry or existing == entry:
                    self._outbound_echoes.pop(idx)
                    self._save_state_unlocked()
                    return

    def _consume_outbound_echo_unlocked(
        self,
        conversation_id: str,
        text: str,
        *,
        create_time: int = 0,
    ) -> bool:
        cid = str(conversation_id or "").strip()
        norm = _normalize_echo_text(text)
        if not cid or not norm:
            return False
        now = time.time()
        self._prune_outbound_echoes_unlocked(now)
        for idx, entry in enumerate(self._outbound_echoes):
            if entry.get("conversation_id") != cid or entry.get("text") != norm:
                continue
            sent_at = _parse_float(entry.get("sent_at"), 0.0, minimum=0.0)
            if sent_at <= 0 or (now - sent_at) > OUTBOUND_ECHO_TTL_SEC:
                continue
            if create_time > 0 and not ((sent_at - ECHO_TIME_BEFORE_SEC) <= create_time <= (sent_at + ECHO_TIME_AFTER_SEC)):
                continue
            self._outbound_echoes.pop(idx)
            return True
        return False

    def _advance_checkpoint(self, ts: int, *, cursor: int | None = None) -> None:
        with self._state_io_lock:
            if ts > self._checkpoint_time:
                self._checkpoint_time = int(ts)
            if cursor is not None and cursor > self._message_cursor:
                self._message_cursor = int(cursor)
            self._save_state_unlocked()

    def _advance_cursor_if_needed(self, cursor: int | None, *, persist: bool = True) -> None:
        if cursor is None or cursor <= 0:
            return
        with self._state_io_lock:
            if cursor > self._message_cursor:
                self._message_cursor = int(cursor)
                if persist:
                    self._save_state_unlocked()

    def _persist_recent_only(self) -> None:
        with self._state_io_lock:
            self._save_state_unlocked()

    # ---- 健康探测（GET /status，免鉴权） ----

    def _qr_hint(self, raw_status: str = "") -> str:
        prefix = f"当前微信状态：{raw_status or '等待扫码登录'}"
        if self.novnc_url:
            return f"{prefix}\n请打开 noVNC 扫码登录：{self.novnc_url}"
        return f"{prefix}\n请在 MimicWX ({self.base_url}) 中完成微信扫码登录"

    def _format_account_label(self, probe: dict[str, Any]) -> str:
        version = str(probe.get("version") or "").strip()
        ver_tag = f"v{version}" if version else ""
        if not probe.get("reachable"):
            return f"离线 · {self.base_url}"
        if not probe.get("logged_in"):
            raw = str(probe.get("raw_status") or "等待扫码").strip()
            parts = [raw, self.novnc_url or ver_tag]
            return " · ".join(p for p in parts if p)
        if not probe.get("db_available"):
            parts = ["已登录", "等待数据库", ver_tag]
            return " · ".join(p for p in parts if p)
        mode = "WS" if self._ws_connected else "轮询"
        contacts = probe.get("contacts")
        contacts_tag = f"{contacts} 联系人" if isinstance(contacts, int) and contacts >= 0 else ""
        return " · ".join(p for p in ("已登录", mode, contacts_tag, ver_tag) if p)

    def _managed_startup_remaining(self) -> float:
        container = self.config.get("managed_container")
        if not container:
            return 0.0
        now = time.monotonic()
        if now - self._startup_inspected_at >= MANAGED_STARTUP_POLL_SEC:
            try:
                state = self._docker("inspect", "--format", "{{.State.Status}}", container)
            except ChannelDeliveryError:
                state = ""
            started_at = None
            if state in ("running", "created"):
                try:
                    raw = self._docker("inspect", "--format", "{{.State.StartedAt}}", container)
                    stamp = datetime.fromisoformat(raw.replace("Z", "+00:00")).timestamp()
                    started_at = stamp if stamp > 0 else self._created_at
                except (ChannelDeliveryError, ValueError, OverflowError, OSError):
                    started_at = self._created_at
            self._managed_started_at = started_at
            self._startup_inspected_at = now
        if self._managed_started_at is None:
            return 0.0
        return max(0.0, MANAGED_STARTUP_GRACE_SEC - max(0.0, time.time() - self._managed_started_at))

    def probe_status(self, *, update_state: bool = True) -> dict[str, Any]:
        """探测 MimicWX `GET /status`（免鉴权），或在本机桥接模式下返回桥接实时快照。"""
        if self.is_home_bridge:
            snap = self._bridge_public_snapshot()
            logged_in = bool(snap["connected"] and snap["wechat_status"] == "logged_in")
            probe = {
                "reachable": bool(snap["connected"]),
                "logged_in": logged_in,
                "raw_status": snap["wechat_status"],
                "version": snap["wechat_version"],
                "db_available": logged_in,
                "contacts": 0,
                "listen_count": 0,
                "uptime_secs": 0,
                "message_cursor": self._message_cursor,
                "ws_connected": False,
                "novnc_url": "",
                "bridge_status": snap,
                "error": None if snap["connected"] else "等待本机微信桥接连接",
                "checked_at": time.time(),
            }
            self._last_probe = probe
            return dict(probe)
        if not self.base_url:
            probe = {
                "reachable": False,
                "logged_in": False,
                "raw_status": "",
                "version": "",
                "db_available": False,
                "contacts": 0,
                "listen_count": 0,
                "uptime_secs": 0,
                "message_cursor": 0,
                "ws_connected": False,
                "novnc_url": self.novnc_url,
                "error": "未配置 MimicWX 服务地址",
                "checked_at": time.time(),
            }
            self._last_probe = probe
            if update_state:
                self.set_state("needs_auth", error=probe["error"])
            return dict(probe)

        url = f"{self.base_url}/status"
        try:
            resp = self._http.get(url, timeout=5.0)
            if resp.status_code != 200:
                raise RuntimeError(f"HTTP {resp.status_code}")
            data = resp.json()
            if not isinstance(data, dict):
                raise RuntimeError("响应格式非 JSON 对象")
        except Exception as exc:
            err = f"无法连接 MimicWX ({self.base_url})：{exc}"
            probe = {
                "reachable": False,
                "logged_in": False,
                "raw_status": "",
                "version": "",
                "db_available": False,
                "contacts": 0,
                "listen_count": 0,
                "uptime_secs": 0,
                "message_cursor": 0,
                "ws_connected": self._ws_connected,
                "novnc_url": self.novnc_url,
                "error": err,
                "checked_at": time.time(),
            }
            if self._managed_startup_remaining() > 0:
                probe.update(starting=True, error=None)
            self._last_probe = probe
            if update_state and not self._stop_event.is_set():
                if probe.get("starting"):
                    self.set_state("connecting", account_label="正在启动微信实例", error=None)
                else:
                    self.set_state("error", account_label=self._format_account_label(probe), error=err)
            return dict(probe)

        raw_status = str(data.get("status") or "").strip()
        logged_in = raw_status == "已登录"
        db_available = bool(data.get("db_available", False))
        probe = {
            "reachable": True,
            "logged_in": logged_in,
            "raw_status": raw_status,
            "version": str(data.get("version") or "").strip(),
            "db_available": db_available,
            "contacts": _parse_int(data.get("contacts"), 0, minimum=0),
            "listen_count": _parse_int(data.get("listen_count"), 0, minimum=0),
            "uptime_secs": _parse_int(data.get("uptime_secs"), 0, minimum=0),
            "message_cursor": _parse_int(data.get("message_cursor"), 0, minimum=0),
            "ws_connected": self._ws_connected,
            "novnc_url": self.novnc_url,
            "error": None,
            "checked_at": time.time(),
        }
        self._last_probe = probe
        if update_state and not self._stop_event.is_set():
            label = self._format_account_label(probe)
            if not logged_in:
                self.set_state("qr_pending", qr_data=self._qr_hint(raw_status), account_label=label, error=None)
            elif not db_available:
                self.set_state("connecting", account_label=label, error=None)
            else:
                self.set_state("connected", account_label=label, error=None)
        return dict(probe)

    def health(self) -> dict[str, Any]:
        """返回最近一次探测结果与本地同步位点，供状态检查与测试断言使用。"""
        if self.is_home_bridge:
            snap = self._bridge_public_snapshot()
            logged_in = bool(snap["connected"] and snap["wechat_status"] == "logged_in")
            with self._state_io_lock:
                return {
                    "mode": "home_bridge",
                    "reachable": bool(snap["connected"]),
                    "logged_in": logged_in,
                    "db_available": logged_in,
                    "bridge_status": snap,
                    "checkpoint_time": self._checkpoint_time,
                    "initialized_at": self._initialized_at,
                    "message_cursor": self._message_cursor,
                }
        with self._state_io_lock:
            base = dict(self._last_probe)
            base.update({
                "ws_connected": self._ws_connected,
                "novnc_url": self.novnc_url,
                "checkpoint_time": self._checkpoint_time,
                "initialized_at": self._initialized_at,
                "message_cursor": self._message_cursor,
            })
            return base

    # ---- 生命周期 ----

    def start(self) -> None:
        if self.is_home_bridge:
            self.session_dir.mkdir(parents=True, exist_ok=True)
            if not self.bridge_token:
                self.persist_config({"bridge_token": secrets.token_urlsafe(32)})
            with self._click_gate:
                self._stopped = False
                self._stop_event.clear()
            self._load_or_init_state(initial_cursor=0)
            bound_hint = self.bound_bridge_host or self.bound_bridge_id
            label = f"等待电脑微信 · {bound_hint}" if bound_hint else "等待电脑微信连接"
            self.set_state("needs_auth", account_label=label, error=None)
            self._worker_thread = threading.Thread(
                target=self._bridge_watchdog_loop,
                name=f"wechat-bridge-{self.account_id}",
                daemon=True,
            )
            self._worker_thread.start()
            return
        if not self.base_url:
            self.set_state("needs_auth", error="请配置 MimicWX 服务地址（base_url）")
            return
        self.session_dir.mkdir(parents=True, exist_ok=True)
        with self._click_gate:
            self._stopped = False
            self._stop_event.clear()
        self._ws_connected = False
        probe = self.probe_status(update_state=True)
        self._load_or_init_state(initial_cursor=_parse_int(probe.get("message_cursor"), 0, minimum=0))
        self._worker_thread = threading.Thread(
            target=self._run_worker_thread,
            name=f"wechat-mimicwx-{self.account_id}",
            daemon=True,
        )
        self._worker_thread.start()

    def stop_receiving(self) -> None:
        """仅停止入站 WS/轮询拉取，保留 _http 客户端以便在途回复安全发出。"""
        self._stop_event.set()
        self._ws_connected = False
        with self._bridge_cond:
            self._bridge_poll_gen += 1
            self._bridge_cond.notify_all()
        loop = self._ws_loop
        conn = self._ws_conn
        if loop is not None and not loop.is_closed():
            if conn is not None:
                try:
                    asyncio.run_coroutine_threadsafe(conn.close(), loop)
                except Exception:
                    pass
            try:
                def _cancel_all() -> None:
                    for task in asyncio.all_tasks(loop):
                        task.cancel()
                loop.call_soon_threadsafe(_cancel_all)
            except Exception:
                pass
        thread = self._worker_thread
        if thread is not None and thread.is_alive() and thread is not threading.current_thread():
            thread.join(timeout=3.0)
        self._worker_thread = None
        self._ws_conn = None
        self._ws_loop = None

    def stop(self) -> None:
        self._stop_event.set()
        with self._click_gate:
            self._stopped = True
        with self._bridge_cond:
            self._bridge_poll_gen += 1
            self._fail_bridge_inflight_unlocked("微信账号已停止")
            self._bridge_queue.clear()
            self._bridge_cond.notify_all()
        self.stop_receiving()
        try:
            self._http.close()
        except Exception:
            pass
        self._http = self._make_http_client()
        self.set_state("disconnected")

    def logout(self) -> None:
        if self.is_home_bridge:
            self.persist_config({"bound_bridge_id": None, "bound_bridge_host": None})
            with self._bridge_cond:
                self._bridge_active.clear()
                self._bridge_poll_gen += 1
                self._fail_bridge_inflight_unlocked("已解绑本机桥接")
                self._bridge_queue.clear()
                self._bridge_cond.notify_all()
            self.stop()
            return
        super().logout()

    def start_login(self) -> LoginState:
        """触发即时状态探活；未登录时返回 qr_pending 并附带 noVNC 扫码指引，已登录则保持连接。"""
        if self.is_home_bridge:
            if self._worker_thread is None or not self._worker_thread.is_alive():
                self.start()
            return self.state()
        if self._worker_thread is None or not self._worker_thread.is_alive():
            self.start()
        else:
            self.probe_status(update_state=True)
        return self.state()

    @classmethod
    def supports_managed_instances(cls) -> bool:
        return bool(os.environ.get("PCA_WECHAT_MANAGED_IMAGE"))

    @staticmethod
    def _docker(*args: str) -> str:
        try:
            return subprocess.run(["docker", *args], capture_output=True, text=True, check=True,
                                  timeout=35 if args[0] == "stop" else 15).stdout.strip()
        except (OSError, subprocess.SubprocessError) as exc:
            raise ChannelDeliveryError("微信容器操作失败，请检查托管设备的 Docker 与 MimicWX 镜像") from exc

    _image_ids_cache: dict[str, tuple[int, int]] = {}

    @classmethod
    def _image_user_ids(cls, image: str) -> tuple[int, int]:
        image_id = cls._docker("image", "inspect", "--format", "{{.ID}}", image)
        if image_id not in cls._image_ids_cache:
            try:
                output = cls._docker("run", "--rm", "--entrypoint", "sh", image, "-c",
                                     "id -u wechat && id -g wechat")
                uid, gid = output.splitlines()
                if not (uid.isascii() and uid.isdecimal() and gid.isascii() and gid.isdecimal()):
                    raise ValueError
                cls._image_ids_cache[image_id] = (int(uid), int(gid))
            except (ValueError, ChannelDeliveryError):
                return (1000, 1000)
        return cls._image_ids_cache[image_id]

    @classmethod
    def provision_instance(cls, account_id: str, state_dir: Path) -> dict[str, str]:
        image = os.environ.get("PCA_WECHAT_MANAGED_IMAGE")
        if not image:
            raise ChannelDeliveryError("这台设备尚未启用微信实例自动安装")
        uid, gid = cls._image_user_ids(image)
        state_dir.mkdir(mode=0o700, parents=True)
        try:
            token = secrets.token_urlsafe(32)
            (state_dir / "wechat").mkdir(mode=0o700)
            (state_dir / "files").mkdir(mode=0o700)
            (state_dir / "config.toml").write_text(f'[api]\ntoken = "{token}"\n', encoding="utf-8")
            (state_dir / "vnc-password").write_text(secrets.token_hex(4) + "\n", encoding="utf-8")
            (state_dir / "config.toml").chmod(0o600)
            (state_dir / "vnc-password").chmod(0o600)
            machine_id = state_dir / "machine-id"
            machine_id.write_text(secrets.token_hex(16) + "\n", encoding="ascii")
            machine_id.chmod(0o644)
            if getattr(os, "geteuid", lambda: -1)() == 0:
                for filename in ("wechat", "files", "config.toml"):
                    os.chown(state_dir / filename, uid, gid)
            network = os.environ.get("PCA_WECHAT_MANAGED_NETWORK", "bridge")
            name = f"pca-{account_id}"
            cls._docker(
                "create", "--name", name, "--label", f"org.careeragent.wechat={state_dir}",
                "--hostname", f"wechat-{account_id[-12:]}", "--stop-timeout", "30",
                "--mount", f"type=bind,source={machine_id},target=/etc/machine-id,readonly",
                "--mount", f"type=bind,source={machine_id},target=/var/lib/dbus/machine-id,readonly",
                "--network", network, "--init", "--restart", "unless-stopped",
                "--cap-add=SYS_ADMIN", "--cap-add=SYS_PTRACE", "--security-opt=seccomp=unconfined",
                "--security-opt=apparmor=unconfined", "--shm-size=512m", "--publish", "127.0.0.1::8899",
                "--mount", f"type=bind,source={state_dir / 'wechat'},target=/home/wechat/.xwechat",
                "--mount", f"type=bind,source={state_dir / 'files'},target=/home/wechat/Documents/xwechat_files",
                "--mount", f"type=bind,source={state_dir / 'config.toml'},target=/home/wechat/mimicwx-linux/config.toml",
                "--mount", f"type=bind,source={state_dir / 'vnc-password'},target=/run/secrets/vnc_password,readonly",
                image,
            )
            cls._docker("start", name)
            bind = cls._docker("port", name, "8899/tcp")
            if not re.fullmatch(r"127\.0\.0\.1:[0-9]+", bind):
                raise ChannelDeliveryError("无法读取微信实例的本机端口")
            return {"base_url": f"http://{bind}", "api_token": token}
        except Exception:
            cls.remove_managed_instance(state_dir)
            raise

    @classmethod
    def _reclaim_managed_dir(cls, state_dir: Path, image: str | None) -> None:
        host_uid = getattr(os, "geteuid", lambda: 0)()
        host_gid = getattr(os, "getegid", lambda: 0)()
        if host_uid == 0 or not state_dir.exists() or not image:
            return
        cls._docker(
            "run", "--rm", "--user", "0:0", "--entrypoint", "sh",
            "--mount", f"type=bind,source={state_dir},target=/cleanup",
            image, "-c", f"chown -R {int(host_uid)}:{int(host_gid)} /cleanup",
        )

    @classmethod
    def remove_managed_instance(cls, state_dir: Path) -> None:
        ids = cls._docker("ps", "-aq", "--filter", f"label=org.careeragent.wechat={state_dir}").splitlines()
        image: str | None = None
        if ids:
            try:
                image = cls._docker("inspect", "--format", "{{.Image}}", ids[0]) or None
            except ChannelDeliveryError:
                image = None
            try:
                cls._docker("stop", "-t", "30", *ids)
            except ChannelDeliveryError:
                pass
            if getattr(os, "geteuid", lambda: 0)() != 0 and state_dir.exists():
                cls._reclaim_managed_dir(state_dir, image or os.environ.get("PCA_WECHAT_MANAGED_IMAGE"))
            cls._docker("rm", "-f", "-v", *ids)
        if state_dir.exists():
            try:
                shutil.rmtree(state_dir)
            except PermissionError as exc:
                fallback_image = image or os.environ.get("PCA_WECHAT_MANAGED_IMAGE")
                if getattr(os, "geteuid", lambda: 0)() != 0 and fallback_image:
                    cls._reclaim_managed_dir(state_dir, fallback_image)
                    shutil.rmtree(state_dir)
                else:
                    raise ChannelDeliveryError("无法清理微信实例目录，请检查宿主机目录权限") from exc

    @staticmethod
    def _endpoint_host_port(url: str) -> tuple[str, int, int] | None:
        """返回 (normalized_host, port, family)，family: 4=IPv4/hostname, 6=IPv6, 0=localhost。"""
        parsed = urllib.parse.urlparse(url.strip())
        if parsed.scheme not in ("http", "https") or not parsed.hostname:
            return None
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
        host = parsed.hostname.lower()
        if host == "localhost":
            return ("127.0.0.1", port, 0)
        if host == "::1":
            return ("::1", port, 6)
        if ":" in host:
            return (host, port, 6)
        return (host, port, 4)

    @staticmethod
    def _port_binding_matches(base_url: str, port_output: str) -> bool:
        target = WeChatChannelAdapter._endpoint_host_port(base_url)
        if target is None:
            return False
        target_host, target_port, target_family = target
        for raw_line in port_output.splitlines():
            line = raw_line.strip()
            if not line or ":" not in line:
                continue
            host_part, _, port_part = line.rpartition(":")
            host_part = host_part.strip("[]").lower()
            if not port_part.isascii() or not port_part.isdecimal():
                continue
            if int(port_part) != target_port:
                continue
            # Wildcard host bindings only authorize local loopback endpoints of matching IP family, never remote hosts.
            if host_part == "0.0.0.0":
                if target_host == "127.0.0.1" and target_family in (0, 4):
                    return True
                continue
            if host_part == "::":
                if (target_host == "::1" and target_family == 6) or (target_host == "127.0.0.1" and target_family == 0):
                    return True
                continue
            if host_part == "127.0.0.1" and target_host == "127.0.0.1" and target_family in (0, 4):
                return True
            if host_part == "::1" and ((target_host == "::1" and target_family == 6) or (target_host == "127.0.0.1" and target_family == 0)):
                return True
            if host_part == target_host:
                return True
        return False

    def _login_container_spec(self) -> tuple[str | None, str | None, str | None]:
        """返回 (container, expected_base_url, expected_state_dir)。"""
        managed = self.config.get("managed_container")
        if isinstance(managed, str) and re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]*", managed):
            state_dir = self.config.get("managed_state_dir")
            return (managed, None, str(state_dir) if state_dir else None)
        try:
            config = json.loads(os.environ.get("PCA_WECHAT_LOGIN_CONTAINERS", "{}"))
        except ValueError:
            config = {}
        if not isinstance(config, dict):
            return (None, None, None)
        entry = config.get(self.account_id)
        expected_base: str | None = None
        container: Any = None
        if isinstance(entry, str):
            container = entry
        elif isinstance(entry, dict):
            container = entry.get("container")
            raw_base = entry.get("base_url")
            if isinstance(raw_base, str) and raw_base.strip():
                expected_base = raw_base.strip().rstrip("/")
        if not isinstance(container, str) or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]*", container):
            return (None, None, None)
        return (container, expected_base, None)

    def _verified_login_container(self) -> tuple[str | None, str | None]:
        """校验桌面容器与当前 base_url 指向同一 MimicWX 实例，防止跨实例读屏或点击。"""
        container, expected_base, expected_state_dir = self._login_container_spec()
        if not container:
            return (None, None)
        if expected_base and self._endpoint_host_port(self.base_url) != self._endpoint_host_port(expected_base):
            return (None, "微信实例地址与管理员绑定的登录容器不一致")
        if expected_state_dir:
            try:
                label = self._docker("inspect", "--format", '{{index .Config.Labels "org.careeragent.wechat"}}', container)
            except ChannelDeliveryError:
                return (None, "无法校验托管微信容器归属")
            if label != expected_state_dir:
                return (None, "托管微信容器归属不匹配")
        try:
            published = self._docker("port", container, "8899/tcp")
        except ChannelDeliveryError:
            return (None, "无法校验微信容器端口绑定")
        if not self._port_binding_matches(self.base_url, published):
            return (None, "微信实例地址与登录容器端口不匹配")
        return (container, None)

    def _observe_wechat_ui(self, container: str) -> list[dict[str, Any]] | None:
        try:
            output = self._docker("exec", "--user", "wechat", "--env", "DISPLAY=:1", container,
                                  "/usr/bin/python3", "-c", _ATSPI_OBSERVER)
            return json.loads(output)
        except (ChannelDeliveryError, ValueError):
            return None

    def _read_qr(self, container: str) -> str | None:
        docker = ["docker", "exec", "--user", "wechat", "--env", "DISPLAY=:1"]
        try:
            screen = subprocess.run(
                [*docker, container, "import", "-window", "root", "png:-"],
                capture_output=True, timeout=4, check=True,
            ).stdout
            codes = subprocess.run(
                [*docker, "-i", container, "zbarimg", "--quiet", "--raw", "--set", "disable", "--set", "qrcode.enable", "-"],
                input=screen, capture_output=True, timeout=4,
            )
        except (OSError, subprocess.SubprocessError):
            return None
        if codes.returncode == 0:
            # Re-encode the WeChat QR only; the desktop image never leaves the runner.
            payloads = [
                line for line in codes.stdout.decode("utf-8", errors="replace").splitlines()
                if re.fullmatch(r"https?://(?:login\.weixin\.qq\.com/l|weixin\.qq\.com/x)/[^\s]{1,512}", line)
            ]
            if len(payloads) == 1:
                return payloads[0]
        return None

    def _challenge(self, stage: str, message: str, actions: list[str] | None = None, **fields: Any) -> dict[str, Any]:
        public_fields = {k: v for k, v in fields.items() if not k.startswith("_")}
        with self._state_lock:
            status = self.state().status
            # The worker may have observed a successful login while the desktop was being read.
            if self._last_probe.get("logged_in") and stage not in ("connected", "syncing"):
                if self._last_probe.get("db_available"):
                    stage, message = "connected", "微信已连接"
                else:
                    stage, message = "syncing", "正在同步微信数据"
                public_fields, actions = {}, []
            if self._last_login_stage != stage:
                log.info("微信登录阶段 account_id=%s stage=%s", self.account_id, stage)
                self._last_login_stage = stage
            return dict(stage=stage, status=status, message=message, actions=actions or [], **public_fields)

    def login_challenge(self) -> dict[str, Any]:
        if self._stopped or self._stop_event.is_set():
            raise ChannelConflict("请先启用渠道账号")
        if self.is_home_bridge:
            return self._bridge_login_challenge()
        probe = self.probe_status(update_state=True)
        if probe.get("logged_in"):
            if probe.get("db_available"):
                return self._challenge("connected", "微信已连接")
            return self._challenge("syncing", "正在同步微信数据")
        starting_message = "正在启动微信并准备二维码…"
        if not probe.get("reachable"):
            if probe.get("starting"):
                return self._challenge("starting", starting_message)
            return self._challenge("unavailable", probe.get("error") or "微信服务不可用")
        container, mismatch = self._verified_login_container()
        if mismatch:
            return self._challenge("unavailable", mismatch)
        if container:
            widgets = self._observe_wechat_ui(container)
            challenge = _classify_wechat_ui(widgets or [])
            if challenge:
                return self._challenge(**challenge)
            payload = self._read_qr(container)
            if payload:
                return self._challenge("qr_ready", "用手机微信扫一扫", qr_payload=payload)
            if self._managed_startup_remaining() > 0:
                return self._challenge("starting", starting_message)
            if widgets == []:
                return self._challenge("unavailable", "微信登录窗口未就绪，请稍后重试或重连")
            if widgets is None:
                message = "暂时无法读取微信登录状态，请稍后重试"
                if self.novnc_url:
                    message += "，或打开微信登录窗口检查。"
                return self._challenge("unavailable", message)
        message = "等待微信显示二维码…"
        if self.novnc_url:
            message += "可在微信登录窗口刷新二维码。"
        return self._challenge("unavailable", message)

    def _login_widgets(self, container: str) -> list[dict[str, Any]]:
        if self._stopped or self._stop_event.is_set():
            raise ChannelConflict("渠道连接已停用")
        probe = self.probe_status(update_state=True)
        if probe.get("logged_in"):
            raise ChannelConflict("微信已登录")
        if not probe.get("reachable"):
            raise ChannelConflict("微信登录窗口尚未就绪")
        return self._observe_wechat_ui(container) or []

    def _exec_verified_click(self, container: str, stage: str, names: tuple[str, ...]) -> None:
        try:
            res = subprocess.run(
                ["docker", "exec", "--user", "wechat", "--env", "DISPLAY=:1", container,
                 "/usr/bin/python3", "-c", _ATSPI_OBSERVER, "click", stage, json.dumps(list(names), ensure_ascii=False)],
                capture_output=True, text=True, timeout=15,
            )
        except (OSError, subprocess.SubprocessError) as exc:
            raise ChannelDeliveryError("微信容器操作失败，请检查托管设备的 Docker 与 MimicWX 镜像") from exc
        if res.returncode == 3:
            raise ChannelConflict("当前登录窗口状态已变化，已取消点击")
        if res.returncode != 0:
            raise ChannelDeliveryError("微信容器操作失败，请检查托管设备的 Docker 与 MimicWX 镜像")

    def _click_login_button(
        self,
        container: str,
        widgets: list[dict[str, Any]],
        names: tuple[str, ...],
        *,
        stage: str,
        win_id: Any = None,
    ) -> None:
        candidates = [w for w in widgets if win_id is None or w.get("win") == win_id]
        for name in names:
            for widget in candidates:
                if widget["role"] != "push button" or widget["name"] != name:
                    continue
                bounds = widget.get("bounds")
                if bounds and len(bounds) == 4:
                    x, y, w, h = bounds
                    if w > 0 and h > 0 and x >= 0 and y >= 0:
                        with self._click_gate:
                            if self._stopped or self._stop_event.is_set():
                                raise ChannelConflict("渠道连接已停用")
                            self._exec_verified_click(container, stage, names)
                        return
        raise ChannelConflict("当前登录窗口未显示操作按钮")

    def login_action(self, action: str) -> dict[str, Any]:
        if self.is_home_bridge:
            return self._bridge_login_action(action)
        if action not in {"dismiss_notice", "quick_login", "switch_to_qr", "refresh_qr"}:
            raise ChannelError("未知的微信登录操作")
        if self._stopped or self._stop_event.is_set():
            raise ChannelConflict("渠道连接已停用")
        container, mismatch = self._verified_login_container()
        if mismatch:
            raise ChannelConflict(mismatch)
        if not container:
            raise ChannelConflict("此账号没有授权的微信登录容器")
        if not self._login_action_lock.acquire(blocking=False):
            raise ChannelConflict("操作过于频繁，请稍后再试")
        try:
            now = time.monotonic()
            if now - self._last_login_action < 3 or (action == "switch_to_qr" and now - self._last_switch < 8):
                raise ChannelConflict("操作过于频繁，请稍后再试")
            widgets = self._login_widgets(container)
            challenge = _classify_wechat_ui(widgets)
            if not challenge or action not in challenge["actions"]:
                raise ChannelConflict("当前登录阶段不支持此操作")
            if challenge["stage"] == "risk_notice":
                names = ("我知道了", "确定")
            elif action == "refresh_qr":
                names = ("重新扫码", "刷新")
            elif action == "switch_to_qr":
                names = ("切换账号",)
            else:
                names = ("登录",)
            self._last_login_action = time.monotonic()
            if action == "switch_to_qr":
                self._last_switch = self._last_login_action
            self._click_login_button(container, widgets, names, stage=challenge["stage"], win_id=challenge.get("_action_win"))
            if action == "switch_to_qr" and challenge["stage"] == "risk_notice":
                time.sleep(0.6)
                widgets = self._login_widgets(container)
                next_stage = _classify_wechat_ui(widgets)
                if not next_stage or next_stage["stage"] != "quick_login":
                    raise ChannelConflict("当前登录窗口无法切换账号")
                self._click_login_button(container, widgets, ("切换账号",), stage="quick_login", win_id=next_stage.get("_action_win"))
            time.sleep(0.5)
            return self.login_challenge()
        finally:
            self._login_action_lock.release()

    # ---- 家庭本机纯 GUI 桥接协议与服务端防风控引擎 ----

    def _bridge_is_online_unlocked(self, now_mono: float | None = None) -> bool:
        hb = _parse_float(self._bridge_active.get("last_heartbeat_mono"), 0.0, minimum=0.0)
        if hb <= 0:
            return False
        cur = time.monotonic() if now_mono is None else now_mono
        return (cur - hb) <= BRIDGE_HEARTBEAT_TIMEOUT_SEC

    def _bridge_rate_counts_unlocked(self, now_mono: float | None = None) -> tuple[int, int]:
        cur = time.monotonic() if now_mono is None else now_mono
        while self._bridge_sent_times and (cur - self._bridge_sent_times[0]) > 3600.0:
            self._bridge_sent_times.popleft()
        per_hour = len(self._bridge_sent_times)
        per_min = sum(1 for ts in self._bridge_sent_times if (cur - ts) <= 60.0)
        return per_min, per_hour

    def _fail_bridge_inflight_unlocked(self, error: str) -> None:
        for entry in list(self._bridge_inflight.values()):
            entry["ok"] = False
            entry["error"] = error
            entry["event"].set()
        self._bridge_inflight.clear()

    def _bridge_public_snapshot(self) -> dict[str, Any]:
        with self._bridge_cond:
            online = self._bridge_is_online_unlocked()
            active = dict(self._bridge_active) if online else {}
            per_min, per_hour = self._bridge_rate_counts_unlocked()
        return {
            "mode": "home_bridge",
            "connected": online,
            "bridge_id": str(active.get("bridge_id") or ""),
            "host": str(active.get("host") or ""),
            "platform": str(active.get("platform") or ""),
            "gui_backend": str(active.get("gui_backend") or ""),
            "wechat_status": str(active.get("wechat_status") or ("offline" if not online else "unknown")),
            "wechat_account": str(active.get("wechat_account") or ""),
            "wechat_version": str(active.get("wechat_version") or ""),
            "last_heartbeat_at": float(active.get("last_heartbeat_at") or 0.0) if online else 0.0,
            "bound_bridge_id": self.bound_bridge_id,
            "bound_bridge_host": self.bound_bridge_host,
            "msgs_last_minute": per_min,
            "msgs_last_hour": per_hour,
            "max_msgs_per_minute": self.max_msgs_per_minute,
            "max_msgs_per_hour": self.max_msgs_per_hour,
            "quiet_hours": str(self.config.get("quiet_hours") or "").strip(),
            "in_quiet_hours": _in_quiet_hours(self.quiet_hours_window),
        }

    def public_meta(self) -> dict[str, Any]:
        if not self.is_home_bridge:
            return {}
        return {"bridge_status": self._bridge_public_snapshot()}

    def _bridge_setup_commands(self) -> dict[str, Any]:
        configured_url = self.bridge_public_url
        suggested = _detect_bridge_server_urls()
        server_url = configured_url or "<请填写家庭电脑可访问的服务端地址，如 http://100.66.156.60:8787>"
        token = self.bridge_token
        aid = self.account_id
        unix_cmd = (
            f"PCA_BRIDGE_TOKEN={shlex.quote(token)} "
            f"python3 scripts/wechat_gui_bridge.py "
            f"--server {shlex.quote(server_url)} --account {shlex.quote(aid)} --save"
        )
        ps_url = server_url.replace("'", "''")
        ps_aid = aid.replace("'", "''")
        ps_tok = token.replace("'", "''")
        win_cmd = (
            f"$env:PCA_BRIDGE_TOKEN='{ps_tok}'; "
            f"python scripts\\wechat_gui_bridge.py --server '{ps_url}' --account '{ps_aid}' --save"
        )
        return {
            "server_url": server_url,
            "server_url_is_placeholder": not bool(configured_url),
            "suggested_server_urls": suggested,
            "command_unix": unix_cmd,
            "command_win": win_cmd,
        }

    def bridge_launcher(self, platform_name: str, *, server_url: str = "") -> dict[str, Any]:
        if not self.is_home_bridge:
            raise ChannelConflict("当前微信账号未启用本机电脑连接模式")
        if self._stopped or self._stop_event.is_set():
            raise ChannelConflict("请先启用渠道账号")
        plat = str(platform_name or "").strip().lower()
        if plat not in ("macos", "windows"):
            raise ChannelError("请选择要下载的系统版本（macos 或 windows）")
        resolved_url = _validate_launcher_server_url(server_url or self.bridge_public_url)
        if not self.bridge_token:
            self.persist_config({"bridge_token": secrets.token_urlsafe(32)})
        if plat == "macos":
            filename, b64 = _build_macos_launcher_zip(
                server_url=resolved_url,
                account_id=self.account_id,
                token=self.bridge_token,
                account_name=self.name,
            )
            return {
                "platform": "macos",
                "filename": filename,
                "mime": "application/zip",
                "encoding": "base64",
                "content": b64,
                "server_url": resolved_url,
            }
        filename, text = _build_windows_launcher_bat(
            server_url=resolved_url,
            account_id=self.account_id,
            token=self.bridge_token,
            account_name=self.name,
        )
        return {
            "platform": "windows",
            "filename": filename,
            "mime": "text/plain; charset=utf-8",
            "encoding": "utf-8",
            "content": text,
            "server_url": resolved_url,
        }

    def _bridge_login_challenge(self) -> dict[str, Any]:
        snap = self._bridge_public_snapshot()
        cmds = self._bridge_setup_commands()
        actions = ["rotate_token"]
        if snap["bound_bridge_id"]:
            actions.append("unbind_bridge")
        bridge_payload = {
            **snap,
            **cmds,
            "account_id": self.account_id,
            "token": self.bridge_token,
        }
        if not snap["connected"]:
            bound = snap["bound_bridge_host"] or snap["bound_bridge_id"]
            msg = (
                f"正在等待已绑定的电脑「{bound}」连接…"
                if bound
                else "请在常用电脑登录官方微信，下载下方一键连接器并双击运行"
            )
            return dict(
                stage="waiting_bridge",
                status=self.state().status,
                message=msg,
                actions=actions,
                bridge=bridge_payload,
            )
        wstatus = snap["wechat_status"]
        host = snap["host"] or snap["bridge_id"]
        if wstatus == "logged_in":
            who = f"（{snap['wechat_account']}）" if snap["wechat_account"] else ""
            return dict(
                stage="connected",
                status=self.state().status,
                message=f"已通过「{host}」本机原生微信连接{who}",
                actions=actions,
                bridge=bridge_payload,
            )
        if wstatus == "waiting_login":
            return dict(
                stage="wechat_logged_out",
                status=self.state().status,
                message=f"「{host}」已连接，请在该电脑的官方微信窗口完成扫码登录",
                actions=actions,
                bridge=bridge_payload,
            )
        return dict(
            stage="wechat_not_running",
            status=self.state().status,
            message=f"「{host}」已连接，但尚未检测到运行中的官方微信，请先打开微信客户端",
            actions=actions,
            bridge=bridge_payload,
        )

    def _bridge_login_action(self, action: str) -> dict[str, Any]:
        if self._stopped or self._stop_event.is_set():
            raise ChannelConflict("渠道连接已停用")
        if action not in {"rotate_token", "unbind_bridge"}:
            raise ChannelError("未知的桥接操作")
        if action == "rotate_token":
            new_token = secrets.token_urlsafe(32)
            self.persist_config({
                "bridge_token": new_token,
                "bound_bridge_id": None,
                "bound_bridge_host": None,
            })
            with self._bridge_cond:
                self._bridge_active.clear()
                self._bridge_poll_gen += 1
                self._fail_bridge_inflight_unlocked("桥接令牌已重置")
                self._bridge_queue.clear()
                self._bridge_cond.notify_all()
            self.set_state("needs_auth", account_label="等待电脑微信连接", error=None)
            return self._bridge_login_challenge()
        # unbind_bridge：解除当前设备锁定，允许切换到另一台电脑运行微信
        self.persist_config({"bound_bridge_id": None, "bound_bridge_host": None})
        with self._bridge_cond:
            self._bridge_active.clear()
            self._bridge_poll_gen += 1
            self._fail_bridge_inflight_unlocked("已解除设备绑定")
            self._bridge_queue.clear()
            self._bridge_cond.notify_all()
        self.set_state("needs_auth", account_label="等待新电脑连接", error=None)
        return self._bridge_login_challenge()

    def _bridge_watchdog_loop(self) -> None:
        while not self._stop_event.wait(3.0):
            dropped_host = ""
            with self._bridge_cond:
                hb = _parse_float(self._bridge_active.get("last_heartbeat_mono"), 0.0, minimum=0.0)
                if hb > 0 and (time.monotonic() - hb) > BRIDGE_HEARTBEAT_TIMEOUT_SEC:
                    dropped_host = str(self._bridge_active.get("host") or self._bridge_active.get("bridge_id") or "")
                    self._bridge_active.clear()
                    self._fail_bridge_inflight_unlocked("电脑微信连接已超时离线")
                    self._bridge_cond.notify_all()
            if dropped_host and not self._stop_event.is_set():
                self.set_state(
                    "disconnected",
                    account_label=f"电脑微信离线 · {dropped_host}",
                    error=f"电脑「{dropped_host}」的微信连接已断开，请检查该电脑是否休眠、断网或关闭了连接器窗口",
                )

    def _verify_bridge_token(self, headers: dict[str, str]) -> dict[str, Any] | None:
        if not self.is_home_bridge:
            return {"status_code": 403, "body": {"error": "当前微信账号未启用本机桥接模式"}}
        if self._stopped or self._stop_event.is_set():
            return {"status_code": 409, "body": {"error": "微信账号已停用"}}
        expected = self.bridge_token
        provided = str(headers.get("x-pca-bridge-token") or "").strip()
        if not provided:
            auth = str(headers.get("authorization") or "")
            scheme, _, bearer_tok = auth.partition(" ")
            if scheme.lower() == "bearer":
                provided = bearer_tok.strip()
        if not expected or not provided or not hmac.compare_digest(provided, expected):
            return {"status_code": 401, "body": {"error": "桥接令牌无效"}}
        return None

    def _verify_bridge_request(
        self, headers: dict[str, str], payload: dict[str, Any]
    ) -> tuple[dict[str, Any] | None, str, str]:
        tok_err = self._verify_bridge_token(headers)
        if tok_err is not None:
            return (tok_err, "", "")
        bridge_id = str(payload.get("bridge_id") or "").strip()
        if not bridge_id or not _BRIDGE_ID_RE.fullmatch(bridge_id):
            return ({"status_code": 400, "body": {"error": "缺少合法的 bridge_id"}}, "", "")
        host = str(payload.get("host") or "").strip()[:80] or bridge_id
        bound = self.bound_bridge_id
        if bound and bound != bridge_id:
            bound_label = self.bound_bridge_host or bound
            return (
                {
                    "status_code": 403,
                    "body": {"error": f"此账号已绑定设备「{bound_label}」，请先在控制台解除绑定后再切换设备"},
                },
                "",
                "",
            )
        if not bound:
            self.persist_config({"bound_bridge_id": bridge_id, "bound_bridge_host": host})
        elif host and host != self.bound_bridge_host:
            self.persist_config({"bound_bridge_host": host})
        return (None, bridge_id, host)

    def _update_bridge_heartbeat(self, bridge_id: str, host: str, payload: dict[str, Any]) -> None:
        platform_name = str(payload.get("platform") or "").strip()[:32]
        gui_backend = str(payload.get("gui_backend") or "").strip()[:48]
        wechat_status = str(payload.get("wechat_status") or "logged_in").strip().lower()
        if wechat_status not in ("logged_in", "waiting_login", "not_running"):
            wechat_status = "unknown"
        wechat_account = str(payload.get("wechat_account") or "").strip()[:80]
        wechat_version = str(payload.get("wechat_version") or "").strip()[:32]
        now_mono = time.monotonic()
        now_wall = time.time()
        with self._bridge_cond:
            prev_status = str(self._bridge_active.get("wechat_status") or "")
            prev_host = str(self._bridge_active.get("host") or "")
            self._bridge_active = {
                "bridge_id": bridge_id,
                "host": host,
                "platform": platform_name or self._bridge_active.get("platform") or "",
                "gui_backend": gui_backend or self._bridge_active.get("gui_backend") or "",
                "wechat_status": wechat_status,
                "wechat_account": wechat_account or self._bridge_active.get("wechat_account") or "",
                "wechat_version": wechat_version or self._bridge_active.get("wechat_version") or "",
                "last_heartbeat_mono": now_mono,
                "last_heartbeat_at": now_wall,
            }
        cur_state = self.state()
        if wechat_status == "logged_in":
            label = " · ".join(p for p in ("电脑微信", host, wechat_account) if p)
            if cur_state.status != "connected" or cur_state.account_label != label or cur_state.error:
                self.set_state("connected", account_label=label, error=None)
        elif wechat_status == "waiting_login":
            label = f"等待微信扫码 · {host}"
            if cur_state.status != "qr_pending" or prev_status != wechat_status or prev_host != host:
                self.set_state("qr_pending", account_label=label, error=None)
        else:
            label = f"未打开微信 · {host}"
            if cur_state.status != "disconnected" or prev_status != wechat_status or prev_host != host:
                self.set_state("disconnected", account_label=label, error=f"请先在「{host}」打开官方微信客户端")

    def _ingest_bridge_message(self, item: dict[str, Any], *, host: str) -> dict[str, Any]:
        if not isinstance(item, dict):
            return {"ok": True, "ignored": "invalid_item"}
        chat_name = str(item.get("chat_name") or item.get("conversation_name") or "").strip()
        sender_name = str(item.get("sender_name") or chat_name).strip()
        text = str(item.get("text") or "").strip()
        is_group = _parse_bool(item.get("is_group"), default=False)
        if not chat_name:
            return {"ok": True, "ignored": "missing_chat_name"}
        if is_group and not self.allow_groups:
            return {"ok": True, "ignored": "group_disabled"}
        if (
            chat_name.lower() in IGNORED_BRIDGE_CHAT_NAMES
            or _is_ignored_conversation(chat_name, sender_name, is_group=is_group)
        ):
            return {"ok": True, "ignored": "system_or_official_account"}
        if not text:
            return {"ok": True, "ignored": "empty_text"}
        raw_ts = _parse_float(item.get("timestamp"), 0.0, minimum=0.0)
        ts = raw_ts if raw_ts > 0 else time.time()
        msg_id = str(item.get("msg_id") or item.get("message_id") or "").strip()
        if not msg_id:
            digest = hashlib.sha256(
                f"{chat_name}\x00{sender_name}\x00{text}\x00{int(ts) // 2}".encode("utf-8")
            ).hexdigest()[:24]
            msg_id = f"hb:{digest}"
        with self._state_io_lock:
            if msg_id in self._recent_set:
                return {"ok": True, "duplicate": True}
            if self._consume_outbound_echo_unlocked(chat_name, text, create_time=int(ts)):
                self._remember_message_id_unlocked(msg_id)
                self._save_state_unlocked()
                return {"ok": True, "ignored": "outbound_echo"}
            self._remember_message_id_unlocked(msg_id)
            if int(ts) > self._checkpoint_time:
                self._checkpoint_time = int(ts)
            self._save_state_unlocked()
        inbound = InboundEvent(
            account_id=self.account_id,
            driver=self.channel_type,
            external_event_id=msg_id,
            external_user_id=sender_name if is_group else chat_name,
            external_chat_id=chat_name,
            text=text,
            kind="text",
            sender_name=sender_name or chat_name,
            chat_type="group" if is_group else "direct",
            meta={
                "wechat_message_id": msg_id,
                "wechat_conversation_id": chat_name,
                "wechat_conversation_name": chat_name,
                "wechat_sender_name": sender_name,
                "wechat_is_group": is_group,
                "wechat_bridge_host": host,
                "wechat_delivery": "home_bridge",
            },
            timestamp=ts,
        )
        res = self.emit_inbound(inbound)
        return {"accepted": True, **res}

    def handle_bridge(
        self,
        action: str,
        *,
        headers: dict[str, str],
        payload: dict[str, Any],
    ) -> dict[str, Any]:
        if action == "script":
            tok_err = self._verify_bridge_token(headers)
            if tok_err is not None:
                return tok_err
            try:
                content = _BRIDGE_SCRIPT_PATH.read_text(encoding="utf-8")
            except OSError:
                return {"status_code": 500, "body": {"error": "服务端未找到本机微信连接器脚本"}}
            return {"status_code": 200, "body": content}
        err, bridge_id, host = self._verify_bridge_request(headers, payload)
        if err is not None:
            return err
        self._update_bridge_heartbeat(bridge_id, host, payload)

        if action == "inbound":
            raw_msgs = payload.get("messages")
            if not isinstance(raw_msgs, list):
                return {"status_code": 400, "body": {"error": "messages 必须是数组"}}
            accepted = 0
            ignored = 0
            for item in raw_msgs[:BRIDGE_MAX_INBOUND_BATCH]:
                res = self._ingest_bridge_message(item, host=host)
                if res.get("accepted"):
                    accepted += 1
                else:
                    ignored += 1
            return {"ok": True, "accepted": accepted, "ignored": ignored}

        if action == "result":
            cmd_id = str(payload.get("cmd_id") or "").strip()
            if not cmd_id:
                return {"status_code": 400, "body": {"error": "缺少 cmd_id"}}
            ok = bool(payload.get("ok"))
            err_msg = str(payload.get("error") or "").strip() or None
            with self._bridge_cond:
                entry = self._bridge_inflight.pop(cmd_id, None)
                if entry is not None:
                    entry["ok"] = ok
                    entry["error"] = err_msg
                    entry["event"].set()
            return {"ok": True, "matched": entry is not None}

        if action == "poll":
            timeout_sec = min(
                BRIDGE_MAX_POLL_SEC,
                max(0.1, _parse_float(payload.get("timeout_sec"), BRIDGE_MAX_POLL_SEC, minimum=0.1)),
            )
            deadline = time.monotonic() + timeout_sec
            with self._bridge_cond:
                self._bridge_poll_gen += 1
                my_gen = self._bridge_poll_gen
                self._bridge_cond.notify_all()
                while not self._bridge_queue:
                    if self._stop_event.is_set() or my_gen != self._bridge_poll_gen:
                        return {"ok": True, "commands": [], "policy": {"allow_groups": self.allow_groups}}
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        if self._bridge_active.get("bridge_id") == bridge_id:
                            self._bridge_active["last_heartbeat_mono"] = time.monotonic()
                            self._bridge_active["last_heartbeat_at"] = time.time()
                        return {"ok": True, "commands": [], "policy": {"allow_groups": self.allow_groups}}
                    self._bridge_cond.wait(timeout=min(remaining, 1.0))
                if self._stop_event.is_set() or my_gen != self._bridge_poll_gen:
                    return {"ok": True, "commands": [], "policy": {"allow_groups": self.allow_groups}}
                if self._bridge_active.get("bridge_id") == bridge_id:
                    self._bridge_active["last_heartbeat_mono"] = time.monotonic()
                    self._bridge_active["last_heartbeat_at"] = time.time()
                cmd = self._bridge_queue.popleft()
                return {
                    "ok": True,
                    "commands": [cmd],
                    "policy": {"allow_groups": self.allow_groups},
                }

        return {"status_code": 404, "body": {"error": "不支持的桥接动作"}}

    def _acquire_bridge_pace_slot(self, chat_name: str, text_len: int) -> None:
        """服务端统一防风控节流：静默时段、每小时硬上限、每分钟平滑排队、拟人随机延迟与同会话间隔。"""
        if _in_quiet_hours(self.quiet_hours_window):
            raise ChannelDeliveryError("当前处于防风控静默时段，已暂停发送微信消息")
        while True:
            if self._stopped or self._stop_event.is_set():
                raise ChannelDeliveryError("微信账号已停用，取消发送")
            now = time.monotonic()
            with self._bridge_cond:
                per_min, per_hour = self._bridge_rate_counts_unlocked(now)
                if per_hour >= self.max_msgs_per_hour:
                    raise ChannelDeliveryError(
                        f"已触发微信每小时防风控发送上限（{self.max_msgs_per_hour} 条/小时），请稍后再试"
                    )
                if per_min >= self.max_msgs_per_minute:
                    oldest_in_min = next((t for t in self._bridge_sent_times if (now - t) <= 60.0), now)
                    wait_sec = max(0.2, 60.0 - (now - oldest_in_min) + random.uniform(0.2, 0.8))
                else:
                    wait_sec = 0.0
            if wait_sec > 0:
                if self._stop_event.wait(wait_sec):
                    raise ChannelDeliveryError("微信账号已停用，取消发送")
                continue
            break

        lo = self.min_reply_delay_sec
        hi = self.max_reply_delay_sec
        delay = 0.0
        if hi > 0:
            mid = (lo + hi) / 2.0
            sigma = max(0.05, (hi - lo) / 4.0)
            base = min(hi, max(lo, random.gauss(mid, sigma))) if hi > lo else lo
            typing_extra = min(2.5, max(0, text_len) * 0.03) if hi > 0 else 0.0
            delay = min(hi + 2.5, base + typing_extra)
        last_chat = self._bridge_chat_last_sent.get(chat_name, 0.0)
        if last_chat > 0 and self.min_same_chat_gap_sec > 0:
            elapsed = time.monotonic() - last_chat
            if elapsed + delay < self.min_same_chat_gap_sec:
                delay = self.min_same_chat_gap_sec - elapsed
        if delay > 0:
            if self._stop_event.wait(delay):
                raise ChannelDeliveryError("微信账号已停用，取消发送")

    def send_bridge_test_message(self, *, chat_name: str = "文件传输助手", text: str = "") -> dict[str, Any]:
        """由操作员主动发起的一键收发连通测试（默认发往「文件传输助手」，不打扰任何联系人）。"""
        if not self.is_home_bridge:
            raise ChannelConflict("当前微信账号未启用电脑微信连接模式")
        if self._stopped or self._stop_event.is_set():
            raise ChannelConflict("请先启用渠道账号")
        target_chat = str(chat_name or "").strip()[:80] or "文件传输助手"
        body = str(text or "").strip()[:300] or "✅ ServiceAgent 已成功连接你的电脑微信，收发测试正常！"
        receipt = self._deliver_via_bridge(
            chat_name=target_chat,
            kind="send_text",
            echo_text=body,
            payload={"text": body},
            skip_delay=True,
        )
        return {
            "ok": True,
            "chat_name": target_chat,
            "text": body,
            "bridge_host": str((receipt.meta or {}).get("bridge_host") or ""),
        }

    def _deliver_via_bridge(
        self,
        *,
        chat_name: str,
        kind: str,
        echo_text: str,
        payload: dict[str, Any],
        skip_delay: bool = False,
    ) -> DeliveryReceipt:
        with self._bridge_send_lock:
            with self._bridge_cond:
                if not self._bridge_is_online_unlocked():
                    raise ChannelDeliveryError("电脑微信连接未在线，请先在绑定电脑运行一键连接器")
                if str(self._bridge_active.get("wechat_status") or "") != "logged_in":
                    raise ChannelDeliveryError("电脑版微信尚未登录，请先在该电脑扫码登录微信")
            if not skip_delay:
                self._acquire_bridge_pace_slot(chat_name, len(echo_text))
            echo_entry = self._record_outbound_echo(chat_name, echo_text)
            with self._bridge_cond:
                if not self._bridge_is_online_unlocked():
                    self._remove_outbound_echo(echo_entry)
                    raise ChannelDeliveryError("等待防风控节流期间本机微信桥接已离线")
                if str(self._bridge_active.get("wechat_status") or "") != "logged_in":
                    self._remove_outbound_echo(echo_entry)
                    raise ChannelDeliveryError("本机微信客户端已退出登录")
                host = str(self._bridge_active.get("host") or self._bridge_active.get("bridge_id") or "")
                cmd_id = f"cmd_{secrets.token_hex(8)}"
                cmd = {"cmd_id": cmd_id, "kind": kind, "chat_name": chat_name, **payload}
                waiter = {"event": threading.Event(), "ok": None, "error": None, "cmd": cmd}
                self._bridge_inflight[cmd_id] = waiter
                self._bridge_queue.append(cmd)
                self._bridge_cond.notify_all()

            done = waiter["event"].wait(timeout=BRIDGE_COMMAND_TIMEOUT_SEC)
            if not done:
                removed_from_queue = False
                with self._bridge_cond:
                    self._bridge_inflight.pop(cmd_id, None)
                    for idx, queued in enumerate(self._bridge_queue):
                        if queued.get("cmd_id") == cmd_id:
                            del self._bridge_queue[idx]
                            removed_from_queue = True
                            break
                if removed_from_queue:
                    self._remove_outbound_echo(echo_entry)
                raise ChannelDeliveryError(f"本机微信桥接发送超时（未自动重试以防重复发信，chat={chat_name}）")
            if not waiter["ok"]:
                self._remove_outbound_echo(echo_entry)
                raise ChannelDeliveryError(str(waiter["error"] or "本机微信桥接发送失败"))
            now_mono = time.monotonic()
            with self._bridge_cond:
                self._bridge_sent_times.append(now_mono)
                self._bridge_chat_last_sent[chat_name] = now_mono
            self._remember_message_id(cmd_id, persist=True)
            return DeliveryReceipt(
                ok=True,
                external_msg_id=cmd_id,
                delivery="home_bridge",
                meta={"conversation_id": chat_name, "bridge_host": host},
            )

    # ---- 后台 WS + 历史补拉 + 轮询回退循环 ----

    def _run_worker_thread(self) -> None:
        loop = asyncio.new_event_loop()
        asyncio.set_event_loop(loop)
        self._ws_loop = loop
        try:
            loop.run_until_complete(self._worker_forever())
        except asyncio.CancelledError:
            pass
        except Exception:
            if not self._stop_event.is_set():
                log.warning("微信 MimicWX 后台线程异常退出（account_id=%s）", self.account_id, exc_info=True)
        finally:
            try:
                pending = asyncio.all_tasks(loop)
                for task in pending:
                    task.cancel()
                if pending:
                    loop.run_until_complete(asyncio.gather(*pending, return_exceptions=True))
            except Exception:
                pass
            loop.close()

    async def _sleep_interruptible(self, seconds: float) -> None:
        deadline = time.monotonic() + max(0.0, seconds)
        while not self._stop_event.is_set() and time.monotonic() < deadline:
            await asyncio.sleep(min(0.2, deadline - time.monotonic()))

    async def _worker_forever(self) -> None:
        backoff = 1.0
        while not self._stop_event.is_set():
            probe = await asyncio.to_thread(self.probe_status, update_state=True)
            if self._stop_event.is_set():
                break
            if not probe.get("reachable"):
                if probe.get("starting"):
                    backoff = 1.0
                    await self._sleep_interruptible(MANAGED_STARTUP_POLL_SEC)
                    continue
                await self._sleep_interruptible(backoff)
                backoff = min(60.0, backoff * 2.0)
                continue
            if not probe.get("logged_in") or not probe.get("db_available"):
                backoff = 1.0
                await self._sleep_interruptible(self.poll_interval_sec)
                continue

            # 已登录且 DB 可用：优先建立 WebSocket 长连接
            try:
                await self._run_ws_session(probe)
                backoff = 1.0
            except asyncio.CancelledError:
                break
            except Exception as exc:
                self._ws_connected = False
                if self._stop_event.is_set():
                    break
                log.warning("微信 MimicWX WebSocket 连接断开或失败（account_id=%s）：%s", self.account_id, exc)
                # WS 断开时立即回退到轮询模式，保持已登录账号持续收发消息，同时等待退避后重连 WS
                await self._poll_during_backoff(backoff)
                backoff = min(60.0, max(1.0, backoff * 2.0))

    async def _connect_ws(self) -> Any:
        ws_url = _build_ws_url(self.base_url)
        connect_kwargs: dict[str, Any] = {
            "ping_interval": WS_PING_INTERVAL,
            "ping_timeout": WS_PING_TIMEOUT,
            "open_timeout": 10,
            "close_timeout": 5,
        }
        if _is_loopback_url(self.base_url):
            connect_kwargs["proxy"] = None
        if self.api_token:
            connect_kwargs["additional_headers"] = {"Authorization": f"Bearer {self.api_token}"}
        try:
            return await websockets.connect(ws_url, **connect_kwargs)
        except TypeError:
            # 兼容不支持 additional_headers 的环境，回退使用 ?token=<url_encoded>
            connect_kwargs.pop("additional_headers", None)
            connect_kwargs.pop("proxy", None)
            fallback_url = _build_ws_url(self.base_url, query_token=self.api_token)
            return await websockets.connect(fallback_url, **connect_kwargs)

    async def _run_ws_session(self, probe: dict[str, Any]) -> None:
        conn = await self._connect_ws()
        try:
            self._ws_conn = conn
            self._ws_connected = True
            self._last_probe["ws_connected"] = True
            self.set_state("connected", account_label=self._format_account_label(self._last_probe or probe), error=None)

            # 连接/重连后同步启动历史补拉；补拉期间先缓冲实时 WS db_message 帧，完成后统一去重回放
            ws_buffer: list[dict[str, Any]] = []
            catching_up = True
            catchup_task: asyncio.Task[bool] | None = asyncio.create_task(asyncio.to_thread(self._sync_history_catchup))
            recv_task: asyncio.Task[Any] | None = asyncio.create_task(conn.recv())

            try:
                while not self._stop_event.is_set():
                    wait_set: set[asyncio.Task[Any]] = set()
                    if recv_task is not None:
                        wait_set.add(recv_task)
                    if catchup_task is not None:
                        wait_set.add(catchup_task)
                    if not wait_set:
                        break
                    done, _ = await asyncio.wait(wait_set, return_when=asyncio.FIRST_COMPLETED)

                    if catchup_task is not None and catchup_task in done:
                        try:
                            await catchup_task
                        except Exception as exc:
                            log.warning("微信历史补拉失败（account_id=%s）：%s", self.account_id, exc)
                        catchup_task = None
                        catching_up = False
                        if ws_buffer:
                            buffered = ws_buffer
                            ws_buffer = []
                            for msg in buffered:
                                if self._stop_event.is_set():
                                    break
                                await asyncio.to_thread(self._ingest_mimic_message, msg)

                    if recv_task is not None and recv_task in done:
                        try:
                            raw = recv_task.result()
                        except websockets.exceptions.ConnectionClosed:
                            break
                        recv_task = asyncio.create_task(conn.recv())
                        text_frame = raw.decode("utf-8", errors="replace") if isinstance(raw, bytes) else str(raw)
                        try:
                            frame = json.loads(text_frame)
                        except json.JSONDecodeError:
                            continue
                        msg = _extract_ws_db_message(frame)
                        if msg is None:
                            continue
                        if catching_up:
                            ws_buffer.append(msg)
                        else:
                            await asyncio.to_thread(self._ingest_mimic_message, msg)
            finally:
                for task in (recv_task, catchup_task):
                    if task is not None and not task.done():
                        task.cancel()
                        try:
                            await task
                        except (asyncio.CancelledError, Exception):
                            pass
        finally:
            self._ws_connected = False
            self._ws_conn = None
            try:
                await conn.close()
            except Exception:
                pass

    async def _poll_during_backoff(self, duration: float) -> None:
        """WS 退避期间降级使用 HTTP 轮询持续拉取新消息，并按状态更新连接指示。"""
        deadline = time.monotonic() + max(0.2, duration)
        while not self._stop_event.is_set():
            probe = await asyncio.to_thread(self.probe_status, update_state=True)
            if self._stop_event.is_set():
                return
            if probe.get("reachable") and probe.get("logged_in"):
                if probe.get("db_available"):
                    await asyncio.to_thread(self._sync_history_catchup)
                else:
                    await asyncio.to_thread(self._sync_ring_buffer)
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return
            await self._sleep_interruptible(min(self.poll_interval_sec, remaining))

    # ---- 历史分页补拉与环形缓冲回退 ----

    def _sync_history_catchup(self) -> bool:
        """按 MimicWX v0.6.1 规范分页拉取 /messages/history（固定 since、推进 offset=next_offset 直至 has_more=false）。"""
        with self._state_io_lock:
            if self._skip_first_overlap:
                since = self._initialized_at if self._initialized_at > 0 else self._checkpoint_time
                self._skip_first_overlap = False
            else:
                since = max(self._initialized_at, self._checkpoint_time - self.history_overlap_sec)
            max_ts = self._checkpoint_time

        offset = 0
        pages = 0
        url = f"{self.base_url}/messages/history"
        headers = self._auth_headers()
        ingested_any = False

        try:
            while not self._stop_event.is_set() and pages < MAX_HISTORY_PAGES:
                pages += 1
                resp = self._http.get(
                    url,
                    params={"since": since, "offset": offset, "limit": HISTORY_PAGE_LIMIT},
                    headers=headers,
                )
                if resp.status_code in (404, 503):
                    # DB 暂不可用或端点不可用，回退到环形缓冲 /messages
                    return self._sync_ring_buffer()
                if resp.status_code != 200:
                    raise RuntimeError(f"GET /messages/history 返回 HTTP {resp.status_code}")
                data = resp.json()
                if not isinstance(data, dict):
                    raise RuntimeError("GET /messages/history 响应格式非法")

                messages = data.get("messages")
                if not isinstance(messages, list):
                    messages = []
                for item in messages:
                    if not isinstance(item, dict):
                        continue
                    ts = _parse_int(item.get("create_time"), 0, minimum=0)
                    if ts > max_ts:
                        max_ts = ts
                    res = self._ingest_mimic_message(item, persist_state=False)
                    if res.get("accepted"):
                        ingested_any = True

                has_more = bool(data.get("has_more", False))
                if not has_more:
                    # 仅在完整分页（has_more == false）后再落盘推进 checkpoint_time
                    self._advance_checkpoint(max_ts)
                    return True

                raw_next = data.get("next_offset")
                next_offset = _parse_int(raw_next, offset + HISTORY_PAGE_LIMIT, minimum=0) if raw_next is not None else (offset + HISTORY_PAGE_LIMIT)
                if next_offset <= offset:
                    next_offset = offset + max(len(messages), HISTORY_PAGE_LIMIT)
                offset = next_offset
        except Exception as exc:
            if ingested_any:
                # 中途出错时仅持久化已处理的去重 ID，绝不提前推进 checkpoint_time
                self._persist_recent_only()
            log.warning("微信 /messages/history 补拉异常（account_id=%s）：%s", self.account_id, exc)
            return False

        if ingested_any:
            self._persist_recent_only()
        return False

    def _sync_ring_buffer(self) -> bool:
        """回退接口：拉取 `GET /messages?after=<cursor>&limit=100` 环形缓冲区。"""
        with self._state_io_lock:
            after = self._message_cursor
            max_ts = self._checkpoint_time
        try:
            resp = self._http.get(
                f"{self.base_url}/messages",
                params={"after": after, "limit": HISTORY_PAGE_LIMIT},
                headers=self._auth_headers(),
            )
            if resp.status_code != 200:
                raise RuntimeError(f"GET /messages 返回 HTTP {resp.status_code}")
            data = resp.json()
        except Exception as exc:
            log.warning("微信 /messages 环形缓冲回退失败（account_id=%s）：%s", self.account_id, exc)
            return False

        messages = data.get("messages") if isinstance(data, dict) else data
        if not isinstance(messages, list):
            messages = []
        new_cursor = after
        if isinstance(data, dict):
            for key in ("next_cursor", "message_cursor", "cursor"):
                if data.get(key) is not None:
                    new_cursor = max(new_cursor, _parse_int(data.get(key), after, minimum=0))

        for item in messages:
            if not isinstance(item, dict):
                continue
            ts = _parse_int(item.get("create_time"), 0, minimum=0)
            if ts > max_ts:
                max_ts = ts
            if item.get("cursor") is not None:
                new_cursor = max(new_cursor, _parse_int(item.get("cursor"), new_cursor, minimum=0))
            self._ingest_mimic_message(item, persist_state=False)

        self._advance_checkpoint(max_ts, cursor=new_cursor)
        return True

    # ---- 入站过滤、去重与路由 ----

    def _ingest_mimic_message(self, item: dict[str, Any], *, persist_state: bool = True) -> dict[str, Any]:
        """校验单条 MimicWX 消息并投递进统一多账号入站管线。"""
        item_cursor = (
            _parse_int(item.get("cursor"), 0, minimum=0)
            if item.get("cursor") is not None
            else None
        )
        direction = str(item.get("direction") or "").strip().lower()
        is_self = bool(item.get("is_self", False))
        if direction == "system":
            self._advance_cursor_if_needed(item_cursor, persist=persist_state)
            return {"ok": True, "ignored": "system_message"}
        if direction != "incoming" or is_self:
            self._advance_cursor_if_needed(item_cursor, persist=persist_state)
            return {"ok": True, "ignored": "non_incoming_or_self"}

        create_time = _parse_int(item.get("create_time"), 0, minimum=0)
        if create_time > 0 and self._initialized_at > 0 and create_time < self._initialized_at:
            self._advance_cursor_if_needed(item_cursor, persist=persist_state)
            return {"ok": True, "ignored": "before_cold_start"}

        conversation_id = str(item.get("conversation_id") or "").strip()
        conversation_name = str(item.get("conversation_name") or "").strip()
        sender_id = str(item.get("sender_id") or "").strip()
        sender_name = str(item.get("sender_name") or "").strip()
        is_group = bool(item.get("is_group", False)) or conversation_id.endswith("@chatroom")

        if is_group and not self.allow_groups:
            self._advance_cursor_if_needed(item_cursor, persist=persist_state)
            return {"ok": True, "ignored": "group_disabled"}

        if not conversation_id and not sender_id:
            self._advance_cursor_if_needed(item_cursor, persist=persist_state)
            return {"ok": True, "ignored": "missing_conversation_and_sender"}

        if _is_ignored_conversation(conversation_id, sender_id, is_group=is_group):
            self._advance_cursor_if_needed(item_cursor, persist=persist_state)
            return {"ok": True, "ignored": "system_or_official_account"}

        message_id = str(item.get("message_id") or "").strip()
        text, extra_meta = parse_mimicwx_message(item)
        external_chat_id = conversation_id or sender_id
        external_user_id = sender_id or conversation_id

        with self._state_io_lock:
            if message_id and message_id in self._recent_set:
                if item_cursor is not None and item_cursor > self._message_cursor:
                    self._message_cursor = int(item_cursor)
                    if persist_state:
                        self._save_state_unlocked()
                return {"ok": True, "duplicate": True}

            if not text:
                if message_id:
                    self._remember_message_id_unlocked(message_id)
                if item_cursor is not None and item_cursor > self._message_cursor:
                    self._message_cursor = int(item_cursor)
                if persist_state:
                    self._save_state_unlocked()
                return {"ok": True, "ignored": "empty_text"}

            if self._consume_outbound_echo_unlocked(external_chat_id, text, create_time=create_time):
                if message_id:
                    self._remember_message_id_unlocked(message_id)
                if item_cursor is not None and item_cursor > self._message_cursor:
                    self._message_cursor = int(item_cursor)
                self._save_state_unlocked()
                return {"ok": True, "ignored": "outbound_echo"}

            if message_id:
                self._remember_message_id_unlocked(message_id)
            if item_cursor is not None and item_cursor > self._message_cursor:
                self._message_cursor = int(item_cursor)
            if persist_state:
                self._save_state_unlocked()

        display_name = sender_name or conversation_name or external_user_id
        chat_type = "group" if is_group else "direct"

        inbound = InboundEvent(
            account_id=self.account_id,
            driver=self.channel_type,
            external_event_id=message_id,
            external_user_id=external_user_id,
            external_chat_id=external_chat_id,
            text=text,
            kind="text",
            sender_name=display_name,
            chat_type=chat_type,
            meta={
                "wechat_message_id": message_id,
                "wechat_conversation_id": external_chat_id,
                "wechat_conversation_name": conversation_name,
                "wechat_sender_id": external_user_id,
                "wechat_sender_name": sender_name,
                "wechat_is_group": is_group,
                **extra_meta,
            },
            timestamp=float(create_time) if create_time > 0 else time.time(),
        )
        res = self.emit_inbound(inbound)
        if persist_state and (
            create_time > self._checkpoint_time
            or (item_cursor is not None and item_cursor > self._message_cursor)
        ):
            self._advance_checkpoint(create_time, cursor=item_cursor)
        return {"accepted": True, **res}

    # ---- 只读辅助查询（联系人 / 会话 / 附件下载） ----

    def list_contacts(self) -> list[dict[str, Any]]:
        resp = self._http.get(f"{self.base_url}/contacts", headers=self._auth_headers())
        resp.raise_for_status()
        data = resp.json()
        return data if isinstance(data, list) else list(data.get("contacts") or [])

    def list_sessions(self) -> list[dict[str, Any]]:
        resp = self._http.get(f"{self.base_url}/sessions", headers=self._auth_headers())
        resp.raise_for_status()
        data = resp.json()
        return data if isinstance(data, list) else list(data.get("sessions") or [])

    def download_attachment(self, attachment_id: str) -> bytes:
        aid = urllib.parse.quote(str(attachment_id or "").strip(), safe="")
        if not aid:
            raise ChannelDeliveryError("缺少附件 ID")
        resp = self._http.get(f"{self.base_url}/attachments/{aid}", headers=self._auth_headers())
        resp.raise_for_status()
        return resp.content

    # ---- 出站投递（不自动重试超时，严格目标路由） ----

    @staticmethod
    def _resolve_conversation(target: dict[str, Any]) -> str:
        meta = target.get("meta") if isinstance(target.get("meta"), dict) else {}
        conv = str(
            meta.get("wechat_conversation_id")
            or target.get("external_chat_id")
            or target.get("external_user_id")
            or ""
        ).strip()
        if not conv:
            raise ChannelDeliveryError("缺少微信目标 conversation_id")
        return conv

    def deliver_text(self, target: dict[str, Any], text: str) -> DeliveryReceipt:
        conversation = self._resolve_conversation(target)
        text_str = str(text)
        if self.is_home_bridge:
            return self._deliver_via_bridge(
                chat_name=conversation,
                kind="send_text",
                echo_text=text_str,
                payload={"text": text_str},
            )
        url = f"{self.base_url}/messages/send"
        # 在发请求前先登记出站回声，避免实时 WS 推送比 HTTP 响应更早到达而造成自回环
        echo_entry = self._record_outbound_echo(conversation, text_str)
        try:
            # POST /messages/send 非幂等：超时绝不自动重试，避免重复发信
            resp = self._http.post(
                url,
                headers=self._auth_headers(),
                json={"conversation": conversation, "text": text_str, "at": []},
            )
        except httpx.TimeoutException as exc:
            # 超时时消息可能已在微信侧实际发出，保留 echo_entry 防回环
            raise ChannelDeliveryError(
                f"发送微信文本超时（为避免重复发送未重试，conversation={conversation}）：{exc}"
            ) from exc
        except Exception as exc:
            self._remove_outbound_echo(echo_entry)
            raise ChannelDeliveryError(f"发送微信文本失败（conversation={conversation}）：{exc}") from exc

        try:
            data = resp.json() if resp.content else {}
        except ValueError:
            data = {}
        if resp.status_code < 200 or resp.status_code >= 300:
            self._remove_outbound_echo(echo_entry)
            msg = (data.get("message") or data.get("error") if isinstance(data, dict) else None) or f"HTTP {resp.status_code}"
            raise ChannelDeliveryError(f"MimicWX 发送文本返回错误（{resp.status_code}）：{msg}")
        if isinstance(data, dict) and data.get("sent") is False:
            self._remove_outbound_echo(echo_entry)
            raise ChannelDeliveryError(str(data.get("message") or "MimicWX 返回 sent=false"))

        ext_id = str(data.get("message_id") or "") if isinstance(data, dict) else ""
        if ext_id:
            self._remember_message_id(ext_id, persist=True)
        return DeliveryReceipt(
            ok=True,
            external_msg_id=ext_id or None,
            delivery="mimicwx",
            meta={
                "conversation_id": str(data.get("conversation_id") or conversation) if isinstance(data, dict) else conversation,
                **({"verified": bool(data.get("verified"))} if isinstance(data, dict) and "verified" in data else {}),
            },
        )

    def deliver_file(self, target: dict[str, Any], file_path: Path, caption: str = "") -> DeliveryReceipt:
        conversation = self._resolve_conversation(target)
        p = Path(file_path)
        if not p.is_file():
            raise ChannelDeliveryError(f"待发送文件不存在：{p}")
        size = p.stat().st_size
        if size > MAX_FILE_BYTES:
            raise ChannelDeliveryError(
                f"文件「{p.name}」大小 {size} 字节，超过 MimicWX 单文件上限 {MAX_FILE_BYTES} 字节（受 2 MiB JSON 请求体限制）"
            )
        encoded = base64.b64encode(p.read_bytes()).decode("ascii")
        if self.is_home_bridge:
            clean_caption = (caption or "").strip()
            effective_caption = clean_caption if clean_caption and clean_caption != p.name else ""
            caption_echo = self._record_outbound_echo(conversation, effective_caption) if effective_caption else None
            try:
                return self._deliver_via_bridge(
                    chat_name=conversation,
                    kind="send_file",
                    echo_text=f"[文件: {p.name}]",
                    payload={"filename": p.name, "data_base64": encoded, "caption": effective_caption},
                )
            except Exception:
                self._remove_outbound_echo(caption_echo)
                raise
        url = f"{self.base_url}/messages/send-file"
        echo_entry = self._record_outbound_echo(conversation, f"[文件: {p.name}]")
        try:
            # POST /messages/send-file 非幂等：超时不盲目重试
            resp = self._http.post(
                url,
                headers=self._auth_headers(),
                json={"conversation": conversation, "name": p.name, "file": encoded},
            )
        except httpx.TimeoutException as exc:
            raise ChannelDeliveryError(
                f"发送微信文件超时（为避免重复发送未重试，file={p.name}）：{exc}"
            ) from exc
        except Exception as exc:
            self._remove_outbound_echo(echo_entry)
            raise ChannelDeliveryError(f"发送微信文件失败（file={p.name}）：{exc}") from exc

        try:
            data = resp.json() if resp.content else {}
        except ValueError:
            data = {}
        if resp.status_code < 200 or resp.status_code >= 300:
            self._remove_outbound_echo(echo_entry)
            msg = (data.get("message") or data.get("error") if isinstance(data, dict) else None) or f"HTTP {resp.status_code}"
            raise ChannelDeliveryError(f"MimicWX 发送文件返回错误（{resp.status_code}）：{msg}")
        if isinstance(data, dict) and data.get("sent") is False:
            self._remove_outbound_echo(echo_entry)
            raise ChannelDeliveryError(str(data.get("message") or "MimicWX 发送文件返回 sent=false"))

        clean_caption = (caption or "").strip()
        if clean_caption and clean_caption != p.name:
            self.deliver_text(target, clean_caption)

        ext_id = str(data.get("message_id") or "") if isinstance(data, dict) else ""
        if ext_id:
            self._remember_message_id(ext_id, persist=True)
        return DeliveryReceipt(
            ok=True,
            external_msg_id=ext_id or None,
            delivery="mimicwx",
            meta={
                "conversation_id": str(data.get("conversation_id") or conversation) if isinstance(data, dict) else conversation,
                **({"verified": bool(data.get("verified"))} if isinstance(data, dict) and "verified" in data else {}),
            },
        )

    def deliver_location(
        self,
        target: dict[str, Any],
        *,
        title: str,
        address: str,
        longitude: float,
        latitude: float,
        map_url: str,
    ) -> DeliveryReceipt:
        if _map_cards.mode(self.config) != _map_cards.TEXT:
            receipt = _map_cards.send(self.config, target, title=title, address=address,
                                      longitude=longitude, latitude=latitude)
            if receipt.external_msg_id:
                self._remember_message_id(receipt.external_msg_id, persist=True)
            return receipt
        lines = [part for part in (title, address, map_url) if part]
        receipt = self.deliver_text(target, "\n".join(lines))
        receipt.meta["location_format"] = _map_cards.TEXT
        return receipt
