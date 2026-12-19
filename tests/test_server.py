import asyncio
import json
import logging
import shutil
import sqlite3
import threading
import time
from contextlib import closing
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from core import agent_loop, llm
from core.server import create_app, redact_oauth_access, sse_format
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
    monkeypatch.setenv("PCA_INBOUND_DEBOUNCE", "0")
    for k in ("LLM_BASE_URL", "LLM_MODEL", "LLM_API_KEY"):
        monkeypatch.delenv(k, raising=False)
    app = create_app()
    with TestClient(app, client=("127.0.0.1", 50000)) as c:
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
    assert set(row) == {"contact_id", "name", "stage", "channel", "channel_account_id", "account_name",
                        "status", "unread", "updated_at",
                        "last_text", "last_role", "last_kind", "open_handoff", "has_draft", "agent_id", "tags"}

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
    assert set(contact) == {"id", "meta", "body", "schema", "conversation", "identities", "handoffs", "active_draft", "ai_pending", "started_at", "last_ai"}
    bad = client.patch(f"/api/contacts/{cid}", json={"updates": {"stage": "乱写"}})
    assert bad.status_code == 422 and "stage" in bad.json()["detail"]
    # 编辑期间别人已经改过：带上开始时看到的值，不一致就拒绝覆盖
    stale = client.patch(f"/api/contacts/{cid}", json={"updates": {"stage": "已入职"}, "expected": {"stage": "新线索"}})
    assert stale.status_code == 409 and stale.json()["code"] == "CONTACT_CONFLICT"
    assert stale.json()["data"]["contact"]["meta"]["stage"] == "沟通中"
    ok = client.patch(f"/api/contacts/{cid}", json={"updates": {"stage": "已入职"}, "expected": {"stage": "沟通中"}})
    assert ok.status_code == 200 and ok.json()["meta"]["stage"] == "已入职"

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
        unsub = client.state.store.subscribe(lambda event: loop.call_soon_threadsafe(q.put_nowait, event))
        t = threading.Thread(target=client.state.store.publish, args=({"type": "message", "x": 1},))
        t.start()
        ev = await asyncio.wait_for(q.get(), 2)
        t.join()
        unsub()
        return ev

    ev = asyncio.run(main())
    assert {"type": "message", "x": 1}.items() <= ev.items()
    assert sse_format(ev) == f"id: {ev['epoch']}:{ev['seq']}\ndata: {json.dumps(ev)}\n\n"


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
    with TestClient(app, client=("127.0.0.1", 50000)) as client:
        client.state = app.state.pca
        with closing(sqlite3.connect(db_path)) as db:
            assert db.execute("PRAGMA user_version").fetchone()[0] == 5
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


def _send_reply(*bubbles: str, pause: str = "brief", continuing: bool = False, call_id: str = "sm-1") -> dict:
    items = [{"text": b, "pause": "none" if i == 0 else pause} for i, b in enumerate(bubbles)]
    return {
        "role": "assistant",
        "content": "",
        "tool_calls": [
            {
                "id": call_id,
                "type": "function",
                "function": {
                    "name": "send_message",
                    "arguments": json.dumps({"messages": items, "continuing": continuing}, ensure_ascii=False),
                },
            }
        ],
    }


def test_rider_search_delivers_complete_policy_to_model(client, monkeypatch):
    body = "# 云岬旅舍\n\n" + "站点介绍。" * 1400 + "\n\n## 费用\n4 人间每月 600 元。\n仅限甲站。\n"
    (client.state.ws.wiki_dir / "住宿.md").write_text(body, encoding="utf-8")
    cid = client.post("/api/inbound", json={"name": "小张", "text": "云岬旅舍怎么收费？"}).json()["contact_id"]
    replies = iter([
        {"tool_calls": [{"id": "lookup", "function": {
            "name": "search_wiki", "arguments": '{"query": "云岬旅舍", "top_k": 1}',
        }}]},
        _send_reply("甲站的四人间每月600元", call_id="reply"),
    ])
    requests = []

    def chat(messages, tools=None, **kwargs):
        requests.append(list(messages))
        return next(replies)

    monkeypatch.setattr(llm, "chat", chat)
    assert agent_loop.run_turn(_ctx(client, cid), cid)["ok"]
    result = json.loads(requests[1][-1]["content"])
    assert result["result"][0]["snippet"] == body


