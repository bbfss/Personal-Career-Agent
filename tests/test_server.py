import asyncio
import json
import shutil
import threading
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from core import agent, llm
from core.server import create_app, make_subscriber, sse_format
from core.tools import tool

ROOT = Path(__file__).resolve().parent.parent


@pytest.fixture()
def client(tmp_path, monkeypatch):
    ws = tmp_path / "workspace"
    shutil.copytree(ROOT / "examples" / "workspace", ws)
    (ws / "files").mkdir(exist_ok=True)
    (ws / "files" / "测试资料.txt").write_text("hello", encoding="utf-8")
    monkeypatch.setenv("PCA_WORKSPACE", str(ws))
    monkeypatch.setenv("PCA_DB", str(tmp_path / "console.db"))
    monkeypatch.setenv("PCA_BUBBLE_DELAY", "0")
    for k in ("LLM_BASE_URL", "LLM_MODEL", "LLM_API_KEY"):
        monkeypatch.delenv(k, raising=False)
    app = create_app()
    with TestClient(app) as c:
        c.state = app.state.pca
        yield c


def test_console_flow(client):
    assert client.get("/api/health").json()["llm"] is False

    r = client.post("/api/inbound", json={"name": "测试小王", "text": "你好，还招人吗"}).json()
    cid = r["contact_id"]
    assert r["message"]["role"] == "customer"
    # 同名再发：归到同一个人
    assert client.post("/api/inbound", json={"name": "测试小王", "text": "在吗"}).json()["contact_id"] == cid

    convs = client.get("/api/conversations", params={"q": "小王"}).json()
    assert [c["contact_id"] for c in convs] == [cid]
    row = convs[0]
    assert row["unread"] == 2 and row["last_text"] == "在吗" and row["status"] == "bot"
    assert set(row) == {"contact_id", "name", "stage", "channel", "status", "unread", "updated_at",
                        "last_text", "last_role", "last_kind", "open_handoff", "agent_id"}

    msgs = client.get(f"/api/contacts/{cid}/messages").json()
    assert len(msgs) == 2
    assert client.get("/api/conversations", params={"q": "小王"}).json()[0]["unread"] == 0

    sent = client.post(f"/api/contacts/{cid}/messages", json={"text": "在的\n\n你在哪个区？"}).json()
    assert [m["text"] for m in sent] == ["在的", "你在哪个区？"]
    assert all(m["role"] == "human" for m in sent)

    contact = client.patch(f"/api/contacts/{cid}", json={"updates": {"stage": "沟通中"}}).json()
    assert contact["meta"]["stage"] == "沟通中" and "变更记录" in contact["body"]
    assert set(contact) == {"id", "meta", "body", "schema", "conversation", "handoffs"}
    bad = client.patch(f"/api/contacts/{cid}", json={"updates": {"stage": "乱写"}})
    assert bad.status_code == 422 and "stage" in bad.json()["detail"]

    # 转人工
    client.state.store.create_handoff(cid, "要谈特殊待遇", "high")
    row = client.get("/api/conversations", params={"status": "human"}).json()[0]
    assert row["contact_id"] == cid and row["open_handoff"] is True
    assert len(client.get(f"/api/contacts/{cid}").json()["handoffs"]) == 1
    contact = client.post(f"/api/contacts/{cid}/status", json={"status": "bot"}).json()
    assert contact["conversation"]["status"] == "bot" and contact["handoffs"] == []
    assert client.post(f"/api/contacts/{cid}/status", json={"status": "x"}).status_code == 422

    # 文件
    files = client.get("/api/files").json()
    assert {"path": "测试资料.txt", "name": "测试资料.txt", "size": 5} in files
    m = client.post(f"/api/contacts/{cid}/files", json={"path": "测试资料.txt"}).json()
    assert m["kind"] == "file" and m["meta"]["size"] == 5 and m["meta"]["url"].startswith("/api/files/")
    assert client.get(m["meta"]["url"]).content == b"hello"
    up = client.post(f"/api/contacts/{cid}/files", files={"file": ("简历.txt", b"abc", "text/plain")}).json()
    assert up["meta"]["path"] == "uploads/简历.txt"
    # 未编码的 ../ 会被客户端规范化掉（若有 web/dist 会落到前端页面），所以用编码形式测目录穿越
    assert client.get("/api/files/..%2F..%2Fconsole.db").status_code == 404
    assert client.get("/api/not-exist").status_code == 404  # /api 下不回落到前端页面
    assert client.post(f"/api/contacts/{cid}/files", json={"path": "../clients/_schema.yaml"}).status_code == 404

    new = client.post("/api/contacts", json={"name": "新骑手", "phone": "13800000000"}).json()
    assert new["meta"]["stage"] == "新线索" and new["conversation"]["channel"] == "web"
    assert client.get("/api/conversations", params={"q": "13800000000"}).json()[0]["contact_id"] == new["id"]

    assert isinstance(client.get("/api/jobs").json(), list)
    assert isinstance(client.get("/api/wiki").json(), list)
    assert isinstance(client.get("/api/tools").json(), list)
    assert client.get("/api/nope").status_code == 404


