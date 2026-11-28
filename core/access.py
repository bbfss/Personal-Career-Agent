"""设备身份、配对会话和设备端 API 的统一访问控制。"""

from __future__ import annotations

import base64
import hashlib
import ipaddress
import os
import re
import secrets
import socket
import sqlite3
import uuid
from contextlib import closing, contextmanager
from pathlib import Path
from time import time
from typing import Literal

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field
from starlette._utils import get_route_path

SESSION_TTL = 30 * 86400
Scope = Literal["read", "operate"]
OAUTH_CALLBACK = "/api/plugins/oauth/callback"
router = APIRouter()


class Pairing(BaseModel):
    # 默认配对即授予可操作权限；只读仅在显式指定时使用。
    scopes: list[Scope] = Field(default_factory=lambda: ["operate"], min_length=1)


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


class DeviceAccess:
    def __init__(self, directory: Path):
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.path = directory / "access.sqlite3"
        os.close(os.open(self.path, os.O_CREAT | os.O_RDWR, 0o600))
        os.chmod(self.path, 0o600)
        self.name = os.environ.get("PCA_DEVICE_NAME") or socket.gethostname()
        with self.transaction() as db:
            db.execute("CREATE TABLE IF NOT EXISTS identity (id INTEGER PRIMARY KEY CHECK(id=1), "
                       "device_id TEXT NOT NULL, private_key BLOB NOT NULL)")
            db.execute("CREATE TABLE IF NOT EXISTS pairings (hash TEXT PRIMARY KEY, level TEXT, expires REAL)")
            db.execute("CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, hash TEXT UNIQUE, "
                       "label TEXT, level TEXT, created REAL, used REAL)")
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
            self.public_key = base64.b64encode(key.public_key().public_bytes_raw()).decode()

    @contextmanager
    def transaction(self, *, write=True):
        with closing(sqlite3.connect(self.path)) as db, db:
            db.row_factory = sqlite3.Row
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
            db.execute("INSERT INTO pairings VALUES (?,?,?)", (digest(code), level, now + 600))
        return {"code": code, "scopes": scopes(level), "expires_at": now + 600}

    def exchange(self, body: Exchange):
        with self.transaction() as db:
            now = time()
            hashed = digest(body.code.strip().upper())
            row = db.execute("SELECT level FROM pairings WHERE hash=? AND expires>?", (hashed, now)).fetchone()
            if row is None:
                raise unauthorized()
            granted = scopes(row["level"])
            requested = body.scopes or granted
            if not set(requested).issubset(granted):
                raise HTTPException(403, "超出配对码权限")
            level = "operate" if "operate" in requested else "read"
            token, session_id = secrets.token_urlsafe(32), str(uuid.uuid4())
            db.execute("DELETE FROM pairings WHERE hash=?", (hashed,))
            db.execute("INSERT INTO sessions VALUES (?,?,?,?,?,?)",
                       (session_id, digest(token), body.client_label, level, now, now))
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
            row = db.execute(f"SELECT id, level FROM sessions WHERE {lookup}=? AND used>?",
                             (value, now - SESSION_TTL)).fetchone()
            if row is None:
                raise unauthorized()
            db.execute("UPDATE sessions SET used=? WHERE id=?", (now, row["id"]))
            return row["id"], row["level"]

    def touch_session(self, session_id: str) -> bool:
        with self.transaction() as db:
            now = time()
            return bool(db.execute("UPDATE sessions SET used=? WHERE id=? AND used>?",
                                   (now, session_id, now - SESSION_TTL)).rowcount)

    def issue_ticket(self, session_id: str):
        ticket = secrets.token_urlsafe(32)
        with self.transaction() as db:
            now = time()
            db.execute("DELETE FROM tickets WHERE expires <= ?", (now,))
            inserted = db.execute("INSERT INTO tickets SELECT ?, ?, id FROM sessions WHERE id=? AND used>?",
                                  (digest(ticket), now + 60, session_id, now - SESSION_TTL))
            if not inserted.rowcount:
                raise unauthorized()
        return {"ticket": ticket, "expires_at": now + 60}

    def sessions(self):
        with self.transaction(write=False) as db:
            rows = db.execute("SELECT id, label, level, created, used FROM sessions WHERE used>? ORDER BY created",
                              (time() - SESSION_TTL,))
            return [{"id": r["id"], "client_label": r["label"], "scopes": scopes(r["level"]),
                     "created_at": r["created"], "last_used_at": r["used"]} for r in rows]

    def revoke(self, session_id: str):
        with self.transaction() as db:
            if not db.execute("DELETE FROM sessions WHERE id=?", (session_id,)).rowcount:
                raise HTTPException(404, "会话不存在")


def direct_loopback(request: Request) -> bool:
    if not request.client or "forwarded" in request.headers or "x-forwarded-for" in request.headers:
        return False
    try:
        return ipaddress.ip_address(request.client.host).is_loopback
    except ValueError:
        return False


def authorize(request: Request):
    path = get_route_path(request.scope)
    method = request.method
    if not (path == "/api" or path.startswith("/api/")):
        return
    if (method, path) in {("GET", "/api/env/info"), ("POST", "/api/auth/pair")}:
        return
    # 渠道平台回调带不了我们的 Bearer，靠平台签名鉴权，由渠道驱动在 handle_webhook 里验签。
    if re.fullmatch(r"/api/channels/[^/]+/webhook", path):
        return
    access = request.app.state.pca.access
    ticket_route = method == "POST" and path == "/api/auth/ticket"
    if method == "GET" and path == "/api/events" and "ticket" in request.query_params:
        sid, level = access.authenticate(request.query_params["ticket"], ticket=True)
    elif direct_loopback(request) and not ticket_route:
        sid, level = None, "operate"
    else:
        scheme, _, token = request.headers.get("authorization", "").partition(" ")
        if scheme.lower() != "bearer" or not token:
            raise unauthorized()
        sid, level = access.authenticate(token)
    request.state.session_id = sid
    request.state.level = level
    mutating = method not in {"GET", "HEAD"} or path == OAUTH_CALLBACK
    if mutating and not ticket_route and level != "operate":
        raise HTTPException(403, "需要 operate 权限")


@router.get("/api/env/info")
def info(request: Request):
    state = request.app.state.pca
    return {"device_id": state.access.device_id, "name": state.access.name, "public_key": state.access.public_key,
            "version": request.app.version, "capabilities": ["pairing", "scoped_sessions", "sse_ticket", "sse_resume"],
            "epoch": state.store.epoch}


@router.post("/api/auth/pairings")
def create_pairing(request: Request, body: Pairing | None = None):
    return request.app.state.pca.access.create_pairing(body or Pairing())


@router.post("/api/auth/pair")
def exchange(body: Exchange, request: Request):
    return request.app.state.pca.access.exchange(body)


@router.post("/api/auth/ticket")
def ticket(request: Request):
    return request.app.state.pca.access.issue_ticket(request.state.session_id)


@router.get("/api/auth/sessions")
def sessions(request: Request):
    return request.app.state.pca.access.sessions()


@router.delete("/api/auth/sessions/{session_id}", status_code=204)
def revoke(session_id: str, request: Request):
    request.app.state.pca.access.revoke(session_id)
