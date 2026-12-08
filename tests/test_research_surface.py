"""No real model, customer/channel, private workspace or network required."""
import json
import shutil
from pathlib import Path

import pytest

from core import agent_loop, llm
from core.prompt import research_surface as style
from core.store import Store
from core.tools import ToolContext
from core.workspace import Workspace


PAIRS = [{"rider": ["unused"], "action": "secret SOP", "comparison": [f"普通{i}"], "staff": [f"口语{i}"]}
         for i in range(4)]
DRAFT = "您可以在周三 10:30 到甲站，每单 5.5 元。"
SAFE = "你可以在周三 10:30 到甲站，每单 5.5 元"


def mocked(candidate):
    return lambda _: {"content": json.dumps([candidate], ensure_ascii=False)}


@pytest.mark.parametrize("bad", [
    "你可以在周三 10:30 到乙站，每单 5.5 元", "你可以在周三 10:30 到甲站，每单 6.5 元",
    "你可以在周四 10:30 到甲站，每单 5.5 元", "已经预约好了", "我是你之前见过的真人同事",
    "你可以在周三 10:30 到甲站，每单 5.5 元，包住宿",
])
def test_reject_changed_facts(bad):
    items = [{"text": DRAFT, "pause": "none"}]
    assert style.rewrite(items, "什么时候？", PAIRS, generate=mocked(bad)) is items


@pytest.mark.parametrize("original,candidate", [
    ("我帮您查过了，还没确认。", "我帮你查过了，已经确认。"),
    ("如果您愿意，可以登记。", "你已经登记好了。"),
    ("您的地址是 https://a.example/2。", "你的地址是 https://b.example/2。"),
    ("好的，我还没帮你约。", "好，我会帮你约。"),
])
def test_receipts_links_and_promises(original, candidate):
    items = [{"text": original}]
    assert style.rewrite(items, "?", PAIRS, generate=mocked(candidate)) is items


def test_bad_model_shape_and_missing_examples():
    items = [{"text": DRAFT, "pause": "none"}]
    for response in ({"content": "["}, {"content": '[]'}, {"content": "{}"}, {"content": 3},
                     {"content": json.dumps([SAFE]), "tool_calls": [{"name": "x"}]}):
        assert style.rewrite(items, "?", PAIRS, generate=lambda m: response) is items
    assert style.rewrite(items, "?", PAIRS[:2], generate=lambda m: pytest.fail("unexpected call")) is items
    def timeout(*args):
        raise TimeoutError
    assert style.rewrite(items, "?", PAIRS, generate=timeout) is items


@pytest.mark.parametrize("active",[False,True])
def test_draft_entry_models_and_boundary(tmp_path, monkeypatch, active):
    root = tmp_path / "workspace"
    shutil.copytree(Path(__file__).resolve().parents[1] / "examples/workspace", root)
    store = Store(":memory:")
    cid = "test-offline"
    store.add_message(cid, "customer", "previous message")
    store.add_message(cid, "customer", "时间地点呢？")
    ctx = ToolContext(Workspace(root), store, {}, contact_id=cid,
                      config={"research_prompt_strategy": "two_stage" if active else ""})
    monkeypatch.setattr(type(ctx.workspace.staff_registry(store)), "examples_path",
                        lambda *a: root / "dummy-active-version.jsonl")
    encoded = "\n".join(json.dumps(p, ensure_ascii=False) for p in PAIRS)
    monkeypatch.setattr(agent_loop, "retrieve_golden_examples", lambda *a, **k: encoded)
    calls = []
    def chat(messages, tools, target, **options):
        calls.append((messages, tools))
        if len(calls) == 1:
            return {"content": "", "tool_calls": [{"function": {"name": "send_message",
                "arguments": json.dumps({"messages":[{"text":DRAFT, "pause":"none"}]})}}]}
        assert tools is None and options == {"temperature":0, "timeout":6, "max_tokens":256}
        assert len(messages) == 2
        body = json.loads(messages[-1]["content"])
        assert body == {"draft":[DRAFT], "customer":"时间地点呢？",
                        "examples":[{k:v for k,v in p.items() if k in {"comparison","staff"}} for p in PAIRS]}
        return mocked(SAFE)(messages)
    monkeypatch.setattr(llm, "chat", chat)
    result = agent_loop.draft_reply_with_meta(ctx, cid)
    assert len(calls) == (2 if active else 1)
    assert result["text"] == (SAFE if active else DRAFT)
    assert result["pending_actions"] == []
    assert not any(msg["role"] == "agent" for msg in store.messages(cid))
    assert bool(calls[0][1]) and "read_skill" in str(calls[0][1])
    assert ("普通0" not in str(calls[0][0])) == active
    if active:
        brain = calls[0][0][0]["content"]
        assert style.BRAIN in brain and "黄金对比例子" not in brain
        assert result["tool_trace"][0]["arguments"]["messages"][0]["text"] == SAFE

