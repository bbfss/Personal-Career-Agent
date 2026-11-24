"""划词/选中批注冻结、DPO 门禁、AI 帮写草稿追踪与多格式偏好对导出。"""

from __future__ import annotations

import hashlib
import json
import os
import re
import uuid
from dataclasses import dataclass
from datetime import datetime
from difflib import SequenceMatcher
from pathlib import Path
from typing import Any, Iterable, Iterator

from data.ingest import BUBBLE_SEP, SFT_SYSTEM, clean_bubble_text, join_bubbles, split_bubbles
from data.redact import Redactor

from . import agent_loop
from .prompt.context_compaction import is_dialog_message
from .store import RevisionConflictError, Store

CONTEXT_LIMIT = 30
DRAFT_MAX_EDIT_RATIO = 0.9
DPO_FORMATS = ("trl", "llamafactory", "mlx")
DPO_SPLITS = ("all", "train", "eval")
DPO_SYSTEMS = ("sft", "none")
ANNOTATION_SOURCES = ("selection", "message", "draft_edit")
_META_KEYS = ("agent_id", "persona_id", "persona_version", "provider", "model", "base_model", "lora", "prompt_sha")
_WS_RE = re.compile(r"\s+")


class AnnotationNotFoundError(LookupError):
    """目标消息或标注不存在。"""


class AnnotationValidationError(ValueError):
    """标注请求参数或校验不合法。"""


class TurnActiveError(RuntimeError):
    """当前轮次仍在生成或投递气泡，暂不可标注。"""


@dataclass
class ResolvedTurn:
    turn_key: str
    bubbles: list[dict[str, Any]]
    tool_events: list[dict[str, Any]]
    meta: dict[str, Any]

    @property
    def message_ids(self) -> list[int]:
        return [int(m["id"]) for m in self.bubbles]


def _compact_ws(text: str) -> str:
    return _WS_RE.sub("", text or "")


def normalized_edit_distance(a: str, b: str) -> float:
    """归一化字符编辑距离 [0.0, 1.0]。"""
    if a == b:
        return 0.0
    na, nb = len(a), len(b)
    denom = max(na, nb)
    if denom == 0:
        return 0.0
    if denom > 2000:
        return round(1.0 - SequenceMatcher(None, a, b).ratio(), 4)
    if na < nb:
        a, b = b, a
        na, nb = nb, na
    prev = list(range(nb + 1))
    for i, ca in enumerate(a, 1):
        curr = [i] + [0] * nb
        for j, cb in enumerate(b, 1):
            cost = 0 if ca == cb else 1
            curr[j] = min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost)
        prev = curr
    return round(prev[nb] / denom, 4)


def _render_dialog_content(m: dict[str, Any]) -> str:
    if m.get("kind") == "file":
        meta = m.get("meta") or {}
        return f"[文件] {meta.get('name') or m.get('text') or ''}".strip()
    return str(m.get("text") or "")


def build_context(rows: list[dict[str, Any]], *, limit: int = CONTEXT_LIMIT) -> list[dict[str, str]]:
    """截取最近 limit 条对话消息并转成 OpenAI messages 格式，相邻同角色用 <sep> 拼接。"""
    dialog = [m for m in rows if is_dialog_message(m)]
    if limit > 0:
        dialog = dialog[-limit:]
    out: list[dict[str, str]] = []
    for m in dialog:
        if m["role"] == "system":
            meta = m.get("meta") or {}
            if meta.get("event") != "handoff":
                continue
            role, content = "system", f"（系统记录：{m.get('text') or ''}）"
        else:
            role = "user" if m["role"] == "customer" else "assistant"
            content = _render_dialog_content(m)
        if not content:
            continue
        if out and out[-1]["role"] == role and role != "system":
            out[-1]["content"] += BUBBLE_SEP + content
        else:
            out.append({"role": role, "content": content})
    return out