def test_run_turn_with_fake_llm(client, monkeypatch):
    @tool("fake_lookup", "测试用", {"type": "object", "properties": {"q": {"type": "string"}}})
    def fake_lookup(ctx, q=""):
        return {"answer": f"查到：{q}"}

    monkeypatch.setitem(client.state.plugins._tools["knowledge"], "fake_lookup", fake_lookup.__tool__)
    cid = client.post("/api/inbound", json={"name": "测试老李", "text": "押金多少"}).json()["contact_id"]
    replies = iter([
        {"role": "assistant", "content": None, "tool_calls": [
            {"id": "c1", "type": "function", "function": {"name": "fake_lookup", "arguments": '{"q": "押金"}'}}]},
        _send_reply("不用押金哈", "直接来面试就行", call_id="c2"),
    ])
    seen = []
    monkeypatch.setattr(llm, "configured", lambda: True)
    monkeypatch.setattr(llm, "chat", lambda messages, tools=None, **kw: seen.append(list(messages)) or next(replies))

    res = agent_loop.run_turn(_ctx(client, cid), cid)
    assert res["ok"] and res["tool_calls"] == 2
    msgs = client.get(f"/api/contacts/{cid}/messages").json()
    ev = [m for m in msgs if m["kind"] == "event"]
    assert ev[0]["role"] == "system" and ev[0]["meta"]["event"] == "tool"
    assert ev[0]["meta"]["name"] == "fake_lookup" and ev[0]["meta"]["arguments"] == {"q": "押金"}
    assert ev[0]["meta"]["ok"] is True
    assert [m["text"] for m in msgs if m["role"] == "agent"] == ["不用押金哈", "直接来面试就行"]
    assert [m["text"] for m in res["messages"]] == ["不用押金哈", "直接来面试就行"]
    assert len(seen) == 2  # send_message(continuing=False) 终态发送后直接收尾，零额外往返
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
    ("send_message", {"messages": [{"text": "请下午到站", "pause": "none"}]}, "text", "已经发过去了"),
    ("send_file", {"path": "测试资料.txt"}, "file", "# 已经发过去了"),
    ("send_map_location", {"job_id": "hz-sc-002"}, "location", "定位已经发过去了"),
])
def test_model_narration_after_send_is_discarded(client, monkeypatch, tool_name, arguments, kind, narration):
    cid = "demo-r001"
    store = client.state.store
    replies = iter([
        {"tool_calls": [{"id": "send", "function": {"name": tool_name, "arguments": json.dumps(arguments, ensure_ascii=False)}}]},
        {"content": narration},
    ])
    monkeypatch.setattr(llm, "chat", lambda *args, **kwargs: next(replies))

    result = agent_loop.run_turn(_ctx(client, cid), cid)

    assert result["ok"]
    if tool_name == "send_message":
        assert [m["text"] for m in result["messages"]] == ["请下午到站"]
    else:
        assert result["messages"] == []
    assert [m["kind"] for m in store.messages(cid) if m["role"] == "agent"] == [kind]
    with closing(sqlite3.connect(store.path)) as db:
        assert db.execute("SELECT COUNT(*) FROM messages WHERE contact_id=? AND text LIKE ?",
                          (cid, f"%{narration}%")).fetchone()[0] == 0


