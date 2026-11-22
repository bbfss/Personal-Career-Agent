import json
import sys
from datetime import datetime, timedelta
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from data.cli import main as cli_main  # noqa: E402
from data.ingest import (  # noqa: E402
    BUBBLE_SEP,
    CUSTOMER,
    SFT_SYSTEM,
    STAFF,
    Message,
    char_ngrams,
    dedupe_conversations,
    load_messages,
    minhash_jaccard,
    minhash_signature,
    near_duplicate_replies_stats,
    segment,
)
from data.redact import Redactor  # noqa: E402


def _msg(conv: str, offset_minutes: float, role: str, text: str, *, media: bool = False) -> Message:
    base = datetime(2026, 11, 1, 9, 0, 0)
    return Message(conv, base + timedelta(minutes=offset_minutes), role, text, media=media)


def _assert_sample_schema(sample: dict) -> None:
    for forbidden in ("context", "reply", "bubbles"):
        assert forbidden not in sample
    assert {"id", "conversation_id", "time", "messages"}.issubset(sample)
    msgs = sample["messages"]
    assert len(msgs) >= 3
    assert msgs[0] == {"role": "system", "content": SFT_SYSTEM}
    assert msgs[1]["role"] == "user"
    assert msgs[-1]["role"] == "assistant"


def test_long_time_gap_keeps_context_within_same_conversation():
    messages = [
        _msg("c1", 0, CUSTOMER, "请问还有骑手岗位吗"),
        _msg("c1", 60 * 24 * 3, STAFF, "有的，你打算在哪个片区跑"),  # 隔了 3 天才回复
        _msg("c1", 60 * 24 * 5, CUSTOMER, "海珠区这边"),
        _msg("c1", 60 * 24 * 10, STAFF, "海珠站点正在招"),  # 又隔了 5 天
        # 另一个会话的员工单独发言，不能串用 c1 的上下文
        _msg("c2", 60 * 24 * 10 + 1, STAFF, "你好请问在吗"),
    ]

    samples = segment(messages)

    assert len(samples) == 2
    for s in samples:
        _assert_sample_schema(s)
        assert set(s) == {"id", "conversation_id", "time", "messages"}

    assert samples[0]["conversation_id"] == "c1"
    assert samples[0]["messages"][1:-1] == [{"role": "user", "content": "请问还有骑手岗位吗"}]
    assert samples[0]["messages"][-1] == {"role": "assistant", "content": "有的，你打算在哪个片区跑"}

    assert samples[1]["conversation_id"] == "c1"
    assert samples[1]["messages"][1:-1] == [
        {"role": "user", "content": "请问还有骑手岗位吗"},
        {"role": "assistant", "content": "有的，你打算在哪个片区跑"},
        {"role": "user", "content": "海珠区这边"},
    ]
    assert samples[1]["messages"][-1] == {"role": "assistant", "content": "海珠站点正在招"}


def test_context_takes_exact_last_n_turns_without_char_truncation():
    # 构造超过 N=6 个回合且单条超长（总字数远超旧 1500 字上限）的对话：
    # 倒数 6 个回合为 [C2, C3, S2, C4, S3, C5]，恰好以客户开头，因此完整保留 6 个回合。
    long_pad = "详" * 500
    messages = [
        _msg("c1", 0, CUSTOMER, f"C1-{long_pad}"),
        _msg("c1", 10, STAFF, f"S1-{long_pad}"),
        _msg("c1", 20, CUSTOMER, f"C2-{long_pad}"),
        _msg("c1", 30, CUSTOMER, f"C3-{long_pad}"),  # 间隔 > 2 分钟，不合并
        _msg("c1", 40, STAFF, f"S2-{long_pad}"),
        _msg("c1", 50, CUSTOMER, f"C4-{long_pad}"),
        _msg("c1", 60, STAFF, f"S3-{long_pad}"),
        _msg("c1", 70, CUSTOMER, f"C5-{long_pad}"),
        _msg("c1", 80, STAFF, "S4-最终回复"),
    ]

    samples = segment(messages, max_context_turns=6)
    last = samples[-1]
    _assert_sample_schema(last)

    assert last["messages"][-1]["content"] == "S4-最终回复"
    assert len(last["messages"][1:-1]) == 6
    assert [m["content"].split("-", 1)[0] for m in last["messages"][1:-1]] == ["C2", "C3", "S2", "C4", "S3", "C5"]

    # 自定义 N=3 时正好取最近 3 个回合（倒数 3 个是 [C4, S3, C5]）
    samples_n3 = segment(messages, max_context_turns=3)
    _assert_sample_schema(samples_n3[-1])
    assert len(samples_n3[-1]["messages"][1:-1]) == 3
    assert [m["content"].split("-", 1)[0] for m in samples_n3[-1]["messages"][1:-1]] == ["C4", "S3", "C5"]