def _collect_redact_names(ws: Any, contact_id: str) -> list[str]:
    names: list[str] = []
    if ws is not None:
        try:
            doc = ws.client(contact_id)
        except Exception:
            doc = None
        if doc is not None:
            name = str((doc.meta or {}).get("name") or "").strip()
            if name:
                names.append(name)
    return names


def _collect_redact_allow(
    ws: Any = None,
    config: dict[str, Any] | None = None,
    extra_allow: Iterable[str] = (),
) -> list[str]:
    items: list[str] = []

    def _add(values: Any) -> None:
        if not values:
            return
        if isinstance(values, str):
            for part in re.split(r"[\n,]+", values):
                s = part.strip()
                if s and not s.startswith("#"):
                    items.append(s)
        elif isinstance(values, Iterable):
            for v in values:
                s = str(v or "").strip()
                if s and not s.startswith("#"):
                    items.append(s)

    _add(extra_allow)
    if config:
        _add(config.get("redact_allow"))
    _add(os.environ.get("PCA_REDACT_ALLOW"))
    if ws is not None:
        allow_file = Path(ws.root) / "redact_allow.txt"
        if allow_file.is_file():
            try:
                _add(allow_file.read_text(encoding="utf-8").splitlines())
            except OSError:
                pass
    return items


def _redact_value(redactor: Redactor, value: Any) -> Any:
    if isinstance(value, str):
        return redactor(value)
    if isinstance(value, list):
        return [_redact_value(redactor, item) for item in value]
    if isinstance(value, dict):
        return {k: _redact_value(redactor, v) for k, v in value.items()}
    return value


def _extract_turn_meta(bubbles: list[dict[str, Any]]) -> dict[str, Any]:
    out: dict[str, Any] = {k: None for k in _META_KEYS}
    for b in bubbles:
        meta = b.get("meta") or {}
        for k in _META_KEYS:
            if out[k] is None and meta.get(k) not in (None, ""):
                out[k] = meta[k]
    return out


def resolve_turn(store: Store, contact_id: str, message_id: int) -> ResolvedTurn:
    """按 message_id 解析所属 AI 回复轮次；旧消息无 turn_id 时按连续 agent 文本气泡推导 legacy:<首条id>。"""
    msg = store.message(message_id)
    if msg is None or msg["contact_id"] != contact_id:
        raise AnnotationNotFoundError(f"消息不存在：{message_id}")
    if msg["role"] != "agent" or msg["kind"] != "text":
        raise AnnotationValidationError("只能标注 AI 的文字回复")

    turn_id = str((msg.get("meta") or {}).get("turn_id") or "").strip()
    if turn_id:
        rows = store.messages_by_turn(contact_id, turn_id)
        bubbles = [m for m in rows if m["role"] == "agent" and m["kind"] == "text"]
        if not any(m["id"] == msg["id"] for m in bubbles):
            bubbles = sorted([*bubbles, msg], key=lambda x: x["id"])
        tool_events = [m for m in rows if m["kind"] == "event" and (m.get("meta") or {}).get("event") == "tool"]
        return ResolvedTurn(turn_key=turn_id, bubbles=bubbles, tool_events=tool_events, meta=_extract_turn_meta(bubbles))

    all_msgs = store.all_messages(contact_id)
    idx = next((i for i, m in enumerate(all_msgs) if m["id"] == msg["id"]), None)
    if idx is None:
        raise AnnotationNotFoundError(f"消息不存在：{message_id}")

    def _is_boundary(m: dict[str, Any]) -> bool:
        if is_dialog_message(m) and m["role"] != "agent":
            return True
        if m["role"] == "agent" and (m.get("meta") or {}).get("turn_id"):
            return True
        return False

    start = idx
    while start > 0 and not _is_boundary(all_msgs[start - 1]):
        start -= 1
    end = idx
    while end + 1 < len(all_msgs) and not _is_boundary(all_msgs[end + 1]):
        end += 1

    bubbles = [
        m for m in all_msgs[start : end + 1]
        if m["role"] == "agent" and m["kind"] == "text" and not (m.get("meta") or {}).get("turn_id")
    ]
    if not bubbles:
        bubbles = [msg]
    return ResolvedTurn(
        turn_key=f"legacy:{bubbles[0]['id']}",
        bubbles=bubbles,
        tool_events=[],
        meta=_extract_turn_meta(bubbles),
    )


