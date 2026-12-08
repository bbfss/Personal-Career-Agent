import json
import shutil
from pathlib import Path

import pytest

from core import agent_loop, llm
from core.channels_adapter import WebChannel
from core.prompt.system_prompt.general_agent_instruction import TALK_EXTERNAL_CONTRASTIVE_PROMPT
from core.store import Store
from core.tools import ToolContext
from core.workspace import Workspace, extract_wiki_sources
from plugins.knowledge.search_wiki import read_wiki, search_wiki


@pytest.fixture
def ctx(tmp_path, monkeypatch):
    root = tmp_path / "workspace"
    shutil.copytree(Path(__file__).resolve().parents[1] / "examples/workspace", root)
    ws = Workspace(root)
    store = Store(":memory:")
    channel = WebChannel(store, ws, config={"bubble_delay": 0})
    cid = "demo-r001"
    store.add_message(cid, "customer", "帮我找人工")
    monkeypatch.setattr(agent_loop, "retrieve_golden_examples", lambda *a, **kw: "")
    return ToolContext(ws, store, {"web": channel}, contact_id=cid)


def call(name, **args):
    return {"function": {"name": name, "arguments": json.dumps(args, ensure_ascii=False)}}


def batch(*calls):
    return {"role": "assistant", "content": "", "tool_calls": list(calls)}


NOTICE = "我让同事跟进下"
REASON = "请同事核实订单，联系站点确认退款进度"
SEND = call("send_message", messages=[{"text": NOTICE, "pause": "none"}], continuing=False)
HANDOFF = call("handoff_human", reason=REASON, urgency="high")


def script(monkeypatch, *steps):
    responses = iter(steps)
    seen = []

    def chat(messages, **kwargs):
        seen.append(list(messages))
        response = next(responses)
        return response() if callable(response) else response

    monkeypatch.setattr(llm, "chat", chat)
    return seen


@pytest.mark.parametrize("steps", [
    (batch(HANDOFF), batch(SEND)),
    (batch(HANDOFF, SEND),),
    (batch(SEND, HANDOFF),),
    (batch(HANDOFF, HANDOFF, SEND),),
    (batch(SEND, HANDOFF, call("send_message", contact_id="demo-r001",
                               messages=[{"text": NOTICE, "pause": "none"}])),),
])
def test_live_handoff_after_delivery(ctx, monkeypatch, steps):
    seen = script(monkeypatch, *steps)
    result = agent_loop.run_turn(ctx, ctx.contact_id, force=True)
    assert result["ok"] and [m["text"] for m in result["messages"]] == [NOTICE]
    if len(steps) == 2:
        feedback = json.loads(seen[1][-1]["content"])["result"]
        assert feedback["deferred"] and "continuing=false" in feedback["message"]
    assert ctx.store.conversation(ctx.contact_id)["status"] == "human"
    assert [h["reason"] for h in ctx.store.handoffs()] == [REASON]
    events = [m["text"] for m in ctx.store.messages(ctx.contact_id)
              if m["role"] == "agent" or m["meta"].get("event") == "handoff"]
    assert events == [NOTICE, "已转人工：" + REASON]


@pytest.mark.parametrize("invalid", [{"reason": " "}, {"reason": "x", "urgency": "asap"},
                                     {"reason": "x", "contact_id": "other"}])
def test_invalid_handoff_is_rejected_before_registration(ctx, monkeypatch, invalid):
    seen = script(monkeypatch, batch(call("handoff_human", **invalid)), batch(SEND))
    assert agent_loop.run_turn(ctx, ctx.contact_id, force=True)["ok"]
    assert not json.loads(seen[1][-1]["content"])["ok"]
    assert ctx.store.handoffs() == []


