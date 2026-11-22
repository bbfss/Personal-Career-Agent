"""员工聊天记录 → 脱敏样本 → 打分 → 人设。

用法：
  python -m data.cli --input data/raw/<员工> --out data/out/<员工> [--no-llm]
                     [--intents data/intents.txt] [--names names.txt]
                     [--blocked blocked.txt] [--workers 8]

模型配置见 data/llm.py（LLM_BASE_URL / LLM_API_KEY / LLM_MODEL）。
"""

from __future__ import annotations

import argparse
import json
import random
import sys
from collections import Counter
from pathlib import Path

from . import persona
from .ingest import BUBBLE_SEP, load_messages, segment
from .llm import LLM, LLMError
from .redact import Redactor
from .score import DEFAULT_INTENTS_PATH, load_intents, score_all, summarize_new_intents

SFT_SYSTEM = (
    "你是客服，用自己的口吻回复客户。"
    f"需要分多条消息连发时用 {BUBBLE_SEP} 分隔不同气泡；同一条气泡内的排版换行用普通换行符 \n。"
)


def _lines(path: str | None) -> list[str]:
    return [l.strip() for l in Path(path).read_text(encoding="utf-8").splitlines() if l.strip()] if path else []


def _write_jsonl(path: Path, rows: list[dict]) -> None:
    with path.open("w", encoding="utf-8") as f:
        for r in rows:
            f.write(json.dumps(r, ensure_ascii=False) + "\n")


def to_sft(sample: dict) -> dict:
    """转成 messages 格式；连续同角色已在切分时合并，这里保证首条为客户、末条为员工。"""
    msgs = [{"role": "system", "content": SFT_SYSTEM}]
    for c in sample["context"]:
        msgs.append({"role": "assistant" if c["role"] == "staff" else "user", "content": c["text"]})
    msgs.append({"role": "assistant", "content": sample["reply"]})
    while len(msgs) > 2 and msgs[1]["role"] == "assistant":
        msgs.pop(1)
    return {"id": sample["id"], "messages": msgs}


def cap_per_conversation(samples: list[dict], cap: int, seed: int = 0) -> list[dict]:
    """每个会话最多保留 cap 条（按时间均匀随机抽），避免某一个人的聊天主导人设。"""
    if cap <= 0:
        return samples
    by_conv: dict[str, list[dict]] = {}
    for s in samples:
        by_conv.setdefault(s["conversation_id"], []).append(s)
    rng = random.Random(seed)
    kept = [s for group in by_conv.values() for s in (rng.sample(group, cap) if len(group) > cap else group)]
    return sorted(kept, key=lambda s: (s["conversation_id"], s["time"]))


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--input", required=True, help="聊天导出文件或目录")
    ap.add_argument("--out", required=True, help="输出目录（含个人信息衍生数据，勿提交）")
    ap.add_argument("--no-llm", action="store_true", help="只做切分、脱敏与本地统计")
    ap.add_argument("--intents", default=str(DEFAULT_INTENTS_PATH), help="已有意图清单，每行一个（默认 data/intents.txt）")
    ap.add_argument("--names", help="需要替换为 <姓名> 的姓名列表，每行一个")
    ap.add_argument("--blocked", help="禁用词列表，回复命中则整条丢弃，每行一个")
    ap.add_argument("--merge-minutes", type=float, default=2)
    ap.add_argument("--max-context-turns", type=int, default=6, help="每个样本最多往前取的上下文回合数")
    ap.add_argument("--sft-min-quality", type=int, default=4)
    ap.add_argument("--workers", type=int, default=8)
    ap.add_argument("--text-only", action="store_true", help="丢弃图片、语音、表情包等非文字消息（默认保留为占位符）")
    ap.add_argument("--max-per-conversation", type=int, default=1000, help="每个会话最多保留的样本数，0 为不限")
    args = ap.parse_args(argv)

    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    messages = load_messages(args.input, args.text_only)
    if not messages:
        print("没有读到消息，请检查输入格式", file=sys.stderr)
        return 1
    samples = segment(messages, merge_minutes=args.merge_minutes, max_context_turns=args.max_context_turns)
    segmented = len(samples)
    samples = cap_per_conversation(samples, args.max_per_conversation)
    redactor = Redactor(_lines(args.names), _lines(args.blocked))
    samples = redactor.apply(samples)
    report = {"messages": len(messages), "conversations": len({m.conversation_id for m in messages}),
              "segmented": segmented, "samples": len(samples), "redactions": redactor.counts}

    llm = None
    if not args.no_llm:
        try:
            llm = LLM(out / "llm_cache")
        except LLMError as e:
            print(e, file=sys.stderr)
            return 2
        intents = load_intents(args.intents) if args.intents else []
        samples = score_all(llm, samples, args.workers, intents=intents)
        new_intents = summarize_new_intents(samples)
        (out / "new_intents.json").write_text(json.dumps(new_intents, ensure_ascii=False, indent=2), encoding="utf-8")
        report["quality"] = dict(sorted(Counter(s.get("quality", 0) for s in samples).items()))
        report["score_errors"] = sum(1 for s in samples if s.get("error"))
        report["new_intents"] = new_intents
        sft = [to_sft(s) for s in samples if s.get("quality", 0) >= args.sft_min_quality and not s.get("has_facts")]
        _write_jsonl(out / "sft_candidates.jsonl", sft)
        report["sft_candidates"] = len(sft)
    _write_jsonl(out / "samples.jsonl", samples)

    result = persona.build(samples, llm)
    (out / "persona.md").write_text(result["persona_md"], encoding="utf-8")
    (out / "style_stats.json").write_text(json.dumps(result["stats"], ensure_ascii=False, indent=2), encoding="utf-8")
    _write_jsonl(out / "examples.jsonl", result["examples"])
    if result["playbook_md"]:
        (out / "playbook_draft.md").write_text(result["playbook_md"], encoding="utf-8")
    report.update(examples=len(result["examples"]), notes=result["notes"])
    if llm:
        report["llm_usage"] = llm.usage
    (out / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(report, ensure_ascii=False, indent=2))
    print(f"\n产物在 {out}/：persona.md · style_stats.json · examples.jsonl · samples.jsonl"
          + (" · new_intents.json · sft_candidates.jsonl · playbook_draft.md" if llm else ""))
    return 0


if __name__ == "__main__":
    sys.exit(main())
