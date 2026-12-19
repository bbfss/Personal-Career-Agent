import base64
import json
import os
import socket
import stat
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager

import httpx
import pytest
import uvicorn
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from fastapi.testclient import TestClient

from core import access
from core.access import DeviceAccess
from core.server import create_app
from core.store import Store

LOCAL = ("127.0.0.1", 50000)
REMOTE = ("192.0.2.1", 50000)


@pytest.fixture
def app(tmp_path, monkeypatch):
    monkeypatch.setenv("PCA_DEMO_PRESET", "rider")
    monkeypatch.setenv("PCA_WORKSPACE", str(tmp_path / "workspace"))
    monkeypatch.setenv("PCA_DB", str(tmp_path / "console.db"))
    monkeypatch.setenv("PCA_DEVICE_DIR", str(tmp_path / "device"))
    monkeypatch.setenv("PCA_EVENT_BUFFER_SIZE", "3")
    monkeypatch.setenv("PCA_DEVICE_NAME", "测试设备")
    return create_app()


@pytest.fixture
def clients(app):
    with TestClient(app, client=LOCAL) as local:
        remote = TestClient(app, client=REMOTE)
        try:
            yield local, remote
        finally:
            remote.close()


def pairing(local, scope):
    response = local.post("/api/auth/pairings", json={"scopes": [scope]})
    assert response.status_code == 200
    return response.json()["code"]


def pair(remote, code, scopes=None):
    return remote.post("/api/auth/pair", json={"code": code, "client_label": "phone", "scopes": scopes})


def bearer(session):
    return {"Authorization": "Bearer " + session["token"]}


def test_identity_concurrent_first_start_and_restart(tmp_path):
    folder = tmp_path / "device"
    with ThreadPoolExecutor(8) as pool:
        instances = list(pool.map(lambda _: DeviceAccess(folder), range(16)))
    restarted = DeviceAccess(folder)
    assert uuid.UUID(restarted.device_id).version == 4
    assert {(d.device_id, d.public_key) for d in instances} == {(restarted.device_id, restarted.public_key)}
    if os.name == "posix":
        assert stat.S_IMODE(restarted.path.stat().st_mode) == 0o600
    with restarted.transaction(write=False) as db:
        [(raw,)] = db.execute("SELECT private_key FROM identity")
    key = Ed25519PrivateKey.from_private_bytes(raw)
    assert key.public_key().public_bytes_raw() == base64.b64decode(restarted.public_key)


def test_device_directory_outside_served_roots(app, tmp_path, monkeypatch):
    monkeypatch.setenv("PCA_DEVICE_DIR", str(tmp_path / "workspace" / "files" / ".device"))
    with pytest.raises(ValueError, match="PCA_DEVICE_DIR"), TestClient(app):
        pass


def test_api_coverage_and_direct_peer(app):
    @app.post("/api/new-feature")
    def new_feature():
        return True

    with TestClient(app, client=LOCAL) as local:
        remote = TestClient(app, client=REMOTE)
        info = remote.get("/api/env/info").json()
        assert set(info) == {"device_id", "name", "public_key", "version", "capabilities", "epoch", "platform",
                             "access", "lan_pairing", "workspace_name"}
        assert "boss_feed_v1" in info["capabilities"]
        assert "assistant_v1" in info["capabilities"]
        assert info["name"] == "测试设备" and info["epoch"] == app.state.pca.store.epoch
        assert local.get("/api/health").status_code == 200
        assert TestClient(app, client=("::1", 1234)).get("/api/health").status_code == 200
        for header in ("Forwarded", "X-Forwarded-For"):
            for value in ("", "127.0.0.1"):
                assert local.get("/api/health", headers={header: value}).status_code == 401
        for path, methods in app.openapi()["paths"].items():
            for method in methods:
                if (method, path) in {
                    ("get", "/api/env/info"),
                    ("post", "/api/auth/pair"),
                    ("post", "/api/auth/pair-requests"),
                    ("post", "/api/auth/pair-requests/{request_id}/poll"),
                }:
                    continue
                if path == "/api/channels/{account_id}/webhook":
                    continue
                assert remote.request(method, path).status_code == 401, (method, path)
        assert remote.get("/").status_code != 401
        assert local.post("/api/auth/ticket").status_code == 401


