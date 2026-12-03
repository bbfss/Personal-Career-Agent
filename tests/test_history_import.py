"""Persona history uploads and automatic proposal scheduling."""

from __future__ import annotations

import json
import shutil
import sqlite3
import threading
import time
from contextlib import closing
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from core import agent_loop, proposing
from core.agent_registry import Staff
from core.server import create_app
from core.store import Store
from core.tools import ToolContext

ROOT = Path(__file__).resolve().parents[1]
PID = "xiaoqi"
IMPORTS = f"/api/agents/{PID}/imports"
CID = "demo-r001"
GENERIC = "role,text,time\nrider,站点还招人吗,1700000000\nemployee,招的<sep>你住哪一片呀,1700000001\n"


@pytest.fixture
def app(tmp_path, monkeypatch):
    ws = tmp_path / "workspace"
    shutil.copytree(ROOT / "examples" / "workspace", ws)
    monkeypatch.setenv("PCA_WORKSPACE", str(ws))
    monkeypatch.setenv("PCA_DB", str(tmp_path / "console.db"))
    monkeypatch.setenv("PCA_BUBBLE_DELAY", "0")
    monkeypatch.setenv("LLM_BASE_URL", "http://mock-llm/v1")
    monkeypatch.setenv("LLM_MODEL", "demo-model")
    monkeypatch.setenv("PCA_AUTO_PROPOSE", "off")
    return create_app()


@pytest.fixture
def client(app):
    with TestClient(app, client=("127.0.0.1", 50000)) as client:
        yield client


def _upload(client, content=GENERIC, name="r003.csv"):
    response = client.post(IMPORTS, json={"files": [{"filename": name, "content": content}]})
    assert response.status_code == 201, response.text
    return response.json()


def _detail(client, batch):
    response = client.get(f"{IMPORTS}/{batch['id']}")
    assert response.status_code == 200
    return response.json()


def _wait_for(predicate):
    deadline = time.monotonic() + 4
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(0.01)
    assert predicate()


def _no_attribution(messages):
    raise AssertionError("human replies should be labelled directly")


def test_import_migration_preserves_legacy_conversations(tmp_path):
    path = tmp_path / "legacy.db"
    with closing(sqlite3.connect(path)) as db, db:
        db.executescript("""
            CREATE TABLE conversations (
              contact_id TEXT PRIMARY KEY, channel TEXT NOT NULL, status TEXT NOT NULL,
              unread INTEGER NOT NULL, updated_at REAL NOT NULL
            );
            INSERT INTO conversations VALUES ('existing', 'web', 'bot', 2, 100);
        """)
    for _ in range(2):
        with closing(Store(path)._db) as db:
            row = db.execute("SELECT source, import_batch_id, display_name, unread FROM conversations").fetchone()
            assert tuple(row) == ("live", None, "", 2)
            assert db.execute("SELECT COUNT(*) FROM import_batches").fetchone()[0] == 0
            assert "idx_conversations_import_batch" in {
                index["name"] for index in db.execute("PRAGMA index_list(conversations)")
            }


