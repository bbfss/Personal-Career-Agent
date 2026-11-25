import asyncio
import json
import logging
import shutil
import sqlite3
import threading
from contextlib import closing
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from core import agent_loop, llm
from core.server import create_app, make_subscriber, redact_oauth_access, sse_format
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
                        "last_text", "last_role", "last_kind", "open_handoff", "agent_id", "tags"}

    msgs = client.get(f"/api/contacts/{cid}/messages").json()
    assert len(msgs) == 2
    assert client.get("/api/conversations", params={"q": "小王"}).json()[0]["unread"] == 0

    sent = client.post(f"/api/contacts/{cid}/messages", json={"text": "在的<sep>你在哪个区？"}).json()
    assert [m["text"] for m in sent] == ["在的", "你在哪个区？"]
    assert all(m["role"] == "human" for m in sent)

    single = client.post(f"/api/contacts/{cid}/messages", json={"text": "地址如下：\n杭州东站西广场"}).json()
    assert [m["text"] for m in single] == ["地址如下：\n杭州东站西广场"]
    assert single[0]["role"] == "human"

    contact = client.patch(f"/api/contacts/{cid}", json={"updates": {"stage": "沟通中"}}).json()
    assert contact["meta"]["stage"] == "沟通中" and "变更记录" in contact["body"]
    assert set(contact) == {"id", "meta", "body", "schema", "conversation", "handoffs", "ai_pending", "started_at", "last_ai"}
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


def test_catchup_preserves_newer_unread_and_ignores_tool_records(client):
    cid = "demo-r001"
    store = client.state.store
    first = store.add_message(cid, "customer", "第一条")
    second = store.add_message(cid, "customer", "第二条")
    event = store.add_message(cid, "system", "技术记录", "event")
    base = f"/api/contacts/{cid}"
    assert client.get(f"{base}/messages", params={"before_id": second["id"]}).json() == [first]
    assert store.conversation(cid)["unread"] == 2
    assert client.post(f"{base}/read", json={"through_id": first["id"]}).status_code == 204
    assert store.conversation(cid)["unread"] == 1
    row = next(c for c in client.get("/api/conversations").json() if c["contact_id"] == cid)
    assert row["last_text"] == "第二条" and row["updated_at"] == second["created_at"]
    assert client.get(f"{base}/messages", params={"after_id": first["id"], "limit": 1}).json() == [second]
    assert store.conversation(cid)["unread"] == 0
    assert client.get(f"{base}/messages", params={"after_id": second["id"]}).json() == [event]


def test_legacy_private_request_cannot_send_to_rider(client, monkeypatch):
    cid = "demo-r001"
    monkeypatch.setattr("core.channels_adapter.WebChannel.send_text",
                        lambda *_: pytest.fail("旧版私密请求不能经过渠道"))
    response = client.post(f"/api/contacts/{cid}/messages", json={"text": "仅内部", "private": True})
    assert response.status_code == 422
    assert client.state.store.messages(cid) == []