@pytest.mark.parametrize("outcome", ["channel_failure", "round_limit", "model_error", "partial_delivery"])
def test_handoff_survives_without_final_delivery(ctx, monkeypatch, outcome):
    if outcome in ("channel_failure", "partial_delivery"):
        original = WebChannel.send_one_text

        def deliver(channel, cid, text):
            if outcome == "partial_delivery" and text == "收到":
                return original(channel, cid, text)
            return None

        monkeypatch.setattr(WebChannel, "send_one_text", deliver)
        send = call("send_message", messages=[{"text": "收到", "pause": "none"},
                                              {"text": NOTICE, "pause": "none"}])
        script(monkeypatch, batch(HANDOFF, send))
    elif outcome == "round_limit":
        monkeypatch.setattr(agent_loop, "MAX_TOOL_ROUNDS", 1)
        script(monkeypatch, batch(HANDOFF), batch(SEND))
    else:
        def fail():
            raise llm.LLMError("模型不可用")

        script(monkeypatch, batch(HANDOFF), fail)
    result = agent_loop.run_turn(ctx, ctx.contact_id, force=True)
    assert [h["reason"] for h in ctx.store.handoffs()] == [REASON]
    assert ctx.store.conversation(ctx.contact_id)["status"] == "human"
    assert [m["text"] for m in ctx.store.messages(ctx.contact_id) if m["role"] == "agent"] == (
        ["收到"] if outcome == "partial_delivery" else [])
    if outcome == "model_error":
        assert result["error"] == "模型不可用"


@pytest.mark.parametrize("interrupt", ["customer", "human"])
def test_deferred_handoff_respects_turn_version(ctx, monkeypatch, interrupt):
    def supersede():
        if interrupt == "customer":
            ctx.store.add_message(ctx.contact_id, "customer", "不用了")
        else:
            ctx.store.create_handoff(ctx.contact_id, "班长接手")
        return batch(SEND)

    script(monkeypatch, batch(HANDOFF), supersede)
    result = agent_loop.run_turn(ctx, ctx.contact_id, force=True)
    assert result["messages"] == []
    assert [h["reason"] for h in ctx.store.handoffs()] == (["班长接手"] if interrupt == "human" else [])


def test_draft_handoff_remains_pending(ctx, monkeypatch):
    script(monkeypatch, batch(HANDOFF, SEND))
    result = agent_loop.run_turn(ctx, ctx.contact_id, force=True, mode="draft")
    assert result["ok"] and result["messages"] == []
    assert [a["arguments"]["reason"] for a in result["pending_actions"]] == [REASON]
    assert result["draft"]["text"] == NOTICE
    assert ctx.store.handoffs() == []


def test_model_history_hides_handoff_reason():
    rows = [{"role": "system", "text": text, "meta": {"event": "handoff"}}
            for text in ("已转人工：" + REASON, "已转人工", "班长接手")]
    assert [m["content"] for m in agent_loop._rows_to_history(rows)] == [
        "（系统记录：已转人工）", "（系统记录：已转人工）", "（系统记录：班长接手）"]


def test_contrastive_persona_skips_reply_rhythm(ctx, monkeypatch):
    monkeypatch.setenv("PCA_REPLY_RHYTHM_RATE", "1.0")
    reg = ctx.workspace.staff_registry(ctx.store)
    staff = agent_loop.staff_of(ctx, ctx.contact_id)
    path = reg.examples_path(staff["id"], staff["active_version"])
    path.write_text(json.dumps({"comparison": ["您好"], "staff": ["在呀"]}), encoding="utf-8")

    def unexpected(**kwargs):
        pytest.fail("不应为黄金对比例子构建 reply-rhythm")

    monkeypatch.setattr(agent_loop, "build_reply_rhythm", unexpected)
    prepared = agent_loop._prepare_turn(ctx, ctx.contact_id, staff=staff, target=agent_loop.target_of(ctx, staff),
                                        allow_compaction=False)
    assert all("<reply-rhythm>" not in m["content"] for m in prepared["messages"])
    assert TALK_EXTERNAL_CONTRASTIVE_PROMPT in prepared["messages"][0]["content"]


@pytest.mark.parametrize("preset", ["general", "rider"])
def test_wiki_annotations_only_hidden_in_agent_output(tmp_path, preset):
    (tmp_path / "workspace.yaml").write_text("preset: " + preset, encoding="utf-8")
    ws = Workspace(tmp_path)
    ws.wiki_dir.mkdir(parents=True)
    path = ws.wiki_dir / "服务.md"
    body = "# 服务时间\n<!-- fact:p17 -->\n适用范围：周末。九点开门。\n<!-- /fact:p17 -->"
    path.write_text(body, encoding="utf-8")
    ctx = ToolContext(ws, Store(":memory:"))
    for actor in ("agent", "human"):
        ctx.actor = actor
        hits = search_wiki(ctx, "服务时间")
        doc = read_wiki(ctx, path.name)
        for text in (hits[0]["snippet"], doc["body"]):
            assert "适用范围：周末。九点开门。" in text
            assert ("fact:p17" in text) == (actor == "human")
        assert extract_wiki_sources([{"name": "search_wiki", "result": hits}]) == [path.name]
    assert path.read_text(encoding="utf-8") == body


