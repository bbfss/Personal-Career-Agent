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
import threading
import time
import urllib.parse
from pathlib import Path
from typing import Any

import httpx
import websockets

from core.channels_adapter import (
    ChannelAdapter,
    ChannelCapabilities,
    ChannelDeliveryError,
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
MAX_RECENT_IDS = 4096
MAX_HISTORY_PAGES = 500
HISTORY_PAGE_LIMIT = 100
WS_PING_INTERVAL = 30
WS_PING_TIMEOUT = 15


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
            return nested
    return frame


def parse_mimicwx_message(item: dict[str, Any]) -> tuple[str, dict[str, Any]]:
    """将 MimicWX-Linux v0.6.1 消息条目的 parsed / attachment 归一化为可读文本与结构化元信息。"""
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
        if ptype:
            extra["wechat_parsed_type"] = ptype

        if ptype in ("", "text"):
            text = str(parsed.get("text") or parsed.get("content") or "").strip()
            if text:
                return text, extra

        if ptype in ("image", "img", "picture", "photo", "emoji", "sticker"):
            return "[图片]", extra

        if ptype in ("voice", "audio"):
            transcript = str(
                parsed.get("transcript")
                or parsed.get("text")
                or parsed.get("recognition")
                or parsed.get("content")
                or ""
            ).strip()
            return (f"[语音] {transcript}" if transcript else "[语音]"), extra

        if ptype == "file":
            fname = str(
                parsed.get("name")
                or parsed.get("filename")
                or parsed.get("file_name")
                or parsed.get("title")
                or (attachment.get("name") if attachment else "")
                or ""
            ).strip()
            return (f"[文件: {fname}]" if fname else "[文件]"), extra

        if ptype == "location":
            parts: list[str] = []
            for key in ("label", "name", "poiname", "title", "address"):
                val = str(parsed.get(key) or "").strip()
                if val and val not in parts:
                    parts.append(val)
            desc = " / ".join(parts)
            return (f"[位置: {desc}]" if desc else "[位置]"), extra

        if ptype in ("link", "url", "article", "share"):
            title = str(parsed.get("title") or parsed.get("name") or parsed.get("url") or "").strip()
            return (f"[链接: {title}]" if title else "[链接]"), extra

        if ptype in ("miniprogram", "mini_program", "applet", "weapp"):
            title = str(
                parsed.get("title")
                or parsed.get("app_name")
                or parsed.get("name")
                or parsed.get("source_display_name")
                or ""
            ).strip()
            return (f"[小程序: {title}]" if title else "[小程序]"), extra

        fallback = str(
            parsed.get("text")
            or parsed.get("content")
            or parsed.get("title")
            or parsed.get("summary")
            or parsed.get("description")
            or ""
        ).strip()
        if fallback:
            return fallback, extra
        if ptype:
            return f"[微信消息: {ptype}]", extra

    raw_text = str(item.get("text") or item.get("content") or "").strip()
    if raw_text:
        return raw_text, extra
    if attachment and attachment.get("name"):
        return f"[文件: {attachment['name']}]", extra
    return "", extra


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

    def _load_or_init_state(self, *, initial_cursor: int = 0) -> None:
        with self._state_io_lock:
            self.session_dir.mkdir(parents=True, exist_ok=True)
            loaded: dict[str, Any] = {}
            if self._state_file.is_file():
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

            if ckpt <= 0:
                # 冷启动保护：首次无已保存 checkpoint，直接锚定到当前时间，绝不重放历史微信聊天
                now_sec = int(time.time())
                self._initialized_at = now_sec
                self._checkpoint_time = now_sec
                self._message_cursor = max(0, int(initial_cursor))
                self._recent_order = collections.deque()
                self._recent_set = set()
                self._save_state_unlocked()
                return

            self._checkpoint_time = ckpt
            self._initialized_at = init_at if init_at > 0 else ckpt
            self._message_cursor = cursor if cursor > 0 else max(0, int(initial_cursor))
            self._recent_order = collections.deque()
            self._recent_set = set()
            for mid in recent_ids[-MAX_RECENT_IDS:]:
                if mid not in self._recent_set:
                    self._recent_order.append(mid)
                    self._recent_set.add(mid)

    def _save_state_unlocked(self) -> None:
        self.session_dir.mkdir(parents=True, exist_ok=True)
        payload = {
            "initialized_at": int(self._initialized_at),
            "checkpoint_time": int(self._checkpoint_time),
            "message_cursor": int(self._message_cursor),
            "recent_message_ids": list(self._recent_order),
        }
        tmp = self._state_file.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(tmp, self._state_file)

    def _remember_message_id(self, message_id: str, *, persist: bool = True) -> bool:
        """若 message_id 尚未见过则登记并返回 True，重复则返回 False。"""
        clean = str(message_id or "").strip()
        if not clean:
            return True
        with self._state_io_lock:
            if clean in self._recent_set:
                return False
            self._recent_order.append(clean)
            self._recent_set.add(clean)
            while len(self._recent_order) > MAX_RECENT_IDS:
                evicted = self._recent_order.popleft()
                self._recent_set.discard(evicted)
            if persist:
                self._save_state_unlocked()
            return True

    def _advance_checkpoint(self, ts: int, *, cursor: int | None = None) -> None:
        with self._state_io_lock:
            if ts > self._checkpoint_time:
                self._checkpoint_time = int(ts)
            if cursor is not None and cursor > self._message_cursor:
                self._message_cursor = int(cursor)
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
            self._last_probe = probe
            if update_state and not self._stop_event.is_set():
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

    def stop(self) -> None:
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
        direction = str(item.get("direction") or "").strip().lower()
        is_self = bool(item.get("is_self", False))
        if direction == "system":
            return {"ok": True, "ignored": "system_message"}
        if direction != "incoming" or is_self:
            return {"ok": True, "ignored": "non_incoming_or_self"}

        create_time = _parse_int(item.get("create_time"), 0, minimum=0)
        if create_time > 0 and self._initialized_at > 0 and create_time < self._initialized_at:
            return {"ok": True, "ignored": "before_cold_start"}

        conversation_id = str(item.get("conversation_id") or "").strip()
        conversation_name = str(item.get("conversation_name") or "").strip()
        sender_id = str(item.get("sender_id") or "").strip()
        sender_name = str(item.get("sender_name") or "").strip()
        is_group = bool(item.get("is_group", False)) or conversation_id.endswith("@chatroom")

        if is_group and not self.allow_groups:
            return {"ok": True, "ignored": "group_disabled"}

        if not conversation_id and not sender_id:
            return {"ok": True, "ignored": "missing_conversation_and_sender"}

        message_id = str(item.get("message_id") or "").strip()
        if message_id and not self._remember_message_id(message_id, persist=persist_state):
            return {"ok": True, "duplicate": True}

        text, extra_meta = parse_mimicwx_message(item)
        if not text:
            return {"ok": True, "ignored": "empty_text"}

        external_chat_id = conversation_id or sender_id
        external_user_id = sender_id or conversation_id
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
        if persist_state and create_time > self._checkpoint_time:
            self._advance_checkpoint(create_time)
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
        try:
            # POST /messages/send 非幂等：超时绝不自动重试，避免重复发信
            resp = self._http.post(
                url,
                headers=self._auth_headers(),
                json={"conversation": conversation, "text": str(text), "at": []},
            )
        except httpx.TimeoutException as exc:
            raise ChannelDeliveryError(
                f"发送微信文本超时（为避免重复发送未重试，conversation={conversation}）：{exc}"
            ) from exc
        except Exception as exc:
            raise ChannelDeliveryError(f"发送微信文本失败（conversation={conversation}）：{exc}") from exc

        try:
            data = resp.json() if resp.content else {}
        except ValueError:
            data = {}
        if resp.status_code < 200 or resp.status_code >= 300:
            msg = (data.get("message") or data.get("error") if isinstance(data, dict) else None) or f"HTTP {resp.status_code}"
            raise ChannelDeliveryError(f"MimicWX 发送文本返回错误（{resp.status_code}）：{msg}")
        if isinstance(data, dict) and data.get("sent") is False:
            raise ChannelDeliveryError(str(data.get("message") or "MimicWX 返回 sent=false"))

        ext_id = str(data.get("message_id") or "") if isinstance(data, dict) else ""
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
            raise ChannelDeliveryError(f"发送微信文件失败（file={p.name}）：{exc}") from exc

        try:
            data = resp.json() if resp.content else {}
        except ValueError:
            data = {}
        if resp.status_code < 200 or resp.status_code >= 300:
            msg = (data.get("message") or data.get("error") if isinstance(data, dict) else None) or f"HTTP {resp.status_code}"
            raise ChannelDeliveryError(f"MimicWX 发送文件返回错误（{resp.status_code}）：{msg}")
        if isinstance(data, dict) and data.get("sent") is False:
            raise ChannelDeliveryError(str(data.get("message") or "MimicWX 发送文件返回 sent=false"))

        clean_caption = (caption or "").strip()
        if clean_caption and clean_caption != p.name:
            self.deliver_text(target, clean_caption)

        ext_id = str(data.get("message_id") or "") if isinstance(data, dict) else ""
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
