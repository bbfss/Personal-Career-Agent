"""微信（MimicWX-Linux v0.6.1）多账号渠道插件端到端测试。"""

from __future__ import annotations

import asyncio
import base64
import importlib
import json
import re
import shutil
import socket
import stat
import subprocess
import sys
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import httpx
import pytest
import uvicorn
from fastapi import FastAPI, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse
from fastapi.testclient import TestClient

from core.channels_adapter import BoundAccountChannel
from core.prompt import (
    ReplyRhythmSettings,
    build_reply_rhythm,
    resolve_reply_rhythm_settings,
    should_activate_reply_rhythm,
)
from core.reply_delivery import deliver_text
from core.server import create_app

ROOT = Path(__file__).resolve().parent.parent
wechat_mod = importlib.import_module("plugins.wechat-channel.adapter")
MAX_FILE_BYTES = wechat_mod.MAX_FILE_BYTES
parse_mimicwx_message = wechat_mod.parse_mimicwx_message


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def _wait_until(pred, timeout: float = 6.0, interval: float = 0.05) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if pred():
            return True
        time.sleep(interval)
    return False


class MockMimicWXServer:
    """本地模拟 MimicWX-Linux v0.6.1 REST + WebSocket 服务（真实端口、真实 WS 帧）。"""

    def __init__(self, *, token: str = "secret-wx-token") -> None:
        self.token = token
        self.port = _free_port()
        self.base_url = f"http://127.0.0.1:{self.port}"
        self.status_payload: dict[str, Any] = {
            "status": "已登录",
            "version": "0.6.1",
            "listen_count": 0,
            "db_available": True,
            "contacts": 42,
            "uptime_secs": 3600,
            "message_cursor": 128,
        }
        self.history_pages: dict[int, dict[str, Any]] = {}
        self.history_messages: list[dict[str, Any]] = []
        self.history_status_code: int = 200
        self.history_delay_sec: float = 0.0
        self.ring_messages: list[dict[str, Any]] = []
        self.ring_cursor: int = 128
        self.ws_fail_connect: bool = False
        self.send_delay_sec: float = 0.0

        self.status_requests: list[dict[str, Any]] = []
        self.history_requests: list[dict[str, Any]] = []
        self.ring_requests: list[dict[str, Any]] = []
        self.sent_texts: list[dict[str, Any]] = []
        self.sent_files: list[dict[str, Any]] = []
        self.ws_connections: list[dict[str, Any]] = []

        self._loop: asyncio.AbstractEventLoop | None = None
        self._active_ws: list[WebSocket] = []
        self._ws_lock = threading.Lock()
        self._server: uvicorn.Server | None = None
        self._thread: threading.Thread | None = None

        self.app = self._build_app()

    def _check_auth(self, headers: Any, query: Any = None) -> bool:
        if not self.token:
            return True
        auth = headers.get("authorization", "")
        if auth == f"Bearer {self.token}":
            return True
        if query is not None and query.get("token") == self.token:
            return True
        return False

    def _build_app(self) -> FastAPI:
        app = FastAPI()
        srv = self

        @app.get("/status")
        async def get_status(request: Request):
            srv.status_requests.append({
                "auth": request.headers.get("authorization"),
            })
            return dict(srv.status_payload)

        @app.get("/messages/history")
        async def get_history(request: Request, since: int = 0, offset: int = 0, limit: int = 100):
            if not srv._check_auth(request.headers):
                return JSONResponse({"error": "unauthorized"}, status_code=401)
            srv.history_requests.append({
                "since": since,
                "offset": offset,
                "limit": limit,
                "auth": request.headers.get("authorization"),
            })
            if srv.history_delay_sec > 0:
                await asyncio.sleep(srv.history_delay_sec)
            if srv.history_status_code != 200:
                return JSONResponse({"error": "db unavailable"}, status_code=srv.history_status_code)
            if offset in srv.history_pages:
                return srv.history_pages[offset]
            filtered = [m for m in srv.history_messages if int(m.get("create_time") or 0) >= since]
            chunk = filtered[offset : offset + limit]
            has_more = (offset + limit) < len(filtered)
            return {
                "messages": chunk,
                "has_more": has_more,
                "next_offset": offset + len(chunk),
            }

        @app.get("/messages")
        async def get_messages(request: Request, after: int = 0, limit: int = 100):
            if not srv._check_auth(request.headers):
                return JSONResponse({"error": "unauthorized"}, status_code=401)
            srv.ring_requests.append({"after": after, "limit": limit})
            items = [m for m in srv.ring_messages if int(m.get("cursor") or 0) > after][:limit]
            return {
                "messages": items,
                "message_cursor": srv.ring_cursor,
            }

        @app.post("/messages/send")
        async def post_send(request: Request):
            if not srv._check_auth(request.headers):
                return JSONResponse({"error": "unauthorized"}, status_code=401)
            body = await request.json()
            srv.sent_texts.append({
                "auth": request.headers.get("authorization"),
                "body": body,
            })
            if srv.send_delay_sec > 0:
                await asyncio.sleep(srv.send_delay_sec)
            return {
                "sent": True,
                "verified": True,
                "message": "sent",
                "message_id": f"wx:out-{len(srv.sent_texts)}",
                "conversation_id": body.get("conversation"),
                "conversation_name": body.get("conversation"),
            }

        @app.post("/messages/send-file")
        async def post_send_file(request: Request):
            if not srv._check_auth(request.headers):
                return JSONResponse({"error": "unauthorized"}, status_code=401)
            body = await request.json()
            srv.sent_files.append({
                "auth": request.headers.get("authorization"),
                "body": body,
            })
            return {
                "sent": True,
                "verified": True,
                "message": "sent",
                "message_id": f"wx:file-{len(srv.sent_files)}",
                "conversation_id": body.get("conversation"),
            }

        @app.websocket("/ws")
        async def ws_endpoint(websocket: WebSocket):
            if srv.ws_fail_connect or not srv._check_auth(websocket.headers, websocket.query_params):
                await websocket.close(code=1008)
                return
            await websocket.accept()
            srv._loop = asyncio.get_running_loop()
            srv.ws_connections.append({
                "auth": websocket.headers.get("authorization"),
                "query_token": websocket.query_params.get("token"),
            })
            with srv._ws_lock:
                srv._active_ws.append(websocket)
            try:
                while True:
                    await websocket.receive_text()
            except (WebSocketDisconnect, Exception):
                pass
            finally:
                with srv._ws_lock:
                    if websocket in srv._active_ws:
                        srv._active_ws.remove(websocket)

        return app

    def start(self) -> None:
        config = uvicorn.Config(self.app, host="127.0.0.1", port=self.port, log_level="error")
        self._server = uvicorn.Server(config)
        self._thread = threading.Thread(target=self._server.run, daemon=True)
        self._thread.start()
        ok = _wait_until(self._is_listening, timeout=5.0)
        assert ok, "mock MimicWX server failed to start"

    def _is_listening(self) -> bool:
        try:
            with httpx.Client(trust_env=False, timeout=1.0) as c:
                return c.get(f"{self.base_url}/status").status_code == 200
        except Exception:
            return False

    def stop(self) -> None:
        self.close_all_ws()
        if self._server is not None:
            self._server.should_exit = True
        if self._thread is not None and self._thread.is_alive():
            self._thread.join(timeout=4.0)

    def push_ws(self, frame: dict[str, Any]) -> None:
        assert self._loop is not None, "no active ws loop"
        with self._ws_lock:
            targets = list(self._active_ws)
        assert targets, "no connected ws clients"

        async def _send_all() -> None:
            for ws in targets:
                await ws.send_text(json.dumps(frame, ensure_ascii=False))

        fut = asyncio.run_coroutine_threadsafe(_send_all(), self._loop)
        fut.result(timeout=3.0)

    def close_all_ws(self) -> None:
        loop = self._loop
        if loop is None or loop.is_closed():
            return
        with self._ws_lock:
            targets = list(self._active_ws)

        async def _close() -> None:
            for ws in targets:
                try:
                    await ws.close()
                except Exception:
                    pass

        try:
            asyncio.run_coroutine_threadsafe(_close(), loop).result(timeout=2.0)
        except Exception:
            pass


@pytest.fixture()
def mock_mimicwx():
    srv = MockMimicWXServer(token="wx-secret-061")
    srv.start()
    try:
        yield srv
    finally:
        srv.stop()


@pytest.fixture()
def client(tmp_path, monkeypatch):
    ws = tmp_path / "workspace"
    shutil.copytree(ROOT / "examples" / "workspace", ws)
    (ws / "files").mkdir(exist_ok=True)
    (ws / "files" / "入职须知.pdf").write_bytes(b"%PDF-1.4 wechat-small-doc")
    (ws / "files" / "超大附件.bin").write_bytes(b"A" * (MAX_FILE_BYTES + 1))
    monkeypatch.setenv("PCA_WORKSPACE", str(ws))
    monkeypatch.setenv("PCA_DB", str(tmp_path / "data" / "console.db"))
    monkeypatch.setenv("PCA_BUBBLE_DELAY", "0")
    monkeypatch.setenv("PCA_INBOUND_DEBOUNCE", "0")
    for k in ("LLM_BASE_URL", "LLM_MODEL", "LLM_API_KEY", "PCA_SECRETS"):
        monkeypatch.delenv(k, raising=False)
    app = create_app()
    with TestClient(app, client=("127.0.0.1", 50000)) as c:
        c.state = app.state.pca
        c.tmp_root = tmp_path
        yield c


def _wx_msg(
    message_id: str,
    *,
    conversation_id: str = "wxid_rider_01",
    conversation_name: str = "赵师傅",
    sender_id: str = "wxid_rider_01",
    sender_name: str = "赵师傅",
    direction: str = "incoming",
    is_group: bool = False,
    is_self: bool = False,
    create_time: int | None = None,
    parsed: Any = None,
    content: str | None = None,
    attachment: dict[str, Any] | None = None,
    cursor: int | None = None,
) -> dict[str, Any]:
    resolved_parsed = {"type": "Text", "data": {"text": "你好"}} if parsed is None else parsed
    resolved_content = content
    if resolved_content is None:
        if isinstance(resolved_parsed, dict) and str(resolved_parsed.get("type") or "").lower() == "text":
            data = resolved_parsed.get("data") if isinstance(resolved_parsed.get("data"), dict) else resolved_parsed
            resolved_content = str(data.get("text") or "")
        else:
            resolved_content = ""
    msg: dict[str, Any] = {
        "message_id": message_id,
        "conversation_id": conversation_id,
        "conversation_name": conversation_name,
        "sender_id": sender_id,
        "sender_name": sender_name,
        "direction": direction,
        "is_group": is_group,
        "is_self": is_self,
        "create_time": int(time.time()) if create_time is None else create_time,
        "content": resolved_content,
        "parsed": resolved_parsed,
        "attachment": attachment,
    }
    if cursor is not None:
        msg["cursor"] = cursor
    return msg


def test_parse_mimicwx_payload_variants():
    # 1) 真实 MimicWX v0.6.1 #[serde(tag = "type", content = "data")] 嵌套结构
    assert parse_mimicwx_message({
        "content": "招骑手吗",
        "parsed": {"type": "Text", "data": {"text": "招骑手吗"}},
    })[0] == "招骑手吗"
    # parsed.data.text 缺失时回退 item.content，绝不返回 "[微信消息: text]"
    assert parse_mimicwx_message({
        "content": "从content兜底的文本",
        "parsed": {"type": "Text", "data": {}},
    })[0] == "从content兜底的文本"
    assert parse_mimicwx_message({
        "content": "",
        "parsed": {"type": "Text", "data": {"text": ""}},
    })[0] == ""

    assert parse_mimicwx_message({"parsed": {"type": "Image", "data": {"md5": "abc"}}})[0] == "[图片]"
    assert parse_mimicwx_message({"parsed": {"type": "Video", "data": {"play_length": 12}}})[0] == "[视频]"
    assert parse_mimicwx_message({"parsed": {"type": "Emoji", "data": {"url": "https://img/e.gif"}}})[0] == "[表情]"
    assert parse_mimicwx_message({"parsed": {"type": "Voice", "data": {"duration_ms": 3500}}})[0] == "[语音]"
    assert parse_mimicwx_message({
        "parsed": {"type": "Voice", "data": {"duration_ms": 3500, "transcript": "明天能面试吗"}},
    })[0] == "[语音] 明天能面试吗"
    assert parse_mimicwx_message({
        "parsed": {"type": "File", "data": {"title": "健康证.pdf", "file_size": 1024, "file_ext": "pdf"}},
        "attachment": {"id": "a1", "name": "健康证.pdf", "size": 1024, "available": True},
    })[0] == "[文件: 健康证.pdf]"
    assert parse_mimicwx_message({
        "parsed": {
            "type": "Location",
            "data": {"x": 30.27, "y": 120.15, "scale": 15, "poiname": "西湖站点", "label": "杭州市西湖区文三路100号"},
        },
    })[0] == "[位置: 西湖站点 / 杭州市西湖区文三路100号]"
    assert parse_mimicwx_message({
        "parsed": {"type": "ContactCard", "data": {"nickname": "李站长", "username": "wxid_mgr_1"}},
    })[0] == "[名片: 李站长]"
    assert parse_mimicwx_message({
        "parsed": {"type": "App", "data": {"title": "美团众包", "desc": "骑手接单", "app_type": 33}},
    })[0] == "[小程序: 美团众包]"
    assert parse_mimicwx_message({
        "parsed": {"type": "App", "data": {"title": "明天下午两点我过去", "desc": "", "app_type": 57}},
    })[0] == "明天下午两点我过去"
    assert parse_mimicwx_message({
        "parsed": {"type": "App", "data": {"title": "骑手补贴政策", "url": "https://example.com/a", "app_type": 5}},
    })[0] == "[链接: 骑手补贴政策]"
    # Unknown 类型：过滤原始 XML，仅保留可读文本
    assert parse_mimicwx_message({
        "content": "<msg><appmsg><title>x</title></appmsg></msg>",
        "parsed": {"type": "Unknown", "data": {"raw": "<msg><appmsg/></msg>", "msg_type": 999}},
    })[0] == "[微信消息: unknown]"
    assert parse_mimicwx_message({
        "content": "可读的未知消息",
        "parsed": {"type": "Unknown", "data": {"raw": "<msg/>", "msg_type": 999}},
    })[0] == "可读的未知消息"

    # 2) 兼容平铺结构回退
    assert parse_mimicwx_message({"parsed": {"type": "text", "text": "平铺文本"}})[0] == "平铺文本"
    assert parse_mimicwx_message({"parsed": {"type": "link", "title": "骑手补贴政策"}})[0] == "[链接: 骑手补贴政策]"
    assert parse_mimicwx_message({"parsed": {"type": "miniprogram", "title": "美团众包"}})[0] == "[小程序: 美团众包]"


