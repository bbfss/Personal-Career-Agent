"""员工聊天记录 → 脱敏样本 → 打分 → 版本化人设包。

用法（推荐：按员工版本化输出，训练重数据落 data/out/<员工>/vN/，轻量人格包同步发布到员工所引用的人格 workspace/personas/<人格>/versions/vN/）：
  python -m data.cli --input data/raw/xiaoqi [--agent xiaoqi] [--agent-name 小骑]
                     [--workspace workspace] [--out-root data/out] [--no-llm]
                     [--intents data/intents.txt] [--names names.txt]
                     [--blocked blocked.txt] [--workers 8]

兼容平铺单目录输出（不绑定 workspace 员工时传 --out 且不传 --agent）：
  python -m data.cli --input data/raw/chat.jsonl --out data/out/tmp [--no-llm]

模型配置见 data/llm.py（LLM_BASE_URL / LLM_API_KEY / LLM_MODEL）。
"""

from __future__ import annotations

import argparse
import json
import os
import random
import re
import sys
from collections import Counter
from pathlib import Path

from core import proposing, llm as core_llm
from core.agent_registry import Staff, next_version, valid_agent_id
from core.annotations import (
    DPO_FORMATS,
    DPO_SOURCE_FILTERS,
    DPO_SPLITS,
    DPO_SYSTEMS,
    AnnotationValidationError,
    iter_dpo_records,
)
from core.store import Store
from core.workspace import Workspace