def test_context_strips_leading_staff_turns_and_preserves_existing_rules():
    messages = [
        _msg("c1", 0, STAFF, "开场白无客户前置"),  # 前面无客户，不生成样本
        _msg("c1", 5, CUSTOMER, "问一下待遇"),
        _msg("c1", 6, CUSTOMER, "包住吗"),  # 与上一条间隔 1 分钟，合并为同一回合
        _msg("c1", 7, STAFF, "[图片]", media=True),  # 纯媒体占位，不生成样本
        _msg("c1", 12, STAFF, "第一句回复"),
        _msg("c1", 13, STAFF, "第二句补充"),  # 与上一条间隔 1 分钟，合并
        _msg("c1", 20, STAFF, "隔了7分钟的追问"),  # 产生连续员工回合
        _msg("c1", 25, CUSTOMER, "好的我考虑下"),
        _msg("c1", 26, STAFF, "没问题随时联系"),
        # 重复的 [最后一条上下文, 回复] 应去重
        _msg("c2", 0, CUSTOMER, "好的我考虑下"),
        _msg("c2", 1, STAFF, "没问题随时联系"),
    ]

    # max_context_turns=3 在 "没问题随时联系" 前看到的 3 个回合是 [S(第一/二句), S(追问), C(好的我考虑下)]
    # 开头连续的员工回合都应被去掉，只剩客户开头
    samples = segment(messages, merge_minutes=2, max_context_turns=3)

    assert len(samples) == 3
    for s in samples:
        _assert_sample_schema(s)

    assert samples[0]["messages"][1:-1] == [
        {"role": "user", "content": f"问一下待遇{BUBBLE_SEP}包住吗"},
        {"role": "assistant", "content": "[图片]"},
    ]
    assert samples[0]["messages"][-1]["content"] == f"第一句回复{BUBBLE_SEP}第二句补充"

    assert samples[1]["messages"][-1]["content"] == "隔了7分钟的追问"
    assert samples[1]["messages"][1]["role"] == "user"

    assert samples[2]["messages"][-1]["content"] == "没问题随时联系"
    assert samples[2]["messages"][1:-1] == [{"role": "user", "content": "好的我考虑下"}]

    # 若最近 N 个回合全是员工发言（窗口内无客户），不生成样本
    staff_only_window = [
        _msg("c3", 0, CUSTOMER, "在吗"),
        _msg("c3", 10, STAFF, "在的"),
        _msg("c3", 20, STAFF, "请问有什么可以帮您"),
        _msg("c3", 30, STAFF, "还在吗"),
    ]
    samples_c3 = segment(staff_only_window, merge_minutes=2, max_context_turns=2)
    assert [s["messages"][-1]["content"] for s in samples_c3] == ["在的", "请问有什么可以帮您"]


