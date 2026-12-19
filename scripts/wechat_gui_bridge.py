#!/usr/bin/env python3
"""ServiceAgent 本机原生微信纯 GUI 桥接器（极简收发层 · 防风控架构）。

设计原则（严格职责分离）：
1. 桥接器只负责「收」与「发」两件事：
   - 收：通过系统原生无障碍/GUI（零 GDB / 零 ptrace / 零内存注入 / 零抓包）读取本机官方微信新消息，上报到远程 ServiceAgent。
   - 发：通过单向 HTTPS/HTTP 长轮询（无需家里开公网端口）接收远程 ServiceAgent 下发的发送指令，以拟人化轨迹（贝塞尔鼠标 + 高斯微抖动 + 发送前会话标题强校验）驱动本机官方微信发送。
2. 所有风控节流（延迟、频控、静默时段、去重、回声抑制、设备绑定、群聊策略、令牌吊销、AI 决策）全部由服务端统一控制。

用法示例：
  # macOS / Linux
  PCA_BRIDGE_TOKEN='<token>' python3 scripts/wechat_gui_bridge.py \\
      --server http://100.66.156.60:8787 --account wechat-xxxxxxxx

  # Windows PowerShell
  $env:PCA_BRIDGE_TOKEN='<token>'; python scripts\\wechat_gui_bridge.py `
      --server 'http://100.66.156.60:8787' --account 'wechat-xxxxxxxx'

  # 本机环境自检
  python3 scripts/wechat_gui_bridge.py --doctor
"""

from __future__ import annotations

import argparse
import base64
import collections
import ctypes
import dataclasses
import hashlib
import importlib.util
import json
import logging
import math
import os
import platform
import plistlib
import random
import re
import secrets
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

log = logging.getLogger("pca.wechat_bridge")

BRIDGE_ID_FILE = Path.home() / ".pca-wechat-bridge-id"
BRIDGE_CONFIG_FILE = Path.home() / ".pca-wechat-bridge.json"
MAX_COMPLETED_CMD_CACHE = 512
MAX_CHAT_SEEN_CACHE = 64
MAX_INBOUND_PER_SCAN = 30
BRIDGE_VERSION = "1.1.0"

_SYSTEM_SKIP_CHATS = frozenset({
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


# ---- 数据结构与通用拟人化工具 ----


@dataclasses.dataclass
class WeChatStatus:
    status: str  # "logged_in" | "waiting_login" | "not_running" | "unknown"
    account: str = ""
    version: str = ""


@dataclasses.dataclass
class IncomingMessage:
    chat_name: str
    sender_name: str
    text: str
    is_group: bool = False
    timestamp: float = 0.0
    msg_id: str = ""

    def to_payload(self) -> dict[str, Any]:
        ts = self.timestamp if self.timestamp > 0 else time.time()
        mid = self.msg_id.strip()
        if not mid:
            digest = hashlib.sha256(
                f"{self.chat_name}\x00{self.sender_name}\x00{self.text}\x00{int(ts) // 2}".encode("utf-8")
            ).hexdigest()[:24]
            mid = f"gui:{digest}"
        return {
            "msg_id": mid,
            "chat_name": self.chat_name,
            "sender_name": self.sender_name or self.chat_name,
            "text": self.text,
            "is_group": bool(self.is_group),
            "timestamp": ts,
        }


def human_pause(lo: float = 0.14, hi: float = 0.34, stop_event: threading.Event | None = None) -> None:
    """随机拟人短暂停顿，避免机械固定 sleep 节奏。"""
    delay = random.uniform(max(0.0, lo), max(lo, hi))
    if stop_event is not None:
        stop_event.wait(delay)
    else:
        time.sleep(delay)


def bezier_mouse_path(
    x0: float, y0: float, x1: float, y1: float, *, steps: int | None = None
) -> list[tuple[int, int]]:
    """生成三次贝塞尔曲线 + 缓入缓出鼠标轨迹点，避免瞬间坐标瞬移或直线匀速移动。"""
    dist = math.hypot(x1 - x0, y1 - y0)
    if dist < 2.0:
        return [(int(round(x1)), int(round(y1)))]
    n = steps if steps is not None else max(10, min(32, int(dist / 28) + random.randint(6, 12)))
    spread = min(120.0, max(12.0, dist * random.uniform(0.08, 0.22)))
    perp_x = -(y1 - y0) / dist
    perp_y = (x1 - x0) / dist
    side = random.choice((-1.0, 1.0))
    cx1 = x0 + (x1 - x0) * random.uniform(0.22, 0.40) + perp_x * spread * side * random.uniform(0.4, 1.0)
    cy1 = y0 + (y1 - y0) * random.uniform(0.22, 0.40) + perp_y * spread * side * random.uniform(0.4, 1.0)
    cx2 = x0 + (x1 - x0) * random.uniform(0.60, 0.80) + perp_x * spread * side * random.uniform(0.1, 0.6)
    cy2 = y0 + (y1 - y0) * random.uniform(0.60, 0.80) + perp_y * spread * side * random.uniform(0.1, 0.6)
    pts: list[tuple[int, int]] = []
    for i in range(1, n + 1):
        u = i / n
        # Smoothstep ease-in-out
        t = u * u * (3.0 - 2.0 * u)
        mt = 1.0 - t
        px = (mt ** 3) * x0 + 3 * (mt ** 2) * t * cx1 + 3 * mt * (t ** 2) * cx2 + (t ** 3) * x1
        py = (mt ** 3) * y0 + 3 * (mt ** 2) * t * cy1 + 3 * mt * (t ** 2) * cy2 + (t ** 3) * y1
        pts.append((int(round(px)), int(round(py))))
    return pts


def jittered_point(left: float, top: float, width: float, height: float, *, sigma_px: float = 3.5) -> tuple[int, int]:
    """在控件矩形中心附近加入高斯微抖动（严格钳位在控件内部）。"""
    cx = left + width / 2.0
    cy = top + height / 2.0
    max_dx = max(1.0, min(width * 0.25, 8.0))
    max_dy = max(1.0, min(height * 0.25, 8.0))
    dx = max(-max_dx, min(max_dx, random.gauss(0.0, sigma_px)))
    dy = max(-max_dy, min(max_dy, random.gauss(0.0, sigma_px)))
    return int(round(cx + dx)), int(round(cy + dy))


def normalize_chat_title(title: str) -> str:
    """规范化聊天标题（去除群人数后缀如 `工作群 (12)` 与不可见空白）以便精准核验目标窗口。"""
    clean = re.sub(r"[\u200b-\u200f\ufeff]", "", str(title or "")).strip()
    clean = re.sub(r"\s*[（(]\d+[)）]\s*$", "", clean).strip()
    return clean


def chat_title_matches(expected: str, actual: str) -> bool:
    exp = normalize_chat_title(expected)
    act = normalize_chat_title(actual)
    if not exp or not act:
        return False
    return exp == act or exp.casefold() == act.casefold()


_SIDEBAR_BOUNDARY_CHARS = frozenset(" \t\r\n,，:：(（[【·|")


def sidebar_row_matches(chat_name: str, raw_val: str) -> bool:
    """判断左侧会话列表单元格文本是否对应目标聊天（兼容微信 3.x 单行标题与 4.x Qt 拼接预览文本）。"""
    exp = normalize_chat_title(chat_name)
    raw = str(raw_val or "").strip()
    if not exp or not raw:
        return False
    first_line = raw.splitlines()[0].strip()
    cleaned = normalize_chat_title(re.sub(r"\d+\s*条(?:新消息|未读).*|未读.*", "", first_line).strip())
    if chat_title_matches(exp, cleaned) or chat_title_matches(exp, first_line):
        return True
    # 微信 4.x Qt 会话列表常把「联系人名 + 最新消息预览 + 时间」合并在 AXTitle / Name 中
    norm_raw = normalize_chat_title(first_line)
    if len(norm_raw) > len(exp) and norm_raw[: len(exp)].casefold() == exp.casefold():
        next_ch = norm_raw[len(exp)]
        if next_ch in _SIDEBAR_BOUNDARY_CHARS:
            return True
    return False


def sanitize_filename(name: str) -> str:
    base = Path(str(name or "attachment.bin")).name
    clean = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", base).strip(" .")
    return clean[:120] or "attachment.bin"


def load_or_create_bridge_id(explicit: str = "", id_file: Path = BRIDGE_ID_FILE) -> str:
    if explicit.strip():
        return explicit.strip()
    try:
        if id_file.is_file():
            existing = id_file.read_text(encoding="utf-8").strip()
            if re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:-]{1,79}", existing):
                return existing
    except OSError:
        pass
    host_slug = re.sub(r"[^A-Za-z0-9_-]+", "-", socket.gethostname()).strip("-").lower()[:24] or "host"
    generated = f"{host_slug}-{secrets.token_hex(4)}"
    try:
        id_file.parent.mkdir(parents=True, exist_ok=True)
        id_file.write_text(generated + "\n", encoding="utf-8")
    except OSError:
        pass
    return generated


# ---- 微信客户端版本探测与按版本差异化依赖管理 ----

WECHAT_PROFILE_SPECS: dict[str, dict[str, Any]] = {
    "macos-qt4": {
        "engine_label": "macOS 微信 4.x（Qt 新版引擎）",
        "required_packages": [
            {"pip": "pyobjc-framework-Quartz", "import": "Quartz", "purpose": "快速窗口检测、区域截图与贝塞尔拟人鼠键控制"},
            {"pip": "pyobjc-framework-Vision", "import": "Vision", "purpose": "微信 4.x Qt 折叠标题栏 Apple Vision OCR 核验"},
        ],
        "optional_packages": [],
        "system_bins": [],
    },
    "macos-cocoa3": {
        "engine_label": "macOS 微信 3.x（Cocoa 经典引擎）",
        "required_packages": [
            {"pip": "pyobjc-framework-Quartz", "import": "Quartz", "purpose": "窗口检测与贝塞尔拟人鼠键控制"},
        ],
        "optional_packages": [
            {"pip": "pyobjc-framework-Vision", "import": "Vision", "purpose": "可选的标题栏 OCR 兜底核验"},
        ],
        "system_bins": [],
    },
    "win-qt4": {
        "engine_label": "Windows 微信 4.x（Weixin Qt 新版引擎）",
        "required_packages": [
            {"pip": "uiautomation", "import": "uiautomation", "purpose": "配合 SPI_SETSCREENREADER 唤醒并读写微信 4.x Qt UIA 树"},
            {"pip": "pywin32", "import": "win32clipboard", "purpose": "Windows 原生剪贴板文本读写"},
        ],
        "optional_packages": [],
        "system_bins": [],
    },
    "win-v3": {
        "engine_label": "Windows 微信 3.9.x（经典 Win32 引擎）",
        "required_packages": [
            {"pip": "uiautomation", "import": "uiautomation", "purpose": "读写经典版微信 Win32 UIA 会话与消息控件"},
            {"pip": "pywin32", "import": "win32clipboard", "purpose": "Windows 原生剪贴板文本读写"},
        ],
        "optional_packages": [],
        "system_bins": [],
    },
    "linux-atspi": {
        "engine_label": "Linux 微信（AT-SPI2 无障碍引擎）",
        "required_packages": [
            {"pip": "", "import": "pyatspi", "system_hint": "apt install python3-pyatspi", "purpose": "读取 Linux 微信 AT-SPI2 无障碍树"},
        ],
        "optional_packages": [],
        "system_bins": ["xdotool", "xclip"],
    },
}


def parse_wechat_version_tuple(version: str) -> tuple[int, ...]:
    nums = [int(x) for x in re.findall(r"\d+", str(version or ""))[:4]]
    return tuple(nums)


def _decode_windows_wechat_dword(raw_val: int) -> str:
    """将 Windows 注册表中腾讯微信压缩版本号 DWORD（如 0x63090a1b -> 3.9.10.27）解码为点分版本。"""
    if not isinstance(raw_val, int) or raw_val <= 0:
        return ""
    major = (raw_val >> 24) & 0x0F
    minor = (raw_val >> 16) & 0xFF
    patch = (raw_val >> 8) & 0xFF
    build = raw_val & 0xFF
    if major <= 0 or major > 9:
        return ""
    return f"{major}.{minor}.{patch}.{build}"


def _read_macos_app_version(app_path: Path) -> str:
    plist_path = app_path / "Contents" / "Info.plist"
    if not plist_path.is_file():
        return ""
    try:
        data = plistlib.loads(plist_path.read_bytes())
        if isinstance(data, dict):
            ver = str(data.get("CFBundleShortVersionString") or data.get("CFBundleVersion") or "").strip()
            if ver:
                return ver
    except Exception:
        pass
    return ""


def detect_macos_wechat_info() -> dict[str, Any]:
    """探测本机 macOS 官方微信安装路径与精确版本号（纯 plistlib，无子进程超时风险）。"""
    candidates: list[Path] = [
        Path("/Applications/WeChat.app"),
        Path.home() / "Applications" / "WeChat.app",
    ]
    # 若微信安装在自定义路径且正在运行，从进程路径反推 .app 目录
    if sys.platform == "darwin":
        try:
            res = subprocess.run(["ps", "-ax", "-o", "command="], capture_output=True, text=True, timeout=1.5)
            if res.returncode == 0:
                for line in res.stdout.splitlines():
                    idx = line.find("/Contents/MacOS/WeChat")
                    if idx > 0:
                        app_dir = Path(line[:idx].strip())
                        if app_dir.suffix == ".app" and app_dir not in candidates:
                            candidates.insert(0, app_dir)
                            break
        except Exception:
            pass
    for app_path in candidates:
        if (app_path / "Contents" / "Info.plist").is_file():
            ver = _read_macos_app_version(app_path)
            vt = parse_wechat_version_tuple(ver)
            return {
                "installed": True,
                "version": ver,
                "major": vt[0] if vt else 0,
                "flavor": "macos-qt4" if (vt and vt[0] >= 4) else ("macos-cocoa3" if vt else ""),
                "app_path": str(app_path),
            }
    return {"installed": False, "version": "", "major": 0, "flavor": "", "app_path": ""}


def _find_version_subdir(base_dir: Path, exe_name: str) -> str:
    if not base_dir.is_dir():
        return ""
    best_tuple: tuple[int, ...] = ()
    best_str = ""
    try:
        for child in base_dir.iterdir():
            if not child.is_dir():
                continue
            name = child.name.strip("[]")
            if re.fullmatch(r"\d+\.\d+\.\d+(?:\.\d+)?", name) and (child / exe_name).is_file():
                vt = parse_wechat_version_tuple(name)
                if vt > best_tuple:
                    best_tuple = vt
                    best_str = name
    except OSError:
        pass
    return best_str


def detect_windows_wechat_info() -> dict[str, Any]:
    """探测 Windows 本机安装的官方微信版本与分支（Weixin.exe 4.x Qt vs WeChat.exe 3.9.x 经典版）。"""
    running_procs = ""
    if sys.platform == "win32":
        try:
            res = subprocess.run(["tasklist", "/FO", "CSV", "/NH"], capture_output=True, text=True, timeout=2.0)
            if res.returncode == 0:
                running_procs = res.stdout.lower()
        except Exception:
            pass
    v4_running = '"weixin.exe"' in running_procs
    v3_running = '"wechat.exe"' in running_procs

    def _probe_reg(subkey: str) -> tuple[str, str]:
        if sys.platform != "win32":
            return "", ""
        try:
            import winreg  # type: ignore[import-not-found]
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, subkey) as key:
                install_path = ""
                version_str = ""
                try:
                    install_path = str(winreg.QueryValueEx(key, "InstallPath")[0] or "").strip()
                except OSError:
                    pass
                try:
                    raw_ver = winreg.QueryValueEx(key, "Version")[0]
                    if isinstance(raw_ver, int):
                        version_str = _decode_windows_wechat_dword(raw_ver)
                    elif isinstance(raw_ver, str):
                        version_str = raw_ver.strip()
                except OSError:
                    pass
                return install_path, version_str
        except Exception:
            return "", ""

    def _probe_v4() -> dict[str, Any] | None:
        reg_path, reg_ver = _probe_reg(r"Software\Tencent\Weixin")
        dirs: list[Path] = []
        if reg_path:
            dirs.append(Path(reg_path))
        for env_key, rel in (
            ("ProgramFiles", r"Tencent\Weixin"),
            ("LocalAppData", r"Programs\Tencent\Weixin"),
            ("ProgramFiles(x86)", r"Tencent\Weixin"),
        ):
            base = os.environ.get(env_key, "").strip()
            if base:
                dirs.append(Path(base) / rel)
        for d in dirs:
            if (d / "Weixin.exe").is_file() or _find_version_subdir(d, "Weixin.exe"):
                ver = _find_version_subdir(d, "Weixin.exe") or reg_ver
                vt = parse_wechat_version_tuple(ver)
                return {
                    "installed": True,
                    "version": ver,
                    "major": vt[0] if vt else 4,
                    "flavor": "weixin4",
                    "app_path": str(d),
                }
        if v4_running or reg_ver:
            vt = parse_wechat_version_tuple(reg_ver)
            return {
                "installed": True,
                "version": reg_ver,
                "major": vt[0] if vt else 4,
                "flavor": "weixin4",
                "app_path": reg_path,
            }
        return None

    def _probe_v3() -> dict[str, Any] | None:
        reg_path, reg_ver = _probe_reg(r"Software\Tencent\WeChat")
        dirs: list[Path] = []
        if reg_path:
            dirs.append(Path(reg_path))
        for env_key, rel in (
            ("ProgramFiles(x86)", r"Tencent\WeChat"),
            ("ProgramFiles", r"Tencent\WeChat"),
        ):
            base = os.environ.get(env_key, "").strip()
            if base:
                dirs.append(Path(base) / rel)
        for d in dirs:
            if (d / "WeChat.exe").is_file() or _find_version_subdir(d, "WeChatWin.dll"):
                ver = _find_version_subdir(d, "WeChatWin.dll") or reg_ver
                vt = parse_wechat_version_tuple(ver)
                return {
                    "installed": True,
                    "version": ver,
                    "major": vt[0] if vt else 3,
                    "flavor": "wechat3",
                    "app_path": str(d),
                }
        if v3_running or reg_ver:
            vt = parse_wechat_version_tuple(reg_ver)
            return {
                "installed": True,
                "version": reg_ver,
                "major": vt[0] if vt else 3,
                "flavor": "wechat3",
                "app_path": reg_path,
            }
        return None

    # 若某一分支当前正在运行，优先按正在运行的微信版本选型；否则优先 4.x 新版
    order = (_probe_v3, _probe_v4) if (v3_running and not v4_running) else (_probe_v4, _probe_v3)
    for fn in order:
        info = fn()
        if info is not None:
            return info
    return {"installed": False, "version": "", "major": 0, "flavor": "", "app_path": ""}


