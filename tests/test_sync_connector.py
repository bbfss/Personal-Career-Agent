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


def test_pin_challenge_response_and_policy_routes(tmp_path, monkeypatch):
    import hashlib
    import time

    async def run():
        async with AsyncExitStack() as stack:
            apps = [await stack.enter_async_context(app_at(tmp_path / n, monkeypatch)) for n in ("old", "new")]
            owner, candidate = [app.state.pca.connector for app in apps]
            clients = [await stack.enter_async_context(httpx.AsyncClient(transport=httpx.ASGITransport(app=app),
                       base_url="http://localhost")) for app in apps]
            for c in (owner, candidate):
                c.cloud["account_id"] = "account"
            entries = [owner.entry("genesis", owner.subject, ["read", "operate"])]
            rows = {}

            async def api(method, path, body=None):
                if path.startswith("/api/cp/fleet/log?since="):
                    since = int(path.split("=")[-1])
                    return dict(entries=entries[since + 1:], head_seq=len(entries) - 1,
                                head_hash=hashlib.sha256(p.jcs_bytes(entries[-1])).hexdigest())
                if path.endswith("/log"):
                    entries.append(body)
                elif path.endswith("/requests"):
                    return {"requests": list(rows.values())}
                else:
                    rid, op = path.split("/")[-2:]
                    row = rows[rid]
                    if op == "challenge":
                        assert set(body) == {"challenge_nonce", "approver_public_key", "approver_sig", "mode"}
                        assert body["mode"] == "pin6"
                        Ed25519PublicKey.from_public_bytes(p.b64d(body["approver_public_key"])).verify(
                            p.b64d(body["approver_sig"]),
                            p.DOMAIN_CHALLENGE + f"{rid}:pin6:{body['challenge_nonce']}".encode(),
                        )
                        row.update(
                            challenge_nonce=body["challenge_nonce"],
                            approver_public_key=body["approver_public_key"],
                            challenge_mode=body["mode"],
                        )
                    elif op == "respond":
                        assert set(body) == {"sig", "pin_tag", "attempt"}
                        attempt = row.get("verify_attempts", 0) + 1
                        assert body["attempt"] == attempt
                        row.update(verify_attempts=attempt, response_proof=dict(body, attempt=attempt))
                        return {"ok": True, "attempt": attempt}
                    elif op == "reject-pin":
                        assert body["attempt"] == row["verify_attempts"]
                        Ed25519PublicKey.from_public_bytes(p.b64d(body["approver_public_key"])).verify(
                            p.b64d(body["approver_sig"]),
                            p.DOMAIN_REJECT_PIN + f"{rid}:{body['attempt']}".encode(),
                        )
                        row["response_proof"] = None
                        denied = row["verify_attempts"] == 3
                        if denied:
                            del rows[rid]
                        return {"denied": denied}
                    elif op == "resolve":
                        if body["status"] == "denied":
                            Ed25519PublicKey.from_public_bytes(p.b64d(body["approver_public_key"])).verify(
                                p.b64d(body["approver_sig"]),
                                p.DOMAIN_DENY + rid.encode(),
                            )
                            del rows[rid]
                        else:
                            entries.append(body["fleet_entry"])
                            del rows[rid]
                    else:
                        raise AssertionError(op)
                return {"ok": True}

            for c in (owner, candidate):
                monkeypatch.setattr(c, "api", api)
                await c.sync()
            assert owner.fleet.metadata()["require_approval"] is False
            # Legacy policy endpoint is removed; even if historical fleet log had require_approval=True,
            # auto_eligible=True requests auto-join while auto_eligible=False requests require manual 6-digit PIN.
            assert (await clients[0].post("/api/fleet/policy", json={"require_approval": True})).status_code in (404, 405)
            entries.append(owner.entry("set-policy", require_approval=True))
            await owner.sync()
            for rid, valid in [("denied", False), ("accepted", True)]:
                seq, digest = owner.fleet.head()
                rows[rid] = dict(candidate.subject, id=rid, name="new", head_seq=seq, head_hash=digest,
                                 expires_at=int(time.time()) + 300, supports_pin6=True, auto_eligible=False)
                path = f"/api/fleet/requests/{rid}"
                await owner.pending_requests()
                assert rid in rows
                challenge = await clients[0].post(path + "/pin-challenge", json={"scopes": ["read"]})
                assert challenge.status_code == 200, challenge.text
                pin = challenge.json()["pin"]
                resumed = await clients[0].post(path + "/pin-challenge", json={"resume": True})
                assert resumed.status_code == 200 and resumed.json()["pin"] == pin and resumed.json()["scopes"] == ["read"]
                value = pin if valid else f"{(int(pin) + 1) % 1000000:06d}"
                for attempt in range(1, 2 if valid else 4):
                    result = await clients[1].post(path + "/respond-pin", json={"pin": value})
                    assert result.json() == {"ok": True, "attempt": attempt}
                    await owner.message(json.dumps({"type": "fleet.enroll_response", "request_id": rid}))
                assert rid not in rows and rid not in owner.cloud["pin_challenges"]
                assert owner.fleet.member_scope_for_device(candidate.access.public_key, owner.access.device_id) == (
                    "read" if valid else None)
            # Explicit deny sends signed approver_sig
            seq, digest = owner.fleet.head()
            rows["manual-deny"] = dict(candidate.subject, id="manual-deny", name="new", head_seq=seq, head_hash=digest,
                                       expires_at=int(time.time()) + 300, auto_eligible=False)
            assert (await clients[0].post("/api/fleet/requests/manual-deny/deny")).status_code == 200
            assert "manual-deny" not in rows
            entries.append(owner.entry("remove", candidate.subject, []))
            await owner.sync()
            seq, digest = owner.fleet.head()
            # Non-auto_eligible request (e.g. remote push login / delegated device session) MUST NOT be auto-approved
            rows["non-auto"] = dict(candidate.subject, id="non-auto", name="new", head_seq=seq, head_hash=digest,
                                    auto_eligible=False)
            await owner.pending_requests()
            assert "non-auto" in rows
            del rows["non-auto"]
            # auto_eligible=True request MUST auto-approve even when legacy log had require_approval=True
            rows["automatic"] = dict(candidate.subject, id="automatic", name="new", head_seq=seq, head_hash=digest,
                                     auto_eligible=True)
            await owner.pending_requests()
            assert not rows
            assert entries[-1]["op"] == "add" and entries[-1]["scopes"] == ["read", "operate"]
            assert owner.fleet.member_scope_for_device(candidate.access.public_key, owner.access.device_id) == "operate"

    asyncio.run(run())