def test_wechat_turns_redaction_and_message_flags(client, app):
    store = app.state.pca.store
    events = []
    store.subscribe(events.append)
    csv = """is_sender,CreateTime,type_name,msg
1,1700000003,文本,去之前告诉我一声
1,1700000000,文本,你好我是周小明
0,1700000001,语音,/media/voice.bin
0,1700000001,文本,我叫张三 手机13800138000
1,1700000002,图片,/media/photo.bin
1,1700000003,文本,周小明帮你查 身份证110105199001010017
0,1700000004,系统消息,系统消息
0,1700000005,撤回消息,撤回消息
1,1700000006,拍一拍,拍一拍
1,1700086400,文本,今天还来吗
0,1700086401,文本,发个语音吧
1,1700086402,语音,/media/voice2.bin
0,1700086403,文本,r003 站点在哪
1,1700086404,文本,导航望江站
0,1700086405,文本,几点
1,1700086406,文本,上午十点
0,1700086407,文本,还需要什么
1,1700086408,文本,带上证件
0,1700086409,文本,明天呢
1,1700086410,文本,**内部格式**
"""
    response = client.post(IMPORTS, files={"file": ("张三.csv", csv.encode("utf-8-sig"))},
                           data={"staff_name": "周小明", "label": "十一月对话"})
    assert response.status_code == 201, response.text
    batch = response.json()
    assert batch["label"] == "十一月对话" and batch["staff_name"] == "周小明"
    assert (batch["conversation_count"], batch["message_count"], batch["reply_count"]) == (1, 17, 4)
    assert len(events) == 1
    assert {"type": "import_batch", "persona_id": PID, "batch_id": batch["id"]}.items() <= events[0].items()
    conv, = _detail(client, batch)["conversations"]
    cid = conv["contact_id"]
    assert conv["display_name"] == "张三"
    assert store.conversation(cid)["unread"] == 0
    msgs = conv["messages"]
    assert [m["created_at"] for m in msgs[:6]] == [1700000000, 1700000001, 1700000001, 1700000002, 1700000003, 1700000003]
    assert [(m["text"], m["meta"]["media"]) for m in msgs[:4]] == [
        ("你好我是周小明", False), ("[语音]", True), ("我叫张三 手机13800138000", False), ("[图片]", True),
    ]
    assert msgs[7]["text"] == "发个语音吧"
    annotations = store.annotations(cid)
    first = next(a for a in annotations if a["id"] == msgs[3]["annotation_id"])
    assert first["source"] == first["ineligible_reason"] == "human_reply"
    assert first["dpo_eligible"] is first["has_rewrite"] is False
    assert first["sample"]["entry_mode"] == "human_reply"
    assert first["sample"]["chosen_human_written"] is True
    assert first["persona_id"] == PID
    assert first["sample"]["context"] == [{"role": "user", "content": "[语音]<sep>我叫<姓名> 手机<手机号>"}]
    assert first["sample"]["chosen"] == "[图片]<sep>去之前告诉我一声<sep><姓名>帮你查 身份证<身份证>"
    assert first["sample"]["staff_name"] == "周小明"
    assert first["sample"]["import_batch_id"] == batch["id"]
    assert first["sample"]["redaction"] == {"<姓名>": 2, "<手机号>": 1, "<身份证>": 1}
    assert first["message_ids"] == [m["id"] for m in msgs[3:6]]
    assert [(m["learned"], m["turn_last"], m["annotation_id"]) for m in msgs[3:6]] == [
        (True, False, first["id"]), (True, False, first["id"]), (True, True, first["id"]),
    ]
    for message in (msgs[0], msgs[6], msgs[8], msgs[-1]):
        assert (message["learned"], message["turn_last"], message["annotation_id"]) == (False, False, None)
    for ann in annotations:
        ctx = ann["sample"]["context"]
        assert 1 <= len(ctx) <= 6 and ctx[0]["role"] == ctx[-1]["role"] == "user"
    assert any("r003" in m["content"] for a in annotations for m in a["sample"]["context"])


def test_generic_and_jsonl_multiple_files(client):
    ndjson = "\n".join(json.dumps(row, ensure_ascii=False) for row in [
        {"role": "human", "text": "[图片] path<sep>先查名额", "timestamp": 1700000002},
        {"role": "骑手", "text": "[拍一拍]<sep>还有名额吗", "created_at": "2023-11-14T22:13:20+00:00"},
        {"role": "candidate", "text": "我住附近", "time": 1700000001, "conversation_id": "r004"},
        {"role": "staff", "text": "你步行过来就行", "time": 1700000002, "conversation_id": "r004"},
    ])
    response = client.post(IMPORTS, files=[
        ("files", ("r003.csv", GENERIC.encode())),
        ("files", ("r003.ndjson", ndjson.encode())),
    ])
    assert response.status_code == 201, response.text
    batch = response.json()
    assert batch["file_names"] == ["r003.csv", "r003.ndjson"]
    assert batch["label"] == "r003 等 2 个对话"
    assert batch["pending_count"] == 3
    conversations = _detail(client, batch)["conversations"]
    assert [c["display_name"] for c in conversations] == ["r003", "r003 (2)", "r004"]
    csv_messages = conversations[0]["messages"]
    assert [m["text"] for m in csv_messages] == ["站点还招人吗", "招的", "你住哪一片呀"]
    ndjson_messages = conversations[1]["messages"]
    assert [(m["text"], m["created_at"], m["meta"]["media"]) for m in ndjson_messages] == [
        ("还有名额吗", 1700000000, False), ("[图片]", 1700000002, True), ("先查名额", 1700000002, False),
    ]
    newer = _upload(client, '{"role":"customer","text":"只有问句","time":1700000000}', "single.jsonl")
    assert newer["reply_count"] == 0
    assert [b["id"] for b in client.get(IMPORTS).json()] == [newer["id"], batch["id"]]


