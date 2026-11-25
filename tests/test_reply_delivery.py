"""统一出站投递层（reply_delivery）、渠道适配器（channels_adapter）与员工版本路径（staff）单测。"""

from __future__ import annotations

import shutil
from pathlib import Path

from core import reply_delivery
from core.channels_adapter import CHANNELS, WebChannel, build_channels, register_channel
from core.reply_delivery import compute_bubble_delay, deliver_text, deliver_with_receipt, split_bubbles
from core.agent_registry import Staff
from core.store import Store
from core.tools import ToolContext, call_tool
from core.workspace import Workspace

ROOT = Path(__file__).resolve().parent.parent


def _workspace(tmp_path: Path) -> Workspace:
    ws_root = tmp_path / "workspace"
    shutil.copytree(ROOT / "examples" / "workspace", ws_root)
    return Workspace(ws_root)


def test_split_bubbles_strict_sep_preserves_newlines():
    from data.ingest import split_bubbles as ingest_split_bubbles

    assert split_bubbles("第一条<sep>第二条第一行\n第二条第二行<sep>  \n  <sep>第三条") == [
        "第一条",
        "第二条第一行\n第二条第二行",
        "第三条",
    ]
    # 无 <sep> 时普通换行保留在单条气泡内，不拆成多条气泡
    assert split_bubbles("你好\n\n我在东站\n  ") == ["你好\n\n我在东站"]
    assert split_bubbles("西湖站信息：\r\n地址：文三路88号\r\n带身份证就行") == [
        "西湖站信息：\n地址：文三路88号\n带身份证就行"
    ]
    assert split_bubbles("   \n\t ") == []
    assert split_bubbles("<sep> \n <sep>") == []

    # 与 data.ingest.split_bubbles 对常规输入完全一致；对行尾空格与多余空行保持气泡边界一致（投递保留排版，数据侧规整排版）
    for sample in (
        "地址：\n文三路88号\n明天10点面试",
        "好嘞<sep>地址：\n文三路88号<sep>带身份证就行",
    ):
        assert split_bubbles(sample) == ingest_split_bubbles(sample)

    spaced = "站点地址：  \r\n\r\n\r\n文三路88号"
    assert split_bubbles(spaced) == ["站点地址：  \n\n\n文三路88号"]
    assert ingest_split_bubbles(spaced) == ["站点地址：\n\n文三路88号"]


def test_compute_bubble_delay_random_and_length_bounds(monkeypatch):
    assert compute_bubble_delay(0, "你好") == 0.0
    assert compute_bubble_delay(-1, "你好") == 0.0

    # 固定随机因子时，长气泡停顿长于短气泡，且落在边界内
    monkeypatch.setattr(reply_delivery.random, "uniform", lambda lo, hi: (lo + hi) / 2)
    short_d = compute_bubble_delay(0.8, "好嘞")
    long_d = compute_bubble_delay(0.8, "这边东站目前晚班还有两个名额，今天下午三点后都可以过来面试")
    assert 0.8 * 0.4 <= short_d < long_d <= 0.8 * 2.4

    # 随机抖动生效：不同随机数得到不同停顿，且支持自定义 min/max
    samples = iter([0.7, 1.3])
    monkeypatch.setattr(reply_delivery.random, "uniform", lambda _lo, _hi: next(samples))
    d1 = compute_bubble_delay(1.0, "一二三四五六七八九十十一十二十三十四", min_delay=0.5, max_delay=1.2)
    d2 = compute_bubble_delay(1.0, "一二三四五六七八九十十一十二十三十四", min_delay=0.5, max_delay=1.2)
    assert 0.5 <= d1 < d2 <= 1.2


