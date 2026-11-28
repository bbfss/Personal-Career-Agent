import asyncio
import json
import shutil
import time
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient

from core.server import create_app
from plugins.dingtalk.adapter import BOT_MESSAGE_TOPIC, compute_dingtalk_signature

ROOT = Path(__file__).resolve().parent.parent


@pytest.fixture()
def client(tmp_path, monkeypatch):
    ws = tmp_path / "workspace"
    shutil.copytree(ROOT / "examples" / "workspace", ws)
    (ws / "files").mkdir(exist_ok=True)
    (ws / "files" / "入职指南.pdf").write_bytes(b"%PDF-1.4 dingtalk")
    (ws / "files" / "站点路线.png").write_bytes(b"\x89PNG\r\n\x1a\nding")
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


def _attach_mock_dingtalk_http(adapter, calls: list[dict], token_prefix: str) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        url_str = str(request.url)
        path = request.url.path
        calls.append({
            "account": adapter.account_id,
            "method": request.method,
            "url": url_str,
            "path": path,
            "query": dict(request.url.params),
            "token": request.headers.get("x-acs-dingtalk-access-token", ""),
            "body": request.content,
        })
        if path == "/v1.0/oauth2/accessToken":
            body = json.loads(request.content.decode("utf-8"))
            return httpx.Response(200, json={
                "accessToken": f"{token_prefix}:{body['appKey']}",
                "expireIn": 7200,
            })
        if path == "/v1.0/robot/oToMessages/batchSend":
            return httpx.Response(200, json={"processQueryKey": f"pqk_oto_{adapter.account_id}_{len(calls)}"})
        if path == "/v1.0/robot/groupMessages/send":
            return httpx.Response(200, json={"processQueryKey": f"pqk_grp_{adapter.account_id}_{len(calls)}"})
        if path == "/media/upload":
            media_type = request.url.params.get("type", "file")
            return httpx.Response(200, json={"errcode": 0, "errmsg": "ok", "media_id": f"@media_{media_type}_{adapter.account_id}"})
        if "/robot/sendBySession" in path:
            return httpx.Response(200, json={"errcode": 0, "errmsg": "ok"})
        return httpx.Response(404, json={"message": "not found"})

    adapter._http.close()
    adapter._http = httpx.Client(transport=httpx.MockTransport(handler))


def _attach_mock_feishu_http(adapter, calls: list[dict], token_prefix: str) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        calls.append({
            "account": adapter.account_id,
            "path": path,
            "auth": request.headers.get("authorization", ""),
            "body": request.content,
        })
        if path == "/open-apis/auth/v3/tenant_access_token/internal":
            return httpx.Response(200, json={"code": 0, "tenant_access_token": f"{token_prefix}:feishu", "expire": 7200})
        if path == "/open-apis/im/v1/messages":
            return httpx.Response(200, json={"code": 0, "data": {"message_id": f"om_feishu_{len(calls)}"}})
        return httpx.Response(404, json={"code": 404})

    adapter._http.close()
    adapter._http = httpx.Client(transport=httpx.MockTransport(handler))