@pytest.mark.parametrize(("name", "bad_content"), [
    ("bad.txt", b"text"), ("bad.csv", b"\xff"), ("bad.csv", b"unrecognized,header\nrow,one"),
    ("bad.csv", b"role,text,time\nhuman,reply,not-a-time"),
    ("bad.jsonl", b'{"role":"unknown","text":"hi","time":0}'),
    ("bad.jsonl", b"[]"), ("bad.jsonl", b"{}\ninvalid"),
])
def test_bad_upload_rejects_entire_batch(client, app, name, bad_content):
    response = client.post(IMPORTS, files=[
        ("files", ("r003.csv", GENERIC.encode())), ("files", (name, bad_content)),
    ])
    assert response.status_code == 422
    assert name in response.json()["detail"]
    assert client.get(IMPORTS).json() == []
    assert app.state.pca.store.conversations(source="import") == []


def test_import_failure_rolls_back_written_rows(client, app, monkeypatch):
    store = app.state.pca.store

    def fail(data):
        raise RuntimeError("write failed")

    monkeypatch.setattr(store, "upsert_annotation", fail)
    with pytest.raises(RuntimeError, match="write failed"):
        _upload(client)
    assert client.get(IMPORTS).json() == []
    assert store.conversations(source="import") == []
    assert not store.search_messages("站点还招人吗", contact_id=None)
    assert store._db.execute("SELECT COUNT(*) FROM messages").fetchone()[0] == 0


def test_import_isolation_and_scope(client, app):
    S = app.state.pca
    events = []
    S.store.subscribe(events.append)
    before_load = S.store.agent_load()
    before_docs = {doc.id for doc in S.ws.clients()}
    batch = _upload(client)
    cid = _detail(client, batch)["conversations"][0]["contact_id"]
    assert {doc.id for doc in S.ws.clients()} == before_docs
    assert all(row["contact_id"] != cid for row in client.get("/api/conversations").json())
    assert all(row["contact_id"] != cid for row in client.get("/api/board").json()["rows"])
    assert S.store.agent_load() == before_load
    assert S.store.reassign(None, "xiaoqi") == 0
    assert S.store.conversation(cid)["agent_id"] is None
    S.store.add_message(CID, "customer", "live 站点还招人吗")
    assert [m["contact_id"] for m in S.store.search_messages("站点还招人吗")] == [CID]
    assert [m["contact_id"] for m in S.store.search_messages("站点还招人吗", cid)] == [cid]
    assert [c["contact_id"] for c in S.store.conversations("resolved", source="import")] == [cid]
    assert cid in {c["contact_id"] for c in S.store.conversations(source=None)}

    ctx = ToolContext(workspace=S.ws, store=S.store, channels={}, contact_id=cid, actor="agent", config=S.config)
    assert not agent_loop.can_auto_reply(ctx, cid)
    assert agent_loop.run_turn(ctx, cid, force=True) == {"ok": True, "skipped": "import"}
    assert not any(event.get("contact_id") == cid for event in events)
    contact = f"/api/contacts/{cid}"
    assert client.get(f"{contact}/messages").status_code == 404
    assert client.post(f"{contact}/read", json={"through_id": 100}).status_code == 404
    assert client.post(f"{contact}/messages", json={"text": "写入"}).status_code == 404
    assert client.post(f"{contact}/agent/reply").status_code == 404
    assert client.post("/api/tools/handoff_human", json={
        "arguments": {"contact_id": cid, "reason": "试图转人工"},
    }).status_code == 404
    blocked = client.post("/api/inbound", json={"contact_id": cid, "text": "写入"})
    assert blocked.status_code == 409
    assert blocked.json()["detail"] == "导入的历史对话为只读，不能写入新消息"

    Staff(S.ws.root).create({"id": "other", "name": "Other"})
    assert client.get("/api/agents/other/imports").json() == []
    assert client.get(f"/api/agents/other/imports/{batch['id']}").status_code == 404
    assert client.delete(f"/api/agents/other/imports/{batch['id']}").status_code == 404
    assert client.get("/api/agents/missing/imports").status_code == 404


