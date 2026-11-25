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
DPO_SOURCE_FILTERS = (*ANNOTATION_SOURCES, "review")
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


def _normalize_tool_trace(tool_trace: list[dict[str, Any]] | None) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for ev in tool_trace or []:
        if not isinstance(ev, dict):
            continue
        item: dict[str, Any] = {
            "name": str(ev.get("name") or ""),
            "arguments": ev.get("arguments") if isinstance(ev.get("arguments"), dict) else {},
            "ok": bool(ev.get("ok", True)),
            "result": ev.get("result"),
        }
        if ev.get("staged"):
            item["staged"] = True
        out.append(item)
    return out


def format_public_draft(store: Store, draft: dict[str, Any]) -> dict[str, Any]:
    """格式化返回给前端和 SSE 的待审批实时草稿对象（外接工具参数脱敏）。"""
    cid = str(draft["contact_id"])
    latest_customer_id = store.latest_customer_message_id(cid)
    actions = [
        {
            "id": str(a.get("id") or ""),
            "name": str(a.get("name") or ""),
            "arguments": {} if a.get("private") else (a.get("arguments") if isinstance(a.get("arguments"), dict) else {}),
            "writes": True,
        }
        for a in (draft.get("pending_actions") or [])
        if isinstance(a, dict) and a.get("name")
    ]
    return {
        "id": draft["id"],
        "contact_id": cid,
        "text": draft["text"],
        "bubbles": split_bubbles(draft["text"]),
        "tool_trace": draft.get("tool_trace") or [],
        "pending_actions": actions,
        "turn_id": draft.get("turn_id"),
        "status": draft.get("status") or "open",
        "last_customer_id": draft.get("last_customer_id"),
        "stale": draft.get("last_customer_id") != latest_customer_id,
        "meta": draft.get("meta") or {},
        "created_at": draft["created_at"],
        "updated_at": draft.get("updated_at") or draft["created_at"],
    }


def create_draft(
    store: Store,
    ws: Any,
    contact_id: str,
    text: str,
    *,
    meta: dict[str, Any] | None = None,
    tool_trace: list[dict[str, Any]] | None = None,
    pending_actions: list[dict[str, Any]] | None = None,
    turn_id: str | None = None,
    supersede_open: bool = True,
    redact_allow: Iterable[str] = (),
    config: dict[str, Any] | None = None,
) -> dict[str, Any] | None:
    """冻结当前上下文与工具轨迹并将 AI 实时草稿写入 ai_drafts。"""
    cleaned = join_bubbles(split_bubbles(text))
    actions = [a for a in (pending_actions or []) if isinstance(a, dict) and a.get("name")]
    if not cleaned and not actions:
        return None
    draft_id = uuid.uuid4().hex[:12]
    all_rows = store.all_messages(contact_id)
    raw_context = build_context(all_rows, limit=CONTEXT_LIMIT)
    last_customer_id = store.latest_customer_message_id(contact_id)
    norm_trace = _normalize_tool_trace(tool_trace)

    redactor = Redactor(
        names=_collect_redact_names(ws, contact_id),
        allow=_collect_redact_allow(ws, config, redact_allow),
    )
    redacted_context = [{"role": m["role"], "content": redactor(m["content"])} for m in raw_context]
    redacted_rejected = redactor(cleaned) if cleaned else ""
    redacted_tool_trace = _redact_value(redactor, norm_trace)
    frozen_sample = {
        "v": 1,
        "context": redacted_context,
        "rejected": redacted_rejected,
        "chosen": None,
        "comment": "",
        "edit_ratio": 0.0,
        "tool_trace": redacted_tool_trace,
        "redaction": dict(redactor.counts),
    }
    return store.save_draft(
        draft_id,
        contact_id,
        cleaned,
        frozen_sample,
        last_customer_id,
        meta=meta or {},
        tool_trace=norm_trace,
        pending_actions=actions,
        turn_id=turn_id,
        supersede_open=supersede_open,
    )