def test_deliver_with_receipt_sleep_and_turn_version_interruption(tmp_path, monkeypatch):
    ws = _workspace(tmp_path)
    store = Store(":memory:")
    ch = WebChannel(store, ws, config={"bubble_delay": 0.6})
    cid = "demo-r001"
    ch.turn_version = store.turn_version(cid)

    sleeps: list[float] = []
    factors = iter([0.75, 1.25])
    monkeypatch.setattr(reply_delivery.random, "uniform", lambda _lo, _hi: next(factors))
    monkeypatch.setattr(reply_delivery.time, "sleep", sleeps.append)

    # 1) 正常连发 3 条气泡：停顿 2 次，按随机抖动生效且回执完整
    receipt = deliver_with_receipt(ch, cid, "第一条<sep>第二条\n明细<sep>第三条")
    assert receipt["total"] == 3
    assert receipt["interrupted"] is False
    assert [m["text"] for m in receipt["sent"]] == ["第一条", "第二条\n明细", "第三条"]
    assert len(sleeps) == 2
    assert all(0.6 * 0.4 <= s <= 0.6 * 2.4 for s in sleeps)
    assert sleeps[0] != sleeps[1]

    # 2) 中途被骑手插话 / 人工接管改变 turn_version：第 1 条后立刻截断停发
    cid2 = "demo-r002"
    ch2 = WebChannel(store, ws, config={"bubble_delay": 0.5})
    ch2.turn_version = store.turn_version(cid2)
    sleeps2: list[float] = []
    monkeypatch.setattr(reply_delivery.random, "uniform", lambda lo, hi: (lo + hi) / 2)

    def interrupt_during_pause(sec: float) -> None:
        sleeps2.append(sec)
        # 在第 1 条与第 2 条之间的停顿窗口触发人工接管，使 turn_version 失效
        store.set_status(cid2, "human")

    monkeypatch.setattr(reply_delivery.time, "sleep", interrupt_during_pause)
    receipt2 = deliver_with_receipt(ch2, cid2, "气泡1<sep>气泡2<sep>气泡3")
    assert receipt2["total"] == 3
    assert receipt2["interrupted"] is True
    assert [m["text"] for m in receipt2["sent"]] == ["气泡1"]
    assert len(sleeps2) == 1 and 0.5 * 0.4 <= sleeps2[0] <= 0.5 * 2.4  # 第 2 条被拒绝后立即 break，绝不继续停顿发第 3 条
    assert [m["text"] for m in store.messages(cid2) if m["role"] == "agent"] == ["气泡1"]

    # 3) 显式 delay=0 覆盖配置，deliver_text 按 <sep> 拆条、保留无 <sep> 的单条多行气泡
    cid3 = "demo-r003"
    ch3 = WebChannel(store, ws, config={"bubble_delay": 2.0})
    sleeps3: list[float] = []
    monkeypatch.setattr(reply_delivery.time, "sleep", sleeps3.append)
    sent3 = deliver_text(ch3, cid3, "快发一<sep>快发二", role="human", delay=0)
    assert [m["text"] for m in sent3] == ["快发一", "快发二"]
    assert all(m["role"] == "human" for m in sent3)
    assert sleeps3 == []

    single_multiline = deliver_text(ch3, cid3, "站点地址：\n杭州东站西广场", role="human")
    assert [m["text"] for m in single_multiline] == ["站点地址：\n杭州东站西广场"]
    assert sleeps3 == []


def test_deliver_with_receipt_compat_mock_channel_without_send_one_text():
    class LegacyMockChannel:
        name = "legacy"

        def __init__(self):
            self.calls = []

        def send_text(self, contact_id: str, text: str):
            self.calls.append((contact_id, text))
            return [{"text": b} for b in split_bubbles(text)]

    ch = LegacyMockChannel()
    receipt = deliver_with_receipt(ch, "r1", "一<sep>二", delay=0)
    assert receipt == {"sent": [{"text": "一"}, {"text": "二"}], "total": 2, "interrupted": False}
    assert ch.calls == [("r1", "一<sep>二")]

    class VoidMockChannel:
        def __init__(self):
            self.calls = []

        def send_text(self, contact_id: str, text: str):
            self.calls.append((contact_id, text))

    vch = VoidMockChannel()
    assert deliver_with_receipt(vch, "r2", "你好", delay=0) == {"sent": [], "total": 1, "interrupted": False}
    assert vch.calls == [("r2", "你好")]