def test_import_proposals_and_delete_preserves_history(client, app):
    S = app.state.pca
    events = []
    S.store.subscribe(events.append)
    batch = _upload(client, GENERIC + "user,在吗,1700000010\nhuman,在,1700000011\n")
    cid = _detail(client, batch)["conversations"][0]["contact_id"]

    def label(messages):
        replies = json.loads(messages[1]["content"])["replies"]
        active, = client.get(IMPORTS).json()
        assert active["running"] is True and active["pending_count"] == 0
        return {"items": [
            {"annotation_id": row["annotation_id"], "keep": "招的" in row["reply"],
             "situation": "询问是否在招", "action": "确认在招后询问大致住址"}
            for row in replies
        ]}

    run = proposing.run_proposals(S.store, S.ws, PID, llm_fn=_no_attribution, label_fn=label)
    assert run["status"] == "done", run
    prop, = S.store.list_proposals(run_id=run["id"])
    assert prop["category"] == "example"
    assert prop["payload"]["example"]["messages"][-1]["content"] == "招的<sep>你住哪一片呀"
    assert client.post(f"/api/proposals/{prop['id']}/accept").status_code == 200
    examples = Staff(S.ws.root).read_examples(PID, prop["persona_version"])
    assert any(row.get("action") == "确认在招后询问大致住址" for row in examples)
    finalized, = client.get(IMPORTS).json()
    assert (finalized["pending_count"], finalized["proposed_count"], finalized["processed_count"],
            finalized["reply_count"], finalized["running"]) == (0, 1, 1, 2, False)

    original = S.store.annotations(cid)
    leased = S.store.upsert_annotation({**original[0], "turn_key": "leased"})
    current = S.store.create_proposal_run(PID, prop["persona_version"])
    S.store.lease_pending_annotations(PID, current["id"])
    pending = S.store.upsert_annotation({**original[0], "turn_key": "pending"})
    detail = _detail(client, batch)
    assert detail["running"] and detail["pending_count"] == 1
    deleted = client.delete(f"{IMPORTS}/{batch['id']}")
    assert deleted.json() == {
        "ok": True, "id": batch["id"], "deleted_conversations": 1,
        "deleted_pending_annotations": 1, "kept_annotations": 3,
    }
    assert client.get(f"{IMPORTS}/{batch['id']}").status_code == 404
    assert client.get(IMPORTS).json() == []
    assert S.store.all_messages(cid) == []
    assert S.store.conversation(cid) is None
    assert S.store.annotation(pending["id"]) is None
    assert S.store.annotation(leased["id"])["proposal_status"] == "leased"
    assert all(S.store.annotation(a["id"]) == a for a in original)
    assert S.store.get_proposal(prop["id"])["status"] == "accepted"
    assert S.store.get_proposal_run(run["id"]) == run
    assert S.store.get_proposal_run(current["id"]) == current
    assert {"type": "import_batch", "persona_id": PID, "batch_id": batch["id"], "deleted": True}.items() <= events[-1].items()


def _enable_auto(monkeypatch, debounce="0"):
    monkeypatch.setenv("PCA_AUTO_PROPOSE", "true")
    monkeypatch.setenv("PCA_AUTO_PROPOSE_DEBOUNCE", debounce)


def _mock_execution(monkeypatch, *, label_fn=None, llm_fn=None):
    real_execute = proposing.execute_proposal_run

    def execute(store, ws, run_id, **kwargs):
        return real_execute(
            store, ws, run_id,
            label_fn=label_fn or (lambda messages: {"items": []}),
            llm_fn=llm_fn or (lambda messages: {"items": []}),
            **kwargs,
        )

    monkeypatch.setattr(proposing, "execute_proposal_run", execute)