def detect_linux_wechat_info() -> dict[str, Any]:
    for cand in (shutil.which("wechat") or "", "/usr/bin/wechat", "/opt/wechat/wechat"):
        if cand and Path(cand).is_file():
            return {"installed": True, "version": "", "major": 0, "flavor": "linux", "app_path": cand}
    return {"installed": False, "version": "", "major": 0, "flavor": "", "app_path": ""}


def _module_available(mod_name: str) -> bool:
    if not mod_name:
        return True
    try:
        return importlib.util.find_spec(mod_name) is not None
    except Exception:
        return False


def detect_wechat_client_profile(
    *,
    platform_override: str = "",
    version_override: str = "",
    flavor_override: str = "",
) -> dict[str, Any]:
    """检测本机微信版本并返回精准匹配的 GUI 适配档案与按版本所需的 Python 依赖清单。"""
    plat = (platform_override or sys.platform).strip().lower()
    if plat.startswith("darwin") or plat == "macos":
        plat = "darwin"
        info = (
            {"installed": True, "version": version_override, "major": (parse_wechat_version_tuple(version_override) or (0,))[0], "flavor": flavor_override, "app_path": "/Applications/WeChat.app"}
            if (version_override or flavor_override)
            else detect_macos_wechat_info()
        )
        major = int(info.get("major") or 0)
        if flavor_override in ("macos-qt4", "macos-cocoa3"):
            profile_id = flavor_override
        elif major >= 4 or major == 0:
            # 未知/新装默认按当前主流 4.x Qt 档案准备依赖，向下兼容 3.x
            profile_id = "macos-qt4"
        else:
            profile_id = "macos-cocoa3"
    elif plat.startswith("win"):
        plat = "win32"
        info = (
            {"installed": True, "version": version_override, "major": (parse_wechat_version_tuple(version_override) or (0,))[0], "flavor": flavor_override, "app_path": ""}
            if (version_override or flavor_override)
            else detect_windows_wechat_info()
        )
        major = int(info.get("major") or 0)
        flavor = str(info.get("flavor") or "").lower()
        if flavor in ("weixin4", "win-qt4") or major >= 4:
            profile_id = "win-qt4"
        elif flavor in ("wechat3", "win-v3") or (0 < major < 4):
            profile_id = "win-v3"
        else:
            profile_id = "win-qt4"
    else:
        plat = "linux"
        info = (
            {"installed": True, "version": version_override, "major": (parse_wechat_version_tuple(version_override) or (0,))[0], "flavor": flavor_override, "app_path": ""}
            if (version_override or flavor_override)
            else detect_linux_wechat_info()
        )
        profile_id = "linux-atspi"

    spec = WECHAT_PROFILE_SPECS[profile_id]
    req_pkgs: list[dict[str, Any]] = []
    missing_pip: list[str] = []
    missing_system: list[str] = []
    for pkg in spec["required_packages"]:
        installed = _module_available(pkg["import"])
        entry = {**pkg, "installed": installed}
        req_pkgs.append(entry)
        if not installed:
            if pkg.get("pip"):
                missing_pip.append(str(pkg["pip"]))
            elif pkg.get("system_hint"):
                missing_system.append(str(pkg["system_hint"]))

    opt_pkgs = [{**pkg, "installed": _module_available(pkg["import"])} for pkg in spec["optional_packages"]]
    sys_bins = [{"bin": b, "installed": bool(shutil.which(b))} for b in spec["system_bins"]]
    for sb in sys_bins:
        if not sb["installed"]:
            missing_system.append(str(sb["bin"]))

    return {
        "platform": plat,
        "profile": profile_id,
        "engine_label": spec["engine_label"],
        "installed": bool(info.get("installed")),
        "wechat_version": str(info.get("version") or ""),
        "wechat_major": int(info.get("major") or 0),
        "app_path": str(info.get("app_path") or ""),
        "required_packages": req_pkgs,
        "optional_packages": opt_pkgs,
        "system_bins": sys_bins,
        "missing_packages": missing_pip,
        "missing_system": missing_system,
    }


def ensure_profile_dependencies(
    profile: dict[str, Any] | None = None,
    *,
    dry_run: bool = False,
) -> tuple[bool, list[str], dict[str, Any]]:
    """按检测到的本机微信版本自动安装当前版本所需的缺失 Python 依赖（不盲目下载无关组件）。"""
    prof = profile if profile is not None else detect_wechat_client_profile()
    notes: list[str] = []
    ver_desc = prof.get("wechat_version") or "未检测到具体版本号"
    notes.append(f"检测到客户端：{ver_desc} -> 适配方案：{prof['engine_label']} ({prof['profile']})")

    missing_pip: list[str] = list(prof.get("missing_packages") or [])
    missing_sys: list[str] = list(prof.get("missing_system") or [])
    if not missing_pip and not missing_sys:
        notes.append("OK: 当前微信版本所需依赖已全部就绪")
        return True, notes, prof

    if missing_pip:
        if dry_run:
            notes.append(f"PLAN: 需要安装依赖：{' '.join(missing_pip)}")
            return False, notes, prof
        if os.environ.get("PCA_BUNDLED_RUNTIME") == "1":
            # 桌面安装包内的 Python 已被签名封存，往它的 site-packages 安装会破坏签名；缺依赖应修打包
            notes.append(f"FAIL: 内置运行时缺少依赖 {' '.join(missing_pip)}，请安装包含这些依赖的新版本桌面端")
            return False, notes, prof
        notes.append(f"正在为 {prof['engine_label']} 安装所需依赖：{' '.join(missing_pip)} …")
        mirrors = [
            [sys.executable, "-m", "pip", "install", "-q", "--disable-pip-version-check", "-i", "https://pypi.tuna.tsinghua.edu.cn/simple", *missing_pip],
            [sys.executable, "-m", "pip", "install", "-q", "--disable-pip-version-check", *missing_pip],
        ]
        installed_ok = False
        last_err = ""
        for cmd in mirrors:
            try:
                res = subprocess.run(cmd, capture_output=True, text=True, timeout=180)
                if res.returncode == 0:
                    installed_ok = True
                    break
                last_err = (res.stderr or res.stdout or "").strip().splitlines()[-1:] or [""]
                last_err = str(last_err[0]) if isinstance(last_err, list) else str(last_err)
            except Exception as exc:
                last_err = str(exc)
        if not installed_ok:
            notes.append(f"FAIL: 自动安装依赖失败（{last_err or 'pip 错误'}），可手动运行：pip install {' '.join(missing_pip)}")
            return False, notes, prof
        # 刷新导入缓存并复核
        importlib.invalidate_caches()
        prof = detect_wechat_client_profile(
            platform_override=prof["platform"],
            version_override=prof["wechat_version"],
            flavor_override=prof["profile"] if prof["platform"] == "darwin" else ("weixin4" if prof["profile"] == "win-qt4" else ("wechat3" if prof["profile"] == "win-v3" else "")),
        )
        if prof["missing_packages"]:
            notes.append(f"FAIL: 安装后仍缺少模块：{', '.join(prof['missing_packages'])}")
            return False, notes, prof
        notes.append(f"OK: 已完成当前微信版本所需依赖安装：{' '.join(missing_pip)}")

    if missing_sys:
        notes.append(f"MISSING: 缺少系统工具/包：{', '.join(missing_sys)}")
        return False, notes, prof
    return True, notes, prof


# ---- 抽象纯 GUI 后端接口 ----


class BaseWeChatGUI:
    """各平台纯 GUI 后端的极简接口：仅负责探活、收消息、发文本、发文件。"""

    backend_name: str = "base"

    def __init__(self, *, stop_event: threading.Event | None = None) -> None:
        self.stop_event = stop_event or threading.Event()
        self._baseline_ready = False
        self._seen_tail: dict[str, collections.deque[str]] = {}
        self._allow_groups = False

    def set_policy(self, policy: dict[str, Any] | None) -> None:
        if isinstance(policy, dict) and "allow_groups" in policy:
            self._allow_groups = bool(policy.get("allow_groups"))

    def doctor(self) -> tuple[bool, list[str]]:
        return True, [f"backend={self.backend_name} ready"]

    def get_status(self) -> WeChatStatus:
        raise NotImplementedError

    def poll_incoming(self) -> list[IncomingMessage]:
        raise NotImplementedError

    def send_text(self, chat_name: str, text: str) -> None:
        raise NotImplementedError

    def send_file(self, chat_name: str, filename: str, data: bytes, caption: str = "") -> None:
        raise NotImplementedError

    def _diff_chat_messages(self, chat_name: str, observed: list[tuple[str, str, bool]]) -> list[IncomingMessage]:
        """将当前会话最新消息列表与本地尾缓存做增量差分，冷启动只建基线不重放历史。"""
        sigs = [f"{sender}\x00{text}" for sender, text, _ in observed if text.strip()]
        buf = self._seen_tail.get(chat_name)
        if buf is None:
            self._seen_tail[chat_name] = collections.deque(sigs[-MAX_CHAT_SEEN_CACHE:], maxlen=MAX_CHAT_SEEN_CACHE)
            if not self._baseline_ready:
                return []
            # 运行期首次打开一个新未读会话：仅取最后一条最新消息，避免把整屏历史当新消息重放
            if not observed:
                return []
            sender, text, is_group = observed[-1]
            if not text.strip():
                return []
            return [IncomingMessage(chat_name=chat_name, sender_name=sender or chat_name, text=text, is_group=is_group)]

        prev = list(buf)
        # 寻找最长重叠后缀，仅提取新增尾部
        overlap = 0
        max_k = min(len(prev), len(sigs))
        for k in range(max_k, 0, -1):
            if prev[-k:] == sigs[:k]:
                overlap = k
                break
        if overlap == 0 and prev and sigs:
            # 若窗口滚动超出尾缓存，按集合差分提取末尾未见条目
            prev_set = set(prev)
            new_entries = [
                (sender, text, is_group)
                for (sender, text, is_group), sig in zip(observed, sigs)
                if sig not in prev_set
            ][-5:]
        else:
            new_entries = observed[overlap:]

        for sig in sigs:
            if sig not in buf:
                buf.append(sig)
        out: list[IncomingMessage] = []
        for sender, text, is_group in new_entries:
            if text.strip():
                out.append(IncomingMessage(chat_name=chat_name, sender_name=sender or chat_name, text=text, is_group=is_group))
        return out


# ---- Mock 后端（供自动化测试与端到端联调） ----


class MockWeChatGUI(BaseWeChatGUI):
    backend_name = "mock"

    def __init__(self, *, stop_event: threading.Event | None = None, account: str = "MockWeChat") -> None:
        super().__init__(stop_event=stop_event)
        self._lock = threading.Lock()
        self._status = WeChatStatus(status="logged_in", account=account, version="4.1.0-mock")
        self._incoming: collections.deque[IncomingMessage] = collections.deque()
        self.sent_texts: list[dict[str, Any]] = []
        self.sent_files: list[dict[str, Any]] = []
        self.fail_next_error: str | None = None

    def set_status(self, status: str, account: str = "", version: str = "") -> None:
        with self._lock:
            self._status = WeChatStatus(
                status=status,
                account=account or self._status.account,
                version=version or self._status.version,
            )

    def push_incoming(
        self,
        chat_name: str,
        text: str,
        *,
        sender_name: str = "",
        is_group: bool = False,
        msg_id: str = "",
    ) -> None:
        with self._lock:
            self._incoming.append(
                IncomingMessage(
                    chat_name=chat_name,
                    sender_name=sender_name or chat_name,
                    text=text,
                    is_group=is_group,
                    timestamp=time.time(),
                    msg_id=msg_id,
                )
            )

    def get_status(self) -> WeChatStatus:
        with self._lock:
            return dataclasses.replace(self._status)

    def poll_incoming(self) -> list[IncomingMessage]:
        with self._lock:
            items: list[IncomingMessage] = []
            while self._incoming and len(items) < MAX_INBOUND_PER_SCAN:
                items.append(self._incoming.popleft())
            return items

    def send_text(self, chat_name: str, text: str) -> None:
        with self._lock:
            if self.fail_next_error:
                err = self.fail_next_error
                self.fail_next_error = None
                raise RuntimeError(err)
            self.sent_texts.append({"chat_name": chat_name, "text": text, "at": time.time()})

    def send_file(self, chat_name: str, filename: str, data: bytes, caption: str = "") -> None:
        with self._lock:
            if self.fail_next_error:
                err = self.fail_next_error
                self.fail_next_error = None
                raise RuntimeError(err)
            self.sent_files.append({
                "chat_name": chat_name,
                "filename": filename,
                "size": len(data),
                "data": data,
                "caption": caption,
                "at": time.time(),
            })


# ---- Windows 纯 UIA 后端（官方 SPI_SETSCREENREADER + uiautomation，零内存修改） ----