@pytest.mark.parametrize(("system", "expected"), [
    ("Darwin", "mac"), ("Windows", "windows"), ("Linux", "linux"), ("FreeBSD", "freebsd"), ("", "unknown"),
])
def test_env_platform(clients, monkeypatch, system, expected):
    _, remote = clients
    monkeypatch.setattr(access.platform, "system", lambda: system)
    assert remote.get("/api/env/info").json()["platform"] == expected


def test_env_access_and_workspace(clients, monkeypatch):
    local, remote = clients
    monkeypatch.delenv("PCA_WORKSPACE_NAME", raising=False)
    local_res = local.get("/api/env/info")
    assert local_res.headers["cache-control"] == "no-store"
    info = local_res.json()
    assert info["access"] == "open"
    assert info["lan_pairing"] is True
    assert info["workspace_name"] == "骑手招聘"
    config = local.get("/api/workspace").json()
    assert local.patch("/api/workspace", json={"revision": config["revision"], "name": "上海"}).status_code == 200
    remote_res = remote.get("/api/env/info")
    assert remote_res.headers["cache-control"] == "no-store"
    info = remote_res.json()
    assert info["workspace_name"] is None
    session = pair(remote, pairing(local, "read")).json()
    assert remote.get("/api/env/info", headers=bearer(session)).json()["workspace_name"] == "上海"
    assert remote.get("/api/workspace", headers=bearer(session)).status_code == 200
    assert remote.patch("/api/workspace", headers=bearer(session), json={}).status_code == 403
    assert info["access"] == "token-required"
    for header in ({"Authorization": ""}, {"Origin": "https://other.example"}, {"Forwarded": "for=localhost"}):
        assert local.get("/api/env/info", headers=header).json()["access"] == "token-required"


def test_auth_failure_cache_headers(clients):
    local, remote = clients
    for response, status in (
        (remote.get("/api/auth/session"), 401),
        (remote.get("/api/health"), 401),
        (local.post("/api/auth/pair", headers={"Origin": "https://other.example"}), 403),
        (remote.post("/api/inbound", headers=bearer(pair(remote, pairing(local, "read")).json())), 403),
    ):
        assert response.status_code == status
        assert response.headers["Cache-Control"] == "no-store"


def test_spa_missing_static_files(clients, monkeypatch, tmp_path):
    dist = tmp_path / "ui"
    dist.mkdir()
    (dist / "index.html").write_text("entry")
    (dist / "script.js").write_text("script")
    monkeypatch.setenv("PCA_WEB_DIST", str(dist))
    local, _ = clients
    assert local.get("/script.js").text == "script"
    assert local.get("/account/settings").text == "entry"
    for path in ("assets/missing", "chunk.js", "app.mjs", "theme.css", "icon.png", "photo.jpg",
                 "photo.jpeg", "image.webp", "icons/i.svg", "favicon.ico", "font.woff", "font.woff2",
                 "data.json", "assets.js.map"):
        assert local.get("/" + path).status_code == 404


def test_auth_session_endpoint(clients):
    local, remote = clients
    path = "/api/auth/session"
    assert local.get(path).json() == {"session_id": None, "scopes": ["read", "operate"]}
    assert remote.get(path).status_code == 401
    for level, expected in (("read", ["read"]), ("operate", ["read", "operate"])):
        session = pair(remote, pairing(local, level)).json()
        auth = bearer(session)
        assert remote.get(path, headers=auth).json() == {"session_id": session["session_id"], "scopes": expected}
        # 即使走 loopback（例如本机多实例或 SSH 端口转发），显式携带 Bearer 时必须按凭据本身鉴权，不得提权为免鉴权 operate
        assert local.get(path, headers=auth).json() == {"session_id": session["session_id"], "scopes": expected}
        if level == "read":
            assert local.post("/api/inbound", headers=auth, json={"name": "x", "text": "hi"}).status_code == 403
        media = remote.post("/api/auth/media", headers=auth).json()["media"]
        assert remote.get(path, params={"media": media}).status_code == 401
    # loopback 上携带空/无效/已吊销 Bearer 不得回退为免鉴权；无 Origin 回环直连与 CORS 预检保持正常
    assert local.get(path, headers={"Authorization": ""}).status_code == 401
    assert local.get(path, headers={"Authorization": "Bearer invalid-token"}).status_code == 401
    assert local.get(path, headers={"Origin": ""}).json() == {"session_id": None, "scopes": ["read", "operate"]}
    # X-Target-Device-Id（请求头）与 target_device（下载/SSE 查询参数）不匹配时直接返回 421，不触发回环放行或写入
    real_id = local.get("/api/env/info").json()["device_id"]
    assert local.get(path, headers={"X-Target-Device-Id": real_id}).status_code == 200
    assert local.get(path, headers={"X-Target-Device-Id": "other-device"}).status_code == 421
    assert local.post("/api/inbound", headers={"X-Target-Device-Id": "other-device"}, json={"name": "x", "text": "hi"}).status_code == 421
    assert local.get("/api/contacts/demo-r001/export", params={"target_device": real_id}).status_code == 200
    assert local.get("/api/contacts/demo-r001/export", params={"target_device": "other-device"}).status_code == 421
    assert local.get("/api/events", params={"target_device": "other-device"}).status_code == 421
    preflight = remote.options(path, headers={"Origin": "https://evil.example", "Access-Control-Request-Method": "GET", "Access-Control-Request-Headers": "authorization, x-target-device-id"})
    assert preflight.status_code == 200 and preflight.headers["access-control-allow-origin"] == "https://evil.example"


