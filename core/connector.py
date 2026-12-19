"""Fleet account connector and authenticated in-process HTTP transport."""

import argparse
import asyncio
import copy
import hashlib
import hmac
import json
import logging
import os
import platform
import random
import re
import secrets
import shlex
import shutil
import socket
import sqlite3
import subprocess
import tempfile
import time
import uuid
from contextlib import closing, suppress
from functools import partial
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from urllib.parse import parse_qsl, quote, unquote, urlencode, urlsplit

import anyio
import httpx
import websockets
from fastapi import APIRouter, HTTPException, Request, WebSocket
from starlette.responses import HTMLResponse, JSONResponse, StreamingResponse
from starlette.websockets import WebSocketDisconnect

from . import p3_types as p
from .access import (
    DeviceAccess,
    Pairing,
    build_network_state,
    detect_platform,
    direct_loopback,
    is_raw_fingerprint,
    lan_addresses,
    normalize_direct_url,
    sanitize_device_name,
    set_tailscale_serve,
    tunnel_forbidden,
)
from .fleet import (
    FleetStore,
    build_enroll_qr,
    compute_vps_join_mac,
    verify_pin6_response,
    verify_enroll_code,
    verify_enroll_qr,
)
from .mux import MuxConnection
from .securechannel import InitiatorHandshake, ResponderHandshake

router = APIRouter()
DEFAULT_CP = "https://serviceagent.bbfss.net"
LEGACY_DEFAULT_CP = "https://careeragent.bbfss.net"
REQUESTS = "/api/cp/fleet/requests"
LOG = "/api/cp/fleet/log"
METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]
STRIP = set(
    "connection keep-alive proxy-authenticate proxy-authorization te trailer transfer-encoding upgrade host forwarded authorization cookie proxy-connection x-pca-local".split()
)


def headers(pairs):
    result = []
    strip = STRIP.copy()
    for k, v in pairs:
        if k.lower() == "connection":
            strip.update(s.strip().lower() for s in v.split(","))
    for k, v in pairs:
        k = k.lower()
        if not re.fullmatch(r"[!#$%&'*+.^_`|~0-9a-z-]+", k) or re.search(r"[\x00-\x08\x0a-\x1f\x7f]", v):
            raise ValueError("Invalid HTTP header")
        if k not in strip and not k.startswith("x-forwarded-"):
            result.append((k.encode("ascii"), v.encode("latin1")))
    return result


async def dispatch(app, ctx, stream, meta):
    try:
        raw = meta["path"]
        path = unquote(raw, errors="strict")
        query = meta.get("query", "").encode("ascii")
        method = meta["method"]
        if (
            method not in METHODS
            or not raw.startswith("/api/")
            or not path.startswith("/api/")
            or re.search(r"[\\?#%\x00-\x1f\x7f]", path)
            or "//" in path
            or set(path.split("/")) & {".", ".."}
            or re.search(rb"[\x00-\x1f\x7f]", query)
        ):
            raise ValueError("Invalid request target")
        if tunnel_forbidden(path):
            await stream.frame(p.MUX_HEADERS, b'{"status":403,"headers":[]}')
            await stream.frame(p.MUX_END)
            return
        scope = dict(
            type="http",
            asgi={"version": "3.0", "spec_version": "2.3"},
            http_version="1.1",
            method=method,
            scheme="http",
            path=path,
            raw_path=raw.encode(),
            root_path="",
            query_string=query,
            headers=headers(meta["headers"]),
            client=None,
            server=("tunnel", 80),
            extensions={"pca.remote": ctx},
        )
    except (ValueError, TypeError, AttributeError, KeyError):
        await stream.frame(p.MUX_HEADERS, b'{"status":400,"headers":[]}')
        await stream.frame(p.MUX_END)
        return

    async def receive():
        try:
            data = await stream.read()
        except ConnectionError:
            return {"type": "http.disconnect"}
        return {"type": "http.request", "body": data or b"", "more_body": data is not None}

    async def send(msg):
        if msg["type"] == "http.response.start":
            pairs = [[k.decode("latin1"), v.decode("latin1")] for k, v in msg["headers"]]
            await stream.frame(p.MUX_HEADERS, p.jcs_bytes(dict(status=msg["status"], headers=pairs)))
        elif msg["type"] == "http.response.body":
            await stream.write(msg.get("body", b""))
            if msg.get("more_body"):
                await stream.writable()
            else:
                await stream.frame(p.MUX_END)

    await app(scope, receive, send)


class ManagedFleet(FleetStore):
    on_remove = None

    def verify_and_append(self, entries):
        entries = list(entries)
        result = super().verify_and_append(entries)
        for e in entries:
            if e["op"] == "remove" and self.on_remove:
                self.on_remove(e["subject"]["public_key"])
        return result

    def members(self):
        with closing(sqlite3.connect(self.path)) as db:
            db.row_factory = sqlite3.Row
            return [
                dict(
                    public_key=r["pub"],
                    device_id=r["device_id"],
                    scopes=json.loads(r["scopes"]),
                    targets=json.loads(r["targets"]),
                    kind=r["kind"],
                    label=r["label"],
                    platform=r["platform"],
                )
                for r in db.execute("SELECT * FROM fleet_members")
            ]


def fingerprint(pub):
    return p.endpoint_fp_hex(p.b64d(pub))


class Link:
    def __init__(
        self,
        channel,
        transmit,
        dispatch_request=None,
        shutdown=None,
        on_error=None,
        *,
        route_kind: str = "connect",
        route_url: str = "",
    ):
        self.channel, self.shutdown, self.on_error = channel, shutdown, on_error
        self.route_kind = route_kind
        self.route_url = route_url

        async def send(raw):
            try:
                wire = channel.encrypt(raw)
            except ValueError as exc:
                self._fail_async()
                raise ConnectionError(str(exc)) from exc
            try:
                await transmit(wire)
            except Exception as exc:
                self._fail_async()
                raise ConnectionError(str(exc)) from exc

        self.mux = MuxConnection(send, dispatch_request)

    def _fail_async(self):
        self.channel.close()
        if self.on_error:
            cb, self.on_error = self.on_error, None
            cb(self)

    async def close(self):
        self.on_error = None
        self.channel.close()
        await self.mux.close()
        if self.shutdown:
            shutdown, self.shutdown = self.shutdown, None
            with suppress(Exception):
                await shutdown()


_SSH_TARGET_RE = re.compile(r"^[A-Za-z0-9._@:\-\[\]]+$")


def _pick_free_loopback_port() -> int:
    with closing(socket.socket(socket.AF_INET, socket.SOCK_STREAM)) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def validate_ssh_tunnel_params(
    *,
    target: str,
    remote_port: int = 8787,
    local_port: int = 0,
    ssh_port: int = 22,
    identity_file: str | None = None,
) -> dict:
    clean_target = str(target or "").strip()
    if (
        not clean_target
        or len(clean_target) > 255
        or clean_target.startswith("-")
        or not _SSH_TARGET_RE.fullmatch(clean_target)
    ):
        raise ValueError("SSH 目标格式无效（示例：user@host）")
    if type(remote_port) is not int or not (1 <= remote_port <= 65535):
        raise ValueError("远端端口无效（1-65535）")
    if type(ssh_port) is not int or not (1 <= ssh_port <= 65535):
        raise ValueError("SSH 端口无效（1-65535）")
    if type(local_port) is not int or not (local_port == 0 or 1024 <= local_port <= 65535):
        raise ValueError("本地转发端口无效（0 为自动分配，或 1024-65535）")
    clean_id: str | None = None
    if identity_file is not None and str(identity_file).strip():
        raw_id = str(identity_file).strip()
        if raw_id.startswith("-") or any(ch in raw_id for ch in ("\x00", "\n", "\r")):
            raise ValueError("SSH 私钥路径无效")
        p_id = Path(os.path.expanduser(raw_id)).resolve()
        if not p_id.is_file():
            raise ValueError("指定的 SSH 私钥文件不存在")
        clean_id = str(p_id)
    return {
        "target": clean_target,
        "remote_port": remote_port,
        "local_port": local_port,
        "ssh_port": ssh_port,
        "identity_file": clean_id,
    }


def build_ssh_forward_argv(
    *,
    ssh_bin: str,
    target: str,
    local_port: int,
    remote_port: int = 8787,
    ssh_port: int = 22,
    identity_file: str | None = None,
) -> list[str]:
    argv = [
        ssh_bin,
        "-N",
        "-T",
        "-o",
        "BatchMode=yes",
        "-o",
        "ExitOnForwardFailure=yes",
        "-o",
        "ConnectTimeout=10",
        "-o",
        "ServerAliveInterval=15",
        "-o",
        "ServerAliveCountMax=3",
        "-L",
        f"127.0.0.1:{local_port}:127.0.0.1:{remote_port}",
    ]
    if ssh_port != 22:
        argv.extend(["-p", str(ssh_port)])
    if identity_file:
        argv.extend(["-i", identity_file])
    argv.extend(["--", target])
    return argv


class SshTunnelManager:
    """本机托管的 SSH 本地端口转发（-N -L 127.0.0.1:<local>:127.0.0.1:<remote>），仅允许本机回环管理。"""

    def __init__(self, state_path: Path):
        self.state_path = state_path
        self._tunnels: dict[str, dict] = {}
        self._procs: dict[str, asyncio.subprocess.Process] = {}
        self._lock = asyncio.Lock()

    def list(self) -> list[dict]:
        out: list[dict] = []
        for tid, meta in list(self._tunnels.items()):
            proc = self._procs.get(tid)
            running = proc is not None and proc.returncode is None
            out.append(
                {
                    "id": tid,
                    "target": meta["target"],
                    "ssh_port": meta["ssh_port"],
                    "remote_port": meta["remote_port"],
                    "local_port": meta["local_port"],
                    "local_url": f"http://127.0.0.1:{meta['local_port']}",
                    "label": meta.get("label") or f"SSH {meta['target']}",
                    "device_id": meta.get("device_id"),
                    "device_name": meta.get("device_name"),
                    "status": "running" if running else "stopped",
                    "error": meta.get("error"),
                }
            )
        return out

    async def start(
        self,
        *,
        target: str,
        remote_port: int = 8787,
        local_port: int = 0,
        ssh_port: int = 22,
        identity_file: str | None = None,
        label: str | None = None,
        http_client: httpx.AsyncClient | None = None,
    ) -> dict:
        ssh_bin = shutil.which("ssh.exe" if platform.system() == "Windows" else "ssh")
        if not ssh_bin:
            raise HTTPException(400, "本机未找到 ssh 命令，请先安装 OpenSSH 客户端")
        try:
            params = validate_ssh_tunnel_params(
                target=target,
                remote_port=remote_port,
                local_port=local_port,
                ssh_port=ssh_port,
                identity_file=identity_file,
            )
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc

        async with self._lock:
            # 复用已运行的同目标隧道
            for tid, meta in self._tunnels.items():
                proc = self._procs.get(tid)
                if (
                    proc is not None
                    and proc.returncode is None
                    and meta["target"] == params["target"]
                    and meta["remote_port"] == params["remote_port"]
                    and meta["ssh_port"] == params["ssh_port"]
                ):
                    return next(item for item in self.list() if item["id"] == tid)

            chosen_port = params["local_port"] or _pick_free_loopback_port()
            argv = build_ssh_forward_argv(
                ssh_bin=ssh_bin,
                target=params["target"],
                local_port=chosen_port,
                remote_port=params["remote_port"],
                ssh_port=params["ssh_port"],
                identity_file=params["identity_file"],
            )
            try:
                proc = await asyncio.create_subprocess_exec(
                    *argv,
                    stdin=asyncio.subprocess.DEVNULL,
                    stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.PIPE,
                )
            except OSError as exc:
                raise HTTPException(500, f"启动 SSH 隧道失败：{exc}") from exc

            deadline = time.monotonic() + 10.0
            ready = False
            while time.monotonic() < deadline:
                if proc.returncode is not None:
                    break
                try:
                    _, writer = await asyncio.wait_for(asyncio.open_connection("127.0.0.1", chosen_port), timeout=0.5)
                    writer.close()
                    with suppress(Exception):
                        await writer.wait_closed()
                    ready = True
                    break
                except OSError:
                    await asyncio.sleep(0.15)

            if not ready:
                err_text = ""
                if proc.returncode is None:
                    proc.terminate()
                    with suppress(Exception):
                        await asyncio.wait_for(proc.wait(), timeout=2.0)
                if proc.stderr is not None:
                    with suppress(Exception):
                        raw_err = await asyncio.wait_for(proc.stderr.read(4096), timeout=1.0)
                        err_text = raw_err.decode("utf-8", errors="replace").strip()
                raise HTTPException(
                    502,
                    f"SSH 隧道建立失败：{err_text or '连接超时（请确认已配置免密登录或 ControlMaster）'}",
                )

            local_url = f"http://127.0.0.1:{chosen_port}"
            dev_id = None
            dev_name = None
            if http_client is not None:
                with suppress(Exception):
                    probe = await http_client.get(local_url + "/api/env/info", timeout=2.5)
                    if probe.status_code == 200:
                        info = probe.json()
                        if isinstance(info, dict) and info.get("device_id"):
                            dev_id = str(info["device_id"])
                            dev_name = sanitize_device_name(info.get("name")) or None

            tid = str(uuid.uuid4())[:12]
            self._procs[tid] = proc
            self._tunnels[tid] = {
                "target": params["target"],
                "ssh_port": params["ssh_port"],
                "remote_port": params["remote_port"],
                "local_port": chosen_port,
                "label": sanitize_device_name(label) or dev_name or f"SSH {params['target']}",
                "device_id": dev_id,
                "device_name": dev_name,
                "error": None,
            }
            return next(item for item in self.list() if item["id"] == tid)

    async def stop(self, tunnel_id: str) -> bool:
        async with self._lock:
            meta = self._tunnels.pop(tunnel_id, None)
            proc = self._procs.pop(tunnel_id, None)
        if proc is not None and proc.returncode is None:
            proc.terminate()
            try:
                await asyncio.wait_for(proc.wait(), timeout=2.0)
            except asyncio.TimeoutError:
                proc.kill()
                with suppress(Exception):
                    await proc.wait()
        return meta is not None

    async def stop_all(self) -> None:
        for tid in list(self._tunnels.keys()):
            await self.stop(tid)


