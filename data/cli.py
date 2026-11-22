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
from .ingest import (
    DEFAULT_DEDUPE_THRESHOLD,
    SFT_SYSTEM,
    load_messages,
    near_duplicate_replies_stats,
    segment,
)
from .llm import LLM, LLMError
from .redact import Redactor
from .score import DEFAULT_INTENTS_PATH, load_intents, score_all, summarize_new_intents


def _lines(path: str | None) -> list[str]:
    return [l.strip() for l in Path(path).read_text(encoding="utf-8").splitlines() if l.strip()] if path else []


def _write_jsonl(path: Path, rows: list[dict]) -> None:
    with path.open("w", encoding="utf-8") as f:
        for r in rows:
            f.write(json.dumps(r, ensure_ascii=False) + "\n")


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
    ap.add_argument("--sft-min-quality", type=int, default=4, help="report.json 统计可用于 SFT 样本的最低 quality 分数")
    ap.add_argument("--workers", type=int, default=8)
    ap.add_argument("--text-only", action="store_true", help="丢弃图片、语音、表情包等非文字消息（默认保留为占位符）")
    ap.add_argument("--max-per-conversation", type=int, default=1000, help="每个会话最多保留的样本数，0 为不限")
    ap.add_argument(
        "--dedupe-threshold",
        type=float,
        default=DEFAULT_DEDUPE_THRESHOLD,
        help="会话近似去重与回复近似重复统计的 MinHash Jaccard 阈值（默认 0.8）",
    )
    args = ap.parse_args(argv)

    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    duplicate_pairs: list[dict] = []
    messages = load_messages(
        args.input,
        args.text_only,
        dedupe_threshold=args.dedupe_threshold,
        duplicate_pairs=duplicate_pairs,
    )
    if not messages:
        print("没有读到消息，请检查输入格式", file=sys.stderr)
        return 1
    samples = segment(messages, merge_minutes=args.merge_minutes, max_context_turns=args.max_context_turns)
    segmented = len(samples)
    samples = cap_per_conversation(samples, args.max_per_conversation)
    redactor = Redactor(_lines(args.names), _lines(args.blocked))
    samples = redactor.apply(samples)
    near_duplicate_replies = near_duplicate_replies_stats(samples, threshold=args.dedupe_threshold)
    report = {
        "messages": len(messages),
        "conversations": len({m.conversation_id for m in messages}),
        "duplicate_conversations": {
            "count": len(duplicate_pairs),
            "threshold": args.dedupe_threshold,
            "pairs": duplicate_pairs,
        },
        "segmented": segmented,
        "samples": len(samples),
        "near_duplicate_replies": near_duplicate_replies,
        "redactions": redactor.counts,
    }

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
        report["sft_ready"] = sum(
            1 for s in samples
            if not s.get("error") and s.get("quality", 0) >= args.sft_min_quality and not s.get("has_facts")
        )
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
    print(f"\n产物在 {out}/：samples.jsonl · persona.md · style_stats.json · examples.jsonl"
          + (" · new_intents.json · playbook_draft.md" if llm else ""))
    return 0


if __name__ == "__main__":
    sys.exit(main())