def test_narrowing_sessions_and_read_only_messages(clients):
    local, remote = clients
    code = pairing(local, "read")
    assert pair(remote, code, ["operate"]).status_code == 403
    session = pair(remote, code).json()
    auth = bearer(session)
    assert session["scopes"] == ["read"]
    assert pair(remote, code).status_code == 401
    assert pair(remote, pairing(local, "operate"), ["read"]).json()["scopes"] == ["read"]
    assert remote.get("/api/boss/feed", headers=auth).status_code == 200
    for method in ("GET", "POST", "DELETE"):
        assert remote.request(method, "/api/assistant/messages", headers=auth, json={"text": "问"}).status_code == 403
    for path in ("/api/auth/pairings", "/api/inbound", "/api/boss/acks"):
        assert remote.post(path, headers=auth).status_code == 403
    assert remote.get("/api/plugins/oauth/callback", headers=auth).status_code == 403
    # Webhook 不走 Bearer：无凭据的外部平台回调能到达渠道驱动（此处账号不存在）
    assert remote.post("/api/channels/x/webhook").status_code not in {401, 403}
    rows = remote.get("/api/auth/sessions", headers=auth).json()
    assert all(set(r) == {"id", "client_label", "scopes", "created_at", "last_used_at"} for r in rows)
    assert session["token"].encode() not in local.app.state.pca.access.path.read_bytes()
    cid = "demo-r001"
    store = local.app.state.pca.store
    store.add_message(cid, "customer", "你好")
    assert remote.get(f"/api/contacts/{cid}/messages", headers=auth).status_code == 200
    assert store.conversation(cid)["unread"] > 0
    operator = pair(remote, pairing(local, "operate")).json()
    assert remote.post("/api/auth/pairings", headers=bearer(operator), json={"scopes": ["read"]}).status_code == 200
    assert remote.delete("/api/auth/sessions/" + session["session_id"], headers=bearer(operator)).status_code == 204
    assert remote.get("/api/health", headers=auth).status_code == 401


def test_expiry_and_restart(app, monkeypatch):
    now = 1_000_000
    monkeypatch.setattr(access, "time", lambda: now)
    with TestClient(app, client=LOCAL) as local:
        stale = pairing(local, "read")
        now += 600
        assert pair(local, stale).status_code == 401
        code = pairing(local, "operate")
        session = pair(local, pairing(local, "read")).json()
        old_epoch = local.get("/api/env/info").json()["epoch"]
    with TestClient(create_app(), client=REMOTE) as remote:
        assert remote.get("/api/env/info").json()["epoch"] != old_epoch
        assert pair(remote, code).status_code == 200
        now += access.SESSION_TTL - 1
        assert remote.get("/api/health", headers=bearer(session)).status_code == 200
        now += access.SESSION_TTL - 1
        ticket = remote.post("/api/auth/ticket", headers=bearer(session)).json()["ticket"]
        now += 60
        assert remote.get("/api/events", params={"ticket": ticket}).status_code == 401
        now += access.SESSION_TTL - 60
        assert remote.get("/api/health", headers=bearer(session)).status_code == 401


