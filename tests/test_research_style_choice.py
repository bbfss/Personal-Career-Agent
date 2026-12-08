import json
import shutil
from pathlib import Path

import pytest

from core import agent_loop, llm
from core.prompt.research_style_choice import candidate_menu, choose
from core.store import Store
from core.tools import ToolContext
from core.workspace import Workspace


PAIRS = [{"comparison": [f"普通{i}"], "staff": [f"明白了{i}哈"]} for i in range(3)]


@pytest.mark.parametrize("raw", ["[-1]", "[999]", "[true]", "[1,0]", '["已登记"]', "{}"])
def test_only_in_range_integer_per_bubble(raw):
    items = [{"text":"您可以周三到甲站，每单 5.5 元。","pause":"none"}]
    result = choose(items, "怎么去？", PAIRS, generate=lambda m: {"content":raw})
    assert result is items


def test_selection_and_untrusted_metadata():
    items = [{"text":"您可以周三到甲站，每单 5.5 元。","pause":"none"}]
    def generate(messages):
        menu = json.loads(messages[-1]["content"])["choices"][0]
        assert menu[0] == items[0]["text"]
        assert all("周三到甲站，每单 5.5 元" in v for v in menu)
        return {"content":json.dumps([menu.index("你可以周三到甲站，每单 5.5 元")])}
    assert choose(items,"哪天？",PAIRS,generate=generate) == [
        {"text":"你可以周三到甲站，每单 5.5 元","pause":"none"}]
    assert choose(items,"?",PAIRS,generate=lambda m:{"content":"[0]"}) == items
    assert choose(items,"?",PAIRS,generate=lambda m:{"content":"[1]","tool_calls":[{}]}) is items


def test_declines_scripts_and_unattested_particles():
    assert not any(t.endswith("哈") for t in candidate_menu("暂未确认", "投诉", PAIRS))
    assert not any(t.endswith("哈") for t in candidate_menu("链接 https://example.com/文", "?", PAIRS))
    assert "暂未确认哈" not in candidate_menu("暂未确认","?",[{"staff":["收到"]}]*3)
    assert "暂未确认哈" in candidate_menu("暂未确认","?",PAIRS)


def test_real_draft_entry_uses_index_not_proposed_content(tmp_path, monkeypatch):
    root = tmp_path / "workspace"
    shutil.copytree(Path(__file__).resolve().parents[1] / "examples/workspace",root)
    store, cid = Store(":memory:"), "offline-choose"
    store.add_message(cid,"customer","什么时候？")
    ctx = ToolContext(Workspace(root),store,{},contact_id=cid,
                      config={"research_prompt_strategy":"style_choice"})
    monkeypatch.setattr(type(ctx.workspace.staff_registry(store)), "examples_path", lambda *a: root/"active.jsonl")
    monkeypatch.setattr(agent_loop,"retrieve_golden_examples",lambda *a,**k:"\n".join(json.dumps(p) for p in PAIRS))
    def chat(messages, tools, target, **options):
        if tools:
            return {"content":"", "tool_calls":[{"function":{"name":"send_message","arguments":json.dumps({
                "messages":[{"text":"您可以周三到甲站。","pause":"none"}]})}}]}
        assert tools is None and len(messages) == 2
        payload = json.loads(messages[-1]["content"])
        assert set(payload) == {"customer","choices","examples"}
        return {"content":json.dumps([payload["choices"][0].index("你可以周三到甲站")])}
    monkeypatch.setattr(llm,"chat",chat)
    result = agent_loop.draft_reply_with_meta(ctx,cid)
    assert result["text"] == "你可以周三到甲站" and result["pending_actions"] == []
    assert [msg["role"] for msg in store.messages(cid)] == ["customer"]
