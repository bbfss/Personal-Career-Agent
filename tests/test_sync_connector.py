import asyncio
import json
import os
from contextlib import AsyncExitStack, asynccontextmanager
from types import SimpleNamespace

import httpx
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

from core import p3_types as p
from core.connector import cli, fingerprint
from core.fleet import compute_vps_join_mac
from core.mux import MuxConnection
from core.server import create_app


@asynccontextmanager
async def app_at(path, monkeypatch):
    for key, name in (("PCA_WORKSPACE", "workspace"), ("PCA_DB", "console.db"), ("PCA_DEVICE_DIR", "device")):
        monkeypatch.setenv(key, str(path / name))
    path.mkdir()
    app = create_app()
    async with app.router.lifespan_context(app):
        yield app


class RoomSocket:
    def __init__(self, peer):
        self.peer = peer
        self.queue = asyncio.Queue()

    async def send(self, raw):
        self.queue.put_nowait(raw)

    async def deliver(self):
        while True:
            await self.peer.message(await self.queue.get())


@asynccontextmanager
async def pair(tmp, monkeypatch, level="operate"):
    async with AsyncExitStack() as stack:
        apps = [await stack.enter_async_context(app_at(tmp / n, monkeypatch)) for n in ("a", "b")]
        a, b = [app.state.pca.connector for app in apps]
        for c in (a, b):
            c.cloud["account_id"] = "fleet"
        for op, subject, scopes in (("genesis", b.subject, ["read", "operate"]), ("add", a.subject, [level])):
            entry = b.entry(op, subject, scopes)
            for c in (a, b):
                c.fleet.verify_and_append([entry])
        for src, dst in ((a, b), (b, a)):
            src.room = RoomSocket(dst)
            src.background(src.room.deliver())
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=apps[0]), base_url="http://localhost"
        ) as http:
            yield a, b, http, "/api/peers/" + b.access.device_id


def test_peer_proxy_and_sse(tmp_path, monkeypatch):
    async def run():
        async with pair(tmp_path, monkeypatch) as (a, b, http, prefix):
            headers = {"X-Target-Device-Id": b.access.device_id}
            r = await http.get(prefix + "/api/conversations", headers=headers)
            assert r.status_code == 200
            assert isinstance(r.json(), list)
            path = prefix + "/api/contacts"
            r = await http.post(path, json={"name": "connector"}, headers=headers)
            assert r.status_code == 200
            cid = r.json()["id"]
            data = os.urandom(330001)
            r = await http.post(f"{path}/{cid}/files", files={"file": ("sample.bin", data)}, headers=headers)
            assert r.status_code == 200, r.text
            url = prefix + r.json()["meta"]["url"]
            assert (await http.get(url)).content == data
            r = await http.get(url, headers={"Range": "bytes=63120-67000"})
            assert r.status_code == 206 and r.content == data[63120:67001]
            assert (await http.get(url, headers={"Authorization": "Bearer unused"})).status_code == 403
            assert (
                await http.get(url, params={"target_device": "wrong"}, headers=headers)
            ).status_code == 421
            assert (await http.get(url, headers={"Origin": "https://other.example"})).status_code == 403
            link = await a.peer(b.access.device_id)
            cursor = b.state.store.event_cursor()
            b.state.store.publish({"type": "fleet.changed"})
            stream = await link.mux.open(
                dict(method="GET", path="/api/events", query="", headers=[["Last-Event-ID", cursor]])
            )
            await stream.frame(p.MUX_END)
            assert (await stream.headers)["status"] == 200
            event = await stream.read()
            while b"fleet.changed" not in event:
                event += await stream.read()
            assert b"id: " + b.state.store.epoch.encode() + b":" in event
            assert len(b.state.store._subscribers) == 1
            await stream.release(cancel=True)
            for _ in range(100):
                if not b.state.store._subscribers:
                    break
                await asyncio.sleep(0.01)
            assert not b.state.store._subscribers

    asyncio.run(asyncio.wait_for(run(), 20))


