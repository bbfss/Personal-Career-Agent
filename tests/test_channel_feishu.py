import asyncio
import base64
import hashlib
import json
import shutil
from pathlib import Path
from typing import Any

import httpx
import pytest
from cryptography.hazmat.primitives import padding as sym_padding
from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
from fastapi.testclient import TestClient

from core.server import create_app
from plugins.feishu.adapter import (
    FRAME_CONTROL,
    FRAME_DATA,
    Pbbp2Frame,
    decode_pbbp2_frame,
    encode_pbbp2_frame,
)

ROOT = Path(__file__).resolve().parent.parent


def _encrypt_feishu(payload: dict[str, Any], encrypt_key: str, iv: bytes = b"0123456789abcdef") -> str:
    key = hashlib.sha256(encrypt_key.encode("utf-8")).digest()
    raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    padder = sym_padding.PKCS7(128).padder()
    padded = padder.update(raw) + padder.finalize()
    cipher = Cipher(algorithms.AES(key), modes.CBC(iv))
    enc = cipher.encryptor()
    ct = enc.update(padded) + enc.finalize()
    return base64.b64encode(iv + ct).decode("ascii")


def _sign_feishu(raw_body: bytes, encrypt_key: str, ts: str = "1700000000", nonce: str = "nonce123") -> dict[str, str]:
    sig = hashlib.sha256((ts + nonce + encrypt_key).encode("utf-8") + raw_body).hexdigest()
    return {
        "X-Lark-Request-Timestamp": ts,
        "X-Lark-Request-Nonce": nonce,
        "X-Lark-Signature": sig,
    }


def _feishu_msg_event(
    *,
    event_id: str,
    message_id: str,
    open_id: str,
    union_id: str,
    chat_id: str,
    text: str,
    token: str = "",
    msg_type: str = "text",
    content_obj: dict[str, Any] | None = None,
    sender_type: str = "user",
) -> dict[str, Any]:
    return {
        "schema": "2.0",
        "header": {
            "event_id": event_id,
            "event_type": "im.message.receive_v1",
            "create_time": "1700000000000",
            "token": token,
        },
        "event": {
            "sender": {
                "sender_id": {
                    "open_id": open_id,
                    "union_id": union_id,
                },
                "sender_type": sender_type,
            },
            "message": {
                "message_id": message_id,
                "chat_id": chat_id,
                "chat_type": "p2p",
                "message_type": msg_type,
                "content": json.dumps(content_obj if content_obj is not None else {"text": text}, ensure_ascii=False),
            },
        },
    }


@pytest.fixture()
def client(tmp_path, monkeypatch):
    ws = tmp_path / "workspace"
    shutil.copytree(ROOT / "examples" / "workspace", ws)
    (ws / "files").mkdir(exist_ok=True)
    (ws / "files" / "岗位说明.pdf").write_bytes(b"%PDF-1.4 demo")
    (ws / "files" / "站点图.png").write_bytes(b"\x89PNG\r\n\x1a\nfake")
    monkeypatch.setenv("PCA_WORKSPACE", str(ws))
    monkeypatch.setenv("PCA_DB", str(tmp_path / "data" / "console.db"))
    monkeypatch.setenv("PCA_BUBBLE_DELAY", "0")
    monkeypatch.setenv("PCA_INBOUND_DEBOUNCE", "0")
    for k in ("LLM_BASE_URL", "LLM_MODEL", "LLM_API_KEY", "PCA_SECRETS"):
        monkeypatch.delenv(k, raising=False)
    app = create_app()
    with TestClient(app, client=("127.0.0.1", 50000)) as c:
        c.state = app.state.pca
        yield c


def _attach_mock_feishu_http(adapter, calls: list[dict], token_value: str) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        auth = request.headers.get("authorization", "")
        calls.append({
            "account": adapter.account_id,
            "method": request.method,
            "path": path,
            "query": dict(request.url.params),
            "auth": auth,
            "body": request.content,
        })
        if path == "/open-apis/auth/v3/tenant_access_token/internal":
            body = json.loads(request.content.decode("utf-8"))
            return httpx.Response(200, json={
                "code": 0,
                "msg": "ok",
                "tenant_access_token": f"{token_value}:{body['app_id']}",
                "expire": 7200,
            })
        if path == "/open-apis/im/v1/messages":
            return httpx.Response(200, json={"code": 0, "msg": "ok", "data": {"message_id": f"om_{adapter.account_id}_{len(calls)}"}})
        if path == "/open-apis/im/v1/files":
            return httpx.Response(200, json={"code": 0, "msg": "ok", "data": {"file_key": f"file_v2_{adapter.account_id}"}})
        if path == "/open-apis/im/v1/images":
            return httpx.Response(200, json={"code": 0, "msg": "ok", "data": {"image_key": f"img_v2_{adapter.account_id}"}})
        return httpx.Response(404, json={"code": 404, "msg": "not found"})

    adapter._http.close()
    adapter._http = httpx.Client(transport=httpx.MockTransport(handler))


def test_feishu_driver_discovery_and_pbbp2_codec():
    orig = Pbbp2Frame(
        seq_id=42,
        log_id=9001,
        service=1001,
        method=FRAME_DATA,
        headers=[("type", "event"), ("message_id", "m-1"), ("sum", "1"), ("seq", "0")],
        payload_encoding="none",
        payload_type="application/json",
        payload=b'{"hello":"feishu"}',
        log_id_new="log-abc",
    )
    encoded = encode_pbbp2_frame(orig)
    decoded = decode_pbbp2_frame(encoded)
    assert decoded == orig
    assert decoded.header("type") == "event"


