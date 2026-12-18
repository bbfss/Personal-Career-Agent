"""招聘客服控制台后端（FastAPI）。启动：.venv/bin/uvicorn core.server:app --port 8787

环境变量：PCA_WORKSPACE（默认 workspace/，不存在时用 examples/workspace 初始化）、PCA_DB（默认 data/console.db）、
LLM_BASE_URL / LLM_API_KEY / LLM_MODEL（旧配置，自动成为 id=env 的模型服务）、PCA_SECRETS（默认与会话库同目录的
secrets.json）、AMAP_KEY、PCA_BUBBLE_DELAY（基准气泡间隔秒，默认 0.8，实际按字数与随机抖动发送；设 0 关闭）、
PCA_INBOUND_DEBOUNCE（入站防抖合并窗口秒，默认 3.0；设 0 关闭）、PCA_INBOUND_MAX_WAIT（入站合并最长等待秒，默认 10.0）、
PCA_WEB_DIST（前端构建目录，默认 web/dist）、PCA_AUTO_PROPOSE（默认启用）、
PCA_AUTO_PROPOSE_DEBOUNCE（自动提议防抖秒数，默认 3.0）。
AI 员工见 core/agent_registry.py，模型服务见 core/llm.py。
"""

from __future__ import annotations

import asyncio
import json
import logging
import math
import os
import re
import secrets
import threading
import time
from collections import Counter
from contextlib import asynccontextmanager, contextmanager, nullcontext
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Callable, Literal
from urllib.parse import quote

from fastapi import Depends, Body, FastAPI, HTTPException, Query, Request, Response
from fastapi.concurrency import run_in_threadpool
from fastapi.middleware.cors import CORSMiddleware
from starlette.datastructures import Headers, UploadFile
from starlette.exceptions import HTTPException as StarletteHTTPException
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, PlainTextResponse, StreamingResponse
from pydantic import BaseModel, Field, StrictBool, StrictInt, ValidationError, model_validator

from data.ingest import clean_bubble_text, join_bubbles, split_bubbles

from .agent_registry import RevisionConflict, prepare_release_persona_merge
from . import updater
from . import management
from . import agent_loop, annotations, assistant, history_import, llm, proposing
from .connector import Connector, ManagedFleet, router as connector_router
from .access import DeviceAccess, OAUTH_CALLBACK, authorize, router as access_router
from .channels_adapter import (
    ChannelConflict,
    ChannelDeliveryError,
    ChannelError,
    ChannelManager,
    InboundEvent,
    build_channels,
)
from .embeddings import Embeddings
from .reply_delivery import deliver_text
from .store import RevisionConflictError, Store
from .tools import PluginConflict, PluginRegistry, ToolContext, ToolError, call_tool
from .workspace import Doc, Workspace, coerce

ROOT = Path(__file__).resolve().parent.parent
STATUSES = ("bot", "draft", "human", "resolved")
HEARTBEAT = 15.0
DEFAULT_INBOUND_DEBOUNCE = 3.0
DEFAULT_INBOUND_MAX_WAIT = 10.0


def _env_float(name: str, default: float) -> float:
    raw = os.environ.get(name)
    if raw in (None, ""):
        return default
    try:
        val = float(raw)
    except ValueError:
        return default
    if not math.isfinite(val):
        return default
    return max(0.0, val)


class DeviceCORS(CORSMiddleware):
    async def __call__(self, scope, receive, send):
        # CORS handles preflights before the API's response middleware runs.
        if scope.get("method") == "OPTIONS" and scope.get("path", "").startswith("/api/update"):
            headers = Headers(scope=scope)
            if "origin" in headers and "access-control-request-method" in headers:
                response = self.preflight_response(request_headers=headers)
                if response.status_code >= 400:
                    response = JSONResponse(dict(detail="跨域请求无效", code="FORBIDDEN", data={}),
                                            status_code=response.status_code,
                                            headers={k: v for k, v in response.headers.items()
                                                     if k.startswith("access-control-") or k == "vary"})
                response.headers["Cache-Control"] = "no-store"
                await response(scope, receive, send)
                return
        await super().__call__(scope, receive, send)