def _normalize_and_apply_edits(
    bubbles: list[dict[str, Any]],
    edits: list[dict[str, Any]],
    comment: str,
) -> tuple[list[dict[str, Any]], str, str | None, bool]:
    """校验并合成整轮改写文本，返回 (normalized_edits, source, raw_chosen_or_none, has_rewrite_input)。"""
    if not isinstance(edits, list):
        raise AnnotationValidationError("edits 必须是列表")
    top_comment = str(comment or "").strip()
    raw_rejected = join_bubbles(m["text"] for m in bubbles)

    if not edits:
        if not top_comment:
            raise AnnotationValidationError("请填写改写内容或批注")
        return [], "message", None, False

    if any(not isinstance(e, dict) for e in edits):
        raise AnnotationValidationError("edits 项必须是对象")

    is_turn_mode = any(e.get("message_id") is None or "bubbles" in e for e in edits)
    if is_turn_mode:
        if len(edits) != 1:
            raise AnnotationValidationError("整轮修改必须是 edits 中唯一一项")
        entry = edits[0]
        raw_bubbles = entry.get("bubbles")
        if not isinstance(raw_bubbles, list) or any(not isinstance(b, str) for b in raw_bubbles):
            raise AnnotationValidationError("整轮修改的 bubbles 必须是字符串列表")
        cleaned_bubbles = [clean_bubble_text(b) for b in raw_bubbles if clean_bubble_text(b)]
        if not cleaned_bubbles:
            raise AnnotationValidationError("改写后的回复不能为空")
        entry_comment = str(entry.get("comment") or "").strip() or None
        raw_chosen = join_bubbles(cleaned_bubbles)
        if _compact_ws(raw_chosen) == _compact_ws(raw_rejected) and not top_comment and not entry_comment:
            raise AnnotationValidationError("改写内容与原文相同且批注为空")
        norm = [{"message_id": None, "bubbles": cleaned_bubbles, "comment": entry_comment}]
        return norm, "message", raw_chosen, True

    # span 模式：同一轮允许多个互不重叠的片段修改
    bubble_by_id = {int(m["id"]): m for m in bubbles}
    by_mid: dict[int, list[dict[str, Any]]] = {}
    has_any_replacement = False
    has_any_comment = bool(top_comment)

    for entry in edits:
        mid = entry.get("message_id")
        if isinstance(mid, bool) or not isinstance(mid, int) or mid not in bubble_by_id:
            raise AnnotationValidationError(f"修改目标消息不属于当前轮次：{mid}")
        text = str(bubble_by_id[mid]["text"])
        start, end = entry.get("start"), entry.get("end")
        if (
            isinstance(start, bool)
            or isinstance(end, bool)
            or not isinstance(start, int)
            or not isinstance(end, int)
            or start < 0
            or end <= start
            or end > len(text)
        ):
            raise AnnotationValidationError(f"选区范围无效：[{start}, {end}]")
        actual_quote = text[start:end]
        if "quote" in entry and entry["quote"] is not None and str(entry["quote"]) != actual_quote:
            raise AnnotationValidationError("选区原文与消息内容不匹配")
        replacement = entry.get("replacement")
        if replacement is not None and not isinstance(replacement, str):
            raise AnnotationValidationError("replacement 必须是字符串或 null")
        entry_comment = str(entry.get("comment") or "").strip() or None
        if replacement is None and not entry_comment and not top_comment:
            raise AnnotationValidationError("选区标注至少需要改写内容或批注")
        if replacement is not None:
            has_any_replacement = True
        if entry_comment:
            has_any_comment = True
        by_mid.setdefault(mid, []).append({
            "message_id": mid,
            "start": start,
            "end": end,
            "quote": actual_quote,
            "replacement": replacement,
            "comment": entry_comment,
        })

    norm_edits: list[dict[str, Any]] = []
    for m in bubbles:
        mid = int(m["id"])
        spans = sorted(by_mid.get(mid, []), key=lambda x: (x["start"], x["end"]))
        for prev, cur in zip(spans, spans[1:]):
            if prev["end"] > cur["start"]:
                raise AnnotationValidationError("同一条消息中的修改区间不能重叠")
        norm_edits.extend(spans)

    if not has_any_replacement:
        return norm_edits, "selection", None, False

    chosen_bubbles: list[str] = []
    for m in bubbles:
        mid = int(m["id"])
        text = str(m["text"])
        spans = sorted(by_mid.get(mid, []), key=lambda x: (x["start"], x["end"]))
        if not spans:
            chosen_bubbles.append(text)
            continue
        pieces: list[str] = []
        pos = 0
        for sp in spans:
            pieces.append(text[pos : sp["start"]])
            pieces.append(sp["quote"] if sp["replacement"] is None else sp["replacement"])
            pos = sp["end"]
        pieces.append(text[pos:])
        merged = clean_bubble_text("".join(pieces))
        if merged:
            chosen_bubbles.append(merged)

    raw_chosen = join_bubbles(chosen_bubbles)
    if not raw_chosen:
        raise AnnotationValidationError("改写后的回复不能为空")
    if _compact_ws(raw_chosen) == _compact_ws(raw_rejected) and not has_any_comment:
        raise AnnotationValidationError("改写内容与原文相同且批注为空")
    return norm_edits, "selection", raw_chosen, True