def test_feishu_multi_account_webhook_encryption_shared_rider_and_outbound(client):
    drivers = {d["id"]: d for d in client.get("/api/channel-drivers").json()}
    assert drivers["feishu"]["implemented"] is True
    assert drivers["feishu"]["capabilities"]["webhook"] is True
    assert drivers["feishu"]["capabilities"]["long_connection"] is True

    # 同时创建两个独立飞书应用账号（不同 app_id / app_secret / encrypt_key / verification_token）
    for body in (
        {
            "driver": "feishu",
            "id": "feishu-hz",
            "name": "飞书-杭州招聘",
            "config": {
                "app_id": "cli_hz_001",
                "app_secret": "sec_hz_001",
                "connection_mode": "webhook",
                "encrypt_key": "enc-key-hz",
                "verification_token": "tok-hz",
            },
        },
        {
            "driver": "feishu",
            "id": "feishu-sh",
            "name": "飞书-上海招聘",
            "config": {
                "app_id": "cli_sh_002",
                "app_secret": "sec_sh_002",
                "connection_mode": "webhook",
                "encrypt_key": "enc-key-sh",
                "verification_token": "tok-sh",
            },
        },
    ):
        res = client.post("/api/channels", json=body)
        assert res.status_code == 200, res.text
        assert res.json()["status"] == "connected"

    api_calls: list[dict] = []
    ad_hz = client.state.channels.live_adapter("feishu-hz")
    ad_sh = client.state.channels.live_adapter("feishu-sh")
    assert ad_hz is not None and ad_sh is not None and ad_hz is not ad_sh
    _attach_mock_feishu_http(ad_hz, api_calls, "t_hz")
    _attach_mock_feishu_http(ad_sh, api_calls, "t_sh")

    # 1) URL verification（含 AES-256-CBC 加密 + SHA-256 验签）
    challenge_plain = {"type": "url_verification", "token": "tok-hz", "challenge": "chal-999"}
    enc_body = json.dumps({"encrypt": _encrypt_feishu(challenge_plain, "enc-key-hz")}).encode("utf-8")
    bad_sig = client.post(
        "/api/channels/feishu-hz/webhook",
        content=enc_body,
        headers={**_sign_feishu(enc_body, "wrong-key"), "Content-Type": "application/json"},
    )
    assert bad_sig.status_code == 403

    good_challenge = client.post(
        "/api/channels/feishu-hz/webhook",
        content=enc_body,
        headers={**_sign_feishu(enc_body, "enc-key-hz"), "Content-Type": "application/json"},
    )
    assert good_challenge.status_code == 200 and good_challenge.json() == {"challenge": "chal-999"}

    # 2) 骑手先给 feishu-hz 发消息（带 @_user_1 提及占位符）
    ev1 = _feishu_msg_event(
        event_id="ev-hz-1",
        message_id="om-hz-1",
        open_id="ou_hz_rider_1",
        union_id="on_shared_rider_777",
        chat_id="oc_hz_chat_1",
        text="@_user_1 你好，杭州专送有岗位吗？",
        token="tok-hz",
    )
    raw1 = json.dumps({"encrypt": _encrypt_feishu(ev1, "enc-key-hz")}).encode("utf-8")
    r1 = client.post(
        "/api/channels/feishu-hz/webhook",
        content=raw1,
        headers={**_sign_feishu(raw1, "enc-key-hz"), "Content-Type": "application/json"},
    )
    assert r1.status_code == 200 and r1.json()["code"] == 0
    cid = r1.json()["contact_id"]

    # 忽略机器人自身消息（sender_type=app）
    ev_self = _feishu_msg_event(
        event_id="ev-self-1",
        message_id="om-self-1",
        open_id="ou_bot",
        union_id="on_bot",
        chat_id="oc_hz_chat_1",
        text="机器人自己说的话",
        token="tok-hz",
        sender_type="app",
    )
    raw_self = json.dumps({"encrypt": _encrypt_feishu(ev_self, "enc-key-hz")}).encode("utf-8")
    r_self = client.post(
        "/api/channels/feishu-hz/webhook",
        content=raw_self,
        headers={**_sign_feishu(raw_self, "enc-key-hz"), "Content-Type": "application/json"},
    )
    assert r_self.status_code == 200 and r_self.json().get("ignored") == "self_app_message"

    # 3) 同一骑手通过 feishu-sh（另一飞书应用，不同 open_id，相同 union_id，发富文本 post）→ 共享同一个会话！
    ev2 = _feishu_msg_event(
        event_id="ev-sh-1",
        message_id="om-sh-1",
        open_id="ou_sh_rider_9",
        union_id="on_shared_rider_777",
        chat_id="oc_sh_chat_9",
        text="",
        token="tok-sh",
        msg_type="post",
        content_obj={
            "zh_cn": {
                "title": "补充问题",
                "content": [[{"tag": "text", "text": "我也能去上海跑吗？"}]],
            }
        },
    )
    raw2 = json.dumps({"encrypt": _encrypt_feishu(ev2, "enc-key-sh")}).encode("utf-8")
    r2 = client.post(
        "/api/channels/feishu-sh/webhook",
        content=raw2,
        headers={**_sign_feishu(raw2, "enc-key-sh"), "Content-Type": "application/json"},
    )
    assert r2.status_code == 200 and r2.json()["contact_id"] == cid

    msgs = [m for m in client.get(f"/api/contacts/{cid}/messages").json() if m["role"] == "customer"]
    assert [m["text"] for m in msgs] == ["你好，杭州专送有岗位吗？", "补充问题\n我也能去上海跑吗？"]

    # 4) 默认回复严格走 feishu-sh 的独立 token 与 chat_id（oc_sh_chat_9）
    sent = client.post(f"/api/contacts/{cid}/messages", json={"text": "上海也有在招站点"}).json()
    assert sent[0]["meta"]["account_id"] == "feishu-sh"
    sh_msg_call = next(c for c in api_calls if c["account"] == "feishu-sh" and c["path"] == "/open-apis/im/v1/messages")
    assert sh_msg_call["auth"] == "Bearer t_sh:cli_sh_002"
    assert sh_msg_call["query"] == {"receive_id_type": "chat_id"}
    assert json.loads(sh_msg_call["body"])["receive_id"] == "oc_sh_chat_9"

    # 5) 显式指定从 feishu-hz 回发，使用 feishu-hz 的独立 token 与 oc_hz_chat_1
    client.post(f"/api/contacts/{cid}/messages", json={"text": "杭州站也为您保留", "account_id": "feishu-hz"})
    hz_msg_call = next(c for c in api_calls if c["account"] == "feishu-hz" and c["path"] == "/open-apis/im/v1/messages")
    assert hz_msg_call["auth"] == "Bearer t_hz:cli_hz_001"
    assert json.loads(hz_msg_call["body"])["receive_id"] == "oc_hz_chat_1"

    # 6) 文件（PDF -> /im/v1/files）、图片（PNG -> /im/v1/images）与定位卡片（interactive）
    assert client.post(f"/api/contacts/{cid}/files", json={"path": "岗位说明.pdf"}).status_code == 200
    assert any(c["account"] == "feishu-sh" and c["path"] == "/open-apis/im/v1/files" for c in api_calls)

    assert client.post(f"/api/contacts/{cid}/files", json={"path": "站点图.png"}).status_code == 200
    assert any(c["account"] == "feishu-sh" and c["path"] == "/open-apis/im/v1/images" for c in api_calls)

    jobs = client.get("/api/jobs").json()
    job = next(j for j in jobs if j.get("location"))
    loc = client.post(
        "/api/tools/send_map_location",
        json={"arguments": {"job_id": job["id"]}, "contact_id": cid},
    ).json()
    assert loc["ok"] is True
    last_send = [c for c in api_calls if c["path"] == "/open-apis/im/v1/messages"][-1]
    last_payload = json.loads(last_send["body"])
    assert last_payload["msg_type"] == "interactive"
    assert "打开地图导航" in last_payload["content"]


def test_feishu_websocket_pbbp2_ping_chunk_reassembly_and_ack(client):
    res = client.post("/api/channels", json={
        "driver": "feishu",
        "id": "feishu-ws-1",
        "name": "飞书长连接测试号",
        "config": {
            "app_id": "cli_ws_1",
            "app_secret": "sec_ws_1",
            "connection_mode": "webhook",  # 避免测试进程外联公网，直接驱动 PBBP2 处理器
        },
    })
    assert res.status_code == 200
    adapter = client.state.channels.live_adapter("feishu-ws-1")
    assert adapter is not None

    sent_frames: list[bytes] = []

    class FakeWS:
        async def send(self, data: bytes) -> None:
            sent_frames.append(data)

    ws = FakeWS()

    # 1) Control PING -> PONG
    ping = encode_pbbp2_frame(Pbbp2Frame(seq_id=1, log_id=1, service=7, method=FRAME_CONTROL, headers=[("type", "ping")]))
    asyncio.run(adapter._handle_pbbp2_binary(ws, ping))
    assert len(sent_frames) == 1
    pong = decode_pbbp2_frame(sent_frames[0])
    assert pong.method == FRAME_CONTROL and pong.header("type") == "pong"

    # 2) 分片 DATA 事件（拆成 2 片）-> 重组 -> 入站创建骑手 -> 回发带 biz_rt 的 200 ACK
    ev = _feishu_msg_event(
        event_id="ev-ws-chunk-1",
        message_id="om-ws-1",
        open_id="ou_ws_rider",
        union_id="on_ws_rider",
        chat_id="oc_ws_chat",
        text="长连接分片消息测试",
    )
    raw_ev = json.dumps(ev, ensure_ascii=False).encode("utf-8")
    mid = len(raw_ev) // 2
    chunk0 = encode_pbbp2_frame(Pbbp2Frame(
        seq_id=10, log_id=10, service=7, method=FRAME_DATA,
        headers=[("type", "event"), ("message_id", "chunk-msg-1"), ("sum", "2"), ("seq", "0")],
        payload=raw_ev[:mid],
    ))
    chunk1 = encode_pbbp2_frame(Pbbp2Frame(
        seq_id=11, log_id=11, service=7, method=FRAME_DATA,
        headers=[("type", "event"), ("message_id", "chunk-msg-1"), ("sum", "2"), ("seq", "1")],
        payload=raw_ev[mid:],
    ))
    asyncio.run(adapter._handle_pbbp2_binary(ws, chunk0))
    assert len(sent_frames) == 1  # 第 1 片未齐不发 ACK
    asyncio.run(adapter._handle_pbbp2_binary(ws, chunk1))
    assert len(sent_frames) == 2

    ack = decode_pbbp2_frame(sent_frames[1])
    assert ack.method == FRAME_DATA and ack.seq_id == 11
    assert "biz_rt" in ack.header_map()
    assert json.loads(ack.payload.decode("utf-8")) == {"code": 200}

    convs = client.get("/api/conversations", params={"account_id": "feishu-ws-1"}).json()
    assert len(convs) == 1 and convs[0]["last_text"] == "长连接分片消息测试"