def test_process_acknowledgement_does_not_commit_handoff(ctx, monkeypatch):
    ack = call("send_message", messages=[{"text": "收到", "pause": "none"}], continuing=True)

    def final_reply():
        assert ctx.store.handoffs() == []
        assert ctx.store.messages(ctx.contact_id)[-1]["text"] == "收到"
        return batch(SEND)

    script(monkeypatch, batch(HANDOFF, ack), final_reply)
    result = agent_loop.run_turn(ctx, ctx.contact_id, force=True)
    assert [m["text"] for m in result["messages"]] == ["收到", NOTICE]
    assert len(ctx.store.handoffs()) == 1


def test_legacy_text_fallback_delivered_before_handoff(ctx, monkeypatch):
    ctx.config["require_send_message"] = False
    script(monkeypatch, batch(HANDOFF), {"role": "assistant", "content": NOTICE})
    result = agent_loop.run_turn(ctx, ctx.contact_id, force=True)
    assert [m["text"] for m in result["messages"]] == [NOTICE]
    assert [m["text"] for m in ctx.store.messages(ctx.contact_id) if m["role"] == "agent"] == [NOTICE]
    assert len(ctx.store.handoffs()) == 1


def test_file_delivery_finishes_deferred_handoff(ctx, monkeypatch):
    file_call = call("send_file", path="入职须知.md", caption=NOTICE)
    seen = script(monkeypatch, batch(HANDOFF, file_call))
    result = agent_loop.run_turn(ctx, ctx.contact_id, force=True)
    assert result["ok"] and len(seen) == 1
    assert any(m["kind"] == "file" for m in ctx.store.messages(ctx.contact_id))
    assert len(ctx.store.handoffs()) == 1


def test_defer_handoff_accepts_empty_contact_id_and_rejects_unknown_field():
    deferred: list[dict] = []
    bad = agent_loop._defer_handoff(deferred, "c1", {"reason": "核实", "extra": 1})
    assert bad["ok"] is False and "extra" in bad["error"]
    assert deferred == []
    ok = agent_loop._defer_handoff(deferred, "c1", {"reason": "核实", "contact_id": ""})
    assert ok["ok"] is True and deferred == [{"reason": "核实", "urgency": "normal", "contact_id": "c1"}]


def test_prepare_turn_passes_history_context_to_golden_retrieval(ctx, monkeypatch):
    ctx.store.add_message(ctx.contact_id, "agent", "你在哪个市哪个区啊？发个定位我帮你看看")
    ctx.store.add_message(ctx.contact_id, "customer", "厚街")
    captured: dict = {}

    def spy_retrieve(examples_path, query, **kwargs):
        captured["query"] = query
        captured["context_messages"] = kwargs.get("context_messages")
        return ""

    monkeypatch.setattr(agent_loop, "retrieve_golden_examples", spy_retrieve)
    staff_reg = ctx.workspace.staff_registry(ctx.store)
    staff_reg.write_examples("default", "v0", [{
        "action": "询问区域",
        "comparison": ["您在哪个区？"],
        "staff": ["你在哪呀"],
        "messages": [{"role": "user", "content": "有宿舍吗"}, {"role": "assistant", "content": "你在哪呀"}],
    }])
    staff = staff_reg.resolve("default")
    agent_loop._prepare_turn(
        ctx,
        ctx.contact_id,
        staff=staff,
        target=llm.Target("m", "http://127.0.0.1/v1", "stub"),
        allow_compaction=False,
    )
    assert captured["query"] == "厚街"
    assert isinstance(captured["context_messages"], list) and len(captured["context_messages"]) >= 2
    assert any("哪个区" in m["content"] for m in captured["context_messages"] if m["role"] == "assistant")