def test_dingtalk_multi_account_stream_frames_webhook_sig_and_outbound(client):
    drivers = {d["id"]: d for d in client.get("/api/channel-drivers").json()}
    assert drivers["dingtalk"]["implemented"] is True
    assert drivers["dingtalk"]["capabilities"]["long_connection"] is True
    assert drivers["dingtalk"]["capabilities"]["webhook"] is True

    # 同时创建两个隔离的钉钉机器人账号
    for body in (
        {
            "driver": "dingtalk",
            "id": "ding-hz",
            "name": "钉钉-杭州站",
            "config": {
                "client_id": "ding_key_hz",
                "client_secret": "ding_sec_hz",
                "robot_code": "robot_hz",
                "connection_mode": "webhook",
            },
        },
        {
            "driver": "dingtalk",
            "id": "ding-bj",
            "name": "钉钉-北京站",
            "config": {
                "client_id": "ding_key_bj",
                "client_secret": "ding_sec_bj",
                "connection_mode": "webhook",
            },
        },
    ):
        res = client.post("/api/channels", json=body)
        assert res.status_code == 200, res.text
        assert res.json()["status"] == "connected"

    api_calls: list[dict] = []
    ad_hz = client.state.channels.live_adapter("ding-hz")
    ad_bj = client.state.channels.live_adapter("ding-bj")
    assert ad_hz is not None and ad_bj is not None and ad_hz is not ad_bj
    assert ad_bj.robot_code == "ding_key_bj"  # 留空默认同 client_id
    _attach_mock_dingtalk_http(ad_hz, api_calls, "dt_hz")
    _attach_mock_dingtalk_http(ad_bj, api_calls, "dt_bj")

    # 1) Webhook 签名校验（非法签名与过期时间戳均返回 403）
    now_ms = str(int(time.time() * 1000))
    old_ms = str(int(time.time() * 1000) - 4000 * 1000)
    bad_sig = client.post(
        "/api/channels/ding-hz/webhook",
        json={"msgId": "m-bad", "senderStaffId": "s1", "msgtype": "text", "text": {"content": "hi"}},
        headers={"timestamp": now_ms, "sign": "invalid-sign"},
    )
    assert bad_sig.status_code == 403

    expired_sig = client.post(
        "/api/channels/ding-hz/webhook",
        json={"msgId": "m-old", "senderStaffId": "s1", "msgtype": "text", "text": {"content": "hi"}},
        headers={"timestamp": old_ms, "sign": compute_dingtalk_signature(old_ms, "ding_sec_hz")},
    )
    assert expired_sig.status_code == 403

    # 2) 合法 Webhook 入站（带未过期 sessionWebhook 与 senderUnionId）
    valid_sig = compute_dingtalk_signature(now_ms, "ding_sec_hz")
    r1 = client.post(
        "/api/channels/ding-hz/webhook",
        json={
            "msgId": "dt-msg-1",
            "conversationId": "cid_direct_1",
            "conversationType": "1",
            "senderStaffId": "staff_hz_001",
            "senderUnionId": "dt_union_rider_88",
            "senderNick": "陈师傅",
            "msgtype": "text",
            "text": {"content": "你好，请问杭州站包住吗？"},
            "sessionWebhook": "https://oapi.dingtalk.com/robot/sendBySession?session=hz-active",
            "sessionWebhookExpiredTime": int((time.time() + 1800) * 1000),
        },
        headers={"timestamp": now_ms, "sign": valid_sig},
    )
    assert r1.status_code == 200 and r1.json()["ok"] is True
    cid = r1.json()["contact_id"]

    # 未过期时回复优先走 sessionWebhook
    sent1 = client.post(f"/api/contacts/{cid}/messages", json={"text": "站点提供 4 人间宿舍"}).json()
    assert sent1[0]["meta"]["account_id"] == "ding-hz"
    assert sent1[0]["meta"]["delivery"] == "session_webhook"
    assert any("/robot/sendBySession" in c["path"] for c in api_calls)

    # 3) Stream 模式帧处理：SYSTEM PING -> ACK，CALLBACK 机器人消息 -> 共享同一骑手会话 + ACK
    sent_frames: list[dict] = []

    class FakeWS:
        async def send(self, data: str) -> None:
            sent_frames.append(json.loads(data))

    ws = FakeWS()
    ping_frame = json.dumps({
        "specVersion": "1.0",
        "type": "SYSTEM",
        "headers": {"topic": "ping", "messageId": "ping-001"},
        "data": json.dumps({"opaque": "echo-me"}),
    })
    asyncio.run(ad_bj._handle_stream_frame(ws, ping_frame))
    assert sent_frames[0]["code"] == 200
    assert sent_frames[0]["headers"]["messageId"] == "ping-001"
    assert json.loads(sent_frames[0]["data"]) == {"opaque": "echo-me"}

    # 同一骑手通过 ding-bj（另一钉钉应用，相同 senderUnionId，发 richText，无 sessionWebhook）→ 共享同一会话！
    cb_payload = {
        "msgId": "dt-msg-2",
        "conversationId": "cid_bj_direct_2",
        "conversationType": "1",
        "senderStaffId": "staff_bj_999",
        "senderUnionId": "dt_union_rider_88",
        "senderNick": "陈师傅",
        "msgtype": "richText",
        "content": {"richText": [{"text": "北京站点也招人吗？"}]},
    }
    cb_frame = json.dumps({
        "specVersion": "1.0",
        "type": "CALLBACK",
        "headers": {"topic": BOT_MESSAGE_TOPIC, "messageId": "cb-002"},
        "data": json.dumps(cb_payload, ensure_ascii=False),
    })
    asyncio.run(ad_bj._handle_stream_frame(ws, cb_frame))
    assert sent_frames[1]["code"] == 200 and sent_frames[1]["headers"]["messageId"] == "cb-002"

    # 核实归并到同一个 contact_id，历史合并，活跃路由已切至 ding-bj
    msgs = [m for m in client.get(f"/api/contacts/{cid}/messages").json() if m["role"] == "customer"]
    assert [m["text"] for m in msgs] == ["你好，请问杭州站包住吗？", "北京站点也招人吗？"]

    # ding-bj 无 sessionWebhook → 自动走 OpenAPI oToMessages/batchSend 且用 ding-bj 独立 token
    sent2 = client.post(f"/api/contacts/{cid}/messages", json={"text": "北京站目前也在招"}).json()
    assert sent2[0]["meta"]["account_id"] == "ding-bj"
    oto = next(c for c in api_calls if c["account"] == "ding-bj" and c["path"] == "/v1.0/robot/oToMessages/batchSend")
    assert oto["token"] == "dt_bj:ding_key_bj"
    oto_body = json.loads(oto["body"])
    assert oto_body["robotCode"] == "ding_key_bj"
    assert oto_body["userIds"] == ["staff_bj_999"]
    assert oto_body["msgKey"] == "sampleText"

    # 4) 文件与图片上传（media/upload -> sampleFile / sampleImageMsg）及定位 Markdown
    assert client.post(f"/api/contacts/{cid}/files", json={"path": "入职指南.pdf"}).status_code == 200
    assert any(c["path"] == "/media/upload" and c["query"]["type"] == "file" for c in api_calls)
    last_oto_file = [c for c in api_calls if c["path"] == "/v1.0/robot/oToMessages/batchSend"][-1]
    file_body = json.loads(last_oto_file["body"])
    assert file_body["msgKey"] == "sampleFile"
    assert json.loads(file_body["msgParam"]) == {
        "mediaId": "@media_file_ding-bj",
        "fileName": "入职指南.pdf",
        "fileType": "pdf",
    }

    assert client.post(f"/api/contacts/{cid}/files", json={"path": "站点路线.png"}).status_code == 200
    assert any(c["path"] == "/media/upload" and c["query"]["type"] == "image" for c in api_calls)
    last_oto_img = [c for c in api_calls if c["path"] == "/v1.0/robot/oToMessages/batchSend"][-1]
    img_body = json.loads(last_oto_img["body"])
    assert img_body["msgKey"] == "sampleImageMsg"
    assert json.loads(img_body["msgParam"]) == {"photoURL": "@media_image_ding-bj"}

    jobs = client.get("/api/jobs").json()
    job = next(j for j in jobs if j.get("location"))
    loc = client.post(
        "/api/tools/send_map_location",
        json={"arguments": {"job_id": job["id"]}, "contact_id": cid},
    ).json()
    assert loc["ok"] is True
    last_oto_loc = [c for c in api_calls if c["path"] == "/v1.0/robot/oToMessages/batchSend"][-1]
    loc_body = json.loads(last_oto_loc["body"])
    assert loc_body["msgKey"] == "sampleMarkdown"
    assert "打开高德地图导航" in json.loads(loc_body["msgParam"])["text"]

    # 5) 群聊消息（conversationType == "2"）出站走 groupMessages/send
    grp_frame = json.dumps({
        "specVersion": "1.0",
        "type": "CALLBACK",
        "headers": {"topic": BOT_MESSAGE_TOPIC, "messageId": "cb-grp-1"},
        "data": json.dumps({
            "msgId": "dt-grp-1",
            "conversationId": "cid_open_group_555",
            "conversationType": "2",
            "senderStaffId": "staff_grp_member",
            "senderNick": "群里骑手",
            "msgtype": "text",
            "text": {"content": "群里问一下早班时间"},
        }, ensure_ascii=False),
    })
    asyncio.run(ad_hz._handle_stream_frame(ws, grp_frame))
    grp_cid = next(
        c["contact_id"] for c in client.get("/api/conversations", params={"account_id": "ding-hz"}).json()
        if c["contact_id"] != cid
    )
    assert client.post(f"/api/contacts/{grp_cid}/messages", json={"text": "早班 6:30 到站"}).status_code == 200
    grp_send = next(c for c in api_calls if c["path"] == "/v1.0/robot/groupMessages/send")
    grp_body = json.loads(grp_send["body"])
    assert grp_body["robotCode"] == "robot_hz"
    assert grp_body["openConversationId"] == "cid_open_group_555"