class Connector:
    ROOM_PACE_BURST = 180.0
    ROOM_PACE_RATE = 100.0
    DIRECT_UPGRADE_INTERVAL = 60.0

    def __init__(self, app, state):
        self.app, self.state = app, state
        self.remote_only = bool(getattr(state, "remote_only", False))
        self.access, self.fleet = state.access, state.fleet
        self.fleet.on_remove = self.removed
        self.loop = asyncio.get_running_loop()
        self.path = self.access.path.parent / "cloud.json"
        self.cloud = json.loads(self.path.read_text()) if self.path.exists() else {}
        env_cp = os.getenv("PCA_CONTROL_PLANE_URL", DEFAULT_CP).rstrip("/")
        if env_cp == LEGACY_DEFAULT_CP:
            env_cp = DEFAULT_CP
        saved_cp = str(self.cloud.get("control_plane_url") or "").rstrip("/")
        if saved_cp == LEGACY_DEFAULT_CP:
            self.cp = DEFAULT_CP
            self.cloud["control_plane_url"] = self.cp
            self.save()
        else:
            self.cp = saved_cp or env_cp
        self.http = httpx.AsyncClient(timeout=httpx.Timeout(15.0, connect=10.0))
        self.room = self.worker = None
        self.links = {}
        self.hints = {}
        self._bad_hints = {}
        self._last_upgrade_at = {}
        self._upgrading = set()
        self.ssh_tunnels = SshTunnelManager(self.access.path.parent / "ssh_tunnels.json")
        self.pending = {}
        self.waiters = {}
        self.locks = {}
        self.presence = {}
        self.presence_synced = False
        self.requests = []
        self.endpoint_names = {}
        self.cached_directory = []
        self.cached_endpoints = []
        self.last_auth_sync = 0.0
        self._last_register_at = 0.0
        self._room_tokens = self.ROOM_PACE_BURST
        self._room_tokens_at = time.monotonic()
        self._room_rate_lock = asyncio.Lock()
        self._periodic_sync_task = None
        self._wiki_syncing: set[str] = set()

        self.oauth = {}
        self.tasks = set()
        self.sync_lock = asyncio.Lock()
        self.refresh_lock = asyncio.Lock()
        self.access.refresh_tunnel_session_labels(self.fleet.member_labels())

    def background(self, coro):
        task = asyncio.create_task(coro)
        self.tasks.add(task)
        task.add_done_callback(self.tasks.discard)
        return task

    def _drop_link(self, link):
        removed = False
        for key in [k for k, active in list(self.links.items()) if active is link]:
            self.links.pop(key, None)
            removed = True
        if removed or not link.mux.closed:
            self.background(link.close())

    def removed(self, pub):
        self.access.revoke_for_key(pub)
        for key, link in list(self.links.items()):
            if key[0] == pub:
                link.channel.close()
                self.links.pop(key)
                self.loop.call_soon_threadsafe(lambda link=link: self.background(link.close()))

    def event(self, name, **fields):
        if self.state.store:
            self.state.store.publish({"type": name, **fields})

    def save(self):
        with tempfile.NamedTemporaryFile(mode="w", dir=self.path.parent, delete=False) as f:
            json.dump(self.cloud, f)
        os.replace(f.name, self.path)

    async def api(self, method, path, body=None):
        token = self.cloud.get("access_token")

        async def call(token):
            return await self.http.request(
                method,
                self.cp + path,
                json=body,
                headers={"Authorization": "Bearer " + token} if token else {},
            )

        res = await call(token)
        if (
            res.status_code == 401
            and token
            and self.cloud.get("refresh_token")
            and path != "/api/auth/refresh"
        ):
            async with self.refresh_lock:
                if self.cloud.get("access_token") == token:
                    tokens = await self.api(
                        "POST", "/api/auth/refresh", {"refresh_token": self.cloud["refresh_token"]}
                    )
                    self.cloud.update({key: tokens[key] for key in ("access_token", "refresh_token")})
                    self.save()
            res = await call(self.cloud.get("access_token"))
        if res.is_error:
            try:
                obj = res.json()
            except ValueError:
                obj = {}
            raise HTTPException(
                res.status_code, obj.get("error") or obj.get("detail") or "Control plane unavailable"
            )
        return res.json() if res.content else {}

    @property
    def subject(self):
        return dict(
            public_key=self.access.public_key,
            kind="device",
            device_id=self.access.device_id,
            label=self.access.name,
            platform=detect_platform(),
        )

    def peer_label(self, pub: str) -> str:
        cached = sanitize_device_name(self.endpoint_names.get(pub))
        if cached and not is_raw_fingerprint(cached):
            return cached
        info = self.fleet.member_info(pub)
        if info:
            label = sanitize_device_name(info.get("label"))
            if label and not is_raw_fingerprint(label):
                return label
            plat = (info.get("platform") or "").lower()
            if plat in ("mac", "darwin"):
                return "Mac 设备"
            if plat == "windows":
                return "Windows 设备"
            if plat == "linux":
                return "Linux 服务端"
            if info.get("kind") == "client":
                return "网页/手机遥控端"
        return "未命名设备"

    def entry(self, op, subject=None, scopes=(), targets="*", *, require_approval=None):
        seq, digest = self.fleet.head()
        if op != "genesis":
            grant = next((m for m in self.fleet.members() if m["public_key"] == self.access.public_key), None)
            if not grant or "operate" not in grant["scopes"] or not set(scopes) <= set(grant["scopes"]):
                raise HTTPException(403, "Insufficient fleet grant")
            if op == "set-policy" and grant["targets"] != "*":
                raise HTTPException(403, "Invalid policy grant")
            if (
                op == "add"
                and grant["targets"] != "*"
                and (targets == "*" or not set(targets) <= set(grant["targets"]))
            ):
                raise HTTPException(403, "Invalid target grant")
        entry = dict(
            v=1,
            account_id=self.cloud["account_id"],
            seq=seq + 1,
            prev_hash=digest,
            op=op,
            subject=subject,
            scopes=scopes,
            targets=targets,
            ts=int(time.time()),
            signer=self.access.public_key,
        )
        if op == "genesis":
            entry["policy"] = {"require_approval": False}
        elif op == "set-policy":
            if type(require_approval) is not bool:
                raise HTTPException(400, "Invalid policy")
            for field in ("subject", "scopes", "targets"):
                del entry[field]
            entry["policy"] = {"require_approval": require_approval}
        entry["sig"] = p.b64e(self.access.sign_protocol(p.DOMAIN_FLEET_SIGN + p.jcs_bytes(entry)))
        return entry

    async def sync(self):
        async with self.sync_lock:
            seq, digest = self.fleet.head()
            data = await self.api("GET", LOG + "?since=" + str(seq))
            batch = [row.get("entry", row) for row in data["entries"]]
            if any(e["account_id"] != self.cloud["account_id"] for e in batch):
                raise ValueError("Wrong fleet account")
            anchor = self.cloud.get("join_anchor")
            if anchor and self.fleet.check_peer_head(anchor["seq"], anchor["hash"]) != "match":
                if seq < anchor["seq"]:
                    pinned = next((e for e in batch if e["seq"] == anchor["seq"]), None)
                    if not pinned or hashlib.sha256(p.jcs_bytes(pinned)).hexdigest() != anchor["hash"]:
                        raise ValueError("Enrollment anchor mismatch")
                elif self.fleet.check_peer_head(anchor["seq"], anchor["hash"]) != "behind":
                    raise ValueError("Enrollment anchor mismatch")
            if batch:
                self.fleet.verify_and_append(batch)
                self.access.refresh_tunnel_session_labels(self.fleet.member_labels())
                self.event("fleet.changed")
            if self.fleet.head() != (data["head_seq"], data["head_hash"]):
                raise ValueError("Fleet head mismatch")
            self.last_auth_sync = time.monotonic()
            if self.cloud.get("revoked") and any(
                m["public_key"] == self.access.public_key for m in self.fleet.members()
            ):
                self.cloud.pop("revoked", None)
                self.save()
                channels = getattr(self.state, "channels", None)
                if channels is not None:
                    await asyncio.to_thread(channels.start, external=True)
                self.event("account.changed")

    def is_revoked(self) -> bool:
        return bool(self.cloud.get("revoked"))

    def schedule_lan_guest_sync(self):
        if not self.cloud.get("access_token") or not self.cloud.get("account_id"):
            return
        try:
            self.loop.call_soon_threadsafe(lambda: self.background(self.sync_lan_guests()))
        except RuntimeError:
            pass

    async def sync_lan_guests(self):
        account_id = self.cloud.get("account_id")
        if not account_id or not self.cloud.get("access_token"):
            return
        if not any(m["public_key"] == self.access.public_key for m in self.fleet.members()):
            return
        guests = self.access.lan_guest_sessions()
        guests_hash = hashlib.sha256(p.jcs_bytes(guests)).hexdigest()
        ts = int(time.time())
        msg = p.DOMAIN_LAN_GUEST_SYNC + p.jcs_bytes(
            dict(account_id=account_id, device_id=self.access.device_id, guests_hash=guests_hash, ts=ts)
        )
        sig = p.b64e(self.access.sign_protocol(msg))
        try:
            res = await self.api(
                "PUT",
                "/api/cp/lan-guests",
                dict(
                    device_id=self.access.device_id,
                    public_key=self.access.public_key,
                    guests=guests,
                    ts=ts,
                    sig=sig,
                ),
            )
        except Exception:
            return
        revoked_any = False
        for sid in res.get("revoked_session_ids") or []:
            if isinstance(sid, str) and self.access.revoke_if_exists(sid):
                revoked_any = True
        if revoked_any:
            self.event("fleet.changed")

    async def check_removal_and_self_stop(self) -> bool:
        """收到 401 / 4003 时凭设备私钥向云端拉取并验签移除证明；仅在密码学验签通过后停止对外渠道与账号连接。"""
        account_id = self.cloud.get("account_id")
        if not account_id:
            return False
        seq, _ = self.fleet.head()
        ts = int(time.time())
        payload = dict(account_id=account_id, public_key=self.access.public_key, since_seq=seq, ts=ts)
        sig = p.b64e(self.access.sign_protocol(p.DOMAIN_REMOVAL_PROOF + p.jcs_bytes(payload)))
        try:
            res = await self.http.post(
                self.cp + "/api/cp/fleet/removal-proof",
                json={**payload, "sig": sig},
            )
            if res.status_code != 200:
                return False
            data = res.json()
        except Exception:
            return False
        if not data or data.get("removed") is not True:
            return False
        batch = [row.get("entry", row) for row in data.get("entries", [])]
        if any(e.get("account_id") != account_id for e in batch):
            return False
        try:
            if batch:
                self.fleet.verify_and_append(batch)
        except Exception:
            return False
        if self.fleet.head() != (data.get("head_seq"), data.get("head_hash")):
            return False
        if any(m["public_key"] == self.access.public_key for m in self.fleet.members()):
            return False
        # 密码学移除证明已核验通过：持久化移除状态、清除云端令牌、关闭全部隧道并停止外部渠道自动回复
        self.cloud["revoked"] = True
        self.cloud.pop("access_token", None)
        self.cloud.pop("refresh_token", None)
        self.save()
        channels = getattr(self.state, "channels", None)
        if channels is not None and hasattr(channels, "stop_external_channels"):
            try:
                await asyncio.to_thread(channels.stop_external_channels)
            except Exception:
                logging.getLogger(__name__).warning("Failed stopping external channels after removal", exc_info=True)
        for key, link in list(self.links.items()):
            self.links.pop(key, None)
            await link.close()
        self.presence.clear()
        self.presence_synced = False
        self.event("account.revoked")
        self.event("account.changed")
        self.event("fleet.changed")
        return True

    async def _ensure_genesis(self):
        """账号尚无信任组时，由已登录的 AI 服务端自动初始化创世条目（409 表示并发已被他端初始化）。"""
        if self.remote_only:
            return
        seq, _ = self.fleet.head()
        if seq != -1:
            return
        try:
            await self.api("POST", LOG, self.entry("genesis", self.subject, ["read", "operate"]))
        except HTTPException as exc:
            if exc.status_code != 409:
                raise
        await self.sync()

    async def login(self, result, *, enroll=True):
        account = result["account"]
        aid = account.get("id") or account["account_id"]
        pinned = self.fleet.metadata().get("account_id")
        if pinned and pinned != aid:
            raise HTTPException(409, "Device bound to another fleet")
        self.cloud.update(
            control_plane_url=self.cp,
            account_id=aid,
            account_json=account,
            display_name=account.get("display_name", ""),
            identities=result.get("identities", []),
            refresh_token=result["refresh_token"],
            access_token=result.get("access_token") or result["session_token"],
        )
        self.save()
        self.event("account.changed")
        await self.register()
        await self.sync()
        await self._ensure_genesis()
        request = {}
        seq, digest = self.fleet.head()
        if enroll and seq >= 0 and not self.fleet.member_scope_for_device(self.access.public_key, self.access.device_id):
            request = await self.api(
                "POST",
                REQUESTS,
                dict(**self.subject, name=self.access.name, head_seq=seq, head_hash=digest, supports_pin6=True),
            )
            request.update(head_seq=seq, head_hash=digest)
        self.start()
        return request

    def schedule_register(self):
        if not self.cloud.get("access_token") or not self.cloud.get("account_id"):
            return
        try:
            self.loop.call_soon_threadsafe(lambda: self.background(self.register()))
        except RuntimeError:
            pass

    def schedule_access_code_sync(self):
        if self.remote_only or not self.cloud.get("access_token") or not self.cloud.get("account_id"):
            return
        try:
            self.loop.call_soon_threadsafe(lambda: self.background(self.sync_access_code()))
        except RuntimeError:
            pass

    async def sync_access_code(self, hints: list[dict] | None = None):
        if self.remote_only or not self.cloud.get("access_token") or not self.cloud.get("account_id"):
            return
        if hints is None:
            host = os.environ.get("PCA_BIND_HOST", "127.0.0.1")
            listening = host not in {"127.0.0.1", "::1", "localhost", ""}
            port = int(os.environ.get("PORT", "8787"))
            hints = build_network_state(self.access.path.parent, port, listening=listening)["route_hints"]
        info = self.access.access_code_info()
        try:
            await self.api(
                "PUT",
                "/api/cp/device-code",
                dict(
                    device_id=self.access.device_id,
                    device_code=info["device_code"],
                    password_hash=info["password_hash"],
                    enabled=bool(info["enabled"]),
                    name=self.access.name,
                    platform=self.subject["platform"],
                    route_hints=hints,
                ),
            )
        except Exception:
            # 云端未升级或离线时不阻塞主注册流程
            pass

    async def register(self):
        ts = int(time.time())
        msg = f"{self.cloud['account_id']}:{self.access.device_id}:{ts}".encode()
        hints = []
        if not self.remote_only:
            host = os.environ.get("PCA_BIND_HOST", "127.0.0.1")
            listening = host not in {"127.0.0.1", "::1", "localhost", ""}
            port = int(os.environ.get("PORT", "8787"))
            hints = build_network_state(self.access.path.parent, port, listening=listening)["route_hints"]
        await self.api(
            "PUT",
            "/api/cp/devices/" + self.access.device_id,
            dict(
                **self.subject,
                name=self.access.name,
                ts=ts,
                capabilities=["remote_only"] if self.remote_only else [],
                route_hints=hints,
                sig=p.b64e(self.access.sign_protocol(p.DOMAIN_REGISTER + msg)),
            ),
        )
        self._last_register_at = time.monotonic()
        if not self.remote_only:
            await self.sync_access_code(hints)

    async def pending_requests(self):
        self.requests = (await self.api("GET", REQUESTS))["requests"]

        def can_auto_join():
            return any(
                m["public_key"] == self.access.public_key and {"read", "operate"} <= set(m["scopes"]) and m["targets"] == "*"
                for m in self.fleet.members()
            )

        if self.requests and can_auto_join() and platform.system() != "Linux":
            await asyncio.sleep(random.uniform(0.4, 0.8))
            await self.sync()
            self.requests = (await self.api("GET", REQUESTS))["requests"]
        challenges = self.cloud.get("pin_challenges", {})
        pending_ids = {row["id"] for row in self.requests}
        for rid in challenges.keys() - pending_ids:
            del challenges[rid]
            self.save()
        for row in self.requests:
            rid = row["id"]
            if (row["head_seq"], row["head_hash"]) != self.fleet.head():
                continue
            ch = challenges.get(rid)
            response = row.get("response_proof")
            try:
                if ch and response:
                    if verify_pin6_response(rid, *challenge_args(self, ch), ch["pin"],
                                            response["pin_tag"], response["sig"], response["attempt"]):
                        await resolve_add(self, ch, ch["scopes"], ch["targets"])
                        del challenges[rid]
                    else:
                        attempt = response["attempt"]
                        reject_sig = p.b64e(
                            self.access.sign_protocol(p.DOMAIN_REJECT_PIN + f"{rid}:{attempt}".encode())
                        )
                        result = await self.api(
                            "POST",
                            f"{REQUESTS}/{quote(rid, safe='')}/reject-pin",
                            {
                                "approver_public_key": self.access.public_key,
                                "approver_sig": reject_sig,
                                "attempt": attempt,
                            },
                        )
                        if result["denied"]:
                            del challenges[rid]
                    self.save()
                    self.event("fleet.changed")
                elif (
                    row.get("auto_eligible") is True
                    and not row.get("join_mac")
                    and not row.get("approver_public_key")
                    and can_auto_join()
                    and all(m["public_key"] != row["public_key"] for m in self.fleet.members())
                ):
                    await resolve_add(self, row, ["read", "operate"], "*")
            except HTTPException as exc:
                if exc.status_code != 409:
                    raise
                await self.sync()
        grants = self.cloud.get("join_grants", {})
        for row in self.requests:
            proof = row.get("join_mac")
            if (
                not proof
                or row["kind"] != "device"
                or (row["head_seq"], row["head_hash"]) != self.fleet.head()
            ):
                continue
            for key, grant in list(grants.items()):
                if grant["expires_at"] <= time.time() or grant["head_hash"] != row["head_hash"]:
                    continue
                mac = compute_vps_join_mac(
                    p.b64d(grant["secret"]), p.b64d(row["public_key"]), row["head_hash"]
                )
                if not hmac.compare_digest(p.b64e(mac), proof):
                    continue
                # Pin the verified key before posting the approval. A subsequent directory fetch cannot substitute it.
                rid = row["id"]
                nonce_b64 = p.b64e(os.urandom(16))
                ch_sig = p.b64e(self.access.sign_protocol(p.DOMAIN_CHALLENGE + f"{rid}:qr:{nonce_b64}".encode()))
                await self.api(
                    "POST",
                    f"{REQUESTS}/{quote(rid, safe='')}/challenge",
                    {
                        "challenge_nonce": nonce_b64,
                        "approver_public_key": self.access.public_key,
                        "approver_sig": ch_sig,
                        "mode": "qr",
                    },
                )
                await resolve_add(self, row, grant["scopes"], grant["targets"])
                grants.pop(key)
                self.save()
                break

    def start(self):
        if self.cloud.get("access_token") and not self.worker:
            self.worker = asyncio.create_task(self.run())

    async def stop(self):
        if self.worker:
            self.worker.cancel()
            await asyncio.gather(self.worker, return_exceptions=True)
            self.worker = None
        await self.ssh_tunnels.stop_all()
        for link in list(self.links.values()):
            await link.close()
        self.links.clear()
        for task in list(self.tasks):
            task.cancel()
        await asyncio.gather(*self.tasks, return_exceptions=True)
        self.presence.clear()
        self.presence_synced = False

    async def close(self):
        await self.stop()
        await self.http.aclose()

    async def _post_connect_sync(self, ws):
        try:
            now = time.monotonic()
            if (now - self._last_register_at) > 300:
                await self.register()
            await self.sync()
            await self.sync_lan_guests()
            await self.pending_requests()
            me = await self.api("GET", "/api/cp/me")
            if isinstance(me, dict) and "identities" in me:
                self.cloud["identities"] = me["identities"]
                self.save()
        except HTTPException as err:
            if err.status_code == 401 and await self.check_removal_and_self_stop():
                with suppress(Exception):
                    await ws.close(4003)
        except Exception as err:
            logging.getLogger(__name__).debug("Post-connect control plane sync skipped (%s)", type(err).__name__)

    async def _periodic_sync(self, ws):
        try:
            await self.sync()
            await self.sync_lan_guests()
        except HTTPException as err:
            if err.status_code == 401 and await self.check_removal_and_self_stop():
                with suppress(Exception):
                    await ws.close(4003)
        except Exception:
            pass

    async def run(self):
        delay = 1
        while True:
            try:
                now = time.monotonic()
                if self._last_register_at == 0.0 or (now - self._last_register_at) > 300:
                    await self.register()
                if self.last_auth_sync == 0.0 or (now - self.last_auth_sync) > 240:
                    await self.sync()
                    await self._ensure_genesis()
                ticket_ts = int(time.time())
                ticket_msg = (
                    f"pca-room-ticket-v1:{self.cloud['account_id']}:device:{self.access.device_id}::{ticket_ts}".encode()
                )
                ticket = await self.api(
                    "POST",
                    "/api/cp/room-ticket",
                    dict(
                        kind="device",
                        device_id=self.access.device_id,
                        public_key=self.access.public_key,
                        endpoint_fp=fingerprint(self.access.public_key),
                        ts=ticket_ts,
                        sig=p.b64e(self.access.sign_protocol(ticket_msg)),
                    ),
                )
                async with websockets.connect(
                    ticket["room_url"] + "?" + urlencode({"ticket": ticket["ticket"]}),
                    ping_interval=25,
                    ping_timeout=30,
                    open_timeout=15,
                ) as ws:
                    self.room = ws
                    self._room_tokens = self.ROOM_PACE_BURST
                    self._room_tokens_at = time.monotonic()
                    delay = 1
                    heartbeat = asyncio.create_task(self.heartbeat(ws))
                    post_sync = asyncio.create_task(self._post_connect_sync(ws))
                    try:
                        async for message in ws:
                            await self.message(message)
                    finally:
                        heartbeat.cancel()
                        post_sync.cancel()
                        await asyncio.gather(heartbeat, post_sync, return_exceptions=True)
                        if getattr(ws, "close_code", None) == 4003:
                            if await self.check_removal_and_self_stop():
                                return
            except HTTPException as err:
                logging.getLogger(__name__).warning("Room connection interrupted (%s %s)", type(err).__name__, err.status_code)
                if err.status_code == 401:
                    if await self.check_removal_and_self_stop():
                        return
            except Exception as err:
                logging.getLogger(__name__).warning("Room connection interrupted (%s: %s)", type(err).__name__, err)
                close_code = getattr(getattr(err, "rcvd", None), "code", None) or getattr(err, "code", None)
                if close_code == 4003:
                    if await self.check_removal_and_self_stop():
                        return
            finally:
                self.room = None
                self.presence.clear()
                self.presence_synced = False
                self.pending.clear()
                for key, link in list(self.links.items()):
                    if isinstance(key[1], str) and key[1].startswith("room"):
                        self.links.pop(key, None)
                        await link.close()
            await asyncio.sleep(random.uniform(delay / 2, delay))
            delay = min(60, delay * 2)

    async def heartbeat(self, ws):
        ticks = 0
        while True:
            await asyncio.sleep(20)
            await ws.send("ping")
            ticks += 1
            if ticks % 3 == 0 and (self._periodic_sync_task is None or self._periodic_sync_task.done()):
                self._periodic_sync_task = self.background(self._periodic_sync(ws))

    def handshake(self, cls, device):
        return cls(self.fleet, self.cloud["account_id"], device, self.access._identity)

    async def finish_handshake(self, hs, method, message):
        # A higher authenticated peer head requires a verified log pull before committing the handshake.
        retry = copy.copy(hs)
        try:
            return hs, getattr(hs, method)(message)
        except ValueError as exc:
            if str(exc) != "Unverified peer fleet head":
                raise
        await self.sync()
        return retry, getattr(retry, method)(message)

    def incoming(self, hs, channel, transmit, shutdown=None):
        if self.remote_only:
            channel.close()
            raise ValueError("Remote-only host does not accept inbound tunnels")
        if (
            self.cloud.get("access_token")
            and self.last_auth_sync > 0
            and (time.monotonic() - self.last_auth_sync) > 300
        ):
            channel.close()
            raise ValueError("Auth sync stale")
        pub = hs.peer_public_key
        sid = self.access.session_for_key(pub, self.peer_label(pub), hs.peer_scope)
        ctx = p.RemoteTunnelContext(
            self.cloud["account_id"],
            fingerprint(pub),
            pub,
            sid,
            hs.peer_scope,
            self.access.device_id,
            self.fleet.head()[0],
        )
        return Link(channel, transmit, partial(dispatch, self.app, ctx), shutdown, on_error=self._drop_link)

    async def _pace_room(self, kind):
        async with self._room_rate_lock:
            now = time.monotonic()
            elapsed = max(0.0, now - self._room_tokens_at)
            self._room_tokens = min(self.ROOM_PACE_BURST, self._room_tokens + elapsed * self.ROOM_PACE_RATE)
            self._room_tokens_at = now
            if kind == p.ROOM_BIN_RECORD and self._room_tokens < 1.0:
                wait = (1.0 - self._room_tokens) / self.ROOM_PACE_RATE
                await asyncio.sleep(wait)
                now = time.monotonic()
                self._room_tokens = min(
                    self.ROOM_PACE_BURST,
                    self._room_tokens + max(0.0, now - self._room_tokens_at) * self.ROOM_PACE_RATE,
                )
                self._room_tokens_at = now
            self._room_tokens = max(0.0, self._room_tokens - 1.0)

    async def envelope(self, fp, kind, payload):
        if not self.room:
            raise ConnectionError("Room offline")
        await self._pace_room(kind)
        room = self.room
        if not room:
            raise ConnectionError("Room offline")
        await room.send(
            bytes([kind]) + bytes.fromhex(fp) + bytes.fromhex(fingerprint(self.access.public_key)) + payload
        )

    async def message(self, raw):
        if isinstance(raw, str):
            if raw == "pong":
                return
            event = json.loads(raw)
            kind = event.get("type") or event.get("t")
            if kind == "presence.snapshot":
                self.presence = {e["fp"]: e for e in event["endpoints"]}
                self.presence_synced = True
                self.event("fleet.changed")
                self._schedule_wiki_sync_for_online_peers()
            elif kind == "presence.update":
                if event["online"]:
                    self.presence[event["fp"]] = event
                    self._schedule_wiki_sync_for_fp(event["fp"])
                else:
                    self.presence.pop(event["fp"], None)
                    for key, link in list(self.links.items()):
                        if isinstance(key[1], str) and (
                            key[1] == "room-in:" + event["fp"]
                            or (key[1] == "room-out" and fingerprint(key[0]) == event["fp"])
                        ):
                            self.links.pop(key)
                            await link.close()
                self.event("fleet.changed")
            elif kind == "fleet.updated":
                try:
                    await self.sync()
                except HTTPException as err:
                    if err.status_code == 401 and await self.check_removal_and_self_stop():
                        if self.room:
                            with suppress(Exception):
                                await self.room.close(4003)
                except Exception as err:
                    logging.getLogger(__name__).warning("Fleet sync on notice failed (%s)", type(err).__name__)
            elif kind == "fleet.endpoint_updated":
                fp = event.get("key_fp")
                name = sanitize_device_name(str(event.get("name") or ""))
                if isinstance(fp, str) and len(fp) == 32 and name:
                    for m in self.fleet.members():
                        if fingerprint(m["public_key"]) == fp:
                            self.endpoint_names[m["public_key"]] = name
                            self.access.refresh_tunnel_session_labels({m["public_key"]: name})
                            break
                self.event("fleet.changed")
            elif kind == "fleet.lan_guest_revoked":
                if event.get("host_device_id") == self.access.device_id:
                    sid = event.get("session_id")
                    if isinstance(sid, str) and self.access.revoke_if_exists(sid):
                        self.event("fleet.changed")
            elif kind == "fleet.enroll_pin_rejected":
                self.event("enroll.pin_rejected", request_id=event["request_id"], attempts_left=event["attempts_left"])
                self.event("account.changed")
            elif kind in {"fleet.enroll_response", "fleet.enroll_request", "fleet.enroll_challenge", "fleet.enroll_resolved"}:
                if event.get("reason") == "TOO_MANY_ATTEMPTS":
                    self.event("enroll.pin_rejected", request_id=event["request_id"], attempts_left=0)
                try:
                    await self.pending_requests()
                except HTTPException as err:
                    if err.status_code == 401 and await self.check_removal_and_self_stop():
                        if self.room:
                            with suppress(Exception):
                                await self.room.close(4003)
                        return
                except Exception as err:
                    logging.getLogger(__name__).warning("Pending requests refresh failed (%s)", type(err).__name__)
                self.event("fleet.changed")
                self.event(kind, request_id=event.get("request_id"))
            return
        if len(raw) < 34 or raw[1:17].hex() != fingerprint(self.access.public_key):
            return
        fp, data = raw[17:33].hex(), raw[33:]
        try:
            await self.room_payload(raw[0], fp, data)
        except Exception as exc:
            self.pending.pop(fp, None)
            only_in = raw[0] == p.ROOM_BIN_RECORD and len(data) >= 2 and data[1] == 0
            only_out = raw[0] == p.ROOM_BIN_RECORD and len(data) >= 2 and data[1] != 0
            for key in list(self.links):
                if isinstance(key[1], str) and (
                    (not only_out and key[1] == "room-in:" + fp)
                    or (not only_in and key[1] == "room-out" and fingerprint(key[0]) == fp)
                ):
                    link = self.links.pop(key, None)
                    if link:
                        await link.close()
            logging.getLogger(__name__).info("Peer tunnel closed (%s: %s)", type(exc).__name__, exc)

    async def room_payload(self, kind, fp, data):
        if kind == p.ROOM_BIN_HANDSHAKE:
            msg = json.loads(data)
            if msg["t"] == "s1":
                future = self.waiters.get(fp)
                if future and not future.done():
                    future.set_result(msg)
            elif msg["t"] == "c1":
                hs = self.handshake(ResponderHandshake, self.access.device_id)
                reply = hs.receive_c1(msg)
                self.pending[fp] = hs
                await self.envelope(fp, 1, p.jcs_bytes(reply))
            elif msg["t"] == "c2":
                hs = self.pending.pop(fp)
                hs, channel = await self.finish_handshake(hs, "receive_c2", msg)
                if hs.peer_kind == "device" and fingerprint(hs.peer_public_key) != fp:
                    channel.close()
                    raise ValueError("Relay identity mismatch")
                key = hs.peer_public_key, "room-in:" + fp
                if key in self.links:
                    await self.links[key].close()
                self.links[key] = self.incoming(hs, channel, partial(self.envelope, fp, 2))
        elif kind == p.ROOM_BIN_RECORD:
            if len(data) < 2:
                raise ValueError("Truncated record frame")
            target = None
            if data[1] == 0:
                want = "room-in:" + fp
                for (_pub, route), link in list(self.links.items()):
                    if route == want:
                        target = link
                        break
            else:
                for (pub, route), link in list(self.links.items()):
                    if route == "room-out" and fingerprint(pub) == fp:
                        target = link
                        break
            if target is not None:
                await target.mux.feed(target.channel.decrypt(data))

    _HINT_RANK = {"lan": 0, "tailscale": 1, "ts": 1, "direct": 2}

    def _normalized_direct_hints(self, hints):
        now = time.monotonic()
        candidates = []
        seen = set()
        for hint in hints:
            raw_kind = hint.get("kind")
            if raw_kind not in self._HINT_RANK:
                continue
            parts = urlsplit(str(hint.get("url") or ""))
            if parts.scheme not in ("http", "https", "ws", "wss") or not parts.netloc:
                continue
            kind = "tailscale" if raw_kind == "ts" else raw_kind
            base_path = parts.path.rstrip("/")
            url = ("wss" if parts.scheme in ("https", "wss") else "ws") + "://" + parts.netloc + base_path + "/api/tunnel"
            if url in seen or (now - self._bad_hints.get(url, 0.0)) < 60.0:
                continue
            seen.add(url)
            candidates.append((self._HINT_RANK[raw_kind], kind, url))
        candidates.sort(key=lambda item: item[0])
        return [(kind, url) for _, kind, url in candidates]

    async def _connect_direct_hints(self, device, pub, hints):
        candidates = self._normalized_direct_hints(hints)
        if not candidates:
            return None

        async def try_one(kind, url):
            sock = None
            try:
                sock = await websockets.connect(url, open_timeout=1.5)
                hs = self.handshake(InitiatorHandshake, device)
                await sock.send(json.dumps(hs.start()))
                _, (c2, channel) = await self.finish_handshake(
                    hs, "receive_s1", json.loads(await asyncio.wait_for(sock.recv(), 2.5))
                )
                await sock.send(json.dumps(c2))
                return kind, url, sock, channel
            except asyncio.CancelledError:
                if sock:
                    with suppress(Exception):
                        await sock.close()
                raise
            except Exception:
                if sock:
                    with suppress(Exception):
                        await sock.close()
                self._bad_hints[url] = time.monotonic()
                raise

        tasks = [asyncio.create_task(try_one(k, u)) for k, u in candidates]
        winner = None
        try:
            for done in asyncio.as_completed(tasks):
                try:
                    winner = await done
                    break
                except Exception:
                    continue
        finally:
            for t in tasks:
                if not t.done():
                    t.cancel()
            results = await asyncio.gather(*tasks, return_exceptions=True)
            for res in results:
                if isinstance(res, tuple) and (winner is None or res[2] is not winner[2]):
                    with suppress(Exception):
                        await res[2].close()
        if winner is None:
            return None
        kind, url, sock, channel = winner
        self._bad_hints.pop(url, None)
        link = Link(
            channel,
            sock.send,
            shutdown=sock.close,
            on_error=self._drop_link,
            route_kind=kind,
            route_url=url,
        )
        prev = self.links.get((pub, "direct-out"))
        self.links[pub, "direct-out"] = link
        if prev is not None and prev is not link:
            self.background(prev.close())
        self.background(self.read_direct(sock, link))
        return link

    def _schedule_direct_upgrade(self, device, pub, hints):
        if pub in self._upgrading:
            return
        now = time.monotonic()
        if (now - self._last_upgrade_at.get(pub, 0.0)) < self.DIRECT_UPGRADE_INTERVAL:
            return
        if not self._normalized_direct_hints(hints):
            return
        self._last_upgrade_at[pub] = now
        self._upgrading.add(pub)

        async def _probe():
            try:
                await self._connect_direct_hints(device, pub, hints)
            except Exception:
                pass
            finally:
                self._upgrading.discard(pub)

        self.background(_probe())

    def active_peer_route(self, pub: str) -> dict | None:
        for route in ("direct-out", "room-out"):
            link = self.links.get((pub, route))
            if link and not link.channel.closed and not link.mux.closed:
                return {"kind": link.route_kind, "url": link.route_url}
        return None

    async def peer(self, device):
        pub = self.fleet.device_public_key(device)
        if not pub or not self.fleet.member_scope_for_device(self.access.public_key, device):
            raise HTTPException(403, "Unknown or unauthorized fleet device")
        async with self.locks.setdefault(pub, asyncio.Lock()):
            fp = fingerprint(pub)
            hints = self.presence.get(fp, {}).get("route_hints") or self.hints.get(pub, [])
            for route in ("direct-out", "room-out"):
                link = self.links.get((pub, route))
                if link:
                    if not link.channel.closed and not link.mux.closed:
                        if route == "room-out" and hints:
                            self._schedule_direct_upgrade(device, pub, hints)
                        return link
                    self.links.pop((pub, route), None)
                    self.background(link.close())
            if hints:
                direct_link = await self._connect_direct_hints(device, pub, hints)
                if direct_link is not None:
                    return direct_link
            if not self.room or (self.presence_synced and fp not in self.presence):
                raise ConnectionError("Peer offline")
            hs = self.handshake(InitiatorHandshake, device)
            future = self.waiters[fp] = asyncio.get_running_loop().create_future()
            try:
                await self.envelope(fp, 1, p.jcs_bytes(hs.start()))
                _, (c2, channel) = await self.finish_handshake(
                    hs, "receive_s1", await asyncio.wait_for(future, 8)
                )
                link = Link(
                    channel,
                    partial(self.envelope, fp, 2),
                    on_error=self._drop_link,
                    route_kind="connect",
                    route_url="room",
                )
                self.links[pub, "room-out"] = link
                await self.envelope(fp, 1, p.jcs_bytes(c2))
                return link
            finally:
                self.waiters.pop(fp, None)

    async def read_direct(self, sock, link):
        try:
            async for data in sock:
                await link.mux.feed(link.channel.decrypt(data))
        except Exception as exc:
            logging.getLogger(__name__).info("Direct tunnel closed (%s: %s)", type(exc).__name__, exc)
        finally:
            await link.close()
            for key in [key for key, active in list(self.links.items()) if active is link]:
                self.links.pop(key, None)

    async def peer_json(
        self,
        device: str,
        method: str,
        path: str,
        payload: dict | None = None,
        *,
        query: str = "",
        timeout: float = 15.0,
    ) -> tuple[int, Any]:
        """通过本机与对端的端到端加密隧道发起内部 JSON API 请求。"""
        raw_body = json.dumps(payload, ensure_ascii=False).encode("utf-8") if payload is not None else b""
        req_headers = [("content-type", "application/json")] if payload is not None else []
        req_meta = {"method": method, "path": path, "query": query, "headers": req_headers}
        link = await self.peer(device)
        try:
            stream = await link.mux.open(req_meta)
        except ConnectionError:
            self._drop_link(link)
            link = await self.peer(device)
            stream = await link.mux.open(req_meta)
        try:
            if raw_body:
                await stream.write(raw_body)
            await stream.frame(p.MUX_END)
            meta = await asyncio.wait_for(stream.headers, timeout)
            if not meta:
                raise ConnectionError("Peer disconnected")
            chunks: list[bytes] = []
            while True:
                chunk = await asyncio.wait_for(stream.read(), timeout)
                if chunk is None:
                    break
                chunks.append(chunk)
            status = int(meta.get("status") or 0)
            body_bytes = b"".join(chunks)
            return status, (json.loads(body_bytes.decode("utf-8")) if body_bytes else None)
        finally:
            await stream.release(cancel=not stream.ended)

    def _wiki_peer_ids(self, *, fp_filter: str | None = None) -> list[str]:
        if self.remote_only or getattr(self.state, "ws", None) is None:
            return []
        peers: list[str] = []
        for m in self.fleet.members():
            did = m.get("device_id")
            pub = m.get("public_key")
            if not did or not pub or did == self.access.device_id or m.get("kind") != "device":
                continue
            fp = fingerprint(pub)
            if fp_filter and fp != fp_filter:
                continue
            if self.fleet.member_scope_for_device(self.access.public_key, did) != "operate":
                continue
            if fp in self.presence or self.hints.get(pub):
                peers.append(did)
        return peers

    def _schedule_wiki_sync_for_online_peers(self) -> None:
        for did in self._wiki_peer_ids():
            self.background(self.sync_wiki_with_peer(did))

    def _schedule_wiki_sync_for_fp(self, fp: str) -> None:
        for did in self._wiki_peer_ids(fp_filter=fp):
            self.background(self.sync_wiki_with_peer(did))

    def schedule_wiki_push(self, op: dict[str, Any]) -> None:
        """从同步路由触发后台异步广播：绝不阻塞本机保存，离线设备等上线后再追平。"""
        if self.remote_only or getattr(self.state, "ws", None) is None:
            return
        loop = getattr(self, "loop", None)
        if loop is None or loop.is_closed():
            return
        try:
            loop.call_soon_threadsafe(lambda: self.background(self.push_wiki_op(op)))
        except RuntimeError:
            pass

    async def push_wiki_op(self, op: dict[str, Any]) -> None:
        peers = self._wiki_peer_ids()
        if not peers:
            return

        async def _send_one(did: str) -> None:
            try:
                await self.peer_json(did, "POST", "/api/wiki/sync/apply", {"ops": [op]})
            except Exception as exc:
                logging.getLogger(__name__).debug("Wiki push to %s skipped (%s)", did, type(exc).__name__)

        await asyncio.gather(*(_send_one(did) for did in peers), return_exceptions=True)

    async def sync_wiki_with_peer(self, device_id: str) -> None:
        """与指定在线对端双向追平 Wiki 操作账本（先拉缺失再推差量，全程幂等）。"""
        if self.remote_only or getattr(self.state, "ws", None) is None or device_id in self._wiki_syncing:
            return
        self._wiki_syncing.add(device_id)
        try:
            from . import wiki_sync

            def _prep_local():
                with self.state.ws.transaction():
                    wiki_sync.bootstrap_local_wiki_ops(self.state)
                return self.state.store.list_wiki_ops(limit=500)

            local_ops = await asyncio.to_thread(_prep_local)
            status, payload = await self.peer_json(device_id, "GET", "/api/wiki/sync/ops")
            if status != 200 or not isinstance(payload, dict):
                return
            remote_ops = payload.get("ops") or []
            if remote_ops:
                await asyncio.to_thread(wiki_sync.apply_remote_ops, self.state, remote_ops)
            remote_ids = {str(o.get("op_id") or "") for o in remote_ops if isinstance(o, dict)}
            missing_on_peer = [o for o in local_ops if o["op_id"] not in remote_ids]
            if missing_on_peer:
                await self.peer_json(device_id, "POST", "/api/wiki/sync/apply", {"ops": missing_on_peer})
        except Exception as exc:
            logging.getLogger(__name__).debug("Wiki catch-up sync with %s skipped (%s)", device_id, type(exc).__name__)
        finally:
            self._wiki_syncing.discard(device_id)