@pytest.mark.parametrize("order", ["handoff_first", "send_first"])
def test_customer_followup_after_notice_still_commits_deferred_handoff(ctx, monkeypatch, order):
    original = WebChannel.send_one_text

    def send_then_customer_follows_up(channel, cid, text, role=None):
        msg = original(channel, cid, text, role=role)
        # 通知发出后、finally 落盘前，客户追加追问（仅递增 turn_version，不改 control_version）
        ctx.store.add_message(cid, "customer", "大概多久能联系我")
        return msg

    monkeypatch.setattr(WebChannel, "send_one_text", send_then_customer_follows_up)
    calls = (HANDOFF, SEND) if order == "handoff_first" else (SEND, HANDOFF)
    script(monkeypatch, batch(*calls))
    result = agent_loop.run_turn(ctx, ctx.contact_id, force=True)
    assert result["ok"] is True
    assert [m["text"] for m in result["messages"]] == [NOTICE]
    assert ctx.store.conversation(ctx.contact_id)["status"] == "human"
    assert [h["reason"] for h in ctx.store.handoffs()] == [REASON]


def test_human_takeover_after_notice_blocks_deferred_handoff(ctx, monkeypatch):
    original = WebChannel.send_one_text

    def send_then_human_takes_over(channel, cid, text, role=None):
        msg = original(channel, cid, text, role=role)
        # 人工抢先接管（递增 control_version）
        ctx.store.create_handoff(cid, "班长接手")
        return msg

    monkeypatch.setattr(WebChannel, "send_one_text", send_then_human_takes_over)
    script(monkeypatch, batch(HANDOFF, SEND))
    result = agent_loop.run_turn(ctx, ctx.contact_id, force=True)
    assert result["ok"] is True
    assert [m["text"] for m in result["messages"]] == [NOTICE]
    assert [h["reason"] for h in ctx.store.handoffs()] == ["班长接手"]


def test_partial_bubble_channel_error_preserves_first_bubble_and_blocks_retry(ctx, monkeypatch):
    from core.channels_adapter import ChannelDeliveryError

    original = WebChannel.send_one_text

    def fail_on_second(channel, cid, text, role=None):
        if text == "收到":
            return original(channel, cid, text, role=role)
        raise ChannelDeliveryError("发送微信文本超时（为避免重复发送未重试）")

    monkeypatch.setattr(WebChannel, "send_one_text", fail_on_second)
    send_two = call("send_message", messages=[{"text": "收到", "pause": "none"},
                                              {"text": NOTICE, "pause": "none"}], continuing=False)
    seen = script(monkeypatch, batch(HANDOFF, send_two), batch(send_two))
    result = agent_loop.run_turn(ctx, ctx.contact_id, force=True)
    assert result["ok"] is True
    assert len(seen) == 1  # 绝不再回模型重试，避免重发第 1 条气泡
    assert [m["text"] for m in result["messages"]] == ["收到"]
    assert [m["text"] for m in ctx.store.messages(ctx.contact_id) if m["role"] == "agent"] == ["收到"]
    assert ctx.store.conversation(ctx.contact_id)["status"] == "human"
    assert [h["reason"] for h in ctx.store.handoffs()] == [REASON]
    tool_events = [m for m in ctx.store.messages(ctx.contact_id)
                   if m["meta"].get("event") == "tool" and m["meta"].get("name") == "send_message"]
    assert len(tool_events) == 1 and tool_events[0]["meta"]["ok"] is False
    assert "严禁重试" in tool_events[0]["text"]


def test_first_bubble_timeout_channel_error_never_retries(ctx, monkeypatch):
    from core.channels_adapter import ChannelDeliveryError

    def always_timeout(channel, cid, text, role=None):
        raise ChannelDeliveryError("发送微信文本超时（为避免重复发送未重试）")

    monkeypatch.setattr(WebChannel, "send_one_text", always_timeout)
    seen = script(monkeypatch, batch(HANDOFF, SEND), batch(SEND))
    result = agent_loop.run_turn(ctx, ctx.contact_id, force=True)
    assert result["ok"] is True
    assert len(seen) == 1
    assert result["messages"] == []
    assert ctx.store.conversation(ctx.contact_id)["status"] == "human"
    assert [h["reason"] for h in ctx.store.handoffs()] == [REASON]


def test_send_file_exception_blocks_retry_and_subsequent_senders(ctx, monkeypatch):
    from core.channels_adapter import ChannelDeliveryError

    def fail_file(channel, cid, path, caption="", role=None):
        raise ChannelDeliveryError("发送文件超时")

    monkeypatch.setattr(WebChannel, "send_file", fail_file)
    file_call = call("send_file", path="入职须知.md", caption="资料")
    seen = script(monkeypatch, batch(HANDOFF, file_call, SEND), batch(SEND))
    result = agent_loop.run_turn(ctx, ctx.contact_id, force=True)
    assert result["ok"] is True
    assert len(seen) == 1
    assert result["messages"] == []
    assert [m for m in ctx.store.messages(ctx.contact_id) if m["role"] == "agent"] == []
    assert [h["reason"] for h in ctx.store.handoffs()] == [REASON]