def test_pairing_atomic_across_connections(clients):
    local, remote = clients
    code = pairing(local, "operate")
    assert code.encode() not in local.app.state.pca.access.path.read_bytes()
    with ThreadPoolExecutor(4) as pool:
        results = list(pool.map(lambda _: pair(remote, code).status_code, range(4)))
    assert sorted(results) == [200, 401, 401, 401]


def test_worker_publish_order_and_replay(monkeypatch):
    monkeypatch.setenv("PCA_EVENT_BUFFER_SIZE", "10")
    store = Store(":memory:")
    observed = []
    unsub = store.subscribe(observed.append)
    with ThreadPoolExecutor(4) as pool:
        list(pool.map(lambda i: store.publish({"type": "item", "i": i}), range(100)))
    unsub()
    assert [e["seq"] for e in observed] == list(range(1, 101))
    assert {e["epoch"] for e in observed} == {store.epoch}
    assert store.events_since(f"{store.epoch}:90") == observed[-10:]
    for cursor in ("old:99", f"{store.epoch}:89", f"{store.epoch}:101", "broken"):
        assert store.events_since(cursor) == [{"type": "resync", "seq": 100, "epoch": store.epoch}]


@contextmanager
def live_server(app):
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        server = uvicorn.Server(uvicorn.Config(app, log_level="error", access_log=False))
        thread = threading.Thread(target=server.run, kwargs={"sockets": [sock]}, daemon=True)
        thread.start()
        try:
            deadline = time.monotonic() + 5
            while not server.started and thread.is_alive() and time.monotonic() < deadline:
                time.sleep(0.01)
            assert server.started
            yield f"http://127.0.0.1:{sock.getsockname()[1]}"
        finally:
            server.should_exit = True
            thread.join(5)
            assert not thread.is_alive()


def test_eventsource_resume_live_revoke_and_resync(app, monkeypatch):
    monkeypatch.setattr("core.server.HEARTBEAT", 0.1)
    with live_server(app) as url, httpx.Client(base_url=url, trust_env=False) as client:
        code = pairing(client, "read")
        session = pair(client, code).json()
        auth = {**bearer(session), "Forwarded": "for=client"}
        ticket = client.post("/api/auth/ticket", headers=auth).json()["ticket"]
        store = app.state.pca.store
        first = store.event_cursor()
        store.publish({"type": "before"})
        with client.stream("GET", "/api/events", params={"ticket": ticket, "since": "ignored"},
                           headers={"Last-Event-ID": first, "Forwarded": "for=client"}) as stream:
            assert stream.status_code == 200
            lines = stream.iter_lines()
            assert next(lines) == ": connected" and next(lines) == ""
            for kind in ("before", "after"):
                if kind == "after":
                    store.publish({"type": kind})
                assert next(lines) == "id: " + store.event_cursor()
                assert json.loads(next(lines).removeprefix("data: "))["type"] == kind
                assert next(lines) == ""
            assert client.get("/api/events", params={"ticket": ticket}, headers=auth).status_code == 401
            assert client.delete("/api/auth/sessions/" + session["session_id"]).status_code == 204
            store.publish({"type": "revoked"})
            assert all(not line.startswith("data:") for line in lines)
        with client.stream("GET", "/api/events", params={"since": "old:1"}) as stream:
            lines = stream.iter_lines()
            assert next(lines) == ": connected" and next(lines) == ""
            assert next(lines) == "id: " + store.event_cursor()
            assert json.loads(next(lines).removeprefix("data: "))["type"] == "resync"
        assert client.get("/api/events", params={"token": session["token"]},
                          headers={"Forwarded": "for=client"}).status_code == 401


def test_pairing_defaults_to_operate(clients):
    local, remote = clients
    code = local.post("/api/auth/pairings").json()
    assert code["scopes"] == ["read", "operate"]
    session = pair(remote, code["code"]).json()
    assert session["scopes"] == ["read", "operate"]