def test_cross_channel_shared_rider_between_feishu_and_dingtalk(client):
    """同一骑手先在飞书咨询，再在钉钉用同一手机号发消息：必须共享同一会话且双向路由清晰。"""
    assert client.post("/api/channels", json={
        "driver": "feishu",
        "id": "feishu-main",
        "name": "飞书主号",
        "config": {"app_id": "cli_x", "app_secret": "sec_x", "connection_mode": "webhook"},
    }).status_code == 200
    assert client.post("/api/channels", json={
        "driver": "dingtalk",
        "id": "ding-main",
        "name": "钉钉主号",
        "config": {"client_id": "dt_x", "client_secret": "dt_sec_x", "connection_mode": "webhook"},
    }).status_code == 200

    feishu_calls: list[dict] = []
    ding_calls: list[dict] = []
    _attach_mock_feishu_http(client.state.channels.live_adapter("feishu-main"), feishu_calls, "fs")
    _attach_mock_dingtalk_http(client.state.channels.live_adapter("ding-main"), ding_calls, "dt")

    # 1) 骑手先在飞书发消息（带手机号）
    r_fs = client.post("/api/channels/feishu-main/webhook", json={
        "schema": "2.0",
        "header": {"event_id": "fs-cross-1", "event_type": "im.message.receive_v1"},
        "event": {
            "sender": {
                "sender_id": {"open_id": "ou_cross_1", "union_id": "on_cross_1"},
                "sender_type": "user",
                "sender_name": "王骑手",
                "mobile": "13800138000",
            },
            "message": {
                "message_id": "om_cross_1",
                "chat_id": "oc_cross_1",
                "chat_type": "p2p",
                "message_type": "text",
                "content": json.dumps({"text": "我在飞书先咨询一下"}, ensure_ascii=False),
            },
        },
    })
    assert r_fs.status_code == 200
    cid = r_fs.json()["contact_id"]

    # 2) 同一骑手换到钉钉发消息（手机号带 +86 和横杠，归一化后相同）
    now_ms = str(int(time.time() * 1000))
    r_dt = client.post(
        "/api/channels/ding-main/webhook",
        json={
            "msgId": "dt-cross-1",
            "conversationId": "cid_cross_dt",
            "conversationType": "1",
            "senderStaffId": "staff_cross_1",
            "senderNick": "王骑手",
            "senderMobile": "+86 138-0013-8000",
            "msgtype": "text",
            "text": {"content": "我又在钉钉找你了"},
        },
        headers={"timestamp": now_ms, "sign": compute_dingtalk_signature(now_ms, "dt_sec_x")},
    )
    assert r_dt.status_code == 200
    assert r_dt.json()["contact_id"] == cid

    # 核实共享同一个会话与两条跨平台身份
    contact = client.get(f"/api/contacts/{cid}").json()
    assert contact["conversation"]["channel"] == "dingtalk"
    assert contact["conversation"]["channel_account_id"] == "ding-main"
    assert {(i["driver"], i["account_id"]) for i in contact["identities"]} == {
        ("feishu", "feishu-main"),
        ("dingtalk", "ding-main"),
    }
    texts = [m["text"] for m in client.get(f"/api/contacts/{cid}/messages").json() if m["role"] == "customer"]
    assert texts == ["我在飞书先咨询一下", "我又在钉钉找你了"]

    # 默认回复走钉钉（最新活跃账号）
    assert client.post(f"/api/contacts/{cid}/messages", json={"text": "钉钉收到！"}).status_code == 200
    assert any(c["path"] == "/v1.0/robot/oToMessages/batchSend" for c in ding_calls)
    assert not any(c["path"] == "/open-apis/im/v1/messages" for c in feishu_calls)

    # 显式指定从飞书补发
    assert client.post(
        f"/api/contacts/{cid}/messages",
        json={"text": "飞书同步发您一份", "account_id": "feishu-main"},
    ).status_code == 200
    assert any(c["path"] == "/open-apis/im/v1/messages" for c in feishu_calls)
