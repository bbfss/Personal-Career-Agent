import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from data import cli as data_cli  # noqa: E402
from data.persona import pick_examples, style_stats  # noqa: E402
from data.score import (  # noqa: E402
    DEFAULT_INTENTS_PATH,
    build_system_prompt,
    load_intents,
    score_one,
    summarize_new_intents,
)


class FakeLLM:
    def __init__(self, responses):
        self._responses = list(responses)
        self.calls: list[list[dict]] = []
        self.usage = {"requests": 0, "cache_hits": 0, "prompt_tokens": 0, "completion_tokens": 0}

    def chat_json(self, messages: list[dict], max_tokens: int = 800, temperature: float = 0.2) -> dict:
        self.calls.append(messages)
        self.usage["requests"] += 1
        item = self._responses.pop(0)
        return item(messages) if callable(item) else item


def _sample(sid: str = "s1", customer: str = "单价怎么算", reply: str = "这边单价 6 块起步，看片区哈") -> dict:
    return {
        "id": sid,
        "conversation_id": "c1",
        "time": "2026-11-22T10:00",
        "context": [{"role": "customer", "text": customer}],
        "reply": reply,
        "bubbles": 1,
    }


def test_default_intents_file_and_recruitment_prompt():
    intents = load_intents(DEFAULT_INTENTS_PATH)
    assert len(intents) == 22
    assert "打招呼/开场" in intents
    assert "询问单价或收入" in intents
    assert "其他" in intents

    prompt = build_system_prompt(intents)
    assert "已有意图清单" in prompt
    assert "询问单价或收入" in prompt
    assert "add_more_intention" in prompt
    assert "催发货" not in prompt
    assert "要求退款" not in prompt


def test_score_one_selects_existing_intent():
    intents = load_intents(DEFAULT_INTENTS_PATH)
    llm = FakeLLM([{
        "quality": 5,
        "style": 4,
        "situation": "询问单价或收入",
        "add_more_intention": 0,
        "action": "说明基础单价并追问意向片区",
        "has_facts": 1,
        "reason": "直接回答单价并推进",
    }])

    res = score_one(llm, _sample(), intents=intents)

    assert "error" not in res
    assert res["quality"] == 5
    assert res["style"] == 4
    assert res["situation"] == "询问单价或收入"
    assert res["add_more_intention"] == 0 and type(res["add_more_intention"]) is int
    assert res["has_facts"] == 1 and type(res["has_facts"]) is int
    assert res["action"] == "说明基础单价并追问意向片区"
    assert res["reason"] == "直接回答单价并推进"
    assert "询问单价或收入" in llm.calls[0][0]["content"]


def test_score_one_new_intent_sets_add_more_intention():
    intents = ["询问岗位或站点", "其他"]
    llm = FakeLLM([{
        "quality": 5,
        "style": 4,
        "situation": "询问兼职或全职",
        "add_more_intention": 1,
        "action": "说明支持兼职并介绍排班方式",
        "has_facts": 0,
        "reason": "解答兼职问题清晰",
    }])

    res = score_one(llm, _sample(customer="可以只跑周末兼职吗", reply="可以呀，周末兼职也能安排"), intents=intents)

    assert "error" not in res
    assert res["situation"] == "询问兼职或全职"
    assert res["add_more_intention"] == 1 and type(res["add_more_intention"]) is int
    assert res["has_facts"] == 0 and type(res["has_facts"]) is int


def test_score_one_flag_compatibility_and_empty_situation_error():
    intents = ["询问押金或费用"]
    llm = FakeLLM([
        # bool True / False
        {
            "quality": 4,
            "style": 3,
            "situation": "询问离职结算",
            "add_more_intention": True,
            "action": "说明离职结算周期",
            "has_facts": False,
            "reason": "答复清晰",
        },
        # string "1" / "0"
        {
            "quality": 5,
            "style": 4,
            "situation": "询问押金或费用",
            "add_more_intention": "0",
            "action": "说明租车押金规则",
            "has_facts": "1",
            "reason": "交代清楚押金",
        },
        # string "true" / "false"
        {
            "quality": 4,
            "style": 4,
            "situation": "询问转站流程",
            "add_more_intention": "TRUE",
            "action": "告知可申请调站",
            "has_facts": "False",
            "reason": "给出可行方案",
        },
        # empty situation -> error sample
        {
            "quality": 4,
            "style": 3,
            "situation": "   ",
            "add_more_intention": 0,
            "action": "正常回复",
            "has_facts": 0,
            "reason": "缺少意图",
        },
        # None situation -> error sample
        {
            "quality": 4,
            "style": 3,
            "situation": None,
            "add_more_intention": 0,
            "action": "正常回复",
            "has_facts": 0,
            "reason": "意图为 null",
        },
    ])

    r1 = score_one(llm, _sample("s1"), intents=intents)
    assert r1["add_more_intention"] == 1 and type(r1["add_more_intention"]) is int
    assert r1["has_facts"] == 0 and type(r1["has_facts"]) is int

    r2 = score_one(llm, _sample("s2"), intents=intents)
    assert r2["add_more_intention"] == 0 and type(r2["add_more_intention"]) is int
    assert r2["has_facts"] == 1 and type(r2["has_facts"]) is int

    r3 = score_one(llm, _sample("s3"), intents=intents)
    assert r3["add_more_intention"] == 1 and type(r3["add_more_intention"]) is int
    assert r3["has_facts"] == 0 and type(r3["has_facts"]) is int

    r4 = score_one(llm, _sample("s4"), intents=intents)
    assert r4["quality"] == 0 and r4["style"] == 0 and "error" in r4

    r5 = score_one(llm, _sample("s5"), intents=intents)
    assert r5["quality"] == 0 and r5["style"] == 0 and "error" in r5


