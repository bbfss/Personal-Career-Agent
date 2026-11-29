"""统一出站投递层（reply_delivery）、渠道适配器（channels_adapter）与员工版本路径（staff）单测。"""

from __future__ import annotations

import shutil
from pathlib import Path

from core import reply_delivery
from core.channels_adapter import CHANNELS, WebChannel, build_channels, register_channel
from core.reply_delivery import (
    auto_split_enabled,
    compute_bubble_delay,
    deliver_text,
    deliver_with_receipt,
    humanize_ai_bubbles,
    normalize_bubble_sep,
    split_bubbles,
)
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
    # 示例工作区自带 v0 脱敏黄金示范库；版本切换后仍严格按激活版本隔离
    v0_path = staff.examples_path("xiaoqi")
    assert v0_path is not None and v0_path.is_file() and v0_path.name == "examples.jsonl"
    assert staff.examples_path("nonexistent") is None

    staff.publish_version(
        "xiaoqi",
        version="v1",
        persona_md="人设",
        examples=[{"id": "1", "messages": [{"role": "user", "content": "有车吗"}, {"role": "assistant", "content": "有"}]}],
    )
    assert staff.examples_path("xiaoqi") == v0_path  # active_version 仍是 v0
    v1_path = staff.examples_path("xiaoqi", version="v1")
    assert v1_path is not None and v1_path.is_file() and v1_path != v0_path

    staff.update("xiaoqi", {"active_version": "v1"})
    assert staff.examples_path("xiaoqi") == v1_path


def test_humanize_ai_bubbles_and_api_llm_fallback(monkeypatch):
    # 1) 显式 <sep>（含大小写/空格变体）原样尊重模型边界，绝不二次误拆
    assert normalize_bubble_sep("第一条<SEP>第二条< sep />第三条") == "第一条<sep>第二条<sep>第三条"
    explicit = "第一条<SEP>地址：\n文三路88号\n带身份证就行"
    assert split_bubbles(humanize_ai_bubbles(explicit)) == ["第一条", "地址：\n文三路88号\n带身份证就行"]

    # 2) 无 <sep> 但含空行分段（\n\n）：拆成多气泡，同时保留段内单换行
    two_paras = "这边西湖站和滨江站都在招：\n西湖站：文三路88号\n滨江站：网商路699号\n\n你平时离哪边近点呀？"
    assert split_bubbles(humanize_ai_bubbles(two_paras)) == [
        "这边西湖站和滨江站都在招：\n西湖站：文三路88号\n滨江站：网商路699号",
        "你平时离哪边近点呀？",
    ]
    # 冒号标题头后的空行（如“站点地址：\n\n文三路88号”）不误拆
    colon_header = "站点地址：  \r\n\r\n\r\n文三路88号\n带身份证原件就行"
    assert humanize_ai_bubbles(colon_header) == "站点地址：  \n\n\n文三路88号\n带身份证原件就行"

    # 3) 仅有单换行（无空行）：视为结构化单气泡，绝不误拆
    single_nl = "西湖站信息：\n地址：文三路88号\n明天上午十点过来就行"
    assert humanize_ai_bubbles(single_nl) == single_nl

    # 4) 纯单段长句（无 <sep>、无换行）：按完整句界自然拆分，保留原文事实不改写
    wall = "你好呀，我是小骑。你在哪个城市哪个区呢？我帮你看附近有哪些站点在招人"
    wall_bubbles = split_bubbles(humanize_ai_bubbles(wall))
    assert len(wall_bubbles) == 2
    assert "".join(wall_bubbles) == wall

    long_three = "哈哈没事的，好多骑手都是从零开始跑的。刚进站一般都会有老骑手带着熟悉流程和路线，跑两天就顺手了。你先说说你在哪个区，我帮你看附近站点？"
    long_bubbles = split_bubbles(humanize_ai_bubbles(long_three, max_bubbles=4))
    assert 2 <= len(long_bubbles) <= 3
    assert long_bubbles[-1].endswith("？")
    assert "".join(long_bubbles) == long_three

    # 5) 短句、URL、小数点、引号内标点不误拆
    assert humanize_ai_bubbles("在的哈，你说") == "在的哈，你说"
    assert humanize_ai_bubbles("健康证需要入职前办好，去疾控中心体检就行") == "健康证需要入职前办好，去疾控中心体检就行"
    with_url = "高德定位发你了 https://uri.amap.com/marker?position=120.1,30.2&name=西湖站 到了打我电话"
    assert split_bubbles(humanize_ai_bubbles(with_url)) == [with_url]
    with_decimal = "目前参考单价大概 6.5 到 8.5 元一单，具体按站点时段算。你平时想跑白天还是晚班呀？"
    dec_bubbles = split_bubbles(humanize_ai_bubbles(with_decimal))
    assert len(dec_bubbles) == 2 and "6.5 到 8.5" in dec_bubbles[0]

    # 6) 开关控制：PCA_AUTO_SPLIT_BUBBLES 与 config["auto_split_bubbles"]
    monkeypatch.delenv("PCA_AUTO_SPLIT_BUBBLES", raising=False)
    assert auto_split_enabled() is True
    assert auto_split_enabled({"auto_split_bubbles": False}) is False
    monkeypatch.setenv("PCA_AUTO_SPLIT_BUBBLES", "0")
    assert auto_split_enabled() is False
    assert auto_split_enabled({"auto_split_bubbles": True}) is True