class WindowsWeChatGUI(BaseWeChatGUI):
    """Windows 原生官方微信（按版本自动适配 4.x Qt `mmui::MainWindow` 与 3.9.x `WeChatMainWndForPC`）。"""

    backend_name = "windows-uia"
    MAIN_CLASSES = ("mmui::MainWindow", "WeChatMainWndForPC")
    LOGIN_CLASSES = ("mmui::LoginWindow", "WeChatLoginWndForPC")

    def __init__(self, *, stop_event: threading.Event | None = None) -> None:
        super().__init__(stop_event=stop_event)
        self._uia_enabled = False
        self._self_name = ""
        self._profile_cache: tuple[float, dict[str, Any]] = (0.0, {})
        self._refresh_profile(force=True)

    def _refresh_profile(self, *, force: bool = False) -> dict[str, Any]:
        now = time.monotonic()
        cached_at, cached = self._profile_cache
        if not force and cached and (now - cached_at) < 30.0:
            return cached
        info = detect_windows_wechat_info() if sys.platform == "win32" else {"installed": False, "version": "", "major": 0, "flavor": ""}
        flavor = str(info.get("flavor") or "")
        if flavor == "weixin4" or int(info.get("major") or 0) >= 4:
            self.backend_name = "win-qt4"
        elif flavor == "wechat3" or 0 < int(info.get("major") or 0) < 4:
            self.backend_name = "win-v3"
        else:
            self.backend_name = "windows-uia"
        self._profile_cache = (now, info)
        return info

    def _ordered_classes(self, classes: tuple[str, ...]) -> tuple[str, ...]:
        if self.backend_name == "win-v3":
            return tuple(reversed(classes))
        return classes

    def _enable_screen_reader_flag(self) -> None:
        if self._uia_enabled or sys.platform != "win32":
            return
        try:
            # 官方 Windows 无障碍标志（SPI_SETSCREENREADER=0x0047, SPIF_SENDCHANGE=0x0002）
            # 唤醒微信 4.x Qt 原生 UIA 树，不修改任何进程内存或二进制
            ctypes.windll.user32.SystemParametersInfoW(0x0047, 1, None, 0x0002)  # type: ignore[attr-defined]
            self._uia_enabled = True
        except Exception as exc:
            log.debug("SPI_SETSCREENREADER 设置失败：%s", exc)

    def _import_uia(self) -> Any:
        import uiautomation as auto  # type: ignore[import-not-found]
        return auto

    def _find_window(self, classes: tuple[str, ...]) -> Any | None:
        auto = self._import_uia()
        for cls_name in self._ordered_classes(classes):
            win = auto.WindowControl(searchDepth=1, ClassName=cls_name)
            if win.Exists(0.3, 0.05):
                if cls_name.startswith("mmui::"):
                    self.backend_name = "win-qt4"
                elif cls_name.startswith("WeChat"):
                    self.backend_name = "win-v3"
                return win
        return None

    def _clipboard_get(self) -> str | None:
        try:
            import win32clipboard  # type: ignore[import-not-found]
            import win32con  # type: ignore[import-not-found]
            win32clipboard.OpenClipboard()
            try:
                if win32clipboard.IsClipboardFormatAvailable(win32con.CF_UNICODETEXT):
                    return str(win32clipboard.GetClipboardData(win32con.CF_UNICODETEXT))
            finally:
                win32clipboard.CloseClipboard()
        except Exception:
            pass
        return None

    def _clipboard_set_text(self, text: str) -> None:
        try:
            import win32clipboard  # type: ignore[import-not-found]
            import win32con  # type: ignore[import-not-found]
            win32clipboard.OpenClipboard()
            try:
                win32clipboard.EmptyClipboard()
                win32clipboard.SetClipboardData(win32con.CF_UNICODETEXT, text)
            finally:
                win32clipboard.CloseClipboard()
            return
        except ImportError:
            pass
        # 回退到 PowerShell Set-Clipboard（无第三方依赖）
        subprocess.run(
            ["powershell", "-NoProfile", "-Command", "Set-Clipboard -Value ([Console]::In.ReadToEnd())"],
            input=text,
            text=True,
            check=True,
            timeout=5,
        )

    def _clipboard_set_file(self, path: Path) -> None:
        ps_path = str(path.resolve()).replace("'", "''")
        subprocess.run(
            ["powershell", "-NoProfile", "-Command", f"Set-Clipboard -Path '{ps_path}'"],
            check=True,
            timeout=8,
        )

    def _human_click_control(self, ctrl: Any) -> None:
        auto = self._import_uia()
        rect = ctrl.BoundingRectangle
        if not rect or rect.width() <= 0 or rect.height() <= 0:
            ctrl.Click(simulateMove=True)
            return
        tx, ty = jittered_point(rect.left, rect.top, rect.width(), rect.height())
        cx, cy = auto.GetCursorPos()
        for px, py in bezier_mouse_path(cx, cy, tx, ty):
            auto.SetCursorPos(px, py)
            time.sleep(random.uniform(0.004, 0.011))
        human_pause(0.05, 0.12, self.stop_event)
        auto.Click(tx, ty)

    def doctor(self) -> tuple[bool, list[str]]:
        notes: list[str] = []
        ok = True
        prof = detect_wechat_client_profile()
        ver_str = prof.get("wechat_version") or "-"
        notes.append(f"WeChat 版本: {ver_str} -> 适配方案: {prof['engine_label']} ({prof['profile']})")
        for pkg in prof["required_packages"]:
            if pkg["installed"]:
                notes.append(f"OK: {pkg['pip'] or pkg['import']} 已安装（{pkg['purpose']}）")
            else:
                ok = False
                notes.append(f"MISSING: 请安装 {pkg['pip']}（pip install {pkg['pip']}）")
        if not ok:
            return ok, notes
        self._enable_screen_reader_flag()
        st = self.get_status()
        notes.append(f"WeChat 状态: {st.status} (version={st.version or ver_str}, account={st.account or '-'})")
        if st.status == "not_running":
            notes.append("HINT: 请先打开 Windows 官方微信客户端并登录")
        return ok, notes

    def get_status(self) -> WeChatStatus:
        info = self._refresh_profile()
        version = str(info.get("version") or "")
        try:
            self._enable_screen_reader_flag()
            main = self._find_window(self.MAIN_CLASSES)
            if main is not None:
                acct = self._detect_self_name(main)
                return WeChatStatus(status="logged_in", account=acct, version=version)
            login_win = self._find_window(self.LOGIN_CLASSES)
            if login_win is not None:
                return WeChatStatus(status="waiting_login", version=version)
            return WeChatStatus(status="not_running", version=version)
        except Exception as exc:
            log.debug("Windows 探测微信状态失败：%s", exc)
            return WeChatStatus(status="unknown", version=version)

    def _detect_self_name(self, main_win: Any) -> str:
        if self._self_name:
            return self._self_name
        try:
            for ctrl, _ in self._iter_controls(main_win, max_depth=4):
                if ctrl.ControlTypeName == "ButtonControl" and ctrl.Name and ctrl.Name not in ("微信", "聊天", "通讯录", "收藏", "最小化", "最大化", "关闭"):
                    rect = ctrl.BoundingRectangle
                    mrect = main_win.BoundingRectangle
                    if rect and mrect and (rect.left - mrect.left) < 90 and (rect.top - mrect.top) < 110:
                        self._self_name = ctrl.Name.strip()
                        return self._self_name
        except Exception:
            pass
        return ""

    def _iter_controls(self, root: Any, max_depth: int = 6):
        auto = self._import_uia()
        return auto.WalkControl(root, maxDepth=max_depth)

    def _find_session_list(self, main_win: Any) -> Any | None:
        for name in ("会话", "Chats", "聊天列表"):
            lst = main_win.ListControl(Name=name)
            if lst.Exists(0.2, 0.05):
                return lst
        return None

    def _find_message_list(self, main_win: Any) -> Any | None:
        for name in ("消息", "Messages", "聊天记录"):
            lst = main_win.ListControl(Name=name)
            if lst.Exists(0.2, 0.05):
                return lst
        return None

    def _current_chat_title(self, main_win: Any) -> str:
        # 从消息区上方标题栏按钮/文本提取当前打开的会话标题
        try:
            mrect = main_win.BoundingRectangle
            best = ""
            best_y = 10 ** 9
            for ctrl, _ in self._iter_controls(main_win, max_depth=8):
                ctype = ctrl.ControlTypeName
                if ctype not in ("TextControl", "ButtonControl"):
                    continue
                name = str(ctrl.Name or "").strip()
                if not name or name in ("搜索", "聊天信息", "最小化", "最大化", "关闭", "微信", "发送(S)", "发送"):
                    continue
                rect = ctrl.BoundingRectangle
                if not rect or not mrect:
                    continue
                rel_x = rect.left - mrect.left
                rel_y = rect.top - mrect.top
                if rel_x > 260 and 4 <= rel_y <= 85 and rect.width() >= 20:
                    if rel_y < best_y:
                        best_y = rel_y
                        best = name
            return best
        except Exception:
            return ""

    def _read_visible_messages(self, main_win: Any, chat_name: str) -> list[tuple[str, str, bool]]:
        msg_list = self._find_message_list(main_win)
        if msg_list is None:
            return []
        mrect = msg_list.BoundingRectangle
        mid_x = (mrect.left + mrect.right) / 2.0 if mrect else 0.0
        out: list[tuple[str, str, bool]] = []
        try:
            children = msg_list.GetChildren()[-25:]
        except Exception:
            return []
        for item in children:
            text = str(item.Name or "").strip()
            if not text or re.fullmatch(r"\d{1,2}:\d{2}|昨天.*|星期.*", text):
                continue
            sender = chat_name
            is_self = False
            try:
                for sub, _ in self._iter_controls(item, max_depth=4):
                    if sub.ControlTypeName == "ButtonControl" and sub.Name:
                        srect = sub.BoundingRectangle
                        if srect and mid_x > 0 and srect.left > mid_x:
                            is_self = True
                        elif sub.Name.strip():
                            sender = sub.Name.strip()
                        break
            except Exception:
                pass
            if is_self or (self._self_name and sender == self._self_name):
                continue
            is_group = bool(sender and sender != chat_name)
            out.append((sender, text, is_group))
        return out

    def poll_incoming(self) -> list[IncomingMessage]:
        self._enable_screen_reader_flag()
        main_win = self._find_window(self.MAIN_CLASSES)
        if main_win is None:
            return []
        sess_list = self._find_session_list(main_win)
        if sess_list is None:
            return []
        if not self._baseline_ready:
            # 冷启动：记录当前打开会话的基线，不主动点开旧未读聊天，绝不重放历史
            cur_title = normalize_chat_title(self._current_chat_title(main_win))
            if cur_title:
                obs = self._read_visible_messages(main_win, cur_title)
                self._diff_chat_messages(cur_title, obs)
            self._baseline_ready = True
            return []

        collected: list[IncomingMessage] = []
        # 1) 检查当前已经打开的会话是否有新消息（无需切窗口）
        cur_title = normalize_chat_title(self._current_chat_title(main_win))
        if cur_title and cur_title.lower() not in _SYSTEM_SKIP_CHATS:
            obs = self._read_visible_messages(main_win, cur_title)
            collected.extend(self._diff_chat_messages(cur_title, obs))

        # 2) 扫描左侧会话列表中带有未读红点标记的会话（仅读前 20 行）
        try:
            rows = sess_list.GetChildren()[:20]
        except Exception:
            rows = []
        for row in rows:
            if len(collected) >= MAX_INBOUND_PER_SCAN or self.stop_event.is_set():
                break
            row_name = str(row.Name or "").strip()
            if not row_name:
                continue
            unread_match = re.search(r"(\d+)\s*条新消息|未读|new message", row_name, re.I)
            if not unread_match:
                continue
            chat_name = normalize_chat_title(re.sub(r"\d+\s*条新消息.*", "", row_name).strip())
            if not chat_name or chat_name.lower() in _SYSTEM_SKIP_CHATS:
                continue
            try:
                self._human_click_control(row)
                human_pause(0.18, 0.36, self.stop_event)
                obs = self._read_visible_messages(main_win, chat_name)
                collected.extend(self._diff_chat_messages(chat_name, obs))
            except Exception as exc:
                log.debug("读取未读会话 %s 失败：%s", chat_name, exc)
        return collected[:MAX_INBOUND_PER_SCAN]

    def _click_sidebar_chat(self, main_win: Any, chat_name: str) -> bool:
        """像正常人一样优先在左侧会话列表直接点击目标聊天，不触发无谓搜索。"""
        sess_list = self._find_session_list(main_win)
        if sess_list is None:
            return False
        try:
            rows = sess_list.GetChildren()[:25]
        except Exception:
            return False
        for row in rows:
            raw = str(row.Name or "").strip()
            if not raw:
                continue
            if sidebar_row_matches(chat_name, raw):
                self._human_click_control(row)
                human_pause(0.22, 0.42, self.stop_event)
                return True
        return False

    def _focus_search_box(self, main_win: Any) -> None:
        """优先用拟人鼠标点击左上角搜索框；找不到控件时才退回 Ctrl+F。"""
        auto = self._import_uia()
        for name in ("搜索", "Search"):
            box = main_win.EditControl(Name=name)
            if box.Exists(0.25, 0.05):
                self._human_click_control(box)
                human_pause(0.16, 0.30, self.stop_event)
                return
        auto.SendKeys("{Ctrl}f")
        human_pause(0.18, 0.34, self.stop_event)

    def _focus_composer(self, main_win: Any) -> None:
        """像正常人一样先将鼠标自然移入右下角聊天输入框并点击获焦。"""
        auto = self._import_uia()
        mrect = main_win.BoundingRectangle
        try:
            for ctrl, _ in self._iter_controls(main_win, max_depth=8):
                if ctrl.ControlTypeName != "EditControl":
                    continue
                name = str(ctrl.Name or "").strip()
                if name in ("搜索", "Search"):
                    continue
                rect = ctrl.BoundingRectangle
                if rect and mrect and (rect.left - mrect.left) > 240 and rect.top > (mrect.top + mrect.height() * 0.55):
                    self._human_click_control(ctrl)
                    human_pause(0.14, 0.28, self.stop_event)
                    return
        except Exception:
            pass
        if mrect and mrect.width() > 400 and mrect.height() > 300:
            tx, ty = jittered_point(
                mrect.left + max(300.0, mrect.width() * 0.48),
                mrect.bottom - 115.0,
                max(80.0, mrect.width() * 0.30),
                45.0,
                sigma_px=6.0,
            )
            cx, cy = auto.GetCursorPos()
            for px, py in bezier_mouse_path(cx, cy, tx, ty):
                auto.SetCursorPos(px, py)
                time.sleep(random.uniform(0.004, 0.011))
            human_pause(0.05, 0.12, self.stop_event)
            auto.Click(tx, ty)
            human_pause(0.14, 0.28, self.stop_event)

    def _submit_message(self, main_win: Any) -> None:
        """优先像正常人一样点击发送按钮或按回车发出消息。"""
        auto = self._import_uia()
        for name in ("发送(S)", "发送", "Send"):
            btn = main_win.ButtonControl(Name=name)
            if btn.Exists(0.15, 0.05):
                self._human_click_control(btn)
                return
        auto.SendKeys("{Enter}")

    def _open_and_verify_chat(self, main_win: Any, chat_name: str) -> None:
        auto = self._import_uia()
        main_win.SetActive()
        human_pause(0.14, 0.28, self.stop_event)
        cur = self._current_chat_title(main_win)
        if chat_title_matches(chat_name, cur):
            return
        # 1) 像正常人一样优先在左侧会话列表直接点选该聊天
        if self._click_sidebar_chat(main_win, chat_name):
            verified = self._current_chat_title(main_win)
            if chat_title_matches(chat_name, verified):
                return
        # 2) 左侧前排未看到时，再点击搜索框查找联系人
        self._focus_search_box(main_win)
        self._clipboard_set_text(chat_name)
        human_pause(0.08, 0.16, self.stop_event)
        auto.SendKeys("{Ctrl}a{Ctrl}v")
        human_pause(0.40, 0.68, self.stop_event)
        auto.SendKeys("{Enter}")
        human_pause(0.28, 0.48, self.stop_event)
        verified = self._current_chat_title(main_win)
        if not chat_title_matches(chat_name, verified):
            # 按 Escape 退出可能残留在搜索框的焦点，绝不误发给错误联系人
            auto.SendKeys("{Esc}")
            raise RuntimeError(f"发送前会话校验失败：期望「{chat_name}」，实际窗口为「{verified or '未知'}」")

    def send_text(self, chat_name: str, text: str) -> None:
        self._enable_screen_reader_flag()
        main_win = self._find_window(self.MAIN_CLASSES)
        if main_win is None:
            raise RuntimeError("Windows 官方微信主窗口未运行或未登录")
        auto = self._import_uia()
        saved_clip = self._clipboard_get()
        try:
            self._open_and_verify_chat(main_win, chat_name)
            self._focus_composer(main_win)
            self._clipboard_set_text(text)
            human_pause(0.12, 0.24, self.stop_event)
            auto.SendKeys("{Ctrl}v")
            human_pause(0.20, 0.42, self.stop_event)
            self._submit_message(main_win)
            human_pause(0.15, 0.30, self.stop_event)
        finally:
            if saved_clip is not None:
                try:
                    self._clipboard_set_text(saved_clip)
                except Exception:
                    pass

    def send_file(self, chat_name: str, filename: str, data: bytes, caption: str = "") -> None:
        self._enable_screen_reader_flag()
        main_win = self._find_window(self.MAIN_CLASSES)
        if main_win is None:
            raise RuntimeError("Windows 官方微信主窗口未运行或未登录")
        auto = self._import_uia()
        saved_clip = self._clipboard_get()
        tmp_dir = Path(tempfile.mkdtemp(prefix="pca-wx-"))
        tmp_file = tmp_dir / sanitize_filename(filename)
        try:
            tmp_file.write_bytes(data)
            self._open_and_verify_chat(main_win, chat_name)
            self._focus_composer(main_win)
            self._clipboard_set_file(tmp_file)
            human_pause(0.18, 0.35, self.stop_event)
            auto.SendKeys("{Ctrl}v")
            human_pause(0.28, 0.48, self.stop_event)
            auto.SendKeys("{Enter}")
            human_pause(0.35, 0.65, self.stop_event)
            if caption.strip():
                self._focus_composer(main_win)
                self._clipboard_set_text(caption.strip())
                human_pause(0.12, 0.24, self.stop_event)
                auto.SendKeys("{Ctrl}v")
                human_pause(0.18, 0.34, self.stop_event)
                self._submit_message(main_win)
                human_pause(0.15, 0.28, self.stop_event)
        finally:
            if saved_clip is not None:
                try:
                    self._clipboard_set_text(saved_clip)
                except Exception:
                    pass
            shutil.rmtree(tmp_dir, ignore_errors=True)


# ---- macOS 原生无障碍 + Quartz 拟人化后端（Mac mini / macOS，零内存修改） ----

_MACOS_WECHAT_OWNER_NAMES = frozenset({"WeChat", "微信"})
_MACOS_CHROME_IGNORE = frozenset({
    "搜索",
    "Search",
    "微信",
    "WeChat",
    "聊天信息",
    "Chat Info",
    "置顶",
    "最小化",
    "最大化",
    "关闭",
    "语音通话",
    "视频通话",
    "表情",
    "发送文件",
    "截图",
    "聊天记录",
    "语音消息",
    "更多",
    "发送",
    "Send",
    "折叠的群聊",
    "折叠置顶聊天",
})


class _CGPoint(ctypes.Structure):
    _fields_ = [("x", ctypes.c_double), ("y", ctypes.c_double)]


class _CGSize(ctypes.Structure):
    _fields_ = [("width", ctypes.c_double), ("height", ctypes.c_double)]