def record_draft_edit(
    store: Store,
    ws: Any,
    contact_id: str,
    draft_id: str,
    sent_messages: list[dict[str, Any]] | dict[str, Any],
    *,
    comment: str = "",
    draft: dict[str, Any] | None = None,
    max_edit_ratio: float | None = DRAFT_MAX_EDIT_RATIO,
    allow_comment_only: bool = False,
    rejected_actions: list[dict[str, Any]] | None = None,
    redact_allow: Iterable[str] = (),
    config: dict[str, Any] | None = None,
) -> dict[str, Any] | None:
    """人工审阅/改写实时草稿并发送后自动生成 draft_edit 标注（保留完整 tool_trace 与批注）。"""
    if not draft_id:
        return None
    if draft is None:
        draft = store.consume_draft(draft_id, contact_id)
    if draft is None:
        return None

    # 期间有新骑手消息进来则上下文已变，不记录为 DPO 偏好对（但显式批注仍可留作 Dreaming 参考时走注释）
    stale = store.latest_customer_message_id(contact_id) != draft.get("last_customer_id")
    if stale and not allow_comment_only:
        return None

    sent_list = sent_messages if isinstance(sent_messages, list) else ([sent_messages] if sent_messages else [])
    sent_texts = [str(m.get("text") or "") for m in sent_list if m and str(m.get("text") or "").strip()]

    raw_rejected = join_bubbles(split_bubbles(draft["text"]))
    raw_chosen = join_bubbles(sent_texts) if sent_texts else ""
    user_comment = str(comment or "").strip()
    rej_names = [str(a.get("name") or "").strip() for a in (rejected_actions or []) if isinstance(a, dict) and a.get("name")]
    comment_parts = [p for p in (user_comment, (f"已取消待执行操作：{'、'.join(rej_names)}" if rej_names else "")) if p]
    combined_comment = "\n".join(comment_parts)

    text_changed = bool(raw_rejected and raw_chosen and _compact_ws(raw_chosen) != _compact_ws(raw_rejected))
    if stale:
        text_changed = False
    if not text_changed and not (allow_comment_only and combined_comment):
        return None

    base_sample = draft.get("sample") or {}
    redacted_context = list(base_sample.get("context") or [])
    redacted_rejected = str(base_sample.get("rejected") or "")

    redactor = Redactor(
        names=_collect_redact_names(ws, contact_id),
        allow=_collect_redact_allow(ws, config, redact_allow),
    )
    redacted_chosen = redactor(raw_chosen) if text_changed else None
    redacted_comment = redactor(combined_comment) if combined_comment else ""
    if redacted_chosen is not None and _compact_ws(redacted_chosen) == _compact_ws(redacted_rejected):
        text_changed = False
        redacted_chosen = None
        if not (allow_comment_only and redacted_comment):
            return None

    edit_ratio = normalized_edit_distance(redacted_rejected, redacted_chosen) if redacted_chosen is not None else 0.0
    if text_changed and max_edit_ratio is not None and edit_ratio > max_edit_ratio:
        if not (allow_comment_only and redacted_comment):
            return None
        text_changed = False
        redacted_chosen = None
        edit_ratio = 0.0

    has_rewrite, dpo_eligible, ineligible_reason = _evaluate_dpo(
        context=redacted_context,
        raw_rejected=raw_rejected,
        raw_chosen=raw_chosen if text_changed else None,
        redacted_rejected=redacted_rejected,
        redacted_chosen=redacted_chosen,
        has_rewrite_input=text_changed,
    )
    if not has_rewrite and not (allow_comment_only and redacted_comment):
        return None

    merged_redaction = dict(base_sample.get("redaction") or {})
    for k, v in redactor.counts.items():
        merged_redaction[k] = merged_redaction.get(k, 0) + v

    stored_chosen = redacted_chosen if has_rewrite else None
    sample: dict[str, Any] = {
        "v": 1,
        "context": redacted_context,
        "rejected": redacted_rejected,
        "chosen": stored_chosen,
        "comment": redacted_comment,
        "edit_ratio": edit_ratio if has_rewrite else 0.0,
        "tool_trace": list(base_sample.get("tool_trace") or []),
        "redaction": merged_redaction,
    }
    if rej_names:
        sample["rejected_actions"] = rej_names
    sha = _sample_sha(redacted_context, stored_chosen, redacted_rejected, redacted_comment)
    draft_meta = draft.get("meta") or {}
    meta_fields = {k: draft_meta.get(k) for k in _META_KEYS}

    edits_payload = (
        [{"message_id": None, "bubbles": sent_texts, "comment": None}]
        if has_rewrite and sent_texts
        else []
    )
    return store.upsert_annotation(
        {
            "contact_id": contact_id,
            "turn_key": f"draft:{draft_id}",
            "message_ids": [int(m["id"]) for m in sent_list if m and m.get("id") is not None],
            "source": "draft_edit",
            "edits": edits_payload,
            "comment": combined_comment,
            "has_rewrite": has_rewrite,
            "dpo_eligible": dpo_eligible,
            "ineligible_reason": ineligible_reason,
            "sample": sample,
            "sample_sha": sha,
            **meta_fields,
        }
    )