def test_agent_loop_auto_splits_api_llm_reply_without_sep(tmp_path, monkeypatch):
    from core import agent_loop, llm

    # 1) 模拟模型忘了调 send_message 直接输出纯文本 -> 走打回重跑机制带上 reason（且保留 tools），重试后通过 send_message 成功发出
    ws = _workspace(tmp_path)
    store = Store(":memory:")
    ch = WebChannel(store, ws, config={"bubble_delay": 0})
    cid = "demo-r001"
    store.add_message(cid, "customer", "请问你们有哪些地区岗位啊")

    seen_calls: list[dict] = []
    scripted = iter([
        {
            "role": "assistant",
            "content": "哈喽，在的呀。这边好几个区域都有站点在招，你平时住哪个城市哪一片？我直接帮你查离你近的",
        },
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {
                    "id": "sm-retry-1",
                    "type": "function",
                    "function": {
                        "name": "send_message",
                        "arguments": (
                            '{"messages":['
                            '{"text":"哈喽，在的呀","pause":"none"},'
                            '{"text":"这边好几个区域都有站点在招，你平时住哪个城市哪一片？我直接帮你查离你近的","pause":"brief"}'
                            '],"continuing":false}'
                        ),
                    },
                }
            ],
        },
    ])

    def fake_chat_retry(messages, tools=None, **kw):
        seen_calls.append({"messages": list(messages), "tools": tools})
        return next(scripted)

    monkeypatch.setattr(llm, "chat", fake_chat_retry)
    ctx = ToolContext(ws, store, {"web": ch}, contact_id=cid, config={"bubble_delay": 0})
    res = agent_loop.run_turn(ctx, cid, force=True)
    assert res["ok"] is True
    assert len(seen_calls) == 2
    assert seen_calls[1]["tools"] is not None
    assert "未调用 send_message 工具" in seen_calls[1]["messages"][-1]["content"]
    assert [m["text"] for m in res["messages"]] == [
        "哈喽，在的呀",
        "这边好几个区域都有站点在招，你平时住哪个城市哪一片？我直接帮你查离你近的",
    ]

    # 2) 打回 1 轮后仍拒不调用 send_message -> 严格报错，不静默发送裸纯文本
    cid_fail = "demo-r002"
    store.add_message(cid_fail, "customer", "请问有哪些站点")
    monkeypatch.setattr(llm, "chat", lambda *a, **kw: {"role": "assistant", "content": "还是直接吐裸文本"})
    res_fail = agent_loop.run_turn(ToolContext(ws, store, {"web": ch}, contact_id=cid_fail, config={"bubble_delay": 0}), cid_fail, force=True)
    assert res_fail["ok"] is False and "未调用 send_message" in res_fail["error"]
    assert [m for m in store.messages(cid_fail) if m["role"] == "agent"] == []

    # 3) 过程应声 continuing=true -> 调工具 -> 终态回复 continuing=false（零额外往返）；仅发 continuing=true 后停手会打回
    cid_cont = "demo-r003"
    store.add_message(cid_cont, "customer", "帮我查下上城站名额")
    cont_calls: list[list[dict]] = []
    cont_script = iter([
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {
                    "id": "sm-ack",
                    "type": "function",
                    "function": {
                        "name": "send_message",
                        "arguments": '{"messages":[{"text":"稍等哈，我帮你查下实时名额","pause":"none"}],"continuing":true}',
                    },
                }
            ],
        },
        # 忘记调用 continuing=false 直接吐纯文本 -> 被打回并提示上一轮只发了 continuing=true
        {"role": "assistant", "content": "查到了，上城站还有名额"},
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {
                    "id": "sm-final",
                    "type": "function",
                    "function": {
                        "name": "send_message",
                        "arguments": (
                            '{"messages":['
                            '{"text":"查到了哈，上城站目前还有名额","pause":"none"},'
                            '{"text":"你平时想跑全职还是兼职呀？","pause":"natural"}'
                            '],"continuing":false}'
                        ),
                    },
                }
            ],
        },
    ])
    monkeypatch.setattr(llm, "chat", lambda messages, tools=None, **kw: cont_calls.append(list(messages)) or next(cont_script))
    res_cont = agent_loop.run_turn(ToolContext(ws, store, {"web": ch}, contact_id=cid_cont, config={"bubble_delay": 0}), cid_cont, force=True)
    assert res_cont["ok"] is True
    assert len(cont_calls) == 3
    assert "continuing=true" in cont_calls[2][-1]["content"]
    assert [m["text"] for m in res_cont["messages"]] == [
        "稍等哈，我帮你查下实时名额",
        "查到了哈，上城站目前还有名额",
        "你平时想跑全职还是兼职呀？",
    ]

    # 4) 验证结构化 pause 档位（none=0s / brief≈1.0s / natural≈1.5s）精确生效
    from core import reply_delivery

    slept: list[float] = []
    monkeypatch.setattr(reply_delivery.time, "sleep", slept.append)
    monkeypatch.setattr(reply_delivery.random, "uniform", lambda a, b: 1.0)
    ch_paced = WebChannel(store, ws, config={"bubble_delay": 0.8, "bubble_delay_jitter": 0.0})
    cid_pace = "demo-r004"
    receipt = reply_delivery.deliver_bubbles_with_receipt(
        ch_paced,
        cid_pace,
        [
            {"text": "第一条立刻发", "pause": "none"},
            {"text": "第二条零停顿", "pause": "none"},
            {"text": "第三条短停顿", "pause": "brief"},
            {"text": "第四条自然停顿", "pause": "natural"},
        ],
    )
    assert len(receipt["sent"]) == 4 and receipt["interrupted"] is False
    assert len(slept) == 2 and slept[1] > slept[0] > 0

    # 5) 关闭 require_send_message 时保留纯文本自动拆气泡兜底能力（供无工具旧模型/离线模式使用）
    cid_legacy = "demo-r005"
    store.add_message(cid_legacy, "customer", "请问有哪些站点")
    monkeypatch.setattr(
        llm,
        "chat",
        lambda *a, **kw: {
            "role": "assistant",
            "content": "哈喽，在的呀。这边好几个区域都有站点在招，你平时住哪个城市哪一片？我直接帮你查离你近的",
        },
    )
    ctx_legacy = ToolContext(ws, store, {"web": ch}, contact_id=cid_legacy, config={"bubble_delay": 0, "require_send_message": False})
    res_legacy = agent_loop.run_turn(ctx_legacy, cid_legacy, force=True)
    assert res_legacy["ok"] is True and len(res_legacy["messages"]) >= 2