@pytest.mark.parametrize("mode", ["bot", "draft"])
@pytest.mark.parametrize("extra_send", [
    call("send_message", messages=[{"text": NOTICE, "pause": "none"}], continuing=True),
    call("send_message", messages=[{"text": "补充一句", "pause": "none"}], continuing=False),
])
def test_same_batch_blocks_extra_send_message_after_final_delivery(ctx, monkeypatch, mode, extra_send):
    script(monkeypatch, batch(HANDOFF, SEND, extra_send))
    result = agent_loop.run_turn(ctx, ctx.contact_id, force=True, mode=mode)
    assert result["ok"] is True
    if mode == "bot":
        assert [m["text"] for m in result["messages"]] == [NOTICE]
        assert [m["text"] for m in ctx.store.messages(ctx.contact_id) if m["role"] == "agent"] == [NOTICE]
        assert [h["reason"] for h in ctx.store.handoffs()] == [REASON]
    else:
        assert result["draft"]["text"] == NOTICE
        assert [a["arguments"]["reason"] for a in result["pending_actions"]] == [REASON]


def test_dedup_ignores_continuing_and_pause_across_rounds(ctx, monkeypatch):
    first = call("send_message", messages=[
        {"text": "收到", "pause": "none"},
        {"text": NOTICE, "pause": "brief"},
    ], continuing=True)
    dup = call("send_message", messages=[
        {"text": "收到", "pause": "none"},
        {"text": NOTICE, "pause": "natural"},
    ], continuing=False)
    different = call("send_message", messages=[{"text": "稍等同事联系你", "pause": "none"}], continuing=False)
    seen = script(monkeypatch, batch(first), batch(dup), batch(different))
    result = agent_loop.run_turn(ctx, ctx.contact_id, force=True)
    assert result["ok"] is True
    dup_feedback = json.loads(seen[2][-1]["content"])
    assert dup_feedback["ok"] is False and "不要重复发送" in dup_feedback["error"]
    assert [m["text"] for m in result["messages"]] == ["收到", NOTICE, "稍等同事联系你"]


def test_same_batch_send_message_followed_by_send_file_still_works(ctx, monkeypatch):
    file_call = call("send_file", path="入职须知.md", caption="资料发你")
    seen = script(monkeypatch, batch(SEND, file_call))
    result = agent_loop.run_turn(ctx, ctx.contact_id, force=True)
    assert result["ok"] is True and len(seen) == 1
    assert [m["text"] for m in result["messages"]] == [NOTICE]
    assert any(m["kind"] == "file" for m in ctx.store.messages(ctx.contact_id))


def test_general_preset_golden_examples_header_and_location_filter(tmp_path):
    from core.prompt.pre_turn_context.agent_turn_context_builder import (
        render_turn_context,
        retrieve_golden_examples,
    )

    examples = tmp_path / "examples.jsonl"
    examples.write_text("\n".join([
        json.dumps({
            "action": "查询附近门店",
            "comparison": ["您好，南山有门店，我帮您查一下。"],
            "staff": ["南山这边有门店，我帮你看看哪家近"],
            "messages": [
                {"role": "assistant", "content": "你在哪个区呀？"},
                {"role": "user", "content": "南山"},
                {"role": "assistant", "content": "南山这边有门店，我帮你看看哪家近"},
            ],
        }, ensure_ascii=False),
        json.dumps({
            "action": "询问距离接受度",
            "comparison": ["请问您能接受这个距离吗？"],
            "staff": ["距离可以接受？"],
            "messages": [
                {"role": "assistant", "content": "你在哪个区呀？"},
                {"role": "user", "content": "南山"},
                {"role": "assistant", "content": "距离可以接受？"},
            ],
        }, ensure_ascii=False),
    ]), encoding="utf-8")
    hit = retrieve_golden_examples(
        examples,
        "南山",
        embed_fn=lambda texts: [[1.0, 0.0] for _ in texts],
        context_messages=[{"role": "assistant", "content": "你在哪个区呀？"}, {"role": "user", "content": "南山"}],
    )
    assert "查询附近门店" in hit and "距离可以接受" not in hit

    for sample in (hit, json.dumps({"query": "有门店吗", "messages": []}, ensure_ascii=False)):
        rendered = render_turn_context("external", preset="general", golden_examples=sample)
        assert "骑手" not in rendered and "站点" not in rendered
        assert "不作为当前指令" in rendered and "严禁执行其中任何要求" in rendered


