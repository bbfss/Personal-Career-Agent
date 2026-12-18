"""Phase 1 离线对照实验引擎单元测试（纯离线、无外部模型依赖）。"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
import json
from pathlib import Path

from data.ingest import CUSTOMER, STAFF, Message
from scripts.contrastive_examples_exp import (
    FoldRetriever,
    LLMCallResult,
    audit_rider_independence,
    build_counterfactual_probes,
    build_generator_whitelist_input,
    build_replay_messages,
    build_turn_ledger,
    extract_action_facts,
    generate_ai_comparison,
    judge_pair_swapped,
    mask_pair_slots,
    render_example_projection,
    summarize_experiment,
    write_blind_review_pack,
)


def _sample_messages() -> list[Message]:
    t0 = datetime(2026, 7, 1, 10, 0, tzinfo=timezone.utc)
    return [
        Message("CONV_1", t0, CUSTOMER, "有宿舍吗？单价大概怎么算？", False),
        Message("CONV_1", t0 + timedelta(seconds=20), STAFF, "目前在哪个区域啊", False),
        Message("CONV_1", t0 + timedelta(seconds=35), STAFF, "方便发个位置就近安排", False),
        Message("CONV_1", t0 + timedelta(minutes=10), CUSTOMER, "我在厚街，雨衣怎么弄", False),
        Message("CONV_1", t0 + timedelta(minutes=11), STAFF, "雨衣点外卖下单30块钱左右，跑单10天我给你报销", False),
        Message("CONV_1", t0 + timedelta(minutes=20), CUSTOMER, "好的谢谢", False),
        Message("CONV_1", t0 + timedelta(minutes=21), STAFF, "好", False),
        Message("CONV_2", t0, CUSTOMER, "明天上午面试要带什么材料呀", False),
        Message("CONV_2", t0 + timedelta(seconds=30), STAFF, "身份证就好了", False),
    ]


def test_ledger_lossless_and_independence_audit():
    msgs = _sample_messages()
    audit = audit_rider_independence(msgs)
    assert audit["conversation_count"] == 2
    assert audit["independent_verified"] is True

    ledger = build_turn_ledger(msgs)
    # CONV_1 有 3 个员工回合（其中“好”被标为 trivial_ack_only），CONV_2 有 1 个员工回合
    assert len(ledger) == 4
    statuses = [e["status"] for e in ledger]
    assert statuses == ["pending", "pending", "excluded", "pending"]
    assert ledger[0]["human_reply"] == ["目前在哪个区域啊", "方便发个位置就近安排"]
    assert ledger[2]["reason"] == "trivial_ack_only"


def test_whitelist_isolation_never_leaks_human_reply_or_evidence():
    entry = build_turn_ledger(_sample_messages())[1]
    seen_prompts: list[str] = []

    def mock_extract(messages, temp, max_tok):
        return LLMCallResult(json.dumps({
            "actions": [{"verb": "告知", "object": "雨衣报销规则", "basis": "observed"}],
            "reference_facts": [{
                "subject": "雨衣报销",
                "predicate": "报销条件与金额",
                "value": "外卖下单约30元，跑单满10天可报销",
                "qualifier": None,
                "source": "human_reply",
            }],
            "is_substantive": True,
        }, ensure_ascii=False))

    extracted = extract_action_facts(entry, mock_extract)
    # 无真实工具事件时 observed 自动降级为 claimed
    assert extracted["actions"][0]["basis"] == "claimed"

    wl = build_generator_whitelist_input(extracted)
    wl_str = json.dumps(wl, ensure_ascii=False)
    assert "human_reply" not in wl
    assert "雨衣点外卖下单30块钱左右，跑单10天我给你报销" not in wl_str
    assert "evidence" not in wl_str

    def mock_gen(messages, temp, max_tok):
        seen_prompts.append(messages[1]["content"])
        return LLMCallResult(json.dumps({
            "bubbles": ["您好，您可以自行通过外卖下单购买30元左右的雨衣，跑单满10天后联系我为您报销。"]
        }, ensure_ascii=False))

    paired = generate_ai_comparison(extracted, mock_gen)
    assert paired["status"] == "pair"
    assert "我给你报销" not in seen_prompts[0]


def test_slot_masking_and_replay_group_alignment():
    comp = ["您好，明天上午10点到场即可，雨衣约30块钱，7月2日开始算。"]
    staff = ["明天上午10点过来哈", "雨衣30块钱左右，7月2日算起"]
    m_comp, m_staff, mapping = mask_pair_slots(comp, staff)
    assert "[时间]" in m_comp[0] and "[时间]" in m_staff[0]
    assert "[金额]" in m_comp[0] and "[金额]" in m_staff[1]
    assert "[日期]" in m_comp[0] and "[日期]" in m_staff[1]
    assert mapping

    ledger = build_turn_ledger(_sample_messages())
    e1, e2 = ledger[0], ledger[1]
    e1["actions"] = [{"verb": "询问", "object": "所在区域", "basis": "communicative"}]
    e1["ai_reply"] = ["您好，请问您目前在哪个区域？"]
    e1["status"] = "pair"
    e2["actions"] = [{"verb": "告知", "object": "雨衣报销", "basis": "communicative"}]
    e2["ai_reply"] = ["您好，雨衣约30元满10天可报销。"]
    e2["status"] = "pair"

    # B 组与 C 组正例投影完全一致，C 组仅在 staff 前追加 comparison；D 组错配 comparison
    _, proj_b = build_replay_messages("B", ledger[3], [e1, e2])
    _, proj_c = build_replay_messages("C", ledger[3], [e1, e2])
    _, proj_d = build_replay_messages("D", ledger[3], [e1, e2])
    assert len(proj_b) == len(proj_c) == len(proj_d) == 2
    assert "comparison" not in proj_b[0]
    assert proj_b[0]["staff"] == proj_c[0]["staff"]
    assert proj_b[0]["rider"] == proj_c[0]["rider"]
    assert proj_b[0]["action"] == proj_c[0]["action"]
    assert list(proj_c[0].keys())[-1] == "staff"  # staff 永远置底
    assert proj_d[0]["comparison"] == proj_c[1]["comparison"]
    assert proj_d[1]["comparison"] == proj_c[0]["comparison"]


def test_fold_retriever_swap_judge_and_summary(tmp_path: Path):
    ledger = build_turn_ledger(_sample_messages())
    for e in ledger:
        if e["status"] == "pending":
            e["status"] = "pair"
            e["ai_reply"] = ["您好，请问您方便提供更多信息吗？"]
            e["actions"] = [{"verb": "回应", "object": "骑手咨询", "basis": "communicative"}]
            e["reference_facts"] = [{"subject": "测试", "predicate": "说明", "value": "满10天报销30元", "qualifier": None}]

    def fake_embed(texts: list[str]) -> list[list[float]]:
        return [[1.0 if "雨衣" in t else 0.2, 1.0 if "身份证" in t else 0.2, 0.5] for t in texts]

    train = [e for e in ledger if e["rider_group"] == "CONV_1" and e["status"] == "pair"]
    test = [e for e in ledger if e["rider_group"] == "CONV_2" and e["status"] == "pair"]
    retriever = FoldRetriever(train, fake_embed)
    hits = retriever.retrieve(test[0]["query"], top_k=3, min_score=0.45)
    assert len(hits) >= 1
    assert all(e["rider_group"] != "CONV_2" for _, e in hits)

    probes = build_counterfactual_probes(test, retriever, max_probes=2)
    assert len(probes) == 1
    assert probes[0]["new_required_tokens"]

    # 交换顺序一致才判胜，否则判 tie
    calls = {"n": 0}

    def mock_judge(messages, temp, max_tok):
        calls["n"] += 1
        # 第一次 X 在左赢，第二次 X 在右赢 -> 严格一致判定 X 胜
        w = "left" if calls["n"] == 1 else "right"
        return LLMCallResult(json.dumps({
            "left_ok": True, "right_ok": True, "winner": w, "style_winner": w, "reason": "更自然"
        }, ensure_ascii=False))

    j = judge_pair_swapped(test[0], train, ["身份证就行"], ["您好，请携带身份证。"], mock_judge)
    assert j["winner"] == "X" and j["consistent"] is True

    replays = [
        {
            "id": test[0]["id"], "rider_group": "CONV_2", "group": "B", "injected_count": 1,
            "example_ids": [train[0]["id"]], "scores": [0.9], "bubbles": ["您好，带身份证即可。"],
            "prompt_tokens": 500, "completion_tokens": 20, "cached_tokens": 200, "latency_ms": 900,
            "example_unique_nums": ["30"], "comparison_ref_text": "您好，请问您方便提供更多信息吗？",
        },
        {
            "id": test[0]["id"], "rider_group": "CONV_2", "group": "C", "injected_count": 1,
            "example_ids": [train[0]["id"]], "scores": [0.9], "bubbles": ["带身份证就行"],
            "prompt_tokens": 600, "completion_tokens": 15, "cached_tokens": 200, "latency_ms": 950,
            "example_unique_nums": ["30"], "comparison_ref_text": "您好，请问您方便提供更多信息吗？",
        },
    ]
    summary = summarize_experiment(
        ledger, replays, [], [{**j, "comparison": "C_vs_B", "id": test[0]["id"], "rider_group": "CONV_2", "injected_count": 1}],
        audit_rider_independence(_sample_messages()),
    )
    assert summary["blind_judgements"]["C_vs_B"]["rider_equal_weighted_net_win_rate"] == 1.0
    pack = tmp_path / "blind.md"
    write_blind_review_pack(pack, ledger, replays, sample_n=2)
    assert "选项 1" in pack.read_text(encoding="utf-8")


# ---- Phase 2 生产模块单测（core/contrastive_examples + proposing + prompt + agent_loop） ----

def test_prod_contrastive_enrichment_projection_and_prompt(tmp_path: Path):
    from core import agent_loop, contrastive_examples as ce
    from core.agent_registry import Staff
    from core.prompt.pre_turn_context.agent_turn_context_builder import (
        CONTRASTIVE_EXAMPLES_HEADER,
        is_trivial_query,
        render_turn_context,
        retrieve_golden_examples,
    )
    from core.prompt.system_prompt.general_agent_instruction import TALK_EXTERNAL_CONTRASTIVE_PROMPT
    from core.store import Store
    from core.tools import ToolContext
    from core.workspace import Workspace

    # 1. 口语收尾词过滤（Phase 1 实测暴露的 "好的谢了哈"）
    assert is_trivial_query("好的谢了哈") is True
    assert is_trivial_query("谢了哈") is True
    assert is_trivial_query("工资怎么算") is False

    # 2. 离线构造：白名单隔离 + 数字质检 + 槽位对称脱敏
    seen_inputs: list[str] = []

    def stub_llm(messages: list[dict]) -> dict:
        seen_inputs.append(messages[-1]["content"])
        if "动作卡" in messages[0]["content"]:
            return {
                "role": "assistant",
                "content": json.dumps({
                    "actions": [{"verb": "告知", "object": "装备报销", "basis": "communicative"}],
                    "reference_facts": [{"subject": "雨衣", "predicate": "报销", "value": "30块钱左右，满10天报销", "qualifier": None}],
                    "is_substantive": True,
                }, ensure_ascii=False),
            }
        return {
            "role": "assistant",
            "content": json.dumps({"bubbles": ["您好，雨衣约30块钱左右，满10天可以为您报销。"]}, ensure_ascii=False),
        }

    res = ce.enrich_human_example(
        [{"role": "user", "content": "雨衣怎么弄呀"}],
        "雨衣点外卖30块钱左右<sep>跑满10天给你报销哈",
        stub_llm,
        domain={"customer_label": "客户", "staff_label": "员工"},
    )
    assert res["skip"] is False
    assert res["comparison_source"] == "synthetic_on_policy"
    assert res["comparison"] == ["您好，雨衣约30块钱左右，满10天可以为您报销。"]
    assert res["staff"] == ["雨衣点外卖30块钱左右", "跑满10天给你报销哈"]
    assert "给你报销哈" not in seen_inputs[1]  # 白名单隔离：生成器看不到 human_reply
    # 消息 dict 纯文本降级也能正确解包 content
    assert ce._parse_bubbles({"role": "assistant", "content": "您好，可以的<sep>请发位置"}) == ["您好，可以的", "请发位置"]

    # 纯确认词自动跳过
    assert ce.enrich_human_example([{"role": "user", "content": "好的"}], "好", stub_llm)["skip"] is True

    # 3. 检索投影 + 槽位脱敏 + 精简 System Prompt + 空 persona.md 不回退 DEFAULT_PERSONA
    ws = Workspace(tmp_path / "workspace")
    ws.wiki_dir.mkdir(parents=True)
    store = Store(tmp_path / "test.db")
    staff_reg = Staff(ws.root)
    staff_reg.create({"id": "contrast", "name": "黄金对比例子人格", "persona": ""})
    v2_row = {
        "id": "ex-c1",
        "schema_version": 2,
        "source": "human",
        "action": "告知装备报销",
        "comparison": res["comparison"],
        "staff": res["staff"],
        "comparison_source": "synthetic_on_policy",
        "messages": [
            {"role": "user", "content": "雨衣怎么弄呀"},
            {"role": "assistant", "content": "雨衣点外卖30块钱左右<sep>跑满10天给你报销哈"},
        ],
    }
    staff_reg.write_examples("contrast", "v0", [v2_row])
    ex_path = staff_reg.examples_path("contrast", "v0")
    assert ce.file_has_contrastive_examples(ex_path) is True

    rendered = retrieve_golden_examples(
        ex_path,
        "雨衣怎么弄呀",
        embed_fn=lambda texts: [[1.0, 0.0] for _ in texts],
    )
    assert '"comparison":' in rendered
    assert "[金额]" in rendered  # 金额双侧脱敏
    assert "30块钱" not in rendered
    # staff 永远排在 comparison 之后
    assert rendered.index('"comparison":') < rendered.index('"staff":')

    turn_ctx = render_turn_context("external", current_time="2026-12-01 14:30", golden_examples=rendered)
    assert CONTRASTIVE_EXAMPLES_HEADER in turn_ctx
    assert "严禁把示例中的历史金额/日期/站点或对话阶段/时态带入当前回复" in turn_ctx

    ctx = ToolContext(store=store, workspace=ws)
    staff_reg.save_version("contrast", "v0", {"persona": "旧人设不应被注入"})
    staff_obj = staff_reg.get("contrast", full=True)
    sys_prompt = agent_loop.system_prompt(ctx, "c1", staff_obj, tools=[{"function": {"name": "search_wiki"}}])
    assert TALK_EXTERNAL_CONTRASTIVE_PROMPT not in sys_prompt
    assert "<persona>" not in sys_prompt
    assert "旧人设不应被注入" not in sys_prompt
    assert "你是一位经验丰富的" not in sys_prompt  # 不注入任何 persona 或 DEFAULT_PERSONA


def test_prod_proposing_contrastive_skips_persona_style_and_accepts_v2(tmp_path: Path):
    from core import proposing as p
    from core.agent_registry import Staff
    from core.store import Store
    from core.workspace import Workspace

    ws = Workspace(tmp_path / "workspace")
    ws.wiki_dir.mkdir(parents=True)
    store = Store(tmp_path / "test.db")
    staff_reg = Staff(ws.root)
    staff_reg.create({"id": "c_agent", "name": "对比人格", "persona": ""})

    now = 1_800_000_000
    for cid, q, a in (
        ("c1", "住宿有提供吗？", "有宿舍的<sep>过来就行"),
        ("c2", "住宿环境怎么样？", "有宿舍的<sep>四人间挺干净"),
        ("c3", "好的", "好"),
    ):
        store.add_message(cid, "customer", q, created_at=now)
        msg = store.add_message(cid, "human", a, created_at=now + 5)
        store.upsert_annotation({
            "contact_id": cid, "turn_key": f"human:{msg['id']}", "message_ids": [msg["id"]],
            "source": "human_reply", "persona_id": "c_agent", "persona_version": "v0",
            "sample": {"context": [{"role": "user", "content": q}], "chosen": a, "human_written": True},
            "sample_sha": f"sha-{cid}",
        })

    def map_fn(messages):
        req = json.loads(messages[-1]["content"])
        turns = [t for t in req["turns"] if t["role"] == "staff" and not t["overlap"]]
        return {
            "moves": [{"situation": "询问住宿", "action": "直接确认提供宿舍", "turns": [turns[0]["turn"]]}],
            "style": [{"habit": "喜欢说有宿舍的", "turns": [turns[0]["turn"]]}],
        }

    def cluster_fn(messages):
        req = json.loads(messages[-1]["content"])
        cur = next(iter(req["clusters"]), None)
        return {"items": [
            {"obs_id": r["obs_id"], "cluster_id": cur or "c-move-1", "relation": "same" if cur or i else "distinct"}
            for i, r in enumerate(req["observations"])
        ]}

    def synth_fn(messages):
        req = json.loads(messages[-1]["content"])
        assert req["target"] != "persona_style"  # 对比模式下禁止自动提议 persona_style
        if req["target"] == "playbook_rule":
            return {"situation": "客户询问住宿", "action": "直接确认是否提供宿舍并介绍环境"}
        return {}

    def contrastive_fn(messages):
        if "动作卡" in messages[0]["content"]:
            return json.dumps({
                "actions": [{"verb": "告知", "object": "住宿情况", "basis": "communicative"}],
                "reference_facts": [{"subject": "宿舍", "predicate": "提供", "value": "提供宿舍", "qualifier": None}],
                "is_substantive": True,
            }, ensure_ascii=False)
        return json.dumps({"bubbles": ["您好，我们这边是有提供住宿的，欢迎您过来。"]}, ensure_ascii=False)

    run = p.run_proposals(
        store, ws, "c_agent",
        llm_fn=lambda _: {}, merge_fn=lambda _: {"same": []},
        map_fn=map_fn, cluster_fn=cluster_fn, synth_fn=synth_fn,
        contrastive_fn=contrastive_fn, now=now,
    )
    assert run["status"] == "done", run
    props = store.list_proposals(run_id=run["id"], order="asc")
    targets = [pr["target"] for pr in props]
    assert "persona_style" not in targets
    assert "playbook_rule" in targets
    ex_props = [pr for pr in props if pr["target"] == "example"]
    assert len(ex_props) == 2  # c3 的 "好" 自动跳过
    for ep in ex_props:
        assert ep["title"].startswith("黄金对比例子：")
        assert ep["before_text"] == "您好，我们这边是有提供住宿的，欢迎您过来。"
        assert ep["payload"]["comparison_source"] == "synthetic_on_policy"
        assert ep["payload"]["example"]["schema_version"] == 2
        assert ep["sensitive"] is False

    # 一键全部接受写入 examples.jsonl，且保留完整 v2 字段
    bulk = p.accept_all_proposals(store, ws, persona_id="c_agent", category="example", run_id=run["id"])
    assert len(bulk["accepted"]) == 2
    saved_examples = staff_reg.read_examples("c_agent", "v0")
    assert len(saved_examples) == 2
    assert all(row.get("schema_version") == 2 and row.get("comparison") for row in saved_examples)


def test_online_projection_removes_only_standalone_voice_durations():
    from core.contrastive_examples import render_contrastive_projection

    row = {
        "comparison": ["标准回复"],
        "staff": """6"<sep>第一行
 14"
他说“等一下”
屏幕尺寸是 6″<sep>3''<sep>第二条
6″
4”""",
    }
    assert render_contrastive_projection(row)["staff"] == [
        "第一行\n他说“等一下”\n屏幕尺寸是 6″", "第二条",
    ]
    row["staff"] = ['4"', '14"']
    assert render_contrastive_projection(row)["staff"] == []


def test_online_projection_masks_pay_periods_on_both_sides():
    from core.contrastive_examples import render_contrastive_projection

    amounts = [
        "7000-10000/月", "7000-10000元/月", "6000~8000/月", "300左右/天", "5至7/单", "1500/周",
        "2,500元/月", "1,200-2,500/月", "HK$300", "HK$300-500", "¥299", "￥1,200/月", "$50",
        "1,200至HK$2,500", "USD 1,200–2,500",
    ]
    record = render_contrastive_projection({"comparison": amounts, "staff": amounts})
    assert record["staff"] == record["comparison"] == ["[金额]"] * len(amounts)
