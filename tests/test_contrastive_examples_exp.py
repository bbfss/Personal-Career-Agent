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