def test_learning_routes_auto_trigger_proposals(app, monkeypatch):
    _enable_auto(monkeypatch, "0.05")
    _mock_execution(monkeypatch)
    with TestClient(app, client=("127.0.0.1", 50000)) as client:
        S = app.state.pca

        def assert_auto_runs(count):
            _wait_for(lambda: len(S.store.list_proposal_runs(PID)) >= count and not S.auto_proposer.is_running(PID))
            runs = S.store.list_proposal_runs(PID)
            assert len(runs) == count
            assert all(run["trigger"] == "auto" and run["status"] in {"done", "no_change"} for run in runs)

        # 未分配员工的在线回复使用默认人格。
        S.store.assign(CID, None)
        S.store.add_message(CID, "customer", "附近哪个站点招人")
        client.post(f"/api/contacts/{CID}/messages", json={"text": "你在哪个区呀"}).raise_for_status()
        assert_auto_runs(1)
        assert S.store.annotations(CID)[0]["persona_id"] == PID

        user_message = S.store.add_message(CID, "customer", "望江站几点面试")
        staff_meta = {"agent_id": "xiaoqi", "persona_id": PID, "persona_version": "v0"}
        S.store.save_draft(
            "auto-draft", CID, "下午四点",
            {"context": [{"role": "user", "content": user_message["text"]}], "rejected": "下午四点"},
            user_message["id"], meta=staff_meta,
        )
        approved = client.post(f"/api/contacts/{CID}/drafts/auto-draft/send", json={"bubbles": ["下午三点"]})
        assert approved.status_code == 200 and approved.json()["annotation"]["source"] == "draft_edit"
        assert_auto_runs(2)

        S.store.add_message(CID, "customer", "需要带车吗")
        reply = S.store.add_message(CID, "agent", "自己带车", meta={**staff_meta, "turn_id": "auto-comment-turn"})
        comment = client.put(f"/api/contacts/{CID}/messages/{reply['id']}/annotation", json={"comment": "先问是否有车"})
        assert comment.status_code == 200, comment.text
        assert_auto_runs(3)
        aid = comment.json()["id"]
        client.patch(f"/api/annotations/{aid}", json={"comment": "可以先问有没有自己的电动车"}).raise_for_status()
        assert_auto_runs(4)

        _upload(client)
        assert_auto_runs(5)
        assert not S.store.has_pending_annotations(PID)


def test_auto_debounce_and_no_empty_run(app, monkeypatch):
    _enable_auto(monkeypatch, "0.05")
    _mock_execution(monkeypatch)
    with TestClient(app, client=("127.0.0.1", 50000)) as client:
        S = app.state.pca
        # 写入一组样本后快速通知多次，只有一个提议运行应取得租约。
        _upload(client)
        for _ in range(5):
            assert S.auto_proposer.notify(PID)
        _wait_for(lambda: len(S.store.list_proposal_runs(PID)) == 1 and not S.auto_proposer.is_running(PID))
        checked = threading.Event()
        has_pending = S.store.has_pending_annotations

        def check(persona_id):
            checked.set()
            return has_pending(persona_id)

        monkeypatch.setattr(S.store, "has_pending_annotations", check)
        assert S.auto_proposer.notify(PID)
        assert checked.wait(2)
        _wait_for(lambda: not S.auto_proposer.is_running(PID))
        assert len(S.store.list_proposal_runs(PID)) == 1


@pytest.mark.parametrize("first_trigger", ["auto", "manual-sync", "manual-async"])
def test_auto_single_flight_and_dirty_follow_up(app, monkeypatch, first_trigger):
    _enable_auto(monkeypatch, "0")
    entered, release = threading.Event(), threading.Event()
    label_batches = []

    def label(messages):
        label_batches.append(json.loads(messages[1]["content"])["replies"])
        if len(label_batches) == 1:
            entered.set()
            assert release.wait(5)
        return {"items": []}

    _mock_execution(monkeypatch, label_fn=label)
    with TestClient(app, client=("127.0.0.1", 50000)) as client:
        S = app.state.pca
        manual_response = []
        manual = None
        try:
            if first_trigger == "auto":
                _upload(client)
            else:
                # 先落学习材料，再由手动入口取得首轮租约。
                S.auto_proposer.enabled = False
                _upload(client)
                S.auto_proposer.enabled = True

                def manual_run():
                    manual_response.append(client.post(f"/api/agents/{PID}/propose",
                                                       json={"sync": first_trigger == "manual-sync"}))

                manual = threading.Thread(target=manual_run, daemon=True)
                manual.start()
            assert entered.wait(3)
            assert S.auto_proposer.is_running(PID)
            first_run, = S.store.list_proposal_runs(PID)
            assert first_run["status"] == "merging"
            _upload(client, name="r004.csv")
            _upload(client, name="r005.csv")
            assert [run["id"] for run in S.store.list_proposal_runs(PID)] == [first_run["id"]]
            assert S.store.has_pending_annotations(PID)
        finally:
            release.set()
            if manual is not None:
                manual.join(4)
        _wait_for(lambda: len(S.store.list_proposal_runs(PID)) == 2 and not S.auto_proposer.is_running(PID))
        second, first = S.store.list_proposal_runs(PID)
        assert first["trigger"] == first_trigger.split("-")[0] and second["trigger"] == "auto"
        assert [len(batch) for batch in label_batches] == [1, 2]
        assert len(first["annotation_ids"]) == 1 and len(second["annotation_ids"]) == 2
        assert not S.store.has_pending_annotations(PID)
        if manual is not None:
            assert manual_response[0].status_code == (200 if first_trigger == "manual-sync" else 202)