def test_channels_adapter_primitives_registry_and_send_message_bubbles(tmp_path, monkeypatch):
    ws = _workspace(tmp_path)
    store = Store(":memory:")
    ch = WebChannel(store, ws, config={"bubble_delay": 5.0})
    ch.meta = {"agent_id": "xiaoqi"}
    ch.turn_version = store.turn_version("demo-r001")

    monkeypatch.setattr(reply_delivery.time, "sleep", lambda _: (_ for _ in ()).throw(AssertionError("不应触发 sleep")))

    # send_one_text 是纯单条原语：不拆 <sep> / 换行，不 sleep
    one = ch.send_one_text("demo-r001", "原文保留<sep>不拆\n行")
    assert one is not None and one["text"] == "原文保留<sep>不拆\n行"
    assert one["meta"] == {"agent_id": "xiaoqi"}

    # turn_version 失效时 send_one_text 返回 None
    store.assign("demo-r001", "laozhan")
    assert ch.send_one_text("demo-r001", "过期消息") is None

    # send_text 走统一投递层拆气泡
    ch_fast = WebChannel(store, ws, config={"bubble_delay": 0})
    sent = ch_fast.send_text("demo-r002", "第一段<sep>第二段第一行\n第二段第二行")
    assert [m["text"] for m in sent] == ["第一段", "第二段第一行\n第二段第二行"]

    # send_message 工具气泡计数遵循 split_bubbles（含 <sep> 时保留气泡内换行不误加计数）
    ctx = ToolContext(ws, store, {"web": ch_fast}, contact_id="demo-r002")
    res = call_tool(ctx, "send_message", {"text": "收到<sep>清单：\n1. 身份证\n2. 电动车"})
    assert res["ok"] is True and res["result"]["bubbles"] == 2

    # register_channel / build_channels
    class DummyChannel(WebChannel):
        name = "dummy"

    monkeypatch.setitem(CHANNELS, "web", WebChannel)
    try:
        register_channel("dummy", DummyChannel)
        built = build_channels(store, ws, {"bubble_delay": 0}, role="human")
        assert set(built) >= {"web", "dummy"}
        assert isinstance(built["dummy"], DummyChannel) and built["dummy"].role == "human"
    finally:
        CHANNELS.pop("dummy", None)


def test_staff_examples_path_and_bm25_removed(tmp_path):
    ws = _workspace(tmp_path)
    staff = Staff(ws.root)
    assert not hasattr(staff, "retrieve_examples")
    assert staff.examples_path("xiaoqi") is None  # v0 无 examples.jsonl
    assert staff.examples_path("nonexistent") is None

    staff.publish_version(
        "xiaoqi",
        version="v1",
        persona_md="人设",
        examples=[{"id": "1", "messages": [{"role": "user", "content": "有车吗"}, {"role": "assistant", "content": "有"}]}],
    )
    assert staff.examples_path("xiaoqi") is None  # active_version 仍是 v0
    v1_path = staff.examples_path("xiaoqi", version="v1")
    assert v1_path is not None and v1_path.is_file() and v1_path.name == "examples.jsonl"

    staff.update("xiaoqi", {"active_version": "v1"})
    assert staff.examples_path("xiaoqi") == v1_path


def test_persona_and_prompt_sep_alignment():
    from core.agent_registry import DEFAULT_PERSONA
    from core.prompt.system_prompt.general_agent_instruction import ENVIRONMENT_EXTERNAL_PROMPT
    from core.tools import load_tools

    xiaoqi_persona = (ROOT / "examples" / "workspace" / "agents" / "xiaoqi" / "versions" / "v0" / "persona.md").read_text(encoding="utf-8")
    laozhan_persona = (ROOT / "examples" / "workspace" / "agents" / "laozhan" / "versions" / "v0" / "persona.md").read_text(encoding="utf-8")
    send_tool = load_tools()["send_message"]

    for text in (
        DEFAULT_PERSONA,
        xiaoqi_persona,
        laozhan_persona,
        ENVIRONMENT_EXTERNAL_PROMPT,
        send_tool.description,
        send_tool.parameters["properties"]["text"]["description"],
    ):
        assert "<sep>" in text
        for legacy_phrase in ("分几行", "每行会作为", "一行一件事", "兼容按换行"):
            assert legacy_phrase not in text