@router.websocket("/api/tunnel")
async def direct(ws: WebSocket):
    c = ws.app.state.pca.connector
    await ws.accept()
    link = key = None
    try:
        hs = c.handshake(ResponderHandshake, c.access.device_id)
        await ws.send_json(hs.receive_c1(await asyncio.wait_for(ws.receive_json(), 8)))
        hs, channel = await c.finish_handshake(hs, "receive_c2", await asyncio.wait_for(ws.receive_json(), 8))
        link = c.incoming(hs, channel, ws.send_bytes, ws.close)
        key = hs.peer_public_key, ws
        c.links[key] = link
        while True:
            await link.mux.feed(channel.decrypt(await ws.receive_bytes()))
    except (TimeoutError, WebSocketDisconnect, RuntimeError, ValueError, KeyError):
        pass
    finally:
        if link:
            c.links.pop(key, None)
            link.shutdown = None
            await link.close()
        with suppress(RuntimeError, WebSocketDisconnect):
            await ws.close()


@router.api_route("/api/peers/{device}/{path:path}", methods=METHODS, include_in_schema=False)
async def proxy(request: Request, device: str, path: str):
    c = request.app.state.pca.connector
    guest_sid = getattr(request.state, "session_id", None)
    guest_level = getattr(request.state, "level", "operate")
    sub_path = "/" + path.lstrip("/")
    if guest_sid:
        # 临时局域网访客通过宿主代理时，票据、媒体凭证和会话权限由宿主本地签发与裁定（取访客权限与宿主对目标设备权限的交集）
        if request.method == "POST" and sub_path == "/api/auth/ticket":
            return c.access.issue_ticket(guest_sid)
        if request.method == "POST" and sub_path == "/api/auth/media":
            return c.access.issue_media(guest_sid)
        if request.method == "GET" and sub_path == "/api/auth/session":
            peer_scope = c.fleet.member_scope_for_device(c.access.public_key, device)
            if not peer_scope:
                raise HTTPException(403, "Unknown or unauthorized fleet device")
            eff = ["read", "operate"] if guest_level == "operate" and peer_scope == "operate" else ["read"]
            return {"session_id": guest_sid, "scopes": eff}
    raw_query = request.scope["query_string"].decode()
    if raw_query:
        # 始终剥离本机 local_token 防止外泄给远端节点；临时局域网访客额外剥离宿主本地 ticket / media 参数
        drop = {"local_token", "ticket", "media"} if guest_sid else {"local_token"}
        raw_query = urlencode([(k, v) for k, v in parse_qsl(raw_query, keep_blank_values=True) if k not in drop])
    try:
        outbound = [(k.decode("ascii"), v.decode("latin1")) for k, v in headers(request.headers.items())]
        req_meta = dict(
            method=request.method,
            path="/" + quote(path, safe="/"),
            query=raw_query,
            headers=outbound,
        )
        link = await c.peer(device)
        try:
            stream = await link.mux.open(req_meta)
        except ConnectionError:
            c._drop_link(link)
            link = await c.peer(device)
            stream = await link.mux.open(req_meta)
    except (ConnectionError, TimeoutError):
        raise HTTPException(503, "Peer unavailable")

    async def upload():
        source = request.stream().__aiter__()
        try:
            while True:
                await stream.writable()
                try:
                    chunk = await anext(source)
                except StopAsyncIteration:
                    break
                await stream.write(chunk)
            await stream.frame(p.MUX_END)
        except Exception:
            if not stream.closed:
                await stream.release(cancel=True)

    task = asyncio.create_task(upload())

    async def disconnected_before_headers():
        await asyncio.shield(task)
        while not stream.headers.done():
            if (await request.receive())["type"] == "http.disconnect":
                await stream.release(cancel=True)
                return

    monitor = asyncio.create_task(disconnected_before_headers())

    async def finish():
        with anyio.CancelScope(shield=True):
            monitor.cancel()
            task.cancel()
            await asyncio.gather(monitor, task, return_exceptions=True)
            await stream.release(cancel=not stream.ended)

    try:
        meta = await stream.headers
        monitor.cancel()
        await asyncio.gather(monitor, return_exceptions=True)
        if not meta:
            if request.method not in ("GET", "HEAD", "OPTIONS"):
                await finish()
                return JSONResponse(
                    {"detail": "连接中断，结果待确认", "code": "UNCONFIRMED_MUTATION"},
                    status_code=502,
                    headers={"X-PCA-Unconfirmed-Mutation": "1"},
                )
            raise HTTPException(502, "Peer disconnected")
    except BaseException:
        await finish()
        raise

    async def body():
        try:
            while (chunk := await stream.read()) is not None:
                if guest_sid and not c.access.touch_session(guest_sid):
                    break
                yield chunk
        finally:
            await finish()

    response = StreamingResponse(body(), status_code=meta["status"])
    response.raw_headers = [
        (k, v) for k, v in headers(meta["headers"]) if k not in {b"set-cookie", b"x-pca-route-kind"}
    ] + [(b"x-pca-route-kind", link.route_kind.encode("ascii"))]
    return response