class _MacAXClient:
    """基于 macOS 系统内置 ApplicationServices / CoreFoundation 的零依赖原生 C 层 AXUIElement 读取器。

    彻底避开 System Events JXA `w.entireContents()` 在微信 4.x Qt 界面上必然超时卡死的问题。
    """

    _K_CF_STRING_UTF8 = 0x08000100
    _K_AX_VALUE_CGPOINT = 1
    _K_AX_VALUE_CGSIZE = 2
    _K_AX_ERROR_CANNOT_COMPLETE = -25204
    _SKIP_ROLES = frozenset({
        "AXMenuBar",
        "AXMenuBarItem",
        "AXMenu",
        "AXImage",
        "AXScrollBar",
        "AXValueIndicator",
        "AXGrowArea",
        "AXSplitter",
        "AXToolbar",
        "AXPopUpButton",
    })
    _CONTAINER_ROLES = frozenset({
        "AXWindow",
        "AXGroup",
        "AXSplitGroup",
        "AXScrollArea",
        "AXList",
        "AXTable",
        "AXOutline",
        "AXRow",
        "AXWebArea",
        "AXSheet",
        "AXLayoutArea",
    })

    def __init__(self) -> None:
        self._ready = False
        self._cf: Any = None
        self._ax: Any = None
        self._str_type_id = 0
        self._arr_type_id = 0
        self._axval_type_id = 0
        self._keys: dict[str, Any] = {}
        if sys.platform != "darwin":
            return
        try:
            cf = ctypes.CDLL("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
            ax = ctypes.CDLL("/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices")

            c_void_p = ctypes.c_void_p
            c_long = ctypes.c_long
            c_ulong = ctypes.c_ulong
            c_int32 = ctypes.c_int32
            c_uint32 = ctypes.c_uint32
            c_float = ctypes.c_float
            c_bool = ctypes.c_bool

            cf.CFRelease.argtypes = [c_void_p]
            cf.CFRelease.restype = None
            cf.CFGetTypeID.argtypes = [c_void_p]
            cf.CFGetTypeID.restype = c_ulong
            cf.CFStringGetTypeID.argtypes = []
            cf.CFStringGetTypeID.restype = c_ulong
            cf.CFArrayGetTypeID.argtypes = []
            cf.CFArrayGetTypeID.restype = c_ulong
            cf.CFStringCreateWithCString.argtypes = [c_void_p, ctypes.c_char_p, c_uint32]
            cf.CFStringCreateWithCString.restype = c_void_p
            cf.CFStringGetLength.argtypes = [c_void_p]
            cf.CFStringGetLength.restype = c_long
            cf.CFStringGetMaximumSizeForEncoding.argtypes = [c_long, c_uint32]
            cf.CFStringGetMaximumSizeForEncoding.restype = c_long
            cf.CFStringGetCString.argtypes = [c_void_p, ctypes.c_char_p, c_long, c_uint32]
            cf.CFStringGetCString.restype = c_bool
            cf.CFArrayGetCount.argtypes = [c_void_p]
            cf.CFArrayGetCount.restype = c_long
            cf.CFArrayGetValueAtIndex.argtypes = [c_void_p, c_long]
            cf.CFArrayGetValueAtIndex.restype = c_void_p
            cf.CFArrayCreate.argtypes = [c_void_p, ctypes.POINTER(c_void_p), c_long, c_void_p]
            cf.CFArrayCreate.restype = c_void_p

            ax.AXIsProcessTrusted.argtypes = []
            ax.AXIsProcessTrusted.restype = c_bool
            ax.AXUIElementCreateApplication.argtypes = [c_int32]
            ax.AXUIElementCreateApplication.restype = c_void_p
            ax.AXUIElementSetMessagingTimeout.argtypes = [c_void_p, c_float]
            ax.AXUIElementSetMessagingTimeout.restype = c_int32
            ax.AXUIElementCopyAttributeValue.argtypes = [c_void_p, c_void_p, ctypes.POINTER(c_void_p)]
            ax.AXUIElementCopyAttributeValue.restype = c_int32
            ax.AXUIElementCopyMultipleAttributeValues.argtypes = [c_void_p, c_void_p, c_uint32, ctypes.POINTER(c_void_p)]
            ax.AXUIElementCopyMultipleAttributeValues.restype = c_int32
            ax.AXUIElementSetAttributeValue.argtypes = [c_void_p, c_void_p, c_void_p]
            ax.AXUIElementSetAttributeValue.restype = c_int32
            ax.AXUIElementPerformAction.argtypes = [c_void_p, c_void_p]
            ax.AXUIElementPerformAction.restype = c_int32
            ax.AXValueGetTypeID.argtypes = []
            ax.AXValueGetTypeID.restype = c_ulong
            ax.AXValueGetValue.argtypes = [c_void_p, c_int32, c_void_p]
            ax.AXValueGetValue.restype = c_bool

            self._cf = cf
            self._ax = ax
            self._str_type_id = int(cf.CFStringGetTypeID())
            self._arr_type_id = int(cf.CFArrayGetTypeID())
            self._axval_type_id = int(ax.AXValueGetTypeID())
            self._cf_true: Any = None
            try:
                self._cf_true = ctypes.c_void_p.in_dll(cf, "kCFBooleanTrue").value
            except Exception:
                self._cf_true = None
            for name in (
                "AXWindows",
                "AXChildren",
                "AXRole",
                "AXSubrole",
                "AXTitle",
                "AXValue",
                "AXDescription",
                "AXPosition",
                "AXSize",
                "AXFrontmost",
                "AXRaise",
            ):
                self._keys[name] = cf.CFStringCreateWithCString(None, name.encode("utf-8"), self._K_CF_STRING_UTF8)
            self._batch_node_attrs: Any = None
            try:
                batch_names = ("AXRole", "AXPosition", "AXSize", "AXTitle", "AXValue")
                arr_t = (c_void_p * len(batch_names))(*(self._keys[n] for n in batch_names))
                cb_ptr = ctypes.addressof(ctypes.c_byte.in_dll(cf, "kCFTypeArrayCallBacks"))
                self._batch_node_attrs = cf.CFArrayCreate(None, arr_t, len(batch_names), cb_ptr)
            except Exception as exc:
                log.debug("初始化 AX 批量属性数组失败，将回退单属性查询：%s", exc)
                self._batch_node_attrs = None
            self._ready = True
        except Exception as exc:
            log.debug("初始化 macOS 原生 AX ctypes 失败：%s", exc)
            self._ready = False

    @property
    def available(self) -> bool:
        return self._ready

    def is_trusted(self) -> bool:
        if not self._ready:
            return False
        try:
            return bool(self._ax.AXIsProcessTrusted())
        except Exception:
            return False

    def _copy_attr(self, elem: Any, key_name: str) -> tuple[int, Any]:
        out = ctypes.c_void_p()
        err = int(self._ax.AXUIElementCopyAttributeValue(elem, self._keys[key_name], ctypes.byref(out)))
        if err != 0 or not out.value:
            return err, None
        return 0, out.value

    def _cfstr_to_py(self, ref: Any) -> str:
        if not ref or int(self._cf.CFGetTypeID(ref)) != self._str_type_id:
            return ""
        length = int(self._cf.CFStringGetLength(ref))
        if length <= 0:
            return ""
        max_size = int(self._cf.CFStringGetMaximumSizeForEncoding(length, self._K_CF_STRING_UTF8)) + 1
        if max_size <= 1 or max_size > 262144:
            return ""
        buf = ctypes.create_string_buffer(max_size)
        if self._cf.CFStringGetCString(ref, buf, max_size, self._K_CF_STRING_UTF8):
            return buf.value.decode("utf-8", errors="replace")
        return ""

    def _get_str(self, elem: Any, key_name: str) -> str:
        err, ref = self._copy_attr(elem, key_name)
        if err != 0 or not ref:
            return ""
        try:
            return self._cfstr_to_py(ref)
        finally:
            self._cf.CFRelease(ref)

    def _ref_to_point(self, ref: Any) -> tuple[float, float] | None:
        if not ref or int(self._cf.CFGetTypeID(ref)) != self._axval_type_id:
            return None
        pt = _CGPoint()
        if self._ax.AXValueGetValue(ref, self._K_AX_VALUE_CGPOINT, ctypes.byref(pt)):
            return float(pt.x), float(pt.y)
        return None

    def _ref_to_size(self, ref: Any) -> tuple[float, float] | None:
        if not ref or int(self._cf.CFGetTypeID(ref)) != self._axval_type_id:
            return None
        sz = _CGSize()
        if self._ax.AXValueGetValue(ref, self._K_AX_VALUE_CGSIZE, ctypes.byref(sz)):
            return float(sz.width), float(sz.height)
        return None

    def _get_point(self, elem: Any) -> tuple[float, float] | None:
        err, ref = self._copy_attr(elem, "AXPosition")
        if err != 0 or not ref:
            return None
        try:
            return self._ref_to_point(ref)
        finally:
            self._cf.CFRelease(ref)

    def _get_size(self, elem: Any) -> tuple[float, float] | None:
        err, ref = self._copy_attr(elem, "AXSize")
        if err != 0 or not ref:
            return None
        try:
            return self._ref_to_size(ref)
        finally:
            self._cf.CFRelease(ref)

    def _read_node_batch(
        self,
        elem: Any,
    ) -> tuple[str, tuple[float, float] | None, tuple[float, float] | None, str, str]:
        """单次 Mach IPC 批量读取 (AXRole, AXPosition, AXSize, AXTitle, AXValue)，较逐项调用提速 4–5 倍。"""
        if self._batch_node_attrs:
            out = ctypes.c_void_p()
            err = int(self._ax.AXUIElementCopyMultipleAttributeValues(elem, self._batch_node_attrs, 0, ctypes.byref(out)))
            if err == 0 and out.value:
                try:
                    if int(self._cf.CFGetTypeID(out.value)) == self._arr_type_id and int(self._cf.CFArrayGetCount(out.value)) >= 5:
                        role = self._cfstr_to_py(self._cf.CFArrayGetValueAtIndex(out.value, 0))
                        pos = self._ref_to_point(self._cf.CFArrayGetValueAtIndex(out.value, 1))
                        sz = self._ref_to_size(self._cf.CFArrayGetValueAtIndex(out.value, 2))
                        title = self._cfstr_to_py(self._cf.CFArrayGetValueAtIndex(out.value, 3)).strip()
                        val = self._cfstr_to_py(self._cf.CFArrayGetValueAtIndex(out.value, 4)).strip()
                        return role, pos, sz, title, val
                finally:
                    self._cf.CFRelease(out.value)
        role = self._get_str(elem, "AXRole")
        if not role or role in self._SKIP_ROLES:
            return role, None, None, "", ""
        return (
            role,
            self._get_point(elem),
            self._get_size(elem),
            self._get_str(elem, "AXTitle").strip(),
            self._get_str(elem, "AXValue").strip(),
        )

    def _copy_windows(self, app_ref: Any) -> Any | None:
        err, ref = self._copy_attr(app_ref, "AXWindows")
        if err == self._K_AX_ERROR_CANNOT_COMPLETE:
            time.sleep(0.08)
            err, ref = self._copy_attr(app_ref, "AXWindows")
        if err != 0 or not ref:
            return None
        if int(self._cf.CFGetTypeID(ref)) != self._arr_type_id:
            self._cf.CFRelease(ref)
            return None
        return ref

    def get_main_window_bounds(self, pid: int, *, timeout_sec: float = 0.8) -> dict[str, Any] | None:
        """极轻量只读 AXWindows 尺寸（不遍历子节点），供无 Quartz 环境兜底状态检测。"""
        if not self._ready or pid <= 0:
            return None
        app_ref = self._ax.AXUIElementCreateApplication(int(pid))
        if not app_ref:
            return None
        try:
            self._ax.AXUIElementSetMessagingTimeout(app_ref, float(timeout_sec))
            wins_ref = self._copy_windows(app_ref)
            if not wins_ref:
                return None
            try:
                count = int(self._cf.CFArrayGetCount(wins_ref))
                best: dict[str, Any] | None = None
                for i in range(count):
                    w = self._cf.CFArrayGetValueAtIndex(wins_ref, i)
                    if not w:
                        continue
                    pos = self._get_point(w) or (0.0, 0.0)
                    sz = self._get_size(w) or (0.0, 0.0)
                    cand = {
                        "x": pos[0],
                        "y": pos[1],
                        "width": sz[0],
                        "height": sz[1],
                        "windowCount": count,
                    }
                    if best is None or (sz[0] * sz[1]) > (best["width"] * best["height"]):
                        best = cand
                return best
            finally:
                self._cf.CFRelease(wins_ref)
        except Exception as exc:
            log.debug("AX 读取窗口尺寸失败：%s", exc)
            return None
        finally:
            self._cf.CFRelease(app_ref)

    def snapshot_pid(
        self,
        pid: int,
        *,
        expected_bounds: dict[str, Any] | None = None,
        is_qt4: bool = True,
        timeout_sec: float = 0.8,
        time_budget_sec: float = 3.5,
        max_nodes: int = 200,
    ) -> dict[str, Any] | None:
        """对微信主窗口执行剪枝 + 批量 IPC 的原生 C 层 AXUIElement 快照（单次 IPC 读 5 项属性，优先遍历右侧分栏与会话列表）。"""
        if not self._ready or pid <= 0:
            return None
        app_ref = self._ax.AXUIElementCreateApplication(int(pid))
        if not app_ref:
            return None
        try:
            self._ax.AXUIElementSetMessagingTimeout(app_ref, float(timeout_sec))
            wins_ref = self._copy_windows(app_ref)
            if not wins_ref:
                return None
            try:
                count = int(self._cf.CFArrayGetCount(wins_ref))
                if count <= 0:
                    return {"running": True, "windowCount": 0, "texts": [], "composers": [], "source": "native-ax"}
                target_win = None
                target_pos = (0.0, 0.0)
                target_sz = (0.0, 0.0)
                target_title = ""
                best_score = -1.0
                for i in range(count):
                    w = self._cf.CFArrayGetValueAtIndex(wins_ref, i)
                    if not w:
                        continue
                    w_role, w_pos, w_sz, w_title, _w_val = self._read_node_batch(w)
                    # macOS 锁屏时会把 AXWindows[0] 脱敏为 AXApplication 占位对象，直接跳过防误判
                    if w_role != "AXWindow":
                        continue
                    # 当存在多个窗口时跳过搜索下拉弹窗（AXDialog），优先锁定主窗口（「微信」/「WeChat」）
                    if count > 1 and self._get_str(w, "AXSubrole") == "AXDialog":
                        continue
                    pos = w_pos or (
                        (float(expected_bounds.get("x") or 0), float(expected_bounds.get("y") or 0))
                        if expected_bounds
                        else (0.0, 0.0)
                    )
                    sz = w_sz or (
                        (float(expected_bounds.get("width") or 0), float(expected_bounds.get("height") or 0))
                        if expected_bounds
                        else (0.0, 0.0)
                    )
                    score = sz[0] * sz[1]
                    if w_title in _MACOS_WECHAT_OWNER_NAMES:
                        score += 1e13
                    if expected_bounds:
                        dx = abs(pos[0] - float(expected_bounds.get("x") or 0))
                        dy = abs(pos[1] - float(expected_bounds.get("y") or 0))
                        dw = abs(sz[0] - float(expected_bounds.get("width") or 0))
                        dh = abs(sz[1] - float(expected_bounds.get("height") or 0))
                        if dx <= 10 and dy <= 10 and dw <= 10 and dh <= 10:
                            score += 1e12
                    if score > best_score:
                        best_score = score
                        target_win = w
                        target_pos = pos
                        target_sz = sz
                        target_title = w_title
                if target_win is None:
                    return {"running": True, "windowCount": 0, "texts": [], "composers": [], "source": "native-ax"}

                wx, wy = target_pos
                ww, wh = target_sz
                texts: list[dict[str, Any]] = []
                composers: list[dict[str, Any]] = []
                deadline = time.monotonic() + max(0.5, float(time_budget_sec))
                visited = 0

                def _pick_text(el: Any, role: str, title: str, val: str) -> str:
                    if role == "AXTextArea":
                        txt = val or title
                    elif is_qt4:
                        # 微信 4.x Qt 会话行与标题优先写在 AXTitle
                        txt = title or val
                    else:
                        txt = val or title
                    if txt:
                        return txt
                    return self._get_str(el, "AXDescription").strip()

                def _walk(el: Any, depth: int, pre_role: str = "") -> None:
                    nonlocal visited
                    if depth > 12 or visited >= max_nodes or time.monotonic() >= deadline:
                        return
                    visited += 1
                    if pre_role:
                        role, pos, sz, title_s, val_s = pre_role, (wx, wy), (ww, wh), target_title, ""
                    else:
                        role, pos, sz, title_s, val_s = self._read_node_batch(el)
                    if not role or role in self._SKIP_ROLES:
                        return

                    if role == "AXButton":
                        # 深度 <= 3 的按钮均为左侧主导航图标或窗口控制按钮，直接剪枝
                        if depth <= 3:
                            return
                        if pos and sz and sz[0] > 0 and sz[1] > 0:
                            rx = pos[0] - wx
                            ry = pos[1] - wy
                            if rx >= 235 and 0 <= ry <= 88:
                                val = _pick_text(el, role, title_s, val_s)
                                if val:
                                    texts.append({
                                        "role": role,
                                        "val": val[:500],
                                        "x": pos[0],
                                        "y": pos[1],
                                        "w": sz[0],
                                        "h": sz[1],
                                    })
                        return

                    if role in ("AXStaticText", "AXTextArea", "AXRow", "AXCell"):
                        if pos and sz and sz[0] > 0 and sz[1] > 0:
                            rx = pos[0] - wx
                            ry = pos[1] - wy
                            if role == "AXTextArea" and rx >= 235 and ry >= 120 and sz[0] >= 80 and sz[1] >= 20:
                                composers.append({"x": pos[0], "y": pos[1], "w": sz[0], "h": sz[1]})
                            val = _pick_text(el, role, title_s, val_s)
                            if val:
                                texts.append({
                                    "role": role,
                                    "val": val[:500],
                                    "x": pos[0],
                                    "y": pos[1],
                                    "w": sz[0],
                                    "h": sz[1],
                                })
                        if role != "AXRow":
                            return

                    if role not in self._CONTAINER_ROLES:
                        return

                    err, ch_ref = self._copy_attr(el, "AXChildren")
                    if err != 0 or not ch_ref:
                        return
                    try:
                        if int(self._cf.CFGetTypeID(ch_ref)) != self._arr_type_id:
                            return
                        n = int(self._cf.CFArrayGetCount(ch_ref))
                        if n <= 0:
                            return
                        indices: Any
                        if role in ("AXList", "AXTable", "AXOutline"):
                            lrx = (pos[0] - wx) if pos else 0.0
                            if lrx >= 235:
                                # 右侧消息列表：仅取最新末尾 25 条，避免长历史记录拖慢遍历
                                start = max(0, n - 25)
                                indices = range(start, n)
                            else:
                                # 左侧会话列表：仅取最顶部 25 条最近会话
                                indices = range(min(n, 25))
                        elif depth == 1 and role == "AXGroup":
                            # 微信 4.x 主容器中前 6 个子节点是左侧导航按钮，最后一个才是 AXSplitGroup，倒序先读主体内容区
                            indices = range(min(n, 40) - 1, -1, -1)
                        else:
                            indices = range(min(n, 40))
                        for idx in indices:
                            if visited >= max_nodes or time.monotonic() >= deadline:
                                break
                            child = self._cf.CFArrayGetValueAtIndex(ch_ref, idx)
                            if child:
                                _walk(child, depth + 1)
                    finally:
                        self._cf.CFRelease(ch_ref)

                _walk(target_win, 0, pre_role="AXWindow")
                return {
                    "running": True,
                    "windowCount": count,
                    "title": target_title,
                    "x": wx,
                    "y": wy,
                    "width": ww,
                    "height": wh,
                    "texts": texts,
                    "composers": composers,
                    "source": "native-ax",
                }
            finally:
                self._cf.CFRelease(wins_ref)
        except Exception as exc:
            log.debug("macOS 原生 AX 快照失败：%s", exc)
            return None
        finally:
            self._cf.CFRelease(app_ref)

    def raise_app(self, pid: int, *, timeout_sec: float = 0.8) -> bool:
        """通过 AXFrontmost + AXRaise 将指定进程主窗口强置前台（弥补 osascript activate 偶尔不置顶问题）。"""
        if not self._ready or pid <= 0:
            return False
        app_ref = self._ax.AXUIElementCreateApplication(int(pid))
        if not app_ref:
            return False
        try:
            self._ax.AXUIElementSetMessagingTimeout(app_ref, float(timeout_sec))
            if self._cf_true:
                self._ax.AXUIElementSetAttributeValue(app_ref, self._keys["AXFrontmost"], self._cf_true)
            wins_ref = self._copy_windows(app_ref)
            if not wins_ref:
                return False
            try:
                count = int(self._cf.CFArrayGetCount(wins_ref))
                for i in range(count):
                    w = self._cf.CFArrayGetValueAtIndex(wins_ref, i)
                    if not w:
                        continue
                    if self._get_str(w, "AXRole") != "AXWindow":
                        continue
                    subrole = self._get_str(w, "AXSubrole")
                    if subrole == "AXStandardWindow" or count == 1:
                        self._ax.AXUIElementPerformAction(w, self._keys["AXRaise"])
                        return True
            finally:
                self._cf.CFRelease(wins_ref)
        except Exception as exc:
            log.debug("AXRaise 置顶失败：%s", exc)
        finally:
            self._cf.CFRelease(app_ref)
        return False

    def find_search_dialog_rows(self, pid: int, *, timeout_sec: float = 0.8) -> list[dict[str, Any]]:
        """读取微信 4.x Qt 搜索结果下拉弹窗（AXDialog）中的有序行项，供精确点选联系人/功能，避免盲按回车。"""
        if not self._ready or pid <= 0:
            return []
        app_ref = self._ax.AXUIElementCreateApplication(int(pid))
        if not app_ref:
            return []
        rows: list[dict[str, Any]] = []
        try:
            self._ax.AXUIElementSetMessagingTimeout(app_ref, float(timeout_sec))
            wins_ref = self._copy_windows(app_ref)
            if not wins_ref:
                return []
            try:
                count = int(self._cf.CFArrayGetCount(wins_ref))
                dialog_win = None
                for i in range(count):
                    w = self._cf.CFArrayGetValueAtIndex(wins_ref, i)
                    if not w:
                        continue
                    if self._get_str(w, "AXRole") == "AXWindow" and self._get_str(w, "AXSubrole") == "AXDialog":
                        dialog_win = w
                        break
                if dialog_win is None:
                    return []

                deadline = time.monotonic() + 1.5
                visited = 0

                def _collect(el: Any, depth: int) -> None:
                    nonlocal visited
                    if depth > 6 or visited >= 60 or time.monotonic() >= deadline:
                        return
                    visited += 1
                    role, pos, sz, title_s, val_s = self._read_node_batch(el)
                    if not role or role in self._SKIP_ROLES:
                        return
                    if role in ("AXStaticText", "AXRow", "AXCell") and pos and sz and sz[0] > 0 and sz[1] > 0:
                        txt = (title_s or val_s or self._get_str(el, "AXDescription").strip()).strip()
                        if txt:
                            rows.append({
                                "role": role,
                                "text": txt[:200],
                                "x": pos[0],
                                "y": pos[1],
                                "w": sz[0],
                                "h": sz[1],
                            })
                        if role != "AXRow":
                            return
                    if role not in self._CONTAINER_ROLES:
                        return
                    err, ch_ref = self._copy_attr(el, "AXChildren")
                    if err != 0 or not ch_ref:
                        return
                    try:
                        if int(self._cf.CFGetTypeID(ch_ref)) != self._arr_type_id:
                            return
                        n = min(int(self._cf.CFArrayGetCount(ch_ref)), 30)
                        for idx in range(n):
                            if visited >= 60 or time.monotonic() >= deadline:
                                break
                            child = self._cf.CFArrayGetValueAtIndex(ch_ref, idx)
                            if child:
                                _collect(child, depth + 1)
                    finally:
                        self._cf.CFRelease(ch_ref)

                _collect(dialog_win, 0)
            finally:
                self._cf.CFRelease(wins_ref)
        except Exception as exc:
            log.debug("读取微信搜索弹窗失败：%s", exc)
        finally:
            self._cf.CFRelease(app_ref)
        return rows


class MacOSWeChatGUI(BaseWeChatGUI):
    """macOS 原生官方微信（按版本自动适配 4.x Qt 与 3.x Cocoa：Quartz 极速探活 + C 层 AXUIElement + Apple Vision OCR 核验）。"""

    backend_name = "macos-ax"

    def __init__(self, *, stop_event: threading.Event | None = None, allow_unverified_header: bool = False) -> None:
        super().__init__(stop_event=stop_event)
        self.allow_unverified_header = allow_unverified_header
        self._ax_client = _MacAXClient()
        self._profile_cache: tuple[float, dict[str, Any]] = (0.0, {})
        self._refresh_profile(force=True)

    def _refresh_profile(self, *, force: bool = False) -> dict[str, Any]:
        now = time.monotonic()
        cached_at, cached = self._profile_cache
        if not force and cached and (now - cached_at) < 30.0:
            return cached
        info = detect_macos_wechat_info() if sys.platform == "darwin" else {"installed": False, "version": "", "major": 0, "flavor": ""}
        flavor = str(info.get("flavor") or "")
        if flavor in ("macos-qt4", "macos-cocoa3"):
            self.backend_name = flavor
        elif int(info.get("major") or 0) >= 4:
            self.backend_name = "macos-qt4"
        elif 0 < int(info.get("major") or 0) < 4:
            self.backend_name = "macos-cocoa3"
        else:
            self.backend_name = "macos-ax"
        self._profile_cache = (now, info)
        return info

    def _is_qt4(self) -> bool:
        return self.backend_name != "macos-cocoa3"

    def _run_osascript(self, script: str, *, timeout: float = 8.0) -> str:
        res = subprocess.run(
            ["osascript", "-e", script],
            capture_output=True,
            text=True,
            timeout=timeout,
        )
        if res.returncode != 0:
            raise RuntimeError(res.stderr.strip() or f"osascript exited {res.returncode}")
        return res.stdout.strip()

    def _wechat_main_pid(self) -> int | None:
        try:
            res = subprocess.run(["pgrep", "-x", "WeChat"], capture_output=True, text=True, timeout=2.0)
            if res.returncode != 0:
                return None
            pids = [int(line.strip()) for line in res.stdout.splitlines() if line.strip().isdigit()]
            return min(pids) if pids else None
        except Exception:
            return None

    def _is_wechat_running(self) -> bool:
        return self._wechat_main_pid() is not None

    def _find_wechat_windows_quartz(self, main_pid: int | None = None) -> list[dict[str, Any]]:
        """使用 Quartz CGWindowListCopyWindowInfo 极速读取微信窗口（~40ms，兼容中英文 OwnerName「微信」/「WeChat」）。"""
        try:
            import Quartz  # type: ignore[import-not-found]
        except ImportError:
            return []
        try:
            win_list = Quartz.CGWindowListCopyWindowInfo(Quartz.kCGWindowListOptionAll, Quartz.kCGNullWindowID) or []
            out: list[dict[str, Any]] = []
            for w in win_list:
                layer = int(w.get("kCGWindowLayer") or 0)
                if layer != 0:
                    continue
                owner = str(w.get("kCGWindowOwnerName") or "")
                pid = int(w.get("kCGWindowOwnerPID") or 0)
                if owner not in _MACOS_WECHAT_OWNER_NAMES and (not main_pid or pid != main_pid):
                    continue
                b = w.get("kCGWindowBounds") or {}
                width = float(b.get("Width") or 0)
                height = float(b.get("Height") or 0)
                if width <= 0 or height <= 0:
                    continue
                out.append({
                    "pid": pid,
                    "owner": owner,
                    "name": str(w.get("kCGWindowName") or ""),
                    "number": int(w.get("kCGWindowNumber") or 0),
                    "x": float(b.get("X") or 0),
                    "y": float(b.get("Y") or 0),
                    "width": width,
                    "height": height,
                    "onscreen": bool(w.get("kCGWindowIsOnscreen")),
                })
            return out
        except Exception as exc:
            log.debug("Quartz 读取微信窗口列表失败：%s", exc)
            return []

    def _pick_main_quartz_window(self, windows: list[dict[str, Any]]) -> dict[str, Any] | None:
        if not windows:
            return None
        onscreen_wechat = [w for w in windows if w["onscreen"] and w["name"] in _MACOS_WECHAT_OWNER_NAMES and w["width"] >= 460 and w["height"] >= 360]
        if onscreen_wechat:
            return max(onscreen_wechat, key=lambda w: w["width"] * w["height"])
        onscreen_named = [w for w in windows if w["onscreen"] and w["name"] and w["width"] >= 460 and w["height"] >= 360]
        if onscreen_named:
            return max(onscreen_named, key=lambda w: w["width"] * w["height"])
        onscreen_main = [w for w in windows if w["onscreen"] and w["width"] >= 460 and w["height"] >= 360]
        if onscreen_main:
            return max(onscreen_main, key=lambda w: w["width"] * w["height"])
        offscreen_main = [w for w in windows if (not w["onscreen"]) and w["name"] and w["width"] >= 460 and w["height"] >= 360]
        if offscreen_main:
            return max(offscreen_main, key=lambda w: w["width"] * w["height"])
        onscreen_any = [w for w in windows if w["onscreen"]]
        if onscreen_any:
            return max(onscreen_any, key=lambda w: w["width"] * w["height"])
        return max(windows, key=lambda w: w["width"] * w["height"])

    def _ax_trusted(self) -> bool:
        if self._ax_client.available:
            return self._ax_client.is_trusted()
        try:
            import ApplicationServices  # type: ignore[import-not-found]
            return bool(ApplicationServices.AXIsProcessTrusted())
        except ImportError:
            try:
                self._run_osascript('tell application "System Events" to count of processes')
                return True
            except Exception:
                return False

    def _pbcopy(self, text: str) -> None:
        subprocess.run(["pbcopy"], input=text.encode("utf-8"), check=True, timeout=5)

    def _pbpaste(self) -> str | None:
        try:
            res = subprocess.run(["pbpaste"], capture_output=True, timeout=5)
            return res.stdout.decode("utf-8", errors="replace") if res.returncode == 0 else None
        except Exception:
            return None

    def _keystroke_cmd(self, key: str) -> None:
        try:
            import Quartz  # type: ignore[import-not-found]
            keycodes = {"f": 3, "a": 0, "v": 9}
            code = keycodes[key.lower()]
            src = Quartz.CGEventSourceCreate(Quartz.kCGEventSourceStateHIDSystemState)
            ev_down = Quartz.CGEventCreateKeyboardEvent(src, code, True)
            Quartz.CGEventSetFlags(ev_down, Quartz.kCGEventFlagMaskCommand)
            ev_up = Quartz.CGEventCreateKeyboardEvent(src, code, False)
            Quartz.CGEventSetFlags(ev_up, Quartz.kCGEventFlagMaskCommand)
            Quartz.CGEventPost(Quartz.kCGHIDEventTap, ev_down)
            time.sleep(random.uniform(0.02, 0.05))
            Quartz.CGEventPost(Quartz.kCGHIDEventTap, ev_up)
            return
        except Exception:
            pass
        self._run_osascript(
            f'tell application "System Events" to keystroke "{key}" using command down'
        )

    def _press_keycode(self, keycode: int) -> None:
        try:
            import Quartz  # type: ignore[import-not-found]
            src = Quartz.CGEventSourceCreate(Quartz.kCGEventSourceStateHIDSystemState)
            ev_down = Quartz.CGEventCreateKeyboardEvent(src, keycode, True)
            Quartz.CGEventSetFlags(ev_down, 0)
            ev_up = Quartz.CGEventCreateKeyboardEvent(src, keycode, False)
            Quartz.CGEventSetFlags(ev_up, 0)
            Quartz.CGEventPost(Quartz.kCGHIDEventTap, ev_down)
            time.sleep(random.uniform(0.02, 0.05))
            Quartz.CGEventPost(Quartz.kCGHIDEventTap, ev_up)
            return
        except Exception:
            pass
        self._run_osascript(f'tell application "System Events" to key code {int(keycode)}')

    def _human_click_xy(self, tx: float, ty: float) -> None:
        try:
            import Quartz  # type: ignore[import-not-found]
            cur_ev = Quartz.CGEventCreate(None)
            cur_pt = Quartz.CGEventGetLocation(cur_ev)
            for px, py in bezier_mouse_path(cur_pt.x, cur_pt.y, tx, ty):
                mv = Quartz.CGEventCreateMouseEvent(None, Quartz.kCGEventMouseMoved, (px, py), Quartz.kCGMouseButtonLeft)
                Quartz.CGEventPost(Quartz.kCGHIDEventTap, mv)
                time.sleep(random.uniform(0.004, 0.010))
            human_pause(0.04, 0.10, self.stop_event)
            down = Quartz.CGEventCreateMouseEvent(None, Quartz.kCGEventLeftMouseDown, (tx, ty), Quartz.kCGMouseButtonLeft)
            up = Quartz.CGEventCreateMouseEvent(None, Quartz.kCGEventLeftMouseUp, (tx, ty), Quartz.kCGMouseButtonLeft)
            Quartz.CGEventPost(Quartz.kCGHIDEventTap, down)
            time.sleep(random.uniform(0.03, 0.07))
            Quartz.CGEventPost(Quartz.kCGHIDEventTap, up)
            return
        except ImportError:
            pass
        except Exception as exc:
            log.debug("Quartz 点击失败：%s", exc)
        if shutil.which("cliclick"):
            try:
                subprocess.run(["cliclick", f"c:{int(round(tx))},{int(round(ty))}"], check=True, timeout=5)
                return
            except Exception as exc:
                log.debug("cliclick 点击失败：%s", exc)
        log.debug("未安装 pyobjc-framework-Quartz 或 cliclick，跳过坐标点击 (%.0f, %.0f)", tx, ty)

    def _is_screen_locked(self) -> bool:
        try:
            import Quartz  # type: ignore[import-not-found]
            sess = Quartz.CGSessionCopyCurrentDictionary() or {}
            return bool(sess.get("CGSSessionScreenIsLocked"))
        except Exception:
            return False

    def _native_ax_snapshot(self) -> dict[str, Any] | None:
        if not self._ax_client.available:
            return None
        if self._is_screen_locked():
            return {"running": True, "windowCount": 0, "texts": [], "composers": [], "source": "screen-locked"}
        pid = self._wechat_main_pid()
        if not pid:
            return {"running": False, "windowCount": 0, "texts": [], "composers": [], "source": "native-ax"}
        q_wins = self._find_wechat_windows_quartz(pid)
        main_q = self._pick_main_quartz_window(q_wins)
        target_pid = int(main_q["pid"]) if (main_q and main_q.get("pid")) else pid
        snap = self._ax_client.snapshot_pid(
            target_pid,
            expected_bounds=main_q,
            is_qt4=self._is_qt4(),
        )
        if snap is not None:
            return snap
        # 若微信窗口已最小化或无障碍暂未就绪，仍回传 Quartz 已知窗口坐标，避免降级到慢速 JXA
        if main_q is not None:
            return {
                "running": True,
                "windowCount": len(q_wins),
                "title": main_q.get("name", ""),
                "x": main_q["x"],
                "y": main_q["y"],
                "width": main_q["width"],
                "height": main_q["height"],
                "texts": [],
                "composers": [],
                "source": "quartz-only",
            }
        return None

    def _window_snapshot_script(self) -> dict[str, Any]:
        # 优先使用零超时原生 C 层 AXUIElement + Quartz 方案，彻底避免 JXA entireContents() 在微信 4.x 上卡死
        native = self._native_ax_snapshot()
        if native is not None:
            return native
        jxa = r'''
const se = Application("System Events");
let procs = se.processes.whose({bundleIdentifier: "com.tencent.xinWeChat"});
if (!procs.length) procs = se.processes.whose({name: "WeChat"});
if (!procs.length) procs = se.processes.whose({name: "微信"});
if (!procs.length) { JSON.stringify({running: false}); }
else {
  const proc = procs[0];
  const wins = proc.windows();
  if (!wins.length) { JSON.stringify({running: true, windowCount: 0}); }
  else {
    const w = wins[0];
    let pos = [0, 0];
    let size = [0, 0];
    let title = "";
    try { pos = w.position(); } catch(e) {}
    try { size = w.size(); } catch(e) {}
    try { title = String(w.name() || ""); } catch(e) {}
    const texts = [];
    try {
      const els = w.entireContents();
      const limit = Math.min(els.length, 100);
      for (let i = 0; i < limit; i++) {
        const el = els[i];
        let role = "";
        try { role = String(el.role() || ""); } catch(e) { continue; }
        if (role !== "AXStaticText" && role !== "AXTextArea" && role !== "AXButton" && role !== "AXRow") continue;
        let val = "";
        try { val = String(el.title() || el.value() || el.description() || "").trim(); } catch(e) {}
        if (!val) continue;
        let epos = [0, 0], sz = [0, 0];
        try { epos = el.position(); sz = el.size(); } catch(e) {}
        texts.push({role, val: val.slice(0, 500), x: epos[0], y: epos[1], w: sz[0], h: sz[1]});
      }
    } catch(e) {}
    JSON.stringify({running: true, windowCount: wins.length, title, x: pos[0], y: pos[1], width: size[0], height: size[1], texts});
  }
}
'''
        try:
            res = subprocess.run(["osascript", "-l", "JavaScript", "-e", jxa], capture_output=True, text=True, timeout=5)
        except (subprocess.TimeoutExpired, OSError) as exc:
            log.debug("JXA 微信快照兜底超时或不可用：%s", exc)
            return {"running": self._is_wechat_running(), "windowCount": 0, "texts": []}
        if res.returncode != 0 or not res.stdout.strip():
            return {"running": self._is_wechat_running(), "windowCount": 0, "texts": []}
        try:
            return json.loads(res.stdout.strip())
        except ValueError:
            return {"running": self._is_wechat_running(), "windowCount": 0, "texts": []}

    def doctor(self) -> tuple[bool, list[str]]:
        notes: list[str] = []
        ok = True
        prof = detect_wechat_client_profile()
        ver_str = prof.get("wechat_version") or "-"
        notes.append(f"WeChat 版本: {ver_str} -> 适配方案: {prof['engine_label']} ({prof['profile']})")
        if self._ax_trusted():
            notes.append("OK: macOS 辅助功能（Accessibility）权限已授予")
        else:
            ok = False
            notes.append("MISSING: 请在 系统设置 → 隐私与安全性 → 辅助功能 中授权当前终端/ServiceAgent")
        for pkg in prof["required_packages"]:
            if pkg["installed"]:
                notes.append(f"OK: {pkg['pip']} 已安装（{pkg['purpose']}）")
            else:
                notes.append(f"INFO: 建议安装 {pkg['pip']}（{pkg['purpose']}）：pip install {pkg['pip']}")
        for pkg in prof["optional_packages"]:
            if pkg["installed"]:
                notes.append(f"OK: 可选依赖 {pkg['pip']} 已安装")
        st = self.get_status()
        notes.append(f"WeChat 状态: {st.status} (version={st.version or ver_str}, backend={self.backend_name})")
        if st.status == "not_running":
            notes.append("HINT: 请先打开 macOS 官方微信客户端并扫码登录")
        return ok, notes

    def get_status(self) -> WeChatStatus:
        """极速微信状态探活（~40ms，纯 Quartz + Info.plist，零 JXA / 零 OCR / 绝不抛出超时异常）。"""
        info = self._refresh_profile()
        version = str(info.get("version") or "")
        pid = self._wechat_main_pid()
        if not pid:
            return WeChatStatus(status="not_running", version=version)

        # 1) 首选 Quartz 窗口枚举（~40ms，同时识别中文「微信」与英文「WeChat」）
        q_wins = self._find_wechat_windows_quartz(pid)
        if q_wins:
            has_onscreen_main = any(w["onscreen"] and w["width"] >= 460 and w["height"] >= 360 for w in q_wins)
            if has_onscreen_main:
                return WeChatStatus(status="logged_in", version=version)
            has_onscreen_login = any(w["onscreen"] and 0 < w["width"] < 460 for w in q_wins)
            if has_onscreen_login:
                return WeChatStatus(status="waiting_login", version=version)
            # 窗口全部最小化或关闭到菜单栏时：存在带标题的 >= 460px 主窗口（排除无标题 500x500 Qt 辅助面）即仍为已登录
            has_offscreen_main = any(w["name"] and w["width"] >= 460 and w["height"] >= 360 for w in q_wins)
            if has_offscreen_main:
                return WeChatStatus(status="logged_in", version=version)
            return WeChatStatus(status="waiting_login", version=version)

        # 2) 无 Quartz 时的零依赖兜底：仅读 C 层 AXWindows 尺寸（不遍历子节点）
        ax_bounds = self._ax_client.get_main_window_bounds(pid)
        if ax_bounds is not None:
            width = float(ax_bounds.get("width") or 0)
            if 0 < width < 460:
                return WeChatStatus(status="waiting_login", version=version)
            return WeChatStatus(status="logged_in", version=version)

        return WeChatStatus(status="logged_in", version=version)

    def _extract_current_header_and_messages(self, snap: dict[str, Any]) -> tuple[str, list[tuple[str, str, bool]]]:
        texts = snap.get("texts") or []
        win_w = float(snap.get("width") or 900)
        win_h = float(snap.get("height") or 700)
        if not texts:
            return "", []
        min_x = float(snap["x"]) if snap.get("x") is not None else min(float(t.get("x") or 0) for t in texts)
        min_y = float(snap["y"]) if snap.get("y") is not None else min(float(t.get("y") or 0) for t in texts)
        header = ""
        header_rank = (10 ** 9, 10 ** 9)
        msgs: list[tuple[str, str, bool]] = []
        for item in texts:
            val = str(item.get("val") or "").strip()
            if not val:
                continue
            role = str(item.get("role") or "")
            rx = float(item.get("x") or 0) - min_x
            ry = float(item.get("y") or 0) - min_y
            rh = float(item.get("h") or 0)
            # 聊天窗口标题位于右侧 pane 顶部窄栏（限定 rh<=42 与底边 <=58，防止滚出顶部的长消息气泡抢占标题）
            if (
                role != "AXTextArea"
                and rx >= 240
                and 0 <= ry <= 52
                and (rh <= 42 or rh == 0)
                and (ry + rh) <= 58
                and val not in _MACOS_CHROME_IGNORE
            ):
                if not re.fullmatch(r"\d{1,2}:\d{2}|\d+", val):
                    rank = (0 if role == "AXStaticText" else 1, int(ry))
                    if rank < header_rank:
                        header_rank = rank
                        header = val
                continue
            # 消息内容位于右侧 pane 中部；跳过工具栏按钮、底部输入框占位标题及靠右边界的自发气泡
            if role in ("AXButton", "AXTextArea"):
                continue
            if rx >= 245 and 52 <= ry <= (win_h - 125):
                if rx > (win_w * 0.62):
                    continue
                if val in _MACOS_CHROME_IGNORE or re.fullmatch(r"\d{1,2}:\d{2}|昨天.*|星期.*", val):
                    continue
                msgs.append((normalize_chat_title(header), val, False))
        return normalize_chat_title(header), msgs

    def poll_incoming(self) -> list[IncomingMessage]:
        if not self._is_wechat_running():
            return []
        snap = self._window_snapshot_script()
        if not snap.get("running") or int(snap.get("windowCount") or 0) == 0:
            return []
        header, msgs = self._extract_current_header_and_messages(snap)
        if not self._baseline_ready:
            if header:
                self._diff_chat_messages(header, msgs)
            self._baseline_ready = True
            return []
        collected: list[IncomingMessage] = []
        if header and header.lower() not in _SYSTEM_SKIP_CHATS:
            collected.extend(self._diff_chat_messages(header, msgs))
        # 若左侧会话栏存在未读标记，点击并读取
        win_x = float(snap.get("x") or 0)
        win_y = float(snap.get("y") or 0)
        win_h = float(snap.get("height") or 600)
        for item in (snap.get("texts") or []):
            if len(collected) >= MAX_INBOUND_PER_SCAN or self.stop_event.is_set():
                break
            val = str(item.get("val") or "").strip()
            if not re.search(r"(\d+)\s*条(?:新消息|未读)|未读|new message", val, re.I):
                continue
            ix = float(item.get("x") or 0)
            iy = float(item.get("y") or 0)
            rw = float(item.get("w") or 120)
            rh = float(item.get("h") or 40)
            if rw <= 0 or rh <= 0 or (ix - win_x) > 275 or (iy + rh - win_y) < 52:
                continue
            clamped_y = max(win_y + 54.0, min(iy, win_y + win_h - 52.0))
            tx, ty = jittered_point(ix, clamped_y, max(20.0, rw), max(20.0, min(rh, 48.0)))
            self._human_click_xy(tx, ty)
            human_pause(0.22, 0.42, self.stop_event)
            after = self._window_snapshot_script()
            new_header, new_msgs = self._extract_current_header_and_messages(after)
            if new_header and new_header.lower() not in _SYSTEM_SKIP_CHATS:
                collected.extend(self._diff_chat_messages(new_header, new_msgs))
        return collected[:MAX_INBOUND_PER_SCAN]

    def _ocr_header_via_vision(self) -> str:
        """当 macOS 微信 4.x Qt 折叠聊天标题栏 AXStaticText 时，使用系统原生 Apple Vision 对右侧标题栏做轻量 OCR 核验。"""
        try:
            import Quartz  # type: ignore[import-not-found]
            import Vision  # type: ignore[import-not-found]
        except ImportError:
            return ""
        try:
            if hasattr(Quartz, "CGPreflightScreenCaptureAccess") and not Quartz.CGPreflightScreenCaptureAccess():
                return ""
            pid = self._wechat_main_pid()
            q_wins = [w for w in self._find_wechat_windows_quartz(pid) if w["onscreen"] and w["width"] >= 460 and w["height"] >= 360]
            if not q_wins:
                return ""
            target = max(q_wins, key=lambda w: w["width"] * w["height"])
            # 截取右侧纯净会话标题栏区域（x+252 .. x+w-58, y .. y+52，避免切入消息区顶部）
            rect = Quartz.CGRectMake(
                float(target["x"]) + 252.0,
                float(target["y"]),
                max(120.0, float(target["width"]) - 310.0),
                52.0,
            )
            cg_img = Quartz.CGWindowListCreateImage(
                rect,
                Quartz.kCGWindowListOptionIncludingWindow,
                int(target["number"]),
                Quartz.kCGWindowImageBoundsIgnoreFraming,
            )
            if cg_img is None:
                return ""
            req = Vision.VNRecognizeTextRequest.alloc().init()
            req.setRecognitionLanguages_(["zh-Hans", "en-US"])
            # Apple Vision 仅 Accurate 模式支持中文（zh-Hans），Fast 仅支持 6 种拉丁语系
            req.setRecognitionLevel_(Vision.VNRequestTextRecognitionLevelAccurate)
            if hasattr(req, "setUsesLanguageCorrection_"):
                req.setUsesLanguageCorrection_(False)
            # PyObjC 新版对空 dict 会抛 ValueError: key does not exist，须传 None
            handler = Vision.VNImageRequestHandler.alloc().initWithCGImage_options_(cg_img, None)
            ok, _err = handler.performRequests_error_([req], None)
            if not ok:
                return ""
            results = req.results() or []
            lines: list[str] = []
            for obs in results:
                cands = obs.topCandidates_(1)
                if cands:
                    txt = str(cands[0].string() or "").strip()
                    if txt and txt not in _MACOS_CHROME_IGNORE:
                        lines.append(txt)
            return normalize_chat_title(lines[0]) if lines else ""
        except Exception as exc:
            log.debug("macOS Vision 标题 OCR 失败：%s", exc)
            return ""

    def _click_sidebar_chat(self, snap: dict[str, Any], chat_name: str) -> bool:
        """优先像正常人一样在左侧聊天列表直接点击目标会话（兼容微信 3.x 与 4.x Qt AXTitle 拼接格式）。"""
        win_x = float(snap.get("x") or 0)
        win_y = float(snap.get("y") or 0)
        win_h = float(snap.get("height") or 600)
        for item in (snap.get("texts") or []):
            val = str(item.get("val") or "").strip()
            if not val:
                continue
            ix = float(item.get("x") or 0)
            iy = float(item.get("y") or 0)
            rw = float(item.get("w") or 120)
            rh = float(item.get("h") or 36)
            if rw <= 0 or rh <= 0:
                continue
            rel_x = ix - win_x
            rel_y = iy - win_y
            # 位于左侧会话列表区域（微信 4.1.13 会话列表从 ry=52 开始，允许首行部分滚出顶边）
            if rel_x > 275 or (rel_y + rh) < 52 or rel_y > (win_h - 32):
                continue
            if rel_y < 42 and (rel_y + rh) < 62:
                continue
            if sidebar_row_matches(chat_name, val):
                vis_top = max(iy, win_y + 54.0)
                vis_bottom = min(iy + rh, win_y + win_h - 46.0)
                vis_h = max(18.0, vis_bottom - vis_top)
                tx, ty = jittered_point(ix, vis_top, max(24.0, rw), vis_h)
                self._human_click_xy(tx, ty)
                human_pause(0.24, 0.44, self.stop_event)
                return True
        return False

    def _focus_composer(self, snap: dict[str, Any]) -> None:
        """像正常人一样先将鼠标自然移入右下角输入框并点击获焦。"""
        composers = snap.get("composers") or []
        if composers:
            box = max(composers, key=lambda c: float(c.get("y") or 0))
            tx, ty = jittered_point(
                float(box["x"]),
                float(box["y"]),
                max(60.0, float(box.get("w") or 180)),
                max(24.0, float(box.get("h") or 40)),
                sigma_px=5.0,
            )
            self._human_click_xy(tx, ty)
            human_pause(0.14, 0.28, self.stop_event)
            return
        win_x = float(snap.get("x") or 0)
        win_y = float(snap.get("y") or 0)
        win_w = float(snap.get("width") or 0)
        win_h = float(snap.get("height") or 0)
        if win_w >= 460 and win_h >= 360:
            left = win_x + max(270.0, win_w * 0.48)
            width = max(60.0, min(win_w * 0.30, (win_x + win_w - 28.0) - left))
            top = win_y + max(win_h * 0.72, win_h - 108.0)
            height = max(22.0, min(44.0, (win_y + win_h - 24.0) - top))
            tx, ty = jittered_point(left, top, width, height, sigma_px=6.0)
            self._human_click_xy(tx, ty)
            human_pause(0.14, 0.28, self.stop_event)

    def _is_wechat_frontmost_quartz(self, pid: int) -> bool:
        try:
            import Quartz  # type: ignore[import-not-found]
            opts = Quartz.kCGWindowListOptionOnScreenOnly | Quartz.kCGWindowListExcludeDesktopElements
            win_list = Quartz.CGWindowListCopyWindowInfo(opts, Quartz.kCGNullWindowID) or []
            for w in win_list:
                if int(w.get("kCGWindowLayer") or 0) != 0:
                    continue
                b = w.get("kCGWindowBounds") or {}
                if float(b.get("Width") or 0) < 100 or float(b.get("Height") or 0) < 80:
                    continue
                owner = str(w.get("kCGWindowOwnerName") or "")
                return int(w.get("kCGWindowOwnerPID") or 0) == pid or owner in _MACOS_WECHAT_OWNER_NAMES
        except Exception:
            pass
        return False

    def _activate_wechat(self) -> None:
        try:
            self._run_osascript('tell application id "com.tencent.xinWeChat" to activate')
        except Exception:
            self._run_osascript('tell application "WeChat" to activate')
        if sys.platform != "darwin":
            return
        pid = self._wechat_main_pid()
        if not pid:
            return
        # 微信 4.x 在部分 macOS 场景下 osascript activate 无法压过前台窗口，需补强 NSRunningApplication + AXRaise
        try:
            import AppKit  # type: ignore[import-not-found]
            app_obj = AppKit.NSRunningApplication.runningApplicationWithProcessIdentifier_(int(pid))
            if app_obj is not None:
                app_obj.activateWithOptions_(AppKit.NSApplicationActivateIgnoringOtherApps)
        except Exception:
            pass
        self._ax_client.raise_app(pid)
        if not self._is_wechat_frontmost_quartz(pid):
            try:
                subprocess.run(["open", "-a", "/Applications/WeChat.app"], capture_output=True, timeout=3)
            except Exception:
                pass
            time.sleep(0.12)
            self._ax_client.raise_app(pid)

    _SEARCH_ALLOWED_SECTIONS = frozenset({
        "",
        "功能",
        "联系人",
        "群聊",
        "最常使用",
        "最近使用",
        "置顶聊天",
        "contacts",
        "group chats",
        "features",
        "frequently used",
    })
    _SEARCH_BLOCKED_SECTIONS = frozenset({
        "聊天记录",
        "聊天文件",
        "公众号",
        "小程序",
        "视频号",
        "搜一搜",
        "网络查找",
        "chat history",
        "official accounts",
        "mini programs",
        "channels",
    })

    def _click_search_dialog_match(self, chat_name: str) -> bool:
        """在微信 4.x 搜索下拉弹窗（AXDialog）中精准点击联系人/功能条目，避免误点联想词或聊天记录。"""
        if not self._ax_client.available:
            return False
        pid = self._wechat_main_pid()
        if not pid:
            return False
        rows = self._ax_client.find_search_dialog_rows(pid)
        if not rows:
            return False
        section = ""
        for row in rows:
            text = str(row.get("text") or "").strip()
            rh = float(row.get("h") or 0)
            if not text:
                continue
            low = text.lower()
            # 分组标题行（微信 4.1.13 约 32px）
            if rh <= 38.0 and (text in self._SEARCH_ALLOWED_SECTIONS or low in self._SEARCH_ALLOWED_SECTIONS or text in self._SEARCH_BLOCKED_SECTIONS or low in self._SEARCH_BLOCKED_SECTIONS):
                section = low
                continue
            if section in self._SEARCH_BLOCKED_SECTIONS:
                continue
            # 跳过顶部搜索建议词条（rh≈34）与聊天记录命中项（rh≈68）
            if not (46.0 <= rh <= 66.0):
                continue
            if chat_title_matches(chat_name, text) or sidebar_row_matches(chat_name, text):
                tx, ty = jittered_point(float(row["x"]), float(row["y"]), max(40.0, float(row["w"])), rh)
                self._human_click_xy(tx, ty)
                human_pause(0.26, 0.45, self.stop_event)
                return True
        return False

    def _activate_and_open_chat(self, chat_name: str) -> dict[str, Any]:
        self._activate_wechat()
        human_pause(0.18, 0.34, self.stop_event)
        snap = self._window_snapshot_script()
        cur_header, _ = self._extract_current_header_and_messages(snap)
        if not cur_header:
            cur_header = self._ocr_header_via_vision()
        if chat_title_matches(chat_name, cur_header):
            return snap
        # 1) 优先在左侧会话栏自然点击目标聊天
        if self._click_sidebar_chat(snap, chat_name):
            after_click = self._window_snapshot_script()
            verified, _ = self._extract_current_header_and_messages(after_click)
            if not verified:
                verified = self._ocr_header_via_vision()
            if verified and chat_title_matches(chat_name, verified):
                return after_click
        # 2) 左侧未找到时再使用搜索框查找（先按一次 Escape 清理可能残留的搜索弹窗）
        self._press_keycode(53)  # Escape
        human_pause(0.08, 0.16, self.stop_event)
        self._keystroke_cmd("f")
        human_pause(0.18, 0.32, self.stop_event)
        self._pbcopy(chat_name)
        human_pause(0.08, 0.16, self.stop_event)
        self._keystroke_cmd("a")
        human_pause(0.05, 0.12, self.stop_event)
        self._keystroke_cmd("v")
        human_pause(0.45, 0.68, self.stop_event)
        # 优先在微信 4.x 搜索弹窗中按分组精准点击目标行；无弹窗（如 3.x）时退回显式清零修饰键的回车
        if not self._click_search_dialog_match(chat_name):
            self._press_keycode(36)  # Return
            human_pause(0.28, 0.48, self.stop_event)
        after = self._window_snapshot_script()
        verified, _ = self._extract_current_header_and_messages(after)
        if not verified:
            verified = self._ocr_header_via_vision()
        if not verified:
            if not self.allow_unverified_header:
                self._press_keycode(53)  # Escape
                raise RuntimeError(
                    "无法读取当前微信会话标题以核验发送目标（已中止以防发错人）："
                    "请在 macOS「系统设置 → 隐私与安全性」同时开启 ServiceAgent 的「辅助功能」与「屏幕录制」权限"
                )
            return after
        if not chat_title_matches(chat_name, verified):
            self._press_keycode(53)  # Escape
            raise RuntimeError(f"发送前会话校验失败：期望「{chat_name}」，实际窗口为「{verified}」")
        return after

    def send_text(self, chat_name: str, text: str) -> None:
        if not self._is_wechat_running():
            raise RuntimeError("macOS 官方微信未运行")
        saved_clip = self._pbpaste()
        try:
            snap = self._activate_and_open_chat(chat_name)
            self._focus_composer(snap)
            self._pbcopy(text)
            human_pause(0.12, 0.24, self.stop_event)
            self._keystroke_cmd("v")
            human_pause(0.20, 0.40, self.stop_event)
            self._press_keycode(36)  # Return
            human_pause(0.16, 0.30, self.stop_event)
        finally:
            if saved_clip is not None:
                try:
                    self._pbcopy(saved_clip)
                except Exception:
                    pass

    def send_file(self, chat_name: str, filename: str, data: bytes, caption: str = "") -> None:
        if not self._is_wechat_running():
            raise RuntimeError("macOS 官方微信未运行")
        saved_clip = self._pbpaste()
        tmp_dir = Path(tempfile.mkdtemp(prefix="pca-wx-"))
        tmp_file = tmp_dir / sanitize_filename(filename)
        try:
            tmp_file.write_bytes(data)
            snap = self._activate_and_open_chat(chat_name)
            self._focus_composer(snap)
            escaped = str(tmp_file.resolve()).replace("\\", "\\\\").replace('"', '\\"')
            self._run_osascript(f'set the clipboard to (POSIX file "{escaped}")')
            human_pause(0.18, 0.34, self.stop_event)
            self._keystroke_cmd("v")
            human_pause(0.30, 0.50, self.stop_event)
            self._press_keycode(36)  # Return
            human_pause(0.35, 0.65, self.stop_event)
            if caption.strip():
                self._focus_composer(snap)
                self._pbcopy(caption.strip())
                human_pause(0.12, 0.24, self.stop_event)
                self._keystroke_cmd("v")
                human_pause(0.18, 0.34, self.stop_event)
                self._press_keycode(36)
                human_pause(0.15, 0.28, self.stop_event)
        finally:
            if saved_clip is not None:
                try:
                    self._pbcopy(saved_clip)
                except Exception:
                    pass
            shutil.rmtree(tmp_dir, ignore_errors=True)


# ---- Linux 纯 AT-SPI2 + xdotool 后端（零 GDB / 零 ptrace） ----


class LinuxWeChatGUI(BaseWeChatGUI):
    """Linux 桌面原生微信（纯 AT-SPI2 无障碍 + xdotool/xclip，严格零 GDB / 零 ptrace）。"""

    backend_name = "linux-atspi"

    def _find_wechat_app(self) -> Any | None:
        import pyatspi  # type: ignore[import-not-found]
        desktop = pyatspi.Registry.getDesktop(0)
        for app in desktop:
            if app and str(getattr(app, "name", "") or "").lower() == "wechat":
                return app
        return None

    def _walk_atspi(self, node: Any, max_depth: int = 8, _depth: int = 0):
        if node is None or _depth > max_depth:
            return
        yield node
        try:
            count = min(node.childCount, 120)
        except Exception:
            return
        for i in range(count):
            try:
                child = node[i]
            except Exception:
                continue
            yield from self._walk_atspi(child, max_depth, _depth + 1)

    def _xclip_get(self) -> str | None:
        try:
            res = subprocess.run(["xclip", "-selection", "clipboard", "-o"], capture_output=True, timeout=3)
            return res.stdout.decode("utf-8", errors="replace") if res.returncode == 0 else None
        except Exception:
            return None

    def _xclip_set(self, text: str) -> None:
        subprocess.run(["xclip", "-selection", "clipboard", "-i"], input=text.encode("utf-8"), check=True, timeout=3)

    def _xdotool(self, *args: str) -> None:
        subprocess.run(["xdotool", *args], check=True, timeout=5)

    def doctor(self) -> tuple[bool, list[str]]:
        notes: list[str] = []
        ok = True
        try:
            import pyatspi  # type: ignore[import-not-found]
            _ = pyatspi
            notes.append("OK: pyatspi 已安装")
        except ImportError:
            ok = False
            notes.append("MISSING: 请安装 python3-pyatspi（apt install python3-pyatspi）")
        for tool in ("xdotool", "xclip"):
            if shutil.which(tool):
                notes.append(f"OK: {tool} 已安装")
            else:
                ok = False
                notes.append(f"MISSING: 请安装 {tool}")
        if not os.environ.get("DISPLAY"):
            notes.append("WARN: 未检测到 DISPLAY 环境变量（纯无头服务器无本地微信桌面）")
        else:
            st = self.get_status()
            notes.append(f"WeChat 状态: {st.status}")
        return ok, notes

    def get_status(self) -> WeChatStatus:
        try:
            app = self._find_wechat_app()
            if app is None:
                return WeChatStatus(status="not_running")
            for node in self._walk_atspi(app, max_depth=5):
                name = str(getattr(node, "name", "") or "")
                if any(k in name for k in ("扫码登录", "登录", "切换账号")) and node.getRoleName() in ("push button", "label"):
                    if name in ("扫码登录", "切换账号"):
                        return WeChatStatus(status="waiting_login")
                if name in ("会话", "Chats", "消息", "Messages"):
                    return WeChatStatus(status="logged_in")
            return WeChatStatus(status="logged_in")
        except Exception:
            return WeChatStatus(status="not_running")

    def poll_incoming(self) -> list[IncomingMessage]:
        try:
            app = self._find_wechat_app()
        except Exception:
            return []
        if app is None:
            return []
        cur_title = ""
        msgs: list[tuple[str, str, bool]] = []
        for node in self._walk_atspi(app, max_depth=8):
            role = node.getRoleName()
            name = str(getattr(node, "name", "") or "").strip()
            if not name:
                continue
            if role == "list" and name in ("消息", "Messages"):
                for i in range(max(0, node.childCount - 20), node.childCount):
                    try:
                        txt = str(node[i].name or "").strip()
                    except Exception:
                        continue
                    if txt:
                        msgs.append((cur_title or "微信联系人", txt, False))
            elif not cur_title and role == "label" and name not in ("微信", "搜索", "会话", "Chats"):
                cur_title = normalize_chat_title(name)
        if not self._baseline_ready:
            if cur_title:
                self._diff_chat_messages(cur_title, msgs)
            self._baseline_ready = True
            return []
        if cur_title and cur_title.lower() not in _SYSTEM_SKIP_CHATS:
            return self._diff_chat_messages(cur_title, msgs)
        return []

    def send_text(self, chat_name: str, text: str) -> None:
        if self.get_status().status != "logged_in":
            raise RuntimeError("Linux 桌面官方微信未登录")
        saved = self._xclip_get()
        try:
            self._xdotool("search", "--name", "WeChat", "windowactivate", "--sync")
            human_pause(0.16, 0.30, self.stop_event)
            self._xdotool("key", "ctrl+f")
            human_pause(0.16, 0.30, self.stop_event)
            self._xclip_set(chat_name)
            self._xdotool("key", "ctrl+a", "ctrl+v")
            human_pause(0.35, 0.55, self.stop_event)
            self._xdotool("key", "Return")
            human_pause(0.24, 0.42, self.stop_event)
            self._xclip_set(text)
            human_pause(0.10, 0.20, self.stop_event)
            self._xdotool("key", "ctrl+v")
            human_pause(0.14, 0.28, self.stop_event)
            self._xdotool("key", "Return")
        finally:
            if saved is not None:
                try:
                    self._xclip_set(saved)
                except Exception:
                    pass

    def send_file(self, chat_name: str, filename: str, data: bytes, caption: str = "") -> None:
        if self.get_status().status != "logged_in":
            raise RuntimeError("Linux 桌面官方微信未登录")
        tmp_dir = Path(tempfile.mkdtemp(prefix="pca-wx-"))
        tmp_file = tmp_dir / sanitize_filename(filename)
        try:
            tmp_file.write_bytes(data)
            self._xdotool("search", "--name", "WeChat", "windowactivate", "--sync")
            human_pause(0.16, 0.30, self.stop_event)
            self._xdotool("key", "ctrl+f")
            human_pause(0.16, 0.30, self.stop_event)
            self._xclip_set(chat_name)
            self._xdotool("key", "ctrl+a", "ctrl+v")
            human_pause(0.35, 0.55, self.stop_event)
            self._xdotool("key", "Return")
            human_pause(0.24, 0.42, self.stop_event)
            uri = f"file://{urllib.parse.quote(str(tmp_file.resolve()))}\n"
            subprocess.run(
                ["xclip", "-selection", "clipboard", "-t", "text/uri-list", "-i"],
                input=uri.encode("utf-8"),
                check=True,
                timeout=3,
            )
            human_pause(0.16, 0.30, self.stop_event)
            self._xdotool("key", "ctrl+v")
            human_pause(0.25, 0.45, self.stop_event)
            self._xdotool("key", "Return")
            human_pause(0.30, 0.55, self.stop_event)
            if caption.strip():
                self._xclip_set(caption.strip())
                self._xdotool("key", "ctrl+v")
                human_pause(0.14, 0.28, self.stop_event)
                self._xdotool("key", "Return")
        finally:
            shutil.rmtree(tmp_dir, ignore_errors=True)


def create_gui_backend(kind: str, *, stop_event: threading.Event) -> BaseWeChatGUI:
    choice = (kind or "auto").strip().lower()
    if choice == "auto":
        if sys.platform == "win32":
            choice = "windows"
        elif sys.platform == "darwin":
            choice = "macos"
        else:
            choice = "linux"
    if choice == "windows":
        return WindowsWeChatGUI(stop_event=stop_event)
    if choice == "macos":
        return MacOSWeChatGUI(stop_event=stop_event)
    if choice == "linux":
        return LinuxWeChatGUI(stop_event=stop_event)
    if choice == "mock":
        return MockWeChatGUI(stop_event=stop_event)
    raise ValueError(f"不支持的 GUI 后端：{choice}")


# ---- 极简传输桥（零业务逻辑：只做长轮询收发 + 服务端状态同步） ----


class BridgeHTTPError(RuntimeError):
    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.message = message


def _is_loopback_server(url: str) -> bool:
    try:
        host = (urllib.parse.urlsplit(url).hostname or "").strip().lower().strip("[]")
        return host in ("127.0.0.1", "localhost", "::1")
    except ValueError:
        return False


class HomeWeChatBridge:
    """将本机官方微信 GUI 桥接到远程 ServiceAgent（只做收发，策略全由服务端控制）。"""

    def __init__(
        self,
        *,
        server_url: str,
        account_id: str,
        token: str,
        backend: BaseWeChatGUI,
        bridge_id: str = "",
        host_name: str = "",
        poll_timeout_sec: float = 25.0,
        inbound_interval_sec: float = 1.8,
        stop_event: threading.Event | None = None,
        local_token: str = "",
        emit_status_json: bool = False,
    ) -> None:
        self.server_url = server_url.strip().rstrip("/")
        self.account_id = account_id.strip()
        self.token = token.strip()
        self.local_token = local_token.strip()
        self.emit_status_json = bool(emit_status_json)
        self.backend = backend
        self.bridge_id = load_or_create_bridge_id(bridge_id)
        self.host_name = (host_name or socket.gethostname()).strip()[:80] or self.bridge_id
        self.poll_timeout_sec = max(0.5, min(25.0, float(poll_timeout_sec)))
        self.inbound_interval_sec = max(0.2, float(inbound_interval_sec))
        self.stop_event = stop_event or backend.stop_event
        self._gui_lock = threading.Lock()
        self._status_emit_lock = threading.Lock()
        self._last_emitted: dict[str, Any] | None = None
        self._paused_until = 0.0
        self._completed_cmds: collections.OrderedDict[str, tuple[bool, str | None]] = collections.OrderedDict()
        self._threads: list[threading.Thread] = []
        self._opener = (
            urllib.request.build_opener(urllib.request.ProxyHandler({}))
            if _is_loopback_server(self.server_url)
            else urllib.request.build_opener()
        )

    def _emit_bridge_state(
        self,
        *,
        connected: bool,
        status: WeChatStatus | None = None,
        error: str | None = None,
        force: bool = False,
    ) -> None:
        if not self.emit_status_json:
            return
        payload = {
            "event": "bridge_state",
            "account_id": self.account_id,
            "bridge_id": self.bridge_id,
            "host": self.host_name,
            "platform": f"{platform.system().lower()}-{platform.machine().lower()}",
            "gui_backend": self.backend.backend_name,
            "connected": bool(connected),
            "wechat_status": status.status if status is not None else "unknown",
            "wechat_account": status.account if status is not None else "",
            "wechat_version": status.version if status is not None else "",
            "error": error,
        }
        with self._status_emit_lock:
            if not force and payload == self._last_emitted:
                return
            self._last_emitted = payload
            try:
                sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
                sys.stdout.flush()
            except OSError:
                pass

    def _base_payload(self, status: WeChatStatus) -> dict[str, Any]:
        return {
            "bridge_id": self.bridge_id,
            "host": self.host_name,
            "platform": f"{platform.system().lower()}-{platform.machine().lower()}",
            "gui_backend": self.backend.backend_name,
            "bridge_version": BRIDGE_VERSION,
            "wechat_status": status.status,
            "wechat_account": status.account,
            "wechat_version": status.version,
        }

    def _request_headers(self) -> dict[str, str]:
        headers = {
            "Content-Type": "application/json",
            "X-PCA-Bridge-Token": self.token,
            "User-Agent": f"pca-wechat-bridge/{BRIDGE_VERSION}",
        }
        if self.local_token:
            # 经桌面端本地回环宿主代理（/api/peers/<dev> 或本机托管模式）时携带 X-PCA-Local，
            # 不带 Authorization，避免触发宿主本地代理的访客令牌校验分支。
            headers["X-PCA-Local"] = self.local_token
        else:
            headers["Authorization"] = f"Bearer {self.token}"
        return headers

    def _post(self, action: str, body: dict[str, Any], *, timeout: float) -> dict[str, Any]:
        encoded_account = urllib.parse.quote(self.account_id, safe="")
        url = f"{self.server_url}/api/channels/{encoded_account}/bridge/{action}"
        raw = json.dumps(body, ensure_ascii=False).encode("utf-8")
        req = urllib.request.Request(
            url,
            data=raw,
            method="POST",
            headers=self._request_headers(),
        )
        try:
            with self._opener.open(req, timeout=timeout) as resp:
                text = resp.read().decode("utf-8", errors="replace")
                return json.loads(text) if text.strip() else {}
        except urllib.error.HTTPError as exc:
            err_body = ""
            try:
                err_body = exc.read().decode("utf-8", errors="replace")
                parsed = json.loads(err_body)
                if isinstance(parsed, dict) and (parsed.get("error") or parsed.get("detail")):
                    err_body = str(parsed.get("error") or parsed.get("detail"))
            except Exception:
                pass
            raise BridgeHTTPError(exc.code, err_body or f"HTTP {exc.code}") from exc

    def _record_cmd_result(self, cmd_id: str, ok: bool, error: str | None) -> None:
        self._completed_cmds[cmd_id] = (ok, error)
        self._completed_cmds.move_to_end(cmd_id)
        while len(self._completed_cmds) > MAX_COMPLETED_CMD_CACHE:
            self._completed_cmds.popitem(last=False)

    def execute_command(self, cmd: dict[str, Any]) -> tuple[bool, str | None]:
        cmd_id = str(cmd.get("cmd_id") or "").strip()
        if cmd_id and cmd_id in self._completed_cmds:
            return self._completed_cmds[cmd_id]
        kind = str(cmd.get("kind") or "").strip()
        chat_name = str(cmd.get("chat_name") or "").strip()
        if not chat_name:
            return False, "缺少目标聊天名称（chat_name）"
        try:
            with self._gui_lock:
                if kind == "send_text":
                    text = str(cmd.get("text") or "")
                    if not text.strip():
                        return False, "消息文本为空"
                    self.backend.send_text(chat_name, text)
                elif kind == "send_file":
                    filename = str(cmd.get("filename") or "attachment.bin")
                    b64 = str(cmd.get("data_base64") or cmd.get("data_b64") or "")
                    caption = str(cmd.get("caption") or "")
                    data = base64.b64decode(b64.encode("ascii")) if b64 else b""
                    if not data:
                        return False, "文件内容为空"
                    self.backend.send_file(chat_name, filename, data, caption=caption)
                else:
                    return False, f"不支持的发送指令类型：{kind}"
            if cmd_id:
                self._record_cmd_result(cmd_id, True, None)
            return True, None
        except Exception as exc:
            err = str(exc) or type(exc).__name__
            if cmd_id:
                self._record_cmd_result(cmd_id, False, err)
            return False, err

    def poll_once(self) -> bool:
        """执行一轮长轮询与指令回执；返回 True 表示通讯正常，False 表示需退避。"""
        with self._gui_lock:
            status = self.backend.get_status()
        payload = {**self._base_payload(status), "timeout_sec": self.poll_timeout_sec}
        resp = self._post("poll", payload, timeout=self.poll_timeout_sec + 12.0)
        self._emit_bridge_state(connected=True, status=status, error=None)
        self.backend.set_policy(resp.get("policy"))
        commands = resp.get("commands") or []
        for cmd in commands:
            if not isinstance(cmd, dict):
                continue
            cmd_id = str(cmd.get("cmd_id") or "").strip()
            ok, err = self.execute_command(cmd)
            with self._gui_lock:
                after_status = self.backend.get_status()
            self._emit_bridge_state(connected=True, status=after_status, error=None)
            res_payload = {
                **self._base_payload(after_status),
                "cmd_id": cmd_id,
                "ok": ok,
                **({"error": err} if err else {}),
            }
            try:
                self._post("result", res_payload, timeout=15.0)
            except Exception as exc:
                log.warning("回传发送回执失败（cmd_id=%s）：%s", cmd_id, exc)
        return True

    def scan_inbound_once(self) -> int:
        """扫描一次本机微信新消息并上报服务端；返回上报条数。"""
        if time.monotonic() < self._paused_until:
            return 0
        with self._gui_lock:
            status = self.backend.get_status()
            if status.status != "logged_in":
                return 0
            msgs = self.backend.poll_incoming()
        if not msgs:
            return 0
        payload = {
            **self._base_payload(status),
            "messages": [m.to_payload() for m in msgs[:MAX_INBOUND_PER_SCAN]],
        }
        self._post("inbound", payload, timeout=15.0)
        return len(msgs)

    def _poll_loop(self) -> None:
        backoff = 1.0
        while not self.stop_event.is_set():
            try:
                self.poll_once()
                backoff = 1.0
            except BridgeHTTPError as exc:
                if exc.status == 409:
                    # 服务端暂停/停用该渠道时安静休眠，不触碰微信界面
                    self._paused_until = time.monotonic() + 6.0
                    self._emit_bridge_state(connected=False, error=exc.message or "微信账号已停用")
                    log.info("服务端已暂停该微信账号（409），桥接器进入静默待机：%s", exc.message)
                    self.stop_event.wait(5.0)
                elif exc.status in (401, 403):
                    self._paused_until = time.monotonic() + 12.0
                    self._emit_bridge_state(connected=False, error=exc.message or f"鉴权或设备绑定被拒绝（HTTP {exc.status}）")
                    log.error("鉴权或设备绑定被拒绝（HTTP %s）：%s", exc.status, exc.message)
                    self.stop_event.wait(10.0)
                else:
                    self._emit_bridge_state(connected=False, error=exc.message or f"服务端返回 HTTP {exc.status}")
                    log.warning("服务端返回异常（HTTP %s）：%s", exc.status, exc.message)
                    self.stop_event.wait(backoff)
                    backoff = min(15.0, backoff * 2.0)
            except Exception as exc:
                if not self.stop_event.is_set():
                    self._emit_bridge_state(connected=False, error=f"正在重连服务端：{exc}")
                    log.warning("连接服务端失败，%.1fs 后重试：%s", backoff, exc)
                    self.stop_event.wait(backoff)
                    backoff = min(15.0, backoff * 2.0)

    def _inbound_loop(self) -> None:
        while not self.stop_event.is_set():
            try:
                count = self.scan_inbound_once()
                if count > 0:
                    log.info("已转发 %d 条微信入站消息至服务端", count)
            except BridgeHTTPError as exc:
                if exc.status == 409:
                    self._paused_until = time.monotonic() + 6.0
                elif exc.status in (401, 403):
                    self._paused_until = time.monotonic() + 12.0
                    log.error("入站上报被拒绝（HTTP %s）：%s", exc.status, exc.message)
                else:
                    log.warning("入站上报异常（HTTP %s）：%s", exc.status, exc.message)
            except Exception as exc:
                if not self.stop_event.is_set():
                    log.debug("本机微信入站扫描异常：%s", exc)
            # 在扫描间隔中加入 ±25% 随机扰动，避免机械固定周期
            jitter = self.inbound_interval_sec * random.uniform(0.75, 1.25)
            self.stop_event.wait(max(0.15, jitter))

    def start(self) -> None:
        self.stop_event.clear()
        t_poll = threading.Thread(target=self._poll_loop, name="wechat-bridge-poll", daemon=True)
        t_in = threading.Thread(target=self._inbound_loop, name="wechat-bridge-inbound", daemon=True)
        self._threads = [t_poll, t_in]
        t_poll.start()
        t_in.start()

    def stop(self, timeout: float = 3.0) -> None:
        self.stop_event.set()
        for t in self._threads:
            if t.is_alive() and t is not threading.current_thread():
                t.join(timeout=timeout)
        self._threads.clear()

    def run_forever(self) -> None:
        log.info(
            "微信本机纯 GUI 桥接器启动：server=%s account=%s bridge_id=%s host=%s backend=%s",
            self.server_url,
            self.account_id,
            self.bridge_id,
            self.host_name,
            self.backend.backend_name,
        )
        self.start()
        try:
            while not self.stop_event.is_set():
                self.stop_event.wait(0.5)
        finally:
            self.stop(timeout=0.8)


def _load_saved_config(path: Path = BRIDGE_CONFIG_FILE) -> dict[str, str]:
    try:
        if path.is_file():
            raw = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                return {str(k): str(v) for k, v in raw.items() if isinstance(v, str) and v.strip()}
    except (OSError, ValueError):
        pass
    return {}


def _save_bridge_config(server: str, account: str, token: str, host: str = "", path: Path = BRIDGE_CONFIG_FILE) -> None:
    data = {"server": server, "account": account, "token": token}
    if host:
        data["host"] = host
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    try:
        os.chmod(tmp, 0o600)
    except OSError:
        pass
    os.replace(tmp, path)


def _resolve_token(args: argparse.Namespace, saved: dict[str, str] | None = None) -> str:
    if args.token:
        return str(args.token).strip()
    if args.token_file:
        return Path(args.token_file).read_text(encoding="utf-8").strip()
    env_tok = str(os.environ.get("PCA_BRIDGE_TOKEN") or "").strip()
    if env_tok:
        return env_tok
    return str((saved or {}).get("token") or "").strip()


def build_arg_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="ServiceAgent 本机原生微信纯 GUI 桥接器（极简收发层）")
    p.add_argument("--server", default=os.environ.get("PCA_BRIDGE_SERVER", ""), help="ServiceAgent 服务端地址，如 http://100.66.156.60:8787")
    p.add_argument("--account", default=os.environ.get("PCA_BRIDGE_ACCOUNT", ""), help="微信渠道账号 ID，如 wechat-a1b2c3d4")
    p.add_argument("--token", default="", help="桥接令牌（推荐优先使用 PCA_BRIDGE_TOKEN 环境变量或 --token-file）")
    p.add_argument("--token-file", default="", help="包含桥接令牌的文件路径")
    p.add_argument("--bridge-id", default=os.environ.get("PCA_BRIDGE_ID", ""), help="设备唯一标识（留空自动生成并缓存到 ~/.pca-wechat-bridge-id）")
    p.add_argument("--host", default=os.environ.get("PCA_BRIDGE_HOST", ""), help="控制台显示的设备名称（默认取主机名）")
    p.add_argument("--backend", default="auto", choices=("auto", "windows", "macos", "linux", "mock"), help="GUI 后端实现")
    p.add_argument("--poll-timeout", type=float, default=25.0, help="长轮询超时秒数（默认 25s）")
    p.add_argument("--poll-interval", type=float, default=1.8, help="本机入站扫描基础间隔秒数（默认 1.8s，自动附加随机抖动）")
    p.add_argument("--save", action="store_true", help="将连接配置安全保存到 ~/.pca-wechat-bridge.json（权限 0600），下次直接运行无需再填参数")
    p.add_argument("--detect-json", action="store_true", help="检测本机官方微信版本、适配引擎与按版本所需依赖，输出 JSON 后退出")
    p.add_argument("--ensure-deps", action="store_true", help="按检测到的本机微信版本自动安装当前版本缺失的 Python 依赖后退出")
    p.add_argument("--doctor", action="store_true", help="检查本机无障碍权限、原生微信状态与网络连通性")
    p.add_argument("--status-json", action="store_true", help="将结构化连接与微信状态以单行 JSON 输出至 stdout（供桌面端宿主订阅）")
    p.add_argument("--watch-stdin", action="store_true", help="监听 stdin 控制指令或 EOF 优雅退出（供桌面端宿主托管防孤儿进程）")
    p.add_argument("--verbose", action="store_true", help="输出详细调试日志")
    return p