def _combined_comment(top_comment: str, edits: list[dict[str, Any]]) -> str:
    parts: list[str] = []
    for text in [top_comment, *(str(e.get("comment") or "") for e in edits)]:
        s = text.strip()
        if s and s not in parts:
            parts.append(s)
    return "\n".join(parts)


def _sample_sha(context: list[dict[str, str]], chosen: str | None, rejected: str, comment: str) -> str:
    payload: Any = {"context": context, "chosen": chosen} if chosen is not None else {
        "context": context, "rejected": rejected, "comment": comment,
    }
    return hashlib.sha256(json.dumps(payload, ensure_ascii=False, sort_keys=True).encode("utf-8")).hexdigest()[:24]


def _evaluate_dpo(
    *,
    context: list[dict[str, str]],
    raw_rejected: str,
    raw_chosen: str | None,
    redacted_rejected: str,
    redacted_chosen: str | None,
    has_rewrite_input: bool,
    turn_incomplete: bool = False,
) -> tuple[bool, bool, str | None]:
    """返回 (has_rewrite, dpo_eligible, ineligible_reason)。"""
    if turn_incomplete:
        return bool(has_rewrite_input and raw_chosen is not None), False, "turn_incomplete"
    if not has_rewrite_input or raw_chosen is None or redacted_chosen is None:
        return False, False, "no_rewrite"
    if _compact_ws(raw_chosen) == _compact_ws(raw_rejected) or _compact_ws(redacted_chosen) == _compact_ws(redacted_rejected):
        return False, False, "same_as_rejected"
    if not context or context[-1].get("role") != "user":
        return True, False, "context_not_user_last"
    if agent_loop._unsafe_text(raw_chosen) or agent_loop._unsafe_text(redacted_chosen):
        return True, False, "unsafe_text"
    return True, True, None