def connector(req):
    return req.app.state.pca.connector


def status(c):
    return dict(
        logged_in=bool(c.cloud.get("access_token")),
        revoked=bool(c.cloud.get("revoked")),
        account=c.cloud.get("account_json"),
        account_id=c.cloud.get("account_id"),
        identities=c.cloud.get("identities", []),
        control_plane_url=c.cp,
        room_connected=c.room is not None,
        pending_requests=c.requests,
        fleet_head=dict(zip(("seq", "hash"), c.fleet.head())),
        members=c.fleet.members(),
        require_approval=False,
    )


@router.get("/api/account/status")
async def account_status(request: Request):
    return status(connector(request))


@router.get("/api/account/providers")
async def providers(request: Request):
    return await connector(request).api("GET", "/api/cp/providers")


@router.post("/api/account/email/send")
async def email_send(request: Request, body: dict):
    c = connector(request)
    result = await c.api("POST", "/api/auth/email/send", {**body, "client_kind": "desktop"})
    if result.get("direct_login"):
        pending = await c.login(result)
        return {**status(c), **pending, "direct_login": True}
    return result


@router.post("/api/account/email/verify")
async def email_verify(request: Request, body: dict):
    c = connector(request)
    result = await c.api("POST", "/api/auth/email/verify", {**body, "client_kind": "desktop"})
    pending = await c.login(result)
    return {**status(c), **pending}