def test_legacy_notes_removed_on_migration(tmp_path, monkeypatch):
    ws = tmp_path / "workspace"
    shutil.copytree(ROOT / "examples" / "workspace", ws)
    db_path = tmp_path / "legacy.db"
    cid = "demo-r001"
    with closing(sqlite3.connect(db_path)) as db, db:
        db.executescript(
            """
            CREATE TABLE conversations (
              contact_id TEXT PRIMARY KEY,
              channel TEXT NOT NULL DEFAULT 'web',
              status TEXT NOT NULL DEFAULT 'bot',
              unread INTEGER NOT NULL DEFAULT 0,
              updated_at REAL NOT NULL
            );
            CREATE TABLE messages (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              contact_id TEXT NOT NULL,
              role TEXT NOT NULL,
              kind TEXT NOT NULL DEFAULT 'text',
              text TEXT NOT NULL DEFAULT '',
              meta TEXT NOT NULL DEFAULT '{}',
              created_at REAL NOT NULL
            );
            CREATE TABLE handoffs (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              contact_id TEXT NOT NULL,
              reason TEXT NOT NULL,
              urgency TEXT NOT NULL DEFAULT 'normal',
              status TEXT NOT NULL DEFAULT 'open',
              created_at REAL NOT NULL,
              resolved_at REAL
            );
            """
        )
        db.execute("INSERT INTO conversations(contact_id, channel, status, unread, updated_at) VALUES (?, 'web', 'bot', 0, 5)", (cid,))
        db.executemany("INSERT INTO messages(contact_id, role, kind, text, meta, created_at) VALUES (?, ?, ?, ?, ?, ?)", [
            (cid, "human", "note", "旧备注一", "{}", 1),
            (cid, "customer", "text", "骑手消息", "{}", 2),
            (cid, "system", "event", "旧旁白", '{"event":"note"}', 3),
            (cid, "agent", "text", "正常回复", '{"model":"当前模型"}', 4),
            (cid, "agent", "note", "旧备注二", '{"model":"旧模型"}', 5),
        ])

    monkeypatch.setenv("PCA_WORKSPACE", str(ws))
    monkeypatch.setenv("PCA_DB", str(db_path))
    monkeypatch.setenv("PCA_BUBBLE_DELAY", "0")
    for k in ("LLM_BASE_URL", "LLM_MODEL", "LLM_API_KEY"):
        monkeypatch.delenv(k, raising=False)

    app = create_app()
    with TestClient(app) as client:
        client.state = app.state.pca
        with closing(sqlite3.connect(db_path)) as db:
            assert db.execute("PRAGMA user_version").fetchone()[0] == 3
            assert db.execute(
                "SELECT COUNT(*) FROM messages WHERE kind='note' OR (kind='event' AND json_extract(meta,'$.event')='note')"
            ).fetchone()[0] == 0

        base = f"/api/contacts/{cid}"
        customer, reply = client.get(f"{base}/messages").json()
        assert [m["text"] for m in (customer, reply)] == ["骑手消息", "正常回复"]
        assert client.get(f"{base}/messages", params={"limit": 1}).json() == [reply]
        assert client.get(f"{base}/messages", params={"before_id": reply["id"], "limit": 1}).json() == [customer]
        assert client.get(f"{base}/messages", params={"after_id": customer["id"], "limit": 1}).json() == [reply]
        assert client.get("/api/conversations", params={"q": "旧备注"}).json() == []
        row, = client.get("/api/conversations", params={"q": "正常回复"}).json()
        assert (row["contact_id"], row["last_kind"], row["updated_at"]) == (cid, "text", 4)
        contact = client.get(base).json()
        assert contact["started_at"] == 2 and contact["last_ai"] == {"model": "当前模型"}
        export = client.get(f"{base}/export").text
        assert "骑手消息" in export and "正常回复" in export
        assert "旧备注" not in export and "旧旁白" not in export
        assert agent_loop.history(_ctx(client, cid), cid) == [
            {"role": "user", "content": "骑手消息"},
            {"role": "assistant", "content": "正常回复"},
        ]


@pytest.mark.parametrize("mutation", ["takeover", "reassign"])
def test_inflight_ai_does_not_reply_after_ownership_changes(client, monkeypatch, mutation):
    cid = "demo-r001"
    started, finished = threading.Event(), threading.Event()

    def chat(*args, **kwargs):
        started.set()
        assert finished.wait(3)
        return {"content": "旧员工的回复"}

    monkeypatch.setattr(llm, "chat", chat)
    job = threading.Thread(target=agent_loop.run_turn, args=(_ctx(client, cid), cid))
    job.start()
    try:
        assert started.wait(3)
        if mutation == "takeover":
            response = client.post(f"/api/contacts/{cid}/status", json={"status": "human"})
        else:
            response = client.post(f"/api/contacts/{cid}/assign", json={"agent_id": "laozhan"})
        assert response.status_code == 200
    finally:
        finished.set()
        job.join(3)
    assert not job.is_alive()
    assert all(m["role"] != "agent" for m in client.state.store.messages(cid))