def test_discovery_multi_account_status_probe_and_cold_start(client, mock_mimicwx):
    # 1) 插件发现与 /api/channel-drivers 校验
    drivers = {d["id"]: d for d in client.get("/api/channel-drivers").json()}
    drv = drivers["wechat-channel"]
    assert drv["implemented"] is True
    assert drv["channel_type"] == "wechat"
    assert drv["capabilities"]["long_connection"] is True
    assert drv["capabilities"]["qr_login"] is True
    assert drv["capabilities"]["file"] is True
    assert drv["capabilities"]["location"] is True
    assert drv["home_bridge"]["supported"] is True
    assert {b["id"] for b in drv["home_bridge"]["bridges"]} == {"home_bridge", "mimicwx"}
    assert {f["name"] for f in drv["config_schema"]} == {
        "connection_mode", "base_url", "api_token", "novnc_url", "allow_groups", "default_reply_mode",
        "history_overlap_sec", "poll_interval_sec", "bridge_token",
        "bound_bridge_id", "bound_bridge_host", "bridge_public_url",
        "min_reply_delay_sec", "max_reply_delay_sec", "min_same_chat_gap_sec",
        "max_msgs_per_minute", "max_msgs_per_hour", "quiet_hours",
    }

    # 2) 先模拟未登录状态（等待扫码）+ 历史库里有旧消息（检验冷启动不重放）
    now = int(time.time())
    mock_mimicwx.status_payload = {
        "status": "等待扫码",
        "version": "0.6.1",
        "listen_count": 0,
        "db_available": False,
        "contacts": 0,
        "uptime_secs": 12,
        "message_cursor": 50,
    }
    mock_mimicwx.history_messages = [
        _wx_msg("wx:old-1", create_time=now - 3600, parsed={"type": "Text", "data": {"text": "一小时前旧消息"}}),
        _wx_msg("wx:old-2", create_time=now - 5, parsed={"type": "Text", "data": {"text": "五秒前旧消息"}}),
    ]

    novnc = "http://100.66.156.60:6081/vnc.html?autoconnect=true&resize=scale"
    created = client.post("/api/channels", json={
        "driver": "wechat-channel",
        "id": "wx-hz",
        "name": "微信-杭州招聘",
        "config": {
            "base_url": mock_mimicwx.base_url,
            "api_token": "wx-secret-061",
            "novnc_url": novnc,
            "allow_groups": False,
            "history_overlap_sec": 30,
            "poll_interval_sec": 0.2,
        },
    })
    assert created.status_code == 200, created.text
    acc = created.json()
    assert acc["status"] == "qr_pending"
    assert novnc in (acc["login_state"].get("qr_data") or "")
    assert acc["config"]["api_token"] == "***"

    # 密钥与配置严格隔离
    secrets_path = client.tmp_root / "data" / "secrets.json"
    assert stat.S_IMODE(secrets_path.stat().st_mode) == 0o600
    assert json.loads(secrets_path.read_text(encoding="utf-8"))["channels"]["wx-hz"]["api_token"] == "wx-secret-061"
    assert "wx-secret-061" not in (client.tmp_root / "workspace" / "channels.yaml").read_text(encoding="utf-8")

    # GET /status 不应携带 Authorization
    assert mock_mimicwx.status_requests
    assert all(r["auth"] is None for r in mock_mimicwx.status_requests)

    # 冷启动 state.json 已锚定 checkpoint_time 到当前时间
    state_file = client.tmp_root / "data" / "channel_sessions" / "wx-hz" / "state.json"
    assert state_file.is_file()
    saved_state = json.loads(state_file.read_text(encoding="utf-8"))
    assert saved_state["checkpoint_time"] >= now
    assert saved_state["initialized_at"] >= now

    # 3) 切换为已登录 + db_available=True -> 自动连上 WS，且绝不重放旧历史消息
    mock_mimicwx.status_payload = {
        "status": "已登录",
        "version": "0.6.1",
        "listen_count": 1,
        "db_available": True,
        "contacts": 42,
        "uptime_secs": 99,
        "message_cursor": 128,
    }
    adapter = client.state.channels.live_adapter("wx-hz")
    assert adapter is not None
    assert _wait_until(lambda: adapter.health().get("ws_connected") is True, timeout=5.0)
    assert _wait_until(lambda: len(mock_mimicwx.history_requests) >= 1, timeout=3.0)

    status_now = client.get("/api/channels/wx-hz").json()
    assert status_now["status"] == "connected"
    assert "已登录" in (status_now["login_state"].get("account_label") or "")
    assert "42 联系人" in (status_now["login_state"].get("account_label") or "")
    health = adapter.health()
    assert health["logged_in"] is True
    assert health["db_available"] is True
    assert health["contacts"] == 42
    assert health["version"] == "0.6.1"
    assert health["novnc_url"] == novnc

    # 核实冷启动未重放旧消息，且首次冷启动不减去 history_overlap_sec（since == initialized_at）
    assert client.get("/api/conversations", params={"account_id": "wx-hz"}).json() == []
    assert mock_mimicwx.history_requests[0]["auth"] == "Bearer wx-secret-061"
    assert mock_mimicwx.history_requests[0]["since"] == saved_state["initialized_at"]
    assert mock_mimicwx.history_requests[0]["since"] >= now


def test_create_wechat_account_from_preconfigured_instance(client, mock_mimicwx):
    config = {
        "wx-ready": {"name": "微信实例二", "config": {
            "base_url": mock_mimicwx.base_url, "api_token": "instance-secret",
        }},
        "wx-alias": {"name": "同一实例", "config": {"base_url": mock_mimicwx.base_url + "/"}},
    }
    (client.tmp_root / "data" / "wechat_instances.json").write_text(json.dumps(config), encoding="utf-8")

    def instances():
        response = client.get("/api/channel-drivers")
        assert "instance-secret" not in response.text
        wechat = next(item for item in response.json() if item["id"] == "wechat-channel")
        return wechat["configured_instances"]

    assert instances()[0] == {"id": "wx-ready", "name": "微信实例二"}
    body = {"name": "微信小号", "driver": "wechat-channel", "configured_instance": "wx-ready", "enabled": False}
    created = client.post("/api/channels", json=body)
    assert created.status_code == 200, created.text
    assert created.json()["id"] == "wx-ready"
    assert created.json()["config"]["api_token"] == "***"
    assert instances() == []
    duplicate = client.post("/api/channels", json={**body, "configured_instance": "wx-alias"})
    assert duplicate.status_code == 409


def test_managed_wechat_create_and_delete_owns_only_the_provisioned_instance(client, mock_mimicwx, monkeypatch):
    monkeypatch.setenv("PCA_WECHAT_MANAGED_IMAGE", "local/mimicwx-with-qr")
    calls = []
    ownership = []
    monkeypatch.setattr(wechat_mod.os, "geteuid", lambda: 0, raising=False)
    monkeypatch.setattr(wechat_mod.os, "chown", lambda *args: ownership.append(args), raising=False)
    owned_id = "f" * 12
    port = mock_mimicwx.port

    def docker(*args):
        calls.append(args)
        if args[0] == "image":
            return "sha256:test-managed-image"
        if args[0] == "run":
            return "1007\n1008"
        if args[0] == "port":
            return f"127.0.0.1:{port}"
        if args[0] == "inspect" and args[2] == "{{.Image}}":
            return "sha256:test-managed-image"
        if args[0] == "ps":
            return owned_id
        return ""

    monkeypatch.setattr(wechat_mod.WeChatChannelAdapter, "_docker", staticmethod(docker))
    other = client.post("/api/channels", json={
        "driver": "wechat-channel", "name": "旧号", "id": "legacy-wx", "enabled": False,
        "config": {"base_url": "http://127.0.0.1:8899"},
    })
    assert other.status_code == 200
    new = client.post("/api/channels", json={
        "driver": "wechat-channel", "name": "新号", "managed_instance": True,
    })
    assert new.status_code == 200, new.text
    account = new.json()
    assert account["managed_instance"] is True
    assert account["config"]["base_url"] == f"http://127.0.0.1:{port}"
    assert account["config"]["api_token"] == "***"
    path = client.tmp_root / "data" / "managed_wechat" / account["id"]
    assert ownership == [(path / name, 1007, 1008) for name in ("wechat", "files", "config.toml")]
    for name, mode in ((".", 0o700), ("wechat", 0o700), ("files", 0o700), ("config.toml", 0o600),
                       ("vnc-password", 0o600), ("machine-id", 0o644)):
        assert stat.S_IMODE((path / name).stat().st_mode) == mode
    assert re.fullmatch(r"[a-f0-9]{32}\n", (path / "machine-id").read_text())
    create = next(args for args in calls if args[0] == "create")
    assert f"org.careeragent.wechat={path}" in create
    assert "127.0.0.1::8899" in create
    assert create[create.index("--hostname") + 1] == f"wechat-{account['id'][-12:]}"
    assert create[create.index("--stop-timeout") + 1] == "30"
    mounts = [create[i + 1] for i, arg in enumerate(create) if arg == "--mount"]
    for dest in ("/etc/machine-id", "/var/lib/dbus/machine-id"):
        assert f"type=bind,source={path / 'machine-id'},target={dest},readonly" in mounts
    assert client.patch(f"/api/channels/{account['id']}", json={"config": {"base_url": "http://127.0.0.1:9999"}}).status_code == 409
    assert client.patch(f"/api/channels/{account['id']}", json={"config": {"api_token": "tampered"}}).status_code == 409
    assert client.patch(f"/api/channels/{account['id']}", json={"config": {"api_token": ""}}).status_code == 409
    assert client.patch(f"/api/channels/{account['id']}", json={"config": {"api_token": None}}).status_code == 409
    assert client.get(f"/api/channels/{account['id']}").json()["config"]["api_token"] == "***"
    assert client.patch(f"/api/channels/{account['id']}", json={"name": "新号改名", "config": {"allow_groups": True}}).status_code == 200
    assert client.delete(f"/api/channels/{account['id']}").status_code == 200
    assert calls[-4:] == [
        ("ps", "-aq", "--filter", f"label=org.careeragent.wechat={path}"),
        ("inspect", "--format", "{{.Image}}", owned_id),
        ("stop", "-t", "30", owned_id), ("rm", "-f", "-v", owned_id),
    ]
    assert not path.exists()
    before = len(calls)
    assert client.delete("/api/channels/legacy-wx").status_code == 200
    assert len(calls) == before


def test_managed_wechat_non_root_uninstall_reclaims_ownership_before_rmtree(tmp_path, monkeypatch):
    monkeypatch.setenv("PCA_WECHAT_MANAGED_IMAGE", "local/mimicwx-with-qr")
    monkeypatch.setattr(wechat_mod.os, "geteuid", lambda: 1001, raising=False)
    monkeypatch.setattr(wechat_mod.os, "getegid", lambda: 1002, raising=False)
    chown_calls = []
    monkeypatch.setattr(wechat_mod.os, "chown", lambda *args: chown_calls.append(args), raising=False)
    calls = []
    owned_id = "e" * 12

    def docker(*args):
        calls.append(args)
        if args[0] == "image":
            return "sha256:nonroot-img"
        if args[0] == "run" and "id -u wechat" in args[-1]:
            return "1000\n1000"
        if args[0] == "port":
            return "127.0.0.1:39999"
        if args[0] == "ps":
            return owned_id
        if args[0] == "inspect" and args[2] == "{{.Image}}":
            return "sha256:nonroot-img"
        return ""

    monkeypatch.setattr(wechat_mod.WeChatChannelAdapter, "_docker", staticmethod(docker))
    state_dir = tmp_path / "wechat-nonroot"
    res = wechat_mod.WeChatChannelAdapter.provision_instance("wechat-nonroot", state_dir)
    assert res["base_url"] == "http://127.0.0.1:39999"
    assert chown_calls == []
    wechat_mod.WeChatChannelAdapter.remove_managed_instance(state_dir)
    assert not state_dir.exists()
    assert calls[-5:] == [
        ("ps", "-aq", "--filter", f"label=org.careeragent.wechat={state_dir}"),
        ("inspect", "--format", "{{.Image}}", owned_id),
        ("stop", "-t", "30", owned_id),
        ("run", "--rm", "--user", "0:0", "--entrypoint", "sh",
         "--mount", f"type=bind,source={state_dir},target=/cleanup",
         "sha256:nonroot-img", "-c", "chown -R 1001:1002 /cleanup"),
        ("rm", "-f", "-v", owned_id),
    ]


def test_login_challenge_returns_only_the_selected_containers_wechat_qr(client, mock_mimicwx, monkeypatch):
    mock_mimicwx.status_payload = {"status": "等待扫码", "db_available": False}
    for account_id in ("wx-a", "wx-b"):
        response = client.post("/api/channels", json={
            "driver": "wechat-channel", "id": account_id, "name": account_id,
            "config": {"base_url": mock_mimicwx.base_url},
        })
        assert response.status_code == 200, response.text

    monkeypatch.setenv("PCA_WECHAT_LOGIN_CONTAINERS", '{"wx-a":"mimicwx-a","wx-b":"mimicwx-b"}')
    calls = []
    payload = "http://weixin.qq.com/x/example-qr"

    def run(args, **kwargs):
        calls.append((args, kwargs))
        if args[:2] == ["docker", "port"]:
            stdout = f"127.0.0.1:{mock_mimicwx.port}\n"
        elif "/usr/bin/python3" in args:
            stdout = "[]"
        elif "import" in args:
            stdout = b"screen bytes"
        else:
            stdout = f"https://example.com/other\n{payload}\n".encode()
        return subprocess.CompletedProcess(args, 0, stdout=stdout, stderr=b"")

    monkeypatch.setattr(wechat_mod.subprocess, "run", run)
    response = client.post("/api/channels/wx-b/login-challenge")
    assert response.status_code == 200, response.text
    assert response.headers["Cache-Control"] == "no-store"
    assert response.json() == {"qr_payload": payload, "stage": "qr_ready", "actions": [],
                               "message": "用手机微信扫一扫", "status": "qr_pending"}
    assert len(calls) == 4
    assert all("mimicwx-b" in args and "mimicwx-a" not in args for args, _ in calls)
    assert calls[3][1]["input"] == b"screen bytes"
    assert payload not in client.get("/api/channels").text
    assert client.post("/api/channels/wx-b/disable").status_code == 200
    assert client.post("/api/channels/wx-b/login-challenge").status_code == 409
    assert len(calls) == 4


