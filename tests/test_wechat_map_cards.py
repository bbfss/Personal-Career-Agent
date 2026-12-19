"""GeWe is mocked throughout: no credential, personal data, or live send is needed."""
import importlib
import time
from urllib.parse import parse_qs, urlsplit
from xml.etree import ElementTree as ET

import httpx
import pytest

from core.channels_adapter import ChannelDeliveryError, ChannelError
from test_wechat_channel import _wait_until, _wx_msg, client, mock_mimicwx

cards = importlib.import_module("plugins.wechat-channel._map_cards")
CFG = {"gewe_api_origin": "https://gateway.example", "gewe_token": "fixture-only",
       "gewe_app_id": "demo-app", "map_delivery_mode": "amap_link_card"}
PEER = "wxid_fixture"
TARGET = {"meta": {"wechat_conversation_id": PEER}, "external_chat_id": PEER}
POINT = dict(title='测试站 & A', address='大门 "东"', longitude=113.9, latitude=22.5)


def reply(url, *, peer=PEER, kind=5, ret=200, msg_id="901", code=200):
    return httpx.Response(code, request=httpx.Request("POST", url), json={
        "ret": ret, "data": {"toWxid": peer, "type": kind, "newMsgId": msg_id}})


@pytest.mark.parametrize("style,path,kind", [("amap_link_card", "postLink", 5), ("wechat_location", "postLocation", 48)])
def test_card_from_tool_to_receipt(client, mock_mimicwx, monkeypatch, style, path, kind):
    calls = []

    def record(url, *, headers, json):
        calls.append((url, headers, json))
        return reply(url, kind=kind)

    monkeypatch.setattr(cards, "_post", record)
    config = {**CFG, "base_url": mock_mimicwx.base_url, "api_token": "wx-secret-061",
              "map_delivery_mode": style, "default_reply_mode": "human"}
    create = client.post("/api/channels", json={"driver": "wechat-channel", "id": "wx-map",
                                                "name": "离线测试", "config": config})
    assert create.status_code == 200 and CFG["gewe_token"] not in create.text
    adapter = client.state.channels.live_adapter("wx-map")
    assert _wait_until(lambda: adapter.health().get("ws_connected") is True)
    mock_mimicwx.push_ws({"type": "db_message", "message": _wx_msg("fixture-1", conversation_id=PEER,
                        sender_id=PEER, create_time=int(time.time()) + 1)})
    conversations = lambda: client.get("/api/conversations", params={"account_id": "wx-map"}).json()
    assert _wait_until(conversations)
    cid = conversations()[0]["contact_id"]
    job = next(j for j in client.get("/api/jobs").json() if j.get("location"))
    result = client.post("/api/tools/send_map_location", json={
        "arguments": {"job_id": job["id"]}, "contact_id": cid}).json()
    assert result["ok"] and result["result"]["location_format"] == style
    messages = [m for m in client.get(f"/api/contacts/{cid}/messages").json() if m["kind"] == "location"]
    assert len(messages) == len(calls) == 1 and not mock_mimicwx.sent_texts
    meta = messages[0]["meta"]
    assert (meta["location_format"], meta["delivery"], meta["external_msg_id"]) == (style, "gewe", "901")
    url, headers, body = calls[0]
    assert url == CFG["gewe_api_origin"] + "/gewe/v2/api/message/" + path
    assert headers == {"X-GEWE-TOKEN": CFG["gewe_token"]}
    assert body["appId"] == CFG["gewe_app_id"] and body["toWxid"] == PEER
    if kind == 5:
        u = urlsplit(body["linkUrl"])
        assert (u.scheme, u.hostname, u.path) == ("https", "uri.amap.com", "/marker")
        assert parse_qs(u.query) == {"name": [meta["title"]], "position": [f'{meta["longitude"]},{meta["latitude"]}']}
    else:
        pin = ET.fromstring(body["content"]).find("location").attrib
        assert (float(pin["x"]), float(pin["y"])) == pytest.approx((meta["latitude"], meta["longitude"]))
        assert (pin["poiname"], pin["label"]) == (meta["title"], meta["address"])


@pytest.mark.parametrize("bad", ["timeout", "http", "ret", "peer", "type", "id", "json"])
def test_uncertain_send_never_retries_or_falls_back(monkeypatch, bad):
    calls = []

    def fake(url, **kwargs):
        calls.append(url)
        if bad == "timeout":
            raise httpx.ReadTimeout("fixture")
        if bad == "json":
            return httpx.Response(200, request=httpx.Request("POST", url), text="not json")
        return reply(url, **{"http": {"code": 502}, "ret": {"ret": 500}, "peer": {"peer": "wxid_other"},
                             "type": {"kind": 48}, "id": {"msg_id": 0}}[bad])

    monkeypatch.setattr(cards, "_post", fake)
    with pytest.raises(ChannelDeliveryError):
        cards.send(CFG, TARGET, **POINT)
    assert len(calls) == 1 and calls[0].endswith("/postLink")


def test_recipient_and_account_boundaries(monkeypatch):
    def no_send(*a, **kw):
        pytest.fail("unsafe request")
    monkeypatch.setattr(cards, "_post", no_send)
    for sender, chat in (("同名客户", "同名客户"), ("wxid_member", "123@chatroom"), ("", PEER)):
        with pytest.raises(ChannelDeliveryError):
            cards.send(CFG, {"meta": {"wechat_conversation_id": sender}, "external_chat_id": chat}, **POINT)
    for cfg in ({"connection_mode": "home_bridge"}, {"gewe_token": ""}, {"gewe_api_origin": "http://example.com"},
                {"gewe_api_origin": "https://user:pass@gateway.example"}, {"map_delivery_mode": "unknown"}):
        with pytest.raises(ChannelError):
            cards.validate({**CFG, **cfg}, [], "wx-map")
    with pytest.raises(ChannelError):
        cards.validate(CFG, [{"id": "other", "driver": "wechat-channel", "config": CFG}], "wx-map")


def test_group_location_coordinates_and_xml_are_not_reinterpreted(monkeypatch):
    peer = "54321@chatroom"
    def capture(url, *, headers, json):
        assert json["toWxid"] == peer
        pin = ET.fromstring(json["content"]).find("location").attrib
        assert (pin["poiname"], pin["label"]) == (POINT["title"], POINT["address"])
        assert (pin["x"], pin["y"]) == ("22.5000000", "113.9000000")
        return reply(url, peer=peer, kind=48)
    monkeypatch.setattr(cards, "_post", capture)
    result = cards.send({**CFG, "map_delivery_mode": "wechat_location"},
                        {"meta": {"wechat_conversation_id": peer}, "external_chat_id": peer,
                         "external_user_id": "wxid_member"}, **POINT)
    assert result.ok