@router.post("/api/account/push/start")
async def push_login_start(request: Request, body: dict):
    c = connector(request)
    return await c.api(
        "POST",
        "/api/auth/push/start",
        {
            "email": body.get("email"),
            "public_key": c.access.public_key,
            "kind": "device",
            "device_id": c.access.device_id,
            "name": c.access.name,
            "platform": detect_platform(),
        },
    )


@router.post("/api/account/push/status")
async def push_login_status(request: Request, body: dict):
    c = connector(request)
    return await c.api(
        "POST",
        "/api/auth/push/status",
        {"request_id": body.get("request_id"), "poll_token": body.get("poll_token")},
    )


@router.post("/api/account/push/cancel")
async def push_login_cancel(request: Request, body: dict):
    c = connector(request)
    return await c.api(
        "POST",
        "/api/auth/push/cancel",
        {"request_id": body.get("request_id"), "poll_token": body.get("poll_token")},
    )


@router.post("/api/account/push/respond")
async def push_login_respond(request: Request, body: dict):
    c = connector(request)
    pin = body.get("pin")
    if not isinstance(pin, str) or not re.fullmatch(r"[0-9]{6}", pin):
        raise HTTPException(400, "Invalid PIN")
    rid = str(body.get("request_id") or "")
    poll_token = str(body.get("poll_token") or "")
    st = await c.api("POST", "/api/auth/push/status", {"request_id": rid, "poll_token": poll_token})
    nonce = st.get("challenge_nonce")
    approver = st.get("approver_public_key")
    if not nonce or not approver or st.get("challenge_mode") != "pin6":
        raise HTTPException(409, "No trusted enrollment challenge")
    nonce_raw = p.b64d(nonce)
    attempt = int(st.get("verify_attempts", 0)) + 1
    tag = p.compute_pin6_tag(
        rid,
        p.b64d(c.access.public_key),
        p.b64d(approver),
        int(st["head_seq"]),
        str(st["head_hash"]),
        nonce_raw,
        pin,
    )
    sig_msg = p.pin6_sig_message(rid, nonce_raw, attempt, tag)
    return await c.api(
        "POST",
        "/api/auth/push/respond",
        {
            "request_id": rid,
            "poll_token": poll_token,
            "pin_tag": p.b64e(tag),
            "attempt": attempt,
            "sig": p.b64e(c.access.sign_protocol(sig_msg)),
        },
    )