def test_ws_inbound_filtering_employee_binding_and_outbound(client, mock_mimicwx):
    # 显式绑定 AI 员工到 wx-main 账号
    agent = client.post("/api/agents", json={"name": "微信专职顾问", "channels": ["wx-main"]}).json()

    assert client.post("/api/channels", json={
        "driver": "wechat-channel",
        "id": "wx-main",
        "name": "微信主号",
        "config": {
            "base_url": mock_mimicwx.base_url,
            "api_token": "wx-secret-061",
            "allow_groups": False,
            "poll_interval_sec": 0.2,
        },
    }).status_code == 200

    adapter = client.state.channels.live_adapter("wx-main")
    assert adapter is not None
    assert _wait_until(lambda: adapter.health().get("ws_connected") is True, timeout=5.0)
    assert _wait_until(lambda: len(mock_mimicwx.history_requests) >= 1, timeout=3.0)

    now = int(time.time()) + 1

    # 1) 非 db_message 事件、outgoing、is_self、system、未允许的群聊、系统账号与公众号均应被过滤
    mock_mimicwx.push_ws({"type": "ping", "ts": now})
    mock_mimicwx.push_ws({"type": "status_change", "status": "已登录"})
    mock_mimicwx.push_ws({
        "type": "db_message",
        "message": _wx_msg("wx:ignore-out", direction="outgoing", create_time=now, parsed={"type": "Text", "data": {"text": "自己发出的"}}),
    })
    mock_mimicwx.push_ws({
        "type": "db_message",
        "message": _wx_msg("wx:ignore-self", direction="incoming", is_self=True, create_time=now, parsed={"type": "Text", "data": {"text": "is_self消息"}}),
    })
    mock_mimicwx.push_ws({
        "type": "db_message",
        "message": _wx_msg("wx:ignore-sys", direction="system", create_time=now, parsed={"type": "System", "data": {"text": "你已添加了对方"}}),
    })
    mock_mimicwx.push_ws({
        "type": "db_message",
        "message": _wx_msg(
            "wx:ignore-filehelper",
            conversation_id="filehelper",
            conversation_name="文件传输助手",
            sender_id="filehelper",
            sender_name="文件传输助手",
            create_time=now,
            parsed={"type": "Text", "data": {"text": "测试发给文件传输助手"}},
        ),
    })
    mock_mimicwx.push_ws({
        "type": "db_message",
        "message": _wx_msg(
            "wx:ignore-official",
            conversation_id="gh_3dfda90e39d6",
            conversation_name="微信支付",
            sender_id="gh_3dfda90e39d6",
            sender_name="微信支付",
            create_time=now,
            parsed={"type": "Text", "data": {"text": "收款通知"}},
        ),
    })
    mock_mimicwx.push_ws({
        "type": "db_message",
        "message": _wx_msg(
            "wx:ignore-grp",
            conversation_id="998877@chatroom",
            conversation_name="杭州骑手群",
            sender_id="wxid_member_1",
            sender_name="群成员",
            is_group=True,
            create_time=now,
            parsed={"type": "Text", "data": {"text": "群消息应被拦截"}},
        ),
    })

    # 2) 合法单聊入站（真实 MimicWX v0.6.1 Text + Voice + cursor 推进）
    mock_mimicwx.push_ws({
        "type": "db_message",
        "cursor": 201,
        "message": _wx_msg(
            "wx:live-1",
            conversation_id="wxid_rider_zhang",
            conversation_name="张骑手",
            sender_id="wxid_rider_zhang",
            sender_name="张骑手",
            create_time=now,
            parsed={"type": "Text", "data": {"text": "你好，杭州站还招全职吗？"}},
        ),
    })
    mock_mimicwx.push_ws({
        "type": "db_message",
        "cursor": 202,
        "message": _wx_msg(
            "wx:live-2",
            conversation_id="wxid_rider_zhang",
            conversation_name="张骑手",
            sender_id="wxid_rider_zhang",
            sender_name="张骑手",
            create_time=now + 1,
            parsed={"type": "Voice", "data": {"duration_ms": 2200, "transcript": "我自己有电瓶车"}},
        ),
    })

    assert _wait_until(
        lambda: len(client.get("/api/conversations", params={"account_id": "wx-main"}).json()) == 1
        and len(client.get(
            f"/api/contacts/{client.get('/api/conversations', params={'account_id': 'wx-main'}).json()[0]['contact_id']}/messages"
        ).json()) >= 2,
        timeout=5.0,
    )

    convs = client.get("/api/conversations", params={"account_id": "wx-main"}).json()
    assert len(convs) == 1
    cid = convs[0]["contact_id"]
    assert convs[0]["channel"] == "wechat"
    assert convs[0]["channel_account_id"] == "wx-main"
    assert convs[0]["agent_id"] == agent["id"]  # AI 员工显式绑定生效

    msgs = [m for m in client.get(f"/api/contacts/{cid}/messages").json() if m["role"] == "customer"]
    assert [m["text"] for m in msgs] == ["你好，杭州站还招全职吗？", "[语音] 我自己有电瓶车"]

    # 校验 WS db_message 携带的更高 cursor 已持久化到 state.json
    state_main = json.loads((client.tmp_root / "data" / "channel_sessions" / "wx-main" / "state.json").read_text(encoding="utf-8"))
    assert state_main["message_cursor"] == 202

    # 3) 出站文本（<sep> 拆气泡）+ 核实精确路由到 wxid_rider_zhang
    sent = client.post(f"/api/contacts/{cid}/messages", json={"text": "在招的！<sep>明天就能安排站长面试"}).json()
    assert len(sent) == 2
    assert [m["text"] for m in sent] == ["在招的！", "明天就能安排站长面试"]
    assert all(m["meta"]["account_id"] == "wx-main" and m["meta"]["delivery"] == "mimicwx" for m in sent)
    assert [c["body"]["conversation"] for c in mock_mimicwx.sent_texts] == ["wxid_rider_zhang", "wxid_rider_zhang"]
    assert [c["body"]["text"] for c in mock_mimicwx.sent_texts] == ["在招的！", "明天就能安排站长面试"]
    assert all(c["auth"] == "Bearer wx-secret-061" for c in mock_mimicwx.sent_texts)

    # 4) turn_version / control_version 中途打断，不得继续发出第二个气泡
    orig_deliver = adapter.deliver_text
    delivered_bubbles: list[str] = []

    def _interrupt_after_first(target: dict, text: str):
        receipt = orig_deliver(target, text)
        delivered_bubbles.append(text)
        if len(delivered_bubbles) == 1:
            client.state.store.set_status(cid, "human")
        return receipt

    adapter.deliver_text = _interrupt_after_first
    ch = client.state.channels.bound_channels("agent")["wx-main"]
    assert isinstance(ch, BoundAccountChannel)
    ch.turn_version = client.state.store.turn_version(cid)
    ch.control_version = client.state.store.control_version(cid)
    out_bubbles = ch.send_text(cid, "第一句<sep>被打断的第二句")
    assert len(out_bubbles) == 1
    assert delivered_bubbles == ["第一句"]
    adapter.deliver_text = orig_deliver

    # 5) send_file：合法小文件成功 + 超 1.5 MiB 拒绝（绝不发 HTTP 请求）
    ok_file = client.post(f"/api/contacts/{cid}/files", json={"path": "入职须知.pdf", "caption": "请查收须知"})
    assert ok_file.status_code == 200, ok_file.text
    assert ok_file.json()["kind"] == "file"
    assert len(mock_mimicwx.sent_files) == 1
    file_req = mock_mimicwx.sent_files[0]["body"]
    assert file_req["conversation"] == "wxid_rider_zhang"
    assert file_req["name"] == "入职须知.pdf"
    assert base64.b64decode(file_req["file"]) == b"%PDF-1.4 wechat-small-doc"

    big_file = client.post(f"/api/contacts/{cid}/files", json={"path": "超大附件.bin"})
    assert big_file.status_code == 502
    assert "1,500,000" in big_file.json()["detail"] or "1500000" in big_file.json()["detail"]
    assert len(mock_mimicwx.sent_files) == 1  # 未发出 HTTP 请求

    # 6) send_map_location -> 文本发送 + Store 记录 kind="location"
    jobs = client.get("/api/jobs").json()
    job_with_loc = next(j for j in jobs if j.get("location"))
    before_send_cnt = len(mock_mimicwx.sent_texts)
    loc = client.post(
        "/api/tools/send_map_location",
        json={"arguments": {"job_id": job_with_loc["id"]}, "contact_id": cid},
    ).json()
    assert loc["ok"] is True
    assert loc["result"]["delivery"] == "channel"
    assert len(mock_mimicwx.sent_texts) == before_send_cnt + 1
    loc_text = mock_mimicwx.sent_texts[-1]["body"]["text"]
    assert "https://uri.amap.com/marker?" in loc_text
    assert loc["result"]["location_format"] == "text_link"
    stored_loc = [m for m in client.get(f"/api/contacts/{cid}/messages").json() if m["kind"] == "location"]
    assert len(stored_loc) == 1 and stored_loc[0]["meta"]["account_id"] == "wx-main"
    assert stored_loc[0]["meta"]["location_format"] == "text_link"

    # 7) 发送超时绝不盲目重试
    before_timeout_cnt = len(mock_mimicwx.sent_texts)
    mock_mimicwx.send_delay_sec = 0.5
    adapter._http.timeout = httpx.Timeout(0.1)
    try:
        timeout_res = client.post(f"/api/contacts/{cid}/messages", json={"text": "超时测试"})
        assert timeout_res.status_code == 502
        assert "超时" in timeout_res.json()["detail"]
        time.sleep(0.6)
        assert len(mock_mimicwx.sent_texts) == before_timeout_cnt + 1  # 仅发过一次，无重试
    finally:
        mock_mimicwx.send_delay_sec = 0.0
        adapter._http.timeout = httpx.Timeout(20.0)


def test_reconnect_history_pagination_empty_page_ws_buffer_dedup_and_groups(client, mock_mimicwx):
    # 预先写入一个已知位点，模拟已运行账号重连补拉
    sess_dir = client.tmp_root / "data" / "channel_sessions" / "wx-grp"
    sess_dir.mkdir(parents=True, exist_ok=True)
    base_ts = int(time.time()) - 100
    (sess_dir / "state.json").write_text(
        json.dumps({
            "initialized_at": base_ts - 50,
            "checkpoint_time": base_ts,
            "message_cursor": 100,
            "recent_message_ids": ["wx:already-seen"],
        }),
        encoding="utf-8",
    )

    # 构造带空页但 has_more=True 的分页历史：
    # offset=0 -> messages=[], has_more=True, next_offset=100
    # offset=100 -> messages=[already-seen, missed-1, overlap-ws], has_more=False, next_offset=200
    msg_seen = _wx_msg("wx:already-seen", create_time=base_ts + 1, parsed={"type": "Text", "data": {"text": "旧重复消息"}})
    msg_missed = _wx_msg(
        "wx:missed-1",
        conversation_id="888888@chatroom",
        conversation_name="杭州骑手招聘群",
        sender_id="wxid_grp_u1",
        sender_name="林师傅",
        is_group=True,
        create_time=base_ts + 20,
        parsed={"type": "Text", "data": {"text": "断线期间群里问一下待遇"}},
    )
    msg_overlap = _wx_msg(
        "wx:overlap-ws",
        conversation_id="wxid_rider_overlap",
        conversation_name="周师傅",
        sender_id="wxid_rider_overlap",
        sender_name="周师傅",
        create_time=base_ts + 35,
        parsed={"type": "Text", "data": {"text": "WS与历史重叠消息"}},
    )
    mock_mimicwx.history_pages = {
        0: {"messages": [], "has_more": True, "next_offset": 100},
        100: {"messages": [msg_seen, msg_missed, msg_overlap], "has_more": False, "next_offset": 200},
    }
    mock_mimicwx.history_delay_sec = 0.25  # 让补拉进行中时 WS 先收到 overlap 帧

    assert client.post("/api/channels", json={
        "driver": "wechat-channel",
        "id": "wx-grp",
        "name": "微信群聊测试号",
        "config": {
            "base_url": mock_mimicwx.base_url,
            "api_token": "wx-secret-061",
            "allow_groups": True,
            "history_overlap_sec": 30,
            "poll_interval_sec": 0.2,
        },
    }).status_code == 200

    adapter = client.state.channels.live_adapter("wx-grp")
    assert adapter is not None
    assert _wait_until(lambda: len(mock_mimicwx.ws_connections) >= 1, timeout=5.0)
    # 趁历史补拉还在延迟中，通过 WS 推送同一条 wx:overlap-ws，验证缓冲 + 去重只落库一次
    mock_mimicwx.push_ws({"type": "db_message", "message": msg_overlap})

    assert _wait_until(lambda: len(mock_mimicwx.history_requests) >= 2, timeout=5.0)
    assert _wait_until(
        lambda: len(client.get("/api/conversations", params={"account_id": "wx-grp"}).json()) == 2,
        timeout=5.0,
    )

    # 校验 since 保持固定且 offset 正确从 0 -> 100 推进（未在空页提前终止）
    req0, req1 = mock_mimicwx.history_requests[0], mock_mimicwx.history_requests[1]
    assert req0["since"] == req1["since"] == base_ts - 30
    assert req0["offset"] == 0 and req1["offset"] == 100

    # 校验已读重复未入库，重叠消息只入库一次，群聊消息成功入库且出站发回群 conversation_id
    convs = client.get("/api/conversations", params={"account_id": "wx-grp"}).json()
    all_customer_texts = []
    grp_cid = None
    for c in convs:
        c_msgs = [m for m in client.get(f"/api/contacts/{c['contact_id']}/messages").json() if m["role"] == "customer"]
        for m in c_msgs:
            all_customer_texts.append(m["text"])
            if m["text"] == "断线期间群里问一下待遇":
                grp_cid = c["contact_id"]
    assert sorted(all_customer_texts) == sorted(["断线期间群里问一下待遇", "WS与历史重叠消息"])
    assert grp_cid is not None

    # 持久化位点在 has_more == false 后推进到了 base_ts + 35
    saved = json.loads((sess_dir / "state.json").read_text(encoding="utf-8"))
    assert saved["checkpoint_time"] == base_ts + 35
    assert "wx:missed-1" in saved["recent_message_ids"]
    assert "wx:overlap-ws" in saved["recent_message_ids"]

    # 回复群聊会话 -> 目标必须为 888888@chatroom
    assert client.post(f"/api/contacts/{grp_cid}/messages", json={"text": "群里回复：月薪 8000+"}).status_code == 200
    assert mock_mimicwx.sent_texts[-1]["body"]["conversation"] == "888888@chatroom"


def test_ws_failure_falls_back_to_polling_and_no_auth_mode(client):
    # 无鉴权模式（api_token 为空）+ WS 拒绝连接 -> 自动降级到轮询 /messages/history 与 /messages
    srv = MockMimicWXServer(token="")
    srv.ws_fail_connect = True
    srv.history_status_code = 503  # 触发环形缓冲 /messages 回退
    srv.start()
    try:
        assert client.post("/api/channels", json={
            "driver": "wechat-channel",
            "id": "wx-noauth",
            "name": "微信无鉴权回退号",
            "config": {
                "base_url": srv.base_url,
                "poll_interval_sec": 0.2,
            },
        }).status_code == 200

        # 放入一条比冷启动稍晚的消息到环形缓冲
        now = int(time.time()) + 2
        srv.ring_cursor = 129
        srv.ring_messages = [{
            **_wx_msg(
                "wx:ring-1",
                conversation_id="wxid_ring_u1",
                conversation_name="孙师傅",
                sender_id="wxid_ring_u1",
                sender_name="孙师傅",
                create_time=now,
                parsed={"type": "Text", "data": {"text": "轮询回退收到的消息"}},
            ),
            "cursor": 129,
        }]

        assert _wait_until(
            lambda: len(client.get("/api/conversations", params={"account_id": "wx-noauth"}).json()) == 1,
            timeout=6.0,
        )
        # 验证未发送 Authorization 头
        assert all(r["auth"] is None for r in srv.history_requests)
        assert len(srv.ring_requests) >= 1
        cid = client.get("/api/conversations", params={"account_id": "wx-noauth"}).json()[0]["contact_id"]
        assert client.post(f"/api/contacts/{cid}/messages", json={"text": "回退模式下仍可回复"}).status_code == 200
        assert srv.sent_texts[-1]["auth"] is None
    finally:
        srv.stop()