def test_feishu_lark_cli_mode_config_inbound_and_outbound(client, monkeypatch, tmp_path):
    import subprocess
    import plugins.feishu.adapter as feishu_mod

    # 1) 未提供 cli_profile 时进入 needs_auth，不允许写死默认 profile
    missing = client.post("/api/channels", json={
        "driver": "feishu",
        "id": "feishu-cli-missing",
        "name": "未配 profile 的飞书",
        "config": {"connection_mode": "lark_cli"},
    })
    assert missing.status_code == 200
    assert missing.json()["status"] == "needs_auth"

    # 2) 使用测试桩可执行文件验证 lark_cli 接入、扁平 NDJSON 入站与文本/文件/图片/定位出站
    import threading
    import time

    fake_cli = tmp_path / "fake-lark-cli"
    fake_cli.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
    fake_cli.chmod(0o755)

    class FakeConsumeProc:
        def __init__(self) -> None:
            self._done = threading.Event()
            self.stdin = None
            self.returncode = None
            self.stdout = self._iter_stdout()
            self.stderr = iter([
                "[event] ready event_key=im.message.receive_v1\n",
                "[source] feishu-websocket: connected\n",
            ])

        def _iter_stdout(self):
            self._done.wait(timeout=5.0)
            return
            yield  # pragma: no cover

        def poll(self):
            return self.returncode

        def terminate(self):
            self.returncode = 0
            self._done.set()

        def wait(self, timeout=None):
            self._done.wait(timeout=timeout)
            self.returncode = 0
            return 0

    spawned_cmds: list[list[str]] = []

    def fake_popen(cmd, **kwargs):
        spawned_cmds.append(list(cmd))
        return FakeConsumeProc()

    cli_calls: list[dict[str, Any]] = []

    def fake_run(cmd, *, input=None, cwd=None, **kwargs):
        cli_calls.append({"cmd": list(cmd), "input": input, "cwd": cwd})
        return subprocess.CompletedProcess(
            args=cmd,
            returncode=0,
            stdout=json.dumps({"ok": True, "data": {"message_id": f"om_cli_{len(cli_calls)}"}}),
            stderr="",
        )

    monkeypatch.setattr(feishu_mod.subprocess, "Popen", fake_popen)
    monkeypatch.setattr(feishu_mod.subprocess, "run", fake_run)

    created = client.post("/api/channels", json={
        "driver": "feishu",
        "id": "feishu-cli-1",
        "name": "飞书 · 测试机器人",
        "config": {
            "connection_mode": "lark_cli",
            "cli_profile": "demo-profile",
            "cli_bin": str(fake_cli),
        },
    })
    assert created.status_code == 200, created.text
    adapter = client.state.channels.live_adapter("feishu-cli-1")
    assert adapter is not None
    deadline = time.monotonic() + 2.0
    while time.monotonic() < deadline and adapter.state().status != "connected":
        time.sleep(0.02)
    assert adapter.state().status == "connected"
    assert spawned_cmds and "--profile=demo-profile" in spawned_cmds[0]
    assert "--as" in spawned_cmds[0] and "bot" in spawned_cmds[0]

    # 3) 扁平 NDJSON 入站：忽略 bot 自身、剥离 @_user_1、使用 message_id 去重
    bot_res = adapter._dispatch_lark_cli_event({
        "type": "im.message.receive_v1",
        "event_id": "ev-bot-1",
        "message_id": "om_bot_1",
        "chat_id": "oc_cli_chat_1",
        "chat_type": "p2p",
        "message_type": "text",
        "content": "机器人回声",
        "sender_id": "ou_bot_self",
        "sender_type": "bot",
        "create_time": "1700000000000",
    })
    assert bot_res.get("ignored") == "self_app_message"

    inbound_ev = {
        "type": "im.message.receive_v1",
        "event_id": "ev-cli-1",
        "message_id": "om_cli_in_1",
        "chat_id": "oc_cli_chat_1",
        "chat_type": "p2p",
        "message_type": "text",
        "content": "@_user_1 请问现在杭州还有骑手岗位吗？",
        "sender_id": "ou_cli_user_1",
        "sender_type": "user",
        "create_time": "1700000001000",
    }
    r1 = adapter._dispatch_lark_cli_event(inbound_ev)
    assert r1.get("ok") is True and r1.get("contact_id")
    cid = r1["contact_id"]

    # 相同 message_id 重复投递自动去重
    r_dup = adapter._dispatch_lark_cli_event({**inbound_ev, "event_id": "ev-cli-retry-2"})
    assert r_dup.get("duplicate") is True

    msgs = [m for m in client.get(f"/api/contacts/{cid}/messages").json() if m["role"] == "customer"]
    assert [m["text"] for m in msgs] == ["请问现在杭州还有骑手岗位吗？"]

    # 4) 出站纯文本、文件、图片、定位卡片均通过配置的 cli_profile 走 lark-cli
    sent = client.post(f"/api/contacts/{cid}/messages", json={"text": "杭州各区都在招，您大概在哪个区？"}).json()
    assert sent[0]["meta"]["account_id"] == "feishu-cli-1"
    text_call = cli_calls[-1]
    assert "api" in text_call["cmd"] and "/open-apis/im/v1/messages" in text_call["cmd"]
    assert "--profile=demo-profile" in text_call["cmd"]
    body = json.loads(text_call["input"])
    assert body["receive_id"] == "oc_cli_chat_1" and body["msg_type"] == "text"

    assert client.post(f"/api/contacts/{cid}/files", json={"path": "岗位说明.pdf"}).status_code == 200
    file_call = cli_calls[-1]
    assert "+messages-send" in file_call["cmd"] and "--file" in file_call["cmd"] and "岗位说明.pdf" in file_call["cmd"]
    assert file_call["cwd"] and Path(file_call["cwd"]).name == "files"

    assert client.post(f"/api/contacts/{cid}/files", json={"path": "站点图.png"}).status_code == 200
    img_call = cli_calls[-1]
    assert "+messages-send" in img_call["cmd"] and "--image" in img_call["cmd"] and "站点图.png" in img_call["cmd"]

    jobs = client.get("/api/jobs").json()
    job = next(j for j in jobs if j.get("location"))
    loc = client.post(
        "/api/tools/send_map_location",
        json={"arguments": {"job_id": job["id"]}, "contact_id": cid},
    ).json()
    assert loc["ok"] is True
    loc_call = cli_calls[-1]
    loc_body = json.loads(loc_call["input"])
    assert loc_body["msg_type"] == "interactive" and "打开地图导航" in loc_body["content"]

    # 5) 多行 JSON stderr 摘要提取与缺失 HOME 时自动补全
    err_box: dict[str, Any] = {"ready": False, "last_error": "", "stderr_lines": []}
    adapter._read_cli_stderr(
        iter(['{\n', '  "ok": false,\n', '  "error": {"message": "not configured"}\n', '}\n']),
        err_box,
    )
    assert adapter._summarize_cli_stderr(err_box, 1) == "not configured"

    monkeypatch.delenv("HOME", raising=False)
    env = adapter._cli_env()
    assert env.get("HOME")