def record_draft_discard(
    store: Store,
    ws: Any,
    contact_id: str,
    draft: dict[str, Any],
    *,
    comment: str = "",
    redact_allow: Iterable[str] = (),
    config: dict[str, Any] | None = None,
) -> dict[str, Any] | None:
    """丢弃实时草稿时若人工填写了原因批注，生成仅批注 draft_edit 记录供 Dreaming 归因。"""
    clean_comment = str(comment or "").strip()
    if not clean_comment:
        return None
    base_sample = draft.get("sample") or {}
    redacted_context = list(base_sample.get("context") or [])
    redacted_rejected = str(base_sample.get("rejected") or "")
    redactor = Redactor(
        names=_collect_redact_names(ws, contact_id),
        allow=_collect_redact_allow(ws, config, redact_allow),
    )
    redacted_comment = redactor(clean_comment)
    merged_redaction = dict(base_sample.get("redaction") or {})
    for k, v in redactor.counts.items():
        merged_redaction[k] = merged_redaction.get(k, 0) + v
    sample = {
        "v": 1,
        "context": redacted_context,
        "rejected": redacted_rejected,
        "chosen": None,
        "comment": redacted_comment,
        "edit_ratio": 0.0,
        "tool_trace": list(base_sample.get("tool_trace") or []),
        "redaction": merged_redaction,
        "discarded": True,
    }
    sha = _sample_sha(redacted_context, None, redacted_rejected, redacted_comment)
    draft_meta = draft.get("meta") or {}
    meta_fields = {k: draft_meta.get(k) for k in _META_KEYS}
    return store.upsert_annotation(
        {
            "contact_id": contact_id,
            "turn_key": f"draft:{draft['id']}",
            "message_ids": [],
            "source": "draft_edit",
            "edits": [],
            "comment": clean_comment,
            "has_rewrite": False,
            "dpo_eligible": False,
            "ineligible_reason": "no_rewrite",
            "sample": sample,
            "sample_sha": sha,
            **meta_fields,
        }
    )