def test_auto_join_rechecks_after_desktop_delay_and_syncs_on_conflict(tmp_path, monkeypatch):
    from unittest.mock import AsyncMock
    from fastapi import HTTPException

    async def run():
        async with app_at(tmp_path / "auto", monkeypatch) as app:
            c = app.state.pca.connector
            c.cloud["account_id"] = "fleet"
            c.fleet.verify_and_append([c.entry("genesis", c.subject, ["read", "operate"])])
            seq, digest = c.fleet.head()
            row = dict(id="r", head_seq=seq, head_hash=digest, public_key=p.b64e(bytes(32)),
                       kind="client", name="web", platform="web", auto_eligible=True)
            queue = AsyncMock(side_effect=[{"requests": [row]}, {"requests": []},
                                           {"requests": [row]}, {"requests": [row]}])
            monkeypatch.setattr(c, "api", queue)
            monkeypatch.setattr(c, "sync", AsyncMock())
            monkeypatch.setattr("core.connector.platform.system", lambda: "Darwin")
            sleep = AsyncMock()
            monkeypatch.setattr("core.connector.asyncio.sleep", sleep)
            resolve = AsyncMock(side_effect=HTTPException(409))
            monkeypatch.setattr("core.connector.resolve_add", resolve)
            await c.pending_requests()
            resolve.assert_not_called()
            await c.pending_requests()
            resolve.assert_awaited_once_with(c, row, ["read", "operate"], "*")
            assert c.sync.await_count == 3 and sleep.await_count == 2

    asyncio.run(run())


def test_cli_login_completes_pin6_challenge(tmp_path, monkeypatch):
    import hashlib
    import time

    from core.fleet import verify_pin6_response

    async def run():
        async with AsyncExitStack() as stack:
            apps = [await stack.enter_async_context(app_at(tmp_path / n, monkeypatch)) for n in ("owner", "cli")]
            owner, candidate = [app.state.pca.connector for app in apps]
            owner.cloud["account_id"] = "account"
            genesis = owner.entry("genesis", owner.subject, ["read", "operate"])
            owner.fleet.verify_and_append([genesis])
            set_pol = owner.entry("set-policy", require_approval=True)
            owner.fleet.verify_and_append([set_pol])
            entries = [genesis, set_pol]
            head_seq, head_hash = owner.fleet.head()
            nonce = p.b64e(os.urandom(16))
            expected_pin = "042916"
            req_row = {}

            def handle(req):
                body = json.loads(req.content or "{}")
                path = req.url.path
                if path.endswith("/start"):
                    return httpx.Response(200, json=dict(
                        device_code="dc", user_code="UC", verification_uri_complete="https://e/d",
                        expires_in=60, interval=0,
                    ))
                if path.endswith("/token"):
                    return httpx.Response(200, json=dict(
                        access_token="at", refresh_token="rt", account={"id": "account"},
                    ))
                if path.endswith("/log") and req.method == "GET":
                    since = int(req.url.params["since"])
                    return httpx.Response(200, json=dict(
                        entries=entries[since + 1:],
                        head_seq=len(entries) - 1,
                        head_hash=hashlib.sha256(p.jcs_bytes(entries[-1])).hexdigest(),
                    ))
                if path.endswith("/requests") and req.method == "POST":
                    assert body.get("supports_pin6") is True
                    req_row.update(
                        body,
                        id="req-cli-pin6",
                        approver_public_key=owner.access.public_key,
                        challenge_nonce=nonce,
                        challenge_mode="pin6",
                        verify_attempts=0,
                        response_proof=None,
                        expires_at=int(time.time()) + 300,
                    )
                    return httpx.Response(200, json={"request_id": "req-cli-pin6", "expires_at": req_row["expires_at"]})
                if path.endswith("/requests") and req.method == "GET":
                    return httpx.Response(200, json={"requests": [req_row] if req_row else []})
                if path.endswith("/respond") and req.method == "POST":
                    req_row["verify_attempts"] += 1
                    ok = verify_pin6_response(
                        "req-cli-pin6",
                        p.b64d(candidate.access.public_key),
                        p.b64d(owner.access.public_key),
                        head_seq,
                        head_hash,
                        p.b64d(nonce),
                        expected_pin,
                        body["pin_tag"],
                        body["sig"],
                        body["attempt"],
                    )
                    if ok:
                        add = owner.entry("add", candidate.subject, ["read", "operate"])
                        owner.fleet.verify_and_append([add])
                        entries.append(add)
                        req_row.clear()
                    else:
                        req_row["response_proof"] = None
                    return httpx.Response(200, json={"ok": True, "attempt": req_row.get("verify_attempts", 2)})
                return httpx.Response(200, json={})

            await candidate.http.aclose()
            candidate.http = httpx.AsyncClient(transport=httpx.MockTransport(handle))
            monkeypatch.setattr(candidate, "start", lambda: None)
            inputs = iter(["111111", "042 916"])
            monkeypatch.setattr("builtins.input", lambda _prompt="": next(inputs))
            real_sleep = asyncio.sleep
            monkeypatch.setattr("core.connector.asyncio.sleep", lambda _s: real_sleep(0))
            st = await cli(candidate, SimpleNamespace(action="login", control_plane="https://example.org"))
            assert st["logged_in"] is True
            assert candidate.fleet.member_scope_for_device(candidate.access.public_key, owner.access.device_id) == "operate"

    asyncio.run(asyncio.wait_for(run(), 10))