class StubCLI:
    def __init__(self, directory, host_home):
        self.directory = directory
        self.host_home = host_home
        self.state = host_home / ".lark-cli" / "profiles.json"
        self.state.parent.mkdir(parents=True, exist_ok=True)
        self.options = directory / "options.json"
        self.log = directory / "argv.jsonl"
        self.log.touch()
        self.configure()
        self.profiles([])

    def configure(self, **options):
        self.options.write_text(json.dumps(options))

    def profiles(self, entries, *, home: Path | None = None):
        target = (home / ".lark-cli" / "profiles.json") if home is not None else self.state
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(json.dumps(entries))

    def read_profiles(self, *, home: Path | None = None):
        target = (home / ".lark-cli" / "profiles.json") if home is not None else self.state
        return json.loads(target.read_text()) if target.exists() else []

    def raw_calls(self):
        return [json.loads(line) for line in self.log.read_text().splitlines() if line.strip()]

    def calls(self):
        return [entry["args"] for entry in self.raw_calls()]

    def finish(self):
        (self.directory / "finish").touch()


@pytest.fixture
def cli(tmp_path, monkeypatch):
    import os
    import sys

    host_home = tmp_path / "host_home"
    host_home.mkdir()
    monkeypatch.setenv("HOME", str(host_home))
    stub = StubCLI(tmp_path, host_home)
    exe = tmp_path / "lark-cli"
    exe.write_text("#!" + sys.executable + "\n" + r"""
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import time

root = Path(__file__).parent
home = Path(os.environ.get("HOME") or root)
cfg_dir = Path(os.environ["LARKSUITE_CLI_CONFIG_DIR"]) if os.environ.get("LARKSUITE_CLI_CONFIG_DIR") else (home / ".lark-cli")
args = sys.argv[1:]
with (root / "argv.jsonl").open("a") as f:
    f.write(json.dumps({
        "home": str(home),
        "cfg_dir": str(cfg_dir),
        "cwd": os.getcwd(),
        "app_id_env": os.environ.get("LARKSUITE_CLI_APP_ID"),
        "app_secret_env": os.environ.get("LARKSUITE_CLI_APP_SECRET"),
        "cred_envs": {k: os.environ.get(k) for k in (
            "LARKSUITE_CLI_USER_ACCESS_TOKEN", "LARKSUITE_CLI_TENANT_ACCESS_TOKEN",
            "LARKSUITE_CLI_TENANT_ACCESS_TOKEN_SOURCE", "LARKSUITE_CLI_AUTH_PROXY",
            "LARKSUITE_CLI_PROXY_KEY", "LARKSUITE_CLI_PROFILE", "FEISHU_APP_ID", "FEISHU_APP_SECRET",
        ) if k in os.environ},
        "ws_envs": {k: os.environ.get(k) for k in (
            "OPENCLAW_HOME", "OPENCLAW_CLI", "HERMES_HOME", "HERMES_QUIET",
            "HERMES_GATEWAY_TOKEN", "LARK_CHANNEL",
        ) if k in os.environ},
        "args": args,
    }) + "\n")
state = cfg_dir / "profiles.json"
state.parent.mkdir(parents=True, exist_ok=True)
profiles = json.loads(state.read_text()) if state.exists() else []
options = json.loads((root / "options.json").read_text())
command = args[:2]

def fork_child():
    child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(120)"])
    # Only the process group signal reaches the child. Reap it for PID checks.
    def reap(sig, frame):
        child.wait()
        sys.exit(0)
    signal.signal(signal.SIGTERM, reap)
    (root / "child").write_text(str(child.pid))

def wait_for(name):
    while not (root / name).exists():
        time.sleep(0.01)

if command == ["profile", "list"]:
    print(json.dumps(profiles))
elif command == ["event", "status"]:
    if options.get("fail_status"):
        sys.exit(1)
    print(json.dumps({"apps": options.get("apps", [])}))
elif command == ["config", "init"]:
    if options.get("child"):
        fork_child()
    if not options.get("silent"):
        print("████ ▄▄ ██", file=sys.stderr)
        print(options.get("url", "https://open.feishu.cn/page/cli?user_code=a%2Bb&x=1"), file=sys.stderr, flush=True)
    wait_for("finish")
    if options.get("fail_init") and not options.get("save_then_fail"):
        if options.get("init_stderr"):
            print(options["init_stderr"], file=sys.stderr, flush=True)
        sys.exit(2)
    name = next(a[7:] for a in args if a.startswith("--name="))
    profiles = [p for p in profiles if p["name"] != name]
    if options.get("flip"):
        for p in profiles:
            p["active"] = False
    profiles.append({"name": name, "brand": "feishu", "appId": options.get("created_app_id", "cli_created"), "active": True})
    state.write_text(json.dumps(profiles))
    if options.get("save_then_fail"):
        print("probe failed after save", file=sys.stderr, flush=True)
        sys.exit(2)
elif command == ["profile", "use"]:
    for p in profiles:
        p["active"] = p["name"] == args[3]
    state.write_text(json.dumps(profiles))
elif command == ["config", "remove"]:
    if options.get("fail_remove"):
        print(json.dumps({"ok": False, "error": {"message": "keychain remove failed"}}), file=sys.stderr)
        sys.exit(2)
    state.write_text(json.dumps([]))
elif command == ["profile", "remove"]:
    if len(profiles) <= 1 or options.get("fail_remove"):
        print(json.dumps({"ok": False, "error": {"subtype": "failed_precondition", "message": "cannot remove the only profile"}}))
        sys.exit(2)
    else:
        state.write_text(json.dumps([p for p in profiles if p["name"] != args[3]]))
elif command == ["event", "consume"]:
    if options.get("child"):
        fork_child()
    if options.get("hold_consume"):
        wait_for("consume")
    if options.get("fail_consume"):
        print("test event stream unavailable", file=sys.stderr)
        sys.exit(1)
    print("[event] ready", file=sys.stderr, flush=True)
    while True:
        time.sleep(1)
elif command == ["api", "POST"]:
    print(json.dumps({"ok": True, "data": {"message_id": "om_sent_1"}}))
elif command == ["im", "+messages-send"]:
    print(json.dumps({"ok": True, "data": {"message_id": "om_file_1"}}))
elif command != ["event", "stop"]:
    sys.exit(3)
""")
    exe.chmod(0o755)
    monkeypatch.setenv("PATH", str(tmp_path) + os.pathsep + os.environ["PATH"])
    for key in (
        "HERMES_HOME", "HERMES_QUIET", "HERMES_GATEWAY_TOKEN",
        "OPENCLAW_HOME", "OPENCLAW_CLI", "LARK_CHANNEL",
        "LARKSUITE_CLI_CONFIG_DIR", "LARKSUITE_CLI_APP_ID", "LARKSUITE_CLI_APP_SECRET",
        "LARKSUITE_CLI_USER_ACCESS_TOKEN", "LARKSUITE_CLI_TENANT_ACCESS_TOKEN",
        "LARKSUITE_CLI_TENANT_ACCESS_TOKEN_SOURCE", "LARKSUITE_CLI_AUTH_PROXY", "LARKSUITE_CLI_PROXY_KEY",
    ):
        monkeypatch.delenv(key, raising=False)
    yield stub
    host_cfg = str((host_home / ".lark-cli").resolve())
    assert all(
        call["args"][:2] != ["config", "remove"] or str(Path(call["cfg_dir"]).resolve()) != host_cfg
        for call in stub.raw_calls()
    )
    assert all(call[:2] != ["profile", "use"] for call in stub.calls())


def _create_cli(client, aid, profile=None, *, setup=None, enabled=True, **config):
    if profile is not None:
        config.update(connection_mode="lark_cli", cli_profile=profile)
    return client.post("/api/channels", json={
        "driver": "feishu", "name": aid, "id": aid, "config": config,
        "cli_setup": setup, "enabled": enabled,
    })


def _profile(name, app, **extra):
    return {"name": name, "appId": app, "brand": "feishu", **extra}