def test_outbound_self_echo_suppression_via_history_catchup(client, mock_mimicwx):
    """MimicWX /messages/history 把我方已送达回复（status=2）误标为 is_self=false, direction=incoming 与新 wx:<server_id> 时，必须被抑制且不误伤真实客户消息。"""
    assert client.post("/api/channels", json={
        "driver": "wechat-channel",
        "id": "wx-echo",
        "name": "微信防回环测试号",
        "config": {
            "base_url": mock_mimicwx.base_url,
            "api_token": "wx-secret-061",
            "allow_groups": False,
            "poll_interval_sec": 0.2,
        },
    }).status_code == 200

    adapter = client.state.channels.live_adapter("wx-echo")
    assert adapter is not None
    assert _wait_until(lambda: adapter.health().get("ws_connected") is True, timeout=5.0)
    assert _wait_until(lambda: len(mock_mimicwx.history_requests) >= 1, timeout=3.0)

    now = int(time.time()) + 1
    # 1) 真实客户发来首条咨询
    mock_mimicwx.push_ws({
        "type": "db_message",
        "message": _wx_msg(
            "wx:cust-1",
            conversation_id="wxid_rider_echo",
            conversation_name="陈师傅",
            sender_id="wxid_rider_echo",
            sender_name="陈师傅",
            create_time=now,
            parsed={"type": "Text", "data": {"text": "请问有宿舍吗？"}},
        ),
    })
    assert _wait_until(
        lambda: len(client.get("/api/conversations", params={"account_id": "wx-echo"}).json()) == 1,
        timeout=5.0,
    )
    cid = client.get("/api/conversations", params={"account_id": "wx-echo"}).json()[0]["contact_id"]

    # 2) 我方回复两段 <sep> 气泡
    res = client.post(f"/api/contacts/{cid}/messages", json={"text": "有宿舍的哈！<sep>就在站点附近，走路五分钟"})
    assert res.status_code == 200
    assert len(mock_mimicwx.sent_texts) == 2

    state_file = client.tmp_root / "data" / "channel_sessions" / "wx-echo" / "state.json"
    state_after_send = json.loads(state_file.read_text(encoding="utf-8"))
    assert len(state_after_send["outbound_echoes"]) == 2

    # 3) 模拟 MimicWX /messages/history 补拉返回我方刚发的 2 条消息，但被误标为 is_self=False, direction="incoming" 且换了新 wx:<server_id>
    #    同时夹杂一条真实客户新回复
    echo_ts = int(time.time())
    mock_mimicwx.history_messages = [
        _wx_msg(
            "wx:server-echo-9001",
            conversation_id="wxid_rider_echo",
            conversation_name="陈师傅",
            sender_id="wxid_rider_echo",
            sender_name="陈师傅",
            direction="incoming",
            is_self=False,
            create_time=echo_ts,
            parsed={"type": "Text", "data": {"text": "有宿舍的哈！"}},
        ),
        _wx_msg(
            "wx:server-echo-9002",
            conversation_id="wxid_rider_echo",
            conversation_name="陈师傅",
            sender_id="wxid_rider_echo",
            sender_name="陈师傅",
            direction="incoming",
            is_self=False,
            create_time=echo_ts + 1,
            parsed={"type": "Text", "data": {"text": "就在站点附近，走路五分钟"}},
        ),
        _wx_msg(
            "wx:cust-real-2",
            conversation_id="wxid_rider_echo",
            conversation_name="陈师傅",
            sender_id="wxid_rider_echo",
            sender_name="陈师傅",
            direction="incoming",
            is_self=False,
            create_time=echo_ts + 2,
            parsed={"type": "Text", "data": {"text": "那太好了，明天能去看看吗"}},
        ),
    ]
    assert adapter._sync_history_catchup() is True

    # 校验：2 条自回声均被拦截，仅真实客户消息入库，且回声 server_id 已写入 recent_message_ids、echo 条目已消费
    cust_msgs = [m["text"] for m in client.get(f"/api/contacts/{cid}/messages").json() if m["role"] == "customer"]
    assert cust_msgs == ["请问有宿舍吗？", "那太好了，明天能去看看吗"]
    state_after_catchup = json.loads(state_file.read_text(encoding="utf-8"))
    assert state_after_catchup["outbound_echoes"] == []
    assert "wx:server-echo-9001" in state_after_catchup["recent_message_ids"]
    assert "wx:server-echo-9002" in state_after_catchup["recent_message_ids"]


def test_multibubble_sep_delivery_makes_separate_requests_with_delay(client, mock_mimicwx, monkeypatch):
    """验证 BoundAccountChannel + deliver_text 对 <sep> 多气泡逐条调用 WeChatChannelAdapter.deliver_text 并在气泡间停顿。"""
    assert client.post("/api/channels", json={
        "driver": "wechat-channel",
        "id": "wx-multi",
        "name": "微信多气泡测试号",
        "config": {
            "base_url": mock_mimicwx.base_url,
            "api_token": "wx-secret-061",
            "poll_interval_sec": 0.2,
        },
    }).status_code == 200

    adapter = client.state.channels.live_adapter("wx-multi")
    assert adapter is not None
    assert _wait_until(lambda: adapter.health().get("ws_connected") is True, timeout=5.0)
    assert _wait_until(lambda: len(mock_mimicwx.history_requests) >= 1, timeout=3.0)

    mock_mimicwx.push_ws({
        "type": "db_message",
        "message": _wx_msg(
            "wx:multi-in-1",
            conversation_id="wxid_rider_multi",
            conversation_name="吴师傅",
            sender_id="wxid_rider_multi",
            sender_name="吴师傅",
            create_time=int(time.time()) + 1,
            parsed={"type": "Text", "data": {"text": "晚班怎么算钱呀"}},
        ),
    })
    assert _wait_until(
        lambda: len(client.get("/api/conversations", params={"account_id": "wx-multi"}).json()) == 1,
        timeout=5.0,
    )
    cid = client.get("/api/conversations", params={"account_id": "wx-multi"}).json()[0]["contact_id"]

    sleeps: list[float] = []
    monkeypatch.setattr("core.reply_delivery.time.sleep", lambda sec: sleeps.append(sec))

    ch = client.state.channels.bound_channels("agent")["wx-multi"]
    assert isinstance(ch, BoundAccountChannel)
    sent = deliver_text(ch, cid, "晚班单价会高一点嘞<sep>夜宵补贴每单额外加 1.5 到 3 块<sep>你平时几点方便跑？", delay=0.5)
    assert len(sent) == 3
    assert [c["body"]["text"] for c in mock_mimicwx.sent_texts] == [
        "晚班单价会高一点嘞",
        "夜宵补贴每单额外加 1.5 到 3 块",
        "你平时几点方便跑？",
    ]
    assert [c["body"]["conversation"] for c in mock_mimicwx.sent_texts] == ["wxid_rider_multi"] * 3
    assert len(sleeps) == 2 and all(s > 0 for s in sleeps)


def test_reply_rhythm_env_override(monkeypatch):
    """验证默认暂停，显式激活率和 settings 可以覆盖。"""
    monkeypatch.delenv("PCA_REPLY_RHYTHM_RATE", raising=False)
    assert resolve_reply_rhythm_settings() == ReplyRhythmSettings(enabled=False, activation_rate=0.0)

    query = "请问你们站点晚班兼职一般怎么排班，自己没车的话怎么解决？"

    monkeypatch.setenv("PCA_REPLY_RHYTHM_RATE", "1.0")
    assert resolve_reply_rhythm_settings().activation_rate == 1.0
    assert should_activate_reply_rhythm(agent_id="xiaoqi", contact_id="r1", turn_key="m1", query=query) is True
    directive = build_reply_rhythm(agent_id="xiaoqi", contact_id="r1", turn_key="m1", query=query)
    assert "send_message" in directive and "<sep>" not in directive

    monkeypatch.setenv("PCA_REPLY_RHYTHM_RATE", "0.0")
    assert resolve_reply_rhythm_settings().enabled is False
    assert should_activate_reply_rhythm(agent_id="xiaoqi", contact_id="r1", turn_key="m1", query=query) is False
    assert build_reply_rhythm(agent_id="xiaoqi", contact_id="r1", turn_key="m1", query=query) == ""

    monkeypatch.setenv("PCA_REPLY_RHYTHM_RATE", "0.65")
    assert resolve_reply_rhythm_settings().activation_rate == 0.65
    hits = sum(
        should_activate_reply_rhythm(agent_id="xiaoqi", contact_id="r1", turn_key=f"turn-{i}", query=query)
        for i in range(200)
    )
    assert 100 <= hits <= 160

    # 显式 settings 始终优先于环境变量
    explicit_off = ReplyRhythmSettings(activation_rate=0.0)
    assert resolve_reply_rhythm_settings(explicit_off).activation_rate == 0.0
    assert should_activate_reply_rhythm(
        agent_id="xiaoqi", contact_id="r1", turn_key="turn-1", query=query, settings=explicit_off
    ) is False

    # 非法值回退默认暂停
    monkeypatch.setenv("PCA_REPLY_RHYTHM_RATE", "not-a-number")
    assert resolve_reply_rhythm_settings() == ReplyRhythmSettings(enabled=False, activation_rate=0.0)
    monkeypatch.setenv("PCA_REPLY_RHYTHM_RATE", "1.8")
    assert resolve_reply_rhythm_settings() == ReplyRhythmSettings(enabled=False, activation_rate=0.0)


def _widgets(labels=(), buttons=(), *, win=None):
    extra = {} if win is None else {"win": win}
    return ([dict(role="label", name=text, **extra) for text in labels] +
            [dict(role="push button", name=text, bounds=[10 + 20 * i, 30, 15, 9], **extra)
             for i, text in enumerate(buttons)])


RISK_NOTICE = "账号状态异常，本次登录已失效。请尝试重新登录，并根据弹窗提示操作。"
QUICK_LOGIN_UI = _widgets(["当前登录用户黄十七"], ["登录", "切换账号"], win=0)
RISK_UI = QUICK_LOGIN_UI + _widgets(["提示", RISK_NOTICE], ["我知道了"], win=1)


@pytest.mark.parametrize("widgets, stage, actions", [
    (RISK_UI, "risk_notice", ["switch_to_qr", "dismiss_notice"]),
    (_widgets(["限制登录"], ["确定"], win=1), "risk_notice", ["dismiss_notice"]),
    # Blocker #1: safety verification MUST beat risk_notice even when risk text and 确定 are both visible
    (_widgets([RISK_NOTICE, "安全验证"], ["确定"], win=1), "verify", []),
    # Blocker #1: notice and button in different windows MUST NOT form a clickable risk_notice
    (_widgets([RISK_NOTICE], [], win=1) + _widgets([], ["确定"], win=2), None, []),
    (QUICK_LOGIN_UI + _widgets(["请在手机上完成验证"], win=1), "verify", []),
    (_widgets(["扫码成功"], win=0), "confirm_on_phone", []),
    (_widgets(["二维码已失效"], ["刷新"], win=0), "qr_expired", ["refresh_qr"]),
    (_widgets(["二维码已失效"], [], win=0), "qr_expired", []),
    (_widgets(buttons=["重新扫码"], win=0), "qr_expired", ["refresh_qr"]),
    (QUICK_LOGIN_UI, "quick_login", ["quick_login", "switch_to_qr"]),
    ([], None, []),
])
def test_classify_wechat_ui(widgets, stage, actions):
    result = wechat_mod._classify_wechat_ui(widgets)
    if stage is None:
        assert result is None
        return
    assert result["stage"] == stage and result["actions"] == actions
    if stage == "quick_login":
        assert result["nickname"] == "黄十七"
    else:
        assert "nickname" not in result
    if widgets == RISK_UI:
        assert result["notice"] == RISK_NOTICE


@pytest.fixture()
def login_account(client, mock_mimicwx, monkeypatch):
    mock_mimicwx.status_payload = {"status": "等待扫码", "db_available": False}
    response = client.post("/api/channels", json={
        "driver": "wechat-channel", "id": "wx-login", "name": "登录测试",
        "config": {"base_url": mock_mimicwx.base_url},
    })
    assert response.status_code == 200
    monkeypatch.setenv("PCA_WECHAT_LOGIN_CONTAINERS", '{"wx-login":"wechat-test"}')
    adapter = client.state.channels.live_adapter("wx-login")
    orig_docker = adapter._docker

    def _docker_with_port(*args):
        if args[:2] == ("port", "wechat-test"):
            return f"127.0.0.1:{mock_mimicwx.port}"
        return orig_docker(*args)

    monkeypatch.setattr(adapter, "_docker", _docker_with_port)
    return adapter


@pytest.mark.parametrize("action, screens, expected_clicks", [
    ("dismiss_notice", [RISK_UI], [("wechat-test", "risk_notice", ("我知道了", "确定"))]),
    ("quick_login", [QUICK_LOGIN_UI], [("wechat-test", "quick_login", ("登录",))]),
    ("switch_to_qr", [QUICK_LOGIN_UI], [("wechat-test", "quick_login", ("切换账号",))]),
    ("switch_to_qr", [RISK_UI, QUICK_LOGIN_UI], [("wechat-test", "risk_notice", ("我知道了", "确定")), ("wechat-test", "quick_login", ("切换账号",))]),
    ("refresh_qr", [_widgets(["点击刷新"], ["刷新"], win=0)], [("wechat-test", "qr_expired", ("重新扫码", "刷新"))]),
])
def test_login_action_clicks_and_returns_fresh_challenge(client, login_account, mock_mimicwx, monkeypatch, action, screens, expected_clicks):
    observations = iter([*screens, _widgets(["请在手机上确认"], win=0)])
    monkeypatch.setattr(login_account, "_observe_wechat_ui", lambda _: next(observations))
    calls = []
    monkeypatch.setattr(login_account, "_exec_verified_click", lambda c, stage, names: calls.append((c, stage, names)))
    url = "/api/channels/wx-login/login-action"
    response = client.post(url, json={"action": action})
    assert response.status_code == 200, response.text
    assert response.json()["stage"] == "confirm_on_phone"
    assert "_action_win" not in response.json()
    assert response.headers["Cache-Control"] == "no-store"
    assert calls == expected_clicks
    if action == "switch_to_qr":
        login_account._last_login_action -= 4
    limited = client.post(url, json={"action": action})
    assert limited.headers["Cache-Control"] == "no-store"
    assert limited.status_code == 409
    assert "操作过于频繁" in limited.json()["detail"]
    assert calls == expected_clicks


def test_login_action_rejects_invalid_or_unavailable_targets(client, login_account, monkeypatch, mock_mimicwx):
    url = "/api/channels/wx-login/login-action"
    assert client.post("/api/channels/missing/login-action", json={"action": "quick_login"}).status_code == 404
    assert client.post(url, json={"action": "click_anything"}).status_code == 422
    monkeypatch.setattr(login_account, "_observe_wechat_ui", lambda _: _widgets(["安全验证"], ["登录"], win=1))
    assert client.post(url, json={"action": "quick_login"}).status_code == 409
    monkeypatch.delenv("PCA_WECHAT_LOGIN_CONTAINERS")
    assert client.post(url, json={"action": "dismiss_notice"}).status_code == 409
    monkeypatch.setenv("PCA_WECHAT_LOGIN_CONTAINERS", '{"wx-login":"wechat-test"}')
    mock_mimicwx.status_payload = {"status": "已登录", "db_available": False}
    assert client.post(url, json={"action": "quick_login"}).status_code == 409
    assert client.post(url.replace("action", "challenge")).json()["stage"] == "syncing"
    mock_mimicwx.status_payload["db_available"] = True
    assert client.post(url.replace("action", "challenge")).json()["stage"] == "connected"
    mock_mimicwx.status_payload["status"] = "等待扫码"
    monkeypatch.setattr(login_account, "_observe_wechat_ui", lambda _: QUICK_LOGIN_UI)

    def fail_click(*args, **kwargs):
        return subprocess.CompletedProcess(args[0], 1, stdout="", stderr="err")
    monkeypatch.setattr(wechat_mod.subprocess, "run", fail_click)
    assert client.post(url, json={"action": "quick_login"}).status_code == 502
    # Atomic in-container conflict (exit 3, e.g. occluded or verify popup appeared) -> 409
    login_account._last_login_action = float("-inf")
    monkeypatch.setattr(wechat_mod.subprocess, "run", lambda *args, **kwargs: subprocess.CompletedProcess(args[0], 3, stdout="CONFLICT:occluded\n", stderr=""))
    assert client.post(url, json={"action": "quick_login"}).status_code == 409
    assert client.post("/api/channels/wx-login/disable").status_code == 200
    assert client.post(url, json={"action": "quick_login"}).status_code == 409


def test_managed_startup_probe_expiry(client, login_account, monkeypatch):
    login_account.config["managed_container"] = "wechat-test"
    def offline(*args, **kwargs):
        raise httpx.ConnectError("offline")
    monkeypatch.setattr(login_account._http, "get", offline)
    started = datetime.now(timezone.utc)
    monkeypatch.setattr(login_account, "_docker", lambda *args:
                        "running" if args[2] == "{{.State.Status}}" else started.isoformat())
    challenge = client.post("/api/channels/wx-login/login-challenge").json()
    assert (challenge["status"], challenge["stage"]) == ("connecting", "starting")
    assert login_account.health()["error"] is None
    assert login_account.state().error is None
    started = started.replace(year=2000)
    login_account._startup_inspected_at -= 2
    challenge = client.post("/api/channels/wx-login/login-challenge").json()
    assert (challenge["status"], challenge["stage"]) == ("error", "unavailable")
    assert login_account.state().error