def freeze(
    store: Store,
    cid: str,
    turn: ResolvedTurn,
    *,
    ws: Any = None,
    raw_chosen: str | None = None,
    has_rewrite_input: bool = False,
    comment: str = "",
    redact_allow: Iterable[str] = (),
    config: dict[str, Any] | None = None,
    turn_incomplete: bool = False,
) -> tuple[dict[str, Any], str, bool, bool, str | None]:
    """生成脱敏冻结快照 sample，并返回 (sample, sample_sha, has_rewrite, dpo_eligible, ineligible_reason)。"""
    first_id = int(turn.bubbles[0]["id"])
    prior_rows = store.all_messages(cid, before_id=first_id)
    raw_context = build_context(prior_rows, limit=CONTEXT_LIMIT)
    raw_rejected = join_bubbles(m["text"] for m in turn.bubbles)

    raw_tool_trace = [
        {
            "name": str((ev.get("meta") or {}).get("name") or ""),
            "arguments": (ev.get("meta") or {}).get("arguments")
            if isinstance((ev.get("meta") or {}).get("arguments"), dict)
            else {},
            "ok": bool((ev.get("meta") or {}).get("ok", True)),
            "result": (ev.get("meta") or {}).get("result"),
        }
        for ev in turn.tool_events
    ]

    redactor = Redactor(
        names=_collect_redact_names(ws, cid),
        allow=_collect_redact_allow(ws, config, redact_allow),
    )
    redacted_context = [{"role": m["role"], "content": redactor(m["content"])} for m in raw_context]
    redacted_rejected = redactor(raw_rejected)
    redacted_chosen = redactor(raw_chosen) if raw_chosen is not None else None
    redacted_tool_trace = _redact_value(redactor, raw_tool_trace)
    redacted_comment = redactor(comment) if comment else ""

    has_rewrite, dpo_eligible, ineligible_reason = _evaluate_dpo(
        context=redacted_context,
        raw_rejected=raw_rejected,
        raw_chosen=raw_chosen,
        redacted_rejected=redacted_rejected,
        redacted_chosen=redacted_chosen,
        has_rewrite_input=has_rewrite_input,
        turn_incomplete=turn_incomplete,
    )
    stored_chosen = redacted_chosen if has_rewrite else None
    edit_ratio = normalized_edit_distance(redacted_rejected, stored_chosen) if stored_chosen is not None else 0.0

    sample = {
        "v": 1,
        "context": redacted_context,
        "rejected": redacted_rejected,
        "chosen": stored_chosen,
        "comment": redacted_comment,
        "edit_ratio": edit_ratio,
        "tool_trace": redacted_tool_trace,
        "redaction": dict(redactor.counts),
    }
    sha = _sample_sha(redacted_context, stored_chosen, redacted_rejected, redacted_comment)
    return sample, sha, has_rewrite, dpo_eligible, ineligible_reason