from . import persona
from .ingest import (
    DEFAULT_DEDUPE_THRESHOLD,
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


def _infer_agent_id(input_path: str) -> str:
    stem = Path(input_path).stem or "agent"
    cleaned = re.sub(r"[^\w\-]", "_", stem).strip("_") or "agent"
    if not re.match(r"[A-Za-z0-9]", cleaned):
        cleaned = f"agent_{cleaned}"
    return valid_agent_id(cleaned)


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


def _main_export_dpo(argv: list[str]) -> int:
    ap = argparse.ArgumentParser(
        prog="python -m data.cli export-dpo",
        description="从会话库导出已脱敏且通过门禁的 DPO 偏好对 JSONL（支持 TRL / LLaMA-Factory / MLX）。",
    )
    ap.add_argument("--db", default=os.environ.get("PCA_DB", "data/console.db"), help="SQLite 会话库路径")
    ap.add_argument("--out", "-o", help="输出 .jsonl 文件路径（省略或传 - 则输出到标准输出）")
    ap.add_argument("--format", dest="fmt", choices=DPO_FORMATS, default="trl", help="导出格式（默认 trl）")
    ap.add_argument("--split", choices=DPO_SPLITS, default="all", help="数据集切分（默认 all）")
    ap.add_argument("--system", choices=DPO_SYSTEMS, default="sft", help="是否注入 SFT system 提示词（默认 sft）")
    ap.add_argument("--meta", action="store_true", help="每条记录附加旁路元信息 meta")
    ap.add_argument("--include-tools", action="store_true", help="将工具调用轨迹编入 DPO prompt/轨迹（支持工具型 DPO）")
    ap.add_argument("--agent", "--agent-id", dest="agent_id", help="按 AI 员工 ID 筛选")
    ap.add_argument("--persona", "--persona-id", dest="persona_id", help="按人格 ID 筛选")
    ap.add_argument("--persona-version", help="按人格版本筛选")
    ap.add_argument("--model", help="按模型名筛选")
    ap.add_argument("--lora", help="按 LoRA 名筛选")
    ap.add_argument("--source", choices=DPO_SOURCE_FILTERS, help="按标注来源筛选（selection/message/draft_edit/review）")
    ap.add_argument("--since", help="起始时间（Unix 时间戳或 ISO 日期时间）")
    ap.add_argument("--until", help="截止时间（Unix 时间戳或 ISO 日期时间）")
    args = ap.parse_args(argv)

    store = Store(args.db)
    try:
        rows = list(iter_dpo_records(
            store,
            fmt=args.fmt,
            agent_id=args.agent_id,
            persona_id=args.persona_id,
            persona_version=args.persona_version,
            model=args.model,
            lora=args.lora,
            source=args.source,
            since=args.since,
            until=args.until,
            split=args.split,
            system=args.system,
            include_meta=args.meta,
            include_tools=args.include_tools,
        ))
    except AnnotationValidationError as e:
        print(str(e), file=sys.stderr)
        return 2
    finally:
        store._db.close()

    if not args.out or args.out == "-":
        for r in rows:
            sys.stdout.write(json.dumps(r, ensure_ascii=False) + "\n")
    else:
        out_path = Path(args.out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        _write_jsonl(out_path, rows)
        print(f"已导出 {len(rows)} 条 DPO 样本（format={args.fmt}, split={args.split}）→ {out_path}", file=sys.stderr)
    return 0


def _main_proposal(argv: list[str]) -> int:
    ap = argparse.ArgumentParser(
        prog="python -m data.cli propose",
        description="对指定人格运行 提议全提议归因分析（只读分析，绝不自动改文件）。",
    )
    ap.add_argument("--persona", "--persona-id", dest="persona_id", required=True, help="目标人格 ID")
    ap.add_argument("--version", help="目标人格版本（默认最新）")
    ap.add_argument("--db", default=os.environ.get("PCA_DB", "data/console.db"), help="SQLite 会话库路径")
    ap.add_argument("--workspace", default=os.environ.get("PCA_WORKSPACE", "workspace"), help="工作区目录")
    ap.add_argument("--provider", help="覆盖提议模型服务 ID（models.yaml）")
    ap.add_argument("--model", help="覆盖提议模型名")
    ap.add_argument("--temperature", type=float, default=None, help="覆盖提议模型温度（0–2）")
    ap.add_argument("--trigger", choices=("manual", "nightly"), default="manual", help="触发来源（默认 manual）")
    args = ap.parse_args(argv)

    ws = Workspace(args.workspace)
    store = Store(args.db)
    secrets_file = core_llm.secrets_path(args.db)
    try:
        settings = proposing.ProposalSettings(ws.root, secrets_file)
        models = core_llm.Models(ws.root, secrets_file)
        if args.provider and models.get(args.provider) is None:
            raise proposing.ProposalValidationError(f"模型服务不存在：{args.provider}")
        _, target = settings.resolve(
            models,
            provider_override=args.provider,
            model_override=args.model,
            temperature_override=args.temperature,
        )
        run = proposing.run_proposals(
            store,
            ws,
            args.persona_id,
            version=args.version,
            trigger=args.trigger,
            target=target,
            config={"secrets_path": str(secrets_file)},
        )
        detail = proposing.get_run_detail(store, run["id"])
        proposals = store.list_proposals(run_id=run["id"], order="asc")
    except (
        proposing.ProposalNotFoundError,
        proposing.ProposalValidationError,
        proposing.ProposalBusyError,
        proposing.ProposalModelUnavailableError,
    ) as e:
        print(str(e), file=sys.stderr)
        return 2
    finally:
        store._db.close()

    summary = {
        "run": run,
        "items_count": len(detail.get("items") or []),
        "proposals": [
            {
                "id": p["id"],
                "category": p["category"],
                "target": p["target"],
                "target_ref": p.get("target_ref"),
                "title": p["title"],
                "sensitive": p["sensitive"],
                "boss_notified": p["boss_notified"],
                "status": p["status"],
            }
            for p in proposals
        ],
    }
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    return 1 if run.get("status") == "failed" else 0


def main(argv: list[str] | None = None) -> int:
    raw_argv = list(sys.argv[1:] if argv is None else argv)
    if raw_argv and raw_argv[0] == "export-dpo":
        return _main_export_dpo(raw_argv[1:])
    if raw_argv and raw_argv[0] == "proposal":
        return _main_proposal(raw_argv[1:])

    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--input", required=True, help="聊天导出文件或目录")
    ap.add_argument("--agent", help="绑定的 AI 员工 ID（传入或省略 --out 时启用 vN 版本化双目录发布）")
    ap.add_argument("--agent-name", help="新建 AI 员工时的显示名称（默认取 --agent）")
    ap.add_argument("--workspace", default=os.environ.get("PCA_WORKSPACE", "workspace"),
                    help="绑定的工作区目录（默认读 PCA_WORKSPACE 或 workspace）")
    ap.add_argument("--out-root", default="data/out", help="版本化模式下离线训练产物根目录（默认 data/out）")
    ap.add_argument("--out", help="单目录平铺输出路径（与 --agent 同传时作为该员工的离线根目录）")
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

    versioned = bool(args.agent or not args.out)
    agent_id = valid_agent_id(args.agent) if args.agent else (_infer_agent_id(args.input) if versioned else None)
    ws_root = Path(args.workspace)

    if versioned and agent_id:
        agent_out_base = Path(args.out) if args.out else (Path(args.out_root) / agent_id)
        cur = Staff(ws_root).get(agent_id)
        persona_id = cur["persona_id"] if cur and cur["persona_id"] else agent_id
        version = next_version(agent_out_base, ws_root / "personas" / persona_id / "versions")
        out = agent_out_base / version
        cache_dir = agent_out_base / "llm_cache"
    else:
        out = Path(args.out)
        version = None
        cache_dir = out / "llm_cache"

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

    out.mkdir(parents=True, exist_ok=True)
    samples = segment(messages, merge_minutes=args.merge_minutes, max_context_turns=args.max_context_turns)
    segmented = len(samples)
    samples = cap_per_conversation(samples, args.max_per_conversation)
    redactor = Redactor(_lines(args.names), _lines(args.blocked))
    samples = redactor.apply(samples)
    near_duplicate_replies = near_duplicate_replies_stats(samples, threshold=args.dedupe_threshold)
    report: dict = {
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
    if agent_id and version:
        report["agent_id"] = agent_id
        report["version"] = version

    llm = None
    if not args.no_llm:
        try:
            llm = LLM(cache_dir)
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

    prev_clues, prev_rules = Staff(ws_root).latest_proposal_state(agent_id) if (versioned and agent_id) else ([], [])
    result = persona.build(samples, llm, prev_clues=prev_clues, prev_rules=prev_rules)
    report.update(
        examples=len(result["examples"]),
        playbook_rules=len(result["playbook_rules"]),
        clues=len(result["clues"]),
        notes=result["notes"],
    )
    if llm:
        report["llm_usage"] = llm.usage

    if versioned and agent_id and version:
        staff = Staff(ws_root)
        existed = staff.get(agent_id) is not None
        published = staff.publish_version(
            agent_id,
            version=version,
            persona_md=result["persona_md"],
            playbook_md=result["playbook_md"],
            playbook_rules=result["playbook_rules"],
            clues=result["clues"],
            examples=result["examples"],
            stats=result["stats"],
            name=args.agent_name or agent_id,
        )
        ws_ver_dir = ws_root / "personas" / published["persona_id"] / "versions" / version
        report["workspace_version_dir"] = str(ws_ver_dir)
        report["persona_id"] = published["persona_id"]
        report["persona_version"] = published["persona_version"]
        report["enabled"] = published["enabled"]
        (out / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        print(json.dumps(report, ensure_ascii=False, indent=2))
        state_tip = ("新建员工默认已停用，请在控制台检查并开启" if not existed
                     else f"线上仍保持 {published['persona_version']}，可在控制台切换到 {version}")
        print(f"\n离线训练产物：{out}/（samples.jsonl · report.json；共享缓存 {cache_dir}/）")
        print(f"在线人格版本：{ws_ver_dir}/（style_stats.json · persona.md · playbook.md · clues.json · examples.jsonl；{state_tip}）")
    else:
        (out / "persona.md").write_text(result["persona_md"], encoding="utf-8")
        (out / "playbook.md").write_text(result["playbook_md"], encoding="utf-8")
        (out / "clues.json").write_text(json.dumps(result["clues"], ensure_ascii=False, indent=2), encoding="utf-8")
        (out / "style_stats.json").write_text(json.dumps(result["stats"], ensure_ascii=False, indent=2), encoding="utf-8")
        _write_jsonl(out / "examples.jsonl", result["examples"])
        (out / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        print(json.dumps(report, ensure_ascii=False, indent=2))
        print(f"\n产物在 {out}/：samples.jsonl · style_stats.json · persona.md · playbook.md · clues.json · examples.jsonl"
              + (" · new_intents.json" if llm else ""))
    return 0


if __name__ == "__main__":
    sys.exit(main())
