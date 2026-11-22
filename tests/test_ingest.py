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
    dedupe_conversations,
    load_messages,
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


def test_dedupe_conversations_keeps_earliest_identical_and_preserves_one_message_diff(tmp_path):
    # 1. 完全相同的两段（即便时间不同或传入乱序）只留排序靠前的那个
    messages = [
        _msg("card_019", 100, CUSTOMER, "请问海珠站招人吗"),
        _msg("card_019", 101, STAFF, "招的，有健康证吗"),
        _msg("card_003", 0, CUSTOMER, "请问海珠站招人吗"),
        _msg("card_003", 1, STAFF, "招的，有健康证吗"),
        _msg("card_025", 200, CUSTOMER, "请问海珠站招人吗"),
        _msg("card_025", 201, STAFF, "招的，有健康证吗"),
    ]
    kept, dropped = dedupe_conversations(messages)
    assert [m.conversation_id for m in kept] == ["card_003", "card_003"]
    assert dropped == ["card_019", "card_025"]

    # 2. 只差一条消息（多一条或改一条）的两段都保留，不做部分重叠合并
    diff_messages = [
        _msg("card_001", 0, CUSTOMER, "请问海珠站招人吗"),
        _msg("card_001", 1, STAFF, "招的，有健康证吗"),
        _msg("card_002", 0, CUSTOMER, "请问海珠站招人吗"),
        _msg("card_002", 1, STAFF, "招的，有健康证吗"),
        _msg("card_002", 2, CUSTOMER, "有的"),
        _msg("card_004", 0, CUSTOMER, "请问海珠站招人吗"),
        _msg("card_004", 1, STAFF, "招的，有电动车吗"),
    ]
    kept_diff, dropped_diff = dedupe_conversations(diff_messages)
    assert sorted({m.conversation_id for m in kept_diff}) == ["card_001", "card_002", "card_004"]
    assert dropped_diff == []

    # 3. 端到端：load_messages 与 CLI 读取目录，report.json 记录 duplicate_conversations
    raw_dir = tmp_path / "cards"
    raw_dir.mkdir()
    base_rows = [
        {"time": "2026-11-01 09:00:00", "role": "customer", "text": "单价多少"},
        {"time": "2026-11-01 09:01:00", "role": "staff", "text": "一单六块左右"},
    ]
    for cid, extra in [("card_003", []), ("card_019", []), ("card_005", [{"time": "2026-11-01 09:02:00", "role": "customer", "text": "包住吗"}])]:
        rows = [{**r, "conversation_id": cid} for r in base_rows + extra]
        (raw_dir / f"{cid}.jsonl").write_text(
            "\n".join(json.dumps(r, ensure_ascii=False) for r in rows) + "\n",
            encoding="utf-8",
        )

    dropped_from_load: list[str] = []
    loaded = load_messages(raw_dir, dropped_conversations=dropped_from_load)
    assert sorted({m.conversation_id for m in loaded}) == ["card_003", "card_005"]
    assert dropped_from_load == ["card_019"]

    out_dir = tmp_path / "out"
    rc = cli_main(["--input", str(raw_dir), "--out", str(out_dir), "--no-llm"])
    assert rc == 0
    report = json.loads((out_dir / "report.json").read_text(encoding="utf-8"))
    assert report["conversations"] == 2
    assert report["duplicate_conversations"] == {"count": 1, "ids": ["card_019"]}
    saved = [json.loads(line) for line in (out_dir / "samples.jsonl").read_text(encoding="utf-8").splitlines() if line]
    assert all(s["conversation_id"] != "card_019" for s in saved)