def save_annotation(
    store: Store,
    ws: Any,
    contact_id: str,
    message_id: int,
    *,
    edits: list[dict[str, Any]],
    comment: str = "",
    expected_revision: int | None = None,
    redact_allow: Iterable[str] = (),
    config: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """解析轮次、校验并写入/更新一条轮次级标注。"""
    turn = resolve_turn(store, contact_id, message_id)
    if agent_loop.is_turn_active(store, contact_id, turn.turn_key, turn.message_ids):
        raise TurnActiveError("AI 还在回复，请等本轮完成后再标注")

    norm_edits, source, raw_chosen, has_rewrite_input = _normalize_and_apply_edits(turn.bubbles, edits, comment)
    combined = _combined_comment(comment, norm_edits)
    sample, sha, has_rewrite, dpo_eligible, ineligible_reason = freeze(
        store,
        contact_id,
        turn,
        ws=ws,
        raw_chosen=raw_chosen,
        has_rewrite_input=has_rewrite_input,
        comment=combined,
        redact_allow=redact_allow,
        config=config,
    )
    return store.upsert_annotation(
        {
            "contact_id": contact_id,
            "turn_key": turn.turn_key,
            "message_ids": turn.message_ids,
            "source": source,
            "edits": norm_edits,
            "comment": str(comment or "").strip(),
            "has_rewrite": has_rewrite,
            "dpo_eligible": dpo_eligible,
            "ineligible_reason": ineligible_reason,
            "sample": sample,
            "sample_sha": sha,
            **turn.meta,
        },
        expected_revision=expected_revision,
    )


def create_draft(
    store: Store,
    ws: Any,
    contact_id: str,
    text: str,
    *,
    meta: dict[str, Any] | None = None,
    redact_allow: Iterable[str] = (),
    config: dict[str, Any] | None = None,
) -> dict[str, Any] | None:
    """冻结当前上下文并将 AI 帮写底稿写入 ai_drafts。"""
    cleaned = join_bubbles(split_bubbles(text))
    if not cleaned:
        return None
    draft_id = uuid.uuid4().hex[:12]
    all_rows = store.all_messages(contact_id)
    raw_context = build_context(all_rows, limit=CONTEXT_LIMIT)
    last_customer_id = store.latest_customer_message_id(contact_id)

    redactor = Redactor(
        names=_collect_redact_names(ws, contact_id),
        allow=_collect_redact_allow(ws, config, redact_allow),
    )
    redacted_context = [{"role": m["role"], "content": redactor(m["content"])} for m in raw_context]
    redacted_rejected = redactor(cleaned)
    frozen_sample = {
        "v": 1,
        "context": redacted_context,
        "rejected": redacted_rejected,
        "chosen": None,
        "comment": "",
        "edit_ratio": 0.0,
        "tool_trace": [],
        "redaction": dict(redactor.counts),
    }
    return store.save_draft(draft_id, contact_id, text, frozen_sample, last_customer_id, meta=meta or {})


def record_draft_edit(
    store: Store,
    ws: Any,
    contact_id: str,
    draft_id: str,
    sent_messages: list[dict[str, Any]] | dict[str, Any],
    *,
    redact_allow: Iterable[str] = (),
    config: dict[str, Any] | None = None,
) -> dict[str, Any] | None:
    """人工编辑 AI 帮写草稿并发送后自动生成 draft_edit 标注（不满足任一条件则静默跳过）。"""
    if not draft_id:
        return None
    draft = store.consume_draft(draft_id, contact_id)
    if draft is None:
        return None

    # 期间有新骑手消息进来则上下文已变，不记录为草稿改写
    if store.latest_customer_message_id(contact_id) != draft.get("last_customer_id"):
        return None

    sent_list = sent_messages if isinstance(sent_messages, list) else ([sent_messages] if sent_messages else [])
    sent_texts = [str(m.get("text") or "") for m in sent_list if m and str(m.get("text") or "").strip()]
    if not sent_texts:
        return None

    raw_rejected = join_bubbles(split_bubbles(draft["text"]))
    raw_chosen = join_bubbles(sent_texts)
    if not raw_rejected or not raw_chosen or _compact_ws(raw_chosen) == _compact_ws(raw_rejected):
        return None

    base_sample = draft.get("sample") or {}
    redacted_context = list(base_sample.get("context") or [])
    redacted_rejected = str(base_sample.get("rejected") or "")

    redactor = Redactor(
        names=_collect_redact_names(ws, contact_id),
        allow=_collect_redact_allow(ws, config, redact_allow),
    )
    redacted_chosen = redactor(raw_chosen)
    if _compact_ws(redacted_chosen) == _compact_ws(redacted_rejected):
        return None

    edit_ratio = normalized_edit_distance(redacted_rejected, redacted_chosen)
    if edit_ratio > DRAFT_MAX_EDIT_RATIO:
        return None

    has_rewrite, dpo_eligible, ineligible_reason = _evaluate_dpo(
        context=redacted_context,
        raw_rejected=raw_rejected,
        raw_chosen=raw_chosen,
        redacted_rejected=redacted_rejected,
        redacted_chosen=redacted_chosen,
        has_rewrite_input=True,
    )
    if not has_rewrite:
        return None

    merged_redaction = dict(base_sample.get("redaction") or {})
    for k, v in redactor.counts.items():
        merged_redaction[k] = merged_redaction.get(k, 0) + v

    sample = {
        "v": 1,
        "context": redacted_context,
        "rejected": redacted_rejected,
        "chosen": redacted_chosen,
        "comment": "",
        "edit_ratio": edit_ratio,
        "tool_trace": list(base_sample.get("tool_trace") or []),
        "redaction": merged_redaction,
    }
    sha = _sample_sha(redacted_context, redacted_chosen, redacted_rejected, "")
    draft_meta = draft.get("meta") or {}
    meta_fields = {k: draft_meta.get(k) for k in _META_KEYS}

    return store.upsert_annotation(
        {
            "contact_id": contact_id,
            "turn_key": f"draft:{draft_id}",
            "message_ids": [int(m["id"]) for m in sent_list if m and m.get("id") is not None],
            "source": "draft_edit",
            "edits": [{"message_id": None, "bubbles": sent_texts, "comment": None}],
            "comment": "",
            "has_rewrite": True,
            "dpo_eligible": dpo_eligible,
            "ineligible_reason": ineligible_reason,
            "sample": sample,
            "sample_sha": sha,
            **meta_fields,
        }
    )


# ---- DPO 导出 ----

def is_eval_contact(contact_id: str) -> bool:
    """按骑手维度确定性划入 eval（约 10%），防止同一骑手泄漏到 train 与 eval。"""
    digest = hashlib.sha256(str(contact_id).encode("utf-8")).hexdigest()
    return int(digest[:8], 16) % 10 == 0


def parse_timestamp(value: str | float | int | None, name: str = "time") -> float | None:
    if value is None or value == "":
        return None
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return float(value)
    text = str(value).strip()
    try:
        return float(text)
    except ValueError:
        pass
    try:
        return datetime.fromisoformat(text.replace("Z", "+00:00")).timestamp()
    except ValueError as e:
        raise AnnotationValidationError(f"{name} 时间格式无效：{value!r}") from e


def validate_export_params(
    *,
    fmt: str = "trl",
    split: str = "all",
    system: str = "sft",
    source: str | None = None,
    since: str | float | int | None = None,
    until: str | float | int | None = None,
) -> tuple[str, str, str, str | None, float | None, float | None]:
    fmt_norm = (fmt or "trl").strip().lower()
    if fmt_norm not in DPO_FORMATS:
        raise AnnotationValidationError(f"format 只能取：{' / '.join(DPO_FORMATS)}")
    split_norm = (split or "all").strip().lower()
    if split_norm not in DPO_SPLITS:
        raise AnnotationValidationError(f"split 只能取：{' / '.join(DPO_SPLITS)}")
    system_norm = (system or "sft").strip().lower()
    if system_norm not in DPO_SYSTEMS:
        raise AnnotationValidationError(f"system 只能取：{' / '.join(DPO_SYSTEMS)}")
    source_norm = (source or "").strip().lower() or None
    if source_norm and source_norm not in ANNOTATION_SOURCES:
        raise AnnotationValidationError(f"source 只能取：{' / '.join(ANNOTATION_SOURCES)}")
    since_ts = parse_timestamp(since, "since")
    until_ts = parse_timestamp(until, "until")
    return fmt_norm, split_norm, system_norm, source_norm, since_ts, until_ts


def format_dpo_record(
    ann: dict[str, Any],
    *,
    fmt: str = "trl",
    system: str = "sft",
    include_meta: bool = False,
) -> dict[str, Any]:
    """将单条 dpo_eligible 标注转为 TRL / LLaMA-Factory / MLX 偏好对记录。"""
    sample = ann["sample"]
    context = [dict(m) for m in (sample.get("context") or [])]
    chosen_text = str(sample["chosen"])
    rejected_text = str(sample["rejected"])

    prompt_msgs = [{"role": "system", "content": SFT_SYSTEM}, *context] if system == "sft" else list(context)

    if fmt == "trl":
        record: dict[str, Any] = {
            "prompt": prompt_msgs,
            "chosen": [{"role": "assistant", "content": chosen_text}],
            "rejected": [{"role": "assistant", "content": rejected_text}],
        }
    elif fmt == "llamafactory":
        role_map = {"user": "human", "assistant": "gpt", "system": "system"}
        convs = [{"from": role_map.get(m["role"], m["role"]), "value": m["content"]} for m in context]
        record = {
            "conversations": convs,
            "chosen": {"from": "gpt", "value": chosen_text},
            "rejected": {"from": "gpt", "value": rejected_text},
        }
        if system == "sft":
            record["system"] = SFT_SYSTEM
    elif fmt == "mlx":
        last_user = next((m["content"] for m in reversed(context) if m.get("role") == "user"), "")
        record = {
            "prompt": last_user,
            "chosen": {"messages": [*prompt_msgs, {"role": "assistant", "content": chosen_text}]},
            "rejected": {"messages": [*prompt_msgs, {"role": "assistant", "content": rejected_text}]},
        }
    else:
        raise AnnotationValidationError(f"不支持的导出格式：{fmt}")

    if include_meta:
        split_name = "eval" if is_eval_contact(ann["contact_id"]) else "train"
        record["meta"] = {
            "annotation_id": ann["id"],
            "turn_key": ann["turn_key"],
            "source": ann["source"],
            "split": split_name,
            "sample_sha": ann["sample_sha"],
            "edit_ratio": sample.get("edit_ratio", 0.0),
            "contact_hash": hashlib.sha256(str(ann["contact_id"]).encode("utf-8")).hexdigest()[:12],
            "agent_id": ann.get("agent_id"),
            "persona_id": ann.get("persona_id"),
            "persona_version": ann.get("persona_version"),
            "provider": ann.get("provider"),
            "model": ann.get("model"),
            "base_model": ann.get("base_model"),
            "lora": ann.get("lora"),
            "prompt_sha": ann.get("prompt_sha"),
            "created_at": ann.get("created_at"),
            "updated_at": ann.get("updated_at"),
        }
    return record


def iter_dpo_records(
    store: Store,
    *,
    fmt: str = "trl",
    agent_id: str | None = None,
    persona_id: str | None = None,
    persona_version: str | None = None,
    model: str | None = None,
    lora: str | None = None,
    source: str | None = None,
    since: str | float | int | None = None,
    until: str | float | int | None = None,
    split: str = "all",
    system: str = "sft",
    include_meta: bool = False,
) -> Iterator[dict[str, Any]]:
    """按筛选条件、sample_sha 去重与按骑手 eval 划分流式产出 DPO 偏好对。"""
    fmt_norm, split_norm, system_norm, source_norm, since_ts, until_ts = validate_export_params(
        fmt=fmt, split=split, system=system, source=source, since=since, until=until,
    )
    rows = store.query_dpo_annotations(
        agent_id=agent_id,
        persona_id=persona_id,
        persona_version=persona_version,
        model=model,
        lora=lora,
        source=source_norm,
        since=since_ts,
        until=until_ts,
    )
    seen_sha: set[str] = set()
    for ann in rows:
        sha = str(ann.get("sample_sha") or "")
        if sha and sha in seen_sha:
            continue
        is_eval = is_eval_contact(ann["contact_id"])
        if split_norm == "eval" and not is_eval:
            continue
        if split_norm == "train" and is_eval:
            continue
        sample = ann.get("sample") or {}
        if not sample.get("chosen") or not sample.get("rejected"):
            continue
        if sha:
            seen_sha.add(sha)
        yield format_dpo_record(ann, fmt=fmt_norm, system=system_norm, include_meta=include_meta)


__all__ = [
    "ANNOTATION_SOURCES",
    "CONTEXT_LIMIT",
    "DPO_FORMATS",
    "DPO_SPLITS",
    "DPO_SYSTEMS",
    "DRAFT_MAX_EDIT_RATIO",
    "AnnotationNotFoundError",
    "AnnotationValidationError",
    "ResolvedTurn",
    "RevisionConflictError",
    "TurnActiveError",
    "build_context",
    "create_draft",
    "format_dpo_record",
    "freeze",
    "is_eval_contact",
    "iter_dpo_records",
    "normalized_edit_distance",
    "parse_timestamp",
    "record_draft_edit",
    "resolve_turn",
    "save_annotation",
    "validate_export_params",
]