def test_remote_scope_and_revocation(tmp_path, monkeypatch):
    async def run():
        async with pair(tmp_path, monkeypatch, "read") as (a, b, http, prefix):
            link = await a.peer(b.access.device_id)

            async def request(path, method="GET", extra=()):
                fake = [
                    ["Host", "localhost"],
                    ["X-Forwarded-For", "127.0.0.1"],
                    ["Authorization", "Bearer invented"],
                ]
                stream = await link.mux.open(
                    dict(method=method, path=path, query="", headers=fake + list(extra))
                )
                await stream.frame(p.MUX_END)
                meta = await stream.headers
                while await stream.read() is not None:
                    pass
                await stream.release()
                return meta["status"]

            for method in ("POST", "PUT", "DELETE"):
                assert await request("/api/contacts", method) == 403
            for path in (
                "peers/abc/api/health",
                "account/status",
                "fleet/directory",
                "auth/pairings",
                "channels/example/webhook",
                "plugins/oauth/callback",
            ):
                assert await request("/api/" + path) == 403
            assert await request("/api/%2e%2e/") == 400
            assert await request("/api/conversations", extra=[["X-Target-Device-Id", "bad"]]) == 421
            sid = b.access.sessions()[0]["id"]
            b.access.revoke(sid)
            assert await request("/api/conversations") == 401
            b.access.session_for_key(a.access.public_key, "peer", "read")
            key = a.access.public_key, "room-in:" + fingerprint(a.access.public_key)
            inbound = b.links[key]
            b.fleet.verify_and_append([b.entry("remove", a.subject, [])])
            assert not b.access.sessions() and inbound.channel.closed and key not in b.links

    asyncio.run(asyncio.wait_for(run(), 15))


def test_credit_backpressure():
    async def run():
        client = server = None
        produced = []
        gate = asyncio.Event()
        data = os.urandom(300001)

        async def respond(stream, meta):
            await gate.wait()
            await stream.frame(p.MUX_HEADERS, b'{"status":200,"headers":[]}')
            while (chunk := await stream.read()) is not None:
                produced.append(chunk)
            await stream.frame(p.MUX_END)

        client = MuxConnection(lambda raw: server.feed(raw))
        server = MuxConnection(lambda raw: client.feed(raw), respond)
        stream = await client.open({})
        sender = asyncio.create_task(stream.write(data))
        await asyncio.sleep(0.02)
        assert not sender.done() and stream.credit == 0
        assert server.streams[1].remaining == 0
        gate.set()
        await sender
        await stream.frame(p.MUX_END)
        assert await stream.read() is None
        assert b"".join(produced) == data and max(map(len, produced)) <= 16384
        await client.close()
        await server.close()

    asyncio.run(asyncio.wait_for(run(), 5))