def test_foreign_origin_needs_bearer_even_on_loopback(clients):
    local, remote = clients
    evil = {"Origin": "https://evil.example"}
    assert local.get("/api/health", headers=evil).status_code == 401
    assert local.post("/api/auth/pairings", headers=evil).status_code == 403
    session = pair(remote, pairing(local, "operate")).json()
    auth = {**evil, **bearer(session)}
    res = local.get("/api/health", headers=auth)
    assert res.status_code == 200 and res.headers["access-control-allow-origin"] == "https://evil.example"
    assert local.post("/api/auth/pairings", headers=auth).status_code == 200


def test_network_setting(clients, monkeypatch):
    local, remote = clients
    assert local.get("/api/env/network").json()["lan"] is False
    assert remote.get("/api/env/network").status_code == 401
    monkeypatch.setenv("PCA_BIND_HOST", "0.0.0.0")
    body = local.put("/api/env/network", json={"lan": True}).json()
    assert body["lan"] is True and body["listening"] is True


def test_media_ticket(clients, monkeypatch):
    local, remote = clients
    session = pair(remote, pairing(local, "operate")).json()
    assert local.post("/api/auth/media").status_code == 401  # 本机无会话，不签媒体票据
    media = remote.post("/api/auth/media", headers=bearer(session)).json()["media"]
    allowed = ("/api/files/岗位一览.txt", "/api/contacts/demo-r001/export")
    # The retired DPO download is CLI-only now; media tickets must not reopen it.
    assert remote.get("/api/annotations/export.jsonl", params={"media": media}).status_code in (401, 403, 404)
    for path in allowed:
        for _ in range(2):
            assert remote.get(path, params={"media": media}).status_code == 200, path
    # 若鉴权回归，立即失败，避免 TestClient 一直缓冲 SSE 流。
    monkeypatch.setattr(local.app.state.pca.store, "event_cursor", lambda: pytest.fail("媒体票据进入了事件流"))
    for path in ("/api/events", "/api/health", "/api/conversations", "/api/files", "/api/files/",
                 "/api/auth/sessions", "/api/auth/session", "/api/models", "/api/contacts/demo-r001/messages"):
        assert remote.get(path, params={"media": media}).status_code == 401, path
    assert remote.post("/api/auth/pairings", params={"media": media}).status_code == 401
    assert remote.get("/api/health", params={"media": media}, headers=bearer(session)).status_code == 200
    assert remote.get(allowed[0], params={"media": media[:-1] + "x"}).status_code == 401
    assert local.delete("/api/auth/sessions/" + session["session_id"]).status_code == 204
    for path in allowed:
        assert remote.get(path, params={"media": media}).status_code == 401, path


def test_detect_device_name_platforms_and_filters(tmp_path, monkeypatch):
    monkeypatch.delenv("PCA_DEVICE_NAME", raising=False)
    monkeypatch.setattr(access.platform, "system", lambda: "Darwin")
    monkeypatch.setattr(access, "_mac_computer_name", lambda: "黄十七的Mac mini\u202e")
    monkeypatch.setattr(access.socket, "gethostname", lambda: "Mac-mini.local")
    assert access.detect_device_name() == "黄十七的Mac mini"

    monkeypatch.setattr(access, "_mac_computer_name", lambda: "")
    assert access.detect_device_name() == "Mac-mini"

    monkeypatch.setattr(access.platform, "system", lambda: "Windows")
    monkeypatch.setenv("COMPUTERNAME", "黄十七联想拯救者")
    assert access.detect_device_name() == "黄十七联想拯救者"

    monkeypatch.setattr(access.platform, "system", lambda: "Linux")
    machine_info = tmp_path / "machine-info"
    machine_info.write_text('PRETTY_HOSTNAME="生产客服 VPS"\n', encoding="utf-8")
    orig_linux_pretty = access._linux_pretty_hostname
    monkeypatch.setattr(access, "_linux_pretty_hostname", lambda: orig_linux_pretty(machine_info))
    assert access.detect_device_name() == "生产客服 VPS"

    monkeypatch.setattr(access, "_linux_pretty_hostname", lambda: "")
    monkeypatch.setattr(access.socket, "gethostname", lambda: "a1b2c3d4e5f6")
    assert access.detect_device_name() == "Linux 服务端"

    monkeypatch.setenv("PCA_DEVICE_NAME", "自定义部署名")
    assert access.detect_device_name() == "自定义部署名"