def test_tool_receipts_and_skill_body_never_reach_editor(tmp_path, monkeypatch):
    root = tmp_path / "workspace"
    shutil.copytree(Path(__file__).resolve().parents[1] / "examples/workspace", root)
    store, cid = Store(":memory:"), "offline-route"
    store.add_message(cid, "customer", "到站面试要怎么约？")
    ctx = ToolContext(Workspace(root), store, {}, contact_id=cid,
                      config={"research_prompt_strategy": "two_stage"})
    monkeypatch.setattr(type(ctx.workspace.staff_registry(store)), "examples_path",
                        lambda *a: root / "approved-test.jsonl")
    encoded = "\n".join(json.dumps(p, ensure_ascii=False) for p in PAIRS)
    monkeypatch.setattr(agent_loop, "retrieve_golden_examples", lambda *a, **k: encoded)
    steps = iter([("read_skill", {"skill_id": "interview-booking"}),
                  ("search_wiki", {"query": "面试"}),
                  ("send_message", {"messages": [{"text": DRAFT, "pause":"none"}]})])
    saw = []
    def chat(messages, tools, target, **options):
        if tools is None:
            payload = json.loads(messages[-1]["content"])
            assert set(payload) == {"customer", "draft", "examples"}
            assert "预约站点面试流程" not in str(payload) and "search_wiki" not in str(payload)
            return mocked(SAFE)(messages)
        name, args = next(steps)
        if name == "search_wiki":
            assert "预约站点面试流程" in json.loads(messages[-1]["content"])["result"]["body"]
        if name == "send_message":
            assert json.loads(messages[-1]["content"])["ok"]
        saw.append(name)
        return {"content": "", "tool_calls": [{"id": name, "function": {
            "name": name, "arguments": json.dumps(args, ensure_ascii=False)}}]}
    monkeypatch.setattr(llm, "chat", chat)
    result = agent_loop.draft_reply_with_meta(ctx, cid)
    assert [t["name"] for t in result["tool_trace"] if t["ok"]] == saw == [
        "read_skill", "search_wiki", "send_message"]
    assert result["text"] == SAFE and not result["pending_actions"]
    assert [m["role"] for m in store.messages(cid)] == ["customer"]


@pytest.mark.parametrize("interrupt", ["human","customer"])
def test_live_turn_rechecks_control_after_slow_editor(tmp_path, monkeypatch, interrupt):
    from core.channels_adapter import WebChannel

    root = tmp_path / "workspace"
    shutil.copytree(Path(__file__).resolve().parents[1] / "examples/workspace", root)
    store, cid = Store(":memory:"), "offline-cancellation"
    ws = Workspace(root)
    channel = WebChannel(store, ws, config={"bubble_delay": 0})
    store.add_message(cid, "customer", "时间呢？")
    ctx = ToolContext(ws, store, {"web": channel}, contact_id=cid, config={"research_prompt_strategy":"two_stage"})
    monkeypatch.setattr(type(ws.staff_registry(store)), "examples_path", lambda *a: root / "approved.jsonl")
    monkeypatch.setattr(agent_loop, "retrieve_golden_examples",
                        lambda *a, **k: "\n".join(json.dumps(p) for p in PAIRS))
    def chat(messages, tools, target, **kwargs):
        if tools is None:
            if interrupt == "human":
                store.create_handoff(cid, "人工接手")
            else:
                store.add_message(cid, "customer", "先停一下")
            return mocked(SAFE)(messages)
        return {"content":"", "tool_calls":[{"function":{"name":"send_message",
            "arguments":json.dumps({"messages":[{"text":DRAFT,"pause":"none"}]})}}]}
    monkeypatch.setattr(llm, "chat", chat)
    result = agent_loop.run_turn(ctx, cid, force=True)
    assert not result.get("messages")
    assert not any(m["role"] == "agent" for m in store.messages(cid))