def test_image_user_ids_refresh_when_tag_changes(monkeypatch):
    adapter = wechat_mod.WeChatChannelAdapter
    monkeypatch.setattr(adapter, "_image_ids_cache", {})
    runs = []
    image_id = "first"
    def docker(*args):
        if args[0] == "image":
            return image_id
        runs.append(args)
        return "1009\n1010" if image_id == "first" else "not-a-uid"
    monkeypatch.setattr(adapter, "_docker", staticmethod(docker))
    assert adapter._image_user_ids("local/image") == (1009, 1010)
    assert adapter._image_user_ids("local/image") == (1009, 1010)
    assert len(runs) == 1
    image_id = "second"
    assert adapter._image_user_ids("local/image") == (1000, 1000)
    assert len(runs) == 2


def test_challenge_without_qr_bounds_starting_to_grace_period(login_account, mock_mimicwx, monkeypatch):
    monkeypatch.setattr(login_account, "_read_qr", lambda _: None)
    monkeypatch.setattr(login_account, "_observe_wechat_ui", lambda _: [])
    # Blocker #5: empty AT-SPI tree after grace period (or non-managed) MUST NOT stay in starting forever
    assert login_account.login_challenge()["stage"] == "unavailable"
    # Within managed startup grace -> returns starting
    monkeypatch.setattr(login_account, "_managed_startup_remaining", lambda: 15.0)
    assert login_account.login_challenge()["stage"] == "starting"
    # Once grace expires -> unavailable even if /status is still reachable and WeChat window disappeared
    monkeypatch.setattr(login_account, "_managed_startup_remaining", lambda: 0.0)
    expired = login_account.login_challenge()
    assert expired["stage"] == "unavailable"
    assert "微信登录窗口未就绪" in expired["message"]
    monkeypatch.setattr(login_account, "_observe_wechat_ui", lambda _: _widgets(["微信"], win=0))
    response = login_account.login_challenge()
    assert response == {"stage": "unavailable", "actions": [], "status": "qr_pending", "message": "等待微信显示二维码…"}
    login_account.config["novnc_url"] = "http://localhost:8080"
    assert "可在微信登录窗口刷新二维码" in login_account.login_challenge()["message"]


def test_switch_rechecks_verification_and_empty_stage_after_dismissing_notice(client, login_account, mock_mimicwx, monkeypatch):
    observations = iter([RISK_UI, QUICK_LOGIN_UI + _widgets(["安全验证"], win=1)])
    monkeypatch.setattr(login_account, "_observe_wechat_ui", lambda _: next(observations))
    clicks = []
    monkeypatch.setattr(login_account, "_exec_verified_click", lambda c, stage, names: clicks.append((c, stage, names)))
    response = client.post("/api/channels/wx-login/login-action", json={"action": "switch_to_qr"})
    assert response.status_code == 409
    assert len(clicks) == 1

    # Blocker #1: empty classification after dismiss MUST also abort before second click
    login_account._last_login_action = login_account._last_switch = float("-inf")
    observations2 = iter([RISK_UI, _widgets(["微信"], ["切换账号"], win=0)])
    monkeypatch.setattr(login_account, "_observe_wechat_ui", lambda _: next(observations2))
    clicks.clear()
    response2 = client.post("/api/channels/wx-login/login-action", json={"action": "switch_to_qr"})
    assert response2.status_code == 409
    assert len(clicks) == 1


def test_login_action_blocks_click_when_stopped_mid_flight(client, login_account, mock_mimicwx, monkeypatch):
    # Blocker #2: disabling/stopping while login_action is observing MUST prevent click
    clicks = []
    monkeypatch.setattr(login_account, "_exec_verified_click", lambda *args: clicks.append(args))

    def observe_then_stop(_container):
        login_account.stop()
        return QUICK_LOGIN_UI

    monkeypatch.setattr(login_account, "_observe_wechat_ui", observe_then_stop)
    response = client.post("/api/channels/wx-login/login-action", json={"action": "quick_login"})
    assert response.status_code == 409
    assert clicks == []


def test_port_binding_matches_rejects_remote_host_on_wildcard():
    match = wechat_mod.WeChatChannelAdapter._port_binding_matches
    assert match("http://127.0.0.1:8899", "0.0.0.0:8899") is True
    assert match("http://localhost:8899", "0.0.0.0:8899") is True
    assert match("http://[::1]:8899", "[::]:8899") is True
    assert match("http://[::1]:8899", "0.0.0.0:8899") is False
    assert match("http://127.0.0.1:8899", "[::]:8899") is False
    assert match("http://192.168.1.99:8899", "0.0.0.0:8899") is False
    assert match("http://evil.example.com:8899", "0.0.0.0:8899") is False
    assert match("http://100.66.156.60:8899", "100.66.156.60:8899") is True


def test_login_target_binding_rejects_mismatched_port_or_admin_base_url(client, login_account, mock_mimicwx, monkeypatch):
    # Blocker #3: container published on a different port than base_url MUST block observation & clicks
    observed = []
    monkeypatch.setattr(login_account, "_observe_wechat_ui", lambda c: observed.append(c) or QUICK_LOGIN_UI)
    monkeypatch.setattr(login_account, "_docker", lambda *args: "127.0.0.1:59999" if args[:2] == ("port", "wechat-test") else "")
    ch = client.post("/api/channels/wx-login/login-challenge")
    assert ch.status_code == 200
    assert ch.json()["stage"] == "unavailable"
    assert "不匹配" in ch.json()["message"]
    assert observed == []
    act = client.post("/api/channels/wx-login/login-action", json={"action": "quick_login"})
    assert act.status_code == 409
    assert observed == []

    # Explicit admin object binding mismatch
    monkeypatch.setenv("PCA_WECHAT_LOGIN_CONTAINERS", json.dumps({
        "wx-login": {"container": "wechat-test", "base_url": "http://127.0.0.1:59999"},
    }))
    monkeypatch.setattr(login_account, "_docker", lambda *args: f"127.0.0.1:{mock_mimicwx.port}" if args[:2] == ("port", "wechat-test") else "")
    assert client.post("/api/channels/wx-login/login-action", json={"action": "quick_login"}).status_code == 409
    assert observed == []


def test_atomic_verified_click_blocks_occluded_and_verify_windows():
    # Execute _ATSPI_OBSERVER's verified_click logic directly with mocked observe_with_windows & subprocess.run
    script = wechat_mod._ATSPI_OBSERVER.rsplit("\nif len(sys.argv)", 1)[0]
    ns: dict[str, Any] = {}
    exec(compile(script.replace("import dbus\nfrom dbus.bus import BusConnection\n", "dbus = None\nBusConnection = None\n"), "<atspi>", "exec"), ns)
    clicked = []
    ns["subprocess"] = type("S", (), {"run": staticmethod(lambda cmd, **kw: clicked.append(cmd))})

    # 1) Normal unoccluded risk_notice in win=1 clicks win=1's button (250, 320), NOT decoy in win=0
    mixed = (
        [dict(role="push button", name="确定", bounds=[10, 10, 20, 20], win=0)]
        + _widgets(["提示", RISK_NOTICE], ["确定"], win=1)
    )
    mixed[-1]["bounds"] = [200, 300, 100, 40]
    ns["observe_with_windows"] = lambda: (mixed, {0: [0, 0, 280, 380], 1: [180, 250, 160, 120]})
    ns["verified_click"]("risk_notice", ["我知道了", "确定"])
    assert clicked == [["xdotool", "mousemove", "--sync", "250", "320", "click", "1"]]

    # 2) Occluding overlay window win=2 covering (250, 320) MUST abort with exit 3 and NOT click
    clicked.clear()
    ns["observe_with_windows"] = lambda: (mixed, {0: [0, 0, 280, 380], 1: [180, 250, 160, 120], 2: [200, 280, 120, 100]})
    with pytest.raises(SystemExit) as exc:
        ns["verified_click"]("risk_notice", ["我知道了", "确定"])
    assert exc.value.code == 3
    assert clicked == []

    # 3) Safety verification popup appearing right before click MUST abort with exit 3 and NOT click
    ns["observe_with_windows"] = lambda: (mixed + _widgets(["安全验证"], win=2), {1: [180, 250, 160, 120]})
    with pytest.raises(SystemExit) as exc2:
        ns["verified_click"]("risk_notice", ["我知道了", "确定"])
    assert exc2.value.code == 3
    assert clicked == []


def test_login_action_rejects_readonly_session(client, login_account):
    pairing = client.post("/api/auth/pairings", json={"scopes": ["read"]})
    assert pairing.status_code == 200, pairing.text
    exchanged = client.post("/api/auth/pair", json={"code": pairing.json()["code"], "client_label": "readonly-viewer"})
    assert exchanged.status_code == 200, exchanged.text
    assert exchanged.json()["scopes"] == ["read"]
    headers = {"Authorization": f"Bearer {exchanged.json()['token']}"}
    for path, body in (
        ("/api/channels/wx-login/login-challenge", None),
        ("/api/channels/wx-login/login-action", {"action": "quick_login"}),
    ):
        res = client.post(path, json=body, headers=headers)
        assert res.status_code == 403
        assert res.headers["Cache-Control"] == "no-store"


def test_worker_uses_fixed_grace_interval_before_backoff(tmp_path, monkeypatch):
    adapter = wechat_mod.WeChatChannelAdapter(account_id="wx-boot", name="微信", config={},
                                              session_dir=tmp_path, store=None, workspace=None)
    probes = iter([{"starting": True}, {"starting": True}, {}, {}])
    monkeypatch.setattr(adapter, "probe_status", lambda **kwargs: next(probes))
    sleeps = []

    async def sleep(seconds):
        sleeps.append(seconds)
        if len(sleeps) == 4:
            adapter._stop_event.set()

    monkeypatch.setattr(adapter, "_sleep_interruptible", sleep)
    try:
        asyncio.run(adapter._worker_forever())
        assert sleeps == [1.5, 1.5, 1.0, 2.0]
    finally:
        adapter._http.close()


# ---- 本机原生微信纯 GUI 桥接（home_bridge）全链路与服务端防风控测试 ----


def test_home_bridge_create_secret_masking_and_device_binding_control(client, tmp_path):
    created = client.post("/api/channels", json={
        "driver": "wechat-channel",
        "id": "wx-home-1",
        "name": "主微信号（本机桥接）",
        "config": {"connection_mode": "home_bridge"},
    })
    assert created.status_code == 200, created.text
    acct = created.json()
    assert acct["config"]["connection_mode"] == "home_bridge"
    # bridge_token 必须自动生成、在公开接口中脱敏为 "***"、且不落明文到 channels.yaml
    assert acct["config"]["bridge_token"] == "***"
    assert acct["bridge_status"]["connected"] is False
    assert acct["bridge_status"]["bound_bridge_id"] == ""

    channels_yaml = (client.tmp_root / "workspace" / "channels.yaml").read_text(encoding="utf-8")
    assert "bridge_token" not in channels_yaml

    # login-challenge 返回明文一次性配置命令与令牌（受操作权限保护且带 no-store）
    chal_resp = client.post("/api/channels/wx-home-1/login-challenge")
    assert chal_resp.status_code == 200, chal_resp.text
    assert chal_resp.headers["Cache-Control"] == "no-store"
    chal = chal_resp.json()
    assert chal["stage"] == "waiting_bridge"
    token = chal["bridge"]["token"]
    assert len(token) >= 24
    assert token not in channels_yaml
    assert "wechat_gui_bridge.py" in chal["bridge"]["command_unix"]
    assert "wechat_gui_bridge.py" in chal["bridge"]["command_win"]

    # 未携带/错误令牌一律 401，且带 no-store
    bad = client.post("/api/channels/wx-home-1/bridge/poll", json={"bridge_id": "mac-mini-01", "timeout_sec": 0.1})
    assert bad.status_code == 401
    assert bad.headers["Cache-Control"] == "no-store"
    bad2 = client.post(
        "/api/channels/wx-home-1/bridge/poll",
        headers={"Authorization": "Bearer wrong-token"},
        json={"bridge_id": "mac-mini-01", "timeout_sec": 0.1},
    )
    assert bad2.status_code == 401

    # 非法 bridge_id 返回 400
    bad_id = client.post(
        "/api/channels/wx-home-1/bridge/poll",
        headers={"Authorization": f"Bearer {token}"},
        json={"bridge_id": "bad id with space!", "timeout_sec": 0.1},
    )
    assert bad_id.status_code == 400

    # 首台授权设备 Mac-mini 上线并自动锁定 bound_bridge_id
    auth_headers = {"Authorization": f"Bearer {token}"}
    poll1 = client.post(
        "/api/channels/wx-home-1/bridge/poll",
        headers=auth_headers,
        json={
            "bridge_id": "mac-mini-01",
            "host": "Mac-mini",
            "platform": "darwin-arm64",
            "gui_backend": "macos-ax",
            "wechat_status": "logged_in",
            "wechat_account": "黄十七",
            "wechat_version": "4.1.2",
            "timeout_sec": 0.1,
        },
    )
    assert poll1.status_code == 200, poll1.text
    assert poll1.json()["commands"] == []
    assert poll1.json()["policy"]["allow_groups"] is False

    info = client.get("/api/channels/wx-home-1").json()
    assert info["status"] == "connected"
    assert info["bridge_status"]["connected"] is True
    assert info["bridge_status"]["host"] == "Mac-mini"
    assert info["bridge_status"]["bound_bridge_id"] == "mac-mini-01"
    assert info["bridge_status"]["wechat_account"] == "黄十七"
    assert "token" not in info["bridge_status"]

    # 第二台设备试图用同一 token 接入时被拒绝（403），防止多端同时抢登微信触发风控
    second = client.post(
        "/api/channels/wx-home-1/bridge/poll",
        headers=auth_headers,
        json={"bridge_id": "legion-win-02", "host": "联想拯救者", "wechat_status": "logged_in", "timeout_sec": 0.1},
    )
    assert second.status_code == 403
    assert "解除绑定" in second.json()["error"]

    # 在控制台解除设备绑定后，新设备联想拯救者可以顺利接管
    unbind = client.post("/api/channels/wx-home-1/login-action", json={"action": "unbind_bridge"})
    assert unbind.status_code == 200, unbind.text
    assert unbind.json()["stage"] == "waiting_bridge"
    assert unbind.json()["bridge"]["bound_bridge_id"] == ""

    takeover = client.post(
        "/api/channels/wx-home-1/bridge/poll",
        headers=auth_headers,
        json={
            "bridge_id": "legion-win-02",
            "host": "联想拯救者",
            "platform": "windows-amd64",
            "gui_backend": "windows-uia",
            "wechat_status": "logged_in",
            "timeout_sec": 0.1,
        },
    )
    assert takeover.status_code == 200
    info2 = client.get("/api/channels/wx-home-1").json()
    assert info2["bridge_status"]["bound_bridge_id"] == "legion-win-02"
    assert info2["bridge_status"]["host"] == "联想拯救者"

    # 重置桥接令牌：旧令牌立即失效（401），新令牌立即生效
    rot = client.post("/api/channels/wx-home-1/login-action", json={"action": "rotate_token"})
    assert rot.status_code == 200
    new_token = rot.json()["bridge"]["token"]
    assert new_token != token
    old_try = client.post(
        "/api/channels/wx-home-1/bridge/poll",
        headers=auth_headers,
        json={"bridge_id": "legion-win-02", "timeout_sec": 0.1},
    )
    assert old_try.status_code == 401
    new_try = client.post(
        "/api/channels/wx-home-1/bridge/poll",
        headers={"Authorization": f"Bearer {new_token}"},
        json={"bridge_id": "legion-win-02", "host": "联想拯救者", "wechat_status": "logged_in", "timeout_sec": 0.1},
    )
    assert new_try.status_code == 200

    # 停用账号后：已鉴权桥接器收到 409（静默待机），未鉴权请求与不存在账号均返回 401（不泄露账号存在性/启停状态）
    assert client.post("/api/channels/wx-home-1/disable").status_code == 200
    paused = client.post(
        "/api/channels/wx-home-1/bridge/poll",
        headers={"Authorization": f"Bearer {new_token}"},
        json={"bridge_id": "legion-win-02", "timeout_sec": 0.1},
    )
    assert paused.status_code == 409
    unauth_disabled = client.post(
        "/api/channels/wx-home-1/bridge/poll",
        headers={"Authorization": "Bearer wrong-token"},
        json={"bridge_id": "legion-win-02", "timeout_sec": 0.1},
    )
    assert unauth_disabled.status_code == 401
    missing_acct = client.post(
        "/api/channels/wx-does-not-exist/bridge/poll",
        headers={"Authorization": f"Bearer {new_token}"},
        json={"bridge_id": "legion-win-02", "timeout_sec": 0.1},
    )
    assert missing_acct.status_code == 401

    # 重新启用并 logout 后，bound_bridge_id 必须落盘清空
    assert client.post("/api/channels/wx-home-1/enable").status_code == 200
    assert client.post("/api/channels/wx-home-1/logout").status_code == 200
    after_logout = client.get("/api/channels/wx-home-1").json()
    assert not after_logout["config"].get("bound_bridge_id")

    # MimicWX 账号调用 bridge 端点应返回 403
    mimic = client.post("/api/channels", json={
        "driver": "wechat-channel",
        "id": "wx-mimic-only",
        "name": "MimicWX 账号",
        "config": {"connection_mode": "mimicwx", "base_url": "http://127.0.0.1:19999"},
    })
    assert mimic.status_code == 200
    wrong_mode = client.post(
        "/api/channels/wx-mimic-only/bridge/poll",
        headers={"Authorization": f"Bearer {new_token}"},
        json={"bridge_id": "legion-win-02", "timeout_sec": 0.1},
    )
    assert wrong_mode.status_code == 403