def test_cli_login_qr_fallback_approved_by_approver(tmp_path, monkeypatch, capsys):
    import hashlib
    import re
    import time

    from core.connector import approve, challenge

    async def run():
        async with AsyncExitStack() as stack:
            apps = [await stack.enter_async_context(app_at(tmp_path / n, monkeypatch)) for n in ("owner", "cli")]
            owner, candidate = [app.state.pca.connector for app in apps]
            owner.cloud["account_id"] = "account"
            genesis = owner.entry("genesis", owner.subject, ["read", "operate"])
            owner.fleet.verify_and_append([genesis])
            set_pol = owner.entry("set-policy", require_approval=True)
            owner.fleet.verify_and_append([set_pol])
            entries = [genesis, set_pol]
            req_row = {}

            def handle(req):
                body = json.loads(req.content or "{}")
                path = req.url.path
                if path.endswith("/start"):
                    return httpx.Response(200, json=dict(
                        device_code="dc", user_code="UC", verification_uri_complete="https://e/d",
                        expires_in=60, interval=0,
                    ))
                if path.endswith("/token"):
                    return httpx.Response(200, json=dict(
                        access_token="at", refresh_token="rt", account={"id": "account"},
                    ))
                if path.endswith("/log") and req.method == "GET":
                    since = int(req.url.params["since"])
                    return httpx.Response(200, json=dict(
                        entries=entries[since + 1:],
                        head_seq=len(entries) - 1,
                        head_hash=hashlib.sha256(p.jcs_bytes(entries[-1])).hexdigest(),
                    ))
                if path.endswith("/requests") and req.method == "POST":
                    req_row.update(body, id="req-cli-qr", expires_at=int(time.time()) + 300)
                    return httpx.Response(200, json={"request_id": "req-cli-qr", "expires_at": req_row["expires_at"]})
                if path.endswith("/requests") and req.method == "GET":
                    return httpx.Response(200, json={"requests": [req_row] if req_row else []})
                if path.endswith("/challenge") and req.method == "POST":
                    req_row.update(
                        challenge_nonce=body["challenge_nonce"],
                        approver_public_key=body["approver_public_key"],
                        challenge_mode=body.get("mode", "qr"),
                    )
                    return httpx.Response(200, json={"ok": True})
                if path.endswith("/resolve") and req.method == "POST":
                    entries.append(body["fleet_entry"])
                    req_row.clear()
                    return httpx.Response(200, json={"ok": True})
                return httpx.Response(200, json={})

            for c in (owner, candidate):
                await c.http.aclose()
                c.http = httpx.AsyncClient(transport=httpx.MockTransport(handle))
                monkeypatch.setattr(c, "start", lambda: None)
            real_sleep = asyncio.sleep
            monkeypatch.setattr("core.connector.asyncio.sleep", lambda _s: real_sleep(0.01))

            login_task = asyncio.create_task(
                cli(candidate, SimpleNamespace(action="login", control_plane="https://example.org"))
            )
            while not req_row:
                await real_sleep(0.01)
            await challenge(owner, "req-cli-qr")
            st = await login_task
            assert st["logged_in"] is True
            out = capsys.readouterr().out
            m = re.search(r"\b([0-9A-Z]{4}-[0-9A-Z]{4})\b", out)
            assert m, f"Expected 8-char confirmation code in CLI output, got: {out!r}"
            await approve(owner, "req-cli-qr", {"code": m.group(1), "scopes": ["read", "operate"]})
            assert owner.fleet.member_scope_for_device(candidate.access.public_key, owner.access.device_id) == "operate"

    asyncio.run(asyncio.wait_for(run(), 10))


def test_incoming_tunnel_uses_fleet_label_and_revoke_preserves_metadata(tmp_path, monkeypatch):
    from unittest.mock import AsyncMock

    async def run():
        async with AsyncExitStack() as stack:
            apps = [await stack.enter_async_context(app_at(tmp_path / n, monkeypatch)) for n in ("mac", "vps")]
            mac, vps = [app.state.pca.connector for app in apps]
            mac.access.name = "黄十七的Mac mini"
            vps.access.name = "greencloud.vps.bbfss.net"
            mac.cloud["account_id"] = vps.cloud["account_id"] = "acct"

            genesis = mac.entry("genesis", mac.subject, ["read", "operate"])
            mac.fleet.verify_and_append([genesis])
            add_vps = mac.entry("add", vps.subject, ["read", "operate"])
            mac.fleet.verify_and_append([add_vps])

            # Seed a legacy hex-fingerprint session label and verify refresh heals it
            hex_fp = fingerprint(vps.access.public_key)
            mac.access.session_for_key(vps.access.public_key, hex_fp, "operate")
            assert mac.access.sessions()[0]["client_label"] == hex_fp

            # incoming() resolves real peer_label (never hex fingerprint)
            fake_hs = SimpleNamespace(peer_public_key=vps.access.public_key, peer_scope="operate")
            fake_channel = SimpleNamespace(encrypt=lambda b: b, close=lambda: None)
            link = mac.incoming(fake_hs, fake_channel, AsyncMock())
            await link.close()
            assert mac.access.sessions()[0]["client_label"] == "greencloud.vps.bbfss.net"

            # revoke writes real label and platform into Fleet Log remove entry
            captured = []

            async def fake_api(method, path, body=None):
                if method == "POST" and path.endswith("/log"):
                    captured.append(body)
                    return {"head_seq": body["seq"], "head_hash": "0" * 64}
                return {}

            monkeypatch.setattr(mac, "api", fake_api)
            monkeypatch.setattr(mac, "sync", AsyncMock())
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=apps[0], client=("127.0.0.1", 50000)),
                base_url="http://127.0.0.1:8787",
            ) as client:
                res = await client.post(f"/api/fleet/members/{hex_fp}/revoke")
            assert res.status_code == 200
            assert captured and captured[0]["op"] == "remove"
            assert captured[0]["subject"]["label"] == "greencloud.vps.bbfss.net"
            assert captured[0]["subject"]["platform"] != "unknown"

    asyncio.run(run())