def test_redactor_applies_to_messages_and_preserves_system():
    samples = segment([
        _msg("c1", 0, CUSTOMER, "我叫张三，电话13800138000"),
        _msg("c1", 1, STAFF, "收到张三，加我微信wx_abc12345"),
        _msg("c1", 2, STAFF, "我再发你定位"),
        _msg("c2", 0, CUSTOMER, "有内推吗"),
        _msg("c2", 1, STAFF, "包含敏感词的回复"),
    ])
    redactor = Redactor(names=["张三"], blocked_words=["敏感词"])
    out = redactor.apply(samples)

    assert len(out) == 1
    _assert_sample_schema(out[0])
    assert out[0]["messages"][0] == {"role": "system", "content": SFT_SYSTEM}
    assert out[0]["messages"][1] == {"role": "user", "content": "我叫<姓名>，电话<手机号>"}
    assert out[0]["messages"][-1] == {
        "role": "assistant",
        "content": f"收到<姓名>，加我<账号>{BUBBLE_SEP}我再发你定位",
    }
    assert redactor.counts["丢弃:禁用词"] == 1


def test_cli_supports_max_context_turns_and_drops_session_minutes(tmp_path):
    raw = tmp_path / "chat.jsonl"
    out = tmp_path / "out"
    rows = [
        {"conversation_id": "u1", "time": "2026-11-01 09:00:00", "role": "customer", "text": "问题一"},
        {"conversation_id": "u1", "time": "2026-11-01 09:10:00", "role": "staff", "text": "回答一"},
        {"conversation_id": "u1", "time": "2026-11-01 09:20:00", "role": "customer", "text": "问题二"},
        {"conversation_id": "u1", "time": "2026-11-05 09:30:00", "role": "staff", "text": "回答二"},
    ]
    raw.write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in rows) + "\n", encoding="utf-8")

    rc = cli_main(["--input", str(raw), "--out", str(out), "--no-llm", "--max-context-turns", "3"])
    assert rc == 0
    assert not (out / "sft_candidates.jsonl").exists()

    saved = [json.loads(line) for line in (out / "samples.jsonl").read_text(encoding="utf-8").splitlines() if line]
    assert len(saved) == 2
    for s in saved:
        _assert_sample_schema(s)
    assert [m["content"] for m in saved[1]["messages"][1:-1]] == ["问题一", "回答一", "问题二"]
    assert saved[1]["messages"][-1]["content"] == "回答二"

    examples = [json.loads(line) for line in (out / "examples.jsonl").read_text(encoding="utf-8").splitlines() if line]
    assert examples
    for e in examples:
        _assert_sample_schema(e)

    with pytest.raises(SystemExit):
        cli_main(["--input", str(raw), "--out", str(out), "--no-llm", "--session-minutes", "30"])