def _start_stdin_watcher(stop_event: threading.Event) -> None:
    def _watch() -> None:
        try:
            for raw in sys.stdin:
                line = raw.strip()
                if not line:
                    continue
                try:
                    msg = json.loads(line)
                    if isinstance(msg, dict) and msg.get("cmd") == "stop":
                        stop_event.set()
                        return
                except ValueError:
                    if line.lower() == "stop":
                        stop_event.set()
                        return
        except OSError:
            pass
        finally:
            stop_event.set()

    threading.Thread(target=_watch, name="wechat-bridge-stdin", daemon=True).start()


def main(argv: list[str] | None = None) -> int:
    for _stream in (sys.stdout, sys.stderr):
        if hasattr(_stream, "reconfigure"):
            try:
                _stream.reconfigure(encoding="utf-8", errors="replace")
            except Exception:
                pass
    args = build_arg_parser().parse_args(argv)
    if args.detect_json:
        print(json.dumps(detect_wechat_client_profile(), ensure_ascii=False, indent=2))
        return 0
    if args.ensure_deps:
        ok, notes, _prof = ensure_profile_dependencies()
        for line in notes:
            print(line)
        return 0 if ok else 1

    logging.basicConfig(
        level=logging.DEBUG if args.verbose else logging.INFO,
        format="%(asctime)s [%(levelname)s] %(message)s",
        stream=sys.stderr if args.status_json else None,
    )
    stop_event = threading.Event()
    backend = create_gui_backend(args.backend, stop_event=stop_event)

    saved = _load_saved_config()
    server = args.server.strip() or saved.get("server", "")
    account = args.account.strip() or saved.get("account", "")
    host = args.host.strip() or saved.get("host", "")
    local_token = str(os.environ.get("PCA_LOCAL_TOKEN") or "").strip()

    if args.doctor:
        prof = detect_wechat_client_profile()
        print(f"Platform : {platform.system()} {platform.release()} ({platform.machine()})")
        print(f"Python   : {sys.version.split()[0]}")
        print(f"BridgeID : {load_or_create_bridge_id(args.bridge_id)}")
        print(f"WeChat   : {prof.get('wechat_version') or '-'} ({prof['engine_label']})")
        print(f"Profile  : {prof['profile']}")
        print(f"Backend  : {backend.backend_name}")
        ok, notes = backend.doctor()
        for line in notes:
            print(f"  - {line}")
        if server:
            probe_url = server.rstrip("/") + "/api/health"
            try:
                opener = (
                    urllib.request.build_opener(urllib.request.ProxyHandler({}))
                    if _is_loopback_server(probe_url)
                    else urllib.request.build_opener()
                )
                req = urllib.request.Request(
                    probe_url,
                    headers={"X-PCA-Local": local_token} if local_token else {},
                )
                with opener.open(req, timeout=5) as resp:
                    print(f"  - OK: 服务端可达 ({probe_url} -> HTTP {resp.status})")
            except Exception as exc:
                ok = False
                print(f"  - FAIL: 无法连接服务端 {probe_url}: {exc}")
        return 0 if ok else 1

    token = _resolve_token(args, saved)
    if not server:
        log.error("缺少 --server（或环境变量 PCA_BRIDGE_SERVER）")
        return 2
    if not account:
        log.error("缺少 --account（或环境变量 PCA_BRIDGE_ACCOUNT）")
        return 2
    if not token:
        log.error("缺少桥接令牌：请通过 PCA_BRIDGE_TOKEN 环境变量、--token-file 或 --token 传入")
        return 2
    if args.save:
        _save_bridge_config(server, account, token, host=host)
        log.info("已保存桥接配置至 %s（下次直接运行 python3 scripts/wechat_gui_bridge.py 即可）", BRIDGE_CONFIG_FILE)

    def _on_signal(_signum: int, _frame: Any) -> None:
        log.info("收到退出信号，正在停止桥接器…")
        stop_event.set()

    signal.signal(signal.SIGINT, _on_signal)
    if hasattr(signal, "SIGTERM"):
        signal.signal(signal.SIGTERM, _on_signal)

    if args.watch_stdin:
        _start_stdin_watcher(stop_event)

    bridge = HomeWeChatBridge(
        server_url=server,
        account_id=account,
        token=token,
        backend=backend,
        bridge_id=args.bridge_id,
        host_name=host,
        poll_timeout_sec=args.poll_timeout,
        inbound_interval_sec=args.poll_interval,
        stop_event=stop_event,
        local_token=local_token,
        emit_status_json=args.status_json,
    )
    try:
        initial_status = backend.get_status()
    except Exception as exc:
        log.warning("启动探测本机微信状态异常（将自动重试）：%s", exc)
        initial_status = WeChatStatus(status="unknown")
    bridge._emit_bridge_state(connected=False, status=initial_status, error=None, force=True)
    bridge.run_forever()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