def test_fleet_endpoints_and_signed_inline_rename(tmp_path, monkeypatch):
    async def run():
        async with AsyncExitStack() as stack:
            apps = [await stack.enter_async_context(app_at(tmp_path / n, monkeypatch)) for n in ("mac", "vps")]
            mac, vps = [app.state.pca.connector for app in apps]
            mac.access.name = "黄十七的Mac mini"
            vps.access.name = "greencloud.vps.bbfss.net"
            mac.cloud["account_id"] = vps.cloud["account_id"] = "acct"

            genesis = mac.entry("genesis", mac.subject, ["read", "operate"])
            mac.fleet.verify_and_append([genesis])
            add_vps = mac.entry("add", vps.subject, ["read", "operate"])
            mac.fleet.verify_and_append([add_vps])

            vps_fp = fingerprint(vps.access.public_key)
            # Legacy hex session label exists before endpoints fetch
            mac.access.session_for_key(vps.access.public_key, vps_fp, "operate")
            assert mac.access.sessions()[0]["client_label"] == vps_fp

            endpoints_payload = [
                {
                    "key_fp": vps_fp,
                    "public_key": vps.access.public_key,
                    "device_id": vps.access.device_id,
                    "role": "server",
                    "name": "香港客服机",
                    "reported_name": "greencloud.vps.bbfss.net",
                    "custom_name": "香港客服机",
                    "name_rev": 1,
                    "platform": "linux",
                    "scopes": ["read", "operate"],
                    "targets": "*",
                    "online": True,
                    "connections": 1,
                    "status": "online",
                    "last_seen_at": 123,
                }
            ]
            verified_sig = False

            async def fake_api(method, path, body=None):
                nonlocal verified_sig
                if method == "GET" and path == "/api/cp/endpoints":
                    return {"endpoints": endpoints_payload}
                if method == "PATCH" and path == f"/api/cp/endpoints/{vps_fp}/name":
                    msg = p.DOMAIN_ENDPOINT_RENAME + p.jcs_bytes(
                        {
                            "account_id": "acct",
                            "base_rev": body["base_rev"],
                            "custom_name": body["custom_name"],
                            "fp": vps_fp,
                            "ts": body["ts"],
                        }
                    )
                    Ed25519PublicKey.from_public_bytes(p.b64d(body["signer"])).verify(p.b64d(body["sig"]), msg)
                    verified_sig = True
                    endpoints_payload[0]["name"] = body["custom_name"]
                    endpoints_payload[0]["custom_name"] = body["custom_name"]
                    endpoints_payload[0]["name_rev"] = 2
                    return {
                        "ok": True,
                        "key_fp": vps_fp,
                        "custom_name": body["custom_name"],
                        "name_rev": 2,
                        "name": body["custom_name"],
                    }
                raise AssertionError(f"unexpected {method} {path}")

            monkeypatch.setattr(mac, "api", fake_api)
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=apps[0], client=("127.0.0.1", 50000)),
                base_url="http://127.0.0.1:8787",
            ) as client:
                r1 = await client.get("/api/fleet/endpoints")
                assert r1.status_code == 200
                assert r1.json()["endpoints"][0]["name"] == "香港客服机"
                # Session label healed from hex fingerprint to custom name
                assert mac.access.sessions()[0]["client_label"] == "香港客服机"

                r2 = await client.patch(
                    f"/api/fleet/endpoints/{vps_fp}/name",
                    json={"custom_name": "备用客服机", "base_rev": 1},
                )
                assert r2.status_code == 200
                assert verified_sig is True
                assert r2.json()["name"] == "备用客服机"
                assert mac.peer_label(vps.access.public_key) == "备用客服机"

            # Receiving fleet.endpoint_updated room notice refreshes local endpoint name cache & session labels
            await mac.message(json.dumps({"type": "fleet.endpoint_updated", "key_fp": vps_fp, "name": "最终主机名", "name_rev": 3}))
            assert mac.peer_label(vps.access.public_key) == "最终主机名"
            assert mac.access.sessions()[0]["client_label"] == "最终主机名"

    asyncio.run(run())