@router.post("/api/account/push/claim")
async def push_login_claim(request: Request, body: dict):
    c = connector(request)
    rid = str(body.get("request_id") or "")
    poll_token = str(body.get("poll_token") or "")
    sig = p.b64e(c.access.sign_protocol(b"pca-push-claim-v1:" + rid.encode()))
    result = await c.api(
        "POST",
        "/api/auth/push/claim",
        {"request_id": rid, "poll_token": poll_token, "sig": sig},
    )
    pending = await c.login(result)
    return {**status(c), **pending}


@router.post("/api/account/oauth/start")
async def oauth_start(request: Request, body: dict):
    c = connector(request)
    provider = body.get("provider")
    if provider not in {"wechat", "qq", "google"}:
        raise HTTPException(400, "Unknown provider")
    intent = body.get("intent") or "login"
    if intent not in {"login", "link"}:
        raise HTTPException(400, "Invalid intent")
    verifier, state = secrets.token_urlsafe(48), secrets.token_urlsafe(32)
    redirect = f"http://127.0.0.1:{request.scope['server'][1] or 80}/api/account/callback"
    challenge = p.b64u_encode(hashlib.sha256(verifier.encode()).digest())
    c.oauth = {state: (verifier, redirect, time.monotonic() + 600)}
    if intent == "link":
        return await c.api(
            "POST",
            f"/api/auth/oauth/{provider}/link-start",
            dict(app_redirect_uri=redirect, app_state=state, app_code_challenge=challenge),
        )
    query = urlencode(
        dict(
            intent=intent,
            app_redirect_uri=redirect,
            app_state=state,
            app_code_challenge=challenge,
        )
    )
    return {"authorize_url": f"{c.cp}/api/auth/oauth/{provider}/start?{query}"}


@router.get("/api/account/callback")
async def callback(request: Request, state: str, code: str):
    c = connector(request)
    tx = c.oauth.pop(state, None)
    if not tx or tx[2] < time.monotonic():
        raise HTTPException(400, "Invalid OAuth state")
    await c.login(
        await c.api(
            "POST",
            "/api/auth/app/exchange",
            dict(code=code, code_verifier=tx[0], redirect_uri=tx[1], client_label=c.access.name),
        )
    )
    return HTMLResponse("登录成功，可关闭此标签页并返回应用", headers={"Cache-Control": "no-store"})


@router.post("/api/account/device/approve")
async def device_approve(request: Request, body: dict):
    return await connector(request).api("POST", "/api/auth/device/approve", {"decision": "approve", **body})


@router.post("/api/account/logout")
async def logout(request: Request):
    c = connector(request)
    await c.api("POST", "/api/auth/logout", {})
    await c.stop()
    c.cloud.clear()
    c.path.unlink(missing_ok=True)
    c.oauth.clear()
    c.hints.clear()
    c.requests.clear()
    c.event("account.changed")
    return status(c)


@router.delete("/api/account/identities/{identity}")
async def unlink(request: Request, identity: str):
    c = connector(request)
    result = await c.api("DELETE", "/api/auth/identities/" + quote(identity, safe=""))
    c.cloud["identities"] = (await c.api("GET", "/api/cp/me"))["identities"]
    c.save()
    c.event("account.changed")
    return result


@router.patch("/api/account/profile")
async def update_profile(request: Request):
    c = connector(request)
    body = await request.json()
    payload: dict[str, Any] = {}
    if "display_name" in body:
        payload["display_name"] = body["display_name"]
    if "avatar" in body:
        payload["avatar"] = body["avatar"]
    if "push_login_enabled" in body:
        payload["push_login_enabled"] = body["push_login_enabled"]
    result = await c.api("PATCH", "/api/cp/me", payload)
    if isinstance(result, dict) and isinstance(result.get("account"), dict):
        c.cloud["account"] = result["account"]
        c.save()
        c.event("account.changed")
    return result


@router.get("/api/fleet/directory")
async def directory(request: Request):
    c = connector(request)
    try:
        rows = (await c.api("GET", "/api/cp/devices"))["devices"]
    except Exception:
        if not c.cached_directory:
            raise
        rows = [dict(r) for r in c.cached_directory]
    for row in rows:
        c.hints[row["public_key"]] = row.get("route_hints", [])
        if row.get("name"):
            c.endpoint_names[row["public_key"]] = row["name"]
        fp = fingerprint(row["public_key"])
        presence = c.presence.get(fp)
        online = bool(presence is not None) if (c.room and c.presence_synced) else bool(row.get("online"))
        row.update(
            online=online,
            member=c.fleet.device_public_key(row["device_id"]) == row["public_key"],
            active_route=c.active_peer_route(row["public_key"]),
        )
        if presence:
            row["route_hints"] = presence.get("route_hints", row["route_hints"])
    c.cached_directory = [dict(r) for r in rows]
    if c.endpoint_names:
        c.access.refresh_tunnel_session_labels(c.endpoint_names)
    return {"devices": rows}


@router.get("/api/fleet/endpoints")
async def fleet_endpoints(request: Request):
    c = connector(request)
    try:
        data = await c.api("GET", "/api/cp/endpoints")
        rows = data.get("endpoints", [])
        snapshot_ts = data.get("snapshot_ts", int(time.time()))
    except Exception:
        if not c.cached_endpoints:
            raise
        rows = [dict(r) for r in c.cached_endpoints]
        snapshot_ts = int(time.time())
    presence_counts: dict[str, int] = {}
    for entry in c.presence.values():
        kfp = entry.get("key_fp") or entry.get("fp")
        if kfp:
            presence_counts[kfp] = presence_counts.get(kfp, 0) + 1
    for row in rows:
        pub = row.get("public_key")
        name = row.get("name")
        if pub and name:
            c.endpoint_names[pub] = name
        kfp = row.get("key_fp")
        if kfp and presence_counts.get(kfp):
            row["online"] = True
            row["status"] = "online"
            row["connections"] = max(int(row.get("connections") or 0), presence_counts[kfp])
    c.cached_endpoints = [dict(r) for r in rows]
    if c.endpoint_names:
        c.access.refresh_tunnel_session_labels(c.endpoint_names)
    return {"snapshot_ts": snapshot_ts, "endpoints": rows}


@router.post("/api/fleet/lan-guests/{host_device_id}/{session_id}/revoke")
async def revoke_fleet_lan_guest(request: Request, host_device_id: str, session_id: str):
    c = local_connector(request)
    account_id = c.cloud.get("account_id")
    local_revoked = host_device_id == c.access.device_id
    if local_revoked:
        c.access.revoke_if_exists(session_id)
    delivery = "pushed" if local_revoked else "queued"
    if account_id and c.cloud.get("access_token"):
        ts = int(time.time())
        payload = dict(account_id=account_id, host_device_id=host_device_id, session_id=session_id, ts=ts)
        sig = p.b64e(c.access.sign_protocol(p.DOMAIN_LAN_GUEST_REVOKE + p.jcs_bytes(payload)))
        try:
            res = await c.api(
                "POST",
                f"/api/cp/lan-guests/{quote(host_device_id, safe='')}/{quote(session_id, safe='')}/revoke",
                dict(signer=c.access.public_key, ts=ts, sig=sig),
            )
            if not local_revoked and isinstance(res, dict) and res.get("delivery") in {"pushed", "queued"}:
                delivery = res["delivery"]
        except HTTPException as exc:
            if not (local_revoked and exc.status_code == 404):
                raise
    c.event("fleet.changed")
    return {"ok": True, "delivery": delivery}