def update_annotation_feedback(
    store: Store,
    ws: Any,
    annotation_id: int,
    *,
    comment: str | None = None,
    chosen_bubbles: list[str] | None = None,
    expected_revision: int | None = None,
    redact_allow: Iterable[str] = (),
    config: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """复盘编辑已有标注（尤其是实时草稿 draft_edit 的批注与改写定稿），重新脱敏并重置 Dreaming 状态。"""
    existing = store.annotation(annotation_id)
    if existing is None:
        raise AnnotationNotFoundError(f"标注不存在：{annotation_id}")
    cid = existing["contact_id"]
    base_sample = dict(existing.get("sample") or {})
    redacted_context = list(base_sample.get("context") or [])
    redacted_rejected = str(base_sample.get("rejected") or "")

    redactor = Redactor(
        names=_collect_redact_names(ws, cid),
        allow=_collect_redact_allow(ws, config, redact_allow),
    )

    next_comment = existing["comment"] if comment is None else str(comment).strip()
    next_edits = list(existing.get("edits") or [])
    has_rewrite = bool(existing["has_rewrite"])
    dpo_eligible = bool(existing["dpo_eligible"])
    ineligible_reason = existing.get("ineligible_reason")
    stored_chosen = base_sample.get("chosen")
    edit_ratio = float(base_sample.get("edit_ratio") or 0.0)

    if chosen_bubbles is not None:
        if not isinstance(chosen_bubbles, list) or any(not isinstance(b, str) for b in chosen_bubbles):
            raise AnnotationValidationError("chosen_bubbles 必须是字符串列表")
        cleaned = [clean_bubble_text(b) for b in chosen_bubbles if clean_bubble_text(b)]
        if not cleaned:
            if not next_comment:
                raise AnnotationValidationError("改写内容与批注不能同时为空")
            next_edits = []
            stored_chosen = None
            has_rewrite = False
            dpo_eligible = False
            ineligible_reason = "no_rewrite"
            edit_ratio = 0.0
        else:
            raw_chosen = join_bubbles(cleaned)
            redacted_chosen = redactor(raw_chosen)
            has_rewrite, dpo_eligible, ineligible_reason = _evaluate_dpo(
                context=redacted_context,
                raw_rejected=redacted_rejected,
                raw_chosen=raw_chosen,
                redacted_rejected=redacted_rejected,
                redacted_chosen=redacted_chosen,
                has_rewrite_input=True,
            )
            if not has_rewrite and not next_comment:
                raise AnnotationValidationError("改写内容与原文相同且批注为空")
            stored_chosen = redacted_chosen if has_rewrite else None
            edit_ratio = normalized_edit_distance(redacted_rejected, stored_chosen) if stored_chosen is not None else 0.0
            next_edits = [{"message_id": None, "bubbles": cleaned, "comment": None}] if has_rewrite else []
    elif not has_rewrite and not next_comment:
        raise AnnotationValidationError("改写内容与批注不能同时为空")

    redacted_comment = redactor(next_comment) if next_comment else ""
    merged_redaction = dict(base_sample.get("redaction") or {})
    for k, v in redactor.counts.items():
        merged_redaction[k] = merged_redaction.get(k, 0) + v

    next_sample = {
        **base_sample,
        "chosen": stored_chosen,
        "comment": redacted_comment,
        "edit_ratio": edit_ratio,
        "redaction": merged_redaction,
    }
    sha = _sample_sha(redacted_context, stored_chosen, redacted_rejected, redacted_comment)
    updated = store.update_annotation_by_id(
        annotation_id,
        {
            "edits": next_edits,
            "comment": next_comment,
            "has_rewrite": has_rewrite,
            "dpo_eligible": dpo_eligible,
            "ineligible_reason": ineligible_reason,
            "sample": next_sample,
            "sample_sha": sha,
        },
        expected_revision=expected_revision,
    )
    if updated is None:
        raise AnnotationNotFoundError(f"标注不存在：{annotation_id}")
    return updated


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
    if source_norm and source_norm not in DPO_SOURCE_FILTERS:
        raise AnnotationValidationError(f"source 只能取：{' / '.join(DPO_SOURCE_FILTERS)}")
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
            "stage": "realtime_draft" if ann["source"] == "draft_edit" else "post_hoc_review",
            "split": split_name,
            "sample_sha": ann["sample_sha"],
            "edit_ratio": sample.get("edit_ratio", 0.0),
            "comment": sample.get("comment") or "",
            "tool_trace": list(sample.get("tool_trace") or []),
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
    "DPO_SOURCE_FILTERS",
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
    "format_public_draft",
    "freeze",
    "is_eval_contact",
    "iter_dpo_records",
    "normalized_edit_distance",
    "parse_timestamp",
    "record_draft_discard",
    "record_draft_edit",
    "resolve_turn",
    "save_annotation",
    "update_annotation_feedback",
    "validate_export_params",
]
