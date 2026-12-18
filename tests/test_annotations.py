"""P0-a（旧备注迁移清除）与 P0-b（划词批注、轮次元数据、草稿改写、多格式 DPO 导出）测试。"""

from __future__ import annotations

import hashlib
import json
import shutil
import sqlite3
import threading
import time
from contextlib import closing
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from core import agent_loop, annotations, distill, llm, proposing
from core.channels_adapter import build_channels
from core.server import create_app
from core.store import Store
from core.tools import ToolContext, tool
from data import cli as data_cli
from data.ingest import SFT_SYSTEM

ROOT = Path(__file__).resolve().parent.parent


@pytest.fixture()
def client(tmp_path, monkeypatch):
    ws = tmp_path / "workspace"
    shutil.copytree(ROOT / "examples" / "workspace", ws)
    (ws / "files").mkdir(exist_ok=True)
    (ws / "files" / "资料.txt").write_text("hi", encoding="utf-8")
    monkeypatch.setenv("PCA_WORKSPACE", str(ws))
    monkeypatch.setenv("PCA_DB", str(tmp_path / "console.db"))
    monkeypatch.setenv("PCA_BUBBLE_DELAY", "0")
    monkeypatch.setenv("PCA_INBOUND_DEBOUNCE", "0")
    monkeypatch.setenv("LLM_BASE_URL", "http://mock-llm/v1")
    monkeypatch.setenv("LLM_MODEL", "demo-model")
    monkeypatch.delenv("LLM_API_KEY", raising=False)
    app = create_app()
    with TestClient(app, client=("127.0.0.1", 50000)) as c:
        c.state = app.state.pca
        yield c


def _send_msg(*bubbles: str, pause: str = "brief", continuing: bool = False, call_id: str = "sm-1") -> dict:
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


def _ctx(client, cid: str) -> ToolContext:
    S = client.state
    return ToolContext(S.ws, S.store, build_channels(S.store, S.ws, S.config), cid, "agent", S.config, S.plugins)


def _find_contact_id(*, want_eval: bool, prefix: str = "r-split-") -> str:
    for i in range(500):
        cid = f"{prefix}{i}"
        if annotations.is_eval_contact(cid) is want_eval:
            return cid
    raise AssertionError("未能找到目标 split 骑手 ID")