def test_verified_removal_proof_stops_channels_and_lan_guest_proxy_with_global_kick(tmp_path, monkeypatch):
    import hashlib
    from unittest.mock import MagicMock
    from fastapi import HTTPException

    async def run():
        async with pair(tmp_path, monkeypatch) as (host, vps, loopback_http, prefix):
            # 1. Upgraded temporary LAN guest (read-only) paired onto host sees account devices and proxies read requests to VPS
            pairing = (await loopback_http.post("/api/auth/pairings", json={"scopes": ["read"], "expires_in_seconds": 3600})).json()
            exchanged = (
                await loopback_http.post(
                    "/api/auth/pair",
                    json={"code": pairing["code"], "client_label": "财务室离线平板"},
                )
            ).json()
            guest_sid = exchanged["session_id"]
            guest_headers = {"Authorization": f"Bearer {exchanged['token']}"}

            # Simulate non-loopback LAN client
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=host.app, client=("192.168.31.88", 52000)),
                base_url="http://192.168.31.10:8787",
            ) as lan_http:
                # Seed host cached directory & endpoints so even offline LAN guest gets full account view
                host.cached_directory = [
                    {
                        "device_id": vps.access.device_id,
                        "public_key": vps.access.public_key,
                        "endpoint_fp": fingerprint(vps.access.public_key),
                        "kind": "device",
                        "name": "香港VPS",
                        "platform": "linux",
                        "capabilities": [],
                        "route_hints": [],
                        "online": True,
                        "last_seen_at": 100,
                    }
                ]
                host.cached_endpoints = [
                    {
                        "key_fp": fingerprint(vps.access.public_key),
                        "public_key": vps.access.public_key,
                        "device_id": vps.access.device_id,
                        "kind": "device",
                        "role": "server",
                        "name": "香港VPS",
                        "reported_name": "香港VPS",
                        "custom_name": None,
                        "name_rev": 0,
                        "platform": "linux",
                        "scopes": ["read", "operate"],
                        "targets": "*",
                        "online": True,
                        "connections": 1,
                        "status": "online",
                        "last_seen_at": 100,
                    }
                ]
                # Even if cloud API fails temporarily, LAN guest gets host's cached account-wide view
                async def fail_api(*_a, **_kw):
                    raise HTTPException(503, "offline")

                monkeypatch.setattr(host, "api", fail_api)
                dir_res = await lan_http.get("/api/fleet/directory", headers=guest_headers)
                assert dir_res.status_code == 200
                assert dir_res.json()["devices"][0]["name"] == "香港VPS"

                ep_res = await lan_http.get("/api/fleet/endpoints", headers=guest_headers)
                assert ep_res.status_code == 200
                assert ep_res.json()["endpoints"][0]["name"] == "香港VPS"

                # LAN guest can read VPS conversations, session scope, and mint host-local ticket & media for peer
                conv_res = await lan_http.get(
                    prefix + "/api/conversations",
                    headers={**guest_headers, "X-Target-Device-Id": vps.access.device_id},
                )
                assert conv_res.status_code == 200
                sess_res = await lan_http.get(
                    prefix + "/api/auth/session",
                    headers={**guest_headers, "X-Target-Device-Id": vps.access.device_id},
                )
                assert sess_res.status_code == 200 and sess_res.json()["scopes"] == ["read"]
                ticket_res = await lan_http.post(
                    prefix + "/api/auth/ticket",
                    headers={**guest_headers, "X-Target-Device-Id": vps.access.device_id},
                )
                assert ticket_res.status_code == 200 and ticket_res.json().get("ticket")
                media_res = await lan_http.post(
                    prefix + "/api/auth/media",
                    headers={**guest_headers, "X-Target-Device-Id": vps.access.device_id},
                )
                assert media_res.status_code == 200 and media_res.json().get("media")

                # Read-only LAN guest is blocked from mutating VPS (403) and blocked from management routes (403)
                assert (
                    await lan_http.post(
                        prefix + "/api/contacts",
                        json={"name": "nope"},
                        headers={**guest_headers, "X-Target-Device-Id": vps.access.device_id},
                    )
                ).status_code == 403
                assert (
                    await lan_http.get(
                        prefix + "/api/account/status",
                        headers={**guest_headers, "X-Target-Device-Id": vps.access.device_id},
                    )
                ).status_code == 403

                # 助理对话汇总了客户资料：只读访客经宿主代理也读不到（宿主对 VPS 有 operate 也不行）
                assert (
                    await lan_http.get(
                        prefix + "/api/assistant/messages",
                        headers={**guest_headers, "X-Target-Device-Id": vps.access.device_id},
                    )
                ).status_code == 403

                # Remote kick via AccountRoom fleet.lan_guest_revoked immediately revokes LAN guest
                await host.message(
                    json.dumps(
                        {
                            "type": "fleet.lan_guest_revoked",
                            "host_device_id": host.access.device_id,
                            "session_id": guest_sid,
                        }
                    )
                )
                assert (
                    await lan_http.get(
                        prefix + "/api/conversations",
                        headers={**guest_headers, "X-Target-Device-Id": vps.access.device_id},
                    )
                ).status_code == 401

            # 2. Verified removal proof stops external channels; plain errors / false proof NEVER stop channels
            stop_spy = MagicMock(return_value=1)
            monkeypatch.setattr(vps.state.channels, "stop_external_channels", stop_spy)
            vps.cloud["access_token"] = "tok-vps"
            vps.cloud["refresh_token"] = "ref-vps"

            # Case A: Cloud returns 500 -> MUST NOT stop channels or clear tokens
            vps.http = httpx.AsyncClient(
                transport=httpx.MockTransport(lambda _req: httpx.Response(500, json={"error": "boom"}))
            )
            assert await vps.check_removal_and_self_stop() is False
            stop_spy.assert_not_called()
            assert vps.cloud.get("access_token") == "tok-vps"

            # Case B: Cloud returns { removed: false } -> MUST NOT stop channels
            vps.http = httpx.AsyncClient(
                transport=httpx.MockTransport(lambda _req: httpx.Response(200, json={"removed": False}))
            )
            assert await vps.check_removal_and_self_stop() is False
            stop_spy.assert_not_called()

            # Case C: Cloud returns genuine signed remove entry -> verifies Ed25519 + hash chain, stops external channels!
            remove_entry = host.entry("remove", vps.subject, [])
            rem_hash = hashlib.sha256(p.jcs_bytes(remove_entry)).hexdigest()

            def proof_handler(req: httpx.Request):
                body = json.loads(req.content)
                msg = p.DOMAIN_REMOVAL_PROOF + p.jcs_bytes(
                    {
                        "account_id": body["account_id"],
                        "public_key": body["public_key"],
                        "since_seq": body["since_seq"],
                        "ts": body["ts"],
                    }
                )
                Ed25519PublicKey.from_public_bytes(p.b64d(body["public_key"])).verify(p.b64d(body["sig"]), msg)
                return httpx.Response(
                    200,
                    json={
                        "removed": True,
                        "head_seq": remove_entry["seq"],
                        "head_hash": rem_hash,
                        "entries": [{"seq": remove_entry["seq"], "entry": remove_entry}],
                    },
                )

            vps.http = httpx.AsyncClient(transport=httpx.MockTransport(proof_handler))
            assert await vps.check_removal_and_self_stop() is True
            stop_spy.assert_called_once()
            assert vps.cloud.get("revoked") is True
            assert "access_token" not in vps.cloud
            assert all(m["public_key"] != vps.access.public_key for m in vps.fleet.members())

    asyncio.run(asyncio.wait_for(run(), 15))