def _until(predicate):
    import time

    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        if result := predicate():
            return result
        time.sleep(0.025)
    pytest.fail("Timed out waiting for " + str(predicate))


def _challenge(client, aid="qr"):
    response = client.post(f"/api/channels/{aid}/login-challenge")
    assert response.status_code == 200, response.text
    return response.json()


def _refresh(client, aid="qr"):
    return client.post(f"/api/channels/{aid}/login-action", json={"action": "refresh_qr"})


def test_profile_discovery_and_reuse(client, cli, monkeypatch):
    cli.profiles([_profile("飞书bot", "cli_a", appSecret="private"), _profile("alias", "cli_a"),
                  _profile("external", "cli_b"), _profile("free", "cli_c")])
    cli.configure(apps=[{"app_id": app, "active_consumers": 1} for app in ("cli_a", "cli_b")])
    assert _create_cli(client, "unknown", "absent").status_code == 422
    assert _create_cli(client, "bound", "飞书bot").status_code == 200
    _until(lambda: any("--profile=飞书bot" in cmd for cmd in cli.calls()))
    assert _create_cli(client, "duplicate", "飞书bot").status_code == 409
    assert _create_cli(client, "duplicate", "alias").status_code == 409

    def driver():
        return next(d["lark_cli"] for d in client.get("/api/channel-drivers").json() if d["id"] == "feishu")

    info = driver()
    assert info["available"] and info["error"] is None
    assert "secret" not in json.dumps(info).lower() and "private" not in json.dumps(info)
    bound, alias, external, free = info["profiles"]
    assert bound["name"] == "飞书bot" and bound["in_use"] == alias["in_use"] == "account"
    assert bound["bound_account"] == {"name": "bound", "id": "bound"}
    assert external["in_use"] == "external" and free["in_use"] is None
    assert free["bound_account"] is external["bound_account"] is None
    calls = cli.calls()
    assert driver() == info and cli.calls() == calls
    assert _create_cli(client, "other", "free", enabled=False).status_code == 200
    for profile, code in [("absent", 422), ("飞书bot", 409), ("alias", 409)]:
        assert client.patch("/api/channels/other", json={"config": {"cli_profile": profile}}).status_code == code
    assert client.delete("/api/channels/bound").status_code == 200
    assert not any(c[:2] == ["profile", "remove"] for c in cli.calls())
    monkeypatch.setenv("PATH", "")
    assert driver() == {"available": False, "error": "未找到 lark-cli", "profiles": []}
    assert _create_cli(client, "missing", setup="new").status_code == 409


def test_owned_config_and_update_guards(client, cli):
    # Host already has a profile named pca-existing AND another profile for PATCH mode-flip check
    cli.profiles([_profile("pca-existing", "cli_host_keep", active=True), _profile("飞书bot", "cli_bot")])
    # Owned QR accounts run in isolated home so they never collide with or touch host profiles
    assert _create_cli(client, "existing", setup="new").status_code == 200
    assert client.delete("/api/channels/existing").status_code == 200
    assert cli.read_profiles()[0]["appId"] == "cli_host_keep"
    assert not any(c[:2] == ["profile", "remove"] for c in cli.calls())

    assert _create_cli(client, "manual", "profile", setup="new").status_code == 422
    assert _create_cli(client, "domain", setup="new", domain="other").status_code == 422
    created = _create_cli(client, "qr", setup="new", domain=" LARK ").json()
    assert created["capabilities"]["qr_login"] and created["status"] == "needs_auth"
    assert created["config"]["cli_profile_owned"] is True
    assert created["config"]["cli_profile"] == "pca-qr" and created["config"]["domain"] == "lark"
    for key, value in [("cli_profile_owned", True), ("cli_app_id", "cli_xyz")]:
        assert _create_cli(client, "spoof", setup="new", **{key: value}).status_code == 422
        assert client.patch("/api/channels/qr", json={"config": {key: value}}).status_code == 422
    assert client.patch("/api/channels/qr", json={"config": {"cli_profile": "replacement"}}).status_code == 409
    assert not any(c[:2] == ["config", "init"] for c in cli.calls())

    # Blocker #6 guard: PATCH switching non-CLI account with pre-saved cli_profile into lark_cli cannot bypass duplicate check
    assert client.post("/api/channels", json={
        "driver": "feishu", "id": "ws-sneak", "name": "ws-sneak", "enabled": False,
        "config": {"connection_mode": "websocket", "cli_profile": "飞书bot"},
    }).status_code == 200
    assert _create_cli(client, "holder", "飞书bot", enabled=False).status_code == 200
    assert client.patch("/api/channels/ws-sneak", json={"config": {"connection_mode": "lark_cli"}}).status_code == 409


@pytest.mark.parametrize(("explicit", "env_key", "fail_consume"), [
    (False, None, False), (True, "OPENCLAW_HOME", False), (True, "HERMES_QUIET", True), (True, "LARK_CHANNEL", False),
])
def test_qr_login_completion(client, cli, monkeypatch, explicit, env_key, fail_consume):
    # Blocker #1/#2/#3: host has profile A active and same-name pca-qr; user switches host to B mid-scan;
    # fresh/isolated deletion works cleanly and NEVER alters host profiles or active selection!
    cli.profiles([
        _profile("host-a", "cli_a", active=True),
        _profile("host-b", "cli_b", active=False),
        _profile("pca-qr", "cli_host_unrelated", active=False),
    ])
    cli.configure(flip=True, hold_consume=True, fail_consume=fail_consume)
    if env_key:
        monkeypatch.setenv(env_key, "1")
    assert _create_cli(client, "qr", setup="new").status_code == 200
    if explicit:
        assert client.post("/api/channels/qr/login").status_code == 200
        _until(lambda: _challenge(client)["stage"] == "qr_ready")
    challenge = _challenge(client)
    assert challenge["stage"] == "qr_ready"
    assert challenge["open_url"] == challenge["qr_payload"] == "https://open.feishu.cn/page/cli?user_code=a%2Bb&x=1"
    init_calls = [c for c in cli.raw_calls() if c["args"][:2] == ["config", "init"]]
    assert len(init_calls) == 1
    assert init_calls[0]["home"] != str(cli.host_home)
    assert init_calls[0]["ws_envs"] == {}
    assert init_calls[0]["args"] == ["config", "init", "--new", "--name=pca-qr", "--brand=feishu", "--lang", "zh_cn"]
    # User switches active profile to host-b while QR is open
    cli.profiles([
        _profile("host-a", "cli_a", active=False),
        _profile("host-b", "cli_b", active=True),
        _profile("pca-qr", "cli_host_unrelated", active=False),
    ])
    cli.finish()
    _until(lambda: _challenge(client)["stage"] == "syncing")
    acct = client.get("/api/channels/qr").json()
    assert not acct["capabilities"]["qr_login"] and acct["config"]["cli_app_id"] == "cli_created"
    assert "cli_app_id: cli_created" in client.state.channels.path.read_text()
    # Host active profile stayed host-b and host pca-qr was untouched
    host_after = {p["name"]: p for p in cli.read_profiles()}
    assert host_after["host-b"]["active"] is True
    assert host_after["pca-qr"]["appId"] == "cli_host_unrelated"
    (cli.directory / "consume").touch()
    _until(lambda: _challenge(client)["stage"] == ("unavailable" if fail_consume else "connected"))
    if fail_consume:
        assert "test event stream unavailable" in _challenge(client)["message"]
    iso_home = client.state.channels._session_dir("qr") / "lark_cli_home"
    assert iso_home.exists()
    assert client.delete("/api/channels/qr").status_code == 200
    assert not iso_home.exists()
    assert any(c["args"] == ["event", "stop", "--all", "--force"] and c["home"] == str(iso_home) for c in cli.raw_calls())
    assert {p["name"]: p for p in cli.read_profiles()}["pca-qr"]["appId"] == "cli_host_unrelated"