@router.patch("/api/fleet/endpoints/{fp}/name")
async def rename_fleet_endpoint(request: Request, fp: str, body: dict):
    c = connector(request)
    account_id = c.cloud.get("account_id")
    if not account_id:
        raise HTTPException(401, "Not logged in")
    raw_custom = body.get("custom_name")
    if raw_custom is not None and not isinstance(raw_custom, str):
        raise HTTPException(400, "INVALID_NAME")
    normalized = "" if raw_custom is None or not raw_custom.strip() else sanitize_device_name(raw_custom)
    if raw_custom is not None and raw_custom.strip() and not normalized:
        raise HTTPException(400, "INVALID_NAME")
    base_rev = body.get("base_rev", 0)
    if type(base_rev) is not int or base_rev < 0:
        raise HTTPException(400, "INVALID_FIELD")
    ts = int(time.time())
    payload = dict(account_id=account_id, base_rev=base_rev, custom_name=normalized, fp=fp, ts=ts)
    sig = p.b64e(c.access.sign_protocol(p.DOMAIN_ENDPOINT_RENAME + p.jcs_bytes(payload)))
    res = await c.api(
        "PATCH",
        "/api/cp/endpoints/" + quote(fp, safe="") + "/name",
        dict(custom_name=normalized, base_rev=base_rev, signer=c.access.public_key, ts=ts, sig=sig),
    )
    for m in c.fleet.members():
        if fingerprint(m["public_key"]) == fp and res.get("name"):
            c.endpoint_names[m["public_key"]] = res["name"]
            c.access.refresh_tunnel_session_labels({m["public_key"]: res["name"]})
            break
    c.event("fleet.changed")
    return res


@router.get("/api/fleet/requests")
async def requests(request: Request):
    return await connector(request).api("GET", REQUESTS)


def local_connector(request):
    if not direct_loopback(request):
        raise HTTPException(403, "Local management route")
    return connector(request)


@router.get("/api/ssh-tunnels")
async def list_ssh_tunnels(request: Request):
    c = local_connector(request)
    return {"tunnels": c.ssh_tunnels.list()}


@router.post("/api/ssh-tunnels")
async def create_ssh_tunnel(request: Request, body: dict):
    c = local_connector(request)
    tunnel = await c.ssh_tunnels.start(
        target=body.get("target", ""),
        remote_port=body.get("remote_port", 8787),
        local_port=body.get("local_port", 0),
        ssh_port=body.get("ssh_port", 22),
        identity_file=body.get("identity_file"),
        label=body.get("label"),
        http_client=c.http,
    )
    return tunnel


@router.delete("/api/ssh-tunnels/{tunnel_id}", status_code=204)
async def delete_ssh_tunnel(request: Request, tunnel_id: str):
    c = local_connector(request)
    if not await c.ssh_tunnels.stop(tunnel_id):
        raise HTTPException(404, "SSH 隧道不存在")


@router.post("/api/account/device-code/resolve")
async def resolve_device_code(request: Request, body: dict):
    """通过云端控制面按「9 位设备码 + 6 位访问密码」解析目标设备的路由信息（未登录云账号亦可走本机直发解析）。"""
    c = local_connector(request)
    payload = {
        "device_code": str(body.get("device_code") or ""),
        "password": str(body.get("password") or ""),
    }
    if c.cloud.get("access_token"):
        return await c.api("POST", "/api/cp/device-code/resolve", payload)
    base = (c.cloud.get("control_url") or os.environ.get("PCA_CONTROL_URL") or DEFAULT_CP).rstrip("/")
    try:
        resp = await c.http.post(f"{base}/api/cp/device-code/resolve", json=payload, timeout=10.0)
    except httpx.HTTPError as exc:
        raise HTTPException(502, f"无法连接云端目录服务：{exc}") from exc
    try:
        data = resp.json()
    except ValueError:
        data = {"error": resp.text or "云端目录返回异常"}
    if resp.status_code >= 400:
        detail = data.get("message") or data.get("error") or f"HTTP {resp.status_code}"
        raise HTTPException(resp.status_code, detail)
    return data


async def pending_row(c, rid):
    await c.sync()
    rows = (await c.api("GET", REQUESTS))["requests"]
    row = next((r for r in rows if r["id"] == rid), None)
    if not row or (row["head_seq"], row["head_hash"]) != c.fleet.head():
        raise HTTPException(409, "Enrollment head changed or expired")
    return row


@router.post("/api/fleet/requests/{rid}/pin-challenge")
async def pin_challenge(request: Request, rid: str, body: dict):
    c = local_connector(request)
    row = await pending_row(c, rid)
    prior = c.cloud.get("pin_challenges", {}).get(rid)
    if body.get("resume"):
        if prior and prior["challenge_nonce"] == row.get("challenge_nonce"):
            return {"pin": prior["pin"], "scopes": prior["scopes"], "expires_at": row["expires_at"]}
        raise HTTPException(404, "No saved PIN challenge")
    scopes = body.get("scopes")
    if scopes not in (["read"], ["read", "operate"]):
        raise HTTPException(400, "Invalid scopes")
    if not any(m["public_key"] == c.access.public_key and m["targets"] == "*" and
               "operate" in m["scopes"] and set(scopes) <= set(m["scopes"]) for m in c.fleet.members()):
        raise HTTPException(403, "Insufficient fleet grant")
    if prior and prior["challenge_nonce"] == row.get("challenge_nonce"):
        if scopes != prior["scopes"]:
            raise HTTPException(409, "权限已锁定，请使用原先选择的权限")
        return {"pin": prior["pin"], "scopes": prior["scopes"], "expires_at": row["expires_at"]}
    nonce, pin = p.b64e(secrets.token_bytes(16)), f"{secrets.randbelow(1000000):06d}"
    ch_sig = p.b64e(c.access.sign_protocol(p.DOMAIN_CHALLENGE + f"{rid}:pin6:{nonce}".encode()))
    await c.api(
        "POST",
        f"{REQUESTS}/{quote(rid, safe='')}/challenge",
        {
            "challenge_nonce": nonce,
            "approver_public_key": c.access.public_key,
            "approver_sig": ch_sig,
            "mode": "pin6",
        },
    )
    c.cloud.setdefault("pin_challenges", {})[rid] = dict(row, challenge_nonce=nonce, pin=pin,
                                                         scopes=scopes, targets="*")
    c.save()
    c.event("fleet.changed")
    return {"pin": pin, "scopes": scopes, "expires_at": row["expires_at"]}


@router.post("/api/fleet/requests/{rid}/respond-pin")
async def respond_pin(request: Request, rid: str, body: dict):
    c = local_connector(request)
    pin = body.get("pin")
    if not isinstance(pin, str) or not re.fullmatch(r"[0-9]{6}", pin):
        raise HTTPException(400, "Invalid PIN")
    row = await pending_row(c, rid)
    approver = row.get("approver_public_key")
    if (row["public_key"] != c.access.public_key or not row.get("challenge_nonce") or not any(
            m["public_key"] == approver and "operate" in m["scopes"] for m in c.fleet.members())):
        raise HTTPException(403, "No trusted enrollment challenge")
    nonce_raw = p.b64d(row["challenge_nonce"])
    attempt = int(row.get("verify_attempts", 0)) + 1
    tag = p.compute_pin6_tag(rid, p.b64d(row["public_key"]), p.b64d(approver), row["head_seq"],
                             row["head_hash"], nonce_raw, pin)
    sig_msg = p.pin6_sig_message(rid, nonce_raw, attempt, tag)
    return await c.api("POST", f"{REQUESTS}/{quote(rid, safe='')}/respond",
                       {"pin_tag": p.b64e(tag), "attempt": attempt, "sig": p.b64e(c.access.sign_protocol(sig_msg))})


async def challenge(c, rid):
    row = await pending_row(c, rid)
    nonce_b64 = p.b64e(os.urandom(16))
    ch_sig = p.b64e(c.access.sign_protocol(p.DOMAIN_CHALLENGE + f"{rid}:qr:{nonce_b64}".encode()))
    await c.api(
        "POST",
        f"{REQUESTS}/{quote(rid, safe='')}/challenge",
        dict(
            challenge_nonce=nonce_b64,
            approver_public_key=c.access.public_key,
            approver_sig=ch_sig,
            mode="qr",
        ),
    )
    c.cloud.setdefault("challenges", {})[rid] = {**row, "challenge_nonce": nonce_b64}
    c.save()
    qr, code = build_enroll_qr(rid, *challenge_args(c, c.cloud["challenges"][rid]))
    return dict(challenge_nonce=nonce_b64, qr_uri=qr, short_code=code)


def challenge_args(c, row):
    return (
        p.b64d(row["public_key"]),
        p.b64d(c.access.public_key),
        row["head_seq"],
        row["head_hash"],
        p.b64d(row["challenge_nonce"]),
    )


@router.post("/api/fleet/requests/{rid}/challenge")
async def new_challenge(request: Request, rid: str):
    return await challenge(connector(request), rid)


async def approve(c, rid, body):
    row = c.cloud.get("challenges", {}).get(rid)
    if not row or (row["head_seq"], row["head_hash"]) != c.fleet.head() or row["expires_at"] <= time.time():
        raise HTTPException(409, "Local challenge expired or unavailable")
    args = challenge_args(c, row)
    if not (verify_enroll_qr(body.get("qr_uri"), rid, *args) or verify_enroll_code(body.get("code"), *args)):
        raise HTTPException(403, "Enrollment confirmation mismatch")
    scopes = body.get("scopes", ["read", "operate"])
    if scopes not in (["read"], ["operate"], ["read", "operate"]):
        raise HTTPException(400, "Invalid scopes")
    result = await resolve_add(c, row, scopes, body.get("targets", "*"))
    c.cloud["challenges"].pop(rid)
    c.save()
    return result


async def resolve_add(c, row, scopes, targets):
    rid = row["id"]
    if (row["head_seq"], row["head_hash"]) != c.fleet.head():
        raise HTTPException(409, "Enrollment head changed")
    subject = dict(
        public_key=row["public_key"],
        kind=row["kind"],
        device_id=row.get("device_id"),
        label=row["name"],
        platform=row["platform"],
    )
    result = await c.api(
        "POST",
        f"{REQUESTS}/{quote(rid, safe='')}/resolve",
        dict(status="approved", fleet_entry=c.entry("add", subject, scopes, targets)),
    )
    await c.sync()
    return result


@router.post("/api/fleet/requests/{rid}/approve")
async def approve_request(request: Request, rid: str, body: dict):
    return await approve(connector(request), rid, body)


@router.post("/api/fleet/requests/{rid}/deny")
async def deny(request: Request, rid: str):
    c = local_connector(request)
    deny_sig = p.b64e(c.access.sign_protocol(p.DOMAIN_DENY + rid.encode()))
    result = await c.api(
        "POST",
        f"{REQUESTS}/{quote(rid, safe='')}/resolve",
        {
            "status": "denied",
            "approver_public_key": c.access.public_key,
            "approver_sig": deny_sig,
        },
    )
    removed = False
    for bucket in ("pin_challenges", "challenges"):
        if rid in c.cloud.get(bucket, {}):
            c.cloud[bucket].pop(rid, None)
            removed = True
    if removed:
        c.save()
    return result


@router.post("/api/fleet/enroll-tokens")
async def token(request: Request, body: dict | None = None):
    c = connector(request)
    result = await c.api(
        "POST", "/api/cp/enroll-tokens", {**(body or {}), "approver_public_key": c.access.public_key}
    )
    seq, digest = c.fleet.head()
    raw_token = result["enroll_token"]
    secret = p.b64e(os.urandom(32))
    grants = c.cloud.setdefault("join_grants", {})
    for key in [key for key, grant in grants.items() if grant["expires_at"] <= time.time()]:
        grants.pop(key)
    grants[hashlib.sha256(raw_token.encode()).hexdigest()] = dict(
        secret=secret,
        expires_at=result["expires_at"],
        scopes=(body or {}).get("scopes", ["read"]),
        targets=(body or {}).get("targets", "*"),
        head_hash=digest,
    )
    c.save()
    # The approval secret travels only over the user's SSH channel. The room and token issuer never receive it.
    token = p.b64u_encode(
        p.jcs_bytes(
            dict(
                token=raw_token,
                secret=secret,
                head_hash=digest,
                head_seq=seq,
                account_id=c.cloud["account_id"],
            )
        )
    )
    cmd = "python -m core.connector join " + token
    if c.cp != DEFAULT_CP:
        cmd += " --control-plane " + shlex.quote(c.cp)
    return {**result, "enroll_token": token, "command": cmd}