def test_desktop_local_token_peer_sse_with_remote_ticket_and_query_strip(tmp_path, monkeypatch):
    """桌面端通过 /api/peers/<vps>/api/events 携带 local_token（即便含远端 ticket）必须放行，且 local_token 绝不透传到远端。"""
    monkeypatch.setenv("PCA_LOCAL_TOKEN", "desk-local-secret-42")

    async def run():
        async with pair(tmp_path, monkeypatch) as (host, vps, loopback_http, prefix):
            # 1) 没有 local_token 且携带非本机 ticket -> 必须继续返回 403
            bad = await loopback_http.get(
                prefix + "/api/events",
                params={"ticket": "remote-vps-ticket", "target_device": vps.access.device_id},
            )
            assert bad.status_code == 403

            # 2) 携带正确 local_token + 远端 ticket 打开 SSE -> 必须放行 (200) 并正常推送事件
            path = prefix + "/api/events"
            seen_queries: list[str] = []
            orig_open = host.peer

            async def spy_peer(dev):
                link = await orig_open(dev)
                if not getattr(link.mux, "_pca_spied", False):
                    raw_open = link.mux.open

                    async def _open(meta):
                        seen_queries.append(meta.get("query", ""))
                        return await raw_open(meta)

                    link.mux.open = _open
                    link.mux._pca_spied = True
                return link

            monkeypatch.setattr(host, "peer", spy_peer)

            scope = dict(
                type="http",
                asgi={"version": "3.0", "spec_version": "2.3"},
                scheme="http",
                http_version="1.1",
                method="GET",
                path=path,
                root_path="",
                raw_path=path.encode(),
                query_string=f"ticket=remote-vps-ticket&local_token=desk-local-secret-42&target_device={vps.access.device_id}".encode(),
                headers=[],
                client=("127.0.0.1", 55432),
                server=("127.0.0.1", 8787),
            )
            incoming = asyncio.Queue()
            incoming.put_nowait({"type": "http.request", "body": b"", "more_body": False})
            statuses: list[int] = []
            chunks: list[bytes] = []

            async def send(message):
                if message["type"] == "http.response.start":
                    statuses.append(message["status"])
                elif message["type"] == "http.response.body" and message.get("body"):
                    chunks.append(message["body"])
                    incoming.put_nowait({"type": "http.disconnect"})

            await host.app(scope, incoming.get, send)
            assert statuses == [200]
            assert chunks == [b": connected\n\n"]
            # local_token 必须已被剥离，不得泄漏给远端 VPS
            assert seen_queries and "local_token" not in seen_queries[-1]

    asyncio.run(asyncio.wait_for(run(), 15))


def test_late_mux_headers_after_stream_cancel_keeps_tunnel_and_sse_alive(tmp_path, monkeypatch):
    """客户端在收到响应头前取消请求后，远端已在途的 MUX_HEADERS / MUX_DATA / MUX_END 到达不得击穿整条隧道与 SSE。"""

    async def run():
        async with pair(tmp_path, monkeypatch) as (a, b, http, prefix):
            # 1) 建立隧道并打开一条长期 SSE 流
            link = await a.peer(b.access.device_id)
            sse_stream = await link.mux.open(dict(method="GET", path="/api/events", query="", headers=[]))
            await sse_stream.frame(p.MUX_END)
            assert (await sse_stream.headers)["status"] == 200
            assert await sse_stream.read() == b": connected\n\n"

            # 2) 打开一条普通请求，在响应头到达前立即本地取消并移除流
            cancelled = await link.mux.open(dict(method="GET", path="/api/conversations", query="", headers=[]))
            cancelled_sid = cancelled.sid
            await cancelled.frame(p.MUX_END)
            await cancelled.release(cancel=True)

            # 3) 模拟远端在收到 MUX_CANCEL 之前已发出的 MUX_HEADERS + MUX_DATA + MUX_END 晚到
            await link.mux.feed(
                p.encode_mux_frame(p.MUX_HEADERS, cancelled_sid, p.jcs_bytes({"status": 200, "headers": []}))
            )
            await link.mux.feed(p.encode_mux_frame(p.MUX_DATA, cancelled_sid, b"[]"))
            await link.mux.feed(p.encode_mux_frame(p.MUX_END, cancelled_sid, b""))

            # 4) 整条隧道与 SSE 流必须依然存活且能继续收发事件与普通 HTTP 请求
            assert not link.channel.closed and not link.mux.closed
            b.state.store.publish({"type": "fleet.changed"})
            ev = await sse_stream.read()
            assert b"fleet.changed" in ev
            r = await http.get(prefix + "/api/env/info")
            assert r.status_code == 200 and r.json()["device_id"] == b.access.device_id
            await sse_stream.release(cancel=True)

    asyncio.run(asyncio.wait_for(run(), 15))