def test_persona_and_prompt_sep_alignment():
    from core.agent_registry import DEFAULT_PERSONA
    from core.prompt.pre_turn_context.reply_rhythm import render_reply_rhythm_directive
    from core.prompt.system_prompt.general_agent_instruction import (
        ENVIRONMENT_EXTERNAL_PROMPT,
        TALK_EXTERNAL_PROMPT,
    )
    from core.tools import load_tools

    xiaoqi_persona = (ROOT / "examples" / "workspace" / "agents" / "xiaoqi" / "versions" / "v0" / "persona.md").read_text(encoding="utf-8")
    laozhan_persona = (ROOT / "examples" / "workspace" / "agents" / "laozhan" / "versions" / "v0" / "persona.md").read_text(encoding="utf-8")
    wiki_style = (ROOT / "examples" / "workspace" / "wiki" / "沟通话术与红线.md").read_text(encoding="utf-8")
    send_tool = load_tools()["send_message"]
    rhythm = render_reply_rhythm_directive()

    # 模型可见的全部提示词、人设、话术与工具定义中均彻底移除 <sep> 规则，统一约定 send_message 结构化气泡数组
    for text in (
        DEFAULT_PERSONA,
        xiaoqi_persona,
        laozhan_persona,
        wiki_style,
        TALK_EXTERNAL_PROMPT,
        ENVIRONMENT_EXTERNAL_PROMPT,
        rhythm,
        send_tool.description,
    ):
        assert "<sep>" not in text
        for legacy_phrase in ("分几行", "每行会作为", "一行一件事", "兼容按换行", "一般不需要再调 send_message"):
            assert legacy_phrase not in text

    for text in (DEFAULT_PERSONA, xiaoqi_persona, laozhan_persona, ENVIRONMENT_EXTERNAL_PROMPT, rhythm):
        assert "send_message" in text and "messages" in text
    assert send_tool.name == "send_message" and "messages" in send_tool.description
    assert send_tool.parameters["required"] == ["messages"]
    item_props = send_tool.parameters["properties"]["messages"]["items"]["properties"]
    assert item_props["pause"]["enum"] == ["none", "brief", "natural"]