def test_contact_deletion_removes_profile_and_conversation(client):
    cid = "demo-r001"
    base = f"/api/contacts/{cid}"
    other = client.state.ws.client_path("demo-r002")
    client.state.store.add_message(cid, "human", "到站时间已确认")
    client.state.store.create_handoff(cid, "要转人工")
    export = client.get(f"{base}/export")
    assert "人工：到站时间已确认" in export.text and "attachment;" in export.headers["Content-Disposition"]
    assert client.delete(base).status_code == 204
    assert client.get(base).status_code == 404
    assert client.state.store.messages(cid) == []
    assert client.state.store.conversation(cid) is None
    assert client.state.store.handoffs(contact_id=cid) == []
    assert other.is_file()


def test_mutation_origin_and_oauth_log_redaction(client):
    assert client.post("/api/plugins/knowledge/disable", headers={"Origin": "https://unrelated.example"}).status_code == 403
    assert client.post("/api/plugins/knowledge/disable", headers={"Origin": "http://localhost:5173"}).status_code == 200
    record = logging.LogRecord("uvicorn.access", logging.INFO, "", 0, '%s "%s %s HTTP/%s" %d',
                               ("127.0.0.1", "GET", "/api/plugins/oauth/callback?code=example&state=example", "1.1", 200), None)
    assert redact_oauth_access(record) and "?" not in record.getMessage()


def test_workspace_does_not_read_profiles_through_external_links(client, tmp_path):
    outside = tmp_path / "outside.md"
    outside.write_text("保留原文", encoding="utf-8")
    (client.state.ws.clients_dir / "external.md").symlink_to(outside)
    assert client.get("/api/contacts/external").status_code == 404
    assert client.patch("/api/contacts/external", json={"updates": {"name": "不能改"}}).status_code == 404
    assert outside.read_text(encoding="utf-8") == "保留原文"


def test_run_turn_with_fake_llm(client, monkeypatch):
    @tool("fake_lookup", "测试用", {"type": "object", "properties": {"q": {"type": "string"}}})
    def fake_lookup(ctx, q=""):
        return {"answer": f"查到：{q}"}

    monkeypatch.setitem(client.state.plugins._tools["knowledge"], "fake_lookup", fake_lookup.__tool__)
    cid = client.post("/api/inbound", json={"name": "测试老李", "text": "押金多少"}).json()["contact_id"]
    replies = iter([
        {"role": "assistant", "content": None, "tool_calls": [
            {"id": "c1", "type": "function", "function": {"name": "fake_lookup", "arguments": '{"q": "押金"}'}}]},
        {"role": "assistant", "content": "不用押金哈<sep>直接来面试就行"},
    ])
    seen = []
    monkeypatch.setattr(llm, "configured", lambda: True)
    monkeypatch.setattr(llm, "chat", lambda messages, tools=None, **kw: seen.append(list(messages)) or next(replies))

    res = agent_loop.run_turn(_ctx(client, cid), cid)
    assert res["ok"] and res["tool_calls"] == 1
    msgs = client.get(f"/api/contacts/{cid}/messages").json()
    ev = [m for m in msgs if m["kind"] == "event"]
    assert ev[0]["role"] == "system" and ev[0]["meta"]["event"] == "tool"
    assert ev[0]["meta"]["name"] == "fake_lookup" and ev[0]["meta"]["arguments"] == {"q": "押金"}
    assert ev[0]["meta"]["ok"] is True
    assert [m["text"] for m in msgs if m["role"] == "agent"] == ["不用押金哈", "直接来面试就行"]
    assert seen[0][0]["role"] == "system"
    assert "<contact-profile>" in seen[0][0]["content"] and "测试老李" in seen[0][0]["content"]
    assert seen[0][-1]["role"] == "user" and seen[0][-1]["content"].startswith("押金多少")
    assert "<contact-profile-update>" not in seen[0][-1]["content"]
    assert [m["text"] for m in msgs if m["role"] == "customer"] == ["押金多少"]
    assert json.loads(seen[1][-1]["content"])["result"] == {"answer": "查到：押金"}

    # 人工接管后不自动回复
    client.post(f"/api/contacts/{cid}/status", json={"status": "human"})
    assert agent_loop.run_turn(_ctx(client, cid), cid)["skipped"] == "human"