@pytest.mark.parametrize(("line", "brand", "valid"), [
    ("https://evil.com/page/cli?user_code=x", "feishu", False),
    ("https://open.larksuite.com/page/cli?user_code=x", "feishu", False),
    ("https://open.feishu.cn/page/cli?user_code=x", "lark", False),
    ("https://open.feishu.cn/page/cli?user_code=%20", "feishu", False),
    ("\x1b[32mhttps://open.larksuite.com/page/cli?user_code=a%2Bb&x=1\x1b[0m", "lark", True),
])
def test_cli_qr_url_validation(line, brand, valid):
    from plugins.feishu.adapter import _validate_feishu_cli_url

    expected = "https://open.larksuite.com/page/cli?user_code=a%2Bb&x=1" if valid else None
    assert _validate_feishu_cli_url(line, brand) == expected


@pytest.mark.parametrize("silent", [False, True])
def test_init_deadline_and_refresh(client, cli, monkeypatch, silent):
    import plugins.feishu.adapter as mod

    cli.configure(silent=silent, fail_init=True)
    if silent:
        monkeypatch.setattr(mod, "_INIT_TIMEOUT_SEC", 0.25)
    else:
        cli.finish()
    assert _create_cli(client, "qr", setup="new").status_code == 200
    _until(lambda: _challenge(client)["stage"] == "qr_expired")
    assert _challenge(client)["actions"] == ["refresh_qr"]
    cli.configure()
    (cli.directory / "finish").unlink(missing_ok=True)
    monkeypatch.setattr(mod, "_INIT_TIMEOUT_SEC", 60)
    assert _refresh(client).json()["stage"] == "qr_ready"
    assert _refresh(client).status_code == 409
    assert client.post("/api/channels/qr/login-action", json={"action": "invalid"}).status_code == 422
    # Two owned accounts use separate isolated homes so both can generate QR concurrently without clobbering
    assert _create_cli(client, "second", setup="new").status_code == 200
    assert _challenge(client, "second")["stage"] == "qr_ready"
    assert client.delete("/api/channels/qr").status_code == 200
    assert client.delete("/api/channels/second").status_code == 200


def test_fresh_install_delete_interrupted_recovery_and_binding_mismatch(client, cli):
    import re
    from core.channels_adapter import ChannelDeliveryError

    # Blocker #3: fresh host (0 host profiles) can create, scan, and delete its first QR account cleanly
    cli.profiles([])
    cli.configure(save_then_fail=True)  # Blocker #4a: CLI saves profile in isolated home then probe exits nonzero
    assert _create_cli(client, "qr", setup="new").status_code == 200
    assert _challenge(client)["stage"] == "qr_ready"
    cli.finish()
    _until(lambda: _challenge(client)["stage"] == "connected")
    assert client.get("/api/channels/qr").json()["config"]["cli_app_id"] == "cli_created"

    # Blocker #5: replacing isolated profile appId blocks BOTH outbound delivery AND reconnect inbound consume
    iso_home = client.state.channels._session_dir("qr") / "lark_cli_home"
    cli.profiles([_profile("pca-qr", "cli_rogue")], home=iso_home)
    adapter = client.state.channels.live_adapter("qr")
    with pytest.raises(ChannelDeliveryError, match="cli_created"):
        adapter.deliver_text({"external_chat_id": "oc_1"}, "hello")
    before_consume = sum(1 for c in cli.calls() if c[:2] == ["event", "consume"])
    assert client.post("/api/channels/qr/reconnect").status_code == 200
    _until(lambda: client.get("/api/channels/qr").json()["status"] == "error")
    assert "cli_created" in (client.get("/api/channels/qr").json()["error"] or "")
    assert sum(1 for c in cli.calls() if c[:2] == ["event", "consume"]) == before_consume

    # Tampered isolated profile (cli_rogue != cli_created) skips CLI keychain remove so unrelated credentials aren't touched
    remove_before = sum(1 for c in cli.raw_calls() if c["args"][:2] in (["config", "remove"], ["profile", "remove"]))
    assert client.delete("/api/channels/qr").status_code == 200
    assert not iso_home.exists()
    assert sum(1 for c in cli.raw_calls() if c["args"][:2] in (["config", "remove"], ["profile", "remove"])) == remove_before

    # Blocker #4b: server restart after isolated CLI save but before PCA persisted cli_app_id recovers on start()
    cli.configure()
    assert _create_cli(client, "rec", setup="new", enabled=False).status_code == 200
    rec_iso = client.state.channels._session_dir("rec") / "lark_cli_home"
    cli.profiles([_profile("pca-rec", "cli_recovered")], home=rec_iso)
    assert client.post("/api/channels/rec/enable").status_code == 200
    _until(lambda: client.get("/api/channels/rec").json()["status"] == "connected")
    assert client.get("/api/channels/rec").json()["config"]["cli_app_id"] == "cli_recovered"

    # Blocker #4c: stale adapter cannot write cli_app_id after being replaced under ChannelManager._lock
    old_adapter = client.state.channels.live_adapter("rec")
    assert client.post("/api/channels/rec/reconnect").status_code == 200
    new_adapter = client.state.channels.live_adapter("rec")
    assert old_adapter is not new_adapter
    assert old_adapter.persist_config({"cli_app_id": "cli_stale"}) is False
    assert client.get("/api/channels/rec").json()["config"]["cli_app_id"] == "cli_recovered"


@pytest.mark.parametrize("init", [False, True])
def test_cli_process_group_teardown(client, cli, init):
    import os

    if os.name != "posix":
        pytest.skip("POSIX process-group check")
    cli.configure(child=True)
    if init:
        assert _create_cli(client, "qr", setup="new").status_code == 200
        assert _challenge(client)["stage"] == "qr_ready"
    else:
        cli.profiles([_profile("consume", "cli_consume")])
        assert _create_cli(client, "qr", "consume").status_code == 200
    child = cli.directory / "child"
    _until(lambda: child.exists() and child.read_text())
    pid = int(child.read_text())
    os.kill(pid, 0)
    if init:
        assert client.delete("/api/channels/qr").status_code == 200
    else:
        client.state.channels.live_adapter("qr").stop()
    with pytest.raises(ProcessLookupError):
        os.kill(pid, 0)


def test_cli_npm_binary_resolution(tmp_path):
    import os
    from plugins.feishu.adapter import FeishuChannelAdapter

    package = tmp_path / "@larksuite/cli"
    wrapper = package / "scripts/run.js"
    wrapper.parent.mkdir(parents=True)
    wrapper.touch()
    link = tmp_path / "lark-cli"
    link.symlink_to(wrapper)
    find = FeishuChannelAdapter._find_cli_bin
    assert find(str(link)) == str(wrapper)
    binary = package / "bin" / ("lark-cli.exe" if os.name == "nt" else "lark-cli")
    binary.parent.mkdir()
    binary.touch(mode=0o755)
    assert find(str(link)) == str(binary)
    custom = tmp_path / "fake-lark-cli"
    custom.touch(mode=0o755)
    assert find(str(custom)) == str(custom)


def test_event_status_failure_and_cache_expiry(cli, monkeypatch):
    import plugins.feishu.adapter as mod

    cli.profiles([_profile("first", "cli_first")])
    cli.configure(fail_status=True)
    info = mod._query_lark_cli_profiles()
    assert info["available"] and info["error"] is None
    assert [p["name"] for p in info["profiles"]] == ["first"]
    assert info["external_active_app_ids"] == set()
    cli.profiles([])
    assert mod._query_lark_cli_profiles()["profiles"] == info["profiles"]
    monkeypatch.setattr(mod, "_PROFILE_CACHE_TTL", 0)
    assert mod._query_lark_cli_profiles()["profiles"] == []