def test_listing_files_does_not_suppress_reply(client, monkeypatch):
    cid = "demo-r001"
    replies = iter([
        {"tool_calls": [{"id": "list", "function": {"name": "send_file", "arguments": "{}"}}]},
        _send_reply("你想看哪份资料？", call_id="sm-list"),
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


def _make_debounce_client(tmp_path, monkeypatch, *, debounce: str, max_wait: str = "10.0", bubble_delay: str = "0"):
    ws = tmp_path / "workspace"
    shutil.copytree(ROOT / "examples" / "workspace", ws)
    monkeypatch.setenv("PCA_WORKSPACE", str(ws))
    monkeypatch.setenv("PCA_DB", str(tmp_path / "console.db"))
    monkeypatch.setenv("PCA_BUBBLE_DELAY", bubble_delay)
    monkeypatch.setenv("PCA_INBOUND_DEBOUNCE", debounce)
    monkeypatch.setenv("PCA_INBOUND_MAX_WAIT", max_wait)
    monkeypatch.setenv("LLM_BASE_URL", "http://mock-llm/v1")
    monkeypatch.setenv("LLM_MODEL", "demo-model")
    monkeypatch.delenv("LLM_API_KEY", raising=False)
    app = create_app()
    c = TestClient(app, client=("127.0.0.1", 50000))
    c.__enter__()
    c.state = app.state.pca
    return c


def test_inbound_debounce_coalesces_messages_and_respects_max_wait(tmp_path, monkeypatch):
    # 1) 防抖窗口内连续发 3 条碎消息 → 仅触发 1 次 LLM 推理，上下文合并全部 3 条
    c = _make_debounce_client(tmp_path / "case1", monkeypatch, debounce="0.15", max_wait="1.0")
    try:
        seen: list[list[dict]] = []
        done = threading.Event()

        def fake_chat(messages, tools=None, **kw):
            seen.append(list(messages))
            done.set()
            return _send_reply("南山站现在在招美团骑手哈")

        monkeypatch.setattr(llm, "chat", fake_chat)

        cid = c.post("/api/inbound", json={"name": "碎消息骑手", "text": "在吗"}).json()["contact_id"]
        assert c.state.debouncer.pending(cid) is True
        time.sleep(0.04)
        c.post("/api/inbound", json={"contact_id": cid, "text": "想跑美团"}).raise_for_status()
        time.sleep(0.04)
        c.post("/api/inbound", json={"contact_id": cid, "text": "南山这边有站吗"}).raise_for_status()
        assert len(seen) == 0  # 仍在静默缓冲窗口内，未抢话

        assert done.wait(2.0)
        time.sleep(0.2)  # 确认不会补发第二轮
        assert len(seen) == 1
        last_user = next(m["content"] for m in reversed(seen[0]) if m["role"] == "user")
        assert last_user.startswith("在吗<sep>想跑美团<sep>南山这边有站吗")
    finally:
        c.__exit__(None, None, None)

    # 2) 连续不停发消息超过 PCA_INBOUND_MAX_WAIT → 达到上限准时触发，不饿死
    c2 = _make_debounce_client(tmp_path / "case2", monkeypatch, debounce="0.18", max_wait="0.25")
    try:
        fired = threading.Event()
        calls: list[list[dict]] = []

        def fake_chat2(messages, tools=None, **kw):
            calls.append(list(messages))
            fired.set()
            return _send_reply("收到")

        monkeypatch.setattr(llm, "chat", fake_chat2)
        cid2 = c2.post("/api/inbound", json={"name": "连续打字骑手", "text": "第1句"}).json()["contact_id"]
        for i in range(2, 8):
            if fired.is_set():
                break
            time.sleep(0.07)
            c2.post("/api/inbound", json={"contact_id": cid2, "text": f"第{i}句"}).raise_for_status()
        assert fired.wait(1.0)
        assert len(calls) >= 1
    finally:
        c2.__exit__(None, None, None)

    # 3) PCA_INBOUND_DEBOUNCE=0 时保持立即触发
    c3 = _make_debounce_client(tmp_path / "case3", monkeypatch, debounce="0")
    try:
        immediate = threading.Event()
        monkeypatch.setattr(llm, "chat", lambda *a, **kw: immediate.set() or _send_reply("立刻回"))
        c3.post("/api/inbound", json={"name": "零防抖骑手", "text": "你好"}).raise_for_status()
        assert immediate.wait(2.0)
    finally:
        c3.__exit__(None, None, None)


def test_inbound_debounce_lifecycle_cancellations(tmp_path, monkeypatch):
    c = _make_debounce_client(tmp_path, monkeypatch, debounce="0.25", max_wait="2.0")
    try:
        calls: list[str] = []
        done = threading.Event()

        def fake_chat(messages, tools=None, **kw):
            calls.append(messages[-1]["content"])
            done.set()
            return _send_reply("收到")

        monkeypatch.setattr(llm, "chat", fake_chat)

        # 1) 人工接管（status=human）取消挂起计时器 → 绝不触发 AI
        cid_human = c.post("/api/inbound", json={"name": "接管测试", "text": "在吗"}).json()["contact_id"]
        assert c.state.debouncer.pending(cid_human) is True
        c.post(f"/api/contacts/{cid_human}/status", json={"status": "human"}).raise_for_status()
        assert c.state.debouncer.pending(cid_human) is False

        # 2) 改派员工取消挂起计时器
        cid_assign = c.post("/api/inbound", json={"name": "改派测试", "text": "你好"}).json()["contact_id"]
        assert c.state.debouncer.pending(cid_assign) is True
        c.post(f"/api/contacts/{cid_assign}/assign", json={"agent_id": "laozhan"}).raise_for_status()
        assert c.state.debouncer.pending(cid_assign) is False

        # 3) 删除联系人取消挂起计时器
        cid_del = c.post("/api/inbound", json={"name": "删除测试", "text": "你好"}).json()["contact_id"]
        assert c.state.debouncer.pending(cid_del) is True
        assert c.delete(f"/api/contacts/{cid_del}").status_code == 204
        assert c.state.debouncer.pending(cid_del) is False

        # 4) 人工手动发送消息取消挂起计时器
        cid_manual = c.post("/api/inbound", json={"name": "人工先回测试", "text": "有人吗"}).json()["contact_id"]
        assert c.state.debouncer.pending(cid_manual) is True
        c.post(f"/api/contacts/{cid_manual}/messages", json={"text": "在的，人工来接待"}).raise_for_status()
        assert c.state.debouncer.pending(cid_manual) is False

        time.sleep(0.35)
        assert calls == []

        # 5) 手动触发 /agent/reply 取消挂起计时器，仅执行 1 次不重复
        cid_force = c.post("/api/inbound", json={"name": "强推测试", "text": "急问押金"}).json()["contact_id"]
        assert c.state.debouncer.pending(cid_force) is True
        c.post(f"/api/contacts/{cid_force}/agent/reply").raise_for_status()
        assert c.state.debouncer.pending(cid_force) is False
        assert done.wait(2.0)
        time.sleep(0.35)
        assert len(calls) == 1

        # 6) 服务退出（lifespan finally）清理全部挂起计时器
        cid_exit = c.post("/api/inbound", json={"name": "退出清理测试", "text": "最后一句"}).json()["contact_id"]
        assert c.state.debouncer.pending(cid_exit) is True
    finally:
        c.__exit__(None, None, None)

    assert c.state.debouncer.closed is True
    assert c.state.debouncer.pending(cid_exit) is False
    time.sleep(0.35)
    assert len(calls) == 1


def test_inbound_barge_in_interrupts_remaining_bubbles_and_merges_next_turn(tmp_path, monkeypatch):
    from core.channels_adapter import WebChannel

    c = _make_debounce_client(tmp_path, monkeypatch, debounce="0.12", max_wait="1.0")
    try:
        cid = c.post("/api/contacts", json={"name": "插话骑手"}).json()["id"]
        c.state.store.add_message(cid, "customer", "在吗")

        bubble1_paused = threading.Event()
        resume_send = threading.Event()
        turn2_done = threading.Event()
        chat_calls: list[list[dict]] = []

        def fake_chat(messages, tools=None, **kw):
            chat_calls.append(list(messages))
            if len(chat_calls) == 1:
                return _send_reply("在的", "请问你想跑哪个区？", "有电动车吗？", call_id="sm-b1")
            turn2_done.set()
            return _send_reply("南山晚班有站，自备车直接安排面试", call_id="sm-b2")

        orig_send_one = WebChannel.send_one_text

        def gated_send_one(self, contact_id: str, text: str, role: str | None = None):
            msg = orig_send_one(self, contact_id, text, role=role)
            if contact_id == cid and text == "在的":
                bubble1_paused.set()
                assert resume_send.wait(3.0)
            return msg

        monkeypatch.setattr(llm, "chat", fake_chat)
        monkeypatch.setattr(WebChannel, "send_one_text", gated_send_one)

        # 启动第 1 轮，在第 1 条气泡发出后的通道发送窗口内骑手连发两条插话
        c.post(f"/api/contacts/{cid}/agent/reply").raise_for_status()
        assert bubble1_paused.wait(3.0)

        c.post("/api/inbound", json={"contact_id": cid, "text": "我在南山，有电动车"}).raise_for_status()
        c.post("/api/inbound", json={"contact_id": cid, "text": "想跑美团晚班"}).raise_for_status()
        resume_send.set()

        assert turn2_done.wait(3.0)
        # 等待第 2 轮投递完成
        deadline = time.monotonic() + 2.0
        while agent_loop.turn_active(c.state.store, cid) and time.monotonic() < deadline:
            time.sleep(0.02)

        assert len(chat_calls) == 2
        agent_texts = [m["text"] for m in c.state.store.messages(cid) if m["role"] == "agent"]
        # 第 1 轮过时气泡（“请问你想跑哪个区？”“有电动车吗？”）被截断未发；第 2 轮回复合并后的插话
        assert agent_texts == ["在的", "南山晚班有站，自备车直接安排面试"]
        turn2_last_user = next(m["content"] for m in reversed(chat_calls[1]) if m["role"] == "user")
        assert turn2_last_user.startswith("我在南山，有电动车<sep>想跑美团晚班")
    finally:
        resume_send.set()
        c.__exit__(None, None, None)


def test_status_bot_triggers_immediate_ai_reply_and_respects_guards(tmp_path, monkeypatch):
    c = _make_debounce_client(tmp_path, monkeypatch, debounce="0.5", max_wait="2.0")
    try:
        info = c.get("/api/env/info").json()
        assert "status_auto_reply_v1" in info["capabilities"]

        calls: list[str] = []
        done = threading.Event()
        gate: threading.Event | None = None
        entered = threading.Event()

        def fake_chat(messages, tools=None, **kw):
            calls.append(messages[-1]["content"])
            entered.set()
            if gate is not None:
                assert gate.wait(3.0)
            done.set()
            return _send_reply(f"第{len(calls)}次回复", call_id=f"sm-{len(calls)}")

        monkeypatch.setattr(llm, "chat", fake_chat)

        def wait_idle(cid: str) -> None:
            deadline = time.monotonic() + 2.0
            while agent_loop.turn_active(c.state.store, cid) and time.monotonic() < deadline:
                time.sleep(0.02)

        # 1) 人工接管 + 待人工 + 遗留草稿 -> 选择 AI 接待，立即关闭转人工、清草稿并启动 AI 回复
        cid = c.post("/api/contacts", json={"name": "切回AI骑手"}).json()["id"]
        c.post(f"/api/contacts/{cid}/status", json={"status": "human", "awaiting_handoff": True}).raise_for_status()
        c.state.store.add_message(cid, "customer", "请问押金多少")
        c.state.store.save_draft("old-draft", cid, "旧草稿", {}, None, {})

        res = c.post(f"/api/contacts/{cid}/status", json={"status": "bot"}).json()
        assert res["conversation"]["status"] == "bot"
        assert res["handoffs"] == []
        assert res["active_draft"] is None
        assert done.wait(2.0)
        wait_idle(cid)
        assert len(calls) == 1
        assert [m["text"] for m in c.state.store.messages(cid) if m["role"] == "agent"] == ["第1次回复"]

        # 2) 已在 AI 接待且空闲时再次选择 AI 接待 -> 立即开始回复
        done.clear()
        c.post(f"/api/contacts/{cid}/status", json={"status": "bot"}).raise_for_status()
        assert done.wait(2.0)
        wait_idle(cid)
        assert len(calls) == 2

        # 3) trigger_reply=False（如重新打开已解决会话）只改状态，不立即触发 AI 回复
        done.clear()
        c.post(f"/api/contacts/{cid}/status", json={"status": "resolved"}).raise_for_status()
        reopened = c.post(f"/api/contacts/{cid}/status", json={"status": "bot", "trigger_reply": False}).json()
        assert reopened["conversation"]["status"] == "bot"
        time.sleep(0.1)
        assert len(calls) == 2

        # 4) 已在 AI 接待且 AI 正在回复中再次选择 AI 接待 -> 不中断运行中轮次、不重复触发、也不清挂起的插话防抖
        done.clear()
        entered.clear()
        gate = threading.Event()
        c.post(f"/api/contacts/{cid}/status", json={"status": "bot"}).raise_for_status()
        assert entered.wait(2.0)
        c.post("/api/inbound", json={"contact_id": cid, "text": "补充一条消息"}).raise_for_status()
        assert c.state.debouncer.pending(cid) is True
        dup = c.post(f"/api/contacts/{cid}/status", json={"status": "bot"}).json()
        assert dup["ai_pending"] is True
        assert c.state.debouncer.pending(cid) is True
        gate.set()
        gate = None
        assert done.wait(2.0)
        # 插话防抖仍会按期触发第 4 轮
        done.clear()
        assert done.wait(2.0)
        wait_idle(cid)
        assert len(calls) == 4
        assert "补充一条消息" in calls[-1]

        # 5) 排空更新期间切到 AI 接待 -> 不返回 409，也不在排空期启线程，改为写入 _deferred
        c.post(f"/api/contacts/{cid}/status", json={"status": "human"}).raise_for_status()
        c.state.debouncer._draining = True
        try:
            r = c.post(f"/api/contacts/{cid}/status", json={"status": "bot"})
            assert r.status_code == 200
            assert r.json()["conversation"]["status"] == "bot"
            assert cid in c.state.debouncer._deferred
            assert len(calls) == 4
        finally:
            c.state.debouncer._draining = False
            c.state.debouncer._deferred.clear()
    finally:
        c.__exit__(None, None, None)


def test_assistant_history(client):
    from core.store import Store

    store = client.state.store
    path = "/api/assistant/messages"
    first = store.add_assistant_message("user", "你好")
    second = store.add_assistant_message("assistant", "你好", [], ["查看待处理客户"])
    third = store.add_assistant_message("user", "还有呢")
    assert Store(store.path).assistant_messages() == [first, second, third]
    assert client.get(path, params={"limit": 2}).json() == {"items": [second, third], "has_more": True}
    assert client.get(path, params={"before": second["id"]}).json() == {"items": [first], "has_more": False}
    # 正在回答时提问和清空都立即告知，不排队等待
    with store.assistant_lock:
        busy = client.delete(path)
        assert busy.status_code == 409 and busy.json()["code"] == "ASSISTANT_BUSY"
    assert client.delete(path).status_code == 204
    assert client.get(path).json() == {"items": [], "has_more": False}


def test_assistant_no_model(client):
    result = client.post("/api/assistant/messages", json={"text": "你好"})
    assert result.status_code == 409
    assert result.json()["code"] == "ASSISTANT_NO_MODEL"


def test_assistant_busy(client, monkeypatch):
    monkeypatch.setenv("LLM_BASE_URL", "https://example.invalid")
    monkeypatch.setenv("LLM_MODEL", "fake")
    with client.state.store.assistant_lock:
        result = client.post("/api/assistant/messages", json={"text": "你好"})
    assert result.status_code == 409 and result.json()["code"] == "ASSISTANT_BUSY"
    assert client.get("/api/assistant/messages").json()["items"] == []


def test_assistant_read_only(client, monkeypatch):
    cid = client.post("/api/inbound", json={"name": "测试小王", "text": "你好"}).json()["contact_id"]
    monkeypatch.setenv("LLM_BASE_URL", "https://example.invalid")
    monkeypatch.setenv("LLM_MODEL", "fake")
    store = client.state.store
    cursor = store.event_cursor()

    def chat(messages, tools, target):
        assert target.model == "fake"
        assert cid in messages[0]["content"]
        assert "send_message" not in [t["function"]["name"] for t in tools]
        if messages[-1]["role"] == "user":
            return {"role": "assistant", "tool_calls": [
                {"id": "1", "function": {"name": "search_customers", "arguments": '{"query":"小王"}'}},
                {"id": "2", "function": {"name": "send_message", "arguments": '{"text":"禁止发送"}'}},
            ]}
        assert json.loads(messages[-2]["content"])["items"][0]["id"] == cid
        assert "只读" in json.loads(messages[-1]["content"])["error"]
        return {"role": "assistant", "content": "找到测试小王。"}

    monkeypatch.setattr(llm, "chat", chat)
    path = "/api/assistant/messages"
    res = client.post(path, json={"text": "查小王", "request_id": "r1", "context": {"page": "contacts", "id": cid}}).json()
    assert res["assistant"]["refs"] == [{"kind": "contact", "id": cid, "title": "测试小王"}]
    assert res["assistant"]["steps"] == ["查找客户「小王」"]
    assert client.get(path).json()["items"] == [res["user"], res["assistant"]]
    assert len(store.messages(cid)) == 1
    steps = [e for e in store.events_since(cursor) if e["type"] == "assistant.step"]
    assert [(e["request_id"], e["text"]) for e in steps] == [("r1", "查找客户")]


def test_assistant_business_queries(client, monkeypatch):
    from datetime import date

    cid = client.post("/api/inbound", json={"name": "小林", "text": "请联系我"}).json()["contact_id"]
    client.state.ws.update_client(cid, {"next_followup": date.today().isoformat()})
    store = client.state.store
    store.create_handoff(cid, "需要确认")
    store.add_system_alert(
        "usage_gap",
        "knowledge",
        "AI 员工接待时查询对应知识库文档目录为空，无法获取相关明细",
        detail="请在知识库补充说明文档",
        contact_id=cid,
    )
    store.add_system_alert(
        "usage_gap",
        "knowledge",
        "AI 员工接待时查询对应知识库文档目录为空，无法获取相关明细",
        detail="请在知识库补充说明文档",
        contact_id=cid,
    )
    created = client.post(
        "/api/wiki/doc",
        json={"title": "售后服务规范", "category": "", "body": "7 天无理由", "agent_access": True},
    )
    assert created.status_code == 200, created.text
    private_created = client.post(
        "/api/wiki/doc",
        json={"title": "内部底价", "category": "", "body": "绝密", "agent_access": False},
    )
    assert private_created.status_code == 200, private_created.text

    monkeypatch.setenv("LLM_BASE_URL", "https://example.invalid")
    monkeypatch.setenv("LLM_MODEL", "fake")
    client.state.ws.wiki_path("内部.md").write_text("---\nagent_access: false\n---\n仅内部", encoding="utf-8")
    queries = [
        ("get_customer", {"id": cid}),
        ("list_attention", {}),
        ("stats", {}),
        ("list_system_alerts", {"category": "usage_gap"}),
        ("list_wiki_changes", {"limit": "10"}),
        ("search_wiki", {"query": "入职流程"}),
        ("read_wiki", {"path": "入职流程.md"}),
        ("read_wiki", {"path": "内部.md"}),
        ("list_proposals", {"kind": "knowledge"}),
    ]

    def chat(messages, tools=None, **kwargs):
        if tools:
            names = [t["function"]["name"] for t in tools]
            assert "list_proposals" not in names
            assert {"list_system_alerts", "list_wiki_changes"} <= set(names)
        if messages[-1]["role"] == "user":
            return {"role": "assistant", "tool_calls": [
                {"id": name, "function": {"name": name, "arguments": json.dumps(args)}} for name, args in queries]}
        profile, attention, stats, alerts, changes, hits, docs, private, proposals_err = [
            json.loads(m["content"]) for m in messages if m["role"] == "tool"]
        assert private == {"error": "文档不存在"}
        assert "只读" in proposals_err["error"]
        assert profile["items"][0]["messages"][-1]["text"] == "请联系我"
        att_row = next(row for row in attention["items"] if row["id"] == cid)
        assert "需要确认" in att_row["reasons"]
        assert any("今日" in r for r in att_row["reasons"])
        assert stats["new_today"] == stats["new_this_week"] == 1
        for group in ("status", "agent", "channel", "stage"):
            assert sum(stats[group].values()) == stats["total"]
        assert alerts["total_events"] == 2 and alerts["grouped_count"] == 1
        assert alerts["items"][0]["count"] == 2
        assert alerts["items"][0]["contacts"] == ["小林"]
        assert any(c["title"] == "售后服务规范" and c["action"] == "create" for c in changes["items"])
        assert not any(c["title"] == "内部底价" for c in changes["items"])
        assert isinstance(docs, list), docs
        assert any(hit["path"] == docs[0]["path"] for hit in hits)
        assert "入职流程" in docs[0]["body"]
        return {"role": "assistant", "content": "查询完成"}

    monkeypatch.setattr(llm, "chat", chat)
    res = client.post("/api/assistant/messages", json={"text": "查询今日情况"}).json()["assistant"]
    assert len(res["steps"]) == 7
    assert not any(ref["id"] == "内部.md" for ref in res["refs"])
    assert [ref["id"] for ref in res["refs"]].count("入职流程.md") == 1
    assert store.conversation(cid)["unread"] == 1


def test_assistant_general_prompt_and_empty_catalog_alert_flow(client, monkeypatch):
    import re
    from core import agent_loop, assistant

    industry = re.compile("骑手|招聘|客服|站长|站点|车辆|电动车|岗位|面试|入职|求职|押金|健康证|跑单|美团|饿了么")
    # 通用预设下助理提示词与工具清单不得硬编码任何特定行业术语
    client.state.ws.root.joinpath("workspace.yaml").write_text("name: 悦动健身\ndescription: 连锁健身门店\npreset: general\n", encoding="utf-8")
    from core.tools import ToolContext
    gen_ctx = ToolContext(client.state.ws, client.state.store, plugins=client.state.plugins)
    prompt_text = assistant.build_system_prompt(gen_ctx, "工作台", today="2026-12-19")
    assert not industry.findall(prompt_text)
    assert not industry.findall(json.dumps(assistant.TOOLS, ensure_ascii=False))
    assert "使用与资料缺口" in prompt_text and "技术支持" in prompt_text

    # 切回骑手预设，清空岗位目录并验证：1) search_wiki(category="jobs") 触发空库早停；2) 写入 usage_gap 告警箱
    client.state.ws.root.joinpath("workspace.yaml").write_text("name: 招聘测试\ndescription: ''\npreset: rider\n", encoding="utf-8")
    for jf in client.state.ws.jobs_dir.glob("*.md"):
        jf.unlink()

    cid = client.post("/api/inbound", json={"name": "陈明", "text": "明天两点过去办入职行吗"}).json()["contact_id"]
    monkeypatch.setenv("LLM_BASE_URL", "https://example.invalid")
    monkeypatch.setenv("LLM_MODEL", "fake")
    seen_messages = []

    def chat(messages, tools=None, **kwargs):
        seen_messages.append(messages)
        if len(seen_messages) == 1:
            return {"role": "assistant", "content": None, "tool_calls": [
                {"id": "c1", "function": {"name": "search_wiki", "arguments": '{"query": "杭州 入职 站点", "category": "jobs"}'}}
            ]}
        assert any("对应业务资料目录当前为空" in str(m.get("content", "")) for m in messages if m.get("role") == "system")
        return {"role": "assistant", "content": None, "tool_calls": [
            {"id": "c2", "function": {"name": "send_message", "arguments": json.dumps(
                {"messages": [{"text": "名字记下了，具体时间我帮你核实一下"}], "continuing": False}, ensure_ascii=False
            )}}
        ]}

    monkeypatch.setattr(llm, "chat", chat)
    from core.channels_adapter import WebChannel
    run_ctx = ToolContext(
        client.state.ws,
        client.state.store,
        {"web": WebChannel(client.state.store, client.state.ws, {"bubble_delay": 0})},
        cid,
        "agent",
        {"bubble_delay": 0},
        client.state.plugins,
    )
    res = agent_loop.run_turn(run_ctx, cid)
    assert res["ok"] is True
    assert len(seen_messages) == 2
    alerts = client.state.store.list_system_alerts(category="usage_gap")
    assert len(alerts) == 1
    assert alerts[0]["contact_id"] == cid

    # 模拟模型 429 额度耗尽，验证写入 service_issue 告警供助理汇报
    def fail_429(*args, **kwargs):
        raise llm.LLMError("LLM 接口返回 HTTP 429")

    monkeypatch.setattr(llm, "chat", fail_429)
    client.state.store.add_message(cid, "customer", "还在吗")
    err_res = agent_loop.run_turn(run_ctx, cid)
    assert err_res["ok"] is False
    svc_alerts = client.state.store.list_system_alerts(category="service_issue")
    assert len(svc_alerts) == 1 and "额度" in svc_alerts[0]["summary"]


def test_assistant_respects_current_permissions(client, monkeypatch):
    client.post("/api/inbound", json={"name": "小周", "text": "你好", "channel": "wechat"})
    monkeypatch.setenv("LLM_BASE_URL", "https://example.invalid")
    monkeypatch.setenv("LLM_MODEL", "fake")
    doc = client.state.ws.wiki_path("报价.md")
    doc.write_text("# 报价\n底价 8617 元", encoding="utf-8")
    sent, script = [], []

    def chat(messages, **kwargs):
        sent.append(json.dumps(messages, ensure_ascii=False))
        step = script.pop(0)
        return step(messages) if callable(step) else step

    def call(name, args="{}"):
        return {"role": "assistant", "tool_calls": [{"id": name, "function": {"name": name, "arguments": args}}]}

    def ask(text, *steps):
        script[:] = list(steps)
        sent.clear()
        assert client.post("/api/assistant/messages", json={"text": text}).status_code == 200
        return sent[0]

    monkeypatch.setattr(llm, "chat", chat)
    ask("底价多少", call("read_wiki", '{"path":"报价.md"}'), {"role": "assistant", "content": "底价 8617 元"})
    # 复述的回答没有引用，但内容来自文档
    assert "8617" in ask("简短复述", {"role": "assistant", "content": "8617 元"})
    ask("按渠道统计", call("stats"), {"role": "assistant", "content": "渠道：wechat 1 位"})
    assert "wechat" in ask("还有吗", {"role": "assistant", "content": "没有了"})

    # 渠道设为 AI 不可见：新查询不返回渠道，此前提到渠道的回答也不再交给模型
    revision = client.get("/api/client-schema").json()["revision"]
    res = client.patch("/api/client-schema/fields/channel", json=dict(revision=revision, changes={"ai_access": "none"}))
    assert res.status_code == 200, res.text

    def check(messages):
        rows, stats = [json.loads(m["content"]) for m in messages if m["role"] == "tool"]
        assert rows["items"][0]["channel"] is None and "channel" not in rows["items"][0]["fields"]
        assert "channel" not in stats
        return {"role": "assistant", "content": "好的"}

    first = ask("再看看", {"role": "assistant", "tool_calls": [
        {"id": "1", "function": {"name": "search_customers", "arguments": "{}"}},
        {"id": "2", "function": {"name": "stats", "arguments": "{}"}}]}, check)
    assert "wechat" not in first and "8617" not in first  # 权限收紧前的回答一律不再提供

    # 之后的回答按新权限记录，可以继续作为上下文；文档设为仅内部后再次收紧
    assert "好的" in ask("继续", {"role": "assistant", "content": "嗯"})
    doc.write_text("---\nagent_access: false\n---\n# 报价\n底价 8617 元", encoding="utf-8")
    assert "好的" not in ask("最后", {"role": "assistant", "content": "完"})


def test_assistant_round_limit(client, monkeypatch):
    monkeypatch.setenv("LLM_BASE_URL", "https://example.invalid")
    monkeypatch.setenv("LLM_MODEL", "fake")
    offered = []

    def chat(messages, tools, target):
        offered.append(bool(tools))
        return {"role": "assistant", "tool_calls": [
            {"id": str(len(offered)), "function": {"name": "delete_contact", "arguments": "{}"}}]}

    monkeypatch.setattr(llm, "chat", chat)
    res = client.post("/api/assistant/messages", json={"text": "删除客户"})
    assert res.status_code == 502
    assert offered == [True] * 5 + [False]
    # 没得到答复的提问不留在历史里，重试不会重复
    assert client.get("/api/assistant/messages").json()["items"] == []