def test_device_code_and_authenticated_join(tmp_path, monkeypatch):
    async def run():
        async with app_at(tmp_path / "cli", monkeypatch) as app:
            c = app.state.pca.connector
            entries = []
            polls = []
            secret = os.urandom(32)

            def handle(req):
                body = json.loads(req.content or "{}")
                path = req.url.path
                if path.endswith("/start"):
                    response = dict(
                        device_code="device-code",
                        user_code="CODE",
                        verification_uri_complete="https://example.org/device",
                        expires_in=60,
                        interval=0,
                    )
                elif path.endswith("/token"):
                    polls.append(body)
                    Ed25519PublicKey.from_public_bytes(p.b64d(c.access.public_key)).verify(
                        p.b64d(body["sig"]), p.DOMAIN_DEVICE_POLL + b"device-code"
                    )
                    if len(polls) == 1:
                        return httpx.Response(400, json={"error": "authorization_pending"})
                    response = dict(access_token="access", refresh_token="refresh", account={"id": "account"})
                elif path.endswith("/log") and req.method == "GET":
                    import hashlib

                    response = dict(
                        entries=entries[int(req.url.params["since"]) + 1 :],
                        head_seq=len(entries) - 1,
                        head_hash=hashlib.sha256(p.jcs_bytes(entries[-1])).hexdigest() if entries else "",
                    )
                elif path.endswith("/log"):
                    entries.append(body)
                    response = {}
                elif path.endswith("/requests"):
                    assert req.headers["Authorization"] == "Bearer access"
                    assert p.b64d(body["join_mac"]) == compute_vps_join_mac(
                        secret, p.b64d(c.access.public_key), c.fleet.head()[1]
                    )
                    response = {"request_id": "request"}
                else:
                    assert path.endswith(c.access.device_id)
                    response = {}
                return httpx.Response(200, json=response)

            await c.http.aclose()
            c.http = httpx.AsyncClient(transport=httpx.MockTransport(handle))
            monkeypatch.setattr(c, "start", lambda: None)
            assert (await cli(c, SimpleNamespace(action="login", control_plane="https://example.org")))[
                "logged_in"
            ]
            assert c.path.stat().st_mode & 0o777 == 0o600
            assert len(polls) == 2
            seq, digest = c.fleet.head()
            token = p.b64u_encode(
                p.jcs_bytes(
                    dict(
                        secret=p.b64e(secret),
                        token="opaque",
                        account_id="account",
                        head_seq=seq,
                        head_hash=digest,
                    )
                )
            )
            assert (await cli(c, SimpleNamespace(action="join", control_plane=None, enroll_token=token)))[
                "request_id"
            ] == "request"

    asyncio.run(run())


def test_proxy_sse_disconnect(tmp_path, monkeypatch):
    async def run():
        async with pair(tmp_path, monkeypatch) as (a, b, http, prefix):
            path = prefix + "/api/events"
            scope = dict(
                type="http",
                asgi={"version": "3.0", "spec_version": "2.3"},
                scheme="http",
                http_version="1.1",
                method="GET",
                path=path,
                root_path="",
                raw_path=path.encode(),
                query_string=b"",
                headers=[],
                client=("127.0.0.1", 1234),
                server=("localhost", 80),
            )
            incoming = asyncio.Queue()
            incoming.put_nowait({"type": "http.request", "body": b"", "more_body": False})
            chunks = []

            async def send(message):
                if message["type"] == "http.response.body" and message.get("body"):
                    chunks.append(message["body"])
                    incoming.put_nowait({"type": "http.disconnect"})

            await a.app(scope, incoming.get, send)
            for _ in range(100):
                if not b.state.store._subscribers:
                    break
                await asyncio.sleep(0.01)
            assert chunks == [b": connected\n\n"]
            assert not b.state.store._subscribers
            assert not (await a.peer(b.access.device_id)).mux.streams

    asyncio.run(asyncio.wait_for(run(), 5))


def test_direct_websocket_and_disconnect(tmp_path, monkeypatch):
    import socket

    import uvicorn

    async def run():
        async with pair(tmp_path, monkeypatch) as (a, b, http, prefix):
            with socket.socket() as sock:
                sock.bind(("127.0.0.1", 0))
                server = uvicorn.Server(uvicorn.Config(b.app, lifespan="off", log_level="error"))
                task = asyncio.create_task(server.serve(sockets=[sock]))
                try:
                    while not server.started:
                        await asyncio.sleep(0.01)
                    a.presence[fingerprint(b.access.public_key)] = {
                        "route_hints": [{"kind": "lan", "url": f"http://127.0.0.1:{sock.getsockname()[1]}"}]
                    }
                    a.room = None
                    result = await http.get(prefix + "/api/auth/session")
                    assert result.status_code == 200
                    assert result.json()["scopes"] == ["read", "operate"]
                    link = a.links[b.access.public_key, "direct-out"]
                    stream = await link.mux.open(dict(method="GET", path="/api/events", query="", headers=[]))
                    await stream.frame(p.MUX_END)
                    assert await stream.read() == b": connected\n\n"
                    b.fleet.verify_and_append([b.entry("remove", a.subject, [])])
                    for _ in range(100):
                        if link.channel.closed and not b.state.store._subscribers:
                            break
                        await asyncio.sleep(0.01)
                    assert link.channel.closed and not b.state.store._subscribers
                finally:
                    server.should_exit = True
                    await task

    asyncio.run(asyncio.wait_for(run(), 12))


