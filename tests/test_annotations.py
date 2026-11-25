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

from core import agent_loop, annotations, dreaming, llm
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
    monkeypatch.setenv("LLM_BASE_URL", "http://mock-llm/v1")
    monkeypatch.setenv("LLM_MODEL", "demo-model")
    monkeypatch.delenv("LLM_API_KEY", raising=False)
    app = create_app()
    with TestClient(app) as c:
        c.state = app.state.pca
        yield c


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
        assert store._db.execute("PRAGMA user_version").fetchone()[0] == 4
        texts = [m["text"] for m in store.messages("c1")]
        assert texts == ["你好", "你好呀"]
        tables = {r[0] for r in store._db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        assert {"annotations", "ai_drafts", "dream_runs", "dream_proposals"} <= tables
    finally:
        store._db.close()

    # 幂等重开
    reopened = Store(db_path)
    try:
        assert reopened._db.execute("PRAGMA user_version").fetchone()[0] == 4
        assert [m["text"] for m in reopened.messages("c1")] == ["你好", "你好呀"]
    finally:
        reopened._db.close()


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
        {"role": "assistant", "content": "上城站还剩5个名额<sep>明天可直接来面试"},
    ])
    monkeypatch.setattr(
        llm,
        "chat",
        lambda messages, tools=None, **kw: seen_prompts.append(messages[0]["content"]) or next(replies),
    )

    res = agent_loop.run_turn(_ctx(client, cid), cid, force=True)
    assert res["ok"] is True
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
    monkeypatch.setattr(llm, "chat", lambda *a, **kw: {"role": "assistant", "content": "这是一条未发出的草稿"})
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
        monkeypatch.setattr(llm, "chat", lambda *a, **kw: {"role": "assistant", "content": "健康证需要入职前办好，去疾控中心体检就行"})
        d1 = client.post(f"/api/contacts/{cid}/agent/draft").json()
        assert d1["draft_id"]

        client.post(
            f"/api/contacts/{cid}/messages",
            json={"text": "健康证需要入职前办好，带身份证去区疾控中心体检就行", "draft_id": d1["draft_id"]},
        ).raise_for_status()
        anns = client.get(f"/api/contacts/{cid}/annotations").json()
        assert len(anns) == 1
        assert anns[0]["source"] == "draft_edit"
        assert anns[0]["turn_key"] == f"draft:{d1['draft_id']}"
        assert anns[0]["dpo_eligible"] is True
        assert any(e.get("type") == "annotation" and e.get("contact_id") == cid for e in events)

        # 2) 重复使用已消费的 draft_id → 不重复记录
        client.post(f"/api/contacts/{cid}/messages", json={"text": "再发一条", "draft_id": d1["draft_id"]}).raise_for_status()
        assert len(client.get(f"/api/contacts/{cid}/annotations").json()) == 1

        # 3) 草稿内容未改直接发送 → 不记录
        d2 = client.post(f"/api/contacts/{cid}/agent/draft").json()
        client.post(f"/api/contacts/{cid}/messages", json={"text": d2["draft"], "draft_id": d2["draft_id"]}).raise_for_status()
        assert len(client.get(f"/api/contacts/{cid}/annotations").json()) == 1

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
    monkeypatch.setattr(llm, "chat", lambda *a, **kw: {"role": "assistant", "content": "不收押金<sep>带身份证就能面试"})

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
              dream_status TEXT NOT NULL DEFAULT 'pending', dream_run_id INTEGER,
              attribution TEXT, revision INTEGER NOT NULL DEFAULT 1,
              created_at REAL NOT NULL, updated_at REAL NOT NULL, deleted_at REAL
            );
            CREATE TABLE ai_drafts (
              id TEXT PRIMARY KEY, contact_id TEXT NOT NULL, text TEXT NOT NULL,
              sample TEXT NOT NULL, last_customer_id INTEGER, meta TEXT NOT NULL DEFAULT '{}',
              created_at REAL NOT NULL, consumed_at REAL
            );
            CREATE TABLE dream_runs (
              id INTEGER PRIMARY KEY AUTOINCREMENT, persona_id TEXT NOT NULL,
              base_version TEXT NOT NULL, status TEXT NOT NULL, trigger TEXT NOT NULL,
              annotation_ids TEXT NOT NULL DEFAULT '[]', counts TEXT NOT NULL DEFAULT '{}',
              provider TEXT, model TEXT, error TEXT, started_at REAL NOT NULL, finished_at REAL
            );
            CREATE TABLE dream_proposals (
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
        assert store._db.execute("PRAGMA user_version").fetchone()[0] == 4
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
    monkeypatch.setattr(llm, "chat", lambda *a, **kw: {"role": "assistant", "content": "在上城区望江东路 128 号"})
    d1 = client.post(f"/api/contacts/{cid}/agent/draft").json()
    res1 = client.post(
        f"/api/contacts/{cid}/drafts/{d1['draft_id']}/send",
        json={"bubbles": ["在上城区望江东路 128 号"]},
    ).json()
    assert res1["annotation"] is None
    assert len(res1["messages"]) == 1
    assert res1["messages"][0]["role"] == "agent"
    assert res1["messages"][0]["meta"]["approved_by"] == "human"
    posthoc = client.put(
        f"/api/contacts/{cid}/messages/{res1['messages'][0]['id']}/annotation",
        json={"edits": [{"message_id": None, "bubbles": ["在上城区望江东路 128 号，地铁口步行 5 分钟"], "comment": None}], "comment": "补充交通指引"},
    )
    assert posthoc.status_code == 200
    assert posthoc.json()["source"] == "message"

    # 2) 文案未改但取消暂存写操作：不执行写操作，并生成仅批注 draft_edit 记录供 Dreaming 学习
    S.store.add_message(cid, "customer", "我再考虑一下")
    replies = iter([
        {
            "role": "assistant",
            "tool_calls": [
                {"id": "tc1", "function": {"name": "update_rider_profile", "arguments": '{"updates": {"stage": "不合适"}}'}},
            ],
        },
        {"role": "assistant", "content": "好的，想好了随时联系我"},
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
    assert "update_rider_profile" in res2["annotation"]["comment"]

    # 3) 复盘编辑已有 draft_edit 标注（PATCH /api/annotations/{aid} + 乐观锁 409）
    aid = res2["annotation"]["id"]
    patched = client.patch(
        f"/api/annotations/{aid}",
        json={"comment": "骑手只是说再考虑，不要直接标记不合适", "chosen_bubbles": ["没问题，您慢慢考虑，有需要随时找我"], "revision": 1},
    )
    assert patched.status_code == 200
    pbody = patched.json()
    assert pbody["revision"] == 2
    assert pbody["has_rewrite"] is True and pbody["dpo_eligible"] is True
    assert pbody["sample"]["chosen"] == "没问题，您慢慢考虑，有需要随时找我"
    assert pbody["comment"] == "骑手只是说再考虑，不要直接标记不合适"
    assert client.patch(f"/api/annotations/{aid}", json={"comment": "过期更新", "revision": 1}).status_code == 409

    # 4) 丢弃草稿并填写批注 → 生成仅批注 draft_edit 供 Dreaming 归因
    monkeypatch.setattr(llm, "chat", lambda *a, **kw: {"role": "assistant", "content": "直接来入职就行"})
    d3 = client.post(f"/api/contacts/{cid}/agent/draft").json()
    disc = client.post(
        f"/api/contacts/{cid}/drafts/{d3['draft_id']}/discard",
        json={"comment": "没先问清楚骑手有没有健康证"},
    )
    assert disc.status_code == 200
    disc_ann = disc.json()["annotation"]
    assert disc_ann is not None and disc_ann["source"] == "draft_edit"
    assert disc_ann["has_rewrite"] is False and disc_ann["sample"]["discarded"] is True
    assert client.get(f"/api/contacts/{cid}/draft").json()["draft"] is None


def test_realtime_draft_tool_trace_triggers_dreaming_g8_boss_alert(client, monkeypatch):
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
            {"role": "assistant", "content": "上城望江站现在还剩 5 个名额，明天可以来面试"},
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

        def fake_dream_llm(messages):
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

        run = dreaming.run_dream(S.store, S.ws, "xiaoqi", llm_fn=fake_dream_llm)
        assert run["status"] == "done"
        assert run["counts"]["boss_alerts"] == 1

        detail = dreaming.get_run_detail(S.store, run["id"])
        assert detail["items"][0]["source"] == "draft_edit"
        assert detail["items"][0]["tool_trace_count"] == 1
        assert detail["items"][0]["attribution"]["data_source_issue"] is True
        assert detail["items"][0]["attribution"]["gate_note"] == "G8:tool_data_source_issue"

        alerts = dreaming.list_boss_alerts(S.store, S.ws)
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
        {"role": "assistant", "content": "押金 300 元，我帮您转人工"},
        # d2（第 1 次重试）：调用只读工具 get_rider_profile 后给出新话术
        {
            "role": "assistant",
            "tool_calls": [
                {"id": "c2", "function": {"name": "get_rider_profile", "arguments": "{}"}},
            ],
        },
        {"role": "assistant", "content": "您好，合作站点不收押金，有早班岗位"},
        # d3（第 2 次重试）：再次查工具并给出更完整口语回复
        {
            "role": "assistant",
            "tool_calls": [
                {"id": "c3", "function": {"name": "get_rider_profile", "arguments": "{}"}},
            ],
        },
        {"role": "assistant", "content": "不收押金，自带车直接来就行<sep>近江早班还剩名额，明天上午方便过来吗？"},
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
    assert ann["sample"]["divergence"] == "tool_path"
    assert len(ann["sample"]["rejected_trajectory"]) >= 2
    assert len(ann["sample"]["chosen_trajectory"]) >= 3
    # 两次拒稿原因和被拒工具全部沉淀到 comment / tool_feedback 供 Dreaming 使用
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
    # tool_path 分歧点在第一步：chosen 含 get_rider_profile 轨迹，rejected 含 handoff_human 轨迹
    assert trl_tools[0]["chosen"][0]["tool_calls"][0]["function"]["name"] == "get_rider_profile"
    assert trl_tools[0]["rejected"][0]["tool_calls"][0]["function"]["name"] == "handoff_human"

    lf_tools = [
        json.loads(l)
        for l in client.get("/api/annotations/export.jsonl", params={"format": "llamafactory", "include_tools": 1}).text.splitlines()
        if l
    ]
    assert len(lf_tools) == 1
    assert isinstance(lf_tools[0]["chosen"], list)
    assert lf_tools[0]["chosen"][0]["from"] == "function_call"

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
        {"role": "assistant", "content": "带着身份证过来就行"},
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


def test_historical_tool_feedback_annotation_and_dreaming(client):
    """验证人机交互模式下对历史工具调用单独标错，持久化 tool_feedback 并馈入 Dreaming。"""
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

    # 1) 仅提交 tool_feedback（edits 与 comment 均为空）也允许保存，供 Dreaming 学习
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
    assert ann["tool_feedback"][0]["tool_name"] == "check_job_available"
    assert "[工具 check_job_available] 没传区县参数导致查出满员站点" in ann["sample"]["comment"]
    assert ann["sample"]["tool_feedback"][0]["reason"] == "没传区县参数导致查出满员站点"

    # 2) Dreaming 收到 tool_feedback 并在归因明细中报告 tool_feedback_count
    seen_payloads: list[dict] = []

    def fake_dream_llm(messages):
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

    run = dreaming.run_dream(S.store, S.ws, "xiaoqi", llm_fn=fake_dream_llm)
    assert run["status"] == "done"
    assert seen_payloads[0]["annotations"][0]["tool_feedback"][0]["tool_name"] == "check_job_available"
    detail = dreaming.get_run_detail(S.store, run["id"])
    assert detail["items"][0]["tool_feedback_count"] == 1
    assert detail["items"][0]["attribution"]["target"] == "playbook_rule"