@pytest.mark.parametrize(("tool_name", "arguments", "kind", "narration"), [
    ("send_message", {"text": "请下午到站"}, "text", "已经发过去了"),
    ("send_file", {"path": "测试资料.txt"}, "file", "# 已经发过去了"),
    ("send_map_location", {"job_id": "hz-sc-002"}, "location", "定位已经发过去了"),
])
def test_model_narration_after_send_is_discarded(client, monkeypatch, tool_name, arguments, kind, narration):
    cid = "demo-r001"
    store = client.state.store
    replies = iter([
        {"tool_calls": [{"id": "send", "function": {"name": tool_name, "arguments": json.dumps(arguments)}}]},
        {"content": narration},
    ])
    monkeypatch.setattr(llm, "chat", lambda *args, **kwargs: next(replies))

    result = agent_loop.run_turn(_ctx(client, cid), cid)

    assert result["ok"] and result["messages"] == []
    assert [m["kind"] for m in store.messages(cid) if m["role"] == "agent"] == [kind]
    with closing(sqlite3.connect(store.path)) as db:
        assert db.execute("SELECT COUNT(*) FROM messages WHERE contact_id=? AND text LIKE ?",
                          (cid, f"%{narration}%")).fetchone()[0] == 0


def test_listing_files_does_not_suppress_reply(client, monkeypatch):
    cid = "demo-r001"
    replies = iter([
        {"tool_calls": [{"id": "list", "function": {"name": "send_file", "arguments": "{}"}}]},
        {"content": "你想看哪份资料？"},
    ])
    monkeypatch.setattr(llm, "chat", lambda *args, **kwargs: next(replies))

    result = agent_loop.run_turn(_ctx(client, cid), cid)

    assert [m["text"] for m in result["messages"]] == ["你想看哪份资料？"]



def _ctx(client, cid):
    from core.channels_adapter import build_channels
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


def test_operator_can_return_a_conversation_to_the_handoff_queue(client):
    cid = "demo-r001"
    status = f"/api/contacts/{cid}/status"
    assert client.post(status, json={"status": "resolved", "awaiting_handoff": True}).status_code == 422
    queued = client.post(status, json={"status": "human", "awaiting_handoff": True}).json()
    assert queued["conversation"]["status"] == "human" and len(queued["handoffs"]) == 1
    taken = client.post(status, json={"status": "human"}).json()
    assert taken["conversation"]["status"] == "human" and taken["handoffs"] == []
    r = client.patch(f"/api/contacts/{cid}", json={"updates": {"age": "二十"}})
    assert r.status_code == 422 and "整数" in r.json()["detail"]


def test_board_rows_include_profile_and_handoff(client):
    cid = client.post("/api/inbound", json={"name": "总表小李", "text": "想做晚班"}).json()["contact_id"]
    client.patch(f"/api/contacts/{cid}", json={"updates": {"city": "长沙", "intended_job": "晚班专送"}}).raise_for_status()
    client.state.store.create_handoff(cid, "想预支路费", "high")

    out = client.get("/api/board").json()
    assert any(f["name"] == "intended_job" for f in out["schema"])
    row = next(r for r in out["rows"] if r["contact_id"] == cid)
    assert row["meta"]["city"] == "长沙" and "salary" not in row
    assert row["open_handoff"] is True and row["handoff"]["reason"] == "想预支路费" and row["handoff"]["urgency"] == "high"
