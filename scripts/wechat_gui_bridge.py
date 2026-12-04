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
import dataclasses
import hashlib
import json
import logging
import math
import os
import platform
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
BRIDGE_VERSION = "1.0.0"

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
    """Windows 原生官方微信（支持 4.x Qt `mmui::MainWindow` 与 3.9.x `WeChatMainWndForPC`）。"""

    backend_name = "windows-uia"
    MAIN_CLASSES = ("mmui::MainWindow", "WeChatMainWndForPC")
    LOGIN_CLASSES = ("mmui::LoginWindow", "WeChatLoginWndForPC")

    def __init__(self, *, stop_event: threading.Event | None = None) -> None:
        super().__init__(stop_event=stop_event)
        self._uia_enabled = False
        self._self_name = ""

    def _enable_screen_reader_flag(self) -> None:
        if self._uia_enabled or sys.platform != "win32":
            return
        try:
            import ctypes
            # 官方 Windows 无障碍标志（SPI_SETSCREENREADER=0x0047, SPIF_SENDCHANGE=0x0002）
            # 唤醒微信 4.x Qt 原生 UIA 树，不修改任何进程内存或二进制
            ctypes.windll.user32.SystemParametersInfoW(0x0047, 1, None, 0x0002)
            self._uia_enabled = True
        except Exception as exc:
            log.debug("SPI_SETSCREENREADER 设置失败：%s", exc)

    def _import_uia(self) -> Any:
        import uiautomation as auto  # type: ignore[import-not-found]
        return auto

    def _find_window(self, classes: tuple[str, ...]) -> Any | None:
        auto = self._import_uia()
        for cls_name in classes:
            win = auto.WindowControl(searchDepth=1, ClassName=cls_name)
            if win.Exists(0.3, 0.05):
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
        try:
            self._import_uia()
            notes.append("OK: uiautomation 已安装")
        except ImportError:
            ok = False
            notes.append("MISSING: 请安装 uiautomation（pip install uiautomation pywin32）")
            return ok, notes
        self._enable_screen_reader_flag()
        st = self.get_status()
        notes.append(f"WeChat 状态: {st.status} (account={st.account or '-'})")
        if st.status == "not_running":
            notes.append("HINT: 请先打开 Windows 官方微信客户端并登录")
        return ok, notes

    def get_status(self) -> WeChatStatus:
        try:
            self._enable_screen_reader_flag()
            main = self._find_window(self.MAIN_CLASSES)
            if main is not None:
                acct = self._detect_self_name(main)
                return WeChatStatus(status="logged_in", account=acct)
            login_win = self._find_window(self.LOGIN_CLASSES)
            if login_win is not None:
                return WeChatStatus(status="waiting_login")
            return WeChatStatus(status="not_running")
        except Exception as exc:
            log.debug("Windows 探测微信状态失败：%s", exc)
            return WeChatStatus(status="unknown")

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
            cleaned = normalize_chat_title(re.sub(r"\d+\s*条新消息.*|未读.*", "", raw).strip())
            if chat_title_matches(chat_name, cleaned) or chat_title_matches(chat_name, raw.splitlines()[0]):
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


