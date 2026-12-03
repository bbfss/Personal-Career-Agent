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
   - 位置发送（格式化 `title\\naddress\\nmap_url` 走 `/messages/send`，由底座记录 `kind="location"`）；
   - `GET /status` 实时探活（免鉴权），按实际登录态与 `db_available` 上报 `connected` / `qr_pending` / `connecting` / `error`。
"""

from __future__ import annotations

import asyncio
import base64
import collections
import json
import logging
import os
import re
import secrets
import shutil
import subprocess
import threading
import time
import urllib.parse
from datetime import datetime
from pathlib import Path
from typing import Any

import httpx
import websockets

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

    # ---- 配置属性 ----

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
        """探测 MimicWX `GET /status`（免鉴权），返回结构化健康快照并同步 LoginState。"""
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
        self.stop_receiving()
        try:
            self._http.close()
        except Exception:
            pass
        self._http = self._make_http_client()
        self.set_state("disconnected")

    def start_login(self) -> LoginState:
        """触发即时状态探活；未登录时返回 qr_pending 并附带 noVNC 扫码指引，已登录则保持连接。"""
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
        url = f"{self.base_url}/messages/send"
        text_str = str(text)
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
        lines = [part for part in (title, address, map_url) if part]
        return self.deliver_text(target, "\n".join(lines))