def test_sse_subscriber_threadsafe(client):
    async def main():
        loop, q = asyncio.get_running_loop(), asyncio.Queue()
        unsub = client.state.store.subscribe(make_subscriber(loop, q))
        t = threading.Thread(target=client.state.store.publish, args=({"type": "message", "x": 1},))
        t.start()
        ev = await asyncio.wait_for(q.get(), 2)
        t.join()
        unsub()
        return ev

    ev = asyncio.run(main())
    assert ev == {"type": "message", "x": 1}
    assert sse_format(ev) == 'data: {"type": "message", "x": 1}\n\n'


def test_run_turn_with_fake_llm(client, monkeypatch):
    @tool("fake_lookup", "测试用", {"type": "object", "properties": {"q": {"type": "string"}}})
    def fake_lookup(ctx, q=""):
        return {"answer": f"查到：{q}"}

    monkeypatch.setitem(client.state.plugins._tools["knowledge"], "fake_lookup", fake_lookup.__tool__)
    cid = client.post("/api/inbound", json={"name": "测试老李", "text": "押金多少"}).json()["contact_id"]
    replies = iter([
        {"role": "assistant", "content": None, "tool_calls": [
            {"id": "c1", "type": "function", "function": {"name": "fake_lookup", "arguments": '{"q": "押金"}'}}]},
        {"role": "assistant", "content": "不用押金哈\n直接来面试就行"},
    ])
    seen = []
    monkeypatch.setattr(llm, "configured", lambda: True)
    monkeypatch.setattr(llm, "chat", lambda messages, tools=None, **kw: seen.append(list(messages)) or next(replies))

    res = agent.run_turn(_ctx(client, cid), cid)
    assert res["ok"] and res["tool_calls"] == 1
    msgs = client.get(f"/api/contacts/{cid}/messages").json()
    ev = [m for m in msgs if m["kind"] == "event"]
    assert ev[0]["role"] == "system" and ev[0]["meta"]["event"] == "tool"
    assert ev[0]["meta"]["name"] == "fake_lookup" and ev[0]["meta"]["arguments"] == {"q": "押金"}
    assert ev[0]["meta"]["ok"] is True
    assert [m["text"] for m in msgs if m["role"] == "agent"] == ["不用押金哈", "直接来面试就行"]
    assert seen[0][0]["role"] == "system" and "测试老李" in seen[0][0]["content"]
    assert seen[0][-1] == {"role": "user", "content": "押金多少"}
    assert json.loads(seen[1][-1]["content"])["result"] == {"answer": "查到：押金"}

    # 人工接管后不自动回复
    client.post(f"/api/contacts/{cid}/status", json={"status": "human"})
    assert agent.run_turn(_ctx(client, cid), cid)["skipped"] == "human"



def _ctx(client, cid):
    from core.channels import build_channels
    from core.tools import ToolContext
    S = client.state
    return ToolContext(S.ws, S.store, build_channels(S.store, S.ws, S.config), cid, "agent", S.config, S.plugins)


def test_takeover_closes_handoff(client):
    """人工接手（status=human）即视为转人工已处理；年龄填非数字给中文提示。"""
    cid = "demo-r001"
    client.post("/api/tools/handoff_human", json={"arguments": {"reason": "测试"}, "contact_id": cid})
    assert client.get(f"/api/contacts/{cid}").json()["handoffs"]
    client.post(f"/api/contacts/{cid}/status", json={"status": "human"})
    assert client.get(f"/api/contacts/{cid}").json()["handoffs"] == []
    r = client.patch(f"/api/contacts/{cid}", json={"updates": {"age": "二十"}})
    assert r.status_code == 422 and "整数" in r.json()["detail"]
