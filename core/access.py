"""设备身份、配对会话和设备端 API 的统一访问控制。"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import ipaddress
import json
import os
import platform
import re
import secrets
import shutil
import socket
import sqlite3
import struct
import subprocess
import threading
import unicodedata
import uuid
from contextlib import closing, contextmanager
from pathlib import Path
from time import monotonic, time
from typing import Literal
from urllib.parse import urlsplit

import httpx
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel, Field
from starlette._utils import get_route_path
from starlette.concurrency import run_in_threadpool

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
    device_code: str | None = Field(default=None, max_length=32)
    persistent: bool = False


class AccessCodeUpdate(BaseModel):
    enabled: bool | None = None
    refresh_password: bool = False
    scopes: list[Scope] | None = Field(default=None, min_length=1)
    allow_persistent: bool | None = None


class PairRequestCreate(BaseModel):
    client_label: str = Field(min_length=1, max_length=200)
    platform: str = Field(default="unknown", max_length=32)
    scopes: list[Scope] | None = Field(default=None, min_length=1)
    persistent: bool = False


class PairRequestPoll(BaseModel):
    poll_secret: str = Field(min_length=16, max_length=256)


class PairRequestDecision(BaseModel):
    action: Literal["approve", "deny"]
    scopes: list[Scope] | None = Field(default=None, min_length=1)
    persistent: bool | None = None


_CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"
ACCESS_CODE_TEMP_TTL = 86400  # 设备码临时会话默认 24 小时
PAIR_REQUEST_TTL = 120.0      # 附近设备弹窗审批默认 120 秒过期
_PAIR_FAIL_WINDOW = 300.0
_PAIR_FAIL_IP_LIMIT = 5
_PAIR_FAIL_GLOBAL_LIMIT = 12
_PAIR_REQ_IP_LIMIT = 10
_PAIR_REQ_MAX_PENDING_IP = 3
_PAIR_REQ_MAX_PENDING_TOTAL = 6


def normalize_device_code(raw: str | None) -> str:
    return re.sub(r"[\s-]+", "", str(raw or "")).strip()


def normalize_access_password(raw: str | None) -> str:
    return re.sub(r"[\s-]+", "", str(raw or "")).strip().upper()


def generate_device_code() -> str:
    # 9 位纯数字，首位非 0，便于分组抄写（XXX XXX XXX）
    return f"{secrets.randbelow(900_000_000) + 100_000_000:09d}"


def generate_access_password() -> str:
    return "".join(secrets.choice(_CODE_ALPHABET) for _ in range(6))


def device_code_password_hash(device_code: str, password: str) -> str:
    code = normalize_device_code(device_code)
    pwd = normalize_access_password(password)
    return hashlib.sha256(f"pca-dc-v1:{code}:{pwd}".encode("utf-8")).hexdigest()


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
            db.execute(
                "CREATE TABLE IF NOT EXISTS remote_access ("
                "id INTEGER PRIMARY KEY CHECK(id=1), "
                "device_code TEXT NOT NULL, "
                "password TEXT NOT NULL, "
                "enabled INTEGER NOT NULL DEFAULT 1, "
                "scopes TEXT NOT NULL DEFAULT 'operate', "
                "allow_persistent INTEGER NOT NULL DEFAULT 1, "
                "updated_at REAL NOT NULL)"
            )
            db.execute(
                "CREATE TABLE IF NOT EXISTS pair_requests ("
                "id TEXT PRIMARY KEY, "
                "poll_hash TEXT NOT NULL, "
                "verify_code TEXT NOT NULL, "
                "client_label TEXT NOT NULL, "
                "platform TEXT NOT NULL, "
                "source_ip TEXT NOT NULL, "
                "scopes TEXT NOT NULL, "
                "persistent INTEGER NOT NULL DEFAULT 0, "
                "status TEXT NOT NULL DEFAULT 'pending', "
                "issued_session_id TEXT, "
                "issued_token TEXT, "
                "issued_scopes TEXT, "
                "issued_expires REAL, "
                "created_at REAL NOT NULL, "
                "expires_at REAL NOT NULL)"
            )
            if db.execute("SELECT 1 FROM remote_access WHERE id=1").fetchone() is None:
                db.execute(
                    "INSERT INTO remote_access(id, device_code, password, enabled, scopes, allow_persistent, updated_at) "
                    "VALUES (1, ?, ?, 1, 'operate', 1, ?)",
                    (generate_device_code(), generate_access_password(), time()),
                )
            self.public_key = base64.b64encode(key.public_key().public_bytes_raw()).decode()
            # 媒体票据的 HMAC 密钥：由设备私钥派生，重启后不变，私钥本身不外流
            self._media_key = hashlib.sha256(b"pca-media:" + key.private_bytes_raw()).digest()
            self._pair_lock = threading.Lock()
            self._pair_failures: dict[str, list[float]] = {}
            self._pair_global_failures: list[float] = []
            self._pair_req_hits: dict[str, list[float]] = {}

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

    def access_code_info(self) -> dict:
        with self.transaction(write=False) as db:
            row = db.execute(
                "SELECT device_code, password, enabled, scopes, allow_persistent, updated_at FROM remote_access WHERE id=1"
            ).fetchone()
        if row is None:
            with self.transaction() as db:
                now = time()
                code, pwd = generate_device_code(), generate_access_password()
                db.execute(
                    "INSERT OR REPLACE INTO remote_access(id, device_code, password, enabled, scopes, allow_persistent, updated_at) "
                    "VALUES (1, ?, ?, 1, 'operate', 1, ?)",
                    (code, pwd, now),
                )
            return {
                "enabled": True,
                "device_code": code,
                "password": pwd,
                "password_hash": device_code_password_hash(code, pwd),
                "scopes": scopes("operate"),
                "allow_persistent": True,
                "session_ttl": ACCESS_CODE_TEMP_TTL,
                "updated_at": now,
            }
        level = "operate" if row["scopes"] == "operate" else "read"
        return {
            "enabled": bool(row["enabled"]),
            "device_code": row["device_code"],
            "password": row["password"],
            "password_hash": device_code_password_hash(row["device_code"], row["password"]),
            "scopes": scopes(level),
            "allow_persistent": bool(row["allow_persistent"]),
            "session_ttl": ACCESS_CODE_TEMP_TTL,
            "updated_at": float(row["updated_at"]),
        }

    def update_access_code(self, body: AccessCodeUpdate) -> dict:
        with self.transaction() as db:
            row = db.execute(
                "SELECT device_code, password, enabled, scopes, allow_persistent FROM remote_access WHERE id=1"
            ).fetchone()
            code = row["device_code"] if row else generate_device_code()
            pwd = row["password"] if row else generate_access_password()
            enabled = bool(row["enabled"]) if row else True
            level = row["scopes"] if row else "operate"
            allow_persistent = bool(row["allow_persistent"]) if row else True
            if body.enabled is not None:
                enabled = bool(body.enabled)
            if body.refresh_password:
                pwd = generate_access_password()
            if body.scopes is not None:
                level = "operate" if "operate" in body.scopes else "read"
            if body.allow_persistent is not None:
                allow_persistent = bool(body.allow_persistent)
            now = time()
            db.execute(
                "INSERT OR REPLACE INTO remote_access(id, device_code, password, enabled, scopes, allow_persistent, updated_at) "
                "VALUES (1, ?, ?, ?, ?, ?, ?)",
                (code, pwd, 1 if enabled else 0, level, 1 if allow_persistent else 0, now),
            )
            if not enabled:
                db.execute("UPDATE pair_requests SET status='denied', issued_token=NULL WHERE status='pending'")
        if body.refresh_password:
            with self._pair_lock:
                self._pair_failures.clear()
                self._pair_global_failures.clear()
        return self.access_code_info()

    def _check_pair_rate_limit(self, source_key: str) -> None:
        now = monotonic()
        cutoff = now - _PAIR_FAIL_WINDOW
        with self._pair_lock:
            self._pair_global_failures = [t for t in self._pair_global_failures if t > cutoff]
            if len(self._pair_global_failures) >= _PAIR_FAIL_GLOBAL_LIMIT:
                raise HTTPException(429, "密码尝试次数过多，请 5 分钟后再试")
            ip_hits = [t for t in self._pair_failures.get(source_key, []) if t > cutoff]
            if ip_hits:
                self._pair_failures[source_key] = ip_hits
            else:
                self._pair_failures.pop(source_key, None)
            if len(ip_hits) >= _PAIR_FAIL_IP_LIMIT:
                raise HTTPException(429, "密码尝试次数过多，请 5 分钟后再试")

    def _record_pair_failure(self, source_key: str) -> None:
        now = monotonic()
        with self._pair_lock:
            self._pair_global_failures.append(now)
            self._pair_failures.setdefault(source_key, []).append(now)

    def _clear_pair_failures(self, source_key: str) -> None:
        with self._pair_lock:
            self._pair_failures.pop(source_key, None)

    def exchange(self, body: Exchange, *, source_key: str = ""):
        key_id = source_key or "unknown"
        self._check_pair_rate_limit(key_id)
        with self.transaction() as db:
            now = time()
            raw_code = body.code.strip().upper()
            hashed = digest(raw_code)
            row = db.execute("SELECT level, session_ttl FROM pairings WHERE hash=? AND expires>?", (hashed, now)).fetchone()
            if row is not None:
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
                self._clear_pair_failures(key_id)
                return {
                    "session_id": session_id,
                    "token": token,
                    "scopes": scopes(level),
                    "temporary": session_expires is not None,
                    "expires_at": session_expires,
                }

            # 兼容 UU 远程风格：6 位动态访问密码（默认签发 24 小时临时会话，可按允许策略勾选长期信任）
            ra = db.execute(
                "SELECT device_code, password, enabled, scopes, allow_persistent FROM remote_access WHERE id=1"
            ).fetchone()
            norm_pwd = normalize_access_password(raw_code)
            supplied_dev_code = normalize_device_code(body.device_code)
            dev_code_ok = (not supplied_dev_code) or (ra is not None and hmac.compare_digest(supplied_dev_code, ra["device_code"]))
            if ra is None or not ra["enabled"] or not dev_code_ok or not norm_pwd or not hmac.compare_digest(norm_pwd, ra["password"]):
                self._record_pair_failure(key_id)
                raise unauthorized()

            granted = scopes(ra["scopes"])
            requested = body.scopes or granted
            if not set(requested).issubset(granted):
                raise HTTPException(403, "超出访问密码权限")
            level = "operate" if "operate" in requested else "read"
            token, session_id = secrets.token_urlsafe(32), str(uuid.uuid4())
            is_persistent = bool(body.persistent and ra["allow_persistent"])
            session_expires = None if is_persistent else (now + ACCESS_CODE_TEMP_TTL)
            db.execute(
                "INSERT INTO sessions(id, hash, label, level, created, used, expires) VALUES (?,?,?,?,?,?,?)",
                (session_id, digest(token), sanitize_device_name(body.client_label) or body.client_label, level, now, now, session_expires),
            )
        self._clear_pair_failures(key_id)
        return {
            "session_id": session_id,
            "token": token,
            "scopes": scopes(level),
            "temporary": session_expires is not None,
            "expires_at": session_expires,
        }

    # ---------------------------------------------------------------- 附近设备弹窗一键批准

    def _prune_pair_requests(self, db: sqlite3.Connection, now: float) -> None:
        db.execute("UPDATE pair_requests SET status='expired', issued_token=NULL WHERE status IN ('pending','approved') AND expires_at<=?", (now,))
        db.execute("DELETE FROM pair_requests WHERE expires_at<=?", (now - 600.0,))

    def create_pair_request(self, body: PairRequestCreate, *, source_ip: str = "") -> dict:
        ip_key = source_ip or "unknown"
        mono = monotonic()
        cutoff = mono - _PAIR_FAIL_WINDOW
        with self._pair_lock:
            hits = [t for t in self._pair_req_hits.get(ip_key, []) if t > cutoff]
            if len(hits) >= _PAIR_REQ_IP_LIMIT:
                raise HTTPException(429, "连接请求过于频繁，请稍后再试")
            hits.append(mono)
            self._pair_req_hits[ip_key] = hits

        now = time()
        with self.transaction() as db:
            self._prune_pair_requests(db, now)
            ra = db.execute("SELECT enabled, scopes, allow_persistent FROM remote_access WHERE id=1").fetchone()
            if ra is None or not ra["enabled"]:
                raise HTTPException(403, "对方已暂停接受新设备连接")
            ip_pending = db.execute(
                "SELECT COUNT(*) FROM pair_requests WHERE status='pending' AND source_ip=? AND expires_at>?",
                (ip_key, now),
            ).fetchone()[0]
            if ip_pending >= _PAIR_REQ_MAX_PENDING_IP:
                raise HTTPException(429, "已有待处理的连接请求，请先等待对方回应")
            total_pending = db.execute(
                "SELECT COUNT(*) FROM pair_requests WHERE status='pending' AND expires_at>?",
                (now,),
            ).fetchone()[0]
            if total_pending >= _PAIR_REQ_MAX_PENDING_TOTAL:
                raise HTTPException(429, "对方当前待审批请求较多，请稍后再试")

            granted = scopes(ra["scopes"])
            requested = body.scopes or granted
            level = "operate" if ("operate" in requested and "operate" in granted) else "read"
            req_id = str(uuid.uuid4())
            poll_secret = secrets.token_urlsafe(32)
            verify_code = f"{secrets.randbelow(9000) + 1000:04d}"
            expires_at = now + PAIR_REQUEST_TTL
            clean_label = sanitize_device_name(body.client_label) or "附近设备"
            clean_plat = sanitize_device_name(body.platform, max_len=32).lower() or "unknown"
            want_persistent = 1 if (body.persistent and ra["allow_persistent"]) else 0
            db.execute(
                "INSERT INTO pair_requests(id, poll_hash, verify_code, client_label, platform, source_ip, scopes, persistent, status, created_at, expires_at) "
                "VALUES (?,?,?,?,?,?,?,?,'pending',?,?)",
                (req_id, digest(poll_secret), verify_code, clean_label, clean_plat, ip_key, level, want_persistent, now, expires_at),
            )
        return {
            "request_id": req_id,
            "poll_secret": poll_secret,
            "verify_code": verify_code,
            "expires_at": expires_at,
        }

    def list_pair_requests(self) -> list[dict]:
        now = time()
        with self.transaction() as db:
            self._prune_pair_requests(db, now)
            rows = db.execute(
                "SELECT id, verify_code, client_label, platform, source_ip, scopes, persistent, created_at, expires_at "
                "FROM pair_requests WHERE status='pending' AND expires_at>? ORDER BY created_at ASC",
                (now,),
            ).fetchall()
        return [
            {
                "id": r["id"],
                "verify_code": r["verify_code"],
                "client_label": r["client_label"],
                "platform": r["platform"],
                "source_ip": r["source_ip"],
                "scopes": scopes(r["scopes"]),
                "persistent": bool(r["persistent"]),
                "created_at": float(r["created_at"]),
                "expires_at": float(r["expires_at"]),
            }
            for r in rows
        ]

    def decide_pair_request(self, request_id: str, body: PairRequestDecision) -> dict:
        now = time()
        with self.transaction() as db:
            self._prune_pair_requests(db, now)
            row = db.execute(
                "SELECT id, client_label, scopes, persistent, status, expires_at FROM pair_requests WHERE id=?",
                (request_id,),
            ).fetchone()
            if row is None:
                raise HTTPException(404, "连接请求不存在或已过期")
            if row["status"] != "pending" or float(row["expires_at"]) <= now:
                raise HTTPException(409, "连接请求已处理或已过期")
            if body.action == "deny":
                db.execute("UPDATE pair_requests SET status='denied', issued_token=NULL WHERE id=?", (request_id,))
                return {"id": request_id, "status": "denied"}

            ra = db.execute("SELECT allow_persistent FROM remote_access WHERE id=1").fetchone()
            allow_persistent = bool(ra["allow_persistent"]) if ra else True
            requested = body.scopes or scopes(row["scopes"])
            level = "operate" if "operate" in requested else "read"
            want_persistent = row["persistent"] if body.persistent is None else (1 if body.persistent else 0)
            is_persistent = bool(want_persistent and allow_persistent)
            token, session_id = secrets.token_urlsafe(32), str(uuid.uuid4())
            session_expires = None if is_persistent else (now + ACCESS_CODE_TEMP_TTL)
            db.execute(
                "INSERT INTO sessions(id, hash, label, level, created, used, expires) VALUES (?,?,?,?,?,?,?)",
                (session_id, digest(token), row["client_label"], level, now, now, session_expires),
            )
            # 批准后保留 45 秒供请求端单次领取；领取即刻清空 issued_token
            claim_deadline = max(float(row["expires_at"]), now + 45.0)
            db.execute(
                "UPDATE pair_requests SET status='approved', issued_session_id=?, issued_token=?, issued_scopes=?, issued_expires=?, expires_at=? WHERE id=?",
                (session_id, token, level, session_expires, claim_deadline, request_id),
            )
        return {
            "id": request_id,
            "status": "approved",
            "session_id": session_id,
            "scopes": scopes(level),
            "temporary": session_expires is not None,
        }

    def poll_pair_request(self, request_id: str, poll_secret: str) -> dict:
        now = time()
        with self.transaction() as db:
            self._prune_pair_requests(db, now)
            row = db.execute(
                "SELECT id, poll_hash, status, issued_session_id, issued_token, issued_scopes, issued_expires, expires_at "
                "FROM pair_requests WHERE id=?",
                (request_id,),
            ).fetchone()
            if row is None or not hmac.compare_digest(digest(poll_secret), row["poll_hash"]):
                raise unauthorized()
            st = row["status"]
            if st == "pending":
                return {"status": "pending", "expires_at": float(row["expires_at"])}
            if st == "denied":
                return {"status": "denied"}
            if st == "approved" and row["issued_token"]:
                token = row["issued_token"]
                session_id = row["issued_session_id"]
                level = row["issued_scopes"] or "operate"
                exp = row["issued_expires"]
                db.execute("UPDATE pair_requests SET status='claimed', issued_token=NULL WHERE id=?", (request_id,))
                return {
                    "status": "approved",
                    "session_id": session_id,
                    "token": token,
                    "scopes": scopes(level),
                    "temporary": exp is not None,
                    "expires_at": float(exp) if exp is not None else None,
                }
            return {"status": "expired"}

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
    )


def tunnel_forbidden(path):
    path = path.rstrip("/")
    return (any(path == prefix or path.startswith(prefix + "/")
                for prefix in ("/api/peers", "/api/account", "/api/fleet", "/api/tunnel", "/api/ssh-tunnels", "/api/env/discover"))
            or path.startswith("/api/auth/pair") or path == OAUTH_CALLBACK
            or re.fullmatch(r"/api/channels/[^/]+/webhook", path) is not None)


def operate_only(path):
    """读取也要 operate 权限的接口：助理对话、本机设备码、待批连接请求与多设备 Wiki 同步账本仅限可操作端访问。直连、隧道、宿主代理三条路径同一判断。"""
    path = path.rstrip("/")
    return (
        path == "/api/assistant"
        or path.startswith("/api/assistant/")
        or path == "/api/env/access-code"
        or path == "/api/env/pair-requests"
        or path.startswith("/api/env/pair-requests/")
        or path == "/api/wiki/sync"
        or path.startswith("/api/wiki/sync/")
    )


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
    if (method, path) in {("GET", "/api/env/info"), ("POST", "/api/auth/pair"), ("POST", "/api/auth/pair-requests")}:
        return
    if method == "POST" and re.fullmatch(r"/api/auth/pair-requests/[^/]+/poll", path):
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
        else ["pairing", "scoped_sessions", "sse_ticket", "sse_resume", "workspace_v1", "client_schema_v1", "contact_expect_v1", "wiki_write_v1", "wiki_sync_v1", "wiki_tables_v1", "update_v1", "status_auto_reply_v1", "agent_versions_v1", "boss_feed_v1", "assistant_v1"]
    )
    return {"device_id": state.access.device_id, "name": state.access.name, "public_key": state.access.public_key,
            "platform": detect_platform(),
            "version": request.app.version, "capabilities": caps,
            "epoch": state.store.epoch, "access": "open" if open_loopback(request) else "token-required",
            "lan_pairing": not remote_only, "workspace_name": ws_name}


class Network(BaseModel):
    lan: bool | None = None
    direct_urls: list[str] | None = None
    tailscale_serve: bool | None = None


_CGNAT_NET = ipaddress.ip_network("100.64.0.0/10")
_LINK_LOCAL_NET = ipaddress.ip_network("169.254.0.0/16")
_VIRTUAL_IFACE_RE = re.compile(
    r"^(docker|br-|veth|virbr|vmnet|vboxnet|vEthernet|podman|cni|flannel|cali|lxcbr|lxdbr|bridge[1-9]\d\d)",
    re.IGNORECASE,
)


def is_tailscale_ipv4(addr: str) -> bool:
    try:
        ip = ipaddress.ip_address(addr)
        return isinstance(ip, ipaddress.IPv4Address) and ip in _CGNAT_NET
    except ValueError:
        return False


def is_private_lan_ipv4(addr: str) -> bool:
    try:
        ip = ipaddress.ip_address(addr)
        return (
            isinstance(ip, ipaddress.IPv4Address)
            and ip.is_private
            and not ip.is_loopback
            and ip not in _LINK_LOCAL_NET
            and ip not in _CGNAT_NET
        )
    except ValueError:
        return False


def normalize_direct_url(raw: str) -> str:
    text = str(raw or "").strip()
    if not text or len(text) > 512 or any(ch.isspace() for ch in text):
        raise ValueError("直连地址格式无效")
    if "://" not in text:
        text = "https://" + text
    parts = urlsplit(text)
    if parts.scheme not in {"http", "https"} or not parts.hostname:
        raise ValueError("直连地址必须使用 http:// 或 https://")
    if parts.username or parts.password or parts.query or parts.fragment:
        raise ValueError("直连地址不能包含账号密码、查询参数或锚点")
    host = parts.hostname.lower().strip("[]")
    if host in {"localhost", "0.0.0.0", "::"} or host.endswith(".localhost"):
        raise ValueError("直连地址不能使用本机回环地址")
    try:
        ip = ipaddress.ip_address(host)
        if ip.is_loopback or ip.is_unspecified:
            raise ValueError("直连地址不能使用本机回环地址")
    except ValueError as exc:
        if str(exc).startswith("直连地址"):
            raise
    try:
        port = parts.port
    except ValueError as exc:
        raise ValueError("直连地址端口无效") from exc
    netloc = f"[{host}]" if ":" in host else host
    if port is not None and not ((parts.scheme == "http" and port == 80) or (parts.scheme == "https" and port == 443)):
        netloc = f"{netloc}:{port}"
    path = parts.path.rstrip("/")
    return f"{parts.scheme}://{netloc}{path}"


def _host_ipv4_addresses() -> list[str]:
    """发现本机非回环 IPv4 地址（尽量过滤容器/虚拟网卡；纯标准库兜底）。"""
    found: list[str] = []

    def add(addr: str) -> None:
        try:
            ip = ipaddress.ip_address(addr)
        except ValueError:
            return
        if isinstance(ip, ipaddress.IPv4Address) and not ip.is_loopback and ip not in _LINK_LOCAL_NET:
            s = str(ip)
            if s not in found:
                found.append(s)

    try:
        with closing(socket.socket(socket.AF_INET, socket.SOCK_DGRAM)) as s:
            s.connect(("10.255.255.255", 1))
            add(s.getsockname()[0])
    except OSError:
        pass

    # Linux 优先使用 `ip -o -4 addr show up` 过滤 docker/veth 等虚拟接口，失败则回退到 gethostbyname_ex
    if platform.system() == "Linux" and shutil.which("ip"):
        try:
            res = subprocess.run(
                ["ip", "-o", "-4", "addr", "show", "up"],
                capture_output=True,
                text=True,
                timeout=1.5,
                check=False,
            )
            if res.returncode == 0:
                for line in res.stdout.splitlines():
                    parts = line.split()
                    if len(parts) >= 4:
                        iface = parts[1].rstrip(":")
                        if iface == "lo" or _VIRTUAL_IFACE_RE.match(iface):
                            continue
                        add(parts[3].split("/", 1)[0])
        except (OSError, subprocess.SubprocessError):
            pass

    try:
        for addr in socket.gethostbyname_ex(socket.gethostname())[2]:
            add(addr)
    except OSError:
        pass
    return found


def lan_addresses() -> list[str]:
    """本机局域网私有 IPv4 地址（排除回环、链路本地与 Tailscale/CGNAT 地址）。"""
    all_ips = _host_ipv4_addresses()
    private_lan = [a for a in all_ips if is_private_lan_ipv4(a)]
    if private_lan:
        return private_lan
    return [a for a in all_ips if not is_tailscale_ipv4(a)]


def _tailscale_executable() -> str | None:
    return shutil.which("tailscale.exe" if platform.system() == "Windows" else "tailscale")


def _serve_targets_local_port(proxy_value: str, local_port: int) -> bool:
    raw = str(proxy_value or "").strip()
    if not raw:
        return False
    if raw.isdigit():
        return int(raw) == local_port
    if "://" not in raw:
        raw = "http://" + raw
    parts = urlsplit(raw)
    host = (parts.hostname or "").lower().strip("[]")
    port = parts.port or (443 if parts.scheme == "https" else 80)
    return port == local_port and host in {"127.0.0.1", "localhost", "::1", "0.0.0.0", "::"}


def _parse_tailscale_serve_url(raw_json: str, local_port: int, magic_dns: str | None) -> str | None:
    try:
        data = json.loads(raw_json or "null")
    except ValueError:
        return None
    if not isinstance(data, dict):
        return None
    web = data.get("Web")
    if not isinstance(web, dict):
        return None
    for host_port, site in web.items():
        if not isinstance(site, dict):
            continue
        handlers = site.get("Handlers")
        if not isinstance(handlers, dict):
            continue
        root = handlers.get("/")
        if not isinstance(root, dict):
            continue
        proxy = root.get("Proxy")
        if not isinstance(proxy, str) or not _serve_targets_local_port(proxy, local_port):
            continue
        host, sep, port_str = str(host_port).rpartition(":")
        host = (host if sep else (magic_dns or "")).rstrip(".")
        if not host:
            continue
        if sep and port_str.isdigit() and int(port_str) != 443:
            return f"https://{host}:{int(port_str)}"
        return f"https://{host}"
    return None


def detect_tailscale(local_port: int = 8787) -> dict:
    """检测本机 Tailscale 状态、Tailnet IPv4、MagicDNS 与 Tailscale Serve HTTPS 映射。"""
    empty = {
        "installed": False,
        "running": False,
        "magic_dns": None,
        "ips": [],
        "https_enabled": False,
        "serve_active": False,
        "serve_url": None,
    }
    exe = _tailscale_executable()
    if not exe:
        return empty
    info = {**empty, "installed": True}
    try:
        res = subprocess.run([exe, "status", "--json"], capture_output=True, text=True, timeout=2.0, check=False)
        if res.returncode == 0 and res.stdout.strip():
            parsed = json.loads(res.stdout)
            if isinstance(parsed, dict):
                info["running"] = parsed.get("BackendState") == "Running"
                self_node = parsed.get("Self") if isinstance(parsed.get("Self"), dict) else {}
                dns = str(self_node.get("DNSName") or "").strip().rstrip(".")
                info["magic_dns"] = dns or None
                raw_ips = self_node.get("TailscaleIPs")
                if isinstance(raw_ips, list):
                    info["ips"] = [str(ip) for ip in raw_ips if isinstance(ip, str) and is_tailscale_ipv4(ip)]
                cap_map = self_node.get("CapMap")
                if isinstance(cap_map, dict):
                    info["https_enabled"] = "https" in cap_map
    except (OSError, subprocess.SubprocessError, ValueError):
        return info

    if info["running"]:
        try:
            serve_res = subprocess.run(
                [exe, "serve", "status", "--json"], capture_output=True, text=True, timeout=2.0, check=False
            )
            if serve_res.returncode == 0 and serve_res.stdout.strip():
                serve_url = _parse_tailscale_serve_url(serve_res.stdout, local_port, info["magic_dns"])
                if serve_url:
                    info["serve_active"] = True
                    info["serve_url"] = serve_url
        except (OSError, subprocess.SubprocessError):
            pass
    return info


def set_tailscale_serve(enabled: bool, local_port: int, serve_port: int = 443) -> dict:
    exe = _tailscale_executable()
    if not exe:
        raise HTTPException(400, "未检测到 Tailscale，请先在本机安装并登录 Tailscale")
    ts = detect_tailscale(local_port)
    if enabled:
        if not ts["running"]:
            raise HTTPException(400, "Tailscale 未运行或未登录，请先启动 Tailscale")
        if not ts["magic_dns"]:
            raise HTTPException(400, "未获取到 Tailscale MagicDNS 域名，请在 Tailscale 控制台开启 MagicDNS")
        args = [exe, "serve", "--bg", f"--https={serve_port}", f"http://127.0.0.1:{local_port}"]
    else:
        args = [exe, "serve", f"--https={serve_port}", "--set-path=/", "off"]
    try:
        res = subprocess.run(args, capture_output=True, text=True, timeout=10.0, check=False)
    except (OSError, subprocess.SubprocessError) as exc:
        raise HTTPException(500, f"执行 Tailscale Serve 失败：{exc}") from exc
    if res.returncode != 0:
        err = (res.stderr or res.stdout or "").strip()
        if not enabled and "handler does not exist" in err.lower():
            return detect_tailscale(local_port)
        if any(tok in err.lower() for tok in ("permission denied", "access denied", "must be root", "operator")):
            raise HTTPException(403, "当前用户无权配置 Tailscale Serve，请运行 sudo tailscale set --operator=$USER")
        if "https" in err.lower() and "enable" in err.lower():
            raise HTTPException(400, "请在 Tailscale 后台开启 HTTPS Certificates 后再试")
        raise HTTPException(400, f"Tailscale Serve 配置失败：{err or '未知错误'}")
    return detect_tailscale(local_port)


def read_network_config(path: Path) -> dict:
    data = {}
    if path.exists():
        try:
            loaded = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                data = loaded
        except (OSError, ValueError):
            data = {}
    raw_direct = data.get("direct_urls") if isinstance(data.get("direct_urls"), list) else []
    direct_urls: list[str] = []
    for item in raw_direct:
        if isinstance(item, str):
            try:
                norm = normalize_direct_url(item)
                if norm not in direct_urls:
                    direct_urls.append(norm)
            except ValueError:
                continue
    return {
        "lan": bool(data.get("lan", False)),
        "direct_urls": direct_urls,
        "tailscale_serve": bool(data.get("tailscale_serve", False)),
    }


def _env_direct_urls() -> list[str]:
    raw = ",".join(
        v for v in (os.environ.get("PCA_DIRECT_URLS", ""), os.environ.get("PCA_PUBLIC_URL", "")) if v.strip()
    )
    out: list[str] = []
    for part in raw.split(","):
        part = part.strip()
        if not part:
            continue
        try:
            norm = normalize_direct_url(part)
            if norm not in out:
                out.append(norm)
        except ValueError:
            continue
    return out


def build_network_state(directory: Path, port: int, *, listening: bool) -> dict:
    cfg = read_network_config(directory / "network.json")
    lan_ips = lan_addresses()
    ts = detect_tailscale(port)
    direct_urls = list(cfg["direct_urls"])
    for env_url in _env_direct_urls():
        if env_url not in direct_urls:
            direct_urls.append(env_url)

    endpoints: list[dict] = []
    seen_urls: set[str] = set()

    def add_ep(kind: str, url: str, label: str) -> None:
        if url in seen_urls:
            return
        seen_urls.add(url)
        endpoints.append({"kind": kind, "url": url, "label": label, "https": url.startswith("https://")})

    if listening:
        for ip in lan_ips:
            add_ep("lan", f"http://{ip}:{port}", "局域网")
    if ts["serve_active"] and ts["serve_url"]:
        add_ep("tailscale", ts["serve_url"], "Tailscale HTTPS")
    if listening:
        ts_ips = list(ts["ips"])
        for ip in _host_ipv4_addresses():
            if is_tailscale_ipv4(ip) and ip not in ts_ips:
                ts_ips.append(ip)
        for ip in ts_ips:
            add_ep("tailscale", f"http://{ip}:{port}", "Tailscale")
    for u in direct_urls:
        add_ep("direct", u, "公网直连" if u.startswith("https://") else "直连地址")

    addresses = [f"http://{a}:{port}" for a in lan_ips]
    for ep in endpoints:
        if ep["url"] not in addresses:
            addresses.append(ep["url"])

    return {
        "lan": cfg["lan"],
        "listening": listening,
        "port": port,
        "addresses": addresses,
        "direct_urls": cfg["direct_urls"],
        "tailscale": ts,
        "endpoints": endpoints,
        "route_hints": [{"kind": ep["kind"], "url": ep["url"]} for ep in endpoints],
    }


def network_path(request: Request) -> Path:
    return request.app.state.pca.access.path.parent / "network.json"


@router.get("/api/env/network")
def network(request: Request):
    """局域网、Tailscale 与自定义直连地址状态。"""
    port = request.url.port or int(os.environ.get("PORT", "8787"))
    host = os.environ.get("PCA_BIND_HOST", "127.0.0.1")
    listening = host not in {"127.0.0.1", "::1", "localhost", ""}
    state = build_network_state(request.app.state.pca.access.path.parent, port, listening=listening)
    return {
        "lan": state["lan"],
        "listening": state["listening"],
        "port": state["port"],
        "addresses": state["addresses"],
        "direct_urls": state["direct_urls"],
        "tailscale": state["tailscale"],
        "endpoints": state["endpoints"],
    }


@router.put("/api/env/network")
def set_network(body: Network, request: Request):
    path = network_path(request)
    cfg = read_network_config(path)
    if body.lan is not None:
        cfg["lan"] = body.lan
    if body.direct_urls is not None:
        normalized: list[str] = []
        for raw in body.direct_urls:
            try:
                u = normalize_direct_url(raw)
            except ValueError as exc:
                raise HTTPException(400, str(exc)) from exc
            if u not in normalized:
                normalized.append(u)
        if len(normalized) > 8:
            raise HTTPException(400, "最多配置 8 个直连地址")
        cfg["direct_urls"] = normalized
    if body.tailscale_serve is not None:
        port = request.url.port or int(os.environ.get("PORT", "8787"))
        set_tailscale_serve(body.tailscale_serve, port)
        cfg["tailscale_serve"] = body.tailscale_serve
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(cfg, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp, path)
    connector = getattr(request.app.state.pca, "connector", None)
    if connector is not None and hasattr(connector, "schedule_register"):
        connector.schedule_register()
    return network(request)


@router.post("/api/auth/pairings")
def create_pairing(request: Request, body: Pairing | None = None):
    return request.app.state.pca.access.create_pairing(body or Pairing())


@router.post("/api/auth/pair")
def exchange(body: Exchange, request: Request):
    source_key = request.client.host if request.client else ""
    res = request.app.state.pca.access.exchange(body, source_key=source_key)
    connector = getattr(request.app.state.pca, "connector", None)
    if connector is not None:
        connector.schedule_lan_guest_sync()
    return res


def _publish_pair_request_event(request: Request, action: str, request_id: str) -> None:
    store = getattr(request.app.state.pca, "store", None)
    if store is not None and hasattr(store, "publish"):
        try:
            store.publish({"type": "pair_request", "action": action, "request_id": request_id})
        except Exception:
            pass


@router.post("/api/auth/pair-requests")
def create_pair_request(body: PairRequestCreate, request: Request):
    """附近设备发起免密连接请求：宿主机界面立即弹窗供一键批准。"""
    state = request.app.state.pca
    if getattr(state, "remote_only", False):
        raise HTTPException(400, "遥控端不接受新设备连接")
    source_ip = request.client.host if request.client else ""
    res = state.access.create_pair_request(body, source_ip=source_ip)
    _publish_pair_request_event(request, "created", res["request_id"])
    return res


@router.post("/api/auth/pair-requests/{request_id}/poll")
def poll_pair_request(request_id: str, body: PairRequestPoll, request: Request):
    """请求端凭单次 poll_secret 轮询审批结果，批准后仅可领取一次会话令牌。"""
    return request.app.state.pca.access.poll_pair_request(request_id, body.poll_secret)


@router.get("/api/env/pair-requests")
def list_pair_requests(request: Request, response: Response):
    """宿主机可操作端读取当前待审批的附近设备连接请求。"""
    state = request.app.state.pca
    if getattr(state, "remote_only", False):
        return {"requests": []}
    response.headers["Cache-Control"] = "no-store"
    return {"requests": state.access.list_pair_requests()}


@router.post("/api/env/pair-requests/{request_id}/decision")
def decide_pair_request(request_id: str, body: PairRequestDecision, request: Request):
    """宿主机一键批准或拒绝附近设备连接请求，并实时推送消除所有窗口弹窗。"""
    state = request.app.state.pca
    res = state.access.decide_pair_request(request_id, body)
    _publish_pair_request_event(request, "resolved", request_id)
    if body.action == "approve":
        connector = getattr(state, "connector", None)
        if connector is not None:
            connector.schedule_lan_guest_sync()
    return res


@router.get("/api/env/access-code")
def get_access_code(request: Request, response: Response):
    """读取本机 9 位设备码与 6 位动态访问密码（供 UU 远程风格连接使用）。"""
    state = request.app.state.pca
    if getattr(state, "remote_only", False):
        raise HTTPException(400, "遥控端不提供本机设备码连接")
    response.headers["Cache-Control"] = "no-store"
    info = state.access.access_code_info()
    port = request.url.port or int(os.environ.get("PORT", "8787"))
    host = os.environ.get("PCA_BIND_HOST", "127.0.0.1")
    listening = host not in {"127.0.0.1", "::1", "localhost", ""}
    net = build_network_state(state.access.path.parent, port, listening=listening)
    return {
        "enabled": info["enabled"],
        "device_code": info["device_code"],
        "password": info["password"],
        "scopes": info["scopes"],
        "allow_persistent": info["allow_persistent"],
        "session_ttl": info["session_ttl"],
        "updated_at": info["updated_at"],
        "device_id": state.access.device_id,
        "name": state.access.name,
        "endpoints": net["endpoints"],
        "listening": net["listening"],
    }


@router.post("/api/env/access-code")
def update_access_code(body: AccessCodeUpdate, request: Request, response: Response):
    """开关设备码连接、一键刷新临时访问密码或调整默认权限策略，并异步同步哈希到云端目录。"""
    state = request.app.state.pca
    if getattr(state, "remote_only", False):
        raise HTTPException(400, "遥控端不提供本机设备码连接")
    state.access.update_access_code(body)
    if body.enabled is False:
        _publish_pair_request_event(request, "resolved", "*")
    connector = getattr(state, "connector", None)
    if connector is not None and hasattr(connector, "schedule_access_code_sync"):
        connector.schedule_access_code_sync()
    return get_access_code(request, response)


# ---------------------------------------------------------------- 局域网与 Tailscale 自动发现

DISCOVERY_PORT = int(os.environ.get("PCA_DISCOVERY_PORT", "41787"))
DISCOVERY_MCAST = "239.255.73.87"


class LanDiscoveryResponder:
    """零依赖局域网 UDP 发现应答器：监听同网段广播/组播探测，只回传本机可达地址与设备码（绝不回传密码）。"""

    def __init__(self, state, *, port: int = 8787, discovery_port: int = DISCOVERY_PORT):
        self._state = state
        self._port = port
        self._discovery_port = discovery_port
        self._stop = threading.Event()
        self._sock: socket.socket | None = None
        self._thread: threading.Thread | None = None

    def start(self) -> bool:
        if os.environ.get("PCA_DISABLE_LAN_DISCOVERY") == "1":
            return False
        try:
            sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            if hasattr(socket, "SO_REUSEPORT"):
                try:
                    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEPORT, 1)
                except OSError:
                    pass
            sock.bind(("", self._discovery_port))
            try:
                mreq = struct.pack("4s4s", socket.inet_aton(DISCOVERY_MCAST), socket.inet_aton("0.0.0.0"))
                sock.setsockopt(socket.IPPROTO_IP, socket.IP_ADD_MEMBERSHIP, mreq)
            except OSError:
                pass
            sock.settimeout(0.5)
        except OSError:
            return False
        self._sock = sock
        self._thread = threading.Thread(target=self._loop, name="pca-lan-discovery", daemon=True)
        self._thread.start()
        return True

    def stop(self) -> None:
        self._stop.set()
        sock, self._sock = self._sock, None
        if sock is not None:
            try:
                sock.close()
            except OSError:
                pass
        thread, self._thread = self._thread, None
        if thread is not None and thread.is_alive():
            thread.join(timeout=1.0)

    def _build_reply(self, nonce: str) -> bytes | None:
        access = getattr(self._state, "access", None)
        if access is None or getattr(self._state, "remote_only", False):
            return None
        host = os.environ.get("PCA_BIND_HOST", "127.0.0.1")
        listening = host not in {"127.0.0.1", "::1", "localhost", ""}
        net = build_network_state(access.path.parent, self._port, listening=listening)
        urls = [ep["url"] for ep in net["endpoints"] if ep["kind"] in {"lan", "tailscale", "direct"}]
        ra = access.access_code_info()
        payload = {
            "t": "pca-discover-res",
            "nonce": nonce[:64],
            "device_id": access.device_id,
            "name": access.name,
            "platform": detect_platform(),
            "port": self._port,
            "listening": listening,
            "urls": urls[:6],
            "device_code": ra["device_code"] if ra["enabled"] else None,
            "access_code_enabled": bool(ra["enabled"]),
        }
        return json.dumps(payload, ensure_ascii=False).encode("utf-8")

    def _loop(self) -> None:
        while not self._stop.is_set() and self._sock is not None:
            try:
                data, addr = self._sock.recvfrom(1024)
            except socket.timeout:
                continue
            except OSError:
                break
            try:
                msg = json.loads(data.decode("utf-8", errors="ignore"))
                if not isinstance(msg, dict) or msg.get("t") != "pca-discover-req":
                    continue
                nonce = str(msg.get("nonce") or "").strip()
                if not nonce:
                    continue
                reply = self._build_reply(nonce)
                if reply and self._sock is not None:
                    self._sock.sendto(reply, addr)
            except (ValueError, OSError):
                continue


def discover_lan_peers(
    self_device_id: str,
    *,
    timeout_s: float = 0.65,
    discovery_port: int = DISCOVERY_PORT,
) -> list[dict]:
    """向本机局域网发送一次 UDP 组播 + 广播探测，收集同网段 ServiceAgent 设备。"""
    if os.environ.get("PCA_DISABLE_LAN_DISCOVERY") == "1":
        return []
    nonce = secrets.token_hex(8)
    probe = json.dumps({"t": "pca-discover-req", "nonce": nonce}).encode("utf-8")
    found: dict[str, dict] = {}
    sock: socket.socket | None = None
    try:
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
        try:
            sock.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_TTL, 1)
        except OSError:
            pass
        sock.bind(("", 0))
        sock.settimeout(0.12)
        started = monotonic()
        for target in ((DISCOVERY_MCAST, discovery_port), ("255.255.255.255", discovery_port)):
            try:
                sock.sendto(probe, target)
            except OSError:
                pass
        deadline = started + max(0.15, timeout_s)
        while monotonic() < deadline:
            try:
                data, addr = sock.recvfrom(4096)
            except socket.timeout:
                continue
            except OSError:
                break
            latency_ms = max(1, int((monotonic() - started) * 1000))
            try:
                msg = json.loads(data.decode("utf-8", errors="ignore"))
            except ValueError:
                continue
            if not isinstance(msg, dict) or msg.get("t") != "pca-discover-res" or msg.get("nonce") != nonce:
                continue
            dev_id = str(msg.get("device_id") or "").strip()
            if not dev_id or dev_id == self_device_id:
                continue
            sender_ip = addr[0]
            port = int(msg.get("port") or 8787)
            raw_urls = [str(u).strip() for u in (msg.get("urls") or []) if isinstance(u, str) and u.strip()]
            listening = bool(msg.get("listening", False))
            chosen_url = ""
            if listening and sender_ip and not ipaddress.ip_address(sender_ip).is_loopback:
                chosen_url = f"http://{sender_ip}:{port}"
            if not chosen_url:
                for u in raw_urls:
                    if u.startswith(("http://", "https://")):
                        chosen_url = u
                        break
            if not chosen_url:
                continue
            routes = [{"kind": "lan", "url": chosen_url}]
            for u in raw_urls:
                if u != chosen_url and u.startswith(("http://", "https://")):
                    kind = "tailscale" if ".ts.net" in u else "lan"
                    routes.append({"kind": kind, "url": u})
            found[dev_id] = {
                "device_id": dev_id,
                "name": sanitize_device_name(msg.get("name")) or sender_ip,
                "platform": str(msg.get("platform") or "unknown"),
                "kind": "lan",
                "url": chosen_url,
                "host": urlsplit(chosen_url).netloc or sender_ip,
                "latency_ms": latency_ms,
                "routes": routes,
                "device_code": msg.get("device_code") if msg.get("access_code_enabled") else None,
            }
    except OSError:
        return []
    finally:
        if sock is not None:
            try:
                sock.close()
            except OSError:
                pass
    return list(found.values())


def list_tailscale_peers() -> tuple[bool, list[dict]]:
    """读取本机 `tailscale status --json` 中的在线 Peer 列表（不依赖任何额外服务）。"""
    exe = _tailscale_executable()
    if not exe:
        return False, []
    try:
        res = subprocess.run([exe, "status", "--json"], capture_output=True, text=True, timeout=2.0, check=False)
        if res.returncode != 0 or not res.stdout.strip():
            return False, []
        parsed = json.loads(res.stdout)
        if not isinstance(parsed, dict) or parsed.get("BackendState") != "Running":
            return False, []
    except (OSError, subprocess.SubprocessError, ValueError):
        return False, []

    raw_peers = parsed.get("Peer")
    if not isinstance(raw_peers, dict):
        return True, []
    peers: list[dict] = []
    for node in raw_peers.values():
        if not isinstance(node, dict) or not node.get("Online"):
            continue
        dns = str(node.get("DNSName") or "").strip().rstrip(".")
        raw_ips = node.get("TailscaleIPs")
        ips = [str(ip) for ip in raw_ips if isinstance(ip, str) and is_tailscale_ipv4(ip)] if isinstance(raw_ips, list) else []
        if not dns and not ips:
            continue
        peers.append({
            "dns_name": dns or None,
            "ips": ips,
            "host_name": sanitize_device_name(node.get("HostName") or (dns.split(".")[0] if dns else "")),
            "os": str(node.get("OS") or "").lower(),
        })
        if len(peers) >= 32:
            break
    return True, peers


async def discover_tailscale_peers(
    self_device_id: str,
    *,
    default_port: int = 8787,
    timeout_s: float = 0.85,
) -> tuple[bool, list[dict]]:
    """并发轻探测本机 Tailnet 中在线 Peer 是否运行着 ServiceAgent。"""
    running, raw_peers = await run_in_threadpool(list_tailscale_peers)
    if not running or not raw_peers:
        return running, []

    sem = asyncio.Semaphore(12)

    async def probe_one(client: httpx.AsyncClient, peer: dict) -> dict | None:
        candidates: list[str] = []
        if peer.get("dns_name"):
            candidates.append(f"https://{peer['dns_name']}")
        if peer.get("ips"):
            candidates.append(f"http://{peer['ips'][0]}:{default_port}")
        async with sem:
            for base in candidates:
                t0 = monotonic()
                try:
                    resp = await client.get(f"{base}/api/env/info")
                    if resp.status_code != 200:
                        continue
                    data = resp.json()
                except Exception:
                    continue
                if not isinstance(data, dict):
                    continue
                dev_id = str(data.get("device_id") or "").strip()
                caps = data.get("capabilities") or []
                if not dev_id or dev_id == self_device_id or "remote_only" in caps or not data.get("lan_pairing", True):
                    continue
                latency_ms = max(1, int((monotonic() - t0) * 1000))
                return {
                    "device_id": dev_id,
                    "name": sanitize_device_name(data.get("name")) or peer.get("host_name") or base,
                    "platform": str(data.get("platform") or peer.get("os") or "unknown"),
                    "kind": "tailscale",
                    "url": base,
                    "host": urlsplit(base).netloc or peer.get("dns_name") or (peer.get("ips") or [""])[0],
                    "latency_ms": latency_ms,
                    "routes": [{"kind": "tailscale", "url": base}],
                    "device_code": None,
                }
        return None

    async with httpx.AsyncClient(timeout=timeout_s, follow_redirects=False) as client:
        results = await asyncio.gather(*(probe_one(client, p) for p in raw_peers), return_exceptions=True)

    discovered: list[dict] = []
    seen: set[str] = set()
    for item in results:
        if isinstance(item, dict) and item["device_id"] not in seen:
            seen.add(item["device_id"])
            discovered.append(item)
    return True, discovered


@router.get("/api/env/discover")
async def discover_nearby(request: Request, response: Response):
    """自动发现同局域网与同 Tailscale 网络内正在运行的 ServiceAgent（仅限本机回环调用）。"""
    if not direct_loopback(request):
        raise HTTPException(403, "仅允许本机触发附近设备扫描")
    response.headers["Cache-Control"] = "no-store"
    state = request.app.state.pca
    self_id = state.access.device_id
    default_port = request.url.port or int(os.environ.get("PORT", "8787"))

    lan_task = run_in_threadpool(discover_lan_peers, self_id)
    ts_task = discover_tailscale_peers(self_id, default_port=default_port)
    lan_peers, (ts_running, ts_peers) = await asyncio.gather(lan_task, ts_task)

    merged: dict[str, dict] = {}
    for p in lan_peers:
        merged[p["device_id"]] = p
    for p in ts_peers:
        existing = merged.get(p["device_id"])
        if existing is None:
            merged[p["device_id"]] = p
        else:
            seen_urls = {r["url"] for r in existing.get("routes", [])}
            for r in p.get("routes", []):
                if r["url"] not in seen_urls:
                    existing.setdefault("routes", []).append(r)
                    seen_urls.add(r["url"])

    peers = sorted(merged.values(), key=lambda x: (0 if x["kind"] == "lan" else 1, x.get("latency_ms", 9999), x["name"]))
    return {
        "peers": peers,
        "tailscale_running": ts_running,
        "lan_scanned": True,
    }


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