def test_dedupe_conversations_minhash_exact_near_distinct_and_union_find(tmp_path):
    # 1. 完全相同的多段（即便时间不同或传入乱序）只留排序靠前的那个
    identical_messages = [
        _msg("card_019", 100, CUSTOMER, "请问海珠站招人吗"),
        _msg("card_019", 101, STAFF, "招的，有健康证吗"),
        _msg("card_003", 0, CUSTOMER, "请问海珠站招人吗"),
        _msg("card_003", 1, STAFF, "招的，有健康证吗"),
        _msg("card_025", 200, CUSTOMER, "请问海珠站招人吗"),
        _msg("card_025", 201, STAFF, "招的，有健康证吗"),
    ]
    kept, pairs = dedupe_conversations(identical_messages)
    assert [m.conversation_id for m in kept] == ["card_003", "card_003"]
    assert pairs == [
        {"kept": "card_003", "dropped": "card_019", "jaccard": 1.0},
        {"kept": "card_003", "dropped": "card_025", "jaccard": 1.0},
    ]

    # 2. 只差一条消息的两段长对话（估计 Jaccard 高于 0.8）合并，且保留消息条数更多的那个（即使 ID 排序靠后）
    long_base = [
        (CUSTOMER, "你好请问广州天河区这边现在还招专送骑手吗"),
        (STAFF, "在招的，天河体育西和珠江新城站点都在招全职骑手"),
        (CUSTOMER, "一单大概多少钱，有没有保底或者新人补贴"),
        (STAFF, "基础单价六块到八块不等，新人首月完成单量有五百元补贴"),
        (CUSTOMER, "需要自己准备电动车和健康证吗，住宿怎么算"),
        (STAFF, "站点可以协助办理健康证，车辆可以租也可以自带，宿舍四人间有空调"),
        (CUSTOMER, "每天大概跑多少个小时，一个月能休息几天"),
        (STAFF, "正常每天在线九到十小时，月休四天排班，高峰期单量很稳"),
    ]
    near_messages = [
        _msg("card_001", idx, role, text) for idx, (role, text) in enumerate(long_base)
    ] + [
        _msg("card_009", idx, role, text) for idx, (role, text) in enumerate(long_base + [(CUSTOMER, "好的我明天上午过去面试")])
    ]
    kept_near, pairs_near = dedupe_conversations(near_messages, threshold=0.8)
    assert sorted({m.conversation_id for m in kept_near}) == ["card_009"]
    assert len(kept_near) == len(long_base) + 1
    assert len(pairs_near) == 1
    assert pairs_near[0]["kept"] == "card_009"
    assert pairs_near[0]["dropped"] == "card_001"
    assert pairs_near[0]["jaccard"] >= 0.8

    # 2b. 三段链式近似重复（并查集合并为一簇，保留消息最多的那段）
    chain_extra_1 = [(CUSTOMER, "好的我明天上午九点过去面试"), (STAFF, "可以的带身份证就行")]
    chain_extra_2 = [(CUSTOMER, "收到请问站点具体门牌号是多少"), (STAFF, "体育西路地铁站出口旁边便利店楼上")]
    chain_msgs = (
        [_msg("chain_a", idx, role, text) for idx, (role, text) in enumerate(long_base)]
        + [_msg("chain_b", idx, role, text) for idx, (role, text) in enumerate(long_base + chain_extra_1)]
        + [_msg("chain_c", idx, role, text) for idx, (role, text) in enumerate(long_base + chain_extra_1 + chain_extra_2)]
    )
    kept_chain, pairs_chain = dedupe_conversations(chain_msgs, threshold=0.8)
    assert sorted({m.conversation_id for m in kept_chain}) == ["chain_c"]
    assert [p["dropped"] for p in pairs_chain] == ["chain_a", "chain_b"]
    assert all(p["kept"] == "chain_c" for p in pairs_chain)

    # 3. 内容完全不同的两段都保留
    distinct_messages = [
        _msg("card_a", 0, CUSTOMER, "请问天河站点专送骑手怎么报名面试"),
        _msg("card_a", 1, STAFF, "带身份证直接到体育西路站点找站长登记就行"),
        _msg("card_b", 0, CUSTOMER, "电动车电池续航不够换电柜怎么收费"),
        _msg("card_b", 1, STAFF, "月卡两百九十九不限次数换电，押金随时可退"),
    ]
    kept_distinct, pairs_distinct = dedupe_conversations(distinct_messages)
    assert sorted({m.conversation_id for m in kept_distinct}) == ["card_a", "card_b"]
    assert pairs_distinct == []

    # 4. 端到端：load_messages 与 CLI 读取目录，report.json 记录 duplicate_conversations 与 near_duplicate_replies
    raw_dir = tmp_path / "cards"
    raw_dir.mkdir()
    base_rows = [
        {"time": "2026-11-01 09:00:00", "role": "customer", "text": "你好请问海珠区站点单价和补贴政策是什么"},
        {"time": "2026-11-01 09:01:00", "role": "staff", "text": "一单六块左右，新人首月满单还有五百补贴"},
    ]
    other_rows = [
        {"time": "2026-11-01 10:00:00", "role": "customer", "text": "电动车租赁和换电怎么算"},
        {"time": "2026-11-01 10:01:00", "role": "staff", "text": "一单六块左右，新人首月满单还有五百补贴！"},
        {"time": "2026-11-01 10:05:00", "role": "customer", "text": "明白"},
        {"time": "2026-11-01 10:06:00", "role": "staff", "text": "好的"},
    ]
    for cid, rows in [
        ("card_003", base_rows),
        ("card_019", base_rows),
        ("card_005", other_rows),
    ]:
        tagged = [{**r, "conversation_id": cid} for r in rows]
        (raw_dir / f"{cid}.jsonl").write_text(
            "\n".join(json.dumps(r, ensure_ascii=False) for r in tagged) + "\n",
            encoding="utf-8",
        )

    pairs_from_load: list[dict] = []
    loaded = load_messages(raw_dir, duplicate_pairs=pairs_from_load)
    assert sorted({m.conversation_id for m in loaded}) == ["card_003", "card_005"]
    assert pairs_from_load == [{"kept": "card_003", "dropped": "card_019", "jaccard": 1.0}]

    out_dir = tmp_path / "out"
    rc = cli_main(["--input", str(raw_dir), "--out", str(out_dir), "--no-llm", "--dedupe-threshold", "0.8"])
    assert rc == 0
    report = json.loads((out_dir / "report.json").read_text(encoding="utf-8"))
    assert report["conversations"] == 2
    assert report["duplicate_conversations"] == {
        "count": 1,
        "threshold": 0.8,
        "pairs": [{"kept": "card_003", "dropped": "card_019", "jaccard": 1.0}],
    }
    assert set(report["near_duplicate_replies"]) == {
        "clusters",
        "samples_in_clusters",
        "largest_cluster_sizes",
        "short_replies_skipped",
    }
    assert report["near_duplicate_replies"]["clusters"] == 1
    assert report["near_duplicate_replies"]["samples_in_clusters"] == 2
    assert report["near_duplicate_replies"]["largest_cluster_sizes"] == [2]
    assert report["near_duplicate_replies"]["short_replies_skipped"] == 1
    saved = [json.loads(line) for line in (out_dir / "samples.jsonl").read_text(encoding="utf-8").splitlines() if line]
    assert len(saved) == 3  # 样本层只统计不删除
    assert all(s["conversation_id"] != "card_019" for s in saved)