def test_join_proof_pins_subject_before_approval(tmp_path, monkeypatch):
    import time

    from starlette.requests import Request

    from core.connector import token

    async def run():
        async with AsyncExitStack() as stack:
            apps = [
                await stack.enter_async_context(app_at(tmp_path / n, monkeypatch)) for n in ("desktop", "vps")
            ]
            owner, vps = (app.state.pca.connector for app in apps)
            owner.cloud.update(account_id="account", access_token="owner-session")
            genesis = owner.entry("genesis", owner.subject, ["read", "operate"])
            owner.fleet.verify_and_append([genesis])
            log = [genesis]
            requests = []
            issued = []

            def handle(req):
                import hashlib

                body = json.loads(req.content or "{}")
                if req.url.path.endswith("/enroll-tokens"):
                    res = {"enroll_token": "opaque", "expires_at": int(time.time()) + 900}
                elif req.url.path.endswith("/log"):
                    since = int(req.url.params["since"])
                    res = dict(
                        entries=log[since + 1 :],
                        head_seq=len(log) - 1,
                        head_hash=hashlib.sha256(p.jcs_bytes(log[-1])).hexdigest(),
                    )
                elif req.url.path.endswith("/requests") and req.method == "POST":
                    # Fresh VPS receives only a restricted poll_token; credentials are gated on approval.
                    assert "authorization" not in req.headers
                    assert body["enroll_token"] == "opaque" and "secret" not in body
                    requests.append({**body, "id": "pending"})
                    res = dict(request_id="pending", status="pending", poll_token="poll-secret")
                elif req.url.path.endswith("/claim") and req.method == "POST":
                    assert body["poll_token"] == "poll-secret" and body.get("sig")
                    if not issued:
                        return httpx.Response(400, json={"error": "authorization_pending"})
                    res = dict(
                        account={"id": "account"},
                        access_token="device",
                        refresh_token="refresh",
                    )
                elif req.url.path.endswith("/requests"):
                    res = {"requests": requests}
                elif req.url.path.endswith("/challenge"):
                    res = {"ok": True}
                elif req.url.path.endswith("/resolve"):
                    log.append(body["fleet_entry"])
                    issued.append(body["fleet_entry"]["subject"]["public_key"])
                    res = {"ok": True}
                else:
                    assert req.method == "PUT"
                    res = {}
                return httpx.Response(200, json=res)

            for c in (owner, vps):
                await c.http.aclose()
                c.http = httpx.AsyncClient(transport=httpx.MockTransport(handle))
                monkeypatch.setattr(c, "start", lambda: None)
            grant = await token(Request({"type": "http", "app": apps[0]}), {"scopes": ["read"]})
            join_task = asyncio.create_task(
                cli(vps, SimpleNamespace(action="join", control_plane=None, enroll_token=grant["enroll_token"]))
            )
            while not requests:
                await asyncio.sleep(0.02)
            assert not vps.cloud.get("access_token")
            valid = requests[0]["join_mac"]
            requests[0]["join_mac"] = p.b64e(os.urandom(32))
            await owner.pending_requests()
            assert issued == [] and not vps.cloud.get("access_token")
            requests[0]["join_mac"] = valid
            await owner.pending_requests()
            assert issued == [vps.access.public_key]
            await join_task
            assert (
                owner.fleet.member_scope_for_device(vps.access.public_key, owner.access.device_id) == "read"
            )
            assert vps.cloud["access_token"] == "device"

    asyncio.run(asyncio.wait_for(run(), 8))