class MacOSWeChatGUI(BaseWeChatGUI):
    """macOS 原生官方微信（Accessibility AXUIElement + Quartz CGEvent + 可选 Apple Vision OCR 标题核验）。"""

    backend_name = "macos-ax"

    def __init__(self, *, stop_event: threading.Event | None = None, allow_unverified_header: bool = False) -> None:
        super().__init__(stop_event=stop_event)
        self.allow_unverified_header = allow_unverified_header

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

    def _is_wechat_running(self) -> bool:
        res = subprocess.run(["pgrep", "-x", "WeChat"], capture_output=True)
        return res.returncode == 0

    def _ax_trusted(self) -> bool:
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
            ev_down = Quartz.CGEventCreateKeyboardEvent(None, code, True)
            Quartz.CGEventSetFlags(ev_down, Quartz.kCGEventFlagMaskCommand)
            ev_up = Quartz.CGEventCreateKeyboardEvent(None, code, False)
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
            ev_down = Quartz.CGEventCreateKeyboardEvent(None, keycode, True)
            ev_up = Quartz.CGEventCreateKeyboardEvent(None, keycode, False)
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

    def _window_snapshot_script(self) -> dict[str, Any]:
        # 通过官方 System Events Accessibility 读取窗口尺寸与静态文本（不碰任何内存）
        jxa = r'''
const se = Application("System Events");
const procs = se.processes.whose({name: "WeChat"});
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
      const limit = Math.min(els.length, 300);
      for (let i = 0; i < limit; i++) {
        const el = els[i];
        let role = "";
        try { role = String(el.role() || ""); } catch(e) { continue; }
        if (role !== "AXStaticText" && role !== "AXTextArea" && role !== "AXButton" && role !== "AXRow") continue;
        let val = "";
        try { val = String(el.value() || el.title() || el.description() || "").trim(); } catch(e) {}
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
        res = subprocess.run(["osascript", "-l", "JavaScript", "-e", jxa], capture_output=True, text=True, timeout=6)
        if res.returncode != 0 or not res.stdout.strip():
            return {"running": self._is_wechat_running()}
        try:
            return json.loads(res.stdout.strip())
        except ValueError:
            return {"running": self._is_wechat_running()}

    def doctor(self) -> tuple[bool, list[str]]:
        notes: list[str] = []
        ok = True
        if self._ax_trusted():
            notes.append("OK: macOS 辅助功能（Accessibility）权限已授予")
        else:
            ok = False
            notes.append("MISSING: 请在 系统设置 → 隐私与安全性 → 辅助功能 中授权当前终端/Python")
        try:
            import Quartz  # type: ignore[import-not-found]
            _ = Quartz
            notes.append("OK: pyobjc-framework-Quartz 已安装（启用贝塞尔拟人鼠标轨迹）")
        except ImportError:
            notes.append("INFO: 可选安装 pyobjc-framework-Quartz 以获得更精细的贝塞尔鼠标控制（当前使用系统 AppleScript）")
        st = self.get_status()
        notes.append(f"WeChat 状态: {st.status} (version={st.version or '-'})")
        if st.status == "not_running":
            notes.append("HINT: 请先打开 macOS 官方微信客户端并扫码登录")
        return ok, notes

    def get_status(self) -> WeChatStatus:
        if not self._is_wechat_running():
            return WeChatStatus(status="not_running")
        version = ""
        try:
            plist = Path("/Applications/WeChat.app/Contents/Info.plist")
            if plist.is_file():
                out = subprocess.run(
                    ["/usr/libexec/PlistBuddy", "-c", "Print :CFBundleShortVersionString", str(plist)],
                    capture_output=True,
                    text=True,
                    timeout=3,
                )
                if out.returncode == 0:
                    version = out.stdout.strip()
        except Exception:
            pass
        snap = self._window_snapshot_script()
        width = int(snap.get("width") or 0)
        texts = [str(t.get("val") or "") for t in (snap.get("texts") or [])]
        if any(k in t for t in texts for k in ("扫码登录", "登录微信", "切换账号", "请在手机上确认")):
            return WeChatStatus(status="waiting_login", version=version)
        # 登录窗口通常较窄（< 450px），主窗口宽度 >= 600px
        if width > 0 and width < 460:
            return WeChatStatus(status="waiting_login", version=version)
        return WeChatStatus(status="logged_in", version=version)

    def _extract_current_header_and_messages(self, snap: dict[str, Any]) -> tuple[str, list[tuple[str, str, bool]]]:
        texts = snap.get("texts") or []
        win_w = float(snap.get("width") or 900)
        if not texts:
            return "", []
        min_x = float(snap["x"]) if snap.get("x") is not None else min(float(t.get("x") or 0) for t in texts)
        min_y = float(snap["y"]) if snap.get("y") is not None else min(float(t.get("y") or 0) for t in texts)
        header = ""
        header_y = 10 ** 9
        msgs: list[tuple[str, str, bool]] = []
        for item in texts:
            val = str(item.get("val") or "").strip()
            if not val:
                continue
            rx = float(item.get("x") or 0) - min_x
            ry = float(item.get("y") or 0) - min_y
            # 聊天窗口标题位于右侧 pane 顶部
            if rx > 240 and 0 <= ry <= 85 and val not in ("搜索", "Search", "微信", "WeChat"):
                if ry < header_y:
                    header_y = ry
                    header = val
                continue
            # 消息内容位于右侧 pane 中部；靠右侧边界气泡属于自己发送，跳过
            if rx > 260 and 95 <= ry <= (float(snap.get("height") or 700) - 130):
                if rx > (win_w * 0.62):
                    continue
                if re.fullmatch(r"\d{1,2}:\d{2}|昨天.*|星期.*", val):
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
        for item in (snap.get("texts") or []):
            if len(collected) >= MAX_INBOUND_PER_SCAN or self.stop_event.is_set():
                break
            val = str(item.get("val") or "").strip()
            if not re.search(r"(\d+)\s*条新消息|未读|new message", val, re.I):
                continue
            rx = float(item.get("x") or 0)
            ry = float(item.get("y") or 0)
            rw = max(20.0, float(item.get("w") or 120))
            rh = max(20.0, float(item.get("h") or 40))
            tx, ty = jittered_point(rx, ry, rw, rh)
            self._human_click_xy(tx, ty)
            human_pause(0.22, 0.42, self.stop_event)
            after = self._window_snapshot_script()
            new_header, new_msgs = self._extract_current_header_and_messages(after)
            if new_header and new_header.lower() not in _SYSTEM_SKIP_CHATS:
                collected.extend(self._diff_chat_messages(new_header, new_msgs))
        return collected[:MAX_INBOUND_PER_SCAN]

    def _ocr_header_via_vision(self) -> str:
        """当 macOS 微信 4.x Qt 折叠部分 AXStaticText 时，使用系统原生 Apple Vision 对标题栏做轻量 OCR 核验。"""
        try:
            import Quartz  # type: ignore[import-not-found]
            import Vision  # type: ignore[import-not-found]
        except ImportError:
            return ""
        try:
            opts = Quartz.kCGWindowListOptionOnScreenOnly | Quartz.kCGWindowListExcludeDesktopElements
            win_list = Quartz.CGWindowListCopyWindowInfo(opts, Quartz.kCGNullWindowID) or []
            target = None
            for w in win_list:
                if str(w.get("kCGWindowOwnerName") or "") == "WeChat":
                    b = w.get("kCGWindowBounds") or {}
                    if float(b.get("Width", 0)) >= 500 and float(b.get("Height", 0)) >= 400:
                        target = w
                        break
            if not target:
                return ""
            b = target["kCGWindowBounds"]
            # 截取右侧会话标题栏区域（x+250 .. x+w-90, y .. y+75）
            rect = Quartz.CGRectMake(
                float(b["X"]) + 250.0,
                float(b["Y"]),
                max(120.0, float(b["Width"]) - 340.0),
                75.0,
            )
            cg_img = Quartz.CGWindowListCreateImage(
                rect,
                Quartz.kCGWindowListOptionIncludingWindow,
                int(target["kCGWindowNumber"]),
                Quartz.kCGWindowImageBoundsIgnoreFraming,
            )
            if cg_img is None:
                return ""
            req = Vision.VNRecognizeTextRequest.alloc().init()
            req.setRecognitionLanguages_(["zh-Hans", "en-US"])
            req.setRecognitionLevel_(Vision.VNRequestTextRecognitionLevelFast)
            handler = Vision.VNImageRequestHandler.alloc().initWithCGImage_options_(cg_img, {})
            ok, _err = handler.performRequests_error_([req], None)
            if not ok:
                return ""
            results = req.results() or []
            lines: list[str] = []
            for obs in results:
                cands = obs.topCandidates_(1)
                if cands:
                    txt = str(cands[0].string() or "").strip()
                    if txt:
                        lines.append(txt)
            return normalize_chat_title(lines[0]) if lines else ""
        except Exception as exc:
            log.debug("macOS Vision 标题 OCR 失败：%s", exc)
            return ""

    def _click_sidebar_chat(self, snap: dict[str, Any], chat_name: str) -> bool:
        """优先像正常人一样在左侧聊天列表直接点击目标会话。"""
        win_x = float(snap.get("x") or 0)
        win_y = float(snap.get("y") or 0)
        for item in (snap.get("texts") or []):
            val = str(item.get("val") or "").strip()
            if not val:
                continue
            ix = float(item.get("x") or 0)
            iy = float(item.get("y") or 0)
            # 位于左侧会话列表区域
            if (ix - win_x) > 270 or (iy - win_y) < 55:
                continue
            cleaned = normalize_chat_title(re.sub(r"\d+\s*条新消息.*|未读.*", "", val).strip())
            if chat_title_matches(chat_name, cleaned) or chat_title_matches(chat_name, val.splitlines()[0]):
                rw = max(24.0, float(item.get("w") or 120))
                rh = max(20.0, float(item.get("h") or 36))
                tx, ty = jittered_point(ix, iy, rw, rh)
                self._human_click_xy(tx, ty)
                human_pause(0.24, 0.44, self.stop_event)
                return True
        return False

    def _focus_composer(self, snap: dict[str, Any]) -> None:
        """像正常人一样先将鼠标自然移入右下角输入框并点击获焦。"""
        win_x = float(snap.get("x") or 0)
        win_y = float(snap.get("y") or 0)
        win_w = float(snap.get("width") or 0)
        win_h = float(snap.get("height") or 0)
        if win_w >= 480 and win_h >= 360:
            tx, ty = jittered_point(
                win_x + max(300.0, win_w * 0.48),
                win_y + win_h - 110.0,
                max(80.0, win_w * 0.30),
                45.0,
                sigma_px=6.0,
            )
            self._human_click_xy(tx, ty)
            human_pause(0.14, 0.28, self.stop_event)

    def _activate_and_open_chat(self, chat_name: str) -> dict[str, Any]:
        self._run_osascript('tell application "WeChat" to activate')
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
        # 2) 左侧未找到时再使用搜索框查找
        self._keystroke_cmd("f")
        human_pause(0.18, 0.32, self.stop_event)
        self._pbcopy(chat_name)
        human_pause(0.08, 0.16, self.stop_event)
        self._keystroke_cmd("a")
        human_pause(0.05, 0.12, self.stop_event)
        self._keystroke_cmd("v")
        human_pause(0.38, 0.65, self.stop_event)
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
                    "请在 macOS 授予辅助功能/屏幕录制权限并安装 pyobjc-framework-Quartz pyobjc-framework-Vision"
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
        print(f"Platform : {platform.system()} {platform.release()} ({platform.machine()})")
        print(f"Python   : {sys.version.split()[0]}")
        print(f"BridgeID : {load_or_create_bridge_id(args.bridge_id)}")
        print(f"Backend  : {backend.backend_name}")
        ok, notes = backend.doctor()
        for line in notes:
            print(f"  - {line}")
        if server:
            probe_url = server.rstrip("/") + "/api/health"
            try:
                with urllib.request.urlopen(probe_url, timeout=5) as resp:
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
    bridge._emit_bridge_state(connected=False, status=backend.get_status(), error=None, force=True)
    bridge.run_forever()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