def test_home_bridge_inbound_dedup_echo_and_outbound_delivery(client, tmp_path):
    created = client.post("/api/channels", json={
        "driver": "wechat-channel",
        "id": "wx-home-io",
        "name": "本机收发测试",
        "config": {
            "connection_mode": "home_bridge",
            "min_reply_delay_sec": 0,
            "max_reply_delay_sec": 0,
            "min_same_chat_gap_sec": 0,
            "allow_groups": False,
        },
    })
    assert created.status_code == 200, created.text
    token = client.post("/api/channels/wx-home-io/login-challenge").json()["bridge"]["token"]
    headers = {"Authorization": f"Bearer {token}"}
    base_hb = {"bridge_id": "mac-io-1", "host": "Mac-mini", "wechat_status": "logged_in"}

    # 上报批量入站：系统号、群聊（默认关）、正常私聊 + 重复消息
    in_resp = client.post("/api/channels/wx-home-io/bridge/inbound", headers=headers, json={
        **base_hb,
        "messages": [
            {"msg_id": "m-sys", "chat_name": "文件传输助手", "text": "系统消息"},
            {"msg_id": "m-grp", "chat_name": "杭州骑手群", "sender_name": "小李", "text": "群消息", "is_group": True},
            {"msg_id": "m-1", "chat_name": "张三", "sender_name": "张三", "text": "你好，请问站点在哪？"},
            {"msg_id": "m-1", "chat_name": "张三", "sender_name": "张三", "text": "你好，请问站点在哪？"},
        ],
    })
    assert in_resp.status_code == 200, in_resp.text
    assert in_resp.json()["accepted"] == 1
    assert in_resp.json()["ignored"] == 3

    # 确认联系人与消息入库
    convs = client.get("/api/conversations").json()
    zhangsan = next((c for c in convs if c["name"] == "张三"), None)
    assert zhangsan is not None

    # 并发测试出站文本 + 长轮询即时唤醒 + 回执 + 回声抑制
    adapter = client.state.channels.live_adapter("wx-home-io")
    assert adapter is not None
    assert adapter.probe_status()["logged_in"] is True
    assert adapter.health()["mode"] == "home_bridge"

    target = {"external_chat_id": "张三", "external_user_id": "张三"}
    receipt_holder: dict[str, Any] = {}

    def _send_text() -> None:
        receipt_holder["text"] = adapter.deliver_text(target, "站点在西湖区文三路 88 号")

    t = threading.Thread(target=_send_text, daemon=True)
    t.start()
    poll_res = client.post("/api/channels/wx-home-io/bridge/poll", headers=headers, json={**base_hb, "timeout_sec": 3.0})
    assert poll_res.status_code == 200
    cmds = poll_res.json()["commands"]
    assert len(cmds) == 1
    assert cmds[0]["kind"] == "send_text"
    assert cmds[0]["chat_name"] == "张三"
    assert cmds[0]["text"] == "站点在西湖区文三路 88 号"
    ack = client.post("/api/channels/wx-home-io/bridge/result", headers=headers, json={
        **base_hb,
        "cmd_id": cmds[0]["cmd_id"],
        "ok": True,
    })
    assert ack.status_code == 200 and ack.json()["matched"] is True
    t.join(timeout=5.0)
    assert receipt_holder["text"].ok is True
    assert receipt_holder["text"].delivery == "home_bridge"

    # 自发消息若被 GUI 读屏回采，应被回声抑制拦截
    echo_resp = client.post("/api/channels/wx-home-io/bridge/inbound", headers=headers, json={
        **base_hb,
        "messages": [{"msg_id": "m-echo-1", "chat_name": "张三", "text": "站点在西湖区文三路 88 号"}],
    })
    assert echo_resp.status_code == 200
    assert echo_resp.json()["accepted"] == 0
    assert echo_resp.json()["ignored"] == 1

    # 出站文件发送
    sample_file = tmp_path / "岗位介绍.txt"
    sample_file.write_bytes(b"hello rider")

    def _send_file() -> None:
        receipt_holder["file"] = adapter.deliver_file(target, sample_file, caption="请查收资料")

    tf = threading.Thread(target=_send_file, daemon=True)
    tf.start()
    poll_f = client.post("/api/channels/wx-home-io/bridge/poll", headers=headers, json={**base_hb, "timeout_sec": 3.0})
    cmds_f = poll_f.json()["commands"]
    assert len(cmds_f) == 1
    assert cmds_f[0]["kind"] == "send_file"
    assert cmds_f[0]["filename"] == "岗位介绍.txt"
    assert cmds_f[0]["caption"] == "请查收资料"
    client.post("/api/channels/wx-home-io/bridge/result", headers=headers, json={
        **base_hb,
        "cmd_id": cmds_f[0]["cmd_id"],
        "ok": True,
    })
    tf.join(timeout=5.0)
    assert receipt_holder["file"].ok is True

    # 当桥接器回报发送失败（例如会话标题核验不匹配），deliver_text 应抛 ChannelDeliveryError
    err_holder: list[Exception] = []

    def _send_fail() -> None:
        try:
            adapter.deliver_text(target, "不应该发送给错误联系人")
        except Exception as exc:
            err_holder.append(exc)

    te = threading.Thread(target=_send_fail, daemon=True)
    te.start()
    poll_e = client.post("/api/channels/wx-home-io/bridge/poll", headers=headers, json={**base_hb, "timeout_sec": 3.0})
    cmd_e = poll_e.json()["commands"][0]
    client.post("/api/channels/wx-home-io/bridge/result", headers=headers, json={
        **base_hb,
        "cmd_id": cmd_e["cmd_id"],
        "ok": False,
        "error": "发送前会话校验失败：期望「张三」，实际窗口为「李四」",
    })
    te.join(timeout=5.0)
    assert len(err_holder) == 1
    assert "会话校验失败" in str(err_holder[0])


def test_home_bridge_server_anti_risk_controls_and_mode_switch(client):
    # 1) 非法防风控参数校验拦截
    bad_delay = client.post("/api/channels", json={
        "driver": "wechat-channel",
        "id": "wx-bad-1",
        "name": "坏配置",
        "config": {"connection_mode": "home_bridge", "min_reply_delay_sec": 10, "max_reply_delay_sec": 2},
    })
    assert bad_delay.status_code in (400, 422)
    bad_qh = client.post("/api/channels", json={
        "driver": "wechat-channel",
        "id": "wx-bad-2",
        "name": "坏静默",
        "config": {"connection_mode": "home_bridge", "quiet_hours": "25:00-07:00"},
    })
    assert bad_qh.status_code in (400, 422)
    bad_rate = client.post("/api/channels", json={
        "driver": "wechat-channel",
        "id": "wx-bad-3",
        "name": "坏频控",
        "config": {"connection_mode": "home_bridge", "max_msgs_per_minute": 10, "max_msgs_per_hour": 5},
    })
    assert bad_rate.status_code in (400, 422)

    # 2) 创建限流测试账号：每小时上限 2 条
    created = client.post("/api/channels", json={
        "driver": "wechat-channel",
        "id": "wx-risk-1",
        "name": "风控测试",
        "config": {
            "connection_mode": "home_bridge",
            "min_reply_delay_sec": 0,
            "max_reply_delay_sec": 0,
            "min_same_chat_gap_sec": 0,
            "max_msgs_per_minute": 2,
            "max_msgs_per_hour": 2,
        },
    })
    assert created.status_code == 200
    token = client.post("/api/channels/wx-risk-1/login-challenge").json()["bridge"]["token"]
    headers = {"Authorization": f"Bearer {token}"}
    hb = {"bridge_id": "mac-risk", "host": "Mac-mini", "wechat_status": "logged_in"}
    assert client.post("/api/channels/wx-risk-1/bridge/poll", headers=headers, json={**hb, "timeout_sec": 0.1}).status_code == 200

    adapter = client.state.channels.live_adapter("wx-risk-1")
    target = {"external_chat_id": "王五", "external_user_id": "王五"}

    for idx in range(2):
        done = threading.Event()
        err: list[Exception] = []

        def _send(n: int = idx) -> None:
            try:
                adapter.deliver_text(target, f"第 {n + 1} 条消息")
            except Exception as exc:
                err.append(exc)
            finally:
                done.set()

        th = threading.Thread(target=_send, daemon=True)
        th.start()
        p = client.post("/api/channels/wx-risk-1/bridge/poll", headers=headers, json={**hb, "timeout_sec": 3.0}).json()
        assert len(p["commands"]) == 1
        client.post("/api/channels/wx-risk-1/bridge/result", headers=headers, json={
            **hb,
            "cmd_id": p["commands"][0]["cmd_id"],
            "ok": True,
        })
        done.wait(timeout=5.0)
        assert err == []

    # 第 3 条命中每小时防风控硬上限
    with pytest.raises(wechat_mod.ChannelDeliveryError, match="每小时防风控发送上限"):
        adapter.deliver_text(target, "第 3 条超限消息")

    # 3) 配置覆盖当前时间的静默时段 → 拦截发送
    from datetime import datetime, timedelta
    now_dt = datetime.now()
    start_str = (now_dt - timedelta(minutes=10)).strftime("%H:%M")
    end_str = (now_dt + timedelta(minutes=20)).strftime("%H:%M")
    patched = client.patch("/api/channels/wx-risk-1", json={
        "config": {"quiet_hours": f"{start_str}-{end_str}", "max_msgs_per_hour": 60},
    })
    assert patched.status_code == 200, patched.text
    assert client.post("/api/channels/wx-risk-1/bridge/poll", headers=headers, json={**hb, "timeout_sec": 0.1}).status_code == 200
    adapter2 = client.state.channels.live_adapter("wx-risk-1")
    assert adapter2.public_meta()["bridge_status"]["in_quiet_hours"] is True
    with pytest.raises(wechat_mod.ChannelDeliveryError, match="静默时段"):
        adapter2.deliver_text(target, "静默时段不应发送")

    # 4) 支持在非托管账号上切换桥接方式（home_bridge <-> mimicwx）
    switched = client.patch("/api/channels/wx-risk-1", json={
        "config": {"connection_mode": "mimicwx", "base_url": "http://127.0.0.1:18899"},
    })
    assert switched.status_code == 200, switched.text
    assert switched.json()["config"]["connection_mode"] == "mimicwx"