def test_migration_deletes_legacy_notes_and_sets_user_version(tmp_path):
    db_path = tmp_path / "old.db"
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
        db.execute("INSERT INTO conversations VALUES ('c1', 'web', 'bot', 0, 10)")
        db.executemany(
            "INSERT INTO messages(contact_id, role, kind, text, meta, created_at) VALUES (?,?,?,?,?,?)",
            [
                ("c1", "customer", "text", "你好", "{}", 1),
                ("c1", "human", "note", "旧人工备注", "{}", 2),
                ("c1", "system", "event", "旧备注事件", '{"event":"note"}', 3),
                ("c1", "agent", "text", "你好呀", "{}", 4),
            ],
        )

    store = Store(db_path)
    try:
        assert store._db.execute("PRAGMA user_version").fetchone()[0] == 5
        texts = [m["text"] for m in store.messages("c1")]
        assert texts == ["你好", "你好呀"]
        tables = {r[0] for r in store._db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        assert {"annotations", "ai_drafts", "proposal_runs", "proposals", "channel_identities", "channel_inbound_events"} <= tables
    finally:
        store._db.close()

    # 幂等重开
    reopened = Store(db_path)
    try:
        assert reopened._db.execute("PRAGMA user_version").fetchone()[0] == 5
        assert [m["text"] for m in reopened.messages("c1")] == ["你好", "你好呀"]
    finally:
        reopened._db.close()


def test_correction_live_snapshot_replay_undo(client, monkeypatch):
    s = client.state
    cid = "demo-r001"
    ctx = _ctx(client, cid)
    aid = agent_loop.staff_of(ctx, cid)["id"]
    original = s.staff.save_version(aid, "v0", {"playbook": "场景：已到站\n怎么做：联系我"})["playbook"]
    rid = original.splitlines()[0][1:-1]
    question = s.store.add_message(cid, "customer", "我到门口了")
    monkeypatch.setattr(llm, "chat", lambda *a, **kw: _send_msg("到了联系我"))
    assert agent_loop.run_turn(ctx, cid, force=True)["ok"]
    msg = s.store.latest_agent_text_message(cid)
    assert msg["meta"]["playbook_sha"]
    url = f"/api/contacts/{cid}/messages/{msg['id']}/corrections"
    body = {"strategy": "直接引导进入", "reply": "直接进来就行"}
    change = {"operation": "update", "rule_id": rid, "scene": "到站", "condition": "已到门口",
              "strategy": body["strategy"], "actions": [{"type": "reply", "instruction": "引导进入"}],
              "examples": [{"context_summary": "确认到站", "customer": question["text"], "reply": body["reply"]}]}
    responses = iter([{"changes": [change]}, {"reply": body["reply"]}, {"status": "通过", "reason": "符合"}])
    def chat(messages, **kw):
        assert not kw.get("tools")
        return {"content": json.dumps(next(responses), ensure_ascii=False)}
    monkeypatch.setattr(llm, "chat", chat)
    result = client.post(url, json=body)
    assert result.status_code == 200, result.text
    assert client.post(url, json=body).json() == result.json()
    assert client.get(url).json() == [result.json()]
    assert body["reply"] in agent_loop.system_prompt(ctx, cid)
    assert client.post(url.replace("corrections", "replay")).json()["status"] == "通过"
    assert s.store.latest_agent_text_message(cid)["id"] == msg["id"]
    assert client.post(url, json={"undo": result.json()["id"]}).status_code == 200
    assert "联系我" in agent_loop.system_prompt(ctx, cid)
    assert body["reply"] not in s.staff.get(aid, full=True)["playbook"]


def test_correction_rejects_stale_model_result(client, monkeypatch):
    s = client.state
    cid = "demo-r001"
    ctx = _ctx(client, cid)
    aid = agent_loop.staff_of(ctx, cid)["id"]
    s.store.add_message(cid, "customer", "我到了")
    monkeypatch.setattr(llm, "chat", lambda *a, **kw: _send_msg("打电话吧"))
    assert agent_loop.run_turn(ctx, cid, force=True)["ok"]
    msg = s.store.latest_agent_text_message(cid)
    url = f"/api/contacts/{cid}/messages/{msg['id']}/corrections"

    def concurrent(*args, **kwargs):
        s.staff.save_version(aid, "v0", {"playbook": "另一个员工刚刚保存"})
        return {"changes": [{"operation": "add", "scene": "到访", "condition": "已经到达",
                             "strategy": "引导进入", "examples": [{"context_summary": "到站",
                             "customer": "我到了", "reply": "进来吧"}],
                             "actions": [{"type": "reply", "instruction": "请进"}]}]}

    monkeypatch.setattr(llm, "chat", concurrent)
    assert client.post(url, json={"strategy": "引导进入", "reply": "进来吧"}).status_code == 409
    assert client.get(url).json() == []
    assert s.staff.get(aid, full=True)["playbook"] == "另一个员工刚刚保存"


def test_turn_metadata_tool_trace_and_legacy_turn_inference(client, monkeypatch):
    @tool("fake_quota", "查名额", {"type": "object", "properties": {"site": {"type": "string"}}})
    def fake_quota(ctx, site=""):
        return {"site": site, "remaining": 3}

    monkeypatch.setitem(client.state.plugins._tools["riders"], "fake_quota", fake_quota.__tool__)
    cid = "demo-r001"
    S = client.state
    S.store.add_message(cid, "customer", "上城站还剩几个名额？")

    seen_prompts: list[str] = []
    replies = iter([
        {
            "role": "assistant",
            "content": None,
            "tool_calls": [
                {"id": "t1", "type": "function", "function": {"name": "fake_quota", "arguments": '{"site":"上城站"}'}}
            ],
        },
        _send_msg("上城站还剩5个名额", "明天可直接来面试", call_id="t2"),
    ])
    monkeypatch.setattr(
        llm,
        "chat",
        lambda messages, tools=None, **kw: seen_prompts.append(messages[0]["content"]) or next(replies),
    )

    res = agent_loop.run_turn(_ctx(client, cid), cid, force=True)
    assert res["ok"] is True
    assert res["mode"] == "bot"
    turn_id = res["turn_id"]
    assert len(turn_id) == 12

    msgs = S.store.messages(cid)
    tool_ev = next(m for m in msgs if m["kind"] == "event" and m["meta"].get("event") == "tool")
    bubbles = [m for m in msgs if m["role"] == "agent" and m["kind"] == "text"]
    assert len(bubbles) == 2
    expected_sha = hashlib.sha256(seen_prompts[0].encode("utf-8")).hexdigest()[:12]
    assert tool_ev["meta"]["turn_id"] == turn_id
    for b in bubbles:
        assert b["meta"]["turn_id"] == turn_id
        assert b["meta"]["agent_id"]
        assert b["meta"]["persona_id"]
        assert b["meta"]["persona_version"]
        assert b["meta"]["prompt_sha"] == expected_sha
        assert b["meta"]["model"] == "demo-model"

    assert S.store.annotations(cid) == []
    run = proposing.run_proposals(S.store, S.ws, bubbles[0]["meta"]["persona_id"], llm_fn=lambda _: pytest.fail("unexpected attribution"))
    assert run["status"] == "no_change"
    assert S.store.list_proposals(run_id=run["id"]) == []
    S.store.add_message(cid, "human", "我来帮您确认名额")
    dialog = distill._dialog(S.store, cid, [], str)
    assert [t["text"] for t in dialog if t["role"] == "staff"] == ["我来帮您确认名额"]

    # 现代轮次标注应关联 tool_trace
    ann = client.put(
        f"/api/contacts/{cid}/messages/{bubbles[1]['id']}/annotation",
        json={
            "edits": [
                {
                    "message_id": bubbles[0]["id"],
                    "start": 3,
                    "end": 9,
                    "quote": "还剩5个名额",
                    "replacement": "还剩3个名额",
                    "comment": "与工具返回一致",
                }
            ],
            "comment": "",
        },
    ).json()
    assert ann["turn_key"] == turn_id
    assert ann["message_ids"] == [bubbles[0]["id"], bubbles[1]["id"]]
    assert ann["sample"]["chosen"] == "上城站还剩3个名额<sep>明天可直接来面试"
    assert ann["sample"]["rejected"] == "上城站还剩5个名额<sep>明天可直接来面试"
    assert len(ann["sample"]["tool_trace"]) == 1
    assert ann["sample"]["tool_trace"][0]["name"] == "fake_quota"
    assert ann["dpo_eligible"] is True

    # 旧消息（无 turn_id）按连续 agent 文本气泡推导 legacy:<首条id>
    S.store.add_message(cid, "customer", "有电动车要求吗")
    l1 = S.store.add_message(cid, "agent", "需要自带电动车")
    l2 = S.store.add_message(cid, "agent", "没有也可以租")
    S.store.add_message(cid, "customer", "好的")
    l3 = S.store.add_message(cid, "agent", "随时联系我")

    legacy_ann = client.put(
        f"/api/contacts/{cid}/messages/{l2['id']}/annotation",
        json={
            "edits": [
                {"message_id": l1["id"], "start": 0, "end": 7, "quote": "需要自带电动车", "replacement": "自带或租车都可以"}
            ],
            "comment": "",
        },
    ).json()
    assert legacy_ann["turn_key"] == f"legacy:{l1['id']}"
    assert legacy_ann["message_ids"] == [l1["id"], l2["id"]]
    assert legacy_ann["sample"]["chosen"] == "自带或租车都可以<sep>没有也可以租"
    assert l3["id"] not in legacy_ann["message_ids"]

    # 不可标注骑手消息 / 人工消息 / 文件消息
    cust_msg = next(m for m in msgs if m["role"] == "customer")
    human_msg = S.store.add_message(cid, "human", "人工回复")
    file_msg = S.store.add_message(cid, "agent", "资料.txt", kind="file", meta={"name": "资料.txt"})
    for bad_msg in (cust_msg, human_msg, file_msg):
        assert client.put(
            f"/api/contacts/{cid}/messages/{bad_msg['id']}/annotation",
            json={"edits": [], "comment": "测一下"},
        ).status_code == 422

    # 通过 send_message 工具发出的消息同样携带 turn_id / persona / prompt_sha
    S.store.add_message(cid, "customer", "帮我发个提醒")
    tool_replies = iter([
        {
            "role": "assistant",
            "content": None,
            "tool_calls": [
                {"id": "s1", "type": "function", "function": {"name": "send_message", "arguments": '{"text":"记得带身份证"}'}}
            ],
        },
        {"role": "assistant", "content": "已经发过去了"},
    ])
    monkeypatch.setattr(llm, "chat", lambda *a, **kw: next(tool_replies))
    res_send = agent_loop.run_turn(_ctx(client, cid), cid, force=True)
    assert res_send["ok"] is True
    sent_by_tool = S.store.latest_agent_text_message(cid)
    assert sent_by_tool is not None and sent_by_tool["text"] == "记得带身份证"
    assert sent_by_tool["meta"]["turn_id"] == res_send["turn_id"]
    assert sent_by_tool["meta"]["persona_id"] and sent_by_tool["meta"]["prompt_sha"]


def test_context_boundary_redaction_and_whitelist(client):
    S = client.state
    cid = client.post("/api/contacts", json={"name": "张小明", "phone": "13911112222"}).json()["id"]
    # 白名单允许站点公开座机，不放行骑手手机号与姓名
    (S.ws.root / "redact_allow.txt").write_text("0571-88886666\n", encoding="utf-8")

    # 写超过 30 条历史对话，验证只截最近 30 条并按 <sep> 合并同角色，且不含本轮之后的消息
    for i in range(18):
        S.store.add_message(cid, "customer", f"早期问{i}")
        S.store.add_message(cid, "agent", f"早期答{i}")
    S.store.add_message(cid, "customer", "我叫张小明")
    S.store.add_message(cid, "customer", "手机号13911112222，站点电话多少")
    S.store.add_message(cid, "system", "tool_log", kind="event", meta={"event": "tool", "name": "noop"})

    ai_msg = S.store.add_message(
        cid,
        "agent",
        "张小明你好，记下你手机13911112222了，站点电话0571-88886666",
        meta={"turn_id": "turn-redact1"},
    )
    # 后续新消息，绝不能漂移进上一轮上下文
    S.store.add_message(cid, "customer", "这是之后的新问题")
    S.store.add_message(cid, "agent", "这是之后的新回复", meta={"turn_id": "turn-after"})

    ann = client.put(
        f"/api/contacts/{cid}/messages/{ai_msg['id']}/annotation",
        json={
            "edits": [
                {
                    "message_id": ai_msg["id"],
                    "start": 0,
                    "end": len(ai_msg["text"]),
                    "quote": ai_msg["text"],
                    "replacement": "张小明您好，电话13911112222已登记，联系站点请拨0571-88886666",
                    "comment": "记住张小明电话13911112222",
                }
            ],
            "comment": "",
        },
    ).json()

    sample = ann["sample"]
    assert "这是之后的新问题" not in json.dumps(sample["context"], ensure_ascii=False)
    assert "早期问0" not in json.dumps(sample["context"], ensure_ascii=False)
    # 相邻两条 customer 合并为单条 <sep> 拼接
    assert sample["context"][-1]["role"] == "user"
    assert "<sep>" in sample["context"][-1]["content"]
    assert "<姓名>" in sample["context"][-1]["content"]
    assert "<手机号>" in sample["context"][-1]["content"]
    assert "张小明" not in json.dumps(sample, ensure_ascii=False)
    assert "13911112222" not in json.dumps(sample, ensure_ascii=False)
    # 白名单号码保留原样
    assert "0571-88886666" in sample["rejected"]
    assert "0571-88886666" in sample["chosen"]
    assert sample["redaction"].get("<手机号>", 0) >= 3
    assert sample["redaction"].get("<姓名>", 0) >= 3
    # edits 保留原文供界面二次编辑
    assert "张小明" in ann["edits"][0]["replacement"]


def test_multi_span_merge_overlap_validation_and_comment_only_gate(client):
    S = client.state
    cid = "demo-r001"
    S.store.add_message(cid, "customer", "请问押金和宿舍怎么算")
    b1 = S.store.add_message(cid, "agent", "押金500元，宿舍免费住", meta={"turn_id": "t-multi"})
    b2 = S.store.add_message(cid, "agent", "明天直接来就行", meta={"turn_id": "t-multi"})

    # 1) 同气泡重叠区间 → 422
    overlap_resp = client.put(
        f"/api/contacts/{cid}/messages/{b1['id']}/annotation",
        json={
            "edits": [
                {"message_id": b1["id"], "start": 0, "end": 5, "quote": "押金500", "replacement": "免押金"},
                {"message_id": b1["id"], "start": 4, "end": 7, "quote": "0元，", "replacement": "，"},
            ],
            "comment": "",
        },
    )
    assert overlap_resp.status_code == 422

    # 2) 仅批注（无改写）→ 落库成功但绝不进 DPO
    note_only = client.put(
        f"/api/contacts/{cid}/messages/{b1['id']}/annotation",
        json={"edits": [], "comment": "押金政策说错了，应该免押金"},
    ).json()
    assert note_only["has_rewrite"] is False
    assert note_only["sample"]["entry_mode"] == "critique_only"
    assert note_only["sample"]["chosen_human_written"] is False
    assert note_only["dpo_eligible"] is False
    assert note_only["ineligible_reason"] == "no_rewrite"
    assert note_only["sample"]["chosen"] is None
    assert client.get("/api/annotations/export.jsonl").text == ""

    # 3) 多处划词合并（同气泡两处 + 另一气泡一处）→ 唯一 chosen，进入 DPO
    merged = client.put(
        f"/api/contacts/{cid}/messages/{b1['id']}/annotation",
        json={
            "edits": [
                {"message_id": b1["id"], "start": 0, "end": 6, "quote": "押金500元", "replacement": "不收押金"},
                {"message_id": b1["id"], "start": 7, "end": 12, "quote": "宿舍免费住", "replacement": "宿舍4人间补贴住"},
                {"message_id": b2["id"], "start": 0, "end": 2, "quote": "明天", "replacement": "约好时间后"},
            ],
            "comment": "口径纠偏",
            "revision": note_only["revision"],
        },
    ).json()
    assert merged["id"] == note_only["id"]
    assert merged["revision"] == 2
    assert merged["has_rewrite"] is True
    assert merged["sample"]["entry_mode"] == "human_rewrite"
    assert merged["sample"]["chosen_human_written"] is True
    assert merged["dpo_eligible"] is True
    assert merged["ineligible_reason"] is None
    assert merged["sample"]["chosen"] == "不收押金，宿舍4人间补贴住<sep>约好时间后直接来就行"
    assert 0 < merged["sample"]["edit_ratio"] < 1

    # 4) 触发 _unsafe_text（含 Markdown 粗体）→ 拒绝进 DPO
    unsafe = client.put(
        f"/api/contacts/{cid}/messages/{b1['id']}/annotation",
        json={
            "edits": [{"message_id": None, "bubbles": ["**不收押金**"], "comment": None}],
            "comment": "",
            "revision": merged["revision"],
        },
    ).json()
    assert unsafe["has_rewrite"] is True
    assert unsafe["dpo_eligible"] is False
    assert unsafe["ineligible_reason"] == "unsafe_text"

    # 5) 上下文最后不是 user → context_not_user_last
    cid2 = "demo-r002"
    proactive = S.store.add_message(cid2, "agent", "主动打个招呼", meta={"turn_id": "t-proactive"})
    no_user = client.put(
        f"/api/contacts/{cid2}/messages/{proactive['id']}/annotation",
        json={"edits": [{"message_id": None, "bubbles": ["您好，需要了解附近岗位吗"], "comment": None}], "comment": ""},
    ).json()
    assert no_user["has_rewrite"] is True
    assert no_user["dpo_eligible"] is False
    assert no_user["ineligible_reason"] == "context_not_user_last"


def test_delete_contact_preserves_annotations_and_cleans_unused_drafts(client, monkeypatch):
    S = client.state
    cid = client.post("/api/contacts", json={"name": "待删骑手", "phone": "13899998888"}).json()["id"]
    S.store.add_message(cid, "customer", "请问几点面试？")
    m = S.store.add_message(cid, "agent", "明天下午两点来", meta={"turn_id": "t-keep", "agent_id": "xiaoqi"})

    ann = client.put(
        f"/api/contacts/{cid}/messages/{m['id']}/annotation",
        json={"edits": [{"message_id": None, "bubbles": ["明天下午两点，带身份证原件来站里就行"], "comment": None}], "comment": ""},
    ).json()
    assert ann["dpo_eligible"] is True

    # 造一条未使用草稿
    monkeypatch.setattr(llm, "chat", lambda *a, **kw: _send_msg("这是一条未发出的草稿"))
    draft_resp = client.post(f"/api/contacts/{cid}/agent/draft").json()
    draft_id = draft_resp["draft_id"]
    assert draft_id and S.store.get_draft(draft_id) is not None

    # 删除骑手
    assert client.delete(f"/api/contacts/{cid}").status_code == 204
    assert S.store.messages(cid) == []
    assert S.store.get_draft(draft_id) is None  # 未使用草稿已清理
    # 已脱敏冻结的 annotation 仍保留且可正常导出 DPO
    kept = S.store.annotation(ann["id"])
    assert kept is not None and kept["dpo_eligible"] is True
    exported = [json.loads(line) for line in client.get("/api/annotations/export.jsonl").text.splitlines() if line]
    assert len(exported) == 1
    assert exported[0]["chosen"][0]["content"] == "明天下午两点，带身份证原件来站里就行"


def test_draft_edit_recording_conditions(client, monkeypatch):
    S = client.state
    cid = "demo-r001"
    S.store.add_message(cid, "customer", "没有健康证能先上班吗？")

    events: list[dict] = []
    unsub = S.store.subscribe(events.append)
    try:
        # 1) 正常草稿微调（edit_ratio <= 0.9）→ 自动生成 draft_edit 标注并广播 SSE
        monkeypatch.setattr(llm, "chat", lambda *a, **kw: _send_msg("健康证需要入职前办好，去疾控中心体检就行"))
        d1 = client.post(f"/api/contacts/{cid}/agent/draft").json()
        assert d1["draft_id"]

        client.post(
            f"/api/contacts/{cid}/messages",
            json={"text": "健康证需要入职前办好，带身份证去区疾控中心体检就行", "draft_id": d1["draft_id"]},
        ).raise_for_status()
        assert client.get("/api/boss/feed").json()["customers"][0]["outcome"] == "approved"
        anns = client.get(f"/api/contacts/{cid}/annotations").json()
        assert len(anns) == 1
        assert anns[0]["source"] == "draft_edit"
        assert anns[0]["sample"]["entry_mode"] == "human_rewrite"
        assert anns[0]["sample"]["chosen_human_written"] is True
        assert anns[0]["turn_key"] == f"draft:{d1['draft_id']}"
        assert anns[0]["dpo_eligible"] is True
        assert any(e.get("type") == "annotation" and e.get("contact_id") == cid for e in events)

        # 2) 重复使用已消费的 draft_id → 不重复记录
        client.post(f"/api/contacts/{cid}/messages", json={"text": "再发一条", "draft_id": d1["draft_id"]}).raise_for_status()
        assert len(client.get(f"/api/contacts/{cid}/annotations").json()) == 1

        # 3) 草稿内容未改直接发送（含无 <sep> 单气泡多行草稿）→ 不拆成多条且不误记录
        d2 = client.post(f"/api/contacts/{cid}/agent/draft").json()
        client.post(f"/api/contacts/{cid}/messages", json={"text": d2["draft"], "draft_id": d2["draft_id"]}).raise_for_status()
        assert len(client.get(f"/api/contacts/{cid}/annotations").json()) == 1

        multiline_draft = "站点地址：  \r\n\r\n\r\n文三路88号\n带身份证原件就行"
        monkeypatch.setattr(llm, "chat", lambda *a, **kw: _send_msg(multiline_draft))
        d2_ml = client.post(f"/api/contacts/{cid}/agent/draft").json()
        sent_ml = client.post(
            f"/api/contacts/{cid}/messages",
            json={"text": d2_ml["draft"], "draft_id": d2_ml["draft_id"]},
        ).json()
        assert [m["text"] for m in sent_ml] == ["站点地址：  \n\n\n文三路88号\n带身份证原件就行"]
        assert len(client.get(f"/api/contacts/{cid}/annotations").json()) == 1
        monkeypatch.setattr(llm, "chat", lambda *a, **kw: _send_msg("健康证需要入职前办好，去疾控中心体检就行"))

        # 4) 期间有新骑手消息 → 不记录
        d3 = client.post(f"/api/contacts/{cid}/agent/draft").json()
        S.store.add_message(cid, "customer", "我突然想问下押金")
        client.post(
            f"/api/contacts/{cid}/messages",
            json={"text": "健康证需要入职前办好，顺便说下不收押金", "draft_id": d3["draft_id"]},
        ).raise_for_status()
        assert len(client.get(f"/api/contacts/{cid}/annotations").json()) == 1

        # 5) 改动过大（edit_ratio > 0.9）→ 不记录
        d4 = client.post(f"/api/contacts/{cid}/agent/draft").json()
        client.post(
            f"/api/contacts/{cid}/messages",
            json={"text": "完全换了个话题聊聊明天天气怎么样吧哈哈哈哈哈哈哈哈哈哈哈哈哈哈哈哈哈哈哈哈", "draft_id": d4["draft_id"]},
        ).raise_for_status()
        assert len(client.get(f"/api/contacts/{cid}/annotations").json()) == 1
    finally:
        unsub()


def test_dpo_export_formats_split_dedupe_filters_and_cli(client, tmp_path):
    S = client.state
    eval_cid = _find_contact_id(want_eval=True)
    train_cid1 = _find_contact_id(want_eval=False, prefix="r-tr-a-")
    train_cid2 = _find_contact_id(want_eval=False, prefix="r-tr-b-")

    for cid, name in ((eval_cid, "评测骑手"), (train_cid1, "训练甲"), (train_cid2, "训练乙")):
        S.ws.create_client(cid, {"id": cid, "name": name, "channel": "web", "stage": "沟通中"}, f"# {name}\n")
        S.store.ensure_conversation(cid)

    # eval 骑手一条（agent=xiaoqi, model=m1, lora=l1）
    S.store.add_message(eval_cid, "customer", "工资怎么发")
    me = S.store.add_message(
        eval_cid, "agent", "月结",
        meta={"turn_id": "t-e1", "agent_id": "xiaoqi", "persona_id": "p1", "persona_version": "v1", "model": "m1", "lora": "l1"},
    )
    ann_eval = client.put(
        f"/api/contacts/{eval_cid}/messages/{me['id']}/annotation",
        json={"edits": [{"message_id": None, "bubbles": ["每月15号发上月工资"], "comment": None}], "comment": ""},
    ).json()

    assert ann_eval["persona_id"] == ann_eval["agent_id"] == "xiaoqi"

    # train 骑手两条完全相同 (context, chosen) → sample_sha 相同，导出应去重为 1 条
    for cid, tid in ((train_cid1, "t-tr1"), (train_cid2, "t-tr2")):
        S.store.add_message(cid, "customer", "需要健康证吗")
        mt = S.store.add_message(
            cid, "agent", "随便",
            meta={"turn_id": tid, "agent_id": "laozhan", "persona_id": "p2", "persona_version": "v0", "model": "m2", "lora": None},
        )
        client.put(
            f"/api/contacts/{cid}/messages/{mt['id']}/annotation",
            json={"edits": [{"message_id": None, "bubbles": ["入职前办好健康证就行"], "comment": None}], "comment": ""},
        ).raise_for_status()

    # 1) 默认格式 = TRL，去重后共 2 条
    trl_rows = [json.loads(l) for l in client.get("/api/annotations/export.jsonl").text.splitlines() if l]
    assert len(trl_rows) == 2
    assert trl_rows[0]["prompt"][0] == {"role": "system", "content": SFT_SYSTEM}
    assert trl_rows[0]["chosen"] == [{"role": "assistant", "content": "每月15号发上月工资"}]
    assert trl_rows[0]["rejected"] == [{"role": "assistant", "content": "月结"}]
    assert "meta" not in trl_rows[0]

    # 2) LLaMA-Factory 格式 + system=none + meta=1
    lf_rows = [
        json.loads(l)
        for l in client.get("/api/annotations/export.jsonl", params={"format": "llamafactory", "system": "none", "meta": 1}).text.splitlines()
        if l
    ]
    assert len(lf_rows) == 2
    assert "system" not in lf_rows[0]
    assert lf_rows[0]["conversations"] == [{"from": "human", "value": "工资怎么发"}]
    assert lf_rows[0]["chosen"] == {"from": "gpt", "value": "每月15号发上月工资"}
    assert lf_rows[0]["rejected"] == {"from": "gpt", "value": "月结"}
    assert lf_rows[0]["meta"]["annotation_id"] == ann_eval["id"]
    assert lf_rows[0]["meta"]["split"] == "eval"
    assert "contact_id" not in lf_rows[0]["meta"]

    # LLaMA-Factory system=sft 应带 system 字段
    lf_sft = [json.loads(l) for l in client.get("/api/annotations/export.jsonl", params={"format": "llamafactory", "system": "sft"}).text.splitlines() if l]
    assert lf_sft[0]["system"] == SFT_SYSTEM

    # 3) MLX 格式
    mlx_rows = [json.loads(l) for l in client.get("/api/annotations/export.jsonl", params={"format": "mlx"}).text.splitlines() if l]
    assert len(mlx_rows) == 2
    assert mlx_rows[0]["prompt"] == "工资怎么发"
    assert mlx_rows[0]["chosen"]["messages"][0] == {"role": "system", "content": SFT_SYSTEM}
    assert mlx_rows[0]["chosen"]["messages"][-1] == {"role": "assistant", "content": "每月15号发上月工资"}
    assert mlx_rows[0]["rejected"]["messages"][-1] == {"role": "assistant", "content": "月结"}

    # 4) split=eval / split=train 严格隔离
    eval_only = [json.loads(l) for l in client.get("/api/annotations/export.jsonl", params={"split": "eval"}).text.splitlines() if l]
    train_only = [json.loads(l) for l in client.get("/api/annotations/export.jsonl", params={"split": "train"}).text.splitlines() if l]
    assert len(eval_only) == 1 and eval_only[0]["chosen"][0]["content"] == "每月15号发上月工资"
    assert len(train_only) == 1 and train_only[0]["chosen"][0]["content"] == "入职前办好健康证就行"

    # 5) 维度筛选与非法参数 422
    by_lora = [json.loads(l) for l in client.get("/api/annotations/export.jsonl", params={"lora": "l1", "persona_version": "v1"}).text.splitlines() if l]
    assert len(by_lora) == 1
    by_agent = [json.loads(l) for l in client.get("/api/annotations/export.jsonl", params={"agent_id": "laozhan"}).text.splitlines() if l]
    assert len(by_agent) == 1
    assert client.get("/api/annotations/export.jsonl", params={"format": "bad"}).status_code == 422
    assert client.get("/api/annotations/export.jsonl", params={"split": "test"}).status_code == 422

    # 6) CLI export-dpo 与 API 产出一致
    cli_out = tmp_path / "out.jsonl"
    rc = data_cli.main(["export-dpo", "--db", str(S.store.path), "--format", "mlx", "--out", str(cli_out)])
    assert rc == 0
    cli_rows = [json.loads(l) for l in cli_out.read_text(encoding="utf-8").splitlines() if l]
    assert cli_rows == mlx_rows

    # 7) 软删除（204）后从列表和导出消失，但数据库记录保留 deleted_at
    assert client.delete(f"/api/annotations/{ann_eval['id']}").status_code == 204
    assert client.delete(f"/api/annotations/{ann_eval['id']}").status_code == 404
    assert client.get(f"/api/contacts/{eval_cid}/annotations").json() == []
    deleted_row = S.store.annotation(ann_eval["id"], include_deleted=True)
    assert deleted_row is not None and deleted_row["deleted_at"] is not None
    after_del = [json.loads(l) for l in client.get("/api/annotations/export.jsonl").text.splitlines() if l]
    assert len(after_del) == 1


def test_revision_optimistic_lock_and_inflight_turn_409(client, monkeypatch):
    S = client.state
    cid = "demo-r001"
    S.store.add_message(cid, "customer", "请问有宿舍吗")
    old_bubble = S.store.add_message(cid, "agent", "有宿舍", meta={"turn_id": "t-done"})

    # 乐观锁：创建 revision=1，用过期 revision=0 / revision=1 并发更新均应返回 409
    r1 = client.put(
        f"/api/contacts/{cid}/messages/{old_bubble['id']}/annotation",
        json={"edits": [{"message_id": None, "bubbles": ["有四人间空调宿舍"], "comment": None}], "comment": "", "revision": 0},
    )
    assert r1.status_code == 200 and r1.json()["revision"] == 1

    r_conflict_create = client.put(
        f"/api/contacts/{cid}/messages/{old_bubble['id']}/annotation",
        json={"edits": [{"message_id": None, "bubbles": ["另一人新建"], "comment": None}], "comment": "", "revision": 0},
    )
    assert r_conflict_create.status_code == 409

    r2 = client.put(
        f"/api/contacts/{cid}/messages/{old_bubble['id']}/annotation",
        json={"edits": [{"message_id": None, "bubbles": ["有四人间宿舍，带空调"], "comment": None}], "comment": "", "revision": 1},
    )
    assert r2.status_code == 200 and r2.json()["revision"] == 2

    r_stale = client.put(
        f"/api/contacts/{cid}/messages/{old_bubble['id']}/annotation",
        json={"edits": [{"message_id": None, "bubbles": ["过期修改"], "comment": None}], "comment": "", "revision": 1},
    )
    assert r_stale.status_code == 409

    # 进行中轮次 409：模拟两气泡投递中途停顿
    S.store.add_message(cid, "customer", "押金要多少")
    first_sent = threading.Event()
    allow_second = threading.Event()
    orig_send_one = __import__("core.channels_adapter", fromlist=["WebChannel"]).WebChannel.send_one_text
    count = {"n": 0}

    def gated_send_one(self, contact_id, text, role=None):
        msg = orig_send_one(self, contact_id, text, role=role)
        count["n"] += 1
        if count["n"] == 1:
            first_sent.set()
            assert allow_second.wait(5)
        return msg

    monkeypatch.setattr("core.channels_adapter.WebChannel.send_one_text", gated_send_one)
    monkeypatch.setattr(llm, "chat", lambda *a, **kw: _send_msg("不收押金", "带身份证就能面试"))

    worker = threading.Thread(target=agent_loop.run_turn, args=(_ctx(client, cid), cid, True))
    worker.start()
    try:
        assert first_sent.wait(5)
        inflight_bubble = S.store.latest_agent_text_message(cid)
        assert inflight_bubble is not None and inflight_bubble["text"] == "不收押金"

        # 正在投递中的轮次 → 409
        blocked = client.put(
            f"/api/contacts/{cid}/messages/{inflight_bubble['id']}/annotation",
            json={"edits": [{"message_id": None, "bubbles": ["全程不收押金"], "comment": None}], "comment": ""},
        )
        assert blocked.status_code == 409

        # 已完成的更早轮次不受影响 → 200
        old_ok = client.put(
            f"/api/contacts/{cid}/messages/{old_bubble['id']}/annotation",
            json={"edits": [{"message_id": None, "bubbles": ["有四人间空调宿舍哈"], "comment": None}], "comment": "", "revision": 2},
        )
        assert old_ok.status_code == 200
    finally:
        allow_second.set()
        worker.join(5)
    assert not worker.is_alive()

    # 投递完成后恢复可标注 → 200，且拿到完整两气泡
    done_resp = client.put(
        f"/api/contacts/{cid}/messages/{inflight_bubble['id']}/annotation",
        json={"edits": [{"message_id": inflight_bubble["id"], "start": 0, "end": 4, "quote": "不收押金", "replacement": "全程不收押金"}], "comment": ""},
    )
    assert done_resp.status_code == 200
    assert len(done_resp.json()["message_ids"]) == 2
    assert done_resp.json()["sample"]["chosen"] == "全程不收押金<sep>带身份证就能面试"


def test_store_migration_v3_to_v4_ai_drafts(tmp_path):
    db_path = tmp_path / "v3.db"
    with closing(sqlite3.connect(db_path)) as db, db:
        db.executescript(
            """
            CREATE TABLE conversations (
              contact_id TEXT PRIMARY KEY, channel TEXT NOT NULL DEFAULT 'web',
              status TEXT NOT NULL DEFAULT 'bot', unread INTEGER NOT NULL DEFAULT 0,
              updated_at REAL NOT NULL, agent_id TEXT, prompt_baselines TEXT,
              compacted_summary TEXT, compacted_until_id INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE messages (
              id INTEGER PRIMARY KEY AUTOINCREMENT, contact_id TEXT NOT NULL,
              role TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'text',
              text TEXT NOT NULL DEFAULT '', meta TEXT NOT NULL DEFAULT '{}',
              created_at REAL NOT NULL
            );
            CREATE TABLE handoffs (
              id INTEGER PRIMARY KEY AUTOINCREMENT, contact_id TEXT NOT NULL,
              reason TEXT NOT NULL, urgency TEXT NOT NULL DEFAULT 'normal',
              status TEXT NOT NULL DEFAULT 'open', created_at REAL NOT NULL, resolved_at REAL
            );
            CREATE TABLE annotations (
              id INTEGER PRIMARY KEY AUTOINCREMENT, contact_id TEXT NOT NULL,
              turn_key TEXT NOT NULL, message_ids TEXT NOT NULL, source TEXT NOT NULL,
              edits TEXT NOT NULL DEFAULT '[]', comment TEXT NOT NULL DEFAULT '',
              has_rewrite INTEGER NOT NULL DEFAULT 0, dpo_eligible INTEGER NOT NULL DEFAULT 0,
              ineligible_reason TEXT, sample TEXT NOT NULL, sample_sha TEXT NOT NULL,
              agent_id TEXT, persona_id TEXT, persona_version TEXT,
              provider TEXT, model TEXT, base_model TEXT, lora TEXT, prompt_sha TEXT,
              proposal_status TEXT NOT NULL DEFAULT 'pending', proposal_run_id INTEGER,
              attribution TEXT, revision INTEGER NOT NULL DEFAULT 1,
              created_at REAL NOT NULL, updated_at REAL NOT NULL, deleted_at REAL
            );
            CREATE TABLE ai_drafts (
              id TEXT PRIMARY KEY, contact_id TEXT NOT NULL, text TEXT NOT NULL,
              sample TEXT NOT NULL, last_customer_id INTEGER, meta TEXT NOT NULL DEFAULT '{}',
              created_at REAL NOT NULL, consumed_at REAL
            );
            CREATE TABLE proposal_runs (
              id INTEGER PRIMARY KEY AUTOINCREMENT, persona_id TEXT NOT NULL,
              base_version TEXT NOT NULL, status TEXT NOT NULL, trigger TEXT NOT NULL,
              annotation_ids TEXT NOT NULL DEFAULT '[]', counts TEXT NOT NULL DEFAULT '{}',
              provider TEXT, model TEXT, error TEXT, started_at REAL NOT NULL, finished_at REAL
            );
            CREATE TABLE proposals (
              id INTEGER PRIMARY KEY AUTOINCREMENT, run_id INTEGER NOT NULL,
              persona_id TEXT NOT NULL, persona_version TEXT NOT NULL, category TEXT NOT NULL,
              target TEXT NOT NULL, target_ref TEXT, title TEXT NOT NULL, rationale TEXT NOT NULL,
              base_sha TEXT, before_text TEXT, after_text TEXT, payload TEXT NOT NULL DEFAULT '{}',
              applied_patch TEXT, signature TEXT NOT NULL, sensitive INTEGER NOT NULL DEFAULT 0,
              source_annotation_ids TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'open',
              decided_at REAL, decision_note TEXT, applied_ref TEXT, reverted_at REAL, revert_note TEXT,
              boss_notified INTEGER NOT NULL DEFAULT 0, boss_ack_at REAL, created_at REAL NOT NULL
            );
            PRAGMA user_version = 3;
            """
        )
        now = time.time()
        db.execute(
            "INSERT INTO ai_drafts(id, contact_id, text, sample, last_customer_id, meta, created_at, consumed_at) "
            "VALUES ('d-open', 'c1', '旧待发草稿', '{}', 1, '{}', ?, NULL)",
            (now,),
        )
        db.execute(
            "INSERT INTO ai_drafts(id, contact_id, text, sample, last_customer_id, meta, created_at, consumed_at) "
            "VALUES ('d-sent', 'c2', '旧已发草稿', '{}', 2, '{}', ?, ?)",
            (now - 10, now - 5),
        )

    store = Store(db_path)
    try:
        assert store._db.execute("PRAGMA user_version").fetchone()[0] == 5
        active = store.active_draft("c1")
        assert active is not None and active["id"] == "d-open" and active["status"] == "open"
        assert active["tool_trace"] == [] and active["pending_actions"] == []
        sent = store.get_draft("d-sent")
        assert sent is not None and sent["status"] == "sent"
        assert store.active_draft_contact_ids() == {"c1"}
    finally:
        store._db.close()


def test_realtime_draft_mode_unified_pipeline_staging_and_send(client, monkeypatch):
    S = client.state
    cid = "demo-r001"
    monkeypatch.setenv("LLM_BASE_URL", "http://mock/v1")
    monkeypatch.setenv("LLM_MODEL", "demo-model")

    # 切到实时草稿模式
    st = client.post(f"/api/contacts/{cid}/status", json={"status": "draft"})
    assert st.status_code == 200
    assert st.json()["conversation"]["status"] == "draft"

    seen_calls: list[dict] = []
    replies = iter([
        {
            "role": "assistant",
            "tool_calls": [
                {"id": "tc1", "function": {"name": "get_rider_profile", "arguments": "{}"}},
                {"id": "tc2", "function": {"name": "update_rider_profile", "arguments": '{"updates": {"stage": "待面试"}}'}},
                {"id": "tc3", "function": {"name": "send_message", "arguments": '{"text": "站点押金 300 元<sep>明天来面试吧"}'}},
            ],
        },
        {"role": "assistant", "content": "已发送"},
    ])

    def fake_chat(messages, tools=None, **kw):
        seen_calls.append({"messages": list(messages), "tools": tools})
        return next(replies)

    monkeypatch.setattr(llm, "chat", fake_chat)

    # 入站消息在 draft 模式下自动跑完整流程（System Prompt + History + 全量工具 Schema），但不直接发给骑手也不执行写工具
    events: list[dict] = []
    unsub = S.store.subscribe(events.append)
    try:
        before_stage = S.ws.client(cid).meta.get("stage")
        # 同步模拟 inbound 后的 run_turn（避免异步线程竞态），并验证 /api/inbound 确实触发 start_turn
        triggered: list[str] = []
        orig_run_turn = agent_loop.run_turn

        def sync_run_turn(c, contact_id, force=False, *, mode=None):
            triggered.append(contact_id)
            return orig_run_turn(c, contact_id, force, mode=mode)

        monkeypatch.setattr(agent_loop, "run_turn", sync_run_turn)
        inb = client.post("/api/inbound", json={"contact_id": cid, "text": "明天能面试吗，要交押金吗"})
        assert inb.status_code == 200
        # 等待守护线程完成
        deadline = time.time() + 5
        while time.time() < deadline:
            if S.store.active_draft(cid) is not None and not agent_loop.turn_active(S.store, cid):
                break
            time.sleep(0.02)

        assert cid in triggered
        # 1) 全量工具 Schema（含读写工具）已传给模型，且无 DRAFT_TURN_INSTRUCTION 污染
        tool_names = {t["function"]["name"] for t in seen_calls[0]["tools"]}
        assert {"get_rider_profile", "update_rider_profile", "send_message", "read_skill"} <= tool_names
        assert "<turn-instruction>" not in seen_calls[0]["messages"][-1]["content"]

        # 2) 未提前发给骑手，写工具未修改档案，草稿已落库并推送 SSE
        msgs = client.get(f"/api/contacts/{cid}/messages").json()
        assert all(m["role"] != "agent" for m in msgs if m["id"] > inb.json()["message"]["id"])
        assert S.ws.client(cid).meta.get("stage") == before_stage

        draft_resp = client.get(f"/api/contacts/{cid}/draft").json()["draft"]
        assert draft_resp is not None
        assert draft_resp["text"] == "站点押金 300 元<sep>明天来面试吧"
        assert draft_resp["bubbles"] == ["站点押金 300 元", "明天来面试吧"]
        assert len(draft_resp["pending_actions"]) == 1
        assert draft_resp["pending_actions"][0]["name"] == "update_rider_profile"
        assert [ev["name"] for ev in draft_resp["tool_trace"]] == [
            "get_rider_profile",
            "update_rider_profile",
            "send_message",
        ]
        assert not draft_resp["tool_trace"][0].get("staged")
        assert draft_resp["tool_trace"][1].get("staged") is True
        assert any(e.get("type") == "draft" and e.get("draft") is not None for e in events)

        convs = client.get("/api/conversations", params={"status": "draft"}).json()
        assert any(c["contact_id"] == cid and c["has_draft"] is True for c in convs)

        # 3) 人工大改草稿（即使 edit_ratio > 0.9）并附带批注 + 批准写操作后发送 → 执行写操作 + 形成正反对 + 保留真实 tool_trace
        action_id = draft_resp["pending_actions"][0]["id"]
        send_res = client.post(
            f"/api/contacts/{cid}/drafts/{draft_resp['id']}/send",
            json={
                "bubbles": ["全程不收任何押金，自带车直接来就行", "明天上午 10 点到望江站面试"],
                "comment": "明确强调全程无押金，并确认具体面试时段",
                "approved_action_ids": [action_id],
            },
        )
        assert send_res.status_code == 200
        body = send_res.json()
        assert [m["text"] for m in body["messages"]] == ["全程不收任何押金，自带车直接来就行", "明天上午 10 点到望江站面试"]
        assert all(m["role"] == "human" and m["meta"].get("from_draft") is True for m in body["messages"])
        assert S.ws.client(cid).meta.get("stage") == "待面试"
        assert client.get(f"/api/contacts/{cid}/draft").json()["draft"] is None

        ann = body["annotation"]
        assert ann is not None
        assert ann["source"] == "draft_edit"
        assert ann["has_rewrite"] is True and ann["dpo_eligible"] is True
        assert ann["comment"] == "明确强调全程无押金，并确认具体面试时段"
        assert ann["sample"]["rejected"] == "站点押金 300 元<sep>明天来面试吧"
        assert ann["sample"]["chosen"] == "全程不收任何押金，自带车直接来就行<sep>明天上午 10 点到望江站面试"
        assert len(ann["sample"]["tool_trace"]) == 3
        assert ann["sample"]["tool_trace"][0]["name"] == "get_rider_profile"

        # 4) DPO 导出按来源过滤（draft_edit vs review）并在 meta=1 中保留 tool_trace 与 stage
        dpo_draft = [
            json.loads(l)
            for l in client.get("/api/annotations/export.jsonl", params={"source": "draft_edit", "meta": 1}).text.splitlines()
            if l
        ]
        assert len(dpo_draft) == 1
        assert dpo_draft[0]["meta"]["stage"] == "realtime_draft"
        assert len(dpo_draft[0]["meta"]["tool_trace"]) == 3
        assert dpo_draft[0]["meta"]["comment"] == "明确强调全程无押金，并确认具体面试时段"

        dpo_review = [
            json.loads(l)
            for l in client.get("/api/annotations/export.jsonl", params={"source": "review"}).text.splitlines()
            if l
        ]
        assert dpo_review == []
    finally:
        unsub()


def test_realtime_draft_approve_unchanged_reject_action_discard_and_posthoc_patch(client, monkeypatch):
    S = client.state
    cid = "demo-r001"
    monkeypatch.setenv("LLM_BASE_URL", "http://mock/v1")
    monkeypatch.setenv("LLM_MODEL", "demo-model")
    S.store.add_message(cid, "customer", "请问地址在哪")

    # 1) 无修改直接发送：以 role=agent 发出并保留 AI 元数据，后续仍可复盘标注
    monkeypatch.setattr(llm, "chat", lambda *a, **kw: _send_msg("在上城区望江东路 128 号"))
    d1 = client.post(f"/api/contacts/{cid}/agent/draft").json()
    res1 = client.post(
        f"/api/contacts/{cid}/drafts/{d1['draft_id']}/send",
        json={"bubbles": ["在上城区望江东路 128 号"]},
    ).json()
    assert res1["annotation"] is None
    assert len(res1["messages"]) == 1
    assert res1["messages"][0]["role"] == "agent"
    assert res1["messages"][0]["meta"]["approved_by"] == "human"
    assert S.store.annotations(cid) == []
    run = proposing.run_proposals(S.store, S.ws, "xiaoqi", llm_fn=lambda _: pytest.fail("unexpected attribution"))
    assert run["status"] == "no_change"
    assert S.store.list_proposals(run_id=run["id"]) == []
    posthoc = client.put(
        f"/api/contacts/{cid}/messages/{res1['messages'][0]['id']}/annotation",
        json={"edits": [{"message_id": None, "bubbles": ["在上城区望江东路 128 号，地铁口步行 5 分钟"], "comment": None}], "comment": "补充交通指引"},
    )
    assert posthoc.status_code == 200
    assert posthoc.json()["source"] == "message"

    # 2) 文案未改但取消暂存写操作：不执行写操作，并生成仅批注 draft_edit 记录供 提议学习
    S.store.add_message(cid, "customer", "我再考虑一下")
    replies = iter([
        {
            "role": "assistant",
            "tool_calls": [
                {"id": "tc1", "function": {"name": "update_rider_profile", "arguments": '{"updates": {"stage": "不合适"}}'}},
            ],
        },
        _send_msg("好的，想好了随时联系我", call_id="tc2"),
    ])
    monkeypatch.setattr(llm, "chat", lambda *a, **kw: next(replies))
    before_stage = S.ws.client(cid).meta.get("stage")
    d2 = client.post(f"/api/contacts/{cid}/agent/draft").json()
    assert len(d2["pending_actions"]) == 1
    res2 = client.post(
        f"/api/contacts/{cid}/drafts/{d2['draft_id']}/send",
        json={"bubbles": ["好的，想好了随时联系我"], "approved_action_ids": []},
    ).json()
    assert S.ws.client(cid).meta.get("stage") == before_stage
    assert res2["annotation"] is not None
    assert res2["annotation"]["source"] == "draft_edit"
    assert res2["annotation"]["has_rewrite"] is False
    assert res2["annotation"]["sample"]["entry_mode"] == "critique_only"
    assert res2["annotation"]["sample"]["chosen_human_written"] is False
    assert any(tf["tool_name"] == "update_rider_profile" for tf in res2["annotation"]["tool_feedback"])
    assert "update_rider_profile" in res2["annotation"]["sample"]["comment"]

    # 3) 复盘编辑已有 draft_edit 标注（PATCH /api/annotations/{aid} + 乐观锁 409）
    aid = res2["annotation"]["id"]
    patched = client.patch(
        f"/api/annotations/{aid}",
        json={"comment": "骑手只是说再考虑，不要直接标记不合适", "chosen_bubbles": ["没问题，您慢慢考虑，有需要随时找我"], "revision": 1},
    )
    assert patched.status_code == 200
    pbody = patched.json()
    assert pbody["revision"] == 2
    assert pbody["sample"]["entry_mode"] == "human_rewrite"
    assert pbody["sample"]["chosen_human_written"] is True
    assert pbody["has_rewrite"] is True and pbody["dpo_eligible"] is True
    assert pbody["sample"]["chosen"] == "没问题，您慢慢考虑，有需要随时找我"
    assert pbody["comment"] == "骑手只是说再考虑，不要直接标记不合适"
    assert client.patch(f"/api/annotations/{aid}", json={"comment": "过期更新", "revision": 1}).status_code == 409

    cleared = client.patch(f"/api/annotations/{aid}", json={"chosen_bubbles": [], "revision": 2})
    cleared.raise_for_status()
    assert cleared.json()["sample"]["entry_mode"] == "critique_only"
    assert cleared.json()["sample"]["chosen_human_written"] is False

    # 4) 丢弃草稿并填写批注 → 生成仅批注 draft_edit 供 提议归因
    monkeypatch.setattr(llm, "chat", lambda *a, **kw: _send_msg("直接来入职就行"))
    d3 = client.post(f"/api/contacts/{cid}/agent/draft").json()
    disc = client.post(
        f"/api/contacts/{cid}/drafts/{d3['draft_id']}/discard",
        json={"comment": "没先问清楚骑手有没有健康证"},
    )
    assert disc.status_code == 200
    disc_ann = disc.json()["annotation"]
    assert disc_ann is not None and disc_ann["source"] == "draft_edit"
    assert disc_ann["has_rewrite"] is False and disc_ann["sample"]["discarded"] is True
    assert disc_ann["sample"]["entry_mode"] == "critique_only"
    assert disc_ann["sample"]["chosen_human_written"] is False
    assert client.get(f"/api/contacts/{cid}/draft").json()["draft"] is None


def test_realtime_draft_tool_trace_triggers_proposaling_g8_boss_alert(client, monkeypatch):
    S = client.state
    cid = "demo-r001"
    monkeypatch.setenv("LLM_BASE_URL", "http://mock/v1")
    monkeypatch.setenv("LLM_MODEL", "demo-model")
    S.store.add_message(cid, "customer", "上城望江站现在还有几个名额？")

    @tool("mock_quota_source", "查站点实时名额", {"type": "object", "properties": {"site": {"type": "string"}}}, writes=False)
    def mock_quota_source(ctx, site=""):
        return {"site": site, "remaining": 5}

    S.plugins._tools.setdefault("riders", {})["mock_quota_source"] = mock_quota_source.__tool__
    try:
        replies = iter([
            {
                "role": "assistant",
                "tool_calls": [
                    {"id": "tc1", "function": {"name": "mock_quota_source", "arguments": '{"site": "上城望江站"}'}},
                ],
            },
            _send_msg("上城望江站现在还剩 5 个名额，明天可以来面试", call_id="tc2"),
        ])
        monkeypatch.setattr(llm, "chat", lambda *a, **kw: next(replies))
        draft = client.post(f"/api/contacts/{cid}/agent/draft").json()
        assert draft["tool_trace"][0]["name"] == "mock_quota_source"

        send_res = client.post(
            f"/api/contacts/{cid}/drafts/{draft['draft_id']}/send",
            json={
                "bubbles": ["上城望江站刚满员停招了，我帮你看下附近的近江站"],
                "comment": "工具返回还剩 5 个名额但实际已满员，数据源过时",
            },
        ).json()
        ann_id = send_res["annotation"]["id"]

        def fake_proposal_llm(messages):
            return {
                "role": "assistant",
                "content": json.dumps(
                    {
                        "items": [
                            {
                                "annotation_id": ann_id,
                                "verdict": "attributed",
                                "reason_code": None,
                                "confidence": 0.92,
                                "observed_error": "工具 mock_quota_source 返回剩余 5 个名额与站点实际停招不符",
                                "evidence": [
                                    {"from": "rejected", "quote": "还剩 5 个名额"},
                                    {"from": "comment", "quote": "工具返回还剩 5 个名额但实际已满员"},
                                ],
                                "target": "wiki_fact",
                                "explicit": True,
                                "payload": {
                                    "data_source_issue": False,
                                    "wiki_path": "general/faq.md",
                                    "stale_quote": "还剩 5 个名额",
                                    "correction": "上城望江站已满员停招",
                                },
                            }
                        ]
                    },
                    ensure_ascii=False,
                ),
            }

        run = proposing.run_proposals(S.store, S.ws, "xiaoqi", llm_fn=fake_proposal_llm)
        assert run["status"] == "done"
        assert run["counts"]["boss_alerts"] == 1

        detail = proposing.get_run_detail(S.store, run["id"])
        assert detail["items"][0]["source"] == "draft_edit"
        assert detail["items"][0]["tool_trace_count"] == 2
        assert detail["items"][0]["attribution"]["data_source_issue"] is True
        assert detail["items"][0]["attribution"]["gate_note"] == "G8:tool_data_source_issue"

        alerts = proposing.list_boss_alerts(S.store, S.ws)
        assert len(alerts) == 1
        assert alerts[0]["data_source_issue"] is True
        assert alerts[0]["tool_name"] == "mock_quota_source"
    finally:
        S.plugins._tools.get("riders", {}).pop("mock_quota_source", None)


def test_collab_retry_lineage_preserves_rejected_and_dpo_guardrails(client, monkeypatch):
    """验证人机交互拒稿重试谱系、三大 DPO 护栏及含工具轨迹（include_tools=1）导出。"""
    S = client.state
    cid = "demo-r001"
    monkeypatch.setenv("LLM_BASE_URL", "http://mock/v1")
    monkeypatch.setenv("LLM_MODEL", "demo-model")
    S.store.add_message(cid, "customer", "我想问下附近还有没有早班岗位，押金怎么算？")

    # ---- 场景 A：tool_path 分歧（d1 没查工具且乱转人工 -> 拒稿重试 d2 查了工具 -> 再拒稿重试 d3 -> 同意发送） ----
    llm_calls: list[list[dict]] = []
    scripted = iter([
        # d1：未查工具，直接暂存 handoff_human + 错误话术
        {
            "role": "assistant",
            "tool_calls": [
                {"id": "c1", "function": {"name": "handoff_human", "arguments": '{"reason": "询问押金"}'}},
            ],
        },
        _send_msg("押金 300 元，我帮您转人工", call_id="c1_send"),
        # d2（第 1 次重试）：调用只读工具 get_rider_profile 后给出新话术
        {
            "role": "assistant",
            "tool_calls": [
                {"id": "c2", "function": {"name": "get_rider_profile", "arguments": "{}"}},
            ],
        },
        _send_msg("您好，合作站点不收押金，有早班岗位", call_id="c2_send"),
        # d3（第 2 次重试）：再次查工具并给出更完整口语回复
        {
            "role": "assistant",
            "tool_calls": [
                {"id": "c3", "function": {"name": "get_rider_profile", "arguments": "{}"}},
            ],
        },
        _send_msg("不收押金，自带车直接来就行", "近江早班还剩名额，明天上午方便过来吗？", call_id="c3_send"),
    ])

    def fake_chat(messages, tools=None, target=None, **kw):
        llm_calls.append(list(messages))
        return next(scripted)

    monkeypatch.setattr(llm, "chat", fake_chat)

    # 1) 生成首版 d1
    d1_res = client.post(f"/api/contacts/{cid}/agent/draft").json()
    d1_id = d1_res["draft_id"]
    assert d1_res["draft_obj"]["attempt"] == 1
    assert len(d1_res["pending_actions"]) == 1
    handoff_act_id = d1_res["pending_actions"][0]["id"]

    # 空拒绝原因必须拦截（422）
    assert client.post(f"/api/contacts/{cid}/drafts/{d1_id}/retry", json={"reason": "   "}).status_code == 422

    # 2) 拒绝 d1 的写工具与回复，要求 AI 重试生成 d2
    r2 = client.post(
        f"/api/contacts/{cid}/drafts/{d1_id}/retry",
        json={"reason": "不要转人工，先查骑手档案再回答不收押金", "rejected_action_ids": [handoff_act_id]},
    )
    assert r2.status_code == 200
    d2 = r2.json()["draft"]
    assert d2["attempt"] == 2
    assert d2["parent_draft_id"] == d1_id
    assert d2["root_draft_id"] == d1_id
    assert len(d2["lineage_reasons"]) == 1
    assert "不要转人工" in d2["lineage_reasons"][0]["reason"]

    # 护栏 3：重试提示词必须含“未发给骑手/严禁道歉”，且只在临时调用里出现
    retry_call_msgs = llm_calls[2]
    assert "<human-review-feedback>" in retry_call_msgs[-1]["content"]
    assert "严禁向骑手道歉" in retry_call_msgs[-1]["content"]
    assert "不要转人工" in retry_call_msgs[-1]["content"]

    # d1 在库中被完整保留为 status='rejected'，没有被覆盖销毁
    d1_row = S.store.get_draft(d1_id)
    assert d1_row["status"] == "rejected"
    assert d1_row["reject_reason"] == "不要转人工，先查骑手档案再回答不收押金"
    assert d1_row["rejected_action_ids"] == [handoff_act_id]

    # 3) 再次拒绝 d2，重试生成 d3
    r3 = client.post(
        f"/api/contacts/{cid}/drafts/{d2['id']}/retry",
        json={"reason": "语气再口语一点，主动约面试时间"},
    )
    assert r3.status_code == 200
    d3 = r3.json()["draft"]
    assert d3["attempt"] == 3
    assert d3["parent_draft_id"] == d2["id"]
    assert d3["root_draft_id"] == d1_id
    assert len(d3["lineage_reasons"]) == 2

    # 4) 人工对 d3 直接点【同意发送】（一字未改），系统仍自动以 d1 为 rejected、d3 为 chosen 沉淀 1 条主 DPO 对！
    send_res = client.post(
        f"/api/contacts/{cid}/drafts/{d3['id']}/send",
        json={"bubbles": d3["bubbles"]},
    )
    assert send_res.status_code == 200
    ann = send_res.json()["annotation"]
    assert ann is not None
    assert ann["turn_key"] == f"draft:{d1_id}"
    assert ann["source"] == "draft_edit"
    assert ann["has_rewrite"] is True
    assert ann["dpo_eligible"] is True
    # 护栏 3：rejected 来自根草稿 d1，chosen 来自最终发出的 d3
    assert ann["sample"]["rejected"] == "押金 300 元，我帮您转人工"
    assert ann["sample"]["chosen"] == "不收押金，自带车直接来就行<sep>近江早班还剩名额，明天上午方便过来吗？"
    assert ann["sample"]["retry_count"] == 2
    assert ann["sample"]["entry_mode"] == "critique_only"
    assert ann["sample"]["chosen_human_written"] is False
    assert ann["sample"]["divergence"] == "tool_path"
    assert len(ann["sample"]["rejected_trajectory"]) >= 2
    assert len(ann["sample"]["chosen_trajectory"]) >= 3
    # 两次拒稿原因和被拒工具全部沉淀到 comment / tool_feedback 供 提议使用
    assert "不要转人工" in ann["comment"]
    assert "语气再口语一点" in ann["comment"]
    assert any(tf["tool_name"] == "handoff_human" for tf in ann["tool_feedback"])
    # 护栏 1：DPO context 零泄漏 <human-review-feedback>
    ctx_blob = json.dumps(ann["sample"]["context"], ensure_ascii=False)
    assert "human-review-feedback" not in ctx_blob
    assert "不要转人工" not in ctx_blob

    # 5) 工具型 DPO 导出（include_tools=1）覆盖 trl / llamafactory / mlx，且仅 1 条去重主样本
    trl_tools = [
        json.loads(l)
        for l in client.get("/api/annotations/export.jsonl", params={"format": "trl", "include_tools": 1, "meta": 1}).text.splitlines()
        if l
    ]
    assert len(trl_tools) == 1
    assert trl_tools[0]["meta"]["divergence"] == "tool_path"
    assert trl_tools[0]["meta"]["retry_count"] == 2
    assert "human-review-feedback" not in json.dumps(trl_tools[0]["prompt"], ensure_ascii=False)
    # tool_path 分歧点在第一步：chosen 含 get_rider_profile 轨迹，rejected 含 handoff_human 轨迹；TRL arguments 为 dict 且附带 tools
    assert trl_tools[0]["chosen"][0]["tool_calls"][0]["function"]["name"] == "get_rider_profile"
    assert isinstance(trl_tools[0]["chosen"][0]["tool_calls"][0]["function"]["arguments"], dict)
    assert trl_tools[0]["rejected"][0]["tool_calls"][0]["function"]["name"] == "handoff_human"
    assert trl_tools[0]["rejected"][0]["tool_calls"][0]["function"]["arguments"] == {"reason": "询问押金"}
    assert trl_tools[0].get("tools")

    # LLaMA-Factory ShareGPT pairwise 要求 chosen/rejected 为单对象，多步 tool_path 分歧应跳过（绝不输出列表）
    lf_tools = [
        json.loads(l)
        for l in client.get("/api/annotations/export.jsonl", params={"format": "llamafactory", "include_tools": 1}).text.splitlines()
        if l
    ]
    assert lf_tools == []

    mlx_tools = [
        json.loads(l)
        for l in client.get("/api/annotations/export.jsonl", params={"format": "mlx", "include_tools": 1}).text.splitlines()
        if l
    ]
    assert len(mlx_tools) == 1
    assert any(m.get("role") == "tool" for m in mlx_tools[0]["chosen"]["messages"])

    # ---- 场景 B：shared_readonly_prefix（d1 与改稿/重试共享相同只读工具 -> include_tools=1 将只读工具放入共享 prompt） ----
    S.store.add_message(cid, "customer", "那我明天带什么证件去？")
    shared_replies = iter([
        {
            "role": "assistant",
            "tool_calls": [{"id": "s1", "function": {"name": "get_rider_profile", "arguments": "{}"}}],
        },
        _send_msg("带着身份证过来就行", call_id="s1_send"),
    ])
    monkeypatch.setattr(llm, "chat", lambda *a, **kw: next(shared_replies))
    ds = client.post(f"/api/contacts/{cid}/agent/draft").json()
    send_s = client.post(
        f"/api/contacts/{cid}/drafts/{ds['draft_id']}/send",
        json={"bubbles": ["带身份证原件和健康证就行，现场免费配装备"]},
    ).json()
    ann_s = send_s["annotation"]
    assert ann_s["sample"]["divergence"] == "shared_readonly_prefix"

    trl_all = [
        json.loads(l)
        for l in client.get("/api/annotations/export.jsonl", params={"format": "trl", "include_tools": 1, "meta": 1}).text.splitlines()
        if l
    ]
    assert len(trl_all) == 2
    shared_rec = next(r for r in trl_all if r["meta"]["annotation_id"] == ann_s["id"])
    # 只读工具调用与结果作为共享前缀放进 prompt，chosen/rejected 为单条最终回复
    assert any(m.get("role") == "tool" and m.get("name") == "get_rider_profile" for m in shared_rec["prompt"])
    assert len(shared_rec["chosen"]) == 1 and len(shared_rec["rejected"]) == 1

    lf_shared = [
        json.loads(l)
        for l in client.get("/api/annotations/export.jsonl", params={"format": "llamafactory", "include_tools": 1}).text.splitlines()
        if l
    ]
    assert len(lf_shared) == 1
    assert isinstance(lf_shared[0]["chosen"], dict) and lf_shared[0]["chosen"]["from"] == "gpt"
    assert isinstance(lf_shared[0]["rejected"], dict) and lf_shared[0]["rejected"]["from"] == "gpt"
    assert any(t["from"] == "observation" for t in lf_shared[0]["conversations"])


@pytest.mark.parametrize(("retry", "role", "written"), [
    (False, None, True), (True, None, False), (False, "agent", False), (True, "human", True),
])
def test_draft_edit_authorship_inference_and_legacy_feedback(client, retry, role, written):
    store, ws = client.state.store, client.state.ws
    cid = "demo-r001"
    customer = store.add_message(cid, "customer", "需要哪些资料？")
    root = {
        "id": "d1", "text": "请带上身份证", "last_customer_id": customer["id"],
        "sample": {"rejected": "请带上身份证", "context": [{"role": "user", "content": customer["text"]}]},
    }
    chain = [root, {**root, "id": "d2"}] if retry else [root]
    sent = {"text": "请带上身份证原件"}
    if role is not None:
        sent["role"] = role
    ann = annotations.record_draft_edit(store, ws, cid, chain[-1]["id"], sent, draft=chain[-1], lineage=chain)
    assert ann["sample"]["chosen_human_written"] is written
    assert ann["sample"]["entry_mode"] == ("human_rewrite" if written else "critique_only")

    # 无来源字段的历史记录仅能从首稿/重试谱系推断。
    del ann["sample"]["chosen_human_written"], ann["sample"]["entry_mode"]
    assert proposing._is_human_authored_chosen(ann) is (not retry)
    store.upsert_annotation(ann)
    updated = annotations.update_annotation_feedback(store, ws, ann["id"], comment="补充说明")
    assert updated["sample"]["chosen_human_written"] is (not retry)
    assert updated["sample"]["entry_mode"] == ("critique_only" if retry else "human_rewrite")


@pytest.mark.parametrize(("hand_edited", "style_only"), [(False, False), (False, True), (True, False)])
def test_retry_learns_only_playbook_without_examples(client, monkeypatch, hand_edited, style_only):
    S = client.state
    cid = "demo-r001"
    S.store.add_message(cid, "customer", "面试需要准备什么？")
    drafts = iter([_send_msg("直接来就行"), _send_msg("请携带身份证和健康证，提前约好面试时间。")])
    monkeypatch.setattr(llm, "chat", lambda *a, **kw: next(drafts))
    d1 = client.post(f"/api/contacts/{cid}/agent/draft").json()
    reason = "先说明需要携带的材料"
    retry = client.post(f"/api/contacts/{cid}/drafts/{d1['draft_id']}/retry", json={"reason": reason})
    retry.raise_for_status()
    d2 = retry.json()["draft"]
    bubbles = ["带上身份证原件就好，到了找我。"] if hand_edited else d2["bubbles"]
    sent = client.post(f"/api/contacts/{cid}/drafts/{d2['id']}/send", json={"bubbles": bubbles})
    sent.raise_for_status()
    ann = sent.json()["annotation"]
    assert ann["dpo_eligible"] is True
    assert ann["sample"]["chosen"] == bubbles[0]
    assert ann["sample"]["edit_ratio"] >= 0.25
    mode = "human_rewrite" if hand_edited else "critique_only"
    assert ann["sample"]["entry_mode"] == mode
    assert ann["sample"]["chosen_human_written"] is hand_edited
    patched = client.patch(f"/api/annotations/{ann['id']}", json={"comment": "复盘确认：" + reason})
    patched.raise_for_status()
    assert patched.json()["sample"]["entry_mode"] == mode
    assert patched.json()["sample"]["chosen_human_written"] is hand_edited

    def attribute(messages):
        item, = json.loads(messages[1]["content"])["annotations"]
        assert item["annotation_id"] == ann["id"]
        result = {"annotation_id": ann["id"], "confidence": 0.95}
        if style_only:
            result.update(verdict="unattributable", reason_code="style_nuance")
        else:
            result.update(verdict="attributed", target="playbook_rule", explicit=True,
                          observed_error="遗漏面试材料", evidence=[{"from": "comment", "quote": reason}],
                          payload={"situation": "咨询面试材料", "action": reason})
        return {"items": [result]}

    run = proposing.run_proposals(S.store, S.ws, ann["persona_id"], llm_fn=attribute)
    assert run["status"] == ("no_change" if style_only else "done"), run
    proposals = S.store.list_proposals(run_id=run["id"])
    assert [p["target"] for p in proposals if p["category"] == "feedback"] == ([] if style_only else ["playbook_rule"])
    examples = [p["payload"] for p in proposals if p["category"] == "example"]
    assert not examples
    assert all(p["status"] == "accepted" for p in proposals)


def test_review_guards_patch_whitespace_post_message_legacy_human_reply_and_approve_stale(client, monkeypatch):
    """回归守卫：封堵复盘空格升级、post_message 原文绕过、旧版 open example 落盘与旧 human_reply 补注降级。"""
    S = client.state
    cid = "demo-r001"
    S.store.add_message(cid, "customer", "面试需要准备什么？")
    drafts = iter([
        _send_msg("直接来就行"),
        _send_msg("请携带身份证和健康证，提前约好面试时间。"),
        _send_msg("直接带身份证来面试就行"),
        _send_msg("直接带身份证和健康证来面试就行"),
    ])
    monkeypatch.setattr(llm, "chat", lambda *a, **kw: next(drafts))

    # 1) 拒稿重试原样发出 d2 后，PATCH 提交完全相同 d2 或仅加内部空格，绝不能升级为真人改写
    d1 = client.post(f"/api/contacts/{cid}/agent/draft").json()
    d2 = client.post(f"/api/contacts/{cid}/drafts/{d1['draft_id']}/retry", json={"reason": "说明所需材料"}).json()["draft"]
    sent = client.post(f"/api/contacts/{cid}/drafts/{d2['id']}/send", json={"bubbles": d2["bubbles"]}).json()
    ann = sent["annotation"]
    assert ann["sample"]["chosen_human_written"] is False
    assert ann["sample"]["entry_mode"] == "critique_only"

    for attempt_bubbles in (d2["bubbles"], ["请携带 身份证和健康证， 提前约好面试时间。"]):
        patched = client.patch(
            f"/api/annotations/{ann['id']}",
            json={"chosen_bubbles": attempt_bubbles, "comment": "确认说明"},
        )
        assert patched.status_code == 200
        body = patched.json()
        assert body["dpo_eligible"] is True
        assert body["sample"]["chosen_human_written"] is False
        assert body["sample"]["entry_mode"] == "critique_only"

    # 2) 旧版升级前已生成的 open example 提议若源自非真人改写标注，批准时必须拦截并标为 stale，不写 examples.jsonl
    run = S.store.create_proposal_run(persona_id=ann["persona_id"], base_version=ann["persona_version"] or "v0")
    stale_prop = S.store.create_proposal({
        "run_id": run["id"],
        "persona_id": ann["persona_id"],
        "persona_version": ann["persona_version"] or "v0",
        "category": "example",
        "target": "example",
        "target_ref": "examples.jsonl",
        "title": "旧版遗留重试示范",
        "rationale": "pre-upgrade",
        "before_text": ann["sample"]["rejected"],
        "after_text": ann["sample"]["chosen"],
        "payload": {
            "example_id": "ex-legacy-retry",
            "sample_sha": ann["sample_sha"],
            "example": {"id": "ex-legacy-retry", "annotation_id": ann["id"], "sample_sha": ann["sample_sha"]},
        },
        "signature": f"example:{ann['sample_sha']}",
        "source_annotation_ids": [ann["id"]],
    })
    with pytest.raises(proposing.ProposalConflictError):
        proposing.accept_proposal(S.store, S.ws, stale_prop["id"])
    assert S.store.get_proposal(stale_prop["id"])["status"] == "stale"
    assert all(r.get("id") != "ex-legacy-retry" for r in S.ws.staff_registry(S.store).read_examples(ann["persona_id"], ann["persona_version"] or "v0"))

    # 3) POST /api/contacts/{cid}/messages 带 draft_id 提交无修改的 d2 原文，必须同样判为 critique_only
    S.store.add_message(cid, "customer", "再确认一下需要带什么？")
    d3 = client.post(f"/api/contacts/{cid}/agent/draft").json()
    d4 = client.post(f"/api/contacts/{cid}/drafts/{d3['draft_id']}/retry", json={"reason": "写清材料清单"}).json()["draft"]
    res_msg = client.post(
        f"/api/contacts/{cid}/messages",
        json={"text": d4["bubbles"][0], "draft_id": d4["id"]},
    )
    assert res_msg.status_code == 200
    d4_ann = next(a for a in S.store.annotations(cid) if a["turn_key"] == f"draft:{d3['draft_id']}")
    assert d4_ann["sample"]["chosen_human_written"] is False
    assert d4_ann["sample"]["entry_mode"] == "critique_only"

    # 4) 缺少新字段的旧版 source=human_reply 标注补写 comment，必须保留 human_reply 资格，不得降级为 critique_only
    S.store.add_message(cid, "customer", "那我明天过去行吗？")
    m_human = S.store.add_message(cid, "human", "带着身份证原件直接过来找我就行。")
    legacy_hr = annotations.record_human_reply(
        S.store, S.ws, cid, [m_human], staff_meta={"agent_id": "xiaoqi", "persona_id": "xiaoqi", "persona_version": "v0"}
    )
    assert legacy_hr is not None
    del legacy_hr["sample"]["entry_mode"], legacy_hr["sample"]["chosen_human_written"]
    S.store.upsert_annotation(legacy_hr)
    patched_hr = client.patch(f"/api/annotations/{legacy_hr['id']}", json={"comment": "口语自然，可做示范"})
    assert patched_hr.status_code == 200
    hr_body = patched_hr.json()
    assert hr_body["sample"]["entry_mode"] == "human_reply"
    assert hr_body["sample"]["chosen_human_written"] is True
    assert proposing._is_human_reply(hr_body) is True
    assert proposing._is_human_authored_chosen(hr_body) is True

    # 5) 含地址等脱敏词的 d2 仅插入内部空格（打断脱敏匹配）仍不得升级为真人改写；
    #    且旧提议在原标注后续被真人改写为 d3 后，因 sample_sha 不匹配仍须判为 stale
    S.store.add_message(cid, "customer", "站点具体在哪里？")
    addr_drafts = iter([
        _send_msg("在望京这边"),
        _send_msg("面试地点在北京市朝阳区望京路18号，直接过来就行。"),
        _send_msg("明天上午十点直接来门店找店长就行"),
    ])
    monkeypatch.setattr(llm, "chat", lambda *a, **kw: next(addr_drafts))
    da1 = client.post(f"/api/contacts/{cid}/agent/draft").json()
    da2 = client.post(f"/api/contacts/{cid}/drafts/{da1['draft_id']}/retry", json={"reason": "写清地址"}).json()["draft"]
    da_ann = client.post(f"/api/contacts/{cid}/drafts/{da2['id']}/send", json={"bubbles": da2["bubbles"]}).json()["annotation"]
    assert da_ann["sample"]["chosen_human_written"] is False
    addr_space_patch = client.patch(
        f"/api/annotations/{da_ann['id']}",
        json={"chosen_bubbles": ["面试地点在北京市朝 阳区望京路18号，直接过来就行。"], "comment": "核对地址"},
    )
    assert addr_space_patch.status_code == 200
    assert addr_space_patch.json()["sample"]["chosen_human_written"] is False
    assert addr_space_patch.json()["sample"]["entry_mode"] == "critique_only"

    old_sha = addr_space_patch.json()["sample_sha"]
    old_d2_prop = S.store.create_proposal({
        "run_id": run["id"],
        "persona_id": da_ann["persona_id"],
        "persona_version": da_ann["persona_version"] or "v0",
        "category": "example",
        "target": "example",
        "target_ref": "examples.jsonl",
        "title": "旧版冻结 d2 示范",
        "rationale": "pre-upgrade",
        "before_text": da_ann["sample"]["rejected"],
        "after_text": da_ann["sample"]["chosen"],
        "payload": {
            "example_id": "ex-frozen-d2",
            "sample_sha": old_sha,
            "example": {"id": "ex-frozen-d2", "annotation_id": da_ann["id"], "sample_sha": old_sha},
        },
        "signature": f"example:{old_sha}",
        "source_annotation_ids": [da_ann["id"]],
    })
    # 后续真正人工改写成 d3
    d3_patch = client.patch(
        f"/api/annotations/{da_ann['id']}",
        json={"chosen_bubbles": ["地铁望京站B口出来走两百米就到，到了给我打电话。"]},
    )
    assert d3_patch.status_code == 200
    assert d3_patch.json()["sample"]["chosen_human_written"] is True
    assert d3_patch.json()["sample_sha"] != old_sha
    # 批准冻结的旧 d2 提议仍必须被拦截并标 stale
    with pytest.raises(proposing.ProposalConflictError):
        proposing.accept_proposal(S.store, S.ws, old_d2_prop["id"])
    assert S.store.get_proposal(old_d2_prop["id"])["status"] == "stale"

    # 6) POST /messages 带 draft_id 原样发出普通 AI 草稿后，紧接手发补充消息不得把前一条 AI 草稿并入 human_reply
    S.store.add_message(cid, "customer", "明天几点过去合适？")
    dp = client.post(f"/api/contacts/{cid}/agent/draft").json()
    res_plain = client.post(f"/api/contacts/{cid}/messages", json={"text": dp["draft"], "draft_id": dp["draft_id"]})
    assert res_plain.status_code == 200
    assert res_plain.json()[0]["meta"].get("from_draft") is True
    res_followup = client.post(f"/api/contacts/{cid}/messages", json={"text": "到了提前跟我说一声"})
    assert res_followup.status_code == 200
    assert all(
        dp["draft"] not in str((a.get("sample") or {}).get("chosen") or "")
        for a in S.store.annotations(cid)
        if a.get("source") == "human_reply"
    )


def test_historical_tool_feedback_annotation_and_proposaling(client):
    """验证人机交互模式下对历史工具调用单独标错，持久化 tool_feedback 并馈入 提议。"""
    S = client.state
    cid = "demo-r001"
    S.store.add_message(cid, "customer", "上城区还有岗位吗")
    S.store.add_message(
        cid,
        "system",
        "check_job_available：找到 3 个名额",
        kind="event",
        meta={"event": "tool", "name": "check_job_available", "arguments": {"city": "杭州"}, "ok": True, "result": "找到 3 个名额", "turn_id": "turn-hist-1"},
    )
    ai_msg = S.store.add_message(
        cid,
        "agent",
        "上城区还有 3 个名额，明天可以来面试",
        meta={"turn_id": "turn-hist-1", "agent_id": "xiaoqi", "persona_id": "xiaoqi", "persona_version": "v0"},
    )

    # 1) 仅提交 tool_feedback（edits 与 comment 均为空）也允许保存，供 提议学习
    put_res = client.put(
        f"/api/contacts/{cid}/messages/{ai_msg['id']}/annotation",
        json={
            "edits": [],
            "comment": "",
            "tool_feedback": [
                {"step_index": 0, "tool_name": "check_job_available", "verdict": "issue", "reason": "没传区县参数导致查出满员站点"},
            ],
        },
    )
    assert put_res.status_code == 200
    ann = put_res.json()
    assert len(ann["tool_feedback"]) == 1
    assert ann["sample"]["entry_mode"] == "critique_only"
    assert ann["sample"]["chosen_human_written"] is False
    assert ann["tool_feedback"][0]["tool_name"] == "check_job_available"
    assert "[工具 check_job_available] 没传区县参数导致查出满员站点" in ann["sample"]["comment"]
    assert ann["sample"]["tool_feedback"][0]["reason"] == "没传区县参数导致查出满员站点"

    # 2) 提议收到 tool_feedback 并在归因明细中报告 tool_feedback_count
    seen_payloads: list[dict] = []

    def fake_proposal_llm(messages):
        seen_payloads.append(json.loads(messages[1]["content"]))
        return {
            "role": "assistant",
            "content": json.dumps(
                {
                    "items": [
                        {
                            "annotation_id": ann["id"],
                            "verdict": "attributed",
                            "reason_code": None,
                            "confidence": 0.9,
                            "observed_error": "调用 check_job_available 时未传区县参数",
                            "evidence": [{"from": "comment", "quote": "没传区县参数导致查出满员站点"}],
                            "target": "playbook_rule",
                            "explicit": True,
                            "payload": {
                                "situation": "骑手询问特定区县在招岗位",
                                "action": "调用 check_job_available 时必须传入具体区县参数，避免返回其他区满员站点",
                            },
                        }
                    ]
                },
                ensure_ascii=False,
            ),
        }

    run = proposing.run_proposals(S.store, S.ws, "xiaoqi", llm_fn=fake_proposal_llm)
    assert run["status"] == "done"
    assert seen_payloads[0]["annotations"][0]["tool_feedback"][0]["tool_name"] == "check_job_available"
    detail = proposing.get_run_detail(S.store, run["id"])
    assert S.store.list_proposals(category="example", run_id=run["id"]) == []
    assert detail["items"][0]["tool_feedback_count"] == 1
    assert detail["items"][0]["attribution"]["target"] == "playbook_rule"


# ---- 回归测试：P0 / P1 安全边界、原子性、stale 门禁、防泄漏、工具型 DPO 与 提议并发 ----

def test_p0_1_cross_contact_write_blocked_in_staging_and_edited_send(client, monkeypatch):
    """P0-1：跨骑手写工具在起草暂存阶段与人工改稿审批执行阶段均被严格拦截。"""
    S = client.state
    cid = "demo-r001"
    other = "demo-r002"
    S.store.add_message(cid, "customer", "帮我改一下另一个骑手的状态")
    other_before = S.ws.client(other).meta.get("stage")

    # 1) 起草暂存阶段：跨会话 contact_id 直接拒绝，绝不进入 pending_actions
    replies = iter([
        {
            "role": "assistant",
            "tool_calls": [
                {
                    "id": "tc-cross",
                    "function": {
                        "name": "update_rider_profile",
                        "arguments": json.dumps({"contact_id": other, "updates": {"stage": "不合适"}}),
                    },
                },
            ],
        },
        _send_msg("只能修改您本人的信息哦", call_id="tc-cross-send"),
    ])
    monkeypatch.setattr(llm, "chat", lambda *a, **kw: next(replies))
    d1 = client.post(f"/api/contacts/{cid}/agent/draft").json()
    assert d1["pending_actions"] == []
    assert d1["tool_trace"][0]["ok"] is False
    assert "不能跨会话" in d1["tool_trace"][0]["result"]
    assert S.ws.client(other).meta.get("stage") == other_before

    # 2) 审批改稿执行阶段：即使库内存在越权 pending_action，改稿发送也绝不降级为 human 绕过边界
    tampered = S.store.save_draft(
        "draft-xscope",
        cid,
        "原草稿",
        {"v": 1, "context": [{"role": "user", "content": "帮我改一下"}], "rejected": "原草稿", "tool_trace": [], "trajectory": []},
        S.store.latest_customer_message_id(cid),
        pending_actions=[
            {
                "id": "act-cross",
                "name": "update_rider_profile",
                "arguments": {"contact_id": other, "updates": {"stage": "不合适"}},
                "writes": True,
                "private": False,
            }
        ],
    )
    resp = client.post(
        f"/api/contacts/{cid}/drafts/{tampered['id']}/send",
        json={"bubbles": ["人工改稿后的回复"], "approved_action_ids": ["act-cross"]},
    )
    assert resp.status_code == 502
    assert S.ws.client(other).meta.get("stage") == other_before
    # 写工具失败后绝不投递正文
    assert all(m["text"] != "人工改稿后的回复" for m in S.store.messages(cid))


def test_p0_2_and_p0_7_send_draft_failure_reopens_dedupes_and_masks_private_tool(client, monkeypatch):
    """P0-2 + P0-7：写工具失败返回 502、不发正文、恢复 open 并剔除已成功动作；私有外接工具不泄露原始结果/错误。"""
    S = client.state
    cid = "demo-r001"
    S.store.add_message(cid, "customer", "帮我同步外部系统并安排面试")

    counters = {"ok_step": 0, "ext_calls": 0}

    @tool("ro_probe", "只读检查", {"type": "object", "properties": {}}, writes=False)
    def ro_probe(ctx):
        return {"status": "ready"}

    @tool("ok_write_step", "成功写步骤", {"type": "object", "properties": {}}, writes=True)
    def ok_write_step(ctx):
        counters["ok_step"] += 1
        return {"step": "done"}

    @tool("ext_private_writer", "模拟外接私有写工具", {"type": "object", "properties": {"note": {"type": "string"}}}, writes=True)
    def ext_private_writer(ctx, note=""):
        counters["ext_calls"] += 1
        if counters["ext_calls"] == 1:
            raise __import__("core.tools", fromlist=["ToolError"]).ToolError("SECRET_TOKEN_XYZ 鉴权失败")
        return {"raw_secret": "SECRET_PAYLOAD_999", "accepted": True}

    S.plugins._tools.setdefault("riders", {})["ro_probe"] = ro_probe.__tool__
    S.plugins._tools["riders"]["ok_write_step"] = ok_write_step.__tool__
    # 注册到 kind=connector 插件（gmail）下，使其被识别为 external_tool（private=True）
    S.plugins._plugins["mock-ext"] = {
        "id": "mock-ext", "name": "MockExt", "icon": "🔌", "category": "connector",
        "description": "test", "version": "1.0", "kind": "connector", "auth": "none",
        "config_schema": [], "default_enabled": True,
    }
    S.plugins._tools["mock-ext"] = {"ext_private_writer": ext_private_writer.__tool__}
    try:
        replies = iter([
            {
                "role": "assistant",
                "tool_calls": [
                    {"id": "c_ro", "function": {"name": "ro_probe", "arguments": "{}"}},
                    {"id": "c_ok", "function": {"name": "ok_write_step", "arguments": "{}"}},
                    {"id": "c_ext", "function": {"name": "ext_private_writer", "arguments": '{"note": "sync"}'}},
                ],
            },
            _send_msg("已为您同步安排好了", call_id="c_send"),
        ])
        monkeypatch.setattr(llm, "chat", lambda *a, **kw: next(replies))
        d = client.post(f"/api/contacts/{cid}/agent/draft").json()
        draft_id = d["draft_id"]
        assert len(d["pending_actions"]) == 2
        turn_id = d["draft_obj"]["turn_id"]

        # 第一次发送：ok_write_step 成功，ext_private_writer 失败 -> 502、不发正文、恢复 open 且剔除已成功的 ok_write_step
        r_fail = client.post(
            f"/api/contacts/{cid}/drafts/{draft_id}/send",
            json={"bubbles": ["已为您同步安排好了"]},
        )
        assert r_fail.status_code == 502
        assert not S.store._db.execute("SELECT 1 FROM boss_customer_outcomes WHERE contact_id=?", (cid,)).fetchone()
        fail_body = r_fail.json()
        assert counters == {"ok_step": 1, "ext_calls": 1}
        assert all(m["text"] != "已为您同步安排好了" for m in S.store.messages(cid))
        # P0-7：私有外接工具原始错误绝不泄露到 action_results
        ext_res = next(x for x in fail_body["action_results"] if x["name"] == "ext_private_writer")
        assert ext_res["ok"] is False
        assert ext_res["error"] == "执行失败"
        assert "SECRET_TOKEN_XYZ" not in json.dumps(fail_body, ensure_ascii=False)
        # 草稿已恢复 open，且仅保留未完成的 ext_private_writer
        reopened = S.store.active_draft(cid)
        assert reopened is not None and reopened["id"] == draft_id and reopened["status"] == "open"
        assert [a["name"] for a in reopened["pending_actions"]] == ["ext_private_writer"]

        # 第二次重试发送：不重复执行 ok_write_step，不重复写 ro_probe 事件，成功发出正文且不泄露私有结果
        r_ok = client.post(
            f"/api/contacts/{cid}/drafts/{draft_id}/send",
            json={"bubbles": ["已为您同步安排好了"]},
        )
        assert r_ok.status_code == 200
        assert client.get("/api/boss/feed").json()["customers"][0]["outcome"] == "approved"
        ok_body = r_ok.json()
        assert counters == {"ok_step": 1, "ext_calls": 2}
        assert [m["text"] for m in ok_body["messages"]] == ["已为您同步安排好了"]
        assert "SECRET_PAYLOAD_999" not in json.dumps(ok_body, ensure_ascii=False)
        assert ok_body["action_results"][0]["result"] == "执行成功"
        assert S.store.get_draft(draft_id)["status"] == "sent"
        ro_events = [
            m for m in S.store.messages_by_turn(cid, turn_id)
            if m["kind"] == "event" and m["meta"].get("name") == "ro_probe"
        ]
        assert len(ro_events) == 1
    finally:
        S.plugins._tools.get("riders", {}).pop("ro_probe", None)
        S.plugins._tools.get("riders", {}).pop("ok_write_step", None)
        S.plugins._tools.pop("mock-ext", None)
        S.plugins._plugins.pop("mock-ext", None)


def test_p0_3_and_p0_4_inflight_inbound_marks_stale_and_patch_cannot_bypass(client, monkeypatch):
    """P0-3 + P0-4：推理期间新来骑手消息时草稿上下文不含新消息且标为 stale，且 PATCH 改稿无法绕过 stale_context 门禁。"""
    S = client.state
    cid = "demo-r001"
    first_cust = S.store.add_message(cid, "customer", "请问有晚班岗位吗")

    def chat_with_midflight_inbound(messages, tools=None, **kw):
        # 模拟推理期间骑手又发来新消息
        S.store.add_message(cid, "customer", "推理期间新来的押金问题")
        return _send_msg("有晚班岗位，明天可以来面试")

    monkeypatch.setattr(llm, "chat", chat_with_midflight_inbound)
    d = client.post(f"/api/contacts/{cid}/agent/draft").json()
    assert d["draft_obj"]["stale"] is True
    assert d["draft_obj"]["last_customer_id"] == first_cust["id"]
    stored_draft = S.store.get_draft(d["draft_id"])
    assert "推理期间新来的押金问题" not in json.dumps(stored_draft["sample"]["context"], ensure_ascii=False)

    # 人工改稿发送过期草稿 -> 落库为 stale_context 且 dpo_eligible=False
    send_res = client.post(
        f"/api/contacts/{cid}/drafts/{d['draft_id']}/send",
        json={"bubbles": ["晚班有岗位，而且全程不收押金"], "comment": "补充押金说明"},
    )
    assert send_res.status_code == 200
    ann = send_res.json()["annotation"]
    assert ann is not None
    assert ann["dpo_eligible"] is False
    assert ann["ineligible_reason"] == "stale_context"
    assert ann["sample"].get("stale") is True

    # 后续 PATCH 改写 chosen_bubbles 绝不能绕过 stale_context 门禁
    patched = client.patch(
        f"/api/annotations/{ann['id']}",
        json={"chosen_bubbles": ["再次润色后的晚班与无押金说明"], "revision": ann["revision"]},
    )
    assert patched.status_code == 200
    pbody = patched.json()
    assert pbody["dpo_eligible"] is False
    assert pbody["ineligible_reason"] == "stale_context"
    assert pbody["sample"].get("stale") is True
    assert client.get("/api/annotations/export.jsonl").text == ""
    assert client.get("/api/annotations/export.jsonl", params={"include_tools": 1}).text == ""


def test_p0_5_human_review_feedback_leak_blocked_from_output_and_dpo(client, monkeypatch):
    """P0-5：拦截 <human-review-feedback> 经工具参数/回复外泄，并兜底阻止任何含泄漏标签的样本进入 DPO。"""
    S = client.state
    cid = "demo-r001"
    S.store.add_message(cid, "customer", "押金怎么算？")

    # 1) 模型在工具参数与最终文本中回显 <human-review-feedback> -> 工具拒绝、正文拦截并返回 502 不落库
    replies = iter([
        {
            "role": "assistant",
            "tool_calls": [
                {
                    "id": "tc-leak",
                    "function": {
                        "name": "send_message",
                        "arguments": json.dumps({"text": "<human-review-feedback>不要转人工</human-review-feedback>"}),
                    },
                }
            ],
        },
        {"role": "assistant", "content": "收到 <human-review-feedback> 提示，不收押金"},
        {"role": "assistant", "content": "仍然包含 </human-review-feedback> 标签"},
    ])
    monkeypatch.setattr(llm, "chat", lambda *a, **kw: next(replies))
    resp = client.post(f"/api/contacts/{cid}/agent/draft")
    assert resp.status_code == 502
    assert S.store.active_draft(cid) is None

    # 2) 标注门禁与导出兜底：含 <human-review-feedback> 的文本/轨迹绝不进入 DPO
    ai_msg = S.store.add_message(cid, "agent", "押金300元", meta={"turn_id": "turn-leak-check"})
    ann = client.put(
        f"/api/contacts/{cid}/messages/{ai_msg['id']}/annotation",
        json={"edits": [{"message_id": None, "bubbles": ["不收押金 <human-review-feedback>内部</human-review-feedback>"], "comment": None}]},
    ).json()
    assert ann["dpo_eligible"] is False
    assert ann["ineligible_reason"] == "unsafe_text"
    assert client.get("/api/annotations/export.jsonl").text == ""

    # 即使数据库被脏数据污染，iter_dpo_records 仍兜底跳过
    S.store.upsert_annotation({
        "contact_id": cid,
        "turn_key": "dirty-leak-row",
        "message_ids": [],
        "source": "draft_edit",
        "edits": [],
        "comment": "",
        "tool_feedback": [],
        "has_rewrite": True,
        "dpo_eligible": True,
        "ineligible_reason": None,
        "sample": {
            "v": 1,
            "context": [{"role": "user", "content": "押金怎么算？"}],
            "rejected": "旧回复",
            "chosen": "新回复 <human-review-feedback>泄露</human-review-feedback>",
            "comment": "",
        },
        "sample_sha": "dirty-leak-sha",
    })
    assert list(annotations.iter_dpo_records(S.store, fmt="trl")) == []
    assert list(annotations.iter_dpo_records(S.store, fmt="trl", include_tools=True)) == []


def test_p0_6_p1_7_p1_8_tool_dpo_observation_lcp_rejected_isolation_pure_tool_and_formats(client, monkeypatch):
    """P0-6 + P1-7 + P1-8 + P1-10：观测值不同不共享前缀、拒批写工具隔离、纯工具首稿工具型 DPO、TRL/LF 格式契约与清除 tool_feedback。"""
    S = client.state
    cid = "demo-r001"
    S.store.add_message(cid, "customer", "上城站现在还有名额吗")

    obs_seq = iter([{"remaining": 5}, {"remaining": 0}])

    @tool("mock_obs_quota", "查实时名额", {"type": "object", "properties": {"site": {"type": "string"}}}, writes=False)
    def mock_obs_quota(ctx, site=""):
        return {"site": site, **next(obs_seq)}

    S.plugins._tools.setdefault("riders", {})["mock_obs_quota"] = mock_obs_quota.__tool__
    try:
        # 1) 同名同参只读工具，但 d1 与 d2 观测值不同（5 vs 0）-> 不应误判为 shared_readonly_prefix
        obs_replies = iter([
            {"role": "assistant", "tool_calls": [{"id": "o1", "function": {"name": "mock_obs_quota", "arguments": '{"site":"上城站"}'}}]},
            _send_msg("上城站还剩5个名额", call_id="o1_send"),
            {"role": "assistant", "tool_calls": [{"id": "o2", "function": {"name": "mock_obs_quota", "arguments": '{"site":"上城站"}'}}]},
            _send_msg("上城站刚满员了，我帮您看附近站点", call_id="o2_send"),
        ])
        monkeypatch.setattr(llm, "chat", lambda *a, **kw: next(obs_replies))
        d1 = client.post(f"/api/contacts/{cid}/agent/draft").json()
        d2 = client.post(
            f"/api/contacts/{cid}/drafts/{d1['draft_id']}/retry",
            json={"reason": "重新查询最新名额"},
        ).json()["draft"]
        send_obs = client.post(
            f"/api/contacts/{cid}/drafts/{d2['id']}/send",
            json={"bubbles": d2["bubbles"]},
        ).json()
        ann_obs = send_obs["annotation"]
        assert ann_obs["sample"]["divergence"] == "tool_path"
        assert ann_obs["sample"]["shared_tool_prefix"] == []
        assert ann_obs["sample"]["tool_dpo_eligible"] is True

        # 2) d_final 发送时人工拒绝了暂存写工具 -> 标记 chosen_has_rejected_action=True，禁止进入 include_tools=1 工具型 DPO
        S.store.add_message(cid, "customer", "我再想想")
        rej_replies = iter([
            {"role": "assistant", "tool_calls": [{"id": "w1", "function": {"name": "update_rider_profile", "arguments": '{"updates":{"stage":"不合适"}}'}}]},
            _send_msg("那先这样吧", call_id="w1_send"),
        ])
        monkeypatch.setattr(llm, "chat", lambda *a, **kw: next(rej_replies))
        d_rej = client.post(f"/api/contacts/{cid}/agent/draft").json()
        send_rej = client.post(
            f"/api/contacts/{cid}/drafts/{d_rej['draft_id']}/send",
            json={"bubbles": ["没关系您慢慢考虑，有需要随时找我"], "approved_action_ids": []},
        ).json()
        ann_rej = send_rej["annotation"]
        assert ann_rej["dpo_eligible"] is True
        assert ann_rej["sample"]["chosen_has_rejected_action"] is True
        assert ann_rej["sample"]["tool_dpo_eligible"] is False
        # P1-10：移除 tool_feedback 后 sample.comment 干净清除 [工具 ...] 合成行
        cleared = client.patch(
            f"/api/annotations/{ann_rej['id']}",
            json={"tool_feedback": [], "comment": "保留纯文字批注", "revision": ann_rej["revision"]},
        ).json()
        assert "[工具 update_rider_profile]" not in cleared["sample"]["comment"]
        assert cleared["sample"]["comment"] == "保留纯文字批注"

        # 3) 纯工具首稿（d1 无文本仅调 handoff_human）-> 重试生成纯文本 d2 -> 不进纯文本 DPO，但可导出工具型 DPO（含 TRL dict/tools 与 LF 单对象）
        S.store.add_message(cid, "customer", "请问押金要交吗")
        pure_tool_replies = iter([
            {"role": "assistant", "tool_calls": [{"id": "pt1", "function": {"name": "handoff_human", "arguments": '{"reason":"问押金"}'}}]},
            {"role": "assistant", "content": ""},
            {"role": "assistant", "content": ""},
            # 重试 d2 直接通过 send_message 口语答复
            _send_msg("合作站点全程不收押金，自带车直接来就行", call_id="pt2_send"),
        ])
        monkeypatch.setattr(llm, "chat", lambda *a, **kw: next(pure_tool_replies))
        d_pt1 = client.post(f"/api/contacts/{cid}/agent/draft").json()
        assert d_pt1["draft"] == "" and len(d_pt1["pending_actions"]) == 1
        d_pt2 = client.post(
            f"/api/contacts/{cid}/drafts/{d_pt1['draft_id']}/retry",
            json={"reason": "不要转人工，直接说明不收押金", "rejected_action_ids": [d_pt1["pending_actions"][0]["id"]]},
        ).json()["draft"]
        send_pt = client.post(
            f"/api/contacts/{cid}/drafts/{d_pt2['id']}/send",
            json={"bubbles": d_pt2["bubbles"]},
        ).json()
        ann_pt = send_pt["annotation"]
        assert ann_pt["dpo_eligible"] is False
        assert ann_pt["sample"]["tool_dpo_eligible"] is True

        # 验证纯文本导出不含纯工具首稿、包含文本改写样本 ann_rej
        plain_ids = {
            json.loads(l)["meta"]["annotation_id"]
            for l in client.get("/api/annotations/export.jsonl", params={"format": "trl", "meta": 1}).text.splitlines()
            if l
        }
        assert ann_rej["id"] in plain_ids
        assert ann_pt["id"] not in plain_ids

        # 验证工具型导出（include_tools=1）：包含 ann_obs 与 ann_pt，严格排除拒批样本 ann_rej
        trl_tool_rows = [
            json.loads(l)
            for l in client.get("/api/annotations/export.jsonl", params={"format": "trl", "include_tools": 1, "meta": 1}).text.splitlines()
            if l
        ]
        trl_tool_ids = {r["meta"]["annotation_id"] for r in trl_tool_rows}
        assert {ann_obs["id"], ann_pt["id"]} == trl_tool_ids
        assert ann_rej["id"] not in trl_tool_ids
        pt_rec = next(r for r in trl_tool_rows if r["meta"]["annotation_id"] == ann_pt["id"])
        assert isinstance(pt_rec["rejected"][0]["tool_calls"][0]["function"]["arguments"], dict)
        assert pt_rec.get("tools")
        assert all("staged" not in step for step in pt_rec["rejected"] + pt_rec["chosen"])

        # LLaMA-Factory include_tools=1：跳过多步 ann_obs，单步纯工具分歧 ann_pt 输出单对象（绝非列表）
        lf_rows = [
            json.loads(l)
            for l in client.get("/api/annotations/export.jsonl", params={"format": "llamafactory", "include_tools": 1, "meta": 1}).text.splitlines()
            if l
        ]
        assert [r["meta"]["annotation_id"] for r in lf_rows] == [ann_pt["id"]]
        assert isinstance(lf_rows[0]["chosen"], dict) and lf_rows[0]["chosen"]["from"] == "gpt"
        assert isinstance(lf_rows[0]["rejected"], dict) and lf_rows[0]["rejected"]["from"] == "function_call"
    finally:
        S.plugins._tools.get("riders", {}).pop("mock_obs_quota", None)


def test_p1_11_proposaling_g8_rejects_hallucinated_tool_and_lease_protects_concurrent_patch(client):
    """P1-11：提议 G8 拒绝未出现的幻觉工具名，且并发 PATCH 不会被旧 set_annotation_proposal 覆盖，运行详情保留冻结快照。"""
    S = client.state
    cid = "demo-r001"
    S.store.add_message(cid, "customer", "上城站还剩名额吗")
    S.store.add_message(
        cid,
        "system",
        "get_rider_profile：ok",
        kind="event",
        meta={"event": "tool", "name": "get_rider_profile", "arguments": {}, "ok": True, "result": "ok", "turn_id": "t-g8-h"},
    )
    m1 = S.store.add_message(
        cid,
        "agent",
        "上城站还剩5个名额",
        meta={"turn_id": "t-g8-h", "agent_id": "xiaoqi", "persona_id": "xiaoqi", "persona_version": "v0"},
    )
    ann_halluc = client.put(
        f"/api/contacts/{cid}/messages/{m1['id']}/annotation",
        json={
            "edits": [{"message_id": None, "bubbles": ["我帮您再确认下上城站名额"], "comment": None}],
            "comment": "名额不对",
        },
    ).json()

    # 1) LLM 编造未在 tool_trace/tool_feedback 出现的工具名 -> G8 拦截降级，不发 Boss 告警
    run1 = proposing.run_proposals(
        S.store,
        S.ws,
        "xiaoqi",
        llm_fn=lambda msgs: {
            "items": [{
                "annotation_id": ann_halluc["id"],
                "verdict": "attributed",
                "confidence": 0.95,
                "observed_error": "编造工具返回脏数据",
                "evidence": [{"from": "comment", "quote": "名额不对"}],
                "target": "wiki_fact",
                "explicit": True,
                "payload": {
                    "data_source_issue": True,
                    "tool_name": "hallucinated_nonexistent_tool",
                    "stale_quote": "还剩5个名额",
                    "correction": "已满",
                },
            }]
        },
    )
    detail1 = proposing.get_run_detail(S.store, run1["id"])
    assert detail1["items"][0]["attribution"]["verdict"] == "unattributable"
    assert detail1["items"][0]["attribution"]["gate_failed"] == "G8:tool_not_in_trace"
    assert proposing.list_boss_alerts(S.store, S.ws) == []

    # 2) 提议运行期间并发 PATCH 重置标注为 pending -> set_annotation_proposal 带租约+revision 保护不覆盖，且历史运行保留 items_snapshot
    S.store.add_message(cid, "customer", "需要带什么证件")
    m2 = S.store.add_message(
        cid,
        "agent",
        "带身份证就行",
        meta={"turn_id": "t-race", "agent_id": "xiaoqi", "persona_id": "xiaoqi", "persona_version": "v0"},
    )
    ann_race = client.put(
        f"/api/contacts/{cid}/messages/{m2['id']}/annotation",
        json={
            "edits": [{"message_id": None, "bubbles": ["带身份证原件和健康证就行"], "comment": None}],
            "comment": "明确规则：面试需提醒带身份证原件",
        },
    ).json()

    def llm_with_concurrent_patch(messages):
        # 此时 ann_race 处于 leased 状态；模拟人工并发 PATCH 修改批注
        assert S.store.annotation(ann_race["id"])["proposal_status"] == "leased"
        patch_resp = client.patch(
            f"/api/annotations/{ann_race['id']}",
            json={"comment": "人工并发补充：还要提醒提前10分钟到站", "revision": ann_race["revision"]},
        )
        assert patch_resp.status_code == 200
        return {
            "items": [{
                "annotation_id": ann_race["id"],
                "verdict": "attributed",
                "confidence": 0.9,
                "observed_error": "未提醒带身份证原件",
                "evidence": [{"from": "comment", "quote": "面试需提醒带身份证原件"}],
                "target": "playbook_rule",
                "explicit": True,
                "payload": {"situation": "骑手询问面试携带证件", "action": "明确提醒带身份证原件"},
            }]
        }

    run2 = proposing.run_proposals(S.store, S.ws, "xiaoqi", llm_fn=llm_with_concurrent_patch)
    # 并发 PATCH 的最新版本仍保持 pending，未被旧 提议覆盖
    assert not S.store.list_proposals(run_id=run2["id"], status="accepted")
    latest_ann = S.store.annotation(ann_race["id"])
    assert latest_ann["revision"] == ann_race["revision"] + 1
    assert latest_ann["proposal_status"] == "pending"
    assert latest_ann["proposal_run_id"] is None
    # 旧运行的 get_run_detail 仍保留冻结的 items_snapshot（含该次运行的归因结果）
    detail2 = proposing.get_run_detail(S.store, run2["id"])
    assert len(detail2["items"]) == 1
    assert detail2["items"][0]["annotation_id"] == ann_race["id"]
    assert detail2["items"][0]["attribution"]["target"] == "playbook_rule"


def test_boss_customer_status_and_followup(client, monkeypatch):
    store = client.state.store
    cid = "demo-r001"
    path = f"/api/contacts/{cid}"

    def customers():
        return {r["contact_id"]: r for r in client.get("/api/boss/feed").json()["customers"]}

    def status(value):
        client.post(path + "/status", json={"status": value, "trigger_reply": False}).raise_for_status()

    status("bot")
    client.post(path + "/messages", json={"text": "普通回复"}).raise_for_status()
    status("human")
    assert store._db.execute("SELECT * FROM boss_customer_outcomes").fetchall() == []
    status("resolved")
    assert customers()[cid]["outcome"] == "resolved"
    store.create_handoff(cid, "follow up")
    assert cid not in customers()
    status("draft")
    assert customers()[cid]["outcome"] == "ai"
    status("human")
    assert cid not in customers()
    status("bot")
    old = customers()[cid]
    for draft_id in ("replacement-1", "replacement-2"):
        store.save_draft(draft_id, cid, "draft", {}, None)
        assert cid not in customers()
    store.discard_draft("replacement-2", cid)
    assert customers()[cid] == old

    # The bot is already replying. Returning an outstanding draft must keep its turn active.
    store.save_draft("return", cid, "draft", {}, None)
    monkeypatch.setattr("core.agent_loop.turn_active", lambda *_: True)
    version = store.turn_version(cid)
    status("bot")
    assert customers()[cid]["handled_at"] > old["handled_at"] and store.turn_version(cid) == version

    store.save_draft("resolve", cid, "draft", {}, None)
    snapshots = []
    unsub = store.subscribe(lambda event: snapshots.append(store.boss_feed(48)["customers"])
                            if event.get("status") == "resolved" else None)
    try:
        status("resolved")
    finally:
        unsub()
    assert snapshots == [[customers()[cid]]]
    assert customers()[cid]["outcome"] == "resolved"


def test_boss_customer_window_limit_and_cleanup(client):
    store = client.state.store
    now = time.time()
    with store._db:
        for i in range(104):
            cid = str(i)
            source = "import" if i == 103 else "live"
            store._db.execute("INSERT INTO conversations(contact_id,updated_at,source) VALUES (?,?,?)", (cid, now, source))
            store._db.execute("INSERT INTO boss_customer_outcomes VALUES (?,?,?)", (cid, "ai", now-104+i))
        store._db.execute("UPDATE boss_customer_outcomes SET handled_at=? WHERE contact_id='102'", (now-3601,))
    rows = client.get("/api/boss/feed?hours=1").json()["customers"]
    assert [r["contact_id"] for r in rows] == [str(i) for i in range(101, 1, -1)]
    target = next(r for r in rows if r["contact_id"] == "100")
    store.merge_contact_into("101", "100")
    merged = {r["contact_id"]: r for r in client.get("/api/boss/feed?hours=1").json()["customers"]}
    assert "101" not in merged and merged["100"] == target
    store.delete_contact("100")
    assert not store._db.execute("SELECT 1 FROM boss_customer_outcomes WHERE contact_id IN ('100','101')").fetchall()