def test_expired_record_channel_transparently_rehandshakes_without_server_task_crash(tmp_path, monkeypatch):
    """RecordChannel 到达 1 小时上限后，proxy 必须自动重建隧道返回 200，且服务端不得残留未捕获任务异常。"""

    async def run():
        async with pair(tmp_path, monkeypatch) as (a, b, http, prefix):
            r1 = await http.get(prefix + "/api/env/info")
            assert r1.status_code == 200
            old_out = a.links[b.access.public_key, "room-out"]
            old_in = b.links[a.access.public_key, "room-in:" + fingerprint(a.access.public_key)]

            # 模拟双向 RecordChannel 到期（3600s）
            old_out.channel._started -= p.RECORD_MAX_AGE_SEC
            old_in.channel._started -= p.RECORD_MAX_AGE_SEC

            r2 = await http.get(prefix + "/api/env/info")
            assert r2.status_code == 200
            assert r2.json()["device_id"] == b.access.device_id
            new_out = a.links[b.access.public_key, "room-out"]
            assert new_out is not old_out
            assert old_out.channel.closed and old_out.mux.closed

    asyncio.run(asyncio.wait_for(run(), 15))


def test_mux_max_streams_overflow_resets_single_stream_and_preserves_tunnel():
    """服务端流数量达到上限时，仅对超出流返回 MUX_RESET(503)，不得击穿已有连接与其他流。"""

    async def run():
        gate = asyncio.Event()

        async def slow(stream, meta):
            await stream.frame(p.MUX_HEADERS, b'{"status":200,"headers":[]}')
            await gate.wait()
            await stream.frame(p.MUX_END)

        client = server = None
        client = MuxConnection(lambda raw: server.feed(raw))
        server = MuxConnection(lambda raw: client.feed(raw), slow)

        opened = [await client.open({"i": i}) for i in range(p.MUX_MAX_STREAMS)]
        # 等待所有 16 条流都在 server 上注册完毕
        await asyncio.sleep(0.02)
        assert len(server.streams) == p.MUX_MAX_STREAMS

        # 直接向 server 发送第 17 条 MUX_OPEN：server 应仅回 MUX_RESET，不抛异常、不断链
        overflow_sid = opened[-1].sid + 2
        resets: list[int] = []
        orig_client_feed = client.feed

        async def spy_feed(raw):
            kind, sid, _ = p.decode_mux_frame(raw)
            if kind == p.MUX_RESET:
                resets.append(sid)
                return
            await orig_client_feed(raw)

        client.feed = spy_feed
        await server.feed(p.encode_mux_frame(p.MUX_OPEN, overflow_sid, b"{}"))
        assert resets == [overflow_sid]
        assert not server.closed and len(server.streams) == p.MUX_MAX_STREAMS

        gate.set()
        for s in opened:
            assert (await s.headers)["status"] == 200
            assert await s.read() is None
            await s.release()
        await client.close()
        await server.close()

    asyncio.run(asyncio.wait_for(run(), 5))


def test_concurrent_mux_open_keeps_strictly_monotonic_stream_ids():
    """并发 open() 在发送锁竞争下必须严格按递增 stream_id 发出 MUX_OPEN，避免被对端判定为非法旧流。"""

    async def run():
        seen_sids: list[int] = []

        async def slow_send(raw):
            kind, sid, _ = p.decode_mux_frame(raw)
            if kind == p.MUX_OPEN:
                seen_sids.append(sid)
            await asyncio.sleep(0.005)

        mux = MuxConnection(slow_send)
        streams = await asyncio.gather(*[mux.open({"i": i}) for i in range(8)])
        assert seen_sids == sorted(seen_sids)
        assert len(set(seen_sids)) == 8
        for s in streams:
            await s.release()
        await mux.close()

    asyncio.run(asyncio.wait_for(run(), 5))


def test_room_notice_transient_http_error_does_not_crash_message_loop(tmp_path, monkeypatch):
    """控制面推送 fleet.updated / fleet.enroll_request 时若临时拉取失败，不得向上抛错导致 Room WebSocket 断连。"""

    async def run():
        async with app_at(tmp_path / "node", monkeypatch) as app:
            c = app.state.pca.connector

            async def boom(*_args, **_kwargs):
                raise httpx.ReadTimeout("transient cp timeout")

            monkeypatch.setattr(c, "sync", boom)
            monkeypatch.setattr(c, "pending_requests", boom)
            await c.message(json.dumps({"type": "fleet.updated", "head_seq": 1, "head_hash": "0" * 64}))
            await c.message(json.dumps({"type": "fleet.enroll_request", "request_id": "req-1"}))

    asyncio.run(asyncio.wait_for(run(), 10))