class InboundDebouncer:
    """按 contact_id 合并连续入站骑手消息：窗口内重置计时器，达 max_wait 上限准时触发。"""

    def __init__(
        self,
        on_fire: Callable[[str, int | None], None],
        *,
        debounce: float = DEFAULT_INBOUND_DEBOUNCE,
        max_wait: float = DEFAULT_INBOUND_MAX_WAIT,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._on_fire = on_fire
        self.debounce = max(0.0, float(debounce))
        self.max_wait = max(0.0, float(max_wait))
        self._clock = clock
        self._lock = threading.RLock()
        self._deferred: dict[str, int | None] = {}
        self._draining = False
        self._running = 0
        self._entries: dict[str, dict[str, Any]] = {}
        self._seq = 0
        self._closed = False

    @property
    def closed(self) -> bool:
        with self._lock:
            return self._closed

    def schedule(self, contact_id: str, version: int | None = None) -> None:
        with self._lock:
            if self._closed:
                return
            if self._draining:
                prev = self._deferred.get(contact_id)
                if prev is not None and version is not None:
                    self._deferred[contact_id] = max(prev, version)
                elif version is not None or contact_id not in self._deferred:
                    self._deferred[contact_id] = version
                return
            if self.debounce <= 0:
                old = self._entries.pop(contact_id, None)
                if old is not None:
                    old["timer"].cancel()
                fire_now = True
            else:
                fire_now = False
                now = self._clock()
                entry = self._entries.get(contact_id)
                if entry is not None:
                    entry["timer"].cancel()
                    first_at = entry["first_at"]
                    prev_ver = entry.get("version")
                    if prev_ver is not None and version is not None:
                        version = max(prev_ver, version)
                    elif prev_ver is not None and version is None:
                        version = prev_ver
                else:
                    first_at = now
                if self.max_wait > 0:
                    remaining = max(0.0, (first_at + self.max_wait) - now)
                    delay = min(self.debounce, remaining)
                else:
                    delay = self.debounce
                if delay <= 0:
                    self._entries.pop(contact_id, None)
                    fire_now = True
                else:
                    self._seq += 1
                    token = self._seq
                    timer = threading.Timer(delay, self._on_timeout, args=(contact_id, token, version))
                    timer.daemon = True
                    self._entries[contact_id] = {
                        "timer": timer,
                        "first_at": first_at,
                        "token": token,
                        "version": version,
                    }
                    timer.start()
            if fire_now:
                self._running += 1
        if fire_now:
            self._dispatch(contact_id, version)

    def _dispatch(self, contact_id, version):
        try:
            self._on_fire(contact_id, version)
        finally:
            with self._lock:
                self._running -= 1

    def _on_timeout(self, contact_id: str, token: int, version: int | None) -> None:
        with self._lock:
            if self._closed:
                return
            entry = self._entries.get(contact_id)
            if entry is None or entry["token"] != token:
                return
            self._entries.pop(contact_id, None)
            self._running += 1
        self._dispatch(contact_id, version)

    def pending_count(self):
        with self._lock:
            return len(self._entries) + self._running

    @contextmanager
    def activity(self, *, incoming=False):
        with self._lock:
            if self._draining and not incoming:
                raise HTTPException(409, "正在排空回复以更新服务")
            self._running += 1
        try:
            yield
        finally:
            with self._lock:
                self._running -= 1

    def start_reply(
        self,
        callback,
        *,
        force=False,
        cancel_cid: str | None = None,
        defer_cid: str | None = None,
        defer_version: int | None = None,
    ) -> bool:
        with self._lock:
            if self._closed:
                return False
            if self._draining:
                if force:
                    raise HTTPException(409, "正在排空回复以更新服务")
                if defer_cid is not None:
                    prev = self._deferred.get(defer_cid)
                    if prev is not None and defer_version is not None:
                        self._deferred[defer_cid] = max(prev, defer_version)
                    elif defer_version is not None or defer_cid not in self._deferred:
                        self._deferred[defer_cid] = defer_version
                    return False
            if cancel_cid is not None:
                self._cancel_locked(cancel_cid)
            self._running += 1
        def run():
            try:
                callback()
            finally:
                with self._lock:
                    self._running -= 1
        threading.Thread(target=run, daemon=True).start()
        return True

    def claim_draft(self, store, draft_id, cid):
        with self._lock:
            if self._draining:
                raise HTTPException(409, "正在排空草稿以更新服务")
            return store.claim_draft_for_send(draft_id, cid)

    def drain(self, store, turns, path, timeout=120):
        with self._lock:
            self._draining = True
        deadline = time.monotonic() + timeout
        while True:
            with self._lock:
                if not (self.pending_count() or turns(store) or store.sending_draft_count()):
                    pending = []
                    message_ids = {}
                    for cid, version in self._deferred.items():
                        started = agent_loop.last_started_version(store, cid)
                        if started is None or version is None or started < version:
                            pending.append(cid)
                            message_ids[cid] = store.latest_customer_message_id(cid)
                    updater.runner.save(path, dict(drained_at=time.time(), pending=pending, message_ids=message_ids))
                    return
            if time.monotonic() >= deadline:
                raise TimeoutError("消息排空超时")
            time.sleep(.1)

    def resume(self):
        with self._lock:
            self._draining = False
            pending, self._deferred = self._deferred, {}
        for cid, version in pending.items():
            self.schedule(cid, version)

    def _cancel_locked(self, contact_id: str, *, max_version: int | None = None) -> bool:
        if max_version is None:
            self._deferred.pop(contact_id, None)
        elif contact_id in self._deferred:
            deferred_ver = self._deferred[contact_id]
            if deferred_ver is not None and deferred_ver <= max_version:
                self._deferred.pop(contact_id, None)
        entry = self._entries.get(contact_id)
        if entry is None:
            return False
        if max_version is not None:
            entry_ver = entry.get("version")
            if entry_ver is None or entry_ver > max_version:
                return False
        self._entries.pop(contact_id, None)
        entry["timer"].cancel()
        return True

    def cancel(self, contact_id: str, *, max_version: int | None = None) -> bool:
        with self._lock:
            return self._cancel_locked(contact_id, max_version=max_version)

    def pending(self, contact_id: str) -> bool:
        with self._lock:
            return contact_id in self._entries

    def close(self) -> None:
        with self._lock:
            self._closed = True
            entries = list(self._entries.values())
            self._entries.clear()
        for entry in entries:
            entry["timer"].cancel()


def redact_oauth_access(record: logging.LogRecord) -> bool:
    args = record.args
    if isinstance(args, tuple) and len(args) == 5 and isinstance(args[2], str):
        path, _, query = args[2].partition("?")
        if path in {OAUTH_CALLBACK, "/api/events"} or "media=" in query:
            record.args = (*args[:2], path, *args[3:])
    return True


logging.getLogger("uvicorn.access").addFilter(redact_oauth_access)


# ---- 请求体 ----
class ContactPatch(BaseModel):
    updates: dict[str, Any]
    # 编辑开始时看到的值：与当前值不同说明别人已经改过，拒绝覆盖
    expected: dict[str, Any] | None = None


def _same_value(a, b) -> bool:
    empty = lambda v: v is None or v == "" or v == []  # noqa: E731
    if empty(a) and empty(b):
        return True
    return json.dumps(a, ensure_ascii=False, sort_keys=True, default=str) == json.dumps(b, ensure_ascii=False, sort_keys=True, default=str)


class ContactCreate(BaseModel):
    fields: dict[str, Any] = {}
    name: str
    phone: str | None = None
    channel: str = "web"
    city: str | None = None


class TextBody(BaseModel):
    text: str
    draft_id: str | None = None
    comment: str = ""
    account_id: str | None = None

    @model_validator(mode="before")
    @classmethod
    def reject_private_message(cls, body: Any) -> Any:
        # 拒绝旧版私密请求，防止旧客户端带 private:true 时误发给骑手
        if isinstance(body, dict) and body.get("private", False) is not False:
            raise ValueError("此接口仅用于发送给骑手的消息")
        return body


class DraftSendBody(BaseModel):
    text: str = ""
    bubbles: list[str] | None = None
    comment: str = ""
    approved_action_ids: list[str] | None = None
    rejected_action_reasons: dict[str, str] = {}


class DraftRetryBody(BaseModel):
    reason: str
    rejected_action_ids: list[str] = []


class DraftDiscardBody(BaseModel):
    comment: str = ""


class AnnotationPutBody(BaseModel):
    edits: list[dict[str, Any]] = []
    comment: str = ""
    tool_feedback: list[dict[str, Any]] | None = None
    revision: int | None = None


class AnnotationPatchBody(BaseModel):
    comment: str | None = None
    chosen_bubbles: list[str] | None = None
    tool_feedback: list[dict[str, Any]] | None = None
    revision: int | None = None


class HistoryFileBody(BaseModel):
    filename: str
    content: str


class HistoryImportBody(BaseModel):
    label: str = ""
    staff_name: str = ""
    files: list[HistoryFileBody]


class CorrectionBody(BaseModel):
    strategy: str = Field(default="", max_length=1500)
    reply: str = Field(default="", max_length=1500)
    undo: str | None = None


class ProposalSettingsBody(BaseModel):
    provider: str | None = None
    model: str | None = None
    temperature: float | None = None


class ProposalRunBody(BaseModel):
    version: str | None = None
    sync: bool = False


class ProposalDecisionBody(BaseModel):
    note: str = ""
    edits: dict[str, Any] | None = None


class ProposalConflictBody(ProposalDecisionBody):
    choice: Literal["wiki", "chat", "scoped"]


class BossAcksBody(BaseModel):
    proposal_ids: list[StrictInt] = Field(min_length=1, max_length=5000)
    acked: StrictBool


class ProposalAcceptAllBody(BaseModel):
    persona_id: str | None = None
    scope: Literal["persona", "company"] = "persona"
    target: str | None = None
    category: Literal["feedback", "example"]
    run_id: int | None = None
    include_sensitive: bool = False
    note: str = ""


class ReadBody(BaseModel):
    through_id: int


class StatusBody(BaseModel):
    status: str
    awaiting_handoff: bool = False
    trigger_reply: bool = True


class InboundBody(BaseModel):
    contact_id: str | None = None
    name: str | None = None
    text: str
    channel: str = "web"


class ToolCallBody(BaseModel):
    arguments: dict[str, Any] = {}
    contact_id: str | None = None


class AssignBody(BaseModel):
    agent_id: str


class ModelTestBody(BaseModel):
    model: str | None = None
    lora: str | None = None


class EmbeddingTestBody(BaseModel):
    text: str | None = None


class PluginConfigBody(BaseModel):
    config: dict[str, Any]


class McpBody(BaseModel):
    name: str
    transport: Literal["stdio", "http"]
    command: str | None = None
    args: list[str] | None = None
    url: str | None = None
    env: dict[str, str] | None = None


class ChannelAccountCreateBody(BaseModel):
    cli_setup: Literal["new"] | None = None
    driver: str
    configured_instance: str | None = None
    managed_instance: bool = False
    name: str
    id: str | None = None
    enabled: bool = True
    config: dict[str, Any] = {}


class ChannelLoginActionBody(BaseModel):
    action: str


class ChannelAccountPatchBody(BaseModel):
    name: str | None = None
    enabled: bool | None = None
    config: dict[str, Any] | None = None


class IdentityBindBody(BaseModel):
    account_id: str
    external_user_id: str
    external_chat_id: str = ""
    union_id: str = ""
    phone: str = ""
    sender_name: str = ""
    meta: dict[str, Any] = {}


class ContactMergeBody(BaseModel):
    source_contact_id: str


# ---- SSE ----
def sse_format(event: dict) -> str:
    data = json.dumps(event, ensure_ascii=False, default=str)
    return f"id: {event['epoch']}:{event['seq']}\ndata: {data}\n\n"


# ---- 初始化 ----
def init_workspace() -> Workspace:
    ws = Workspace(os.environ.get("PCA_WORKSPACE") or "workspace")
    from .workspace_config import initialize
    ws._freshly_initialized = initialize(ws.root, ROOT / "examples/workspace")
    from .workspace_files import recover
    recover(ws.root)
    return ws


def web_roots(ws: Workspace) -> list[Path]:
    paths = (os.environ.get("PCA_WEB_DIST"), ROOT / "web" / "dist", ws.root / "web" / "dist")
    return [Path(p).resolve() for p in paths if p]


def web_dist(ws: Workspace) -> Path | None:
    for p in web_roots(ws):
        if (p / "index.html").exists():
            return p
    return None


def _default_db_path(ws: Workspace) -> str | Path:
    """解析默认 SQLite 路径：新工作区与演示工作区隔离至 <ws>/.data/，仅已识别的存量 rider 工作区回退既有 data/console.db。"""
    if os.environ.get("PCA_DB"):
        return os.environ["PCA_DB"]
    isolated = ws.root / ".data/console.db"
    if isolated.exists():
        return isolated
    legacy_db = Path("data/console.db")
    fresh = bool(getattr(ws, "_freshly_initialized", False))
    if not fresh and ws.preset == "rider" and os.getenv("PCA_DEMO_PRESET") != "rider" and legacy_db.exists():
        return "data/console.db"
    return isolated


def create_app() -> FastAPI:
    S = SimpleNamespace(
        ws=None,
        store=None,
        config={},
        staff=None,
        models=None,
        embeddings=None,
        plugins=None,
        channels=None,
        debouncer=None,
        auto_proposer=None,
        updater=None,
    )
    assignment_lock = threading.Lock()
    contact_creation_lock = threading.Lock()
    model_reference_lock = threading.RLock()

    @contextmanager
    def model_reference_transaction():
        with model_reference_lock:
            yield

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        S.ws = init_workspace()
        device_dir = Path(os.environ.get("PCA_DEVICE_DIR") or S.ws.root / ".device").resolve()
        if any(device_dir.is_relative_to(p) for p in [S.ws.files_dir.resolve(), *web_roots(S.ws)]):
            raise ValueError("PCA_DEVICE_DIR 不能放在可下载文件或前端静态目录里")
        S.access = DeviceAccess(device_dir)
        db = _default_db_path(S.ws)
        merge_started = prepare_release_persona_merge(S.ws.root, device_dir)
        S.store = Store(db, persona_merge_started_at=merge_started)
        S.config = {
            "bubble_delay": _env_float("PCA_BUBBLE_DELAY", 0.8),
            "inbound_debounce": _env_float("PCA_INBOUND_DEBOUNCE", DEFAULT_INBOUND_DEBOUNCE),
            "inbound_max_wait": _env_float("PCA_INBOUND_MAX_WAIT", DEFAULT_INBOUND_MAX_WAIT),
            "secrets_path": str(llm.secrets_path(db)),
        }
        S.staff = S.ws.staff_registry(S.store)
        S.models = llm.Models(S.ws.root, S.config["secrets_path"])
        S.embeddings = Embeddings(S.ws.root, S.config["secrets_path"])
        S.staff.ensure_default()
        S.store.assigner = lambda channel, account_id="": S.staff.for_channel(channel, account_id)["id"]
        for doc in S.ws.clients():
            S.store.ensure_conversation(doc.id, channel=str(doc.meta.get("channel") or "web"))
        staff = S.staff.list()
        agent_ids = {a["id"] for a in staff}
        default_id = next(a["id"] for a in staff if a["default"])
        for conv in S.store.conversations():
            if not conv["agent_id"]:  # 旧库补列后按渠道补分配
                S.store.assign(
                    conv["contact_id"],
                    S.staff.for_channel(conv["channel"], conv.get("channel_account_id") or "")["id"],
                )
            elif conv["agent_id"] not in agent_ids:
                S.store.assign(conv["contact_id"], default_id)
        S.plugins = PluginRegistry(S.ws.root, Path(S.config["secrets_path"]), S.store.publish)
        S.channels = ChannelManager(
            S.ws,
            S.store,
            secrets_file=Path(S.config["secrets_path"]),
            runtime_config=S.config,
            on_inbound=ingest_channel_event,
            publish=S.store.publish,
        )
        S.debouncer = InboundDebouncer(
            fire_debounced_turn,
            debounce=S.config["inbound_debounce"],
            max_wait=S.config["inbound_max_wait"],
        )
        S.auto_proposer = proposing.AutoProposer(
            S.store, S.ws, config=S.config, available_tools=lambda: list(S.plugins.available()),
        )
        S.auto_proposer.schedule_maintenance()
        S.updater = updater.Updater(ROOT, device_dir, S.store, S.debouncer, agent_loop.active_turn_count, workspace=S.ws.root)
        S.fleet = ManagedFleet(device_dir / "fleet.sqlite3")
        S.connector = Connector(app, S)
        try:
            S.connector.start()
            await run_in_threadpool(S.plugins.start)
            await run_in_threadpool(S.channels.start, external=not S.connector.is_revoked())
            print(f"[server] 工作区 {S.ws.root}；工具 {len(S.plugins.available())} 个；"
                  f"渠道账号 {len(S.channels.list())} 个；"
                  f"AI 员工 {len(S.staff.list())} 个；模型服务 {'可用' if S.models.any_usable() else '未配置'}")
            await run_in_threadpool(S.updater.ready)
            yield
        finally:
            await S.connector.close()
            S.auto_proposer.close()
            if S.debouncer is not None:
                S.debouncer.close()
            if S.channels is not None:
                await run_in_threadpool(S.channels.close)
            await run_in_threadpool(S.plugins.close)

    app = FastAPI(title="ServiceAgent", version=updater.VERSION, lifespan=lifespan)
    app.include_router(management.router)

    @app.exception_handler(StarletteHTTPException)
    async def http_error(request, exc):
        from fastapi.exception_handlers import http_exception_handler
        if request.url.path.startswith("/api/update"):
            code = {404: "NOT_FOUND", 405: "METHOD_NOT_ALLOWED"}.get(exc.status_code, "REQUEST_FAILED")
            return JSONResponse(dict(detail=str(exc.detail), code=code, data={}),
                                status_code=exc.status_code, headers=exc.headers)
        if re.fullmatch(r"/api/(?:board|contacts(?:/[^/]+)?|wiki(?:/.*)?|workspace|client-schema(?:/.*)?)", request.url.path):
            codes = {403: "FORBIDDEN_PATH", 404: "NOT_FOUND", 422: "VALIDATION_ERROR"}
            return JSONResponse(dict(detail=str(exc.detail), code=codes.get(exc.status_code, "REQUEST_FAILED"), data={}),
                                status_code=exc.status_code, headers=exc.headers)
        return await http_exception_handler(request, exc)

    @app.exception_handler(management.Problem)
    async def management_error(request, exc):
        return JSONResponse(exc.payload, status_code=exc.status)

    @app.exception_handler(RequestValidationError)
    async def validation_error(request, exc):
        from fastapi.exception_handlers import request_validation_exception_handler
        if request.url.path.startswith("/api/update"):
            return JSONResponse(dict(detail="请求参数无效", code="VALIDATION_ERROR", data={}), status_code=422)
        if request.url.path.startswith(("/api/wiki", "/api/workspace", "/api/client-schema", "/api/contacts")):
            return JSONResponse(dict(detail=str(exc), code="VALIDATION_ERROR", data={}), status_code=422)
        return await request_validation_exception_handler(request, exc)

    @app.exception_handler(updater.Conflict)
    async def update_conflict(request, exc):
        return JSONResponse(exc.payload, status_code=409)

    @app.get("/api/update")
    def update_status():
        return S.updater.check()

    @app.post("/api/update/check")
    def check_update():
        return S.updater.check(manual=True)

    @app.post("/api/update/apply", status_code=202)
    def apply_update(body: updater.ApplyBody):
        return {"job": S.updater.apply(body)}

    app.include_router(access_router)
    app.include_router(connector_router)
    app.state.pca = S
    allowed_origins = os.environ.get(
        # 本地开发 + Tauri 2 桌面/移动壳（tauri://localhost、http(s)://tauri.localhost）；部署时可用 PCA_CORS_ORIGINS 覆盖
        "PCA_CORS_ORIGINS", r"(https?://(localhost|127\.0\.0\.1|tauri\.localhost)(:\d+)?|tauri://localhost)")

    def access_error(request, detail, status):
        result = {"detail": detail}
        if request.url.path.startswith(("/api/update", "/api/workspace", "/api/client-schema", "/api/wiki", "/api/contacts", "/api/board")):
            result.update(code="UNAUTHORIZED" if status == 401 else "FORBIDDEN", data={})
            if status == 421 and request.url.path.startswith("/api/update"):
                result["code"] = "WRONG_DEVICE"
        return result

    @app.middleware("http")
    async def check_access(request: Request, call_next):
        origin = request.headers.get("origin")
        # 受信来源：无 Origin、同源或白名单。外来来源只能凭 Bearer 访问（其他设备的网页跨域调用本机）。
        request.state.trusted_origin = (not origin or origin == str(request.base_url).rstrip("/")
                                        or bool(re.fullmatch(allowed_origins, origin)))
        if (request.method in {"POST", "PATCH", "PUT", "DELETE"} and not request.state.trusted_origin
                and not request.headers.get("authorization")):
            return JSONResponse(access_error(request, "请求来源未获允许", 403), status_code=403, headers={"Cache-Control": "no-store"})
        try:
            await run_in_threadpool(authorize, request)
        except HTTPException as exc:
            return JSONResponse(access_error(request, exc.detail, exc.status_code), status_code=exc.status_code,
                                headers={**(exc.headers or {}), "Cache-Control": "no-store"})
        try:
            response = await call_next(request)
        except Exception as exc:
            if not request.url.path.startswith("/api/update"):
                raise
            logging.getLogger(__name__).error("Update request failed (%s)", type(exc).__name__)
            response = JSONResponse(dict(detail="更新服务暂不可用", code="REQUEST_FAILED", data={}), status_code=500)
        if (
            request.url.path.startswith(("/api/update", "/api/auth/", "/api/assistant/", "/api/workspace", "/api/client-schema", "/api/contacts", "/api/board", "/api/wiki"))
            or re.fullmatch(r"/api/channels/[^/]+/(?:login-(?:challenge|action)|bridge/(?:inbound|poll|result|script|launcher|test))", request.url.path)
            or response.status_code in {401, 403}
        ):
            response.headers["Cache-Control"] = "no-store"
        return response

    # 任意来源都可跨域，但外来来源拿不到 loopback 免鉴权（见 access.authorize），只能凭 Bearer。
    app.add_middleware(DeviceCORS, allow_origin_regex=r".*",
                       allow_credentials=True, allow_methods=["*"], allow_headers=["*"])

    # ---- 工具函数 ----
    def ctx(actor: str = "agent", contact_id: str | None = None) -> ToolContext:
        channels = (
            S.channels.bound_channels(actor)
            if S.channels is not None
            else build_channels(S.store, S.ws, S.config, actor)
        )
        return ToolContext(workspace=S.ws, store=S.store, channels=channels,
                           contact_id=contact_id, actor=actor, config=S.config, plugins=S.plugins)

    def schedule_auto_propose(persona_id: str | None) -> None:
        S.auto_proposer.notify(persona_id)

    def is_imported(cid: str) -> bool:
        return (S.store.conversation(cid) or {}).get("source") == "import"

    def get_doc(cid: str) -> Doc:
        try:
            doc = S.ws.client(cid)
        except ValueError as e:
            raise HTTPException(404, str(e))
        if doc is None:
            raise HTTPException(404, f"骑手不存在：{cid}")
        return doc

    def effective_client_schema() -> list[dict]:
        return management.schema_info(S)["effective_fields"]

    def contact_payload(cid: str, *, can_create: bool = True) -> dict:
        with S.ws.transaction():
            doc = get_doc(cid)
            conv = (S.store.ensure_conversation(cid, channel=str(doc.meta.get("channel") or "web"))
                    if can_create else S.store.conversation(cid))
            started_at, last_ai = S.store.thread_info(cid)
            draft = S.store.active_draft(cid)
            acct_map = {a["id"]: a["name"] for a in S.channels.list()} if S.channels is not None else {}
            identities = [
                {**item, "account_name": acct_map.get(item["account_id"], item["account_id"])}
                for item in S.store.identities_for_contact(cid)
            ]
            return {"id": cid, "meta": doc.meta, "body": doc.body, "schema": effective_client_schema(),
                    "conversation": conv,
                    "identities": identities,
                    "handoffs": S.store.handoffs("open", cid),
                    "active_draft": annotations.format_public_draft(S.store, draft) if draft else None,
                    "ai_pending": agent_loop.turn_active(S.store, cid), "started_at": started_at, "last_ai": last_ai}

    def create_contact(name: str, phone: str | None = None, channel: str = "web", city: str | None = None,
                       cid: str | None = None, *, account_id: str = "", fields=None, enforce_required=True,
                       initial_status: str | None = None) -> str:
        prefix = "r" if S.ws.preset == "rider" else "c"
        cid = cid or f"{prefix}{time.strftime('%Y%m%d%H%M%S')}{secrets.token_hex(2)}"
        schema = {f["name"]: f for f in effective_client_schema()}
        meta = {key: spec["default"] for key, spec in schema.items() if "default" in spec}
        stage = schema.get("stage", {})
        if stage.get("options"):
            meta["stage"] = stage.get("default") or stage["options"][0]
        else:
            meta.pop("stage", None)
        supplied = dict(fields or {})
        for key, value in (("name", name), ("phone", phone), ("channel", channel), ("city", city)):
            if value is not None:
                if key in schema:
                    supplied.setdefault(key, value)
                elif enforce_required and (key == "city" or key == "phone"):
                    raise management.Problem(f"字段不可用：{key}")
        try:
            for key, value in supplied.items():
                if key == "id" or key not in schema:
                    raise ValueError(f"不可设置字段：{key}")
                meta[key] = coerce(schema[key], value)
            if enforce_required:
                for key, spec in schema.items():
                    if spec.get("required") and key != "id" and meta.get(key) in (None, "", []):
                        raise ValueError(f"{key} 为必填字段")
        except ValueError as exc:
            raise management.Problem(str(exc)) from None
        meta["id"] = cid
        if not S.ws.create_client(cid, meta, f"# {name}\n\n"):
            raise HTTPException(409, f"骑手已存在：{cid}")
        S.store.ensure_conversation(cid, channel=channel, channel_account_id=account_id, status=initial_status)
        S.store.publish({"type": "contact", "contact_id": cid})
        return cid

    @contextmanager
    def message_activity(*, incoming=False):
        with S.debouncer.activity(incoming=incoming):
            yield

    @message_activity(incoming=True)
    def ingest_channel_event(event: InboundEvent) -> dict[str, Any]:
        """统一处理任意外部渠道账号的入站事件：幂等去重 + 同骑手跨渠道共享会话 + 切换活跃回复账号 + 入站防抖。"""
        text = str(event.text or "").strip()
        if not text:
            return {"ok": True, "skipped": "empty"}
        acct = S.channels.get(event.account_id) if S.channels is not None else None
        if acct is None:
            raise ChannelError(f"未知渠道账号：{event.account_id}")
        driver_id = str(acct["driver"])
        channel_type = str(event.driver or acct.get("channel_type") or driver_id)
        if not S.store.claim_inbound_event(event.account_id, event.external_event_id):
            return {"ok": True, "duplicate": True}

        try:
            with contact_creation_lock, S.ws.transaction():
                cid = S.store.resolve_identity(
                    event.account_id,
                    event.external_user_id,
                    channel_type=channel_type,
                    union_id=event.union_id,
                    phone=event.phone,
                )
                if cid is not None and S.ws.client(cid) is None:
                    cid = None
                if cid is None and event.phone:
                    norm_phone = Store.normalize_phone(event.phone)
                    if norm_phone:
                        for doc in S.ws.clients():
                            if Store.normalize_phone(doc.meta.get("phone")) == norm_phone:
                                cid = doc.id
                                break
                if cid is None:
                    display_name = (event.sender_name or "").strip() or event.external_user_id
                    clean_phone = Store.normalize_phone(event.phone) or (event.phone or "").strip() or None
                    acct_cfg = acct.get("config") if isinstance(acct.get("config"), dict) else {}
                    reply_mode = str(acct_cfg.get("default_reply_mode") or "").strip().lower()
                    init_status = reply_mode if reply_mode in ("bot", "draft", "human") else None
                    cid = create_contact(
                        display_name,
                        phone=clean_phone,
                        channel=channel_type,
                        account_id=event.account_id, enforce_required=False,
                        initial_status=init_status,
                    )
                S.store.upsert_channel_identity(
                    event.account_id,
                    event.external_user_id,
                    driver=driver_id,
                    channel_type=channel_type,
                    contact_id=cid,
                    external_chat_id=event.external_chat_id or event.external_user_id,
                    union_id=event.union_id,
                    phone=event.phone,
                    sender_name=event.sender_name,
                    meta=event.meta,
                )

            # 共享会话：保留原联系人历史，将当前活跃出站路由切到本次发消息的账号；若该渠道已显式绑定某 AI 员工，同步路由给该员工
            S.store.update_conversation_route(cid, channel=channel_type, account_id=event.account_id)
            claimed = S.staff.claimed_by(channel_type, event.account_id)
            if claimed is not None:
                cur_conv = S.store.conversation(cid)
                if cur_conv and cur_conv.get("agent_id") != claimed["id"]:
                    S.store.assign(cid, claimed["id"])
            msg_meta: dict[str, Any] = {
                "channel": channel_type,
                "account_id": event.account_id,
                "account_name": acct["name"],
                "external_user_id": event.external_user_id,
                "external_chat_id": event.external_chat_id or event.external_user_id,
                **({"external_event_id": event.external_event_id} if event.external_event_id else {}),
                **(event.meta or {}),
            }
            msg = S.store.add_message(cid, "customer", text, kind=event.kind or "text", meta=msg_meta)
        except Exception:
            S.store.release_inbound_event(event.account_id, event.external_event_id)
            raise
        S.store.update_inbound_event(event.account_id, event.external_event_id, cid, msg.get("id"))
        ver = S.store.turn_version(cid)
        conv = S.store.conversation(cid)
        if conv and conv["status"] in ("bot", "draft") and agent_loop.can_auto_reply(ctx("agent", cid), cid):
            S.debouncer.schedule(cid, version=ver)
        return {"ok": True, "contact_id": cid, "message": msg}

    # ---- AI 员工 / 模型服务 ----
    @app.exception_handler(RevisionConflict)
    async def agent_revision_conflict(request, exc):
        return JSONResponse({"detail": exc.detail}, status_code=409)

    def replay_creation(scope, request_id):
        if request_id is None:
            return
        if not isinstance(request_id, str) or not request_id.strip():
            raise HTTPException(422, "client_request_id 需要是非空字符串")
        record = S.store.created_resource(scope, request_id)
        if record:
            aid, ver = record
            agent = S.staff.get(aid)
            if agent and (ver is None or ver in agent["versions"]):
                return agent_payload(S.staff.get(aid, full=True, version=ver))

    def agent_payload(a: dict, load: dict | None = None) -> dict:
        load = S.store.agent_load() if load is None else load
        out = {k: a[k] for k in ("id", "name", "avatar", "enabled", "description", "default", "persona_id",
                                 "persona_version", "persona_name", "active_version", "versions", "model", "tools", "skills", "channels")}
        out["conversations"] = load.get(a["id"], 0) + (load.get(None, 0) if a["default"] else 0)
        for k in ("persona", "playbook", "version", "active_model", "settings_revision", "version_revision"):
            if k in a:
                out[k] = a[k]
        return out

    def get_agent_or_404(aid: str, full: bool = False, version: str | None = None) -> dict:
        try:
            a = S.staff.get(aid, full=full, version=version)
        except ValueError as e:
            raise HTTPException(422, str(e)) from None
        if a is None:
            raise HTTPException(404, f"员工不存在：{aid}")
        return a

    def check_agent_fields(fields: dict, previous_tools: list[str] | None = None,
                           previous_skills: list[str] | None = None) -> None:
        tools = fields.get("tools") or []
        if isinstance(tools, str):
            tools = [t.strip() for t in tools.split(",") if t.strip()]
        if not isinstance(tools, list) or any(not isinstance(t, str) for t in tools):
            raise HTTPException(422, "tools 需要是工具名列表")
        if tools:
            known = set(S.plugins.available()).union(previous_tools or ())
            bad = [t for t in tools if t.strip() and S.plugins.resolve(t.strip()) not in known]
            if bad:
                raise HTTPException(422, f"没有这些工具：{', '.join(bad)}；可用：{', '.join(sorted(known))}")
        if "skills" in fields and fields["skills"] is not None:
            skills = fields["skills"]
            if isinstance(skills, str):
                skills = [s.strip() for s in skills.split(",") if s.strip()]
            if not isinstance(skills, list) or any(not isinstance(s, str) for s in skills):
                raise HTTPException(422, "skills 需要是技能 ID 列表")
            if skills:
                known_skills = {s["id"] for s in S.ws.skills()}.union(previous_skills or ())
                bad_skills = [s for s in skills if s.strip() and s.strip() not in known_skills]
                if bad_skills:
                    raise HTTPException(422, f"没有这些技能：{', '.join(bad_skills)}")
        m = fields.get("model")
        if isinstance(m, dict) and m.get("provider"):
            prov = S.models.get(m["provider"])
            if prov is None:
                raise HTTPException(422, f"模型服务不存在：{m['provider']}")
            if m.get("lora") and not prov["supports_lora"]:
                raise HTTPException(422, f"模型服务 {prov['id']} 不支持 LoRA")
        if isinstance(m, dict) and m.get("embedding") and S.embeddings.get(m["embedding"]) is None:
            raise HTTPException(422, f"向量模型不存在：{m['embedding']}")

    def get_model_or_404(mid: str) -> dict:
        m = S.models.get(mid)
        if m is None:
            raise HTTPException(404, f"模型服务不存在：{mid}")
        return m

    def get_embedding_or_404(eid: str) -> dict:
        e = S.embeddings.get(eid)
        if e is None:
            raise HTTPException(404, f"Embedding 服务不存在：{eid}")
        return e

    def start_turn(
        cid: str,
        force: bool = False,
        *,
        mode: str | None = None,
        cancel_cid: str | None = None,
        defer_cid: str | None = None,
        defer_version: int | None = None,
    ) -> bool:
        def run():
            snap_msg_id = S.store.latest_customer_message_id(cid)
            res = agent_loop.run_turn(ctx("agent", cid), cid, force, mode=mode)
            if S.updater is not None and isinstance(res, dict) and res.get("skipped") != "busy":
                S.updater.acknowledge_catchup(cid, msg_id=snap_msg_id)
        return S.debouncer.start_reply(
            run,
            force=force,
            cancel_cid=cancel_cid,
            defer_cid=defer_cid,
            defer_version=defer_version,
        )

    def cancel_debounce(cid: str, *, max_version: int | None = None) -> None:
        if S.debouncer is not None:
            S.debouncer.cancel(cid, max_version=max_version)

    def fire_debounced_turn(cid: str, version: int | None = None) -> None:
        if S.debouncer is not None and S.debouncer.closed:
            return
        snap_msg_id = S.store.latest_customer_message_id(cid)
        if version is not None:
            started_ver = agent_loop.last_started_version(S.store, cid)
            if started_ver is not None and started_ver >= version:
                if S.updater is not None:
                    S.updater.acknowledge_catchup(cid, msg_id=snap_msg_id)
                return
        try:
            if S.ws.client(cid) is None:
                if S.updater is not None:
                    S.updater.acknowledge_catchup(cid, msg_id=snap_msg_id)
                return
        except ValueError:
            return
        conv = S.store.conversation(cid)
        if not conv or conv["status"] not in ("bot", "draft"):
            if S.updater is not None:
                S.updater.acknowledge_catchup(cid, msg_id=snap_msg_id)
            return
        if agent_loop.can_auto_reply(ctx("agent", cid), cid):
            start_turn(cid)
        elif S.updater is not None:
            S.updater.acknowledge_catchup(cid, msg_id=snap_msg_id)

    # ---- 基础 ----
    @app.get("/api/health")
    def health():
        amap_config = S.plugins.config_for("amap")
        return {"llm": S.models.any_usable(), "amap": S.plugins.enabled("amap")
                and bool(amap_config.get("api_key") or os.environ.get("AMAP_KEY")), "workspace": str(S.ws.root)}

    # ---- 会话 ----
    def conv_item(c: dict, meta: dict, open_handoff: bool, has_draft: bool = False,
                  acct_names: dict[str, str] | None = None) -> dict:
        aid = c.get("channel_account_id") or ""
        if acct_names is None and S.channels is not None:
            acct_names = {a["id"]: a["name"] for a in S.channels.list()}
        return {"contact_id": c["contact_id"], "name": str(meta.get("name") or c["contact_id"]), "stage": meta.get("stage"),
                "channel": c["channel"], "channel_account_id": aid,
                "account_name": (acct_names or {}).get(aid) if aid else None,
                "status": c["status"], "unread": c["unread"],
                "updated_at": c["updated_at"], "last_text": c["last_text"], "last_role": c["last_role"],
                "last_kind": c["last_kind"], "open_handoff": open_handoff, "has_draft": has_draft,
                "agent_id": c.get("agent_id"), "tags": meta.get("tags") or []}

    @app.get("/api/conversations")
    def conversations(status: str | None = None, q: str | None = None, account_id: str | None = None):
        if status and status not in STATUSES:
            raise HTTPException(422, f"status 只能取：{' / '.join(STATUSES)}")
        docs = {d.id: d.meta for d in S.ws.clients()}
        open_ids = {h["contact_id"] for h in S.store.handoffs("open")}
        draft_ids = S.store.active_draft_contact_ids()
        acct_names = {a["id"]: a["name"] for a in S.channels.list()} if S.channels is not None else {}
        needle = (q or "").strip().lower()
        out = []
        for c in S.store.conversations(status):
            if account_id and (c.get("channel_account_id") or "") != account_id:
                continue
            meta = docs.get(c["contact_id"], {})
            name = str(meta.get("name") or c["contact_id"])
            if needle and not any(needle in str(v).lower() for v in
                                  (name, meta.get("phone") or "", c["last_text"] or "")):
                continue
            out.append(conv_item(c, meta, c["contact_id"] in open_ids, c["contact_id"] in draft_ids, acct_names))
        return out

    @app.get("/api/board")
    def board():
        """老板台总表：每位骑手一行，带会话状态、档案字段与最新未处理的转人工。"""
        with S.ws.transaction():
            docs = {d.id: d.meta for d in S.ws.clients()}
            handoffs: dict[str, dict] = {}
            for h in S.store.handoffs("open"):  # 按 id 倒序，保留每人最新一条
                handoffs.setdefault(h["contact_id"], h)
            draft_ids = S.store.active_draft_contact_ids()
            rows = []
            for c in S.store.conversations(None):
                meta = docs.get(c["contact_id"], {})
                h = handoffs.get(c["contact_id"])
                rows.append({**conv_item(c, meta, h is not None, c["contact_id"] in draft_ids), "meta": meta,
                             "handoff": {k: h[k] for k in ("reason", "urgency", "created_at")} if h else None})
            return {"schema": effective_client_schema(), "rows": rows}

    # ---- 骑手档案 ----
    @app.get("/api/contacts/{cid}")
    def get_contact(cid: str, request: Request):
        return contact_payload(cid, can_create=request.state.level == "operate")

    @app.delete("/api/contacts/{cid}", status_code=204)
    def delete_contact(cid: str):
        with contact_creation_lock:
            get_doc(cid)
            cancel_debounce(cid)
            if not S.ws.delete_client(cid, S.store.delete_contact):
                raise HTTPException(404, "骑手档案不存在")
        if S.updater is not None:
            S.updater.acknowledge_catchup(cid)
        S.store.publish({"type": "contact", "contact_id": cid, "deleted": True})

    @app.patch("/api/contacts/{cid}")
    def patch_contact(cid: str, body: ContactPatch):
        with S.ws.transaction():
            doc = get_doc(cid)
            if body.expected and any(not _same_value(doc.meta.get(k), v) for k, v in body.expected.items()):
                return JSONResponse({"code": "CONTACT_CONFLICT", "detail": "这项内容刚被别人修改过", "data": {"contact": contact_payload(cid)}},
                                    status_code=409)
            try:
                S.ws.update_client(cid, body.updates, actor="human")
            except (ValueError, KeyError) as e:
                raise management.Problem(str(e)) from None
        S.store.publish({"type": "contact", "contact_id": cid})
        return contact_payload(cid)

    @app.post("/api/contacts")
    def post_contact(body: ContactCreate):
        if not body.name.strip():
            raise management.Problem("称呼不能为空")
        for key in (body.model_fields_set - {"fields"}) & body.fields.keys():
            if getattr(body, key) != body.fields[key]:
                raise management.Problem(f"字段冲突：{key}")
        with S.ws.transaction():
            cid = create_contact(body.name.strip(), body.phone, body.fields.get("channel", body.channel), body.city,
                                 fields=body.fields)
            return contact_payload(cid)

    # ---- 消息 ----
    @app.get("/api/contacts/{cid}/messages")
    def get_messages(cid: str, request: Request, limit: int = Query(200, ge=1, le=1000), before_id: int | None = None,
                     after_id: int | None = None):
        if is_imported(cid):
            raise HTTPException(404, f"骑手不存在：{cid}")
        if before_id is not None and after_id is not None:
            raise HTTPException(422, "只能指定一个消息游标")
        msgs = S.store.messages(cid, limit=limit, before_id=before_id, after_id=after_id)
        if before_id is None and msgs and request.state.level == "operate":
            S.store.mark_read(cid, msgs[-1]["id"])
        return msgs

    @app.post("/api/contacts/{cid}/read", status_code=204)
    def mark_read(cid: str, body: ReadBody):
        if is_imported(cid):
            raise HTTPException(404, f"骑手不存在：{cid}")
        S.store.mark_read(cid, body.through_id)

    @app.post("/api/contacts/{cid}/messages")
    @message_activity()
    def post_message(cid: str, body: TextBody):
        get_doc(cid)
        if not body.text.strip():
            raise HTTPException(422, "消息不能为空")
        snap_ver = S.store.turn_version(cid)
        snap_msg_id = S.store.latest_customer_message_id(cid)
        c = ctx("human", cid)
        claimed_draft: dict[str, Any] | None = None
        if body.draft_id:
            peek = S.store.get_draft(body.draft_id)
            if peek is not None and peek.get("consumed_at") is None:
                if peek["contact_id"] != cid:
                    raise HTTPException(404, "草稿不存在或不属于当前会话")
                if peek.get("status") == "sending":
                    raise HTTPException(409, "草稿正在发送中，请稍候")
                if peek.get("status") == "open":
                    actions = [a for a in (peek.get("pending_actions") or []) if isinstance(a, dict) and a.get("name")]
                    if actions:
                        raise HTTPException(409, "该草稿包含待审批写操作，请通过审批发送接口提交")
                    claimed_draft = S.debouncer.claim_draft(S.store, body.draft_id, cid)
                    if claimed_draft is None:
                        raise HTTPException(409, "草稿已被其他操作处理，请刷新")

        cancel_debounce(cid, max_version=snap_ver)
        if claimed_draft is not None:
            draft_text = join_bubbles(split_bubbles(claimed_draft.get("text") or ""))
            body_norm = join_bubbles(split_bubbles(body.text))
            draft_edited = bool(body_norm) and annotations._compact_ws(body_norm) != annotations._compact_ws(draft_text)
            c = agent_loop._with_meta(c, {"from_draft": True, "draft_id": body.draft_id, "edited": draft_edited})
        try:
            sent = c.channel_for(cid, account_id=body.account_id).send_text(cid, body.text)
        except (ChannelDeliveryError, RuntimeError) as e:
            if claimed_draft is not None:
                reopened = S.store.reopen_draft(body.draft_id, cid)
                pub = annotations.format_public_draft(S.store, reopened) if reopened else None
                S.store.publish({"type": "draft", "contact_id": cid, "draft": pub})
                return JSONResponse(status_code=502, content={"detail": str(e) or "消息发送失败，已保留审批方案", "draft": pub})
            raise HTTPException(502, str(e) or "消息发送失败")
        except Exception:
            if claimed_draft is not None:
                reopened = S.store.reopen_draft(body.draft_id, cid)
                pub = annotations.format_public_draft(S.store, reopened) if reopened else None
                S.store.publish({"type": "draft", "contact_id": cid, "draft": pub})
                return JSONResponse(status_code=502, content={"detail": "消息发送失败，已保留审批方案", "draft": pub})
            raise

        if claimed_draft is not None:
            finalized = S.store.finalize_draft_sent(body.draft_id, cid) or claimed_draft
            try:
                lineage = S.store.draft_lineage(body.draft_id)
                sent_list = sent if isinstance(sent, list) else ([sent] if sent else [])
                sent_text = join_bubbles(
                    str(m.get("text") or "") for m in sent_list if m and str(m.get("text") or "").strip()
                )
                draft_text = join_bubbles(split_bubbles(finalized.get("text") or ""))
                human_authored_reply = bool(sent_text) and annotations._compact_ws(sent_text) != annotations._compact_ws(draft_text)
                ann = annotations.record_draft_edit(
                    S.store,
                    S.ws,
                    cid,
                    body.draft_id,
                    sent,
                    human_authored_reply=human_authored_reply,
                    comment=body.comment,
                    draft=finalized,
                    lineage=lineage,
                    config=S.config,
                )
                if ann is not None:
                    S.store.publish({"type": "annotation", "contact_id": cid, "annotation": ann})
                    schedule_auto_propose(ann.get("persona_id"))
            except Exception:
                logging.getLogger(__name__).warning("记录草稿改写标注失败（contact_id=%s）", cid, exc_info=True)
            rem = S.store.active_draft(cid)
            S.store.publish({
                "type": "draft",
                "contact_id": cid,
                "draft": annotations.format_public_draft(S.store, rem) if rem else None,
                "cleared_id": body.draft_id,
            })
        else:  # 人工亲自打字发出的回复：记为学习材料
            try:
                owner = S.staff.resolve(S.store.conversation(cid).get("agent_id"))
                ann = annotations.record_human_reply(
                    S.store, S.ws, cid, sent,
                    staff_meta={"agent_id": owner.get("id"), "persona_id": owner["id"],
                                "persona_version": owner["active_version"]},
                    config=S.config,
                )
                if ann is not None:
                    S.store.publish({"type": "annotation", "contact_id": cid, "annotation": ann})
                    schedule_auto_propose(ann.get("persona_id"))
            except Exception:
                logging.getLogger(__name__).warning("记录人工回复学习样本失败（contact_id=%s）", cid, exc_info=True)
        if S.updater is not None:
            S.updater.acknowledge_catchup(cid, msg_id=snap_msg_id)
        return sent

    @app.get("/api/contacts/{cid}/export")
    def export_messages(cid: str):
        get_doc(cid)
        labels = {"human": "人工", "agent": "AI", "customer": "骑手", "system": "系统"}

        def stream():
            cursor = 0
            while batch := S.store.messages(cid, limit=200, after_id=cursor):
                for message in batch:
                    cursor = message["id"]
                    if message["meta"].get("event") == "tool":
                        continue
                    stamp = time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(message["created_at"]))
                    label = labels[message["role"]]
                    yield f"[{stamp}] {label}：{message['text']}\n\n"

        return StreamingResponse(stream(), media_type="text/plain", headers={
            "Content-Disposition": f"attachment; filename*=UTF-8''{quote(cid)}.txt",
            "Cache-Control": "no-store",
        })

    @app.post("/api/contacts/{cid}/files")
    async def post_file(cid: str, request: Request):
        with (S.debouncer.activity() if S.debouncer is not None else nullcontext()):
            get_doc(cid)
            snap_ver = S.store.turn_version(cid)
            snap_msg_id = S.store.latest_customer_message_id(cid)
            c = ctx("human", cid)
            if request.headers.get("content-type", "").startswith("multipart/"):
                form = await request.form()
                up = form.get("file")
                if up is None or not hasattr(up, "read"):
                    raise HTTPException(422, "缺少文件字段 file")
                name = re.sub(r"[^\w.\-()一-鿿]+", "_", Path(up.filename or "file").name).strip("._") or "file"
                dest_dir = S.ws.files_dir / "uploads"
                dest_dir.mkdir(parents=True, exist_ok=True)
                if dest_dir.resolve().parent != S.ws.files_dir.resolve():
                    raise HTTPException(400, "上传目录无效")
                buf = await up.read()
                dest = dest_dir / name
                n = 1
                while True:
                    try:
                        with dest.open("xb") as output:
                            output.write(buf)
                        break
                    except FileExistsError:
                        dest = dest_dir / f"{Path(name).stem}-{n}{Path(name).suffix}"
                        n += 1
                rel = dest.relative_to(S.ws.files_dir).as_posix()
                caption = str(form.get("caption") or "")
            else:
                data = await request.json()
                rel, caption = str(data.get("path") or ""), str(data.get("caption") or "")
            try:
                sent = await run_in_threadpool(c.channel_for(cid).send_file, cid, rel, caption)
                cancel_debounce(cid, max_version=snap_ver)
                if S.updater is not None:
                    S.updater.acknowledge_catchup(cid, msg_id=snap_msg_id)
                return sent
            except ValueError as e:
                raise HTTPException(404, str(e))
            except (ChannelDeliveryError, RuntimeError) as e:
                raise HTTPException(502, str(e) or "文件发送失败")

    @app.get("/api/files")
    def list_files():
        root = S.ws.files_dir
        if not root.exists():
            return []
        return [{"path": p.relative_to(root).as_posix(), "name": p.name, "size": p.stat().st_size}
                for p in sorted(root.rglob("*")) if p.is_file()
                and not any(part.startswith(".") for part in p.relative_to(root).parts)]

    @app.get("/api/files/{path:path}")
    def get_file(path: str):
        try:
            p = S.ws.safe_file(path)
        except ValueError as e:
            raise HTTPException(404, str(e))
        return FileResponse(p, filename=p.name)

    # ---- 会话状态 ----
    @app.post("/api/contacts/{cid}/status")
    def set_status(cid: str, body: StatusBody):
        if body.status not in STATUSES:
            raise HTTPException(422, f"status 只能取：{' / '.join(STATUSES)}")
        get_doc(cid)
        prev_conv = S.store.ensure_conversation(cid)
        prev_status = prev_conv.get("status")
        had_open_handoffs = bool(S.store.handoffs("open", cid))
        already_bot_active = (
            body.status == "bot"
            and not body.awaiting_handoff
            and prev_status == "bot"
            and not had_open_handoffs
            and agent_loop.turn_active(S.store, cid)
        )
        if already_bot_active:
            for cleared_id in S.store.supersede_open_drafts(cid, returned_to_ai=True):
                S.store.publish({"type": "draft", "contact_id": cid, "draft": None, "cleared_id": cleared_id})
            return contact_payload(cid)
        clear_drafts = body.status in ("resolved", "bot") or (prev_status == "draft" and body.status != "draft")
        if body.awaiting_handoff:
            if body.status != "human":
                raise HTTPException(422, "待人工需要人工接待状态")
            S.store.create_handoff(cid, "客服将会话放回待人工")
            if clear_drafts:
                for cleared_id in S.store.supersede_open_drafts(cid):
                    S.store.publish({"type": "draft", "contact_id": cid, "draft": None, "cleared_id": cleared_id})
        else:
            S.store.set_status(cid, body.status, close_handoffs=True, clear_drafts=clear_drafts)
        cancel_debounce(cid)
        if body.status not in ("bot", "draft") and S.updater is not None:
            S.updater.acknowledge_catchup(cid)
        if (
            body.status == "bot"
            and body.trigger_reply
            and agent_loop.can_auto_reply(ctx("agent", cid), cid)
        ):
            start_turn(
                cid,
                mode="bot",
                cancel_cid=cid,
                defer_cid=cid,
                defer_version=S.store.turn_version(cid),
            )
        return contact_payload(cid)

    # ---- 入口：骑手消息 ----
    @app.post("/api/inbound")
    @message_activity(incoming=True)
    def inbound(body: InboundBody):
        if not body.text.strip():
            raise HTTPException(422, "消息不能为空")
        cid = body.contact_id
        if cid and is_imported(cid):
            raise HTTPException(409, "导入的历史对话为只读，不能写入新消息")
        with contact_creation_lock, S.ws.transaction():
            if cid:
                try:
                    exists = S.ws.client(cid) is not None
                except ValueError as e:
                    raise HTTPException(422, str(e))
                if not exists:
                    create_contact(body.name or cid, channel=body.channel, cid=cid, enforce_required=False)
            else:
                if not (body.name or "").strip():
                    raise HTTPException(422, "需要 contact_id 或 name")
                name = body.name.strip()
                cid = next((d.id for d in S.ws.clients() if str(d.meta.get("name")) == name), None) \
                    or create_contact(name, channel=body.channel, enforce_required=False)
        S.store.ensure_conversation(cid, channel=body.channel)
        msg = S.store.add_message(cid, "customer", body.text)
        ver = S.store.turn_version(cid)
        if S.store.conversation(cid)["status"] in ("bot", "draft") and agent_loop.can_auto_reply(ctx("agent", cid), cid):
            S.debouncer.schedule(cid, version=ver)
        return {"contact_id": cid, "message": msg}

    # ---- AI 与实时草稿 ----
    @app.post("/api/contacts/{cid}/agent/reply")
    def agent_reply(cid: str):
        get_doc(cid)
        start_turn(cid, force=True, mode="bot", cancel_cid=cid)
        return {"started": True}

    @app.get("/api/contacts/{cid}/draft")
    def get_draft(cid: str):
        get_doc(cid)
        d = S.store.active_draft(cid)
        return {"draft": annotations.format_public_draft(S.store, d) if d else None}

    @app.post("/api/contacts/{cid}/agent/draft")
    @message_activity()
    def agent_draft(cid: str):
        get_doc(cid)
        snap_ver = S.store.turn_version(cid)
        snap_msg_id = S.store.latest_customer_message_id(cid)
        c = ctx("agent", cid)
        if not agent_loop.target_of(c, agent_loop.staff_of(c, cid)).usable:
            raise HTTPException(503, "LLM 未配置：该员工的模型服务不可用")
        cancel_debounce(cid, max_version=snap_ver)
        try:
            draft_res = agent_loop.draft_reply_with_meta(c, cid)
        except llm.LLMError as e:
            raise HTTPException(502, str(e))
        if draft_res.get("superseded") or S.store.control_version(cid) != draft_res.get("control_version"):
            raise HTTPException(409, "会话状态已变更，本次草稿已取消")
        text = str(draft_res["text"] or "")
        tool_trace = draft_res.get("tool_trace") or []
        pending_actions = draft_res.get("pending_actions") or []
        saved = annotations.create_draft(
            S.store,
            S.ws,
            cid,
            text,
            meta=draft_res.get("meta"),
            tool_trace=tool_trace,
            pending_actions=pending_actions,
            trajectory=draft_res.get("trajectory"),
            turn_id=draft_res.get("turn_id"),
            raw_context=draft_res.get("raw_context"),
            last_customer_id=draft_res.get("last_customer_id"),
            tools=draft_res.get("tools"),
            config=S.config,
        ) if (text.strip() or pending_actions) else None
        pub = annotations.format_public_draft(S.store, saved) if saved else None
        if pub is not None:
            S.store.publish({"type": "draft", "contact_id": cid, "draft": pub})
        if S.updater is not None:
            S.updater.acknowledge_catchup(cid, msg_id=snap_msg_id)
        return {
            "draft": text,
            "draft_id": saved["id"] if saved else None,
            "draft_obj": pub,
            "tool_trace": pub["tool_trace"] if pub else tool_trace,
            "pending_actions": pub["pending_actions"] if pub else [],
        }

    @app.post("/api/contacts/{cid}/drafts/{draft_id}/send")
    @message_activity()
    def send_draft(cid: str, draft_id: str, body: DraftSendBody):
        get_doc(cid)
        snap_ver = S.store.turn_version(cid)
        snap_msg_id = S.store.latest_customer_message_id(cid)
        peek = S.store.get_draft(draft_id)
        if peek is None or peek["contact_id"] != cid:
            raise HTTPException(404, "草稿不存在或已处理")
        if peek.get("status") == "sending":
            raise HTTPException(409, "草稿正在发送中，请稍候")
        if peek.get("consumed_at") is not None or peek.get("status") != "open":
            raise HTTPException(404, "草稿不存在或已处理")

        if body.bubbles is not None:
            cleaned_bubbles = [clean_bubble_text(b) for b in body.bubbles if clean_bubble_text(b)]
            final_text = join_bubbles(cleaned_bubbles)
        else:
            final_text = join_bubbles(split_bubbles(body.text))

        all_actions = [a for a in (peek.get("pending_actions") or []) if isinstance(a, dict) and a.get("name")]
        if body.approved_action_ids is None:
            approved_ids = {str(a.get("id") or "") for a in all_actions}
        else:
            approved_ids = {str(aid) for aid in body.approved_action_ids}
        approved_actions = [a for a in all_actions if str(a.get("id") or "") in approved_ids]
        rejected_actions = [a for a in all_actions if str(a.get("id") or "") not in approved_ids]

        if not final_text and not approved_actions:
            raise HTTPException(422, "回复内容和待执行操作不能同时为空")

        draft = S.debouncer.claim_draft(S.store, draft_id, cid)
        if draft is None:
            raise HTTPException(409, "草稿已被其他操作处理，请刷新")
        cancel_debounce(cid, max_version=snap_ver)

        raw_rejected = join_bubbles(split_bubbles(draft.get("text") or ""))
        is_text_edited = bool(final_text) and annotations._compact_ws(final_text) != annotations._compact_ws(raw_rejected)
        if not final_text and raw_rejected:
            is_text_edited = True
        has_comment = bool((body.comment or "").strip())
        is_modified = is_text_edited or has_comment or bool(rejected_actions)

        draft_meta = dict(draft.get("meta") or {})
        turn_id = str(draft.get("turn_id") or draft_meta.get("turn_id") or f"draft:{draft_id}")

        # 将起草阶段已执行的只读工具事件落入消息流（重试时按 turn_id 下同名同参去重，避免重复写入）
        existing_turn_msgs = S.store.messages_by_turn(cid, turn_id)
        existing_tool_counts: Counter[tuple[str, str]] = Counter(
            (
                str((m.get("meta") or {}).get("name") or ""),
                json.dumps((m.get("meta") or {}).get("arguments") or {}, ensure_ascii=False, sort_keys=True),
            )
            for m in existing_turn_msgs
            if m.get("kind") == "event" and (m.get("meta") or {}).get("event") == "tool"
        )
        for ev in draft.get("tool_trace") or []:
            if not isinstance(ev, dict) or ev.get("staged"):
                continue
            name = str(ev.get("name") or "")
            if not name:
                continue
            ev_args = ev.get("arguments") if isinstance(ev.get("arguments"), dict) else {}
            ev_key = (name, json.dumps(ev_args, ensure_ascii=False, sort_keys=True))
            if existing_tool_counts[ev_key] > 0:
                existing_tool_counts[ev_key] -= 1
                continue
            preview = str(ev.get("result") or "")
            S.store.add_message(
                cid,
                "system",
                f"{name}：{preview}",
                kind="event",
                meta={
                    "event": "tool",
                    "name": name,
                    "arguments": ev_args,
                    "ok": bool(ev.get("ok", True)),
                    "result": preview,
                    "turn_id": turn_id,
                },
            )

        # 执行人工批准的待执行写操作：始终以 agent 边界 + enforce_contact_scope=True 执行，绝不因改稿降级为 human 绕过跨会话校验
        base_action_ctx = replace(ctx("agent", cid), config={**S.config, "enforce_contact_scope": True})
        if not is_modified:
            action_ctx = agent_loop._with_meta(
                base_action_ctx,
                {**draft_meta, "turn_id": turn_id, "draft_id": draft_id, "approved_by": "human"},
            )
        else:
            action_ctx = agent_loop._with_meta(
                base_action_ctx,
                {
                    "turn_id": turn_id,
                    "draft_id": draft_id,
                    "from_draft": True,
                    "approved_by": "human",
                    **{k: draft_meta.get(k) for k in ("agent_id", "persona_id", "persona_version") if draft_meta.get(k)},
                },
            )

        normal_actions = [a for a in approved_actions if a.get("name") != "handoff_human"]
        handoff_actions = [a for a in approved_actions if a.get("name") == "handoff_human"]
        action_results: list[dict[str, Any]] = []
        completed_ids: list[str] = []

        def _reopen_and_502(detail: str) -> JSONResponse:
            reopened = S.store.reopen_draft(draft_id, cid, completed_action_ids=completed_ids)
            pub = annotations.format_public_draft(S.store, reopened) if reopened else None
            S.store.publish({"type": "draft", "contact_id": cid, "draft": pub})
            return JSONResponse(
                status_code=502,
                content={"detail": detail, "action_results": action_results, "draft": pub},
            )

        def _run_staged_action(act: dict[str, Any]) -> bool:
            aname = S.plugins.resolve(str(act["name"]))
            aargs = act.get("arguments") if isinstance(act.get("arguments"), dict) else {}
            private = bool(act.get("private")) or (S.plugins is not None and S.plugins.external_tool(aname))
            try:
                res = call_tool(action_ctx, aname, aargs)
            except Exception:
                res = {"ok": False, "error": "工具执行异常"}
            ok = bool(isinstance(res, dict) and res.get("ok"))
            preview = ("执行成功" if ok else "执行失败") if private else agent_loop._preview(res)
            S.store.add_message(
                cid,
                "system",
                f"{aname}：{preview}",
                kind="event",
                meta={
                    "event": "tool",
                    "name": aname,
                    "arguments": {} if private else aargs,
                    "ok": ok,
                    "result": preview,
                    "turn_id": turn_id,
                },
            )
            if private:
                action_results.append({
                    "id": act.get("id"),
                    "name": aname,
                    "ok": ok,
                    "result": preview,
                    "error": None if ok else "执行失败",
                })
            else:
                action_results.append({
                    "id": act.get("id"),
                    "name": aname,
                    "ok": ok,
                    "result": res.get("result") if isinstance(res, dict) else None,
                    "error": res.get("error") if isinstance(res, dict) else "工具执行异常",
                })
            if ok and act.get("id"):
                completed_ids.append(str(act["id"]))
            return ok

        for act in normal_actions:
            if not _run_staged_action(act):
                return _reopen_and_502(f"操作 {act['name']} 执行失败，已保留审批方案")

        sent_messages: list[dict[str, Any]] = []
        if final_text:
            try:
                if is_modified:
                    send_ctx = agent_loop._with_meta(
                        ctx("human", cid),
                        {
                            "turn_id": turn_id,
                            "draft_id": draft_id,
                            "from_draft": True,
                            "edited": is_text_edited,
                            **{k: draft_meta.get(k) for k in ("agent_id", "persona_id", "persona_version") if draft_meta.get(k)},
                        },
                    )
                    sent_messages = deliver_text(send_ctx.channel_for(cid), cid, final_text, role="human", delay=0)
                else:
                    send_ctx = agent_loop._with_meta(
                        ctx("agent", cid),
                        {**draft_meta, "turn_id": turn_id, "draft_id": draft_id, "approved_by": "human"},
                    )
                    sent_messages = deliver_text(send_ctx.channel_for(cid), cid, final_text, role="agent", delay=0)
            except Exception:
                return _reopen_and_502("消息发送失败，已保留审批方案")

        for act in handoff_actions:
            if not _run_staged_action(act):
                if not final_text:
                    return _reopen_and_502(f"操作 {act['name']} 执行失败，已保留审批方案")

        finalized = S.store.finalize_draft_sent(draft_id, cid) or draft
        lineage = S.store.draft_lineage(draft_id)
        has_lineage = len(lineage) >= 2

        ann = None
        if is_modified or has_lineage:
            try:
                ann = annotations.record_draft_edit(
                    S.store,
                    S.ws,
                    cid,
                    draft_id,
                    sent_messages,
                    human_authored_reply=bool(final_text) and is_text_edited,
                    comment=body.comment,
                    draft=finalized,
                    lineage=lineage,
                    max_edit_ratio=None,
                    allow_comment_only=True,
                    rejected_actions=rejected_actions,
                    rejected_action_reasons=body.rejected_action_reasons,
                    config=S.config,
                )
                if ann is not None:
                    S.store.publish({"type": "annotation", "contact_id": cid, "annotation": ann})
                    schedule_auto_propose(ann.get("persona_id"))
            except Exception:
                logging.getLogger(__name__).warning("记录人机交互审批标注失败（contact_id=%s）", cid, exc_info=True)

        S.store.publish({"type": "draft", "contact_id": cid, "draft": None, "cleared_id": draft_id})
        if S.updater is not None:
            S.updater.acknowledge_catchup(cid, msg_id=snap_msg_id)
        return {"messages": sent_messages, "action_results": action_results, "annotation": ann}

    @app.post("/api/contacts/{cid}/drafts/{draft_id}/retry")
    @message_activity()
    def retry_draft(cid: str, draft_id: str, body: DraftRetryBody):
        get_doc(cid)
        cancel_debounce(cid)
        reason = str(body.reason or "").strip()
        if not reason:
            raise HTTPException(422, "请填写拒绝原因后再让 AI 重试")
        peek = S.store.get_draft(draft_id)
        if peek is None or peek["contact_id"] != cid or peek.get("consumed_at") is not None or peek.get("status") != "open":
            raise HTTPException(404, "待审批方案不存在或已处理")

        c = ctx("agent", cid)
        if not agent_loop.target_of(c, agent_loop.staff_of(c, cid)).usable:
            raise HTTPException(503, "LLM 未配置：该员工的模型服务不可用")

        all_actions = [a for a in (peek.get("pending_actions") or []) if isinstance(a, dict) and a.get("name")]
        rej_ids = {str(aid) for aid in body.rejected_action_ids if str(aid)}
        rejected_actions = [a for a in all_actions if str(a.get("id") or "") in rej_ids] if rej_ids else []
        prior_lineage = S.store.draft_lineage(draft_id)
        prior_reasons = [str(d.get("reject_reason") or "").strip() for d in prior_lineage[:-1] if str(d.get("reject_reason") or "").strip()]

        try:
            retry_res = agent_loop.draft_retry_with_meta(
                c,
                cid,
                peek,
                reason=reason,
                rejected_actions=rejected_actions,
                prior_reasons=prior_reasons,
            )
        except llm.LLMError as e:
            raise HTTPException(502, str(e)) from None

        if retry_res.get("superseded") or S.store.control_version(cid) != retry_res.get("control_version"):
            raise HTTPException(409, "会话状态已变更，请刷新后重试")

        text = str(retry_res.get("text") or "")
        tool_trace = retry_res.get("tool_trace") or []
        pending_actions = [a for a in (retry_res.get("pending_actions") or []) if isinstance(a, dict) and a.get("name")]
        if not text.strip() and not pending_actions:
            raise HTTPException(502, "重试未生成有效回复或操作，已保留当前待审批方案")

        prepared = annotations.prepare_draft_record(
            S.store,
            S.ws,
            cid,
            text,
            tool_trace=tool_trace,
            pending_actions=pending_actions,
            trajectory=retry_res.get("trajectory"),
            raw_context=retry_res.get("raw_context"),
            last_customer_id=retry_res.get("last_customer_id"),
            tools=retry_res.get("tools"),
            config=S.config,
        )
        if prepared is None:
            raise HTTPException(502, "重试未生成有效回复或操作，已保留当前待审批方案")

        transition = S.store.transition_draft_retry(
            draft_id,
            cid,
            reason=reason,
            rejected_action_ids=list(rej_ids),
            new_draft_id=prepared["draft_id"],
            text=prepared["text"],
            sample=prepared["sample"],
            last_customer_id=prepared["last_customer_id"],
            meta=retry_res.get("meta"),
            tool_trace=prepared["tool_trace"],
            pending_actions=prepared["pending_actions"],
            turn_id=retry_res.get("turn_id"),
            trajectory=prepared["trajectory"],
            expected_control_version=retry_res.get("control_version"),
        )
        if transition is None:
            raise HTTPException(409, "待审批方案已被其他操作处理，请刷新")
        _, next_draft = transition
        pub = annotations.format_public_draft(S.store, next_draft)
        S.store.publish({"type": "draft", "contact_id": cid, "draft": pub, "rejected_id": draft_id})
        return {"draft": pub, "rejected_draft_id": draft_id}

    @app.post("/api/contacts/{cid}/drafts/{draft_id}/discard")
    def discard_draft(cid: str, draft_id: str, body: DraftDiscardBody = Body(default_factory=DraftDiscardBody)):
        get_doc(cid)
        cancel_debounce(cid)
        draft = S.store.discard_draft(draft_id, cid)
        if draft is None:
            raise HTTPException(404, "草稿不存在或已处理")
        lineage = S.store.draft_lineage(draft_id)
        ann = None
        if (body.comment or "").strip() or len(lineage) >= 2:
            try:
                ann = annotations.record_draft_discard(
                    S.store, S.ws, cid, draft, comment=body.comment, lineage=lineage, config=S.config
                )
                if ann is not None:
                    S.store.publish({"type": "annotation", "contact_id": cid, "annotation": ann})
                    schedule_auto_propose(ann.get("persona_id"))
            except Exception:
                logging.getLogger(__name__).warning("记录草稿丢弃批注失败（contact_id=%s）", cid, exc_info=True)
        S.store.publish({"type": "draft", "contact_id": cid, "draft": None, "cleared_id": draft_id})
        return {"ok": True, "annotation": ann}

    # ---- 划词批注与 DPO 导出 ----
    @app.get("/api/contacts/{cid}/annotations")
    def list_annotations(cid: str):
        get_doc(cid)
        return S.store.annotations(cid)

    from . import learning

    @app.get("/api/contacts/{cid}/messages/{mid}/corrections")
    def correction_history(cid: str, mid: int):
        get_doc(cid)
        try:
            return learning.history(ctx(contact_id=cid), mid)
        except (annotations.AnnotationNotFoundError, annotations.AnnotationValidationError):
            raise HTTPException(404, "未找到 AI 回复") from None

    @app.post("/api/contacts/{cid}/messages/{mid}/corrections")
    def correct_reply(cid: str, mid: int, body: CorrectionBody):
        get_doc(cid)
        target = None if body.undo else proposal_settings_store().resolve(S.models)[1]
        try:
            return learning.learn(ctx(contact_id=cid), mid, target, **body.model_dump())
        except (annotations.AnnotationNotFoundError, annotations.AnnotationValidationError):
            raise HTTPException(404, "未找到 AI 回复") from None

    @app.post("/api/contacts/{cid}/messages/{mid}/replay")
    def replay_reply(cid: str, mid: int):
        if not is_imported(cid):
            get_doc(cid)
        try:
            return learning.replay(ctx(contact_id=cid), mid, proposal_settings_store().resolve(S.models)[1])
        except (annotations.AnnotationNotFoundError, annotations.AnnotationValidationError):
            raise HTTPException(404, "未找到可回放消息") from None

    @app.put("/api/contacts/{cid}/messages/{mid}/annotation")
    def put_annotation(cid: str, mid: int, body: AnnotationPutBody):
        get_doc(cid)
        try:
            ann = annotations.save_annotation(
                S.store,
                S.ws,
                cid,
                mid,
                edits=body.edits,
                comment=body.comment,
                tool_feedback=body.tool_feedback,
                expected_revision=body.revision,
                config=S.config,
            )
        except annotations.AnnotationNotFoundError as e:
            raise HTTPException(404, str(e)) from None
        except (annotations.TurnActiveError, RevisionConflictError) as e:
            raise HTTPException(409, str(e)) from None
        except annotations.AnnotationValidationError as e:
            raise HTTPException(422, str(e)) from None
        S.store.publish({"type": "annotation", "contact_id": cid, "annotation": ann})
        if ann is not None and ann.get("proposal_status") == "pending":
            schedule_auto_propose(ann.get("persona_id"))
        return ann

    @app.patch("/api/annotations/{aid}")
    def patch_annotation(aid: int, body: AnnotationPatchBody):
        try:
            ann = annotations.update_annotation_feedback(
                S.store,
                S.ws,
                aid,
                comment=body.comment,
                chosen_bubbles=body.chosen_bubbles,
                tool_feedback=body.tool_feedback,
                expected_revision=body.revision,
                config=S.config,
            )
        except annotations.AnnotationNotFoundError as e:
            raise HTTPException(404, str(e)) from None
        except RevisionConflictError as e:
            raise HTTPException(409, str(e)) from None
        except annotations.AnnotationValidationError as e:
            raise HTTPException(422, str(e)) from None
        S.store.publish({"type": "annotation", "contact_id": ann["contact_id"], "annotation": ann})
        if ann is not None and ann.get("proposal_status") == "pending":
            schedule_auto_propose(ann.get("persona_id"))
        return ann

    @app.delete("/api/annotations/{aid}", status_code=204)
    def delete_annotation(aid: int):
        deleted = S.store.delete_annotation(aid)
        if deleted is None:
            raise HTTPException(404, f"标注不存在：{aid}")
        S.store.publish({"type": "annotation", "contact_id": deleted["contact_id"], "deleted": aid})

    @app.get("/api/annotations/export.jsonl")
    def export_annotations(
        format: str = Query("trl"),
        agent_id: str | None = None,
        persona_id: str | None = None,
        persona_version: str | None = None,
        model: str | None = None,
        lora: str | None = None,
        source: str | None = None,
        since: str | None = None,
        until: str | None = None,
        split: str = Query("all"),
        system: str = Query("sft"),
        meta: bool = Query(False),
        include_tools: bool = Query(False),
    ):
        try:
            fmt_norm, split_norm, _, _, _, _ = annotations.validate_export_params(
                fmt=format, split=split, system=system, source=source, since=since, until=until,
            )
            records = list(annotations.iter_dpo_records(
                S.store,
                fmt=format,
                agent_id=agent_id,
                persona_id=persona_id,
                persona_version=persona_version,
                model=model,
                lora=lora,
                source=source,
                since=since,
                until=until,
                split=split,
                system=system,
                include_meta=meta,
                include_tools=include_tools,
            ))
        except annotations.AnnotationValidationError as e:
            raise HTTPException(422, str(e)) from None

        def stream():
            for rec in records:
                yield json.dumps(rec, ensure_ascii=False) + "\n"

        filename = f"dpo-{fmt_norm}-{split_norm}.jsonl"
        return StreamingResponse(
            stream(),
            media_type="application/x-ndjson",
            headers={
                "Content-Disposition": f"attachment; filename=\"{filename}\"",
                "Cache-Control": "no-store",
            },
        )

    @app.post("/api/contacts/{cid}/assign")
    def assign(cid: str, body: AssignBody):
        get_doc(cid)
        with assignment_lock:
            owner = get_agent_or_404(body.agent_id)
            changed = S.store.conversation(cid)["agent_id"] != body.agent_id
            S.store.assign(cid, body.agent_id)
            cancel_debounce(cid)
            if changed:
                S.store.add_message(cid, "system", f"已改派给 {owner['name']}", "event", {"event": "assignment"})
        return contact_payload(cid)

    # ---- AI 员工 ----
    @app.get("/api/agents")
    def list_agents():
        load = S.store.agent_load()
        return [agent_payload(a, load) for a in S.staff.list()]

    @app.get("/api/agents/{aid}")
    def get_agent(aid: str, version: str | None = None):
        return agent_payload(get_agent_or_404(aid, full=True, version=version))

    @app.post("/api/agents")
    @model_reference_transaction()
    def create_agent(body: dict[str, Any] = Body(...)):
        request_id = body.get("client_request_id")
        if previous := replay_creation("agent_create", request_id):
            return previous
        if not str(body.get("name") or "").strip():
            raise HTTPException(422, "员工名称不能为空")
        check_agent_fields(body)
        try:
            a = S.staff.create(body)
        except KeyError as e:
            raise HTTPException(404, str(e).strip("'\""))
        except FileExistsError as e:
            raise HTTPException(409, str(e))
        except ValueError as e:
            raise HTTPException(422, str(e))
        if request_id is not None:
            S.store.record_created_resource("agent_create", request_id, a["id"])
        publish_version_change(a["id"])
        return agent_payload(a)

    @app.patch("/api/agents/{aid}")
    @model_reference_transaction()
    def patch_agent(aid: str, body: dict[str, Any] = Body(...)):
        cur = get_agent_or_404(aid, full=True, version=body.get("active_version") or body.get("persona_version"))
        if isinstance(body.get("model"), dict):
            check_agent_fields({**body, "model": {**cur["model"], **body["model"]}}, cur["tools"], cur["skills"])
        else:
            check_agent_fields(body, cur["tools"], cur["skills"])
        try:
            a = S.staff.update(aid, body)
        except KeyError:
            raise HTTPException(404, f"员工不存在：{aid}") from None
        except ValueError as e:
            raise HTTPException(422, str(e))
        publish_version_change(aid)
        return agent_payload(a)

    @app.delete("/api/agents/{aid}")
    def delete_agent(aid: str):
        with assignment_lock:
            try:
                heir = S.staff.delete(aid)
            except KeyError:
                raise HTTPException(404, f"员工不存在：{aid}") from None
            except PermissionError as e:
                raise HTTPException(409, str(e))
            affected = [c["contact_id"] for c in S.store.conversations() if c.get("agent_id") == aid]
            n = S.store.reassign(aid, heir)
            for cid in affected:
                cancel_debounce(cid)
        S.store.publish({"type": "agent", "agent_id": aid, "deleted": True})
        S.store.publish({"type": "persona", "persona_id": aid, "deleted": True})
        return {"ok": True, "reassigned_to": heir, "reassigned": n}

    def publish_version_change(aid):
        S.store.publish({"type": "agent", "agent_id": aid})
        S.store.publish({"type": "persona", "persona_id": aid})

    @app.put("/api/agents/{aid}/versions/{ver}")
    @model_reference_transaction()
    def save_agent_version(aid: str, ver: str, body: dict[str, Any] = Body(...)):
        get_agent_or_404(aid)
        check_agent_fields(body)
        try:
            result = S.staff.save_version(aid, ver, body)
        except ValueError as e:
            raise HTTPException(422, str(e)) from None
        publish_version_change(aid)
        return agent_payload(result)

    @app.post("/api/agents/{aid}/versions")
    @model_reference_transaction()
    def new_agent_version(aid: str, body: dict[str, Any] | None = Body(None)):
        get_agent_or_404(aid)
        fields = body or {}
        scope = f"agent_version_create:{aid}"
        request_id = fields.get("client_request_id")
        if previous := replay_creation(scope, request_id):
            return previous
        check_agent_fields(fields)
        try:
            result = S.staff.new_version(aid, fields.get("from_version"), fields)
        except ValueError as e:
            raise HTTPException(422, str(e)) from None
        if request_id is not None:
            S.store.record_created_resource(scope, request_id, aid, result["version"])
        publish_version_change(aid)
        return agent_payload(result)

    def _split_example_bubbles(val: Any) -> list[str]:
        if isinstance(val, list):
            out: list[str] = []
            for item in val:
                out.extend(p.strip() for p in str(item).split("<sep>") if p.strip())
            return out
        if isinstance(val, str) and val.strip():
            return [p.strip() for p in val.split("<sep>") if p.strip()]
        return []

    def _serialize_example(row: dict[str, Any], idx: int) -> dict[str, Any]:
        raw_msgs = [
            m for m in (row.get("messages") or [])
            if isinstance(m, dict) and m.get("role") in ("user", "assistant")
        ]
        ctx_msgs = list(raw_msgs)
        last_assistant: list[str] = []
        if ctx_msgs and ctx_msgs[-1].get("role") == "assistant":
            last_assistant = _split_example_bubbles(ctx_msgs.pop().get("content"))
        context = [
            {"role": str(m["role"]), "text": "\n".join(_split_example_bubbles(m.get("content")))}
            for m in ctx_msgs
            if _split_example_bubbles(m.get("content"))
        ]
        staff = _split_example_bubbles(row.get("staff") or row.get("human_reply")) or last_assistant
        comparison = _split_example_bubbles(row.get("comparison") or row.get("ai_reply"))
        return {
            "id": str(row.get("id") or f"row-{idx}"),
            "index": idx,
            "source": str(row.get("source") or ""),
            "situation": str(row.get("situation") or ""),
            "action": str(row.get("action") or ""),
            "time": str(row.get("time") or ""),
            "comparison_source": str(row.get("comparison_source") or ""),
            "proposal_id": row.get("proposal_id"),
            "context": context,
            "comparison": comparison,
            "staff": staff,
            "is_contrastive": bool(comparison),
        }

    @app.get("/api/agents/{aid}/examples")
    def list_agent_examples(aid: str, version: str | None = None):
        agent = get_agent_or_404(aid, full=True, version=version)
        ver = agent["version"]
        rows = S.staff.read_examples(aid, ver)
        items = [_serialize_example(row, idx) for idx, row in enumerate(rows)]
        items.reverse()
        return {"version": ver, "total": len(items), "items": items}

    @app.post("/api/agents/{aid}/examples", status_code=201)
    def create_agent_example(aid: str, body: dict[str, Any] = Body(...)):
        agent = get_agent_or_404(aid, full=True, version=body.get("version"))
        ver = agent["version"]
        customer = str(body.get("customer") or "").strip()
        staff_raw = str(body.get("staff") or "").strip()
        comparison_raw = str(body.get("comparison") or "").strip()
        situation = str(body.get("situation") or "").strip()
        if not customer:
            raise HTTPException(422, "客户消息不能为空")
        if not staff_raw:
            raise HTTPException(422, "理想回复不能为空")
        staff_bubbles = [line.strip() for line in staff_raw.splitlines() if line.strip()]
        comp_bubbles = [line.strip() for line in comparison_raw.splitlines() if line.strip()]
        row: dict[str, Any] = {
            "id": f"ex-{secrets.token_hex(5)}",
            "source": "manual",
            "situation": situation,
            "time": time.strftime("%Y-%m-%dT%H:%M:%S"),
            "messages": [
                {"role": "user", "content": customer},
                {"role": "assistant", "content": join_bubbles(staff_bubbles)},
            ],
            "staff": staff_bubbles,
        }
        if comp_bubbles:
            row["comparison"] = comp_bubbles
            row["comparison_source"] = "manual"
        rows = S.staff.read_examples(aid, ver)
        rows.append(row)
        S.staff.write_examples(aid, ver, rows)
        publish_version_change(aid)
        return {"version": ver, "total": len(rows), "item": _serialize_example(row, len(rows) - 1)}

    @app.delete("/api/agents/{aid}/examples/{example_id}")
    def delete_agent_example(aid: str, example_id: str, version: str | None = None):
        agent = get_agent_or_404(aid, full=True, version=version)
        ver = agent["version"]
        rows = S.staff.read_examples(aid, ver)
        remaining = [row for idx, row in enumerate(rows) if str(row.get("id") or f"row-{idx}") != example_id]
        if len(remaining) == len(rows):
            raise HTTPException(404, f"示范例子不存在：{example_id}")
        S.staff.write_examples(aid, ver, remaining)
        publish_version_change(aid)
        return {"ok": True, "version": ver, "total": len(remaining)}

    # ---- 提议归因引擎与 Boss Bot 错误汇报 ----
    @app.post("/api/agents/{aid}/imports", status_code=201)
    async def upload_history(aid: str, request: Request):
        persona = get_agent_or_404(aid, full=True)
        content_type = request.headers.get("content-type", "").split(";", 1)[0].strip().lower()
        try:
            if content_type == "multipart/form-data":
                async with request.form() as form:
                    files = []
                    for field, item in form.multi_items():
                        if field in ("files", "file"):
                            if not isinstance(item, UploadFile) or not item.filename:
                                raise history_import.HistoryImportValidationError("请在 files 或 file 字段上传文件")
                            files.append((item.filename, await item.read()))
                    label = form.get("label", "")
                    staff_name = form.get("staff_name", "")
                    if not isinstance(label, str) or not isinstance(staff_name, str):
                        raise history_import.HistoryImportValidationError("批次名称和员工姓名必须是文本")
            elif content_type == "application/json":
                body = HistoryImportBody.model_validate(await request.json())
                label, staff_name = body.label, body.staff_name
                files = [(item.filename, item.content.encode("utf-8")) for item in body.files]
            else:
                raise history_import.HistoryImportValidationError("请使用表单上传文件或提交 JSON")
            batch = await run_in_threadpool(
                history_import.import_history, S.store, S.ws, aid, persona["version"], files,
                label=label, staff_name=staff_name, config=S.config,
            )
        except history_import.HistoryImportValidationError as e:
            raise HTTPException(422, str(e)) from None
        except (ValidationError, ValueError, StarletteHTTPException):
            raise HTTPException(422, "上传内容无效，请检查文件名、文件内容和表单字段") from None
        if batch["reply_count"] > 0:
            schedule_auto_propose(aid)
        return batch

    @app.get("/api/agents/{aid}/imports")
    def list_history_imports(aid: str):
        get_agent_or_404(aid)
        batches = S.store.list_import_batches(aid)
        running = S.auto_proposer.is_running(aid)
        for batch in batches:
            batch["running"] = running
        return batches

    @app.get("/api/agents/{aid}/imports/{batch_id}")
    def get_history_import(aid: str, batch_id: str):
        get_agent_or_404(aid)
        batch = S.store.get_import_batch(batch_id, aid)
        if batch is None:
            raise HTTPException(404, "导入批次不存在")
        batch["running"] = S.auto_proposer.is_running(aid)
        batch["conversations"] = [
            history_import.batch_conversation_detail(S.store, conv)
            for conv in S.store.import_batch_conversations(batch_id)
        ]
        return batch

    @app.delete("/api/agents/{aid}/imports/{batch_id}")
    def delete_history_import(aid: str, batch_id: str):
        get_agent_or_404(aid)
        summary = S.store.delete_import_batch(batch_id, persona_id=aid)
        if summary is None:
            raise HTTPException(404, "导入批次不存在")
        S.store.publish({"type": "import_batch", "persona_id": aid, "batch_id": batch_id, "deleted": True})
        return {"ok": True, **summary}

    def proposal_settings_store() -> proposing.ProposalSettings:
        return proposing.ProposalSettings(S.ws.root, S.config.get("secrets_path"))

    @app.get("/api/proposals/settings")
    def get_proposal_settings():
        return proposal_settings_store().public(S.models)

    @app.put("/api/proposals/settings")
    def put_proposal_settings(body: ProposalSettingsBody):
        try:
            return proposal_settings_store().update(body.model_dump(exclude_unset=True), S.models)
        except proposing.ProposalValidationError as e:
            raise HTTPException(422, str(e)) from None

    @app.post("/api/agents/{aid}/propose")
    def trigger_persona_proposal(aid: str, body: ProposalRunBody | None = None):
        req = body or ProposalRunBody()
        S.auto_proposer.cancel_pending(aid)
        try:
            run, target = proposing.start_proposal_run(
                S.store,
                S.ws,
                aid,
                version=req.version,
                trigger="manual",
                config=S.config,
            )
        except proposing.ProposalNotFoundError as e:
            raise HTTPException(404, str(e)) from None
        except proposing.ProposalValidationError as e:
            raise HTTPException(422, str(e)) from None
        except proposing.ProposalBusyError as e:
            raise HTTPException(409, str(e)) from None
        except proposing.ProposalModelUnavailableError as e:
            raise HTTPException(503, str(e)) from None

        auto_proposer = S.auto_proposer
        store, ws = S.store, S.ws

        def execute():
            try:
                return proposing.execute_proposal_run(
                    store, ws, run["id"], target=target, available_tools=list(S.plugins.available()),
                )
            finally:
                auto_proposer.on_external_run_finished(aid)

        if req.sync:
            return execute()

        threading.Thread(target=execute, daemon=True).start()
        return JSONResponse(run, status_code=202)

    @app.get("/api/proposals/runs")
    def list_proposal_runs(persona_id: str | None = None, limit: int = Query(50, ge=1, le=200)):
        return S.store.list_proposal_runs(persona_id=persona_id, limit=limit)

    @app.get("/api/proposals/runs/{run_id}")
    def get_proposal_run(run_id: int):
        try:
            return proposing.get_run_detail(S.store, run_id)
        except proposing.ProposalNotFoundError as e:
            raise HTTPException(404, str(e)) from None

    @app.get("/api/proposals")
    def list_proposals(
        persona_id: str | None = None,
        category: str | None = None,
        status: str | None = None,
        run_id: int | None = None,
        scope: Literal["persona", "company"] | None = None,
        target: str | None = None,
        limit: int = Query(200, ge=1, le=500),
    ):
        if category and category not in proposing.VALID_CATEGORIES:
            raise HTTPException(422, f"category 只能取：{' / '.join(proposing.VALID_CATEGORIES)}")
        if status and status not in proposing.VALID_PROPOSAL_STATUSES:
            raise HTTPException(422, f"status 只能取：{' / '.join(proposing.VALID_PROPOSAL_STATUSES)}")
        return S.store.list_proposals(
            persona_id=persona_id,
            category=category,
            status=status,
            run_id=run_id,
            scope=scope,
            target=target,
            limit=limit,
        )

    @app.post("/api/proposals/accept-all")
    def accept_all_proposals(body: ProposalAcceptAllBody):
        try:
            return proposing.accept_all_proposals(
                S.store,
                S.ws,
                persona_id=body.persona_id,
                scope=body.scope,
                target=body.target,
                _legacy="scope" not in body.model_fields_set,
                category=body.category,
                run_id=body.run_id,
                include_sensitive=body.include_sensitive,
                note=body.note,
            )
        except proposing.ProposalNotFoundError as e:
            raise HTTPException(404, str(e)) from None
        except proposing.ProposalValidationError as e:
            raise HTTPException(422, str(e)) from None

    @app.post("/api/proposals/{proposal_id}/accept")
    def accept_proposal(proposal_id: int, body: ProposalDecisionBody | None = None):
        try:
            return proposing.accept_proposal(
                S.store, S.ws, proposal_id, note=body.note if body else "",
                edits=body.edits if body else None,
            )
        except proposing.ProposalNotFoundError as e:
            raise HTTPException(404, str(e)) from None
        except proposing.ProposalConflictError as e:
            raise HTTPException(409, str(e)) from None
        except proposing.ProposalValidationError as e:
            raise HTTPException(422, str(e)) from None

    @app.get("/api/proposals/{proposal_id}/evidence")
    def proposal_evidence(proposal_id: int):
        if S.store.get_proposal(proposal_id) is None:
            raise HTTPException(404, f"提议不存在：{proposal_id}")
        return S.store.get_proposal_evidence(proposal_id)

    @app.post("/api/proposals/{proposal_id}/resolve-conflict")
    def resolve_proposal_conflict(proposal_id: int, body: ProposalConflictBody):
        try:
            return proposing.resolve_conflict_proposal(
                S.store, S.ws, proposal_id, choice=body.choice, edits=body.edits, note=body.note,
            )
        except proposing.ProposalNotFoundError as e:
            raise HTTPException(404, str(e)) from None
        except proposing.ProposalConflictError as e:
            raise HTTPException(409, str(e)) from None
        except proposing.ProposalValidationError as e:
            raise HTTPException(422, str(e)) from None

    @app.post("/api/proposals/{proposal_id}/reject")
    def reject_proposal(proposal_id: int, body: ProposalDecisionBody | None = None):
        try:
            return proposing.reject_proposal(S.store, S.ws, proposal_id, note=(body.note if body else ""))
        except proposing.ProposalNotFoundError as e:
            raise HTTPException(404, str(e)) from None
        except proposing.ProposalConflictError as e:
            raise HTTPException(409, str(e)) from None

    @app.post("/api/proposals/{proposal_id}/revert")
    def revert_proposal(proposal_id: int, body: ProposalDecisionBody | None = None):
        try:
            return proposing.revert_proposal(S.store, S.ws, proposal_id, note=(body.note if body else ""))
        except proposing.ProposalNotFoundError as e:
            raise HTTPException(404, str(e)) from None
        except proposing.ProposalConflictError as e:
            raise HTTPException(409, str(e)) from None

    @app.get("/api/assistant/messages")
    def assistant_history(limit: int = Query(50, ge=1, le=200), before: int | None = None):
        # 读取也要 operate 权限，由 access.operate_only 统一拦截
        rows = S.store.assistant_messages(limit + 1, before)
        return {"items": rows[-limit:], "has_more": len(rows) > limit}

    @app.post("/api/assistant/messages")
    def assistant_send(body: assistant.Question):
        target = S.models.target()
        if not target.usable:
            return JSONResponse({"code": "ASSISTANT_NO_MODEL", "detail": "请先配置模型服务"}, status_code=409)
        try:
            return assistant.answer(ctx(), target, body, board, S.staff.list)
        except assistant.Busy:
            return JSONResponse({"code": "ASSISTANT_BUSY", "detail": "助理正在回答另一个问题，请稍后再问"}, status_code=409)
        except llm.LLMError as exc:
            raise HTTPException(502, str(exc)) from exc

    @app.delete("/api/assistant/messages", status_code=204)
    def assistant_clear():
        if not S.store.clear_assistant_messages():
            return JSONResponse({"code": "ASSISTANT_BUSY", "detail": "助理正在回答问题，请稍后再清空"}, status_code=409)
        return Response(status_code=204)

    @app.get("/api/boss/feed")
    def get_boss_feed(hours: int = Query(48, ge=1, le=168)):
        feed = S.store.boss_feed(hours)
        if feed["alerts"]:
            names = {p["id"]: p["name"] for p in S.staff.list()}
            feed["alerts"] = [
                {**proposing.format_boss_alert(row, names), "handled_at": row["handled_at"]}
                for row in feed["alerts"]
            ]
        return feed

    @app.post("/api/boss/acks")
    def set_boss_acks(body: BossAcksBody):
        return S.store.set_boss_acks(body.proposal_ids, body.acked)

    @app.get("/api/boss/alerts")
    def get_boss_alerts(
        status: str | None = None,
        include_acked: bool = Query(False),
        limit: int = Query(100, ge=1, le=500),
    ):
        try:
            return proposing.list_boss_alerts(S.store, S.ws, status=status, include_acked=include_acked, limit=limit)
        except proposing.ProposalValidationError as e:
            raise HTTPException(422, str(e)) from None

    @app.post("/api/boss/alerts/{proposal_id}/ack")
    def ack_boss_alert(proposal_id: int):
        try:
            return proposing.ack_boss_alert(S.store, S.ws, proposal_id)
        except proposing.ProposalNotFoundError as e:
            raise HTTPException(404, str(e)) from None

    # ---- 模型服务 ----
    @app.get("/api/models")
    def list_models():
        return [S.models.public(m) for m in S.models.list()]

    @app.post("/api/models")
    def create_model(body: dict[str, Any] = Body(...)):
        body = {**body, "id": body.get("id") or f"m-{secrets.token_hex(3)}"}
        try:
            return S.models.public(S.models.create(body))
        except FileExistsError as e:
            raise HTTPException(409, str(e))
        except ValueError as e:
            raise HTTPException(422, str(e))

    @app.patch("/api/models/{mid}")
    def patch_model(mid: str, body: dict[str, Any] = Body(...)):
        try:
            return S.models.public(S.models.update(mid, body))
        except KeyError:
            raise HTTPException(404, f"模型服务不存在：{mid}") from None
        except ValueError as e:
            raise HTTPException(422, str(e))

    @app.delete("/api/models/{mid}")
    @model_reference_transaction()
    def delete_model(mid: str):
        get_model_or_404(mid)
        users = S.staff.model_users("provider", mid)
        if users:
            raise HTTPException(409, f"以下员工在用这个服务：{'、'.join(users)}；先给他们换服务")
        try:
            S.models.delete(mid)
        except KeyError:
            raise HTTPException(404, f"模型服务不存在：{mid}") from None
        except PermissionError as e:
            raise HTTPException(409, str(e))
        return {"ok": True}

    @app.post("/api/models/{mid}/test")
    def test_model(mid: str, body: ModelTestBody | None = None):
        get_model_or_404(mid)
        body = body or ModelTestBody()
        target = S.models.target(mid, body.model, body.lora, include_disabled=True)
        t0 = time.perf_counter()
        try:
            llm.chat([{"role": "user", "content": "ping，只回复 ok"}], target=target, max_tokens=8)
            res: dict[str, Any] = {"ok": True}
        except llm.LLMError as e:
            res = {"ok": False, "error": str(e)}
        return {**res, "latency_ms": int((time.perf_counter() - t0) * 1000), "model": target.model}

    # ---- Embedding 服务 ----
    @app.get("/api/embeddings")
    def list_embeddings():
        active = S.embeddings.active_id()
        return [S.embeddings.public(e, active_id=active) for e in S.embeddings.list()]

    @app.post("/api/embeddings")
    def create_embedding(body: dict[str, Any] = Body(...)):
        body = {**body, "id": body.get("id") or f"e-{secrets.token_hex(3)}"}
        try:
            return S.embeddings.public(S.embeddings.create(body))
        except FileExistsError as e:
            raise HTTPException(409, str(e))
        except ValueError as e:
            raise HTTPException(422, str(e))

    @app.patch("/api/embeddings/{eid}")
    def patch_embedding(eid: str, body: dict[str, Any] = Body(...)):
        try:
            return S.embeddings.public(S.embeddings.update(eid, body))
        except KeyError:
            raise HTTPException(404, f"Embedding 服务不存在：{eid}") from None
        except ValueError as e:
            raise HTTPException(422, str(e))

    @app.delete("/api/embeddings/{eid}")
    @model_reference_transaction()
    def delete_embedding(eid: str):
        get_embedding_or_404(eid)
        users = S.staff.model_users("embedding", eid)
        if users:
            raise HTTPException(409, f"以下员工在用这个向量模型：{'、'.join(users)}；先给他们换模型")
        try:
            S.embeddings.delete(eid)
        except KeyError:
            raise HTTPException(404, f"Embedding 服务不存在：{eid}") from None
        except PermissionError as e:
            raise HTTPException(409, str(e))
        return {"ok": True}

    @app.post("/api/embeddings/{eid}/activate")
    def activate_embedding(eid: str):
        try:
            item = S.embeddings.set_active(eid)
        except KeyError:
            raise HTTPException(404, f"Embedding 服务不存在：{eid}") from None
        except ValueError as e:
            raise HTTPException(422, str(e))
        return S.embeddings.public(item)

    @app.post("/api/embeddings/{eid}/test")
    def test_embedding(eid: str, body: EmbeddingTestBody | None = None):
        get_embedding_or_404(eid)
        text = (body.text or "").strip() if body else ""
        return S.embeddings.test(eid, text=text or "测试连通性 ping")

    # ---- 岗位 / wiki ----
    @app.get("/api/jobs")
    def jobs(status: str | None = None):
        out = []
        for d in S.ws.jobs():
            if status and d.meta.get("status") != status:
                continue
            try:
                remaining = int(d.meta.get("headcount")) - int(d.meta.get("filled") or 0)
            except (TypeError, ValueError):
                remaining = None
            out.append({"id": d.id, **d.meta, "remaining": remaining, "body": d.body})
        return out

    @app.get("/api/wiki/search")
    def wiki_search(q: str, top_k: int = Query(5, ge=1, le=20)):
        return call_tool(ctx("human"), "search_wiki", {"query": q, "top_k": top_k})

    # ---- 技能（Skills） ----
    @app.get("/api/skills")
    def list_skills():
        return S.ws.skills(full=False)

    @app.get("/api/skills/{skill_id:path}")
    def get_skill(skill_id: str):
        try:
            item = S.ws.skill(skill_id)
        except ValueError as e:
            raise HTTPException(404, str(e)) from None
        if item is None:
            raise HTTPException(404, f"技能不存在：{skill_id}")
        return item

    @app.post("/api/skills")
    def create_skill(body: dict[str, Any] = Body(...)):
        raw_id = str(body.get("id") or "").strip()
        skill_id = raw_id or f"skill-{secrets.token_hex(3)}"
        try:
            item = S.ws.create_skill(skill_id, body)
        except FileExistsError as e:
            raise HTTPException(409, str(e)) from None
        except ValueError as e:
            raise HTTPException(422, str(e)) from None
        S.store.publish({"type": "skill", "skill_id": item["id"]})
        return item

    @app.put("/api/skills/{skill_id:path}")
    def put_skill(skill_id: str, body: dict[str, Any] = Body(...)):
        try:
            S.ws.skill_path(skill_id)
        except ValueError as e:
            raise HTTPException(404, str(e)) from None
        try:
            item = S.ws.update_skill(skill_id, body)
        except KeyError:
            raise HTTPException(404, f"技能不存在：{skill_id}") from None
        except ValueError as e:
            raise HTTPException(422, str(e)) from None
        S.store.publish({"type": "skill", "skill_id": skill_id})
        return item

    @app.delete("/api/skills/{skill_id:path}")
    def delete_skill(skill_id: str):
        try:
            S.ws.delete_skill(skill_id)
        except (KeyError, ValueError):
            raise HTTPException(404, f"技能不存在：{skill_id}") from None
        S.store.publish({"type": "skill", "skill_id": skill_id, "deleted": True})
        return {"ok": True}

    # ---- 工具 ----
    @app.get("/api/tools")
    def tools():
        return [{**t.schema(), "writes": t.writes} for t in S.plugins.available().values()]

    @app.post("/api/tools/{name}")
    @message_activity()
    def run_tool(name: str, body: ToolCallBody):
        target_cid = (body.arguments or {}).get("contact_id") or body.contact_id
        if isinstance(target_cid, str) and is_imported(target_cid):
            raise HTTPException(404, f"骑手不存在：{target_cid}")
        snap_ver = S.store.turn_version(str(target_cid)) if target_cid else None
        snap_msg_id = S.store.latest_customer_message_id(str(target_cid)) if target_cid else None
        try:
            res = call_tool(ctx("human", body.contact_id), name, body.arguments)
            if res.get("ok") and name in ("handoff_human", "send_message"):
                if target_cid:
                    cancel_debounce(str(target_cid), max_version=snap_ver)
                    if S.updater is not None:
                        S.updater.acknowledge_catchup(str(target_cid), msg_id=snap_msg_id)
            return res
        except Exception as e:
            return {"ok": False, "error": f"{type(e).__name__}: {e}"}

    # ---- 插件 ----
    def mutate_plugin(action, *args):
        try:
            return action(*args)
        except KeyError as e:
            raise HTTPException(404, f"插件不存在：{e.args[0]}") from None
        except PluginConflict as e:
            raise HTTPException(409, str(e)) from None
        except (ToolError, ValueError) as e:
            raise HTTPException(400, str(e)) from None

    @app.get("/api/plugins")
    def plugins():
        return S.plugins.list()

    @app.post("/api/plugins/mcp")
    def add_mcp(body: McpBody):
        return mutate_plugin(S.plugins.add_mcp, body.name, body.model_dump(exclude={"name"}, exclude_none=True))

    @app.get(OAUTH_CALLBACK, response_class=HTMLResponse)
    def plugin_oauth_callback(state: str = "", code: str = "", error: str = ""):
        mutate_plugin(S.plugins.complete_oauth, state, code, error)
        return HTMLResponse('<!doctype html><html lang="zh"><meta charset="utf-8">'
                            '<title>已连接</title><p>已连接，可以关闭此页。</p></html>',
                            headers={"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"})

    @app.post("/api/plugins/{pid}/enable")
    def enable_plugin(pid: str):
        mutate_plugin(S.plugins.set_enabled, pid, True)
        return {"ok": True}

    @app.post("/api/plugins/{pid}/disable")
    def disable_plugin(pid: str):
        mutate_plugin(S.plugins.set_enabled, pid, False)
        return {"ok": True}

    @app.patch("/api/plugins/{pid}/config")
    def patch_plugin(pid: str, body: PluginConfigBody):
        mutate_plugin(S.plugins.patch, pid, body.config)
        return {"ok": True}

    @app.post("/api/plugins/{pid}/connect")
    def connect_plugin(pid: str, request: Request):
        redirect_uri = os.environ.get("PCA_OAUTH_REDIRECT_URI") or str(request.url_for("plugin_oauth_callback"))
        return {"auth_url": mutate_plugin(S.plugins.connect, pid, redirect_uri)}

    @app.post("/api/plugins/{pid}/disconnect")
    def disconnect_plugin(pid: str):
        mutate_plugin(S.plugins.disconnect, pid)
        return {"ok": True}

    @app.delete("/api/plugins/{pid}")
    def delete_plugin(pid: str):
        mutate_plugin(S.plugins.delete_mcp, pid)
        return {"ok": True}

    # ---- 多账号渠道适配器管理 & 统一 Webhook ----
    def mutate_channel(action, *args, **kwargs):
        try:
            return action(*args, **kwargs)
        except KeyError as e:
            raise HTTPException(404, f"渠道账号不存在：{e.args[0]}") from None
        except ChannelConflict as e:
            raise HTTPException(409, str(e)) from None
        except ChannelDeliveryError as e:
            raise HTTPException(502, str(e)) from None
        except (ChannelError, ValueError) as e:
            raise HTTPException(422, str(e)) from None

    @app.get("/api/channel-drivers")
    def list_channel_drivers():
        return S.channels.drivers()

    @app.get("/api/channels")
    def list_channels():
        return S.channels.list()

    @app.post("/api/channels")
    def create_channel_account(body: ChannelAccountCreateBody):
        return mutate_channel(S.channels.create, body.model_dump())

    @app.get("/api/channels/{account_id}")
    def get_channel_account(account_id: str):
        item = S.channels.get(account_id)
        if item is None:
            raise HTTPException(404, f"渠道账号不存在：{account_id}")
        return item

    @app.patch("/api/channels/{account_id}")
    def patch_channel_account(account_id: str, body: ChannelAccountPatchBody):
        return mutate_channel(S.channels.update, account_id, body.model_dump(exclude_none=True))

    @app.post("/api/channels/{account_id}/enable")
    def enable_channel_account(account_id: str):
        return mutate_channel(S.channels.set_enabled, account_id, True)

    @app.post("/api/channels/{account_id}/disable")
    def disable_channel_account(account_id: str):
        return mutate_channel(S.channels.set_enabled, account_id, False)

    @app.post("/api/channels/{account_id}/reconnect")
    def reconnect_channel_account(account_id: str):
        return mutate_channel(S.channels.reconnect, account_id)

    @app.post("/api/channels/{account_id}/login")
    def login_channel_account(account_id: str):
        return mutate_channel(S.channels.start_login, account_id)

    @app.post("/api/channels/{account_id}/login-challenge")
    def channel_login_challenge(account_id: str):
        return mutate_channel(S.channels.login_challenge, account_id)

    @app.post("/api/channels/{account_id}/login-action")
    def channel_login_action(account_id: str, body: ChannelLoginActionBody):
        return mutate_channel(S.channels.login_action, account_id, body.action)

    @app.post("/api/channels/{account_id}/logout")
    def logout_channel_account(account_id: str):
        return mutate_channel(S.channels.logout, account_id)

    @app.delete("/api/channels/{account_id}")
    def delete_channel_account(account_id: str):
        mutate_channel(S.channels.delete, account_id)
        return {"ok": True}

    @app.api_route("/api/channels/{account_id}/webhook", methods=["GET", "POST"])
    async def channel_webhook(account_id: str, request: Request):
        raw_body = await request.body()
        headers = {k.lower(): v for k, v in request.headers.items()}
        query = dict(request.query_params)
        result = await run_in_threadpool(
            mutate_channel,
            S.channels.handle_webhook,
            account_id,
            headers=headers,
            body=raw_body,
            query=query,
            method=request.method,
        )
        if isinstance(result, dict) and ("body" in result or "status_code" in result):
            status_code = int(result.get("status_code", 200))
            body = result.get("body", {"ok": True})
        else:
            status_code = 200
            body = result if result is not None else {"ok": True}
        if isinstance(body, str):
            return HTMLResponse(body, status_code=status_code)
        return JSONResponse(content=body, status_code=status_code)

    @app.post("/api/channels/{account_id}/bridge/launcher")
    async def channel_bridge_launcher(account_id: str, request: Request):
        try:
            payload = await request.json()
        except Exception:
            payload = {}
        if not isinstance(payload, dict):
            raise HTTPException(400, "请求体必须是 JSON 对象")
        platform_name = str(payload.get("platform") or "").strip().lower()
        server_url = str(payload.get("server_url") or "").strip()
        result = await run_in_threadpool(
            mutate_channel,
            S.channels.bridge_launcher,
            account_id,
            platform_name,
            server_url=server_url,
        )
        return JSONResponse(content=result, status_code=200, headers={"Cache-Control": "no-store"})

    @app.post("/api/channels/{account_id}/bridge/test")
    async def channel_bridge_test(account_id: str, request: Request):
        try:
            payload = await request.json()
        except Exception:
            payload = {}
        if not isinstance(payload, dict):
            raise HTTPException(400, "请求体必须是 JSON 对象")
        chat_name = str(payload.get("chat_name") or "").strip() or "文件传输助手"
        text = str(payload.get("text") or "").strip()
        result = await run_in_threadpool(
            mutate_channel,
            S.channels.send_bridge_test,
            account_id,
            chat_name=chat_name,
            text=text,
        )
        return JSONResponse(content=result, status_code=200, headers={"Cache-Control": "no-store"})

    @app.get("/api/channels/{account_id}/bridge/script")
    async def channel_bridge_script(account_id: str, request: Request):
        headers = {k.lower(): v for k, v in request.headers.items()}
        result = await run_in_threadpool(
            mutate_channel,
            S.channels.handle_bridge,
            account_id,
            "script",
            headers=headers,
            payload={},
        )
        if isinstance(result, dict) and ("body" in result or "status_code" in result):
            status_code = int(result.get("status_code", 200))
            body = result.get("body", "")
            if isinstance(body, str):
                return PlainTextResponse(
                    body,
                    status_code=status_code,
                    media_type="text/x-python; charset=utf-8",
                    headers={"Cache-Control": "no-store"},
                )
            return JSONResponse(content=body, status_code=status_code, headers={"Cache-Control": "no-store"})
        return JSONResponse(content=result or {"ok": True}, status_code=200, headers={"Cache-Control": "no-store"})

    @app.post("/api/channels/{account_id}/bridge/{action}")
    async def channel_bridge(account_id: str, action: str, request: Request):
        if action not in {"inbound", "poll", "result"}:
            raise HTTPException(404, "不支持的桥接动作")
        raw_body = await request.body()
        if len(raw_body) > 4 * 1024 * 1024:
            raise HTTPException(413, "桥接请求体过大")
        try:
            payload = json.loads(raw_body.decode("utf-8") or "{}")
        except (UnicodeDecodeError, json.JSONDecodeError):
            raise HTTPException(400, "桥接 JSON 格式错误") from None
        if not isinstance(payload, dict):
            raise HTTPException(400, "桥接载荷必须为 JSON 对象")
        headers = {k.lower(): v for k, v in request.headers.items()}
        result = await run_in_threadpool(
            mutate_channel,
            S.channels.handle_bridge,
            account_id,
            action,
            headers=headers,
            payload=payload,
        )
        if isinstance(result, dict) and ("body" in result or "status_code" in result):
            status_code = int(result.get("status_code", 200))
            body = result.get("body", {"ok": True})
        else:
            status_code = 200
            body = result if result is not None else {"ok": True}
        return JSONResponse(content=body, status_code=status_code, headers={"Cache-Control": "no-store"})

    # ---- 跨渠道共享骑手身份绑定与合并 ----
    @app.get("/api/contacts/{cid}/identities")
    def list_contact_identities(cid: str):
        get_doc(cid)
        acct_map = {a["id"]: a["name"] for a in S.channels.list()} if S.channels is not None else {}
        return [
            {**item, "account_name": acct_map.get(item["account_id"], item["account_id"])}
            for item in S.store.identities_for_contact(cid)
        ]

    @app.post("/api/contacts/{cid}/identities")
    def bind_contact_identity(cid: str, body: IdentityBindBody):
        get_doc(cid)
        acct = S.channels.get(body.account_id)
        if acct is None:
            raise HTTPException(404, f"渠道账号不存在：{body.account_id}")
        if not body.external_user_id.strip():
            raise HTTPException(422, "external_user_id 不能为空")
        item = S.store.upsert_channel_identity(
            body.account_id,
            body.external_user_id.strip(),
            driver=acct["driver"],
            channel_type=acct["channel_type"],
            contact_id=cid,
            external_chat_id=body.external_chat_id.strip() or body.external_user_id.strip(),
            union_id=body.union_id.strip(),
            phone=body.phone.strip(),
            sender_name=body.sender_name.strip(),
            meta=body.meta,
        )
        S.store.publish({"type": "contact", "contact_id": cid})
        return {**item, "account_name": acct["name"]}

    @app.post("/api/contacts/{cid}/merge")
    def merge_contact(cid: str, body: ContactMergeBody):
        src = str(body.source_contact_id or "").strip()
        if not src or src == cid:
            raise HTTPException(422, "source_contact_id 不能与目标骑手相同")
        get_doc(cid)
        get_doc(src)
        cancel_debounce(src)
        cancel_debounce(cid)
        with contact_creation_lock:
            moved = S.store.merge_contact_into(src, cid)
            S.ws.client_path(src).unlink(missing_ok=True)
        if S.updater is not None:
            S.updater.acknowledge_catchup(src)
        return {"ok": True, "moved": moved, "contact": contact_payload(cid)}

    # ---- 实时事件 ----
    @app.get("/api/events")
    async def events(request: Request):
        loop, changed = asyncio.get_running_loop(), asyncio.Event()
        since = request.headers.get("last-event-id") or request.query_params.get("since")
        initial = S.store.event_cursor() if since is None else since
        session_id = request.state.session_id

        async def stream():
            cursor = initial
            unsubscribe = S.store.subscribe(lambda _: loop.call_soon_threadsafe(changed.set))
            try:
                yield ": connected\n\n"
                while not await request.is_disconnected():
                    changed.clear()
                    batch = S.store.events_since(cursor)
                    if session_id and not await run_in_threadpool(S.access.touch_session, session_id):
                        break
                    for event in batch:
                        yield sse_format(event)
                        cursor = f"{event['epoch']}:{event['seq']}"
                    try:
                        await asyncio.wait_for(changed.wait(), HEARTBEAT)
                    except asyncio.TimeoutError:
                        yield ": ping\n\n"
            finally:
                unsubscribe()

        return StreamingResponse(stream(), media_type="text/event-stream",
                                 headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})

    # ---- 前端静态站点（非 /api 路径回落 index.html） ----
    @app.get("/{full_path:path}", include_in_schema=False)
    def spa(full_path: str):
        if full_path.startswith("api/") or full_path == "api":
            raise HTTPException(404, "接口不存在")
        dist = web_dist(S.ws)
        if dist is None:
            raise HTTPException(404, "前端尚未构建：运行 scripts/dev.sh")
        p = (dist / full_path).resolve()
        if full_path and (dist in p.parents) and p.is_file():
            headers = {"Cache-Control": "no-store"} if p in (dist / "index.html", dist / "assets/build.json") else None
            return FileResponse(p, headers=headers)
        if full_path.startswith("assets/") or p.suffix.lower() in {
            ".js", ".mjs", ".css", ".png", ".jpg", ".jpeg", ".webp", ".svg", ".ico",
            ".woff", ".woff2", ".json", ".map",
        }:
            raise HTTPException(404, "静态文件不存在")
        return FileResponse(dist / "index.html", headers={"Cache-Control": "no-store"})

    return app


app = create_app()