def test_home_bridge_script_end_to_end_with_mock_gui(tmp_path, monkeypatch):
    """使用真实 HTTP 服务 + scripts/wechat_gui_bridge.py 的 HomeWeChatBridge + MockWeChatGUI 跑通全链路收发。"""
    import importlib.util

    spec = importlib.util.spec_from_file_location(
        "wechat_gui_bridge",
        Path(__file__).resolve().parent.parent / "scripts" / "wechat_gui_bridge.py",
    )
    assert spec and spec.loader
    bridge_mod = importlib.util.module_from_spec(spec)
    sys.modules["wechat_gui_bridge"] = bridge_mod
    spec.loader.exec_module(bridge_mod)

    # 先验证拟人化辅助函数与冷启动增量差分逻辑
    pts = bridge_mod.bezier_mouse_path(10, 20, 420, 310)
    assert len(pts) >= 10 and pts[-1] == (420, 310)
    jx, jy = bridge_mod.jittered_point(100, 100, 80, 40)
    assert 100 <= jx <= 180 and 100 <= jy <= 140
    assert bridge_mod.chat_title_matches("杭州骑手群", "杭州骑手群 (23)") is True
    assert bridge_mod.chat_title_matches("张三", "李四") is False

    gui = bridge_mod.MockWeChatGUI(account="测试微信号")
    # 冷启动基线不重放历史，后续新增只推增量
    assert gui._diff_chat_messages("赵六", [("赵六", "旧消息1", False)]) == []
    gui._baseline_ready = True
    inc = gui._diff_chat_messages("赵六", [("赵六", "旧消息1", False), ("赵六", "新消息2", False)])
    assert [m.text for m in inc] == ["新消息2"]

    # 启动真实本地 uvicorn 服务，用 HomeWeChatBridge 真实 HTTP 连通
    ws_dir = tmp_path / "workspace"
    ws_dir.mkdir(parents=True, exist_ok=True)
    monkeypatch.setenv("PCA_WORKSPACE", str(ws_dir))
    monkeypatch.setenv("PCA_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.setenv("PCA_DB", str(tmp_path / "data" / "console.db"))
    monkeypatch.setenv("PCA_BUBBLE_DELAY", "0")
    monkeypatch.setenv("PCA_INBOUND_DEBOUNCE", "0")
    for k in ("LLM_BASE_URL", "LLM_MODEL", "LLM_API_KEY", "PCA_SECRETS"):
        monkeypatch.delenv(k, raising=False)
    app = create_app()
    port = _free_port()

    uv_cfg = uvicorn.Config(app, host="127.0.0.1", port=port, log_level="error")
    uv_srv = uvicorn.Server(uv_cfg)
    srv_thread = threading.Thread(target=uv_srv.run, daemon=True)
    srv_thread.start()
    base_url = f"http://127.0.0.1:{port}"
    http_client = httpx.Client(timeout=5.0, trust_env=False)
    deadline = time.time() + 10.0
    while time.time() < deadline:
        try:
            if http_client.get(f"{base_url}/api/health").status_code == 200:
                break
        except Exception:
            time.sleep(0.1)

    bridge = None
    try:
        r_create = http_client.post(f"{base_url}/api/channels", json={
            "driver": "wechat-channel",
            "id": "wx-e2e-bridge",
            "name": "E2E 本机微信",
            "config": {
                "connection_mode": "home_bridge",
                "min_reply_delay_sec": 0,
                "max_reply_delay_sec": 0,
                "min_same_chat_gap_sec": 0,
            },
        })
        assert r_create.status_code == 200, r_create.text
        token = http_client.post(f"{base_url}/api/channels/wx-e2e-bridge/login-challenge").json()["bridge"]["token"]

        bridge = bridge_mod.HomeWeChatBridge(
            server_url=base_url,
            account_id="wx-e2e-bridge",
            token=token,
            backend=gui,
            bridge_id="e2e-mac-mini",
            host_name="E2E-Mac-mini",
            poll_timeout_sec=1.0,
            inbound_interval_sec=0.2,
        )
        bridge.start()

        # 等待桥接上线
        wait_ok = False
        for _ in range(40):
            acct = http_client.get(f"{base_url}/api/channels/wx-e2e-bridge").json()
            if acct["status"] == "connected" and acct["bridge_status"]["host"] == "E2E-Mac-mini":
                wait_ok = True
                break
            time.sleep(0.1)
        assert wait_ok, "HomeWeChatBridge 未能在预期时间内上线"

        # 1) 家庭电脑收到客户微信消息 → 转发至远程 ServiceAgent
        gui.push_incoming("李四", "请问怎么报名兼职骑手？", msg_id="gui-msg-1")
        found_conv = None
        for _ in range(40):
            convs = http_client.get(f"{base_url}/api/conversations").json()
            found_conv = next((c for c in convs if c["name"] == "李四"), None)
            if found_conv is not None:
                break
            time.sleep(0.1)
        assert found_conv is not None

        # 2) 远程 ServiceAgent 下发回复 → 家庭电脑桥接器通过长轮询即时执行发送并回传回执
        adapter = app.state.pca.channels.live_adapter("wx-e2e-bridge")
        assert adapter is not None
        receipt = adapter.deliver_text({"external_chat_id": "李四", "external_user_id": "李四"}, "你好李四，欢迎报名！")
        assert receipt.ok is True
        assert receipt.delivery == "home_bridge"
        assert len(gui.sent_texts) == 1
        assert gui.sent_texts[0]["chat_name"] == "李四"
        assert gui.sent_texts[0]["text"] == "你好李四，欢迎报名！"

        # 3) cmd_id 幂等保护：重复执行相同 cmd_id 不会重复发送
        ok1, _ = bridge.execute_command({"cmd_id": "dup-cmd-1", "kind": "send_text", "chat_name": "李四", "text": "幂等消息"})
        ok2, _ = bridge.execute_command({"cmd_id": "dup-cmd-1", "kind": "send_text", "chat_name": "李四", "text": "幂等消息"})
        assert ok1 is True and ok2 is True
        assert sum(1 for m in gui.sent_texts if m["text"] == "幂等消息") == 1

        # 4) 验证自然人点击顺序：左侧会话列表可见时直接点击聊天+点击输入框发送，绝不乱按 Cmd+F 搜索
        mac = bridge_mod.MacOSWeChatGUI()
        actions: list[str] = []
        snaps = iter([
            {
                "running": True, "windowCount": 1, "x": 100, "y": 50, "width": 960, "height": 700,
                "texts": [
                    {"role": "AXStaticText", "val": "王五", "x": 380, "y": 75, "w": 60, "h": 20},
                    {"role": "AXStaticText", "val": "张三 1条新消息", "x": 160, "y": 140, "w": 140, "h": 32},
                ],
            },
            {
                "running": True, "windowCount": 1, "x": 100, "y": 50, "width": 960, "height": 700,
                "texts": [
                    {"role": "AXStaticText", "val": "张三", "x": 380, "y": 75, "w": 60, "h": 20},
                ],
            },
        ])
        monkeypatch.setattr(mac, "_is_wechat_running", lambda: True)
        monkeypatch.setattr(mac, "_run_osascript", lambda s, **kw: actions.append("activate") or "")
        monkeypatch.setattr(mac, "_window_snapshot_script", lambda: next(snaps))
        monkeypatch.setattr(mac, "_human_click_xy", lambda tx, ty: actions.append(f"click:{'sidebar' if tx < 370 else 'composer'}"))
        monkeypatch.setattr(mac, "_pbpaste", lambda: "old-clip")
        monkeypatch.setattr(mac, "_pbcopy", lambda txt: actions.append(f"copy:{txt}"))
        monkeypatch.setattr(mac, "_keystroke_cmd", lambda k: actions.append(f"cmd+{k}"))
        monkeypatch.setattr(mac, "_press_keycode", lambda c: actions.append(f"key:{c}"))
        monkeypatch.setattr(bridge_mod, "human_pause", lambda *a, **kw: None)

        mac.send_text("张三", "您好，正常点击发送测试")
        assert "cmd+f" not in actions  # 直接在左侧列表点击，未触发搜索快捷键
        assert actions.index("click:sidebar") < actions.index("click:composer") < actions.index("cmd+v")
        assert actions[-1] == "copy:old-clip"  # 恢复原剪贴板

        # 5) 验证 --save 本地配置读写（下次启动无需再手输长命令）
        cfg_file = tmp_path / "bridge.json"
        bridge_mod._save_bridge_config("http://100.66.156.60:8787", "wx-home-1", "tok-abc", host="Mac-mini", path=cfg_file)
        loaded = bridge_mod._load_saved_config(cfg_file)
        assert loaded == {"server": "http://100.66.156.60:8787", "account": "wx-home-1", "token": "tok-abc", "host": "Mac-mini"}
    finally:
        if bridge is not None:
            bridge.stop()
        http_client.close()
        uv_srv.should_exit = True
        srv_thread.join(timeout=5.0)


def test_home_bridge_script_download_and_one_click_launchers(client, monkeypatch):
    import io
    import zipfile

    monkeypatch.setenv("PCA_BRIDGE_PUBLIC_URL", "http://100.66.156.60:8787")
    created = client.post("/api/channels", json={
        "driver": "wechat-channel",
        "id": "wx-launcher-1",
        "name": "主微信号",
        "config": {"connection_mode": "home_bridge"},
    })
    assert created.status_code == 200, created.text
    chal = client.post("/api/channels/wx-launcher-1/login-challenge").json()
    token = chal["bridge"]["token"]
    assert chal["bridge"]["server_url"] == "http://100.66.156.60:8787"
    assert chal["bridge"]["server_url_is_placeholder"] is False
    assert "http://100.66.156.60:8787" in chal["bridge"]["suggested_server_urls"]

    # 1) GET /bridge/script 必须校验 bridge_token 且不泄露账号存在性、不误绑定设备
    assert client.get("/api/channels/wx-launcher-1/bridge/script").status_code == 401
    assert client.get(
        "/api/channels/wx-does-not-exist/bridge/script",
        headers={"Authorization": f"Bearer {token}"},
    ).status_code == 401
    script_resp = client.get(
        "/api/channels/wx-launcher-1/bridge/script",
        headers={"Authorization": f"Bearer {token}"},
    )
    assert script_resp.status_code == 200, script_resp.text
    assert script_resp.headers["Cache-Control"] == "no-store"
    assert "class HomeWeChatBridge" in script_resp.text
    assert client.get("/api/channels/wx-launcher-1").json()["bridge_status"]["bound_bridge_id"] == ""

    # 2) POST /bridge/launcher 拦截回环地址与危险注入字符
    bad_loopback = client.post("/api/channels/wx-launcher-1/bridge/launcher", json={
        "platform": "windows",
        "server_url": "http://127.0.0.1:8787",
    })
    assert bad_loopback.status_code in (400, 422)
    bad_inject = client.post("/api/channels/wx-launcher-1/bridge/launcher", json={
        "platform": "windows",
        "server_url": "http://100.66.156.60:8787&calc",
    })
    assert bad_inject.status_code in (400, 422)

    # 3) Mac 一键连接器（.zip 内含 0755 可执行 .command）
    mac_resp = client.post("/api/channels/wx-launcher-1/bridge/launcher", json={"platform": "macos"})
    assert mac_resp.status_code == 200, mac_resp.text
    assert mac_resp.headers["Cache-Control"] == "no-store"
    mac_data = mac_resp.json()
    assert mac_data["encoding"] == "base64"
    assert mac_data["filename"].endswith("-Mac.zip")
    zf = zipfile.ZipFile(io.BytesIO(base64.b64decode(mac_data["content"])))
    infos = zf.infolist()
    assert len(infos) == 1
    assert infos[0].filename.endswith(".command")
    assert ((infos[0].external_attr >> 16) & 0o777) == 0o755
    mac_script = zf.read(infos[0].filename).decode("utf-8")
    assert "http://100.66.156.60:8787" in mac_script
    assert "/api/channels/$ACCOUNT_ID/bridge/script" in mac_script
    assert token in mac_script
    assert "Privacy_Accessibility" in mac_script
    assert "xcode-select -p" in mac_script
    assert "终端" in mac_script

    # 4) Windows 一键连接器（.bat，UTF-8 CRLF，零 git 自动拉脚本 + winget 后即时探测新装 Python）
    win_resp = client.post("/api/channels/wx-launcher-1/bridge/launcher", json={"platform": "windows"})
    assert win_resp.status_code == 200, win_resp.text
    assert win_resp.headers["Cache-Control"] == "no-store"
    win_data = win_resp.json()
    assert win_data["encoding"] == "utf-8"
    assert win_data["filename"].endswith("-Windows.bat")
    assert "\r\n" in win_data["content"]
    assert "chcp 65001" in win_data["content"]
    assert "http://100.66.156.60:8787" in win_data["content"]
    assert "uiautomation pywin32" in win_data["content"]
    assert ":find_python" in win_data["content"]
    assert r"%LocalAppData%\Programs\Python\Python3*" in win_data["content"]
    assert token in win_data["content"]

    # 5) 只读会话禁止调用 /bridge/launcher 与 /bridge/test（必须 operate 权限）
    pairing = client.post("/api/auth/pairings", json={"scopes": ["read"]})
    exchanged = client.post("/api/auth/pair", json={"code": pairing.json()["code"], "client_label": "readonly"})
    ro_headers = {"Authorization": f"Bearer {exchanged.json()['token']}"}
    ro_resp = client.post("/api/channels/wx-launcher-1/bridge/launcher", json={"platform": "macos"}, headers=ro_headers)
    assert ro_resp.status_code == 403
    assert ro_resp.headers["Cache-Control"] == "no-store"
    ro_test = client.post("/api/channels/wx-launcher-1/bridge/test", json={}, headers=ro_headers)
    assert ro_test.status_code == 403
    assert ro_test.headers["Cache-Control"] == "no-store"

    # 6) 停用账号后，合法 token 下载脚本返回 409，非法 token 返回 401
    assert client.post("/api/channels/wx-launcher-1/disable").status_code == 200
    assert client.get("/api/channels/wx-launcher-1/bridge/script", headers={"Authorization": f"Bearer {token}"}).status_code == 409
    assert client.get("/api/channels/wx-launcher-1/bridge/script", headers={"Authorization": "Bearer wrong"}).status_code == 401


def test_home_bridge_reply_mode_and_one_click_test_message(client):
    """验证新消息默认回复方式（draft/human 防误回）与一键向文件传输助手发送测试消息。"""
    bad = client.post("/api/channels", json={
        "driver": "wechat-channel",
        "id": "wx-mode-bad",
        "name": "非法回复模式",
        "config": {"connection_mode": "home_bridge", "default_reply_mode": "invalid"},
    })
    assert bad.status_code in (400, 422)

    for aid, mode in (("wx-mode-draft", "draft"), ("wx-mode-human", "human")):
        r = client.post("/api/channels", json={
            "driver": "wechat-channel",
            "id": aid,
            "name": f"微信-{mode}",
            "config": {
                "connection_mode": "home_bridge",
                "default_reply_mode": mode,
                "min_reply_delay_sec": 15,
                "max_reply_delay_sec": 20,
            },
        })
        assert r.status_code == 200, r.text
        tok = client.post(f"/api/channels/{aid}/login-challenge").json()["bridge"]["token"]
        headers = {"Authorization": f"Bearer {tok}"}
        hb = {"bridge_id": f"mac-{mode}", "host": f"Mac-{mode}", "wechat_status": "logged_in", "wechat_account": "张店长"}
        inb = client.post(
            f"/api/channels/{aid}/bridge/inbound",
            headers=headers,
            json={**hb, "messages": [{"chat_name": f"熟人-{mode}", "sender_name": f"熟人-{mode}", "text": "晚上回家吃饭吗？", "msg_id": f"m-{mode}-1"}]},
        )
        assert inb.status_code == 200 and inb.json()["accepted"] == 1
        convs = client.get("/api/conversations").json()
        conv = next((c for c in convs if c["name"] == f"熟人-{mode}"), None)
        assert conv is not None
        assert conv["status"] == mode

    # 一键发测试消息：跳过拟人等待立即下发到「文件传输助手」并返回确认结果
    tok_d = client.post("/api/channels/wx-mode-draft/login-challenge").json()["bridge"]["token"]
    headers_d = {"Authorization": f"Bearer {tok_d}"}
    hb_d = {"bridge_id": "mac-draft", "host": "Mac-draft", "wechat_status": "logged_in", "wechat_account": "张店长"}
    result_box: dict[str, Any] = {}
    done = threading.Event()

    def _call_test() -> None:
        resp = client.post("/api/channels/wx-mode-draft/bridge/test", json={})
        result_box["status"] = resp.status_code
        result_box["body"] = resp.json()
        done.set()

    th = threading.Thread(target=_call_test, daemon=True)
    th.start()
    polled = client.post("/api/channels/wx-mode-draft/bridge/poll", headers=headers_d, json={**hb_d, "timeout_sec": 3.0}).json()
    assert len(polled["commands"]) == 1
    cmd = polled["commands"][0]
    assert cmd["kind"] == "send_text"
    assert cmd["chat_name"] == "文件传输助手"
    assert "ServiceAgent" in cmd["text"]
    ack = client.post("/api/channels/wx-mode-draft/bridge/result", headers=headers_d, json={**hb_d, "cmd_id": cmd["cmd_id"], "ok": True})
    assert ack.status_code == 200
    assert done.wait(timeout=3.0)
    assert result_box["status"] == 200
    assert result_box["body"]["ok"] is True
    assert result_box["body"]["chat_name"] == "文件传输助手"
    assert result_box["body"]["bridge_host"] == "Mac-draft"


def test_desktop_builtin_bridge_header_auth_tunnel_strip_and_ipc_lifecycle(client, tmp_path):
    """验证桌面端内置微信桥接的 E2EE 双重鉴权（X-PCA-Bridge-Token + 剥离 X-PCA-Local）、子进程 JSON 状态协议与打包白名单。"""
    import importlib.util
    import os
    import subprocess
    import sys

    from core import connector
    assert "x-pca-local" in connector.STRIP

    # 1) 验证 X-PCA-Bridge-Token 独立鉴权（不带 Authorization 头，兼容桌面端 /api/peers 代理）
    created = client.post("/api/channels", json={
        "driver": "wechat-channel",
        "id": "wx-desk-1",
        "name": "桌面端直连微信",
        "config": {"connection_mode": "home_bridge"},
    })
    assert created.status_code == 200, created.text
    token = client.post("/api/channels/wx-desk-1/login-challenge").json()["bridge"]["token"]
    hb = {"bridge_id": "desk-mac-1", "host": "MacBook-Pro", "wechat_status": "logged_in", "wechat_account": "桌面微信号"}

    assert client.post("/api/channels/wx-desk-1/bridge/poll", headers={"X-PCA-Bridge-Token": "wrong"}, json=hb).status_code == 401
    poll_ok = client.post(
        "/api/channels/wx-desk-1/bridge/poll",
        headers={"X-PCA-Bridge-Token": token},
        json={**hb, "timeout_sec": 0.05},
    )
    assert poll_ok.status_code == 200, poll_ok.text
    assert poll_ok.json()["ok"] is True

    inb_ok = client.post(
        "/api/channels/wx-desk-1/bridge/inbound",
        headers={"X-PCA-Bridge-Token": token},
        json={**hb, "messages": [{"chat_name": "桌面测试好友", "sender_name": "桌面测试好友", "text": "你好桌面端", "msg_id": "desk-m1"}]},
    )
    assert inb_ok.status_code == 200 and inb_ok.json()["accepted"] == 1

    script_ok = client.get("/api/channels/wx-desk-1/bridge/script", headers={"X-PCA-Bridge-Token": token})
    assert script_ok.status_code == 200 and "class HomeWeChatBridge" in script_ok.text

    # 停用账号后：合法 X-PCA-Bridge-Token 返回 409，错误 token 返回 401
    assert client.post("/api/channels/wx-desk-1/disable").status_code == 200
    assert client.post("/api/channels/wx-desk-1/bridge/poll", headers={"X-PCA-Bridge-Token": token}, json=hb).status_code == 409
    assert client.post("/api/channels/wx-desk-1/bridge/poll", headers={"X-PCA-Bridge-Token": "wrong"}, json=hb).status_code == 401

    # 2) 验证 scripts/wechat_gui_bridge.py 回环代理绕过、双 Header 构造与 --status-json / --watch-stdin 生命周期
    script_path = Path(__file__).resolve().parent.parent / "scripts" / "wechat_gui_bridge.py"
    spec = importlib.util.spec_from_file_location("wechat_gui_bridge_desktop_test", script_path)
    assert spec and spec.loader
    bridge_mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = bridge_mod
    spec.loader.exec_module(bridge_mod)

    assert bridge_mod._is_loopback_server("http://127.0.0.1:8787/api/peers/vps-1") is True
    assert bridge_mod._is_loopback_server("http://localhost:8787") is True
    assert bridge_mod._is_loopback_server("http://[::1]:8787") is True
    assert bridge_mod._is_loopback_server("http://100.66.156.60:8787") is False

    local_bridge = bridge_mod.HomeWeChatBridge(
        server_url="http://127.0.0.1:8787/api/peers/vps-1",
        account_id="wx-desk-1",
        token="bridge-tok-1",
        backend=bridge_mod.MockWeChatGUI(),
        local_token="local-tok-xyz",
        emit_status_json=True,
    )
    hdrs = local_bridge._request_headers()
    assert hdrs["X-PCA-Local"] == "local-tok-xyz"
    assert hdrs["X-PCA-Bridge-Token"] == "bridge-tok-1"
    assert "Authorization" not in hdrs

    direct_bridge = bridge_mod.HomeWeChatBridge(
        server_url="http://100.66.156.60:8787",
        account_id="wx-desk-1",
        token="bridge-tok-1",
        backend=bridge_mod.MockWeChatGUI(),
    )
    direct_hdrs = direct_bridge._request_headers()
    assert direct_hdrs["Authorization"] == "Bearer bridge-tok-1"
    assert direct_hdrs["X-PCA-Bridge-Token"] == "bridge-tok-1"
    assert "X-PCA-Local" not in direct_hdrs

    # 启动子进程验证 --status-json 输出与 --watch-stdin 收到 stop 指令优雅退出
    env = {
        **os.environ,
        "PCA_BRIDGE_TOKEN": "tok-subproc-1",
        "PCA_BRIDGE_ID": "subproc-bridge-1",
        "PYTHONUTF8": "1",
    }
    proc = subprocess.Popen(
        [
            sys.executable,
            str(script_path),
            "--server", "http://127.0.0.1:1",
            "--account", "wx-desk-1",
            "--backend", "mock",
            "--poll-timeout", "1",
            "--poll-interval", "5",
            "--status-json",
            "--watch-stdin",
        ],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        env=env,
    )
    try:
        assert proc.stdout is not None and proc.stdin is not None
        first_line = proc.stdout.readline().strip()
        parsed = json.loads(first_line)
        assert parsed["event"] == "bridge_state"
        assert parsed["account_id"] == "wx-desk-1"
        assert parsed["wechat_status"] == "logged_in"
        assert parsed["gui_backend"] == "mock"
        proc.stdin.write(json.dumps({"cmd": "stop"}) + "\n")
        proc.stdin.flush()
        proc.stdin.close()
        rc = proc.wait(timeout=5.0)
        assert rc == 0
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=2.0)

    # 3) 验证桌面端打包脚本已把 scripts/wechat_gui_bridge.py 纳入白名单
    stage_path = Path(__file__).resolve().parent.parent / "scripts" / "stage_desktop_backend.py"
    stage_spec = importlib.util.spec_from_file_location("stage_desktop_backend_test", stage_path)
    assert stage_spec and stage_spec.loader
    stage_mod = importlib.util.module_from_spec(stage_spec)
    sys.modules[stage_spec.name] = stage_mod
    stage_spec.loader.exec_module(stage_mod)
    assert "scripts/wechat_gui_bridge.py" in stage_mod.WHITELIST_PREFIXES
    assert "scripts/wechat_gui_bridge.py" in set(stage_mod.tracked_files())