def test_init_startup_failure_surfaces_unavailable_and_owned_app_stays_bound(client, cli):
    cli.configure(silent=True, fail_init=True, init_stderr='{"ok": false, "error": {"message": "keychain access denied"}}')
    cli.finish()
    assert _create_cli(client, "qr", setup="new").status_code == 200
    _until(lambda: _challenge(client)["stage"] == "unavailable")
    ch = _challenge(client)
    assert "keychain access denied" in ch["message"]
    assert ch["actions"] == ["refresh_qr"]

    # Complete init, then if host also has the same cli_app_id and owned account switches to websocket, app_id stays marked bound
    cli.configure()
    (cli.directory / "finish").unlink(missing_ok=True)
    assert _refresh(client).json()["stage"] == "qr_ready"
    cli.finish()
    _until(lambda: _challenge(client)["stage"] == "connected")
    cli.profiles([_profile("host-dup", "cli_created")])
    assert client.patch("/api/channels/qr", json={"config": {"connection_mode": "websocket", "app_id": "cli_w", "app_secret": "sec_w"}}).status_code == 200
    drivers = {d["id"]: d for d in client.get("/api/channel-drivers").json()}
    dup_entry = next(p for p in drivers["feishu"]["lark_cli"]["profiles"] if p["name"] == "host-dup")
    assert dup_entry["in_use"] == "account"
    assert dup_entry["bound_account"]["id"] == "qr"


def test_round2_env_isolation_short_socket_logout_and_relative_session(client, cli, monkeypatch, tmp_path):
    import os
    import socket
    from plugins.feishu.adapter import FeishuChannelAdapter

    # Round-2 Findings 1 & 3: inherited LARKSUITE_CLI_CONFIG_DIR + APP_ID/APP_SECRET must NEVER affect owned accounts
    shared_cfg = tmp_path / "shared_cli_cfg"
    shared_cfg.mkdir()
    (shared_cfg / "profiles.json").write_text(json.dumps([_profile("pca-qr", "cli_shared_keep", active=True)]))
    monkeypatch.setenv("LARKSUITE_CLI_CONFIG_DIR", str(shared_cfg))
    monkeypatch.setenv("LARKSUITE_CLI_APP_ID", "cli_rogue_env")
    monkeypatch.setenv("LARKSUITE_CLI_APP_SECRET", "sec_rogue_env")

    assert _create_cli(client, "qr", setup="new").status_code == 200
    assert _challenge(client)["stage"] == "qr_ready"
    cli.finish()
    _until(lambda: _challenge(client)["stage"] == "connected")
    # Shared config dir was NEVER touched; no owned subprocess ever saw rogue APP_ID/APP_SECRET or shared_cfg
    assert json.loads((shared_cfg / "profiles.json").read_text())[0]["appId"] == "cli_shared_keep"
    owned_calls = [c for c in cli.raw_calls() if c["args"][:2] in (["config", "init"], ["event", "consume"])]
    assert owned_calls
    for call in owned_calls:
        assert call["cfg_dir"] != str(shared_cfg)
        assert call["app_id_env"] is None and call["app_secret_env"] is None

    # Round-2 Finding 4: POST /logout rejected with 409 on both enabled and disabled owned accounts, preserving binding
    iso_home = client.state.channels._session_dir("qr").resolve() / "lark_cli_home"
    assert client.post("/api/channels/qr/logout").status_code == 409
    assert iso_home.exists()
    assert client.post("/api/channels/qr/disable").status_code == 200
    assert client.post("/api/channels/qr/logout").status_code == 409
    assert iso_home.exists() and client.get("/api/channels/qr").json()["config"]["cli_app_id"] == "cli_created"
    assert client.post("/api/channels/qr/enable").status_code == 200
    _until(lambda: client.get("/api/channels/qr").json()["status"] == "connected")

    # Round-2 Finding 5: relative session_dir resolves to absolute HOME/CONFIG_DIR even when deliver_file changes cwd
    rel_base = tmp_path / "rel_cwd"
    rel_base.mkdir()
    monkeypatch.chdir(rel_base)
    adapter = client.state.channels.live_adapter("qr")
    assert adapter is not None
    rel_session = Path("rel_sessions/qr_rel")
    rel_home = (rel_base / rel_session / "lark_cli_home").resolve()
    cli.profiles([_profile("pca-qr", "cli_created")], home=rel_home)
    adapter.session_dir = rel_session
    f_dir = tmp_path / "other_files"
    f_dir.mkdir()
    sample = f_dir / "doc.pdf"
    sample.write_bytes(b"%PDF-1.4")
    receipt = adapter.deliver_file({"external_chat_id": "oc_chat_1"}, sample)
    assert receipt.ok is True
    send_call = [c for c in cli.raw_calls() if c["args"][:2] == ["im", "+messages-send"]][-1]
    assert Path(send_call["home"]).is_absolute() and Path(send_call["cfg_dir"]).is_absolute()
    assert Path(send_call["home"]) == rel_home
    assert send_call["app_id_env"] is None and send_call["app_secret_env"] is None

    # Restore original session_dir and verify delete stops ONLY isolated bus (not shared_cfg)
    adapter.session_dir = client.state.channels._session_dir("qr")
    assert client.delete("/api/channels/qr").status_code == 200
    stop_calls = [c for c in cli.raw_calls() if c["args"][:2] == ["event", "stop"]]
    assert stop_calls and all(c["cfg_dir"] != str(shared_cfg) for c in stop_calls)
    assert json.loads((shared_cfg / "profiles.json").read_text())[0]["appId"] == "cli_shared_keep"

    # Round-2 Finding 2: long desktop-style path (>130 bytes) gets short AF_UNIX-safe symlink cleaned on release
    if os.name == "posix":
        deep_session = tmp_path / ("Library/Application Support/ServiceAgent/" + "x" * 60) / "channel_sessions/feishu-1234abcd"
        deep_home = FeishuChannelAdapter._isolated_home_dir(deep_session)
        env = FeishuChannelAdapter._cli_env(home_dir=deep_home)
        cfg_path = Path(env["LARKSUITE_CLI_CONFIG_DIR"])
        sock_dir = cfg_path / "events" / "cli_1234567890abcdef"
        sock_dir.mkdir(parents=True, exist_ok=True)
        sock_path = str(sock_dir / "bus.sock")
        assert len(sock_path.encode("utf-8")) <= 100
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            s.bind(sock_path)
        finally:
            s.close()
            os.unlink(sock_path)
        FeishuChannelAdapter.release_account({"cli_profile_owned": True, "cli_profile": "pca-deep"}, deep_session)
        assert not deep_home.exists() and not cfg_path.exists() and not cfg_path.is_symlink()


