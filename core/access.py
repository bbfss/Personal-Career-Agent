"""设备身份、配对会话和设备端 API 的统一访问控制。"""

from __future__ import annotations

import base64
import hashlib
import hmac
import ipaddress
import json
import os
import platform
import re
import secrets
import socket
import sqlite3
import subprocess
import unicodedata
import uuid
from contextlib import closing, contextmanager
from pathlib import Path
from time import time
from typing import Literal

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel, Field
from starlette._utils import get_route_path

from . import p3_types as protocol

SESSION_TTL = 30 * 86400
MEDIA_TTL = 3600
Scope = Literal["read", "operate"]
OAUTH_CALLBACK = "/api/plugins/oauth/callback"
router = APIRouter()


class Pairing(BaseModel):
    # 默认配对即授予可操作权限；只读仅在显式指定时使用。可选设置临时会话有效期（秒）。
    scopes: list[Scope] = Field(default_factory=lambda: ["operate"], min_length=1)
    expires_in_seconds: int | None = Field(default=None, ge=60, le=30 * 86400)


class Exchange(BaseModel):
    code: str
    client_label: str = Field(min_length=1, max_length=200)
    scopes: list[Scope] | None = Field(default=None, min_length=1)


def digest(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


def scopes(level: str) -> list[str]:
    return ["read", "operate"] if level == "operate" else ["read"]


def unauthorized() -> HTTPException:
    return HTTPException(401, "需要有效凭据", headers={"WWW-Authenticate": "Bearer"})


_HEX_FP_RE = re.compile(r"^[0-9a-fA-F]{32}$")
_DOCKER_HEX_RE = re.compile(r"^[0-9a-f]{12}$")
_GENERIC_HOSTS = {"localhost", "localhost.localdomain", "bogon", "unknown", "ip6-localhost"}
_BIDI_AND_CTRL = re.compile(r"[\x00-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]")


def is_raw_fingerprint(value: str | None) -> bool:
    return bool(value and _HEX_FP_RE.fullmatch(value.strip()))


def sanitize_device_name(raw: str | None, *, max_len: int = 40) -> str:
    if not raw:
        return ""
    cleaned = unicodedata.normalize("NFC", str(raw))
    cleaned = _BIDI_AND_CTRL.sub("", cleaned).strip()
    return cleaned[:max_len].strip()


def detect_platform() -> str:
    system = platform.system()
    return {"Darwin": "mac", "Windows": "windows", "Linux": "linux"}.get(system, system.lower() or "unknown")


def _usable_host_name(candidate: str) -> str:
    name = sanitize_device_name(candidate)
    if not name:
        return ""
    low = name.lower()
    if low in _GENERIC_HOSTS or _DOCKER_HEX_RE.fullmatch(low):
        return ""
    return name


def _linux_pretty_hostname(machine_info: Path = Path("/etc/machine-info")) -> str:
    try:
        for line in machine_info.read_text(encoding="utf-8", errors="ignore").splitlines():
            line = line.strip()
            if line.startswith("PRETTY_HOSTNAME="):
                val = line.split("=", 1)[1].strip()
                if len(val) >= 2 and val[0] == val[-1] and val[0] in ("'", '"'):
                    val = val[1:-1]
                return val
    except OSError:
        pass
    return ""


def _mac_computer_name() -> str:
    try:
        res = subprocess.run(
            ["scutil", "--get", "ComputerName"],
            capture_output=True,
            text=True,
            timeout=1.5,
            check=False,
        )
        if res.returncode == 0 and res.stdout.strip():
            return res.stdout.strip()
    except (OSError, subprocess.SubprocessError):
        pass
    return ""


def detect_device_name() -> str:
    env_name = sanitize_device_name(os.environ.get("PCA_DEVICE_NAME"))
    if env_name:
        return env_name
    system = platform.system()
    candidates: list[str] = []
    if system == "Darwin":
        candidates.append(_mac_computer_name())
    elif system == "Windows":
        candidates.append(os.environ.get("COMPUTERNAME", ""))
    elif system == "Linux":
        candidates.append(_linux_pretty_hostname())
    try:
        host = socket.gethostname()
        if host.lower().endswith(".local"):
            host = host[:-6]
        candidates.append(host)
    except OSError:
        pass
    for raw in candidates:
        usable = _usable_host_name(raw)
        if usable:
            return usable
    return {"Darwin": "Mac", "Windows": "Windows 设备", "Linux": "Linux 服务端"}.get(system, "未命名设备")


class DeviceAccess:
    def __init__(self, directory: Path):
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.path = directory / "access.sqlite3"
        os.close(os.open(self.path, os.O_CREAT | os.O_RDWR, 0o600))
        os.chmod(self.path, 0o600)
        self.name = detect_device_name()
        with closing(sqlite3.connect(self.path, timeout=15.0)) as db:
            db.execute("PRAGMA busy_timeout=15000")
            db.execute("PRAGMA journal_mode=WAL")
            db.execute("PRAGMA synchronous=NORMAL")
        with self.transaction() as db:
            db.execute("CREATE TABLE IF NOT EXISTS identity (id INTEGER PRIMARY KEY CHECK(id=1), "
                       "device_id TEXT NOT NULL, private_key BLOB NOT NULL)")
            db.execute("CREATE TABLE IF NOT EXISTS pairings (hash TEXT PRIMARY KEY, level TEXT, expires REAL, session_ttl REAL)")
            db.execute("CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, hash TEXT UNIQUE, "
                       "label TEXT, level TEXT, created REAL, used REAL, expires REAL)")
            for tbl, col, ddl in (
                ("pairings", "session_ttl", "REAL"),
                ("sessions", "expires", "REAL"),
            ):
                cols = {r[1] for r in db.execute(f"PRAGMA table_info({tbl})").fetchall()}
                if col not in cols:
                    db.execute(f"ALTER TABLE {tbl} ADD COLUMN {col} {ddl}")
            db.execute("CREATE TABLE IF NOT EXISTS tickets (hash TEXT PRIMARY KEY, expires REAL, "
                       "session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE)")
            row = db.execute("SELECT device_id, private_key FROM identity").fetchone()
            if row is None:
                key = Ed25519PrivateKey.generate()
                self.device_id = str(uuid.uuid4())
                db.execute("INSERT INTO identity VALUES (1, ?, ?)", (self.device_id, key.private_bytes_raw()))
            else:
                self.device_id, raw = row
                key = Ed25519PrivateKey.from_private_bytes(raw)
            self._identity = key
            db.execute("CREATE TABLE IF NOT EXISTS tunnel_sessions (pub TEXT PRIMARY KEY, sid TEXT UNIQUE REFERENCES sessions(id) ON DELETE CASCADE)")
            self.public_key = base64.b64encode(key.public_key().public_bytes_raw()).decode()
            # 媒体票据的 HMAC 密钥：由设备私钥派生，重启后不变，私钥本身不外流
            self._media_key = hashlib.sha256(b"pca-media:" + key.private_bytes_raw()).digest()

    def sign_protocol(self, message: bytes) -> bytes:
        return self._identity.sign(message)

    def session_for_key(self, public_key: str, label: str, level: str) -> str:
        if level not in {"operate", "read"}:
            raise ValueError("Invalid level")
        clean_label = sanitize_device_name(label)
        with self.transaction() as db:
            row = db.execute("SELECT sid FROM tunnel_sessions WHERE pub=?", (public_key,)).fetchone()
            now = time()
            if row:
                if clean_label and not is_raw_fingerprint(clean_label):
                    db.execute("UPDATE sessions SET label=?, used=?, level=? WHERE id=?",
                               (clean_label, now, level, row[0]))
                else:
                    db.execute("UPDATE sessions SET used=?, level=? WHERE id=?", (now, level, row[0]))
                return row[0]
            sid = str(uuid.uuid4())
            stored_label = clean_label or "未命名设备"
            db.execute("INSERT INTO sessions(id, hash, label, level, created, used, expires) VALUES (?,NULL,?,?,?,?,NULL)",
                       (sid, stored_label, level, now, now))
            db.execute("INSERT INTO tunnel_sessions VALUES (?,?)", (public_key, sid))
            return sid

    def refresh_tunnel_session_labels(self, labels_by_pub: dict[str, str]) -> int:
        if not labels_by_pub:
            return 0
        updated = 0
        with self.transaction() as db:
            rows = db.execute(
                "SELECT ts.pub, s.id, s.label FROM tunnel_sessions ts JOIN sessions s ON s.id = ts.sid"
            ).fetchall()
            for r in rows:
                target = sanitize_device_name(labels_by_pub.get(r["pub"]))
                if not target or is_raw_fingerprint(target):
                    continue
                if r["label"] != target:
                    db.execute("UPDATE sessions SET label=? WHERE id=?", (target, r["id"]))
                    updated += 1
        return updated

    def revoke_for_key(self, public_key: str) -> list[str]:
        with self.transaction() as db:
            return [r[0] for r in db.execute("DELETE FROM sessions WHERE id IN "
                    "(SELECT sid FROM tunnel_sessions WHERE pub=?) RETURNING id", (public_key,))]

    @contextmanager
    def transaction(self, *, write=True):
        with closing(sqlite3.connect(self.path, timeout=15.0)) as db, db:
            db.row_factory = sqlite3.Row
            db.execute("PRAGMA busy_timeout=15000")
            db.execute("PRAGMA foreign_keys=ON")
            if write:
                db.execute("BEGIN IMMEDIATE")
            yield db

    def create_pairing(self, body: Pairing):
        # 去掉易混字符，分两组便于手动输入。
        raw = "".join(secrets.choice("23456789ABCDEFGHJKLMNPQRSTUVWXYZ") for _ in range(10))
        code = raw[:5] + "-" + raw[5:]
        now = time()
        level = "operate" if "operate" in body.scopes else "read"
        with self.transaction() as db:
            db.execute("DELETE FROM pairings WHERE expires <= ?", (now,))
            db.execute(
                "INSERT INTO pairings(hash, level, expires, session_ttl) VALUES (?,?,?,?)",
                (digest(code), level, now + 600, body.expires_in_seconds),
            )
        return {"code": code, "scopes": scopes(level), "expires_at": now + 600}

    def exchange(self, body: Exchange):
        with self.transaction() as db:
            now = time()
            hashed = digest(body.code.strip().upper())
            row = db.execute("SELECT level, session_ttl FROM pairings WHERE hash=? AND expires>?", (hashed, now)).fetchone()
            if row is None:
                raise unauthorized()
            granted = scopes(row["level"])
            requested = body.scopes or granted
            if not set(requested).issubset(granted):
                raise HTTPException(403, "超出配对码权限")
            level = "operate" if "operate" in requested else "read"
            token, session_id = secrets.token_urlsafe(32), str(uuid.uuid4())
            session_expires = (now + float(row["session_ttl"])) if row["session_ttl"] else None
            db.execute("DELETE FROM pairings WHERE hash=?", (hashed,))
            db.execute(
                "INSERT INTO sessions(id, hash, label, level, created, used, expires) VALUES (?,?,?,?,?,?,?)",
                (session_id, digest(token), sanitize_device_name(body.client_label) or body.client_label, level, now, now, session_expires),
            )
        return {"session_id": session_id, "token": token, "scopes": scopes(level)}

    def authenticate(self, credential: str, *, ticket=False):
        with self.transaction() as db:
            now = time()
            if ticket:
                hashed = digest(credential)
                row = db.execute("SELECT session_id FROM tickets WHERE hash=? AND expires>?",
                                 (hashed, now)).fetchone()
                if row is None:
                    raise unauthorized()
                db.execute("DELETE FROM tickets WHERE hash=?", (hashed,))
                lookup, value = "id", row["session_id"]
            else:
                lookup, value = "hash", digest(credential)
            row = db.execute(f"SELECT id, level FROM sessions WHERE {lookup}=? AND used>? AND (expires IS NULL OR expires>?)",
                             (value, now - SESSION_TTL, now)).fetchone()
            if row is None:
                raise unauthorized()
            db.execute("UPDATE sessions SET used=? WHERE id=?", (now, row["id"]))
            return row["id"], row["level"]

    def touch_session(self, session_id: str) -> bool:
        now = time()
        with self.transaction(write=False) as db:
            row = db.execute(
                "SELECT used FROM sessions WHERE id=? AND used>? AND (expires IS NULL OR expires>?)",
                (session_id, now - SESSION_TTL, now),
            ).fetchone()
            if row is None:
                return False
            if now - float(row["used"]) < 30.0:
                return True
        with self.transaction() as db:
            return bool(db.execute("UPDATE sessions SET used=? WHERE id=? AND used>? AND (expires IS NULL OR expires>?)",
                                   (now, session_id, now - SESSION_TTL, now)).rowcount)

    def issue_ticket(self, session_id: str):
        ticket = secrets.token_urlsafe(32)
        with self.transaction() as db:
            now = time()
            db.execute("DELETE FROM tickets WHERE expires <= ?", (now,))
            inserted = db.execute(
                "INSERT INTO tickets SELECT ?, ?, id FROM sessions WHERE id=? AND used>? AND (expires IS NULL OR expires>?)",
                (digest(ticket), now + 60, session_id, now - SESSION_TTL, now),
            )
            if not inserted.rowcount:
                raise unauthorized()
        return {"ticket": ticket, "expires_at": now + 60}

    def issue_media(self, session_id: str):
        """图片、附件等 <img>/<a> 无法带请求头：签一个只读、1 小时、可复用的媒体票据（无状态）。"""
        expires = int(time()) + MEDIA_TTL
        payload = f"{session_id}.{expires}"
        sig = hmac.new(self._media_key, payload.encode(), hashlib.sha256).hexdigest()[:32]
        return {"media": f"{payload}.{sig}", "expires_at": expires}

    def authenticate_media(self, media: str):
        session_id, _, rest = media.partition(".")
        expires, _, sig = rest.partition(".")
        now = time()
        good = hmac.new(self._media_key, f"{session_id}.{expires}".encode(), hashlib.sha256).hexdigest()[:32]
        if not (expires.isdigit() and int(expires) > now and hmac.compare_digest(sig, good)):
            raise unauthorized()
        with self.transaction(write=False) as db:
            row = db.execute(
                "SELECT id FROM sessions WHERE id=? AND used>? AND (expires IS NULL OR expires>?)",
                (session_id, now - SESSION_TTL, now),
            ).fetchone()
        if row is None:
            raise unauthorized()  # 会话被吊销或过期，媒体票据随之失效
        return session_id, "read"

    def sessions(self):
        now = time()
        with self.transaction(write=False) as db:
            rows = db.execute(
                "SELECT id, label, level, created, used FROM sessions WHERE used>? AND (expires IS NULL OR expires>?) ORDER BY created",
                (now - SESSION_TTL, now),
            )
            return [{"id": r["id"], "client_label": r["label"], "scopes": scopes(r["level"]),
                     "created_at": r["created"], "last_used_at": r["used"]} for r in rows]

    def lan_guest_sessions(self) -> list[dict]:
        """返回活跃的临时局域网配对会话（不含云端/直连隧道会话），用于上报云端与跨端一键踢出。"""
        now = time()
        with self.transaction(write=False) as db:
            rows = db.execute(
                "SELECT s.id, s.label, s.level, s.used, s.expires "
                "FROM sessions s LEFT JOIN tunnel_sessions ts ON ts.sid = s.id "
                "WHERE ts.sid IS NULL AND s.hash IS NOT NULL AND s.used > ? AND (s.expires IS NULL OR s.expires > ?) "
                "ORDER BY s.created",
                (now - SESSION_TTL, now),
            ).fetchall()
            return [
                {
                    "session_id": r["id"],
                    "label": sanitize_device_name(r["label"]) or "临时局域网设备",
                    "scopes": scopes(r["level"]),
                    "expires_at": int(r["expires"]) if r["expires"] is not None else None,
                    "last_seen_at": int(r["used"]),
                }
                for r in rows
            ]

    def is_lan_guest_session(self, session_id: str) -> bool:
        now = time()
        with self.transaction(write=False) as db:
            row = db.execute(
                "SELECT 1 FROM sessions s LEFT JOIN tunnel_sessions ts ON ts.sid = s.id "
                "WHERE s.id=? AND ts.sid IS NULL AND s.hash IS NOT NULL AND s.used > ? AND (s.expires IS NULL OR s.expires > ?)",
                (session_id, now - SESSION_TTL, now),
            ).fetchone()
            return row is not None

    def revoke(self, session_id: str):
        with self.transaction() as db:
            if not db.execute("DELETE FROM sessions WHERE id=?", (session_id,)).rowcount:
                raise HTTPException(404, "会话不存在")

    def revoke_if_exists(self, session_id: str) -> bool:
        with self.transaction() as db:
            return bool(db.execute("DELETE FROM sessions WHERE id=?", (session_id,)).rowcount)


def direct_loopback(request: Request) -> bool:
    if "pca.remote" in request.scope.get("extensions", {}):
        return False
    if not request.client or "forwarded" in request.headers or "x-forwarded-for" in request.headers:
        return False
    try:
        return ipaddress.ip_address(request.client.host).is_loopback
    except ValueError:
        return False


def _explicit_local_token_ok(request: Request) -> bool:
    expected = os.environ.get("PCA_LOCAL_TOKEN", "")
    if not expected:
        return False
    got = request.headers.get("x-pca-local") or request.query_params.get("local_token") or ""
    return bool(got) and hmac.compare_digest(got, expected)


def _local_token_ok(request: Request) -> bool:
    expected = os.environ.get("PCA_LOCAL_TOKEN", "")
    if not expected:
        return True
    return _explicit_local_token_ok(request)


def open_loopback(request: Request) -> bool:
    return (direct_loopback(request) and getattr(request.state, "trusted_origin", True)
            and "authorization" not in request.headers and _local_token_ok(request))


def is_media_path(path: str) -> bool:
    return (
        (path.startswith("/api/files/") and len(path) > len("/api/files/"))
        or re.fullmatch(r"/api/contacts/[^/]+/export", path) is not None
        or path == "/api/annotations/export.jsonl"
    )


def tunnel_forbidden(path):
    path = path.rstrip("/")
    return (any(path == prefix or path.startswith(prefix + "/")
                for prefix in ("/api/peers", "/api/account", "/api/fleet", "/api/tunnel"))
            or path.startswith("/api/auth/pair") or path == OAUTH_CALLBACK
            or re.fullmatch(r"/api/channels/[^/]+/webhook", path) is not None)


def operate_only(path):
    """读取也要 operate 权限的接口：助理对话里汇总了客户资料，只读访客不能看。直连、隧道、宿主代理三条路径同一判断。"""
    path = path.rstrip("/")
    return path == "/api/assistant" or path.startswith("/api/assistant/")


def authorize(request: Request):
    path = get_route_path(request.scope)
    method = request.method
    state = request.app.state.pca
    access = state.access
    targets = request.headers.getlist("x-target-device-id") + request.query_params.getlist("target_device")
    if "pca.remote" in request.scope.get("extensions", {}):
        ctx = request.scope["extensions"]["pca.remote"]
        if not isinstance(ctx, protocol.RemoteTunnelContext):
            raise unauthorized()
        if ctx.target_device_id != access.device_id or any(t != access.device_id for t in targets):
            raise HTTPException(421, "目标设备身份不匹配")
        if not path.startswith("/api/") or tunnel_forbidden(path):
            raise HTTPException(403, "Local management route")
        with access.transaction(write=False) as db:
            valid = db.execute("SELECT 1 FROM tunnel_sessions JOIN sessions ON sid=id "
                               "WHERE pub=? AND sid=? AND level=? AND used>?",
                               (ctx.client_public_key, ctx.session_id, ctx.level, time()-SESSION_TTL)).fetchone()
        if (not valid or ctx.client_fp != protocol.endpoint_fp_hex(protocol.b64d(ctx.client_public_key))
                or state.fleet.metadata().get("account_id") != ctx.account_id
                or state.fleet.member_scope_for_device(ctx.client_public_key, access.device_id) != ctx.level):
            raise unauthorized()
        if ctx.level != "operate" and (method not in {"GET", "HEAD"} or operate_only(path)):
            raise HTTPException(403, "需要 operate 权限")
        request.state.session_id, request.state.level = ctx.session_id, ctx.level
        return
    if path.startswith("/api/peers/"):
        if not getattr(request.state, "trusted_origin", False):
            raise HTTPException(403, "Local proxy only")
        parts = path.split("/")
        peer_dev = parts[3] if len(parts) > 3 else ""
        sub_path = "/" + "/".join(parts[4:]) if len(parts) > 4 else "/"
        if any(t != peer_dev for t in targets):
            raise HTTPException(421, "目标设备身份不匹配")
        if (
            direct_loopback(request)
            and "authorization" not in request.headers
            and (
                _explicit_local_token_ok(request)
                or (
                    _local_token_ok(request)
                    and "ticket" not in request.query_params
                    and "media" not in request.query_params
                )
            )
        ):
            request.state.session_id, request.state.level = None, "operate"
            return
        # 升级版临时局域网配对：仅允许已鉴权且活跃的局域网临时会话在所授 scope 内通过宿主代理访问同账号设备
        sid = level = None
        if method == "GET" and sub_path == "/api/events" and "ticket" in request.query_params:
            try:
                sid, level = access.authenticate(request.query_params["ticket"], ticket=True)
            except HTTPException:
                raise HTTPException(403, "Local proxy only") if direct_loopback(request) else unauthorized()
        elif method == "GET" and "media" in request.query_params and is_media_path(sub_path):
            try:
                sid, level = access.authenticate_media(request.query_params["media"])
            except HTTPException:
                raise HTTPException(403, "Local proxy only") if direct_loopback(request) else unauthorized()
        elif "authorization" in request.headers:
            scheme, _, token = request.headers.get("authorization", "").partition(" ")
            if scheme.lower() != "bearer" or not token:
                raise HTTPException(403, "Local proxy only") if direct_loopback(request) else unauthorized()
            try:
                sid, level = access.authenticate(token)
            except HTTPException:
                raise HTTPException(403, "Local proxy only") if direct_loopback(request) else unauthorized()
        else:
            raise unauthorized()
        if not sid or not access.is_lan_guest_session(sid):
            raise HTTPException(403, "Local proxy only")
        if tunnel_forbidden(sub_path):
            raise HTTPException(403, "Local management route")
        peer_ticket_route = method == "POST" and sub_path in {"/api/auth/ticket", "/api/auth/media"}
        if ((method not in {"GET", "HEAD"} and not peer_ticket_route) or operate_only(sub_path)) and level != "operate":
            raise HTTPException(403, "需要 operate 权限")
        request.state.session_id, request.state.level = sid, level
        return
    if method == "GET" and path == "/api/account/callback":
        if not direct_loopback(request):
            raise unauthorized()
        return
    if not (path == "/api" or path.startswith("/api/")):
        return
    if (method, path) in {("GET", "/api/env/info"), ("POST", "/api/auth/pair")}:
        return
    # 渠道平台回调带不了我们的 Bearer，靠平台签名鉴权，由渠道驱动在 handle_webhook 里验签。
    if re.fullmatch(r"/api/channels/[^/]+/webhook", path):
        return
    # 边缘桥接节点（如家庭主机纯 GUI 微信桥接）只持单账号专属 bridge_token，由渠道驱动在 handle_bridge 里恒定时间验权。
    if (
        (method == "POST" and re.fullmatch(r"/api/channels/[^/]+/bridge/(?:inbound|poll|result)", path))
        or (method == "GET" and re.fullmatch(r"/api/channels/[^/]+/bridge/script", path))
    ):
        return
    # 客户端声明期望的目标设备 ID 时，先核验再鉴权与放行：覆盖请求头（API）与查询参数（下载、SSE），避免回环换机瞬间请求误落到新设备。
    target_device = request.headers.get("x-target-device-id") or request.query_params.get("target_device")
    if target_device and target_device != access.device_id:
        raise HTTPException(421, "目标设备身份不匹配")
    ticket_route = method == "POST" and path in {"/api/auth/ticket", "/api/auth/media"}
    if method == "GET" and path == "/api/events" and "ticket" in request.query_params:
        sid, level = access.authenticate(request.query_params["ticket"], ticket=True)
    elif method == "GET" and "media" in request.query_params and is_media_path(path):
        sid, level = access.authenticate_media(request.query_params["media"])
    elif not ticket_route and open_loopback(request):
        sid, level = None, "operate"
    else:
        scheme, _, token = request.headers.get("authorization", "").partition(" ")
        if scheme.lower() != "bearer" or not token:
            raise unauthorized()
        sid, level = access.authenticate(token)
    request.state.session_id = sid
    request.state.level = level
    mutating = method not in {"GET", "HEAD"} or path == OAUTH_CALLBACK
    lan_readonly_fleet = method == "GET" and path in {"/api/fleet/directory", "/api/fleet/endpoints"}
    if path.startswith(("/api/account/", "/api/fleet/")) and level != "operate" and not lan_readonly_fleet:
        raise HTTPException(403, "需要 operate 权限")
    if (mutating or operate_only(path)) and not ticket_route and level != "operate":
        raise HTTPException(403, "需要 operate 权限")


@router.get("/api/env/info")
def info(request: Request, response: Response):
    state = request.app.state.pca
    remote_only = bool(getattr(state, "remote_only", False))
    visible = open_loopback(request) or bool(getattr(request.state, "session_id", None))
    scheme, _, token = request.headers.get("authorization", "").partition(" ")
    if not visible and scheme.lower() == "bearer" and token:
        try:
            state.access.authenticate(token)
            visible = True
        except HTTPException:
            pass
    ws_name = None
    if visible and not remote_only and getattr(state, "ws", None) is not None:
        from .workspace_config import config
        ws_name = config(state.ws.root)["name"] or None
    response.headers["Cache-Control"] = "no-store"
    caps = (
        ["remote_only", "scoped_sessions", "sse_resume"]
        if remote_only
        else ["pairing", "scoped_sessions", "sse_ticket", "sse_resume", "workspace_v1", "client_schema_v1", "contact_expect_v1", "wiki_write_v1", "update_v1", "status_auto_reply_v1", "agent_versions_v1", "boss_feed_v1", "assistant_v1"]
    )
    return {"device_id": state.access.device_id, "name": state.access.name, "public_key": state.access.public_key,
            "platform": detect_platform(),
            "version": request.app.version, "capabilities": caps,
            "epoch": state.store.epoch, "access": "open" if open_loopback(request) else "token-required",
            "lan_pairing": not remote_only, "workspace_name": ws_name}


class Network(BaseModel):
    lan: bool


def lan_addresses() -> list[str]:
    """本机局域网 IPv4 地址（不发包：UDP connect 只选路由）。"""
    found: list[str] = []
    try:
        with closing(socket.socket(socket.AF_INET, socket.SOCK_DGRAM)) as s:
            s.connect(("10.255.255.255", 1))
            found.append(s.getsockname()[0])
    except OSError:
        pass
    try:
        for addr in socket.gethostbyname_ex(socket.gethostname())[2]:
            if addr not in found:
                found.append(addr)
    except OSError:
        pass
    return [a for a in found if not ipaddress.ip_address(a).is_loopback]


def network_path(request: Request) -> Path:
    return request.app.state.pca.access.path.parent / "network.json"


@router.get("/api/env/network")
def network(request: Request):
    """局域网访问：lan 为设置值，listening 为当前进程是否真的对外监听（改设置后需重启服务）。"""
    path, port = network_path(request), request.url.port or 8787
    lan = json.loads(path.read_text()).get("lan", False) if path.exists() else False
    host = os.environ.get("PCA_BIND_HOST", "127.0.0.1")
    listening = host not in {"127.0.0.1", "::1", "localhost", ""}
    return {"lan": lan, "listening": listening, "port": port,
            "addresses": [f"http://{a}:{port}" for a in lan_addresses()]}


@router.put("/api/env/network")
def set_network(body: Network, request: Request):
    path = network_path(request)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps({"lan": body.lan}))
    os.replace(tmp, path)
    return network(request)


@router.post("/api/auth/pairings")
def create_pairing(request: Request, body: Pairing | None = None):
    return request.app.state.pca.access.create_pairing(body or Pairing())


@router.post("/api/auth/pair")
def exchange(body: Exchange, request: Request):
    res = request.app.state.pca.access.exchange(body)
    connector = getattr(request.app.state.pca, "connector", None)
    if connector is not None:
        connector.schedule_lan_guest_sync()
    return res


@router.post("/api/auth/ticket")
def ticket(request: Request):
    return request.app.state.pca.access.issue_ticket(request.state.session_id)


@router.post("/api/auth/media")
def media(request: Request):
    return request.app.state.pca.access.issue_media(request.state.session_id)


@router.get("/api/auth/session")
def current_session(request: Request):
    return {"session_id": request.state.session_id, "scopes": scopes(request.state.level)}


@router.get("/api/auth/sessions")
def sessions(request: Request):
    return request.app.state.pca.access.sessions()


@router.delete("/api/auth/sessions/{session_id}", status_code=204)
def revoke(session_id: str, request: Request):
    request.app.state.pca.access.revoke(session_id)
    connector = getattr(request.app.state.pca, "connector", None)
    if connector is not None:
        connector.schedule_lan_guest_sync()