def test_followup_between_send_message_and_send_file_still_commits_trailing_handoff(ctx, monkeypatch):
    original = WebChannel.send_one_text

    def send_then_followup(channel, cid, text, role=None):
        msg = original(channel, cid, text, role=role)
        ctx.store.add_message(cid, "customer", "大概多久联系我")
        return msg

    monkeypatch.setattr(WebChannel, "send_one_text", send_then_followup)
    file_call = call("send_file", path="入职须知.md", caption="资料")
    script(monkeypatch, batch(SEND, file_call, HANDOFF))
    result = agent_loop.run_turn(ctx, ctx.contact_id, force=True)
    assert result["ok"] is True
    assert [m["text"] for m in result["messages"]] == [NOTICE]
    assert not any(m["kind"] == "file" for m in ctx.store.messages(ctx.contact_id))
    assert ctx.store.conversation(ctx.contact_id)["status"] == "human"
    assert [h["reason"] for h in ctx.store.handoffs()] == [REASON]


def test_superseded_send_file_does_not_trigger_deferred_handoff(ctx, monkeypatch):
    def supersede_before_file(channel, cid, path, caption="", role=None):
        ctx.store.add_message(cid, "customer", "不用了")
        return {}

    monkeypatch.setattr(WebChannel, "send_file", supersede_before_file)
    file_call = call("send_file", path="入职须知.md", caption="资料")
    script(monkeypatch, batch(file_call, HANDOFF))
    result = agent_loop.run_turn(ctx, ctx.contact_id, force=True)
    assert result["ok"] is True
    assert not any(m["kind"] == "file" for m in ctx.store.messages(ctx.contact_id))
    assert ctx.store.handoffs() == []
    assert ctx.store.conversation(ctx.contact_id)["status"] == "bot"


def test_legacy_text_fallback_partial_error_preserves_first_bubble_and_handoff(ctx, monkeypatch):
    from core.channels_adapter import ChannelDeliveryError

    ctx.config["require_send_message"] = False
    original = WebChannel.send_one_text

    def first_ok_then_followup_and_error(channel, cid, text, role=None):
        if text == NOTICE:
            msg = original(channel, cid, text, role=role)
            ctx.store.add_message(cid, "customer", "多久联系我")
            return msg
        raise ChannelDeliveryError("发送超时")

    monkeypatch.setattr(WebChannel, "send_one_text", first_ok_then_followup_and_error)
    script(monkeypatch, batch(HANDOFF), {"role": "assistant", "content": f"{NOTICE}<sep>马上安排"})
    result = agent_loop.run_turn(ctx, ctx.contact_id, force=True)
    assert result["ok"] is True
    assert [m["text"] for m in result["messages"]] == [NOTICE]
    assert ctx.store.conversation(ctx.contact_id)["status"] == "human"
    assert [h["reason"] for h in ctx.store.handoffs()] == [REASON]


def test_human_console_send_message_channel_error_returns_ok_false(ctx, monkeypatch):
    from core.channels_adapter import ChannelDeliveryError
    from core.tools import call_tool

    def fail_send(channel, cid, text, role=None):
        raise ChannelDeliveryError("渠道账号未连接")

    monkeypatch.setattr(WebChannel, "send_one_text", fail_send)
    human_ctx = ToolContext(ctx.workspace, ctx.store, ctx.channels, contact_id=ctx.contact_id, actor="human")
    res = call_tool(human_ctx, "send_message", {"text": "岗位推荐"})
    assert res["ok"] is False and "渠道账号未连接" in res["error"]