def test_summarize_new_intents_and_persona_examples_with_int_flags():
    samples = [
        {**_sample("s1"), "quality": 5, "style": 4, "situation": "询问兼职或全职", "add_more_intention": 1, "has_facts": 0, "action": "说明兼职规则"},
        {**_sample("s2"), "quality": 5, "style": 4, "situation": "询问兼职或全职", "add_more_intention": 1, "has_facts": 1, "action": "说明兼职排班"},
        {**_sample("s3"), "quality": 4, "style": 4, "situation": "询问离职结算", "add_more_intention": 1, "has_facts": 0, "action": "说明结算时间"},
        {**_sample("s4"), "quality": 5, "style": 5, "situation": "询问单价或收入", "add_more_intention": 0, "has_facts": 1, "action": "说明单价"},
        {**_sample("s5"), "quality": 0, "style": 0, "situation": "坏样本", "add_more_intention": 1, "error": "bad"},
    ]

    summary = summarize_new_intents(samples)
    assert summary == {"询问兼职或全职": 2, "询问离职结算": 1}

    st = style_stats(samples)
    examples = pick_examples(samples, st, limit=10)
    assert all(e["id"] != "s5" for e in examples)
    assert {e["id"]: e["has_facts"] for e in examples} == {"s1": 0, "s2": 1, "s3": 0, "s4": 1}


def test_cli_writes_new_intents_and_preserves_intents_file(tmp_path, monkeypatch):
    raw = tmp_path / "chat.jsonl"
    out = tmp_path / "out"
    intents_file = tmp_path / "intents.txt"
    intents_content = "询问岗位或站点\n询问单价或收入\n其他\n"
    intents_file.write_text(intents_content, encoding="utf-8")

    rows = [
        {"conversation_id": "u1", "time": "2026-11-01 09:00:00", "role": "customer", "text": "周末可以兼职跑吗"},
        {"conversation_id": "u1", "time": "2026-11-01 09:01:00", "role": "staff", "text": "可以呀，这边支持周末兼职"},
        {"conversation_id": "u2", "time": "2026-11-01 10:00:00", "role": "customer", "text": "我只想晚上兼职行不行"},
        {"conversation_id": "u2", "time": "2026-11-01 10:01:00", "role": "staff", "text": "晚班兼职也能安排的"},
        {"conversation_id": "u3", "time": "2026-11-01 11:00:00", "role": "customer", "text": "跑一单多少钱"},
        {"conversation_id": "u3", "time": "2026-11-01 11:01:00", "role": "staff", "text": "基础单价 6 元一单"},
        {"conversation_id": "u4", "time": "2026-11-01 12:00:00", "role": "customer", "text": "中途不干了工资怎么结"},
        {"conversation_id": "u4", "time": "2026-11-01 12:01:00", "role": "staff", "text": "离职按考勤正常结算的"},
    ]
    raw.write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in rows) + "\n", encoding="utf-8")

    def fake_handler(messages: list[dict]) -> dict:
        system = messages[0]["content"]
        user = messages[1]["content"]
        if "对话风格分析师" in system:
            return {"rules": ["语气口语简短"]}
        if "把同类情境合并" in system:
            return {"rules": [{"situation": "询问兼职或全职", "action": "说明支持兼职并确认可跑时段", "count": 2}]}
        if "周末兼职" in user or "晚班兼职" in user:
            return {
                "quality": 5,
                "style": 4,
                "situation": "询问兼职或全职",
                "add_more_intention": "1",
                "action": "说明支持兼职",
                "has_facts": False,
                "reason": "明确答复兼职",
            }
        if "6 元一单" in user:
            return {
                "quality": 5,
                "style": 3,
                "situation": "询问单价或收入",
                "add_more_intention": 0,
                "action": "告知基础单价",
                "has_facts": 1,
                "reason": "直接报价",
            }
        return {
            "quality": 4,
            "style": 4,
            "situation": "询问离职结算",
            "add_more_intention": True,
            "action": "说明按考勤结算",
            "has_facts": "0",
            "reason": "打消结算顾虑",
        }

    fake_llm = FakeLLM([fake_handler] * 10)
    monkeypatch.setattr(data_cli, "LLM", lambda cache_dir: fake_llm)

    rc = data_cli.main([
        "--input", str(raw),
        "--out", str(out),
        "--intents", str(intents_file),
        "--workers", "1",
    ])
    assert rc == 0

    # intents 文件绝不被自动改写
    assert intents_file.read_text(encoding="utf-8") == intents_content

    # new_intents.json 和 report.json 正确汇总
    new_intents = json.loads((out / "new_intents.json").read_text(encoding="utf-8"))
    assert new_intents == {"询问兼职或全职": 2, "询问离职结算": 1}

    report = json.loads((out / "report.json").read_text(encoding="utf-8"))
    assert report["new_intents"] == {"询问兼职或全职": 2, "询问离职结算": 1}
    assert report["score_errors"] == 0
    assert report["sft_candidates"] == 3  # has_facts=1 的单价样本被排除

    sft_rows = [json.loads(line) for line in (out / "sft_candidates.jsonl").read_text(encoding="utf-8").splitlines() if line]
    assert len(sft_rows) == 3
    assert all("6 元一单" not in r["messages"][-1]["content"] for r in sft_rows)

    scored_rows = [json.loads(line) for line in (out / "samples.jsonl").read_text(encoding="utf-8").splitlines() if line]
    assert all(isinstance(r["add_more_intention"], int) and not isinstance(r["add_more_intention"], bool) for r in scored_rows)
    assert all(isinstance(r["has_facts"], int) and not isinstance(r["has_facts"], bool) for r in scored_rows)