def test_session_for_key_updates_and_heals_hex_fingerprint_labels(tmp_path):
    dev = access.DeviceAccess(tmp_path / ".device")
    pub = "HnZ53tjmoNYwE/y3Jc5if18llpZgO8Dsd2QnYPPP2BE="
    hex_fp = "6855a86e1a1b52fdd8077b6730551621"
    sid = dev.session_for_key(pub, hex_fp, "operate")
    assert dev.sessions()[0]["client_label"] == hex_fp

    # Healed via explicit fleet label refresh
    assert dev.refresh_tunnel_session_labels({pub: "greencloud.vps.bbfss.net"}) == 1
    assert dev.sessions()[0]["client_label"] == "greencloud.vps.bbfss.net"

    # Re-calling session_for_key with raw hex must NOT overwrite real name
    assert dev.session_for_key(pub, hex_fp, "operate") == sid
    assert dev.sessions()[0]["client_label"] == "greencloud.vps.bbfss.net"

    # Re-calling with a newer real label updates it cleanly
    assert dev.session_for_key(pub, "生产 VPS", "operate") == sid
    assert dev.sessions()[0]["client_label"] == "生产 VPS"


def test_direct_urls_tailscale_discovery_and_network_endpoints(clients, monkeypatch, tmp_path):
    local, remote = clients
    assert access.normalize_direct_url("agent.example.com/") == "https://agent.example.com"
    assert access.normalize_direct_url("http://10.8.0.5:8787/") == "http://10.8.0.5:8787"
    for bad in ("http://127.0.0.1:8787", "https://localhost:8787", "http://[::1]:8787", "ftp://a.example", "https://u:p@a.example", "https://a.example?x=1"):
        with pytest.raises(ValueError):
            access.normalize_direct_url(bad)

    # Tailscale Serve status parsing (default 443 and custom serve port)
    serve_443 = json.dumps({"Web": {"mac.tail123.ts.net:443": {"Handlers": {"/": {"Proxy": "http://127.0.0.1:8787"}}}}})
    assert access._parse_tailscale_serve_url(serve_443, 8787, "mac.tail123.ts.net") == "https://mac.tail123.ts.net"
    serve_8443 = json.dumps({"Web": {"mac.tail123.ts.net:8443": {"Handlers": {"/": {"Proxy": "8787"}}}}})
    assert access._parse_tailscale_serve_url(serve_8443, 8787, "mac.tail123.ts.net") == "https://mac.tail123.ts.net:8443"
    assert access._parse_tailscale_serve_url(serve_443, 9999, "mac.tail123.ts.net") is None

    # Mock Tailscale + LAN IPs and verify build_network_state produces ordered lan/tailscale/direct route_hints
    monkeypatch.setattr(access, "_host_ipv4_addresses", lambda: ["192.168.1.25", "100.88.12.7"])
    monkeypatch.setattr(
        access,
        "detect_tailscale",
        lambda _port=8787: {
            "installed": True,
            "running": True,
            "magic_dns": "mac.tail123.ts.net",
            "ips": ["100.88.12.7"],
            "https_enabled": True,
            "serve_active": True,
            "serve_url": "https://mac.tail123.ts.net",
        },
    )
    monkeypatch.setenv("PCA_BIND_HOST", "0.0.0.0")
    res = local.put("/api/env/network", json={"lan": True, "direct_urls": ["https://agent.example.com/"]})
    assert res.status_code == 200
    body = res.json()
    assert body["lan"] is True and body["listening"] is True
    assert body["direct_urls"] == ["https://agent.example.com"]
    assert body["tailscale"]["serve_url"] == "https://mac.tail123.ts.net"
    ep_pairs = [(e["kind"], e["url"]) for e in body["endpoints"]]
    assert ("lan", "http://192.168.1.25:8787") in ep_pairs
    assert ("tailscale", "https://mac.tail123.ts.net") in ep_pairs
    assert ("tailscale", "http://100.88.12.7:8787") in ep_pairs
    assert ("direct", "https://agent.example.com") in ep_pairs

    # Partial update preserves existing lan flag; invalid direct_urls returns 400
    assert local.put("/api/env/network", json={"direct_urls": ["http://127.0.0.1:8787"]}).status_code == 400
    assert local.put("/api/env/network", json={"direct_urls": []}).json()["lan"] is True
    assert remote.put("/api/env/network", json={"lan": False}).status_code == 401