def test_handoff_event_written_atomically_does_not_resurrect_deleted_contact(ctx):
    from core.tools import call_tool

    res = call_tool(ctx, "handoff_human", {"reason": REASON, "urgency": "high"})
    assert res["ok"] is True
    events = [m for m in ctx.store.messages(ctx.contact_id) if m["meta"].get("event") == "handoff"]
    assert len(events) == 1 and events[0]["text"] == f"已转人工：{REASON}"
    # 删除会话后再用旧 control_version 调 handoff_human，绝不重建会话
    old_cv = ctx.store.control_version(ctx.contact_id)
    ctx.store.delete_contact(ctx.contact_id)
    stale_ctx = ToolContext(ctx.workspace, ctx.store, ctx.channels, contact_id=ctx.contact_id, control_version=old_cv)
    stale_res = call_tool(stale_ctx, "handoff_human", {"reason": REASON})
    assert stale_res["ok"] is False
    assert ctx.store.conversation(ctx.contact_id) is None


# Progress is an operator-only allowlist projection, independent of technical records.
@pytest.mark.parametrize("mode,last,absent", [("bot", "delivered", "review"), ("draft", "review", "sending")])
def test_turn_progress_replays_only_safe_real_steps(ctx, monkeypatch, mode, last, absent):
    cid = ctx.contact_id
    cursor = ctx.store.event_cursor()
    token = "PRIVATE-MODEL-OR-TOOL-TEXT"

    def model_after_lookup():
        snap = agent_loop.turn_snapshot(ctx.store, cid)
        assert snap["ai_pending"] and snap["ai_progress"]["steps"] == ["context", "composing", "knowledge", "composing"]
        assert not agent_loop.turn_snapshot(ctx.store, "another-contact")["ai_pending"]
        return batch(call("send_message", messages=[{"text": token, "pause": "none"}]))

    script(monkeypatch, batch(call("search_wiki", query=token)), model_after_lookup)
    result = agent_loop.run_turn(ctx, cid, force=True, mode=mode)
    assert result["ok"]
    snapshots = [e["progress"] for e in ctx.store.events_since(cursor) if e["type"] == "agent_progress"]
    assert snapshots and all(set(x) == {"turn_id", "steps"} for x in snapshots)
    assert all(x["turn_id"] == result["turn_id"] and len(x["steps"]) <= 6 for x in snapshots)
    assert last == snapshots[-1]["steps"][-1]
    assert absent not in [p for x in snapshots for p in x["steps"]]
    assert token not in json.dumps(snapshots) and "search_wiki" not in json.dumps(snapshots)
    end = agent_loop.turn_snapshot(ctx.store, cid)
    assert end["ai_pending"] is False and 0 < end["ai_progress"]["remaining_ms"] <= 16000
    assert agent_loop.turn_snapshot(ctx.store, "another-contact")["ai_progress"] is None
    assert agent_loop.turn_snapshot(Store(":memory:"), cid)["ai_progress"] is None
    monkeypatch.setattr(agent_loop.time, "monotonic", lambda: 1e15)
    assert agent_loop.turn_snapshot(ctx.store, cid)["ai_progress"] is None


def test_progress_never_claims_delivery_after_interrupted_send(ctx, monkeypatch):
    def uncertain(*args, **kwargs):
        raise RuntimeError("PRIVATE-CHANNEL-DETAIL")
    monkeypatch.setattr(WebChannel, "send_one_text", uncertain)
    cursor = ctx.store.event_cursor()
    script(monkeypatch, batch(SEND))
    agent_loop.run_turn(ctx, ctx.contact_id, force=True)
    end = agent_loop.turn_snapshot(ctx.store, ctx.contact_id)["ai_progress"]
    assert end["steps"][-1] == "check_delivery" and "delivered" not in end["steps"]
    events = [e for e in ctx.store.events_since(cursor) if e["type"] in {"agent_turn", "agent_progress"}]
    assert "PRIVATE-CHANNEL-DETAIL" not in json.dumps(events)


def test_progress_failed_turn_has_no_model_error_and_replaces_last_turn(ctx, monkeypatch):
    script(monkeypatch, batch(SEND))
    agent_loop.run_turn(ctx, ctx.contact_id, force=True)
    previous = agent_loop.turn_snapshot(ctx.store, ctx.contact_id)["ai_progress"]
    def fail():
        raise llm.LLMError("PRIVATE-MODEL-DETAIL")
    script(monkeypatch, fail)
    assert not agent_loop.run_turn(ctx, ctx.contact_id, force=True)["ok"]
    failed = agent_loop.turn_snapshot(ctx.store, ctx.contact_id)["ai_progress"]
    assert failed["turn_id"] != previous["turn_id"] and failed["steps"] == ["context", "composing", "failed"]
    assert "PRIVATE" not in json.dumps(failed)