def test_round3_security_isolation_and_lifecycle_guards(client, cli, monkeypatch, tmp_path):
    import os
    from plugins.feishu.adapter import FeishuChannelAdapter

    # P1 #1: unsigned webhook traffic to lark_cli and websocket accounts is rejected with 403
    cli.profiles([_profile("prod", "cli_app_1")])
    assert _create_cli(client, "qr", setup="new").status_code == 200
    assert _challenge(client)["stage"] == "qr_ready"
    cli.finish()
    _until(lambda: _challenge(client)["stage"] == "connected")
    forged = {
        "schema": "2.0",
        "header": {"event_id": "evt_forged_1", "event_type": "im.message.receive_v1"},
        "event": {
            "sender": {"sender_type": "user", "sender_id": {"open_id": "ou_attacker"}},
            "message": {"message_id": "om_forged_1", "chat_id": "oc_forged", "chat_type": "p2p",
                        "message_type": "text", "content": json.dumps({"text": "spoofed"})},
        },
    }
    before_cids = {c["contact_id"] for c in client.get("/api/conversations").json()}
    resp = client.post("/api/channels/qr/webhook", json=forged)
    assert resp.status_code == 403
    assert client.get("/api/channels/qr/webhook").status_code == 403
    assert {c["contact_id"] for c in client.get("/api/conversations").json()} == before_cids

    # P1 #2: case-insensitive account ID uniqueness protects macOS/Windows session dirs
    assert _create_cli(client, "Work", setup="new", enabled=False).status_code == 200
    assert _create_cli(client, "work", setup="new", enabled=False).status_code == 409
    assert _create_cli(client, "Web", setup="new", enabled=False).status_code == 409
    assert client.delete("/api/channels/Work").status_code == 200

    # P1 #8: logout and delete stay guarded even when feishu driver is unavailable
    iso_home = client.state.channels._session_dir("qr").resolve() / "lark_cli_home"
    saved_driver = client.state.channels._drivers.pop("feishu")
    try:
        assert client.post("/api/channels/qr/logout").status_code == 409
        assert iso_home.exists()
        assert client.delete("/api/channels/qr").status_code == 409
        assert iso_home.exists()
    finally:
        client.state.channels._drivers["feishu"] = saved_driver

    # P1 #3: verified owned delete cleans CLI keychain via isolated config remove; failure aborts delete
    cli.configure(fail_remove=True)
    assert client.delete("/api/channels/qr").status_code == 502
    assert iso_home.exists()
    cli.configure(fail_remove=False)
    assert client.delete("/api/channels/qr").status_code == 200
    assert not iso_home.exists()
    remove_calls = [c for c in cli.raw_calls() if c["args"][:2] == ["config", "remove"]]
    assert remove_calls and all(c["home"] == str(iso_home) for c in remove_calls)

    # P1 #4, #5, #6: reused profiles strip credential-provider overrides & resolve relative LARKSUITE_CLI_CONFIG_DIR;
    # owned profiles strip all workspace markers (OPENCLAW_CLI, HERMES_QUIET, HERMES_GATEWAY_TOKEN, LARK_CHANNEL)
    rel_work = tmp_path / "rel_workspace"
    rel_cfg = rel_work / "custom_cli_cfg"
    rel_cfg.mkdir(parents=True)
    (rel_cfg / "profiles.json").write_text(json.dumps([
        _profile("prod", "cli_app_1"),
        _profile("cli_app_1", "cli_app_2"),  # profile whose name equals another profile's App ID (name-first!)
    ]))
    monkeypatch.chdir(rel_work)
    monkeypatch.setenv("LARKSUITE_CLI_CONFIG_DIR", "custom_cli_cfg")
    monkeypatch.setenv("LARKSUITE_CLI_USER_ACCESS_TOKEN", "u-rogue")
    monkeypatch.setenv("LARKSUITE_CLI_TENANT_ACCESS_TOKEN", "t-rogue")
    monkeypatch.setenv("LARKSUITE_CLI_TENANT_ACCESS_TOKEN_SOURCE", "credential-store")
    monkeypatch.setenv("LARKSUITE_CLI_AUTH_PROXY", "http://127.0.0.1:16384")
    monkeypatch.setenv("LARKSUITE_CLI_PROXY_KEY", "secret-proxy-key")
    monkeypatch.setenv("LARKSUITE_CLI_PROFILE", "wrong-profile")
    monkeypatch.setenv("FEISHU_APP_ID", "cli_wrong")
    monkeypatch.setenv("FEISHU_APP_SECRET", "sec_wrong")
    monkeypatch.setenv("OPENCLAW_CLI", "1")
    monkeypatch.setenv("HERMES_QUIET", "1")
    monkeypatch.setenv("HERMES_GATEWAY_TOKEN", "gtok")
    monkeypatch.setenv("LARK_CHANNEL", "1")

    # P1 #7: name-first precedence + App ID selector duplicate detection
    # 1) Create account selecting "cli_app_1" -> matches profile named "cli_app_1" (appId=cli_app_2) first!
    assert _create_cli(client, "named-collision", "cli_app_1", enabled=False).status_code == 200
    # "prod" (appId=cli_app_1) is still distinct and selectable!
    assert _create_cli(client, "reused-prod", "prod").status_code == 200
    _until(lambda: client.get("/api/channels/reused-prod").json()["status"] == "connected")
    # Now remove "named-collision" and switch to a clean 1-profile config to verify App ID selector deduplication
    assert client.delete("/api/channels/named-collision").status_code == 200
    assert client.delete("/api/channels/reused-prod").status_code == 200
    (rel_cfg / "profiles.json").write_text(json.dumps([_profile("prod", "cli_app_1")]))
    # Existing account selects by App ID "cli_app_1" -> driver_info marks "prod" as bound, and creating "prod" fails 409
    assert _create_cli(client, "by-appid", "cli_app_1").status_code == 200
    _until(lambda: client.get("/api/channels/by-appid").json()["status"] == "connected")
    drivers = {d["id"]: d for d in client.get("/api/channel-drivers").json()}
    prod_entry = next(p for p in drivers["feishu"]["lark_cli"]["profiles"] if p["name"] == "prod")
    assert prod_entry["in_use"] == "account" and prod_entry["bound_account"]["id"] == "by-appid"
    assert _create_cli(client, "dup-by-name", "prod", enabled=False).status_code == 409

    # Verify reused file send resolves relative LARKSUITE_CLI_CONFIG_DIR from server cwd, not attachment dir,
    # and strips all credential-provider env overrides
    attach_dir = tmp_path / "attachments_elsewhere"
    attach_dir.mkdir()
    sample = attach_dir / "note.txt"
    sample.write_text("hi")
    reused_adapter = client.state.channels.live_adapter("by-appid")
    assert reused_adapter is not None
    assert reused_adapter.deliver_file({"external_chat_id": "oc_1"}, sample).ok is True
    send_call = [c for c in cli.raw_calls() if c["args"][:2] == ["im", "+messages-send"]][-1]
    assert Path(send_call["cwd"]).resolve() == attach_dir.resolve()
    assert Path(send_call["cfg_dir"]).resolve() == rel_cfg.resolve()
    assert send_call["cred_envs"] == {}
    assert client.delete("/api/channels/by-appid").status_code == 200

    # P1 #5: owned account strips OPENCLAW_CLI / HERMES_QUIET / HERMES_GATEWAY_TOKEN / LARK_CHANNEL
    assert _create_cli(client, "qr2", setup="new").status_code == 200
    assert _challenge(client, "qr2")["stage"] == "qr_ready"
    init2 = [c for c in cli.raw_calls() if c["args"][:2] == ["config", "init"]][-1]
    assert init2["ws_envs"] == {} and init2["cred_envs"] == {}
    assert client.delete("/api/channels/qr2").status_code == 200

    # P2 #1: relative or unusable XDG_RUNTIME_DIR falls back cleanly to /tmp/pca-lc-<uid>
    if os.name == "posix":
        deep_session = tmp_path / ("Library/Application Support/ServiceAgent/" + "y" * 60) / "channel_sessions/feishu-xdg"
        deep_home = FeishuChannelAdapter._isolated_home_dir(deep_session)
        monkeypatch.setenv("XDG_RUNTIME_DIR", "rel/xdg")
        env_rel = FeishuChannelAdapter._cli_env(home_dir=deep_home)
        assert Path(env_rel["LARKSUITE_CLI_CONFIG_DIR"]).is_absolute()
        assert env_rel["LARKSUITE_CLI_CONFIG_DIR"].startswith(f"/tmp/pca-lc-{os.getuid()}/")
        bad_xdg = tmp_path / "bad_xdg_file"
        bad_xdg.write_text("not a dir")
        monkeypatch.setenv("XDG_RUNTIME_DIR", str(bad_xdg))
        env_bad = FeishuChannelAdapter._cli_env(home_dir=deep_home)
        assert Path(env_bad["LARKSUITE_CLI_CONFIG_DIR"]).is_absolute()
        assert env_bad["LARKSUITE_CLI_CONFIG_DIR"].startswith(f"/tmp/pca-lc-{os.getuid()}/")
        FeishuChannelAdapter.release_account({"cli_profile_owned": True, "cli_profile": "pca-xdg"}, deep_session)
        assert not deep_home.exists() and not Path(env_bad["LARKSUITE_CLI_CONFIG_DIR"]).is_symlink()