def test_direct_hint_kind_ranking_route_header_and_upgrade(tmp_path, monkeypatch):
    """_connect_direct_hints 支持 direct/tailscale/lan 并按速率排序，/api/peers 返回 X-PCA-Route-Kind 且支持房内后台升级直连。"""

    async def run():
        async with app_at(tmp_path / "host", monkeypatch) as host_app, app_at(tmp_path / "vps", monkeypatch) as vps_app:
            host, vps = host_app.state.pca.connector, vps_app.state.pca.connector
            host.cloud.update(account_id="acc-1", access_token="tok-h")
            vps.cloud.update(account_id="acc-1", access_token="tok-v")
            g = host.entry("genesis", host.subject, ["read", "operate"])
            host.fleet.verify_and_append([g])
            a = host.entry("add", vps.subject, ["read", "operate"])
            host.fleet.verify_and_append([a])
            vps.fleet.verify_and_append([g, a])

            # 1. Verify hint normalization accepts direct + tailscale + lan and ranks lan < tailscale < direct
            ranked = host._normalized_direct_hints([
                {"kind": "direct", "url": "https://vps.example.com/"},
                {"kind": "tailscale", "url": "https://vps.tail.ts.net"},
                {"kind": "lan", "url": "http://192.168.1.9:8787"},
            ])
            assert ranked == [
                ("lan", "ws://192.168.1.9:8787/api/tunnel"),
                ("tailscale", "wss://vps.tail.ts.net/api/tunnel"),
                ("direct", "wss://vps.example.com/api/tunnel"),
            ]

            # 2. Live direct tunnel using kind="direct" reports X-PCA-Route-Kind: direct and active_route
            import socket
            import uvicorn

            sock = socket.socket()
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
            sock.listen(5)
            config = uvicorn.Config(vps_app, host="127.0.0.1", port=port, lifespan="off", log_level="error")
            server = uvicorn.Server(config)
            srv_task = asyncio.create_task(server.serve(sockets=[sock]))
            try:
                while not server.started:
                    await asyncio.sleep(0.02)
                host.hints[vps.access.public_key] = [{"kind": "direct", "url": f"http://127.0.0.1:{port}"}]
                transport = httpx.ASGITransport(app=host_app, client=("127.0.0.1", 50000))
                async with httpx.AsyncClient(transport=transport, base_url="http://127.0.0.1:8787") as client:
                    res = await client.get(f"/api/peers/{vps.access.device_id}/api/env/info")
                    assert res.status_code == 200
                    assert res.headers.get("x-pca-route-kind") == "direct"
                    assert host.active_peer_route(vps.access.public_key)["kind"] == "direct"
            finally:
                server.should_exit = True
                await srv_task

    asyncio.run(asyncio.wait_for(run(), 15))


def test_ssh_tunnel_validation_access_control_and_cli_pair(tmp_path, monkeypatch):
    """SSH 隧道参数严格校验防选项注入、仅本机回环可管理，且 CLI pair 生成直连与云端托管配对链接。"""
    from core.connector import build_ssh_forward_argv, cli, validate_ssh_tunnel_params
    import pytest

    params = validate_ssh_tunnel_params(target="ubuntu@1.2.3.4", remote_port=8787, local_port=0, ssh_port=2222)
    argv = build_ssh_forward_argv(ssh_bin="/usr/bin/ssh", local_port=18787, **{k: v for k, v in params.items() if k != "local_port"})
    assert argv[:4] == ["/usr/bin/ssh", "-N", "-T", "-o"]
    assert "-L" in argv and "127.0.0.1:18787:127.0.0.1:8787" in argv
    assert argv[-2:] == ["--", "ubuntu@1.2.3.4"]

    for bad_target in ("-oProxyCommand=id", "user@host;id", "user@host foo", ""):
        with pytest.raises(ValueError):
            validate_ssh_tunnel_params(target=bad_target)
    with pytest.raises(ValueError):
        validate_ssh_tunnel_params(target="user@host", remote_port=70000)

    async def run():
        async with app_at(tmp_path / "node", monkeypatch) as app:
            c = app.state.pca.connector
            # Remote client without Bearer -> 401; remote client with valid Bearer -> 403 (loopback-only)
            code = c.access.create_pairing(SimpleNamespace(scopes=["operate"], expires_in_seconds=None))["code"]
            tok = c.access.exchange(SimpleNamespace(code=code, client_label="remote", scopes=None))["token"]
            remote_t = httpx.ASGITransport(app=app, client=("192.0.2.5", 50000))
            async with httpx.AsyncClient(transport=remote_t, base_url="http://192.0.2.5:8787") as remote_http:
                assert (await remote_http.get("/api/ssh-tunnels")).status_code == 401
                assert (await remote_http.get("/api/ssh-tunnels", headers={"Authorization": f"Bearer {tok}"})).status_code == 403
                assert (await remote_http.post("/api/ssh-tunnels", json={"target": "u@h"}, headers={"Authorization": f"Bearer {tok}"})).status_code == 403
            local_t = httpx.ASGITransport(app=app, client=("127.0.0.1", 50000))
            async with httpx.AsyncClient(transport=local_t, base_url="http://127.0.0.1:8787") as local_http:
                assert (await local_http.get("/api/ssh-tunnels")).json() == {"tunnels": []}
                assert (await local_http.post("/api/ssh-tunnels", json={"target": "-oBad=1"})).status_code == 400

            # CLI `pair` emits both direct pairing_url and hosted_pairing_url for HTTPS URLs
            monkeypatch.setattr("core.connector.print_qr", lambda _text: None)
            args = SimpleNamespace(
                action="pair",
                control_plane=None,
                url="https://vps.tailnet.ts.net/",
                tailscale=False,
                scopes="operate",
                ttl=3600,
            )
            out = await cli(c, args)
            assert out["url"] == "https://vps.tailnet.ts.net"
            assert out["pairing_url"].startswith("https://vps.tailnet.ts.net/#pair=")
            assert out["hosted_pairing_url"].startswith(f"{c.cp}/?pair_host=https%3A%2F%2Fvps.tailnet.ts.net#pair=")
            assert out["scopes"] == ["read", "operate"]

    asyncio.run(asyncio.wait_for(run(), 10))