def test_wechat_version_profile_detection_and_macos_qt4_bridge(monkeypatch):
    """验证按微信版本差异化识别依赖（3.x vs 4.x），以及 macOS 微信 4.1.13 极速 Quartz 探活与防超时兜底。"""
    import importlib.util

    script_path = Path(__file__).resolve().parent.parent / "scripts" / "wechat_gui_bridge.py"
    spec = importlib.util.spec_from_file_location("wechat_gui_bridge_v4_test", script_path)
    assert spec and spec.loader
    bridge_mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = bridge_mod
    spec.loader.exec_module(bridge_mod)

    # 1) 版本识别与按版本差异化依赖清单
    monkeypatch.setattr(bridge_mod, "_module_available", lambda name: name == "Quartz")
    mac4 = bridge_mod.detect_wechat_client_profile(platform_override="darwin", version_override="4.1.13")
    assert mac4["profile"] == "macos-qt4"
    assert [p["pip"] for p in mac4["required_packages"]] == ["pyobjc-framework-Quartz", "pyobjc-framework-Vision"]
    assert mac4["missing_packages"] == ["pyobjc-framework-Vision"]
    ok4, notes4, _ = bridge_mod.ensure_profile_dependencies(mac4, dry_run=True)
    assert ok4 is False
    assert any("pyobjc-framework-Vision" in n for n in notes4)

    mac3 = bridge_mod.detect_wechat_client_profile(platform_override="darwin", version_override="3.8.10")
    assert mac3["profile"] == "macos-cocoa3"
    assert [p["pip"] for p in mac3["required_packages"]] == ["pyobjc-framework-Quartz"]
    assert mac3["missing_packages"] == []
    ok3, notes3, _ = bridge_mod.ensure_profile_dependencies(mac3, dry_run=True)
    assert ok3 is True

    monkeypatch.setattr(bridge_mod, "_module_available", lambda _name: False)
    win4 = bridge_mod.detect_wechat_client_profile(platform_override="win32", version_override="4.0.3.22", flavor_override="weixin4")
    assert win4["profile"] == "win-qt4"
    assert win4["missing_packages"] == ["uiautomation", "pywin32"]
    win3 = bridge_mod.detect_wechat_client_profile(platform_override="win32", version_override="3.9.10.27", flavor_override="wechat3")
    assert win3["profile"] == "win-v3"
    assert bridge_mod._decode_windows_wechat_dword(0x63090A1B) == "3.9.10.27"

    # --detect-json 命令行模式
    detect_proc = subprocess.run(
        [sys.executable, str(script_path), "--detect-json"],
        capture_output=True,
        text=True,
        timeout=5,
        check=True,
    )
    detect_json = json.loads(detect_proc.stdout)
    assert "profile" in detect_json and "required_packages" in detect_json

    # 2) macOS 微信 4.1.13 极速 Quartz get_status()：兼容中文 OwnerName「微信」，绝不调用 osascript
    mac = bridge_mod.MacOSWeChatGUI()
    monkeypatch.setattr(mac, "_refresh_profile", lambda force=False: (setattr(mac, "backend_name", "macos-qt4") or {"installed": True, "version": "4.1.13", "major": 4, "flavor": "macos-qt4"}))
    monkeypatch.setattr(mac, "_wechat_main_pid", lambda: 83519)
    monkeypatch.setattr(
        mac,
        "_run_osascript",
        lambda *_a, **_kw: (_ for _ in ()).throw(AssertionError("get_status 不应调用 osascript")),
    )
    monkeypatch.setattr(
        mac,
        "_find_wechat_windows_quartz",
        lambda _pid=None: [
            {"pid": 83519, "owner": "微信", "name": "微信", "number": 101, "x": 457.0, "y": 152.0, "width": 620.0, "height": 559.0, "onscreen": True},
            {"pid": 83519, "owner": "微信", "name": "微信", "number": 102, "x": 490.0, "y": 592.0, "width": 280.0, "height": 380.0, "onscreen": False},
        ],
    )
    st_logged = mac.get_status()
    assert st_logged.status == "logged_in"
    assert st_logged.version == "4.1.13"
    assert mac.backend_name == "macos-qt4"

    # 仅有窄登录窗在屏幕上 -> waiting_login
    monkeypatch.setattr(
        mac,
        "_find_wechat_windows_quartz",
        lambda _pid=None: [
            {"pid": 83519, "owner": "微信", "name": "微信", "number": 102, "x": 490.0, "y": 592.0, "width": 280.0, "height": 380.0, "onscreen": True},
        ],
    )
    assert mac.get_status().status == "waiting_login"

    # 主窗口关闭到托盘/后台（offscreen >= 460）-> 仍判定 logged_in
    monkeypatch.setattr(
        mac,
        "_find_wechat_windows_quartz",
        lambda _pid=None: [
            {"pid": 83519, "owner": "微信", "name": "微信", "number": 101, "x": 457.0, "y": 152.0, "width": 620.0, "height": 559.0, "onscreen": False},
        ],
    )
    assert mac.get_status().status == "logged_in"

    # 3) JXA 兜底遇 TimeoutExpired 时安静降级，绝不抛未捕获异常
    monkeypatch.setattr(mac, "_native_ax_snapshot", lambda: None)

    def _raise_timeout(*_args, **_kwargs):
        raise subprocess.TimeoutExpired(cmd=["osascript"], timeout=5)

    monkeypatch.setattr(bridge_mod.subprocess, "run", _raise_timeout)
    fallback_snap = mac._window_snapshot_script()
    assert fallback_snap["windowCount"] == 0
    assert fallback_snap["texts"] == []

    # 4) 微信 4.1.13 左侧会话列表 AXTitle 拼接匹配、防前缀误匹配与点击范围校验
    assert bridge_mod.sidebar_row_matches("文件传输助手", "文件传输助手 [图片] 昨天") is True
    assert bridge_mod.sidebar_row_matches("张三", "张三 2条未读 你好") is True
    assert bridge_mod.sidebar_row_matches("张三", "张三丰 你好") is False

    clicked: list[tuple[float, float]] = []
    monkeypatch.setattr(mac, "_human_click_xy", lambda tx, ty: clicked.append((tx, ty)))
    monkeypatch.setattr(bridge_mod, "human_pause", lambda *a, **kw: None)
    qt4_snap = {
        "running": True,
        "windowCount": 1,
        "x": 457.0,
        "y": 152.0,
        "width": 620.0,
        "height": 559.0,
        "texts": [
            {"role": "AXStaticText", "val": "文件传输助手", "x": 0.0, "y": 0.0, "w": 0.0, "h": 0.0},
            {"role": "AXStaticText", "val": "文件传输助手 你好 昨天", "x": 517.0, "y": 204.0, "w": 196.0, "h": 65.0},
        ],
        "composers": [{"x": 725.0, "y": 580.0, "w": 330.0, "h": 95.0}],
    }
    assert mac._click_sidebar_chat(qt4_snap, "文件传输助手") is True
    assert len(clicked) == 1
    assert 517.0 <= clicked[0][0] <= 713.0 and 204.0 <= clicked[0][1] <= 269.0

    # _focus_composer 优先点击探测到的右侧输入框控件
    clicked.clear()
    mac._focus_composer(qt4_snap)
    assert len(clicked) == 1
    assert 725.0 <= clicked[0][0] <= 1055.0 and 580.0 <= clicked[0][1] <= 675.0

    # 4b) 验证滚出顶部的长消息气泡不会抢占右侧会话标题，且未获焦输入框占位标题不进入入站消息
    scrolled_snap = {
        "running": True,
        "windowCount": 1,
        "x": 928.0,
        "y": 85.0,
        "width": 620.0,
        "height": 559.0,
        "texts": [
            {"role": "AXStaticText", "val": "顶部滚出长气泡文本", "x": 1184.0, "y": 98.0, "w": 360.0, "h": 180.0},
            {"role": "AXStaticText", "val": "文件传输助手", "x": 1200.0, "y": 102.0, "w": 84.0, "h": 21.0},
            {"role": "AXTextArea", "val": "文件传输助手", "x": 1204.0, "y": 503.0, "w": 324.0, "h": 85.0},
            {"role": "AXStaticText", "val": "这是一条真实收到的消息", "x": 1184.0, "y": 260.0, "w": 360.0, "h": 55.0},
        ],
    }
    hdr, msgs = mac._extract_current_header_and_messages(scrolled_snap)
    assert hdr == "文件传输助手"
    assert [m[1] for m in msgs] == ["这是一条真实收到的消息"]

    # 4c) 验证微信 4.1.13 搜索下拉弹窗分组过滤：跳过联想词(34px)与聊天记录(68px)，精准点选功能/联系人(64px)
    clicked.clear()
    monkeypatch.setattr(mac._ax_client, "_ready", True)
    monkeypatch.setattr(
        mac._ax_client,
        "find_search_dialog_rows",
        lambda _pid: [
            {"role": "AXStaticText", "text": "文件传输助手", "x": 980.0, "y": 130.0, "w": 320.0, "h": 34.0},
            {"role": "AXStaticText", "text": "聊天记录", "x": 980.0, "y": 164.0, "w": 320.0, "h": 32.0},
            {"role": "AXStaticText", "text": "文件传输助手", "x": 980.0, "y": 196.0, "w": 320.0, "h": 68.0},
            {"role": "AXStaticText", "text": "功能", "x": 980.0, "y": 264.0, "w": 320.0, "h": 32.0},
            {"role": "AXStaticText", "text": "文件传输助手", "x": 980.0, "y": 296.0, "w": 320.0, "h": 64.0},
        ],
    )
    assert mac._click_search_dialog_match("文件传输助手") is True
    assert len(clicked) == 1
    assert 296.0 <= clicked[0][1] <= 360.0

    # 5) 验证一键连接器脚本已接入按版本自动安装 --ensure-deps
    _, mac_zip_b64 = wechat_mod._build_macos_launcher_zip(
        server_url="http://100.66.156.60:8787",
        account_id="wx-test",
        token="tok-123",
        account_name="测试号",
    )
    import io
    import zipfile
    with zipfile.ZipFile(io.BytesIO(base64.b64decode(mac_zip_b64))) as zf:
        mac_cmd = zf.read(zf.namelist()[0]).decode("utf-8")
    assert "--ensure-deps" in mac_cmd
    _, win_bat = wechat_mod._build_windows_launcher_bat(
        server_url="http://100.66.156.60:8787",
        account_id="wx-test",
        token="tok-123",
        account_name="测试号",
    )
    assert "--ensure-deps" in win_bat