def test_auto_retries_when_start_races_with_another_run(app, monkeypatch):
    _enable_auto(monkeypatch)
    _mock_execution(monkeypatch)
    real_start = proposing.start_proposal_run
    attempts = []

    def start(*args, **kwargs):
        attempts.append(kwargs["trigger"])
        if len(attempts) == 1:
            raise proposing.ProposalBusyError("acquired concurrently")
        return real_start(*args, **kwargs)

    monkeypatch.setattr(proposing, "start_proposal_run", start)
    with TestClient(app, client=("127.0.0.1", 50000)) as client:
        S = app.state.pca
        _upload(client)
        _wait_for(lambda: len(S.store.list_proposal_runs(PID)) == 1 and not S.auto_proposer.is_running(PID))
        assert attempts == ["auto", "auto"]
        assert not S.store.has_pending_annotations(PID)


def test_auto_skips_when_model_unavailable(app, monkeypatch):
    _enable_auto(monkeypatch)
    monkeypatch.delenv("LLM_BASE_URL")
    monkeypatch.delenv("LLM_MODEL")
    monkeypatch.delenv("LLM_API_KEY", raising=False)
    skipped = threading.Event()
    real_start = proposing.start_proposal_run

    def start(*args, **kwargs):
        try:
            return real_start(*args, **kwargs)
        except proposing.ProposalModelUnavailableError:
            skipped.set()
            raise

    monkeypatch.setattr(proposing, "start_proposal_run", start)
    with TestClient(app, client=("127.0.0.1", 50000)) as client:
        S = app.state.pca
        assert _upload(client)["reply_count"] == 1
        assert skipped.wait(2)
        _wait_for(lambda: not S.auto_proposer.is_running(PID))
        assert S.store.list_proposal_runs(PID) == []
        assert S.store.has_pending_annotations(PID)


def test_auto_shutdown_cancels_waiting_timer(app, monkeypatch):
    _enable_auto(monkeypatch, "0.2")
    started = threading.Event()
    monkeypatch.setattr(proposing, "start_proposal_run", lambda *a, **kw: started.set())
    with TestClient(app, client=("127.0.0.1", 50000)) as client:
        assert _upload(client)["pending_count"] == 1
        auto_proposer = app.state.pca.auto_proposer
    assert not auto_proposer.notify(PID)
    assert not started.wait(0.3)


def test_manual_proposal_cancels_pending_timer(app, monkeypatch):
    _enable_auto(monkeypatch, "0.2")
    _mock_execution(monkeypatch)
    real_start = proposing.start_proposal_run
    auto_started = threading.Event()

    def start(*args, **kwargs):
        if kwargs["trigger"] == "auto":
            auto_started.set()
        return real_start(*args, **kwargs)

    monkeypatch.setattr(proposing, "start_proposal_run", start)
    with TestClient(app, client=("127.0.0.1", 50000)) as client:
        batch = _upload(client)
        response = client.post(f"/api/agents/{PID}/propose", json={"sync": True})
        assert response.status_code == 200 and response.json()["trigger"] == "manual"
        assert _detail(client, batch)["pending_count"] == 0
        assert not auto_started.wait(0.3)
        assert len(app.state.pca.store.list_proposal_runs(PID)) == 1


def test_auto_follows_run_started_outside_the_server(app, monkeypatch):
    _enable_auto(monkeypatch)
    _mock_execution(monkeypatch)
    with TestClient(app, client=("127.0.0.1", 50000)) as client:
        S = app.state.pca
        external = S.store.create_proposal_run(PID, "v0", trigger="nightly")
        _upload(client)
        assert [run["id"] for run in S.store.list_proposal_runs(PID)] == [external["id"]]
        S.store.update_proposal_run(external["id"], status="done")
        _wait_for(lambda: len(S.store.list_proposal_runs(PID)) == 2 and not S.auto_proposer.is_running(PID))
        assert S.store.list_proposal_runs(PID)[0]["trigger"] == "auto"
        assert not S.store.has_pending_annotations(PID)