@router.post("/api/fleet/members/{fp}/revoke")
async def remove(request: Request, fp: str):
    c = connector(request)
    for member in c.fleet.members():
        if fingerprint(member["public_key"]) == fp:
            label = sanitize_device_name(member.get("label"))
            if not label or is_raw_fingerprint(label):
                label = c.peer_label(member["public_key"])
            subject = dict(
                public_key=member["public_key"],
                device_id=member["device_id"],
                kind=member.get("kind") or ("device" if member["device_id"] else "client"),
                label=label,
                platform=member.get("platform") or "unknown",
            )
            result = await c.api("POST", LOG, c.entry("remove", subject, []))
            await c.sync()
            return result
    raise HTTPException(404, "Unknown fleet member")


@router.post("/api/fleet/join-phase2")
async def join_phase2(request: Request, body: dict):
    c = connector(request)
    seq, digest = c.fleet.head()
    if body.get("public_key", c.access.public_key) == c.access.public_key:
        return await c.api(
            "POST",
            REQUESTS,
            dict(**c.subject, name=c.access.name, head_seq=seq, head_hash=digest, supports_pin6=True),
        )
    return await c.api(
        "POST",
        REQUESTS,
        dict(
            public_key=body["public_key"],
            name=body["name"],
            kind="client",
            platform=body.get("platform", "web"),
            head_seq=seq,
            head_hash=digest,
            supports_pin6=True,
        ),
    )


def print_qr(text):
    print(text, flush=True)
    try:
        import qrcode
    except ImportError:
        qrencode = shutil.which("qrencode")
        if qrencode:
            subprocess.run([qrencode, "-t", "ANSIUTF8"], input=text, text=True, check=True)
        else:
            npm = shutil.which("npm")
            if npm:
                tool = Path(npm).resolve().parents[1] / "node_modules/qrcode-terminal/bin/qrcode-terminal.js"
                if tool.is_file():
                    subprocess.run(["node", str(tool)], input=text + "\n", text=True, check=True)
        return
    qr = qrcode.QRCode()
    qr.add_data(text)
    qr.print_ascii(invert=True)


async def cli(c, args):
    if args.control_plane:
        if c.cloud and args.control_plane.rstrip("/") != c.cp:
            raise ValueError("Control plane differs from stored account")
        c.cp = args.control_plane.rstrip("/")
    if args.action == "status":
        return status(c)
    if args.action == "pair":
        port = int(os.environ.get("PORT", "8787"))
        if args.tailscale:
            set_tailscale_serve(True, port)
        host = os.environ.get("PCA_BIND_HOST", "127.0.0.1")
        listening = host not in {"127.0.0.1", "::1", "localhost", ""}
        net = build_network_state(c.access.path.parent, port, listening=listening)
        if args.url:
            base_url = normalize_direct_url(args.url)
        elif args.tailscale and net["tailscale"].get("serve_url"):
            base_url = net["tailscale"]["serve_url"]
        elif net["endpoints"]:
            base_url = net["endpoints"][0]["url"]
        elif net["addresses"]:
            base_url = net["addresses"][0]
        else:
            base_url = f"http://127.0.0.1:{port}"
        created = c.access.create_pairing(
            Pairing(scopes=[args.scopes], expires_in_seconds=args.ttl)
        )
        direct_link = f"{base_url.rstrip('/')}/#pair={quote(created['code'], safe='')}"
        hosted_link = (
            f"{c.cp.rstrip('/')}/?pair_host={quote(base_url.rstrip('/'), safe='')}#pair={quote(created['code'], safe='')}"
            if base_url.startswith("https://")
            else None
        )
        print_qr(hosted_link or direct_link)
        return {
            "url": base_url,
            "code": created["code"],
            "scopes": created["scopes"],
            "expires_at": created["expires_at"],
            "pairing_url": direct_link,
            "hosted_pairing_url": hosted_link,
            "endpoints": net["endpoints"],
        }
    if args.action == "approve":
        if args.request_id not in c.cloud.get("challenges", {}):
            await challenge(c, args.request_id)
            raise ValueError("Challenge sent. Run approve with the code displayed on the enrolling device.")
        return await approve(c, args.request_id, {"code": args.code, "scopes": [args.scopes]})
    if args.action == "join":
        grant = json.loads(p.b64u_decode(args.enroll_token))
        if c.cloud and c.cloud.get("account_id") != grant["account_id"]:
            raise ValueError("Enrollment account mismatch")
        mac = compute_vps_join_mac(p.b64d(grant["secret"]), p.b64d(c.access.public_key), grant["head_hash"])
        result = await c.api(
            "POST",
            REQUESTS,
            dict(
                **c.subject,
                name=c.access.name,
                head_seq=grant["head_seq"],
                head_hash=grant["head_hash"],
                enroll_token=grant["token"],
                join_mac=p.b64e(mac),
            ),
        )
        if "poll_token" in result and "account" not in result:
            rid = result["request_id"]
            poll_token = result["poll_token"]
            claim_sig = p.b64e(c.access.sign_protocol(b"pca-join-claim-v1:" + rid.encode()))
            deadline = time.time() + 300
            claimed = None
            while time.time() < deadline:
                try:
                    claimed = await c.api(
                        "POST",
                        f"{REQUESTS}/{quote(rid, safe='')}/claim",
                        dict(poll_token=poll_token, sig=claim_sig),
                    )
                    break
                except HTTPException as err:
                    if err.detail == "authorization_pending":
                        await asyncio.sleep(2)
                        continue
                    raise
            if not claimed:
                raise HTTPException(408, "Enrollment approval timed out")
            result = {**result, **claimed}
        if "account" in result:
            account = result["account"]
            if (account.get("id") or account.get("account_id")) != grant["account_id"]:
                raise ValueError("Enrollment account mismatch")
            c.cloud["join_anchor"] = {"seq": grant["head_seq"], "hash": grant["head_hash"]}
            await c.login(result, enroll=False)
        elif not c.cloud.get("access_token"):
            raise HTTPException(502, "Control plane did not issue device account credentials")
        return {"request_id": result["request_id"]}
    grant = await c.api("POST", "/api/auth/device/start", dict(**c.subject, device_name=c.access.name))
    print_qr(grant["verification_uri_complete"])
    print(grant["user_code"], flush=True)
    end = time.monotonic() + grant["expires_in"]
    interval = grant["interval"]
    code = grant["device_code"]
    sig = p.b64e(c.access.sign_protocol(p.DOMAIN_DEVICE_POLL + code.encode()))
    while time.monotonic() < end:
        await asyncio.sleep(interval)
        try:
            tokens = await c.api("POST", "/api/auth/device/token", dict(device_code=code, sig=sig))
        except HTTPException as err:
            if err.detail == "slow_down":
                interval += 5
            elif err.detail != "authorization_pending":
                raise
            continue
        pending = await c.login(tokens)
        rid = pending.get("request_id")
        while rid and time.time() < pending["expires_at"]:
            rows = (await c.api("GET", REQUESTS))["requests"]
            row = next((r for r in rows if r["id"] == rid), None)
            if not row:
                await c.sync()
                break
            if row.get("challenge_nonce"):
                if (
                    (row["head_seq"], row["head_hash"]) != (pending["head_seq"], pending["head_hash"])
                    or row["public_key"] != c.access.public_key
                    or not any(
                        m["public_key"] == row["approver_public_key"] and "operate" in m["scopes"]
                        for m in c.fleet.members()
                    )
                ):
                    raise ValueError("Enrollment commitment or approver mismatch")
                if row.get("challenge_mode") == "pin6":
                    while time.time() < pending["expires_at"]:
                        try:
                            raw_pin = await asyncio.to_thread(
                                input, "Enter 6-digit verification code from your existing device: "
                            )
                        except EOFError as exc:
                            raise ValueError("PIN input aborted") from exc
                        pin = re.sub(r"\s+|-", "", raw_pin)
                        if not re.fullmatch(r"[0-9]{6}", pin):
                            print("Please enter 6 digits.", flush=True)
                            continue
                        nonce_raw = p.b64d(row["challenge_nonce"])
                        next_attempt = int(row.get("verify_attempts", 0)) + 1
                        tag = p.compute_pin6_tag(
                            rid,
                            p.b64d(c.access.public_key),
                            p.b64d(row["approver_public_key"]),
                            row["head_seq"],
                            row["head_hash"],
                            nonce_raw,
                            pin,
                        )
                        sig_msg = p.pin6_sig_message(rid, nonce_raw, next_attempt, tag)
                        res = await c.api(
                            "POST",
                            f"{REQUESTS}/{quote(rid, safe='')}/respond",
                            {
                                "pin_tag": p.b64e(tag),
                                "attempt": next_attempt,
                                "sig": p.b64e(c.access.sign_protocol(sig_msg)),
                            },
                        )
                        attempt = res["attempt"]
                        rejected = False
                        while time.time() < pending["expires_at"]:
                            await asyncio.sleep(1)
                            await c.sync()
                            if c.fleet.member_scope_for_device(c.access.public_key, c.access.device_id):
                                return status(c)
                            cur_rows = (await c.api("GET", REQUESTS))["requests"]
                            cur = next((r for r in cur_rows if r["id"] == rid), None)
                            if not cur:
                                await c.sync()
                                if c.fleet.member_scope_for_device(c.access.public_key, c.access.device_id):
                                    return status(c)
                                raise HTTPException(403, "Enrollment denied or expired")
                            if cur.get("response_proof") is None and cur.get("verify_attempts", 0) >= attempt:
                                left = max(0, 3 - cur.get("verify_attempts", 0))
                                print(f"Invalid verification code ({left} attempts left).", flush=True)
                                row = cur
                                rejected = True
                                break
                        if not rejected:
                            break
                    break
                qr, short = build_enroll_qr(
                    rid,
                    p.b64d(c.access.public_key),
                    p.b64d(row["approver_public_key"]),
                    row["head_seq"],
                    row["head_hash"],
                    p.b64d(row["challenge_nonce"]),
                )
                print_qr(qr)
                print(short, flush=True)
                break
            await asyncio.sleep(2)
        return status(c)
    raise ValueError("Device code expired")


def main():
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="action", required=True)
    for action in ("login", "join", "approve", "status", "pair"):
        cmd = sub.add_parser(action)
        cmd.add_argument("--control-plane")
        if action == "join":
            cmd.add_argument("enroll_token")
        elif action == "approve":
            cmd.add_argument("request_id")
            cmd.add_argument("--code", required=True)
            cmd.add_argument("--scopes", choices=["read", "operate"], default="operate")
        elif action == "pair":
            cmd.add_argument("--url", help="Explicit direct/public URL to embed in the pairing link")
            cmd.add_argument("--tailscale", action="store_true", help="Enable/use Tailscale Serve HTTPS endpoint")
            cmd.add_argument("--scopes", choices=["read", "operate"], default="operate")
            cmd.add_argument("--ttl", type=int, default=None, help="Optional temporary session TTL in seconds")
    args = parser.parse_args()

    async def run():
        directory = Path(
            os.environ.get("PCA_DEVICE_DIR") or Path(os.environ.get("PCA_WORKSPACE", "workspace")) / ".device"
        )
        access = DeviceAccess(directory)
        c = Connector(
            None, SimpleNamespace(access=access, fleet=ManagedFleet(directory / "fleet.sqlite3"), store=None)
        )
        try:
            print(json.dumps(await cli(c, args), ensure_ascii=False))
        finally:
            await c.close()

    asyncio.run(run())


if __name__ == "__main__":
    main()