def test_minhash_signature_reproducible_and_reply_stats():
    text = "C:请问白云区站点现在招骑手吗\nS:在招的，带身份证过来面试就行"
    shingles = char_ngrams(text)
    sig1 = minhash_signature(shingles)
    sig2 = minhash_signature(list(shingles))
    assert len(sig1) == 128
    assert sig1 == sig2
    assert minhash_jaccard(sig1, sig2) == 1.0

    # 样本层近似回复统计：只统计不删除、不输出回复文本、短回复跳过并计数
    samples = [
        {"messages": [{"role": "user", "content": "1"}, {"role": "assistant", "content": "您好，欢迎咨询广州天河站点专送骑手招聘，满单有新人补贴"}]},
        {"messages": [{"role": "user", "content": "2"}, {"role": "assistant", "content": "您好，欢迎咨询广州天河站点专送骑手招聘，满单有新人补贴！"}]},
        {"messages": [{"role": "user", "content": "3"}, {"role": "assistant", "content": "您好，欢迎咨询广州天河站点专送骑手招聘，满单有新人补贴。"}]},
        {"messages": [{"role": "user", "content": "4"}, {"role": "assistant", "content": "电动车电池月卡两百九十九元无限次换电"}]},
        {"messages": [{"role": "user", "content": "5"}, {"role": "assistant", "content": "好的"}]},
        {"messages": [{"role": "user", "content": "6"}, {"role": "assistant", "content": "收到 嗯"}]},
    ]
    stats = near_duplicate_replies_stats(samples, threshold=0.8)
    assert stats == {
        "clusters": 1,
        "samples_in_clusters": 3,
        "largest_cluster_sizes": [3],
        "short_replies_skipped": 2,
    }
    assert "您好" not in json.dumps(stats, ensure_ascii=False)
