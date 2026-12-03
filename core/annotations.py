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
ANNOTATION_SOURCES = ("selection", "message", "draft_edit", "human_reply")
DPO_SOURCE_FILTERS = (*ANNOTATION_SOURCES, "review")
_META_KEYS = ("agent_id", "persona_id", "persona_version", "provider", "model", "base_model", "lora", "prompt_sha")
_WS_RE = re.compile(r"\s+")
_FEEDBACK_LEAK_RE = re.compile(r"<\s*/?\s*human-review-feedback\b", re.I)
_UNSET: Any = object()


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
    first_outbound_id: int | None = None

    @property
    def message_ids(self) -> list[int]:
        return [int(m["id"]) for m in self.bubbles]


def _compact_ws(text: str) -> str:
    return _WS_RE.sub("", text or "")


def _contains_feedback_leak(value: Any) -> bool:
    """递归检查文本、字典或轨迹中是否残留内部评审标签 <human-review-feedback>。"""
    if isinstance(value, str):
        return bool(_FEEDBACK_LEAK_RE.search(value))
    if isinstance(value, dict):
        return any(_contains_feedback_leak(k) or _contains_feedback_leak(v) for k, v in value.items())
    if isinstance(value, (list, tuple)):
        return any(_contains_feedback_leak(item) for item in value)
    return False


def _sanitize_tool_schemas(tools: list[dict[str, Any]] | None) -> list[dict[str, Any]]:
    """精简并保留公开可用的 OpenAI function calling 工具 Schema，供 TRL 工具型 DPO 导出。"""
    out: list[dict[str, Any]] = []
    for item in tools or []:
        if not isinstance(item, dict):
            continue
        fn = item.get("function")
        if not isinstance(fn, dict):
            continue
        name = str(fn.get("name") or "").strip()
        if not name:
            continue
        params = fn.get("parameters") if isinstance(fn.get("parameters"), dict) else {"type": "object", "properties": {}}
        out.append({
            "type": "function",
            "function": {
                "name": name,
                "description": str(fn.get("description") or ""),
                "parameters": json.loads(json.dumps(params, ensure_ascii=False, default=str)),
            },
        })
    return out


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


def _annotation_meta(meta):
    fields = {k: meta.get(k) for k in _META_KEYS}
    if fields["agent_id"]:
        fields["persona_id"] = fields["agent_id"]
    return fields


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
        outbound = [m for m in rows if m["role"] == "agent" and m["kind"] in ("text", "file", "location")]
        first_outbound_id = min((int(m["id"]) for m in outbound), default=int(bubbles[0]["id"]))
        tool_events = [m for m in rows if m["kind"] == "event" and (m.get("meta") or {}).get("event") == "tool"]
        return ResolvedTurn(
            turn_key=turn_id,
            bubbles=bubbles,
            tool_events=tool_events,
            meta=_extract_turn_meta(bubbles),
            first_outbound_id=first_outbound_id,
        )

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

    segment_rows = all_msgs[start : end + 1]
    bubbles = [
        m for m in segment_rows
        if m["role"] == "agent" and m["kind"] == "text" and not (m.get("meta") or {}).get("turn_id")
    ]
    if not bubbles:
        bubbles = [msg]
    outbound = [
        m for m in segment_rows
        if m["role"] == "agent" and m["kind"] in ("text", "file", "location") and not (m.get("meta") or {}).get("turn_id")
    ]
    first_outbound_id = min((int(m["id"]) for m in outbound), default=int(bubbles[0]["id"]))
    return ResolvedTurn(
        turn_key=f"legacy:{bubbles[0]['id']}",
        bubbles=bubbles,
        tool_events=[],
        meta=_extract_turn_meta(bubbles),
        first_outbound_id=first_outbound_id,
    )


def _normalize_tool_feedback(items: list[dict[str, Any]] | None) -> list[dict[str, Any]]:
    """校验并规范化工具调用的拒绝/标错反馈列表。"""
    if items is None:
        return []
    if not isinstance(items, list):
        raise AnnotationValidationError("tool_feedback 必须是列表")
    by_key: dict[tuple[int, str, str], dict[str, Any]] = {}
    for idx, entry in enumerate(items):
        if not isinstance(entry, dict):
            raise AnnotationValidationError("tool_feedback 项必须是对象")
        raw_step = entry.get("step_index", idx)
        if isinstance(raw_step, bool) or not isinstance(raw_step, int) or raw_step < 0:
            raise AnnotationValidationError(f"tool_feedback.step_index 无效：{raw_step!r}")
        tool_name = str(entry.get("tool_name") or "").strip()
        if not tool_name:
            raise AnnotationValidationError("tool_feedback.tool_name 不能为空")
        verdict = str(entry.get("verdict") or "reject").strip().lower()
        if verdict not in ("reject", "issue"):
            raise AnnotationValidationError(f"tool_feedback.verdict 无效：{verdict!r}")
        reason = str(entry.get("reason") or "").strip()
        if not reason:
            raise AnnotationValidationError(f"工具 {tool_name} 的标错/拒绝原因不能为空")
        item: dict[str, Any] = {
            "step_index": raw_step,
            "tool_name": tool_name,
            "verdict": verdict,
            "reason": reason,
        }
        action_id = str(entry.get("action_id") or "").strip()
        if action_id:
            item["action_id"] = action_id
        raw_attempt = entry.get("attempt")
        if raw_attempt is not None and not isinstance(raw_attempt, bool):
            try:
                att = int(raw_attempt)
                if att >= 1:
                    item["attempt"] = att
            except (TypeError, ValueError):
                pass
        by_key[(raw_step, tool_name, action_id)] = item
    return sorted(by_key.values(), key=lambda x: (x["step_index"], x["tool_name"], x.get("action_id", "")))


def _collect_lineage_feedback(
    chain: list[dict[str, Any]],
    rejected_actions: list[dict[str, Any]] | None = None,
    rejected_action_reasons: dict[str, str] | None = None,
) -> tuple[list[str], list[dict[str, Any]], list[str]]:
    """汇总拒稿重试谱系与发送时取消写操作的文字批注与工具反馈，单调分配 step_index 避免跨版同名工具覆盖。"""
    tool_feedback_raw: list[dict[str, Any]] = []
    prior_reason_lines: list[str] = []
    step_counter = 0

    for prev in chain[:-1]:
        attempt = int(prev.get("attempt") or 1)
        prev_reason = str(prev.get("reject_reason") or "").strip()
        if prev_reason:
            line = f"第{attempt}版：{prev_reason}" if len(chain) > 2 else prev_reason
            if line not in prior_reason_lines:
                prior_reason_lines.append(line)
        prev_rej_ids = {str(x) for x in (prev.get("rejected_action_ids") or []) if str(x)}
        for act in prev.get("pending_actions") or []:
            if isinstance(act, dict) and str(act.get("id") or "") in prev_rej_ids and act.get("name"):
                entry: dict[str, Any] = {
                    "step_index": step_counter,
                    "tool_name": str(act["name"]).strip(),
                    "verdict": "reject",
                    "reason": prev_reason or "已驳回",
                    "attempt": attempt,
                }
                if act.get("id"):
                    entry["action_id"] = str(act["id"])
                tool_feedback_raw.append(entry)
                step_counter += 1

    reason_map = {str(k): str(v or "").strip() for k, v in (rejected_action_reasons or {}).items()}
    final_attempt = int(chain[-1].get("attempt") or len(chain) or 1) if chain else 1
    rej_names: list[str] = []
    for act in rejected_actions or []:
        if not isinstance(act, dict) or not act.get("name"):
            continue
        aname = str(act["name"]).strip()
        aid = str(act.get("id") or "")
        rej_names.append(aname)
        areason = reason_map.get(aid) or "已取消待执行操作"
        entry = {
            "step_index": step_counter,
            "tool_name": aname,
            "verdict": "reject",
            "reason": areason,
            "attempt": final_attempt,
        }
        if aid:
            entry["action_id"] = aid
        tool_feedback_raw.append(entry)
        step_counter += 1

    norm_tf = _normalize_tool_feedback(tool_feedback_raw) if tool_feedback_raw else []
    return prior_reason_lines, norm_tf, rej_names


def _format_tool_feedback_lines(items: list[dict[str, Any]] | None) -> list[str]:
    out: list[str] = []
    for it in items or []:
        tname = str(it.get("tool_name") or "").strip()
        reason = str(it.get("reason") or "").strip()
        if tname and reason:
            line = f"[工具 {tname}] {reason}"
            if line not in out:
                out.append(line)
    return out


def _normalize_and_apply_edits(
    bubbles: list[dict[str, Any]],
    edits: list[dict[str, Any]],
    comment: str,
    *,
    has_tool_feedback: bool = False,
) -> tuple[list[dict[str, Any]], str, str | None, bool]:
    """校验并合成整轮改写文本，返回 (normalized_edits, source, raw_chosen_or_none, has_rewrite_input)。"""
    if not isinstance(edits, list):
        raise AnnotationValidationError("edits 必须是列表")
    top_comment = str(comment or "").strip()
    raw_rejected = join_bubbles(m["text"] for m in bubbles)

    if not edits:
        if not top_comment and not has_tool_feedback:
            raise AnnotationValidationError("请填写改写内容、工具标错或批注")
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
        if _compact_ws(raw_chosen) == _compact_ws(raw_rejected) and not top_comment and not entry_comment and not has_tool_feedback:
            raise AnnotationValidationError("改写内容与原文相同且批注为空")
        norm = [{"message_id": None, "bubbles": cleaned_bubbles, "comment": entry_comment}]
        return norm, "message", raw_chosen, True

    # span 模式：同一轮允许多个互不重叠的片段修改
    bubble_by_id = {int(m["id"]): m for m in bubbles}
    by_mid: dict[int, list[dict[str, Any]]] = {}
    has_any_replacement = False
    has_any_comment = bool(top_comment) or has_tool_feedback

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


def _combined_comment(
    top_comment: str,
    edits: list[dict[str, Any]],
    tool_feedback: list[dict[str, Any]] | None = None,
) -> str:
    parts: list[str] = []
    for text in [
        top_comment,
        *(str(e.get("comment") or "") for e in edits),
        *_format_tool_feedback_lines(tool_feedback),
    ]:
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
    stale: bool = False,
) -> tuple[bool, bool, str | None]:
    """返回 (has_rewrite, dpo_eligible, ineligible_reason)。"""
    has_real_rewrite = bool(
        has_rewrite_input
        and raw_chosen is not None
        and redacted_chosen is not None
        and _compact_ws(raw_chosen) != _compact_ws(raw_rejected)
        and _compact_ws(redacted_chosen) != _compact_ws(redacted_rejected)
    )
    if turn_incomplete:
        return bool(has_rewrite_input and raw_chosen is not None), False, "turn_incomplete"
    if stale:
        return has_real_rewrite, False, "stale_context"
    if not has_rewrite_input or raw_chosen is None or redacted_chosen is None:
        return False, False, "no_rewrite"
    if _compact_ws(raw_chosen) == _compact_ws(raw_rejected) or _compact_ws(redacted_chosen) == _compact_ws(redacted_rejected):
        return False, False, "same_as_rejected"
    if not context or context[-1].get("role") != "user":
        return True, False, "context_not_user_last"
    if (
        agent_loop._unsafe_text(raw_chosen)
        or agent_loop._unsafe_text(redacted_chosen)
        or _contains_feedback_leak(raw_chosen)
        or _contains_feedback_leak(redacted_chosen)
        or _contains_feedback_leak(raw_rejected)
        or _contains_feedback_leak(redacted_rejected)
        or _contains_feedback_leak(context)
    ):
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
    tool_feedback: list[dict[str, Any]] | None = None,
    redact_allow: Iterable[str] = (),
    config: dict[str, Any] | None = None,
    turn_incomplete: bool = False,
) -> tuple[dict[str, Any], str, bool, bool, str | None]:
    """生成脱敏冻结快照 sample，并返回 (sample, sample_sha, has_rewrite, dpo_eligible, ineligible_reason)。"""
    first_id = int(turn.first_outbound_id) if turn.first_outbound_id is not None else int(turn.bubbles[0]["id"])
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
    redacted_tool_feedback = _redact_value(redactor, list(tool_feedback or []))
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
        "entry_mode": "human_rewrite" if has_rewrite else "critique_only",
        "chosen_human_written": has_rewrite,
        "comment": redacted_comment,
        "edit_ratio": edit_ratio,
        "tool_trace": redacted_tool_trace,
        "tool_feedback": redacted_tool_feedback,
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
    tool_feedback: list[dict[str, Any]] | None = None,
    expected_revision: int | None = None,
    redact_allow: Iterable[str] = (),
    config: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """解析轮次、校验并写入/更新一条轮次级标注（支持文本划词/改写与工具标错）。"""
    turn = resolve_turn(store, contact_id, message_id)
    if agent_loop.is_turn_active(store, contact_id, turn.turn_key, turn.message_ids):
        raise TurnActiveError("AI 还在回复，请等本轮完成后再标注")

    norm_tool_feedback = _normalize_tool_feedback(tool_feedback)
    norm_edits, source, raw_chosen, has_rewrite_input = _normalize_and_apply_edits(
        turn.bubbles, edits, comment, has_tool_feedback=bool(norm_tool_feedback)
    )
    combined = _combined_comment(comment, norm_edits, norm_tool_feedback)
    sample, sha, has_rewrite, dpo_eligible, ineligible_reason = freeze(
        store,
        contact_id,
        turn,
        ws=ws,
        raw_chosen=raw_chosen,
        has_rewrite_input=has_rewrite_input,
        comment=combined,
        tool_feedback=norm_tool_feedback,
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
            "tool_feedback": norm_tool_feedback,
            "has_rewrite": has_rewrite,
            "dpo_eligible": dpo_eligible,
            "ineligible_reason": ineligible_reason,
            "sample": sample,
            "sample_sha": sha,
            **_annotation_meta(turn.meta),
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
        if ev.get("tool_call_id"):
            item["tool_call_id"] = str(ev["tool_call_id"])
        if ev.get("staged"):
            item["staged"] = True
        if isinstance(ev.get("wiki_sources"), list):
            item["wiki_sources"] = [str(s) for s in ev["wiki_sources"] if isinstance(s, str) and s]
        out.append(item)
    return out


def _readonly_tool_signature(tool_trace: list[dict[str, Any]] | None) -> list[tuple[str, str]]:
    """提取只读工具调用的签名序列，供兼容判断使用。"""
    sig: list[tuple[str, str]] = []
    for ev in tool_trace or []:
        if not isinstance(ev, dict) or ev.get("staged"):
            continue
        name = str(ev.get("name") or "").strip()
        if not name:
            continue
        args_str = json.dumps(ev.get("arguments") or {}, ensure_ascii=False, sort_keys=True)
        sig.append((name, args_str))
    return sig


def _strip_pure_staged_send_message_tail(steps: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """移除轨迹尾部仅用于暂存最终草稿的纯 send_message 包装轮次，避免覆盖或污染 text_only / shared_readonly_prefix DPO 分支。"""
    out = list(steps)
    while len(out) >= 2:
        last_tool = out[-1]
        prev_asst = out[-2]
        if not (
            last_tool.get("role") == "tool"
            and last_tool.get("name") == "send_message"
            and last_tool.get("staged")
            and prev_asst.get("role") == "assistant"
            and not str(prev_asst.get("content") or "").strip()
            and isinstance(prev_asst.get("tool_calls"), list)
            and len(prev_asst["tool_calls"]) == 1
            and str(((prev_asst["tool_calls"][0].get("function") or {}).get("name")) or "").strip() == "send_message"
        ):
            break
        out = out[:-2]
    return out


def _finalize_trajectory(
    trajectory: list[dict[str, Any]] | None,
    final_text: str | None,
) -> list[dict[str, Any]]:
    """生成干净的轨迹副本（保留 tool 步骤的内部 staged 标记供分歧对齐与拒批检测），并将最终给骑手的 assistant 文本对齐为定稿文本。"""
    out: list[dict[str, Any]] = []
    for step in trajectory or []:
        if not isinstance(step, dict):
            continue
        role = str(step.get("role") or "")
        if role == "assistant":
            item: dict[str, Any] = {"role": "assistant", "content": str(step.get("content") or "")}
            if step.get("tool_calls"):
                item["tool_calls"] = [
                    {
                        **tc,
                        "function": dict(tc["function"]) if isinstance(tc.get("function"), dict) else tc.get("function"),
                    }
                    for tc in step["tool_calls"]
                    if isinstance(tc, dict)
                ]
            out.append(item)
        elif role == "tool":
            t_item: dict[str, Any] = {
                "role": "tool",
                "tool_call_id": str(step.get("tool_call_id") or step.get("name") or ""),
                "name": str(step.get("name") or ""),
                "content": str(step.get("content") or ""),
            }
            if step.get("staged"):
                t_item["staged"] = True
            out.append(t_item)
    if final_text is not None:
        if out and out[-1].get("role") == "assistant" and not out[-1].get("tool_calls"):
            out = _strip_pure_staged_send_message_tail(out[:-1])
            if final_text:
                out.append({"role": "assistant", "content": final_text})
        else:
            out = _strip_pure_staged_send_message_tail(out)
            if final_text:
                out.append({"role": "assistant", "content": final_text})
    return out


def _strip_internal_traj_fields(traj: list[dict[str, Any]] | None) -> list[dict[str, Any]]:
    """导出给训练器或落盘分歧分支前移除 staged 等内部标记。"""
    cleaned: list[dict[str, Any]] = []
    for step in traj or []:
        if not isinstance(step, dict):
            continue
        item = {k: v for k, v in step.items() if k != "staged"}
        if item.get("tool_calls"):
            item["tool_calls"] = [
                {
                    **tc,
                    "function": dict(tc["function"]) if isinstance(tc.get("function"), dict) else tc.get("function"),
                }
                for tc in item["tool_calls"]
                if isinstance(tc, dict)
            ]
        cleaned.append(item)
    return cleaned


def _canonical_json_str(value: Any) -> str:
    if isinstance(value, str):
        s = value.strip()
        try:
            parsed = json.loads(s)
            return json.dumps(parsed, ensure_ascii=False, sort_keys=True)
        except ValueError:
            return s
    return json.dumps(value, ensure_ascii=False, sort_keys=True, default=str)


def _group_trajectory_rounds(traj: list[dict[str, Any]]) -> list[tuple[str, list[dict[str, Any]]]]:
    groups: list[tuple[str, list[dict[str, Any]]]] = []
    i = 0
    n = len(traj)
    while i < n:
        step = traj[i]
        if step.get("role") == "assistant" and step.get("tool_calls"):
            grp = [step]
            i += 1
            while i < n and traj[i].get("role") == "tool":
                grp.append(traj[i])
                i += 1
            groups.append(("tool_round", grp))
        else:
            groups.append(("other", [step]))
            i += 1
    return groups


def _tool_round_signature(grp: list[dict[str, Any]]) -> tuple[Any, ...] | None:
    assistant = grp[0]
    tool_steps = grp[1:]
    if not tool_steps or any(t.get("staged") for t in tool_steps):
        return None
    tcs = [tc for tc in (assistant.get("tool_calls") or []) if isinstance(tc, dict)]
    calls_sig = tuple(
        (
            str((tc.get("function") or {}).get("name") or "").strip(),
            _canonical_json_str((tc.get("function") or {}).get("arguments") or "{}"),
        )
        for tc in tcs
    )
    tools_sig = tuple(
        (
            str(t.get("name") or "").strip(),
            _canonical_json_str(t.get("content") or ""),
        )
        for t in tool_steps
    )
    return (str(assistant.get("content") or "").strip(), calls_sig, tools_sig)


def _split_trajectory_prefix(
    root_traj: list[dict[str, Any]],
    final_traj: list[dict[str, Any]],
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], list[dict[str, Any]]]:
    """按「assistant(tool_calls)+紧随 tool 结果」轮次计算最长公共非暂存只读前缀，返回 (shared_prefix, rejected_branch, chosen_branch)。"""
    r_groups = _group_trajectory_rounds(root_traj)
    f_groups = _group_trajectory_rounds(final_traj)
    k = 0
    limit = min(len(r_groups), len(f_groups))
    while k < limit:
        r_kind, r_steps = r_groups[k]
        f_kind, f_steps = f_groups[k]
        if r_kind != "tool_round" or f_kind != "tool_round":
            break
        r_sig = _tool_round_signature(r_steps)
        f_sig = _tool_round_signature(f_steps)
        if r_sig is None or f_sig is None or r_sig != f_sig:
            break
        k += 1
    shared_prefix = [step for _, steps in f_groups[:k] for step in steps]
    rejected_branch = [step for _, steps in r_groups[k:] for step in steps]
    chosen_branch = [step for _, steps in f_groups[k:] for step in steps]
    return shared_prefix, rejected_branch, chosen_branch


def _branch_has_tools(branch: list[dict[str, Any]]) -> bool:
    return any(
        isinstance(step, dict) and (step.get("role") == "tool" or bool(step.get("tool_calls")))
        for step in branch
    )


def _trajectory_has_rejected_action(
    traj: list[dict[str, Any]],
    rejected_actions: list[dict[str, Any]] | None,
) -> bool:
    if not rejected_actions:
        return False
    rej_call_ids = {
        str(a.get("tool_call_id") or "").strip()
        for a in rejected_actions
        if isinstance(a, dict) and str(a.get("tool_call_id") or "").strip()
    }
    rej_names = {
        str(a.get("name") or "").strip()
        for a in rejected_actions
        if isinstance(a, dict) and str(a.get("name") or "").strip()
    }
    for step in traj:
        if not isinstance(step, dict):
            continue
        if step.get("role") == "tool" and step.get("staged"):
            tcid = str(step.get("tool_call_id") or "").strip()
            tname = str(step.get("name") or "").strip()
            if (rej_call_ids and tcid in rej_call_ids) or (tname and tname in rej_names):
                return True
        elif step.get("role") == "assistant" and step.get("tool_calls"):
            for tc in step["tool_calls"]:
                if not isinstance(tc, dict):
                    continue
                tcid = str(tc.get("id") or "").strip()
                tname = str((tc.get("function") or {}).get("name") or "").strip()
                if (rej_call_ids and tcid in rej_call_ids) or (tname and tname in rej_names):
                    return True
    return False


def format_public_draft(store: Store, draft: dict[str, Any]) -> dict[str, Any]:
    """格式化返回给前端和 SSE 的待审批实时方案对象（外接工具参数脱敏）。"""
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
    attempt = int(draft.get("attempt") or 1)
    lineage_reasons: list[dict[str, Any]] = []
    if attempt > 1 or draft.get("parent_draft_id"):
        for prev in store.draft_lineage(str(draft["id"]))[:-1]:
            if prev.get("reject_reason"):
                lineage_reasons.append({
                    "draft_id": prev["id"],
                    "attempt": int(prev.get("attempt") or 1),
                    "reason": prev["reject_reason"],
                })
    return {
        "id": draft["id"],
        "contact_id": cid,
        "text": draft["text"],
        "bubbles": split_bubbles(draft["text"]),
        "tool_trace": draft.get("tool_trace") or [],
        "pending_actions": actions,
        "turn_id": draft.get("turn_id"),
        "parent_draft_id": draft.get("parent_draft_id"),
        "root_draft_id": draft.get("root_draft_id") or draft["id"],
        "attempt": attempt,
        "lineage_reasons": lineage_reasons,
        "status": draft.get("status") or "open",
        "last_customer_id": draft.get("last_customer_id"),
        "stale": draft.get("last_customer_id") != latest_customer_id,
        "meta": draft.get("meta") or {},
        "created_at": draft["created_at"],
        "updated_at": draft.get("updated_at") or draft["created_at"],
    }


def prepare_draft_record(
    store: Store,
    ws: Any,
    contact_id: str,
    text: str,
    *,
    tool_trace: list[dict[str, Any]] | None = None,
    pending_actions: list[dict[str, Any]] | None = None,
    trajectory: list[dict[str, Any]] | None = None,
    raw_context: list[dict[str, str]] | None = None,
    last_customer_id: Any = _UNSET,
    tools: list[dict[str, Any]] | None = None,
    redact_allow: Iterable[str] = (),
    config: dict[str, Any] | None = None,
) -> dict[str, Any] | None:
    """构造待落库的草稿脱敏快照与规范化字段（优先使用推理开始时的消息快照，防止推理期新消息污染上下文与 stale 判断）。"""
    cleaned = join_bubbles(split_bubbles(text))
    actions = [a for a in (pending_actions or []) if isinstance(a, dict) and a.get("name")]
    if not cleaned and not actions:
        return None
    draft_id = uuid.uuid4().hex[:12]
    if raw_context is None:
        all_rows = store.all_messages(contact_id)
        resolved_context = build_context(all_rows, limit=CONTEXT_LIMIT)
    else:
        resolved_context = [{"role": str(m["role"]), "content": str(m["content"])} for m in raw_context if isinstance(m, dict)]
    if last_customer_id is _UNSET:
        resolved_last_cid = store.latest_customer_message_id(contact_id)
    else:
        resolved_last_cid = int(last_customer_id) if last_customer_id is not None else None
    norm_trace = _normalize_tool_trace(tool_trace)
    norm_traj = _finalize_trajectory(trajectory, cleaned if cleaned else None)
    sanitized_tools = _sanitize_tool_schemas(tools)

    redactor = Redactor(
        names=_collect_redact_names(ws, contact_id),
        allow=_collect_redact_allow(ws, config, redact_allow),
    )
    redacted_context = [{"role": m["role"], "content": redactor(m["content"])} for m in resolved_context]
    redacted_rejected = redactor(cleaned) if cleaned else ""
    redacted_tool_trace = _redact_value(redactor, norm_trace)
    redacted_trajectory = _redact_value(redactor, norm_traj)
    frozen_sample: dict[str, Any] = {
        "v": 1,
        "context": redacted_context,
        "rejected": redacted_rejected,
        "chosen": None,
        "comment": "",
        "edit_ratio": 0.0,
        "tool_trace": redacted_tool_trace,
        "trajectory": redacted_trajectory,
        "redaction": dict(redactor.counts),
    }
    if sanitized_tools:
        frozen_sample["tools"] = sanitized_tools
    from .workspace import extract_wiki_sources
    wiki_sources = extract_wiki_sources(norm_trace, norm_traj)
    if wiki_sources or any(
        isinstance(ev, dict) and ev.get("name") in ("search_wiki", "read_wiki") and isinstance(ev.get("wiki_sources"), list)
        for ev in norm_trace
    ):
        frozen_sample["wiki_sources"] = wiki_sources
    return {
        "draft_id": draft_id,
        "text": cleaned,
        "sample": frozen_sample,
        "last_customer_id": resolved_last_cid,
        "tool_trace": norm_trace,
        "pending_actions": actions,
        "trajectory": norm_traj,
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
    trajectory: list[dict[str, Any]] | None = None,
    turn_id: str | None = None,
    parent_draft_id: str | None = None,
    root_draft_id: str | None = None,
    attempt: int = 1,
    supersede_open: bool = True,
    raw_context: list[dict[str, str]] | None = None,
    last_customer_id: Any = _UNSET,
    tools: list[dict[str, Any]] | None = None,
    redact_allow: Iterable[str] = (),
    config: dict[str, Any] | None = None,
) -> dict[str, Any] | None:
    """冻结当前干净上下文与工具轨迹，并将人机交互待审批方案写入 ai_drafts。"""
    prepared = prepare_draft_record(
        store,
        ws,
        contact_id,
        text,
        tool_trace=tool_trace,
        pending_actions=pending_actions,
        trajectory=trajectory,
        raw_context=raw_context,
        last_customer_id=last_customer_id,
        tools=tools,
        redact_allow=redact_allow,
        config=config,
    )
    if prepared is None:
        return None
    draft_id = prepared["draft_id"]
    return store.save_draft(
        draft_id,
        contact_id,
        prepared["text"],
        prepared["sample"],
        prepared["last_customer_id"],
        meta=meta or {},
        tool_trace=prepared["tool_trace"],
        pending_actions=prepared["pending_actions"],
        turn_id=turn_id,
        parent_draft_id=parent_draft_id,
        root_draft_id=root_draft_id or draft_id,
        attempt=attempt,
        trajectory=prepared["trajectory"],
        supersede_open=supersede_open,
    )


def _declared_tool_names(tools: Any) -> set[str]:
    names: set[str] = set()
    if isinstance(tools, list):
        for item in tools:
            if isinstance(item, dict):
                fn = item.get("function")
                if isinstance(fn, dict) and fn.get("name"):
                    names.add(str(fn["name"]))
    return names


def _called_tool_names(messages: Any) -> set[str]:
    names: set[str] = set()
    if not isinstance(messages, list):
        return names
    for msg in messages:
        if not isinstance(msg, dict):
            continue
        if msg.get("role") == "assistant" and isinstance(msg.get("tool_calls"), list):
            for tc in msg["tool_calls"]:
                fn = (tc or {}).get("function") if isinstance(tc, dict) else None
                if isinstance(fn, dict) and fn.get("name"):
                    names.add(str(fn["name"]))
        elif msg.get("role") == "tool" and msg.get("name"):
            names.add(str(msg["name"]))
    return names


def _trajectory_tools_consistent(branches: Sequence[Any], tools: Any, *, root_tools: Any = None) -> bool:
    called: set[str] = set()
    for branch in branches:
        called.update(_called_tool_names(branch))
    if not called:
        return True
    declared = _declared_tool_names(tools)
    if declared and not called.issubset(declared):
        return False
    if root_tools is not None:
        root_declared = _declared_tool_names(root_tools)
        if root_declared and declared and (called - root_declared or called - declared):
            return False
    return True


def _merge_wiki_sources(*samples: dict[str, Any]) -> list[str]:
    from .workspace import extract_wiki_sources
    merged: list[str] = []
    for s in samples:
        if not isinstance(s, dict):
            continue
        for p in (*(s.get("wiki_sources") or ()), *extract_wiki_sources(s.get("tool_trace"), s.get("trajectory"))):
            if p and p not in merged:
                merged.append(p)
    return merged


def record_draft_edit(
    store: Store,
    ws: Any,
    contact_id: str,
    draft_id: str,
    sent_messages: list[dict[str, Any]] | dict[str, Any],
    *,
    comment: str = "",
    draft: dict[str, Any] | None = None,
    lineage: list[dict[str, Any]] | None = None,
    max_edit_ratio: float | None = DRAFT_MAX_EDIT_RATIO,
    allow_comment_only: bool = False,
    human_authored_reply: bool | None = None,
    rejected_actions: list[dict[str, Any]] | None = None,
    rejected_action_reasons: dict[str, str] | None = None,
    redact_allow: Iterable[str] = (),
    config: dict[str, Any] | None = None,
) -> dict[str, Any] | None:
    """人工审阅/改写/拒稿重试并发送后自动生成 draft_edit 标注（保留根草稿 d1 谱系、tool_feedback 与 DPO 分歧对齐）。"""
    if not draft_id:
        return None
    if draft is None:
        draft = store.consume_draft(draft_id, contact_id)
    if draft is None:
        return None

    chain = [d for d in (lineage or [draft]) if isinstance(d, dict)] or [draft]
    root = chain[0]
    is_retry_chain = len(chain) >= 2

    # 期间有新骑手消息进来则上下文已变，严禁作为 DPO 偏好对（但显式批注/改稿仍可保留为 stale 复盘/提议记录）
    stale = store.latest_customer_message_id(contact_id) != root.get("last_customer_id")
    if stale and not allow_comment_only:
        return None

    sent_list = sent_messages if isinstance(sent_messages, list) else ([sent_messages] if sent_messages else [])
    sent_texts = [str(m.get("text") or "") for m in sent_list if m and str(m.get("text") or "").strip()]

    # 护栏 3：多轮重试链始终以首版无提示草稿 d1 为 rejected、最终发给骑手的内容为 chosen，每轮仅产 1 条主 DPO 偏好对
    raw_rejected = join_bubbles(split_bubbles(root.get("text") or ""))
    raw_chosen = join_bubbles(sent_texts) if sent_texts else ""

    prior_reason_lines, norm_tool_feedback, rej_names = _collect_lineage_feedback(
        chain, rejected_actions, rejected_action_reasons
    )

    user_comment = str(comment or "").strip()
    raw_comment_parts: list[str] = []
    for part in [*prior_reason_lines, user_comment]:
        s = part.strip()
        if s and s not in raw_comment_parts:
            raw_comment_parts.append(s)
    raw_comment = "\n".join(raw_comment_parts)
    combined_for_sample = _combined_comment(raw_comment, [], norm_tool_feedback)

    root_sample = root.get("sample") or {}
    final_sample = draft.get("sample") or {}
    # 护栏 1：DPO prompt/context 严格使用首版干净对话上下文，零泄漏人工拒绝提示词
    redacted_context = list(root_sample.get("context") or final_sample.get("context") or [])
    redacted_rejected = str(root_sample.get("rejected") or "")

    redactor = Redactor(
        names=_collect_redact_names(ws, contact_id),
        allow=_collect_redact_allow(ws, config, redact_allow),
    )
    text_changed = bool(raw_rejected and raw_chosen and _compact_ws(raw_chosen) != _compact_ws(raw_rejected))
    redacted_final_text = redactor(raw_chosen) if raw_chosen else None
    redacted_chosen = redacted_final_text if text_changed else None
    redacted_comment = redactor(combined_for_sample) if combined_for_sample else ""
    redacted_tool_feedback = _redact_value(redactor, norm_tool_feedback)

    if redacted_chosen is not None and _compact_ws(redacted_chosen) == _compact_ws(redacted_rejected):
        text_changed = False
        redacted_chosen = None

    edit_ratio = normalized_edit_distance(redacted_rejected, redacted_chosen) if redacted_chosen is not None else 0.0
    edit_exceeded_max = False
    if text_changed and max_edit_ratio is not None and edit_ratio > max_edit_ratio:
        edit_exceeded_max = True
        if not (allow_comment_only and (redacted_comment or redacted_tool_feedback)):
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
        stale=stale,
    )

    stored_chosen = redacted_chosen if has_rewrite else None

    # 护栏 2：按非暂存只读工具轮次（含观测值）求最长公共前缀（LCP），精确对齐首次分歧点
    root_traj = _finalize_trajectory(
        root_sample.get("trajectory"),
        redacted_rejected if redacted_rejected else None,
    )
    final_traj_text = (
        stored_chosen
        if stored_chosen is not None
        else (redacted_final_text if (redacted_final_text and not edit_exceeded_max) else None)
    )
    final_traj = _finalize_trajectory(final_sample.get("trajectory"), final_traj_text)
    shared_prefix, rejected_branch, chosen_branch = _split_trajectory_prefix(root_traj, final_traj)
    divergence = (
        "tool_path"
        if (_branch_has_tools(rejected_branch) or _branch_has_tools(chosen_branch))
        else "shared_readonly_prefix"
    )
    chosen_has_rejected_action = _trajectory_has_rejected_action(chosen_branch, rejected_actions)

    clean_shared = _strip_internal_traj_fields(shared_prefix)
    clean_rejected_branch = _strip_internal_traj_fields(rejected_branch)
    clean_chosen_branch = _strip_internal_traj_fields(chosen_branch)

    final_branch_text = (
        str(clean_chosen_branch[-1].get("content") or "")
        if (clean_chosen_branch and clean_chosen_branch[-1].get("role") == "assistant" and not clean_chosen_branch[-1].get("tool_calls"))
        else ""
    )
    has_leak = (
        _contains_feedback_leak(redacted_context)
        or _contains_feedback_leak(clean_shared)
        or _contains_feedback_leak(clean_rejected_branch)
        or _contains_feedback_leak(clean_chosen_branch)
    )
    if has_leak:
        dpo_eligible = False
        if ineligible_reason is None:
            ineligible_reason = "unsafe_text"
    unsafe_final = (
        (bool(raw_chosen) and agent_loop._unsafe_text(raw_chosen))
        or (bool(final_branch_text) and agent_loop._unsafe_text(final_branch_text))
    )
    root_ro_trace = [
        ev for ev in (root_sample.get("tool_trace") or [])
        if isinstance(ev, dict) and not ev.get("staged")
    ]
    frozen_tools = final_sample.get("tools") or root_sample.get("tools")
    tools_consistent = _trajectory_tools_consistent(
        [clean_shared, clean_rejected_branch, clean_chosen_branch, _readonly_trace_to_openai_messages(root_ro_trace)],
        frozen_tools,
        root_tools=root_sample.get("tools") if is_retry_chain else None,
    )
    tool_dpo_eligible = (
        not stale
        and not edit_exceeded_max
        and not chosen_has_rejected_action
        and not has_leak
        and not unsafe_final
        and tools_consistent
        and bool(redacted_context)
        and redacted_context[-1].get("role") == "user"
        and bool(clean_rejected_branch)
        and bool(clean_chosen_branch)
        and clean_rejected_branch != clean_chosen_branch
    )

    if not has_rewrite and not tool_dpo_eligible and not (allow_comment_only and (redacted_comment or redacted_tool_feedback)):
        return None

    merged_redaction = dict(root_sample.get("redaction") or {})
    for k, v in (final_sample.get("redaction") or {}).items():
        if is_retry_chain:
            merged_redaction[k] = max(merged_redaction.get(k, 0), int(v))
    for k, v in redactor.counts.items():
        merged_redaction[k] = merged_redaction.get(k, 0) + v

    chain_samples = [d.get("sample") or {} for d in chain]
    wiki_sources = _merge_wiki_sources(*chain_samples)
    has_verified_wiki_sources = bool(wiki_sources) or any(isinstance(s.get("wiki_sources"), list) for s in chain_samples if isinstance(s, dict))

    if human_authored_reply is None:
        if any("role" in m for m in sent_list if m):
            human_authored_reply = any(m.get("role") == "human" for m in sent_list if m)
        else:
            human_authored_reply = not is_retry_chain
    chosen_human_written = bool(human_authored_reply and has_rewrite and stored_chosen)

    sample: dict[str, Any] = {
        "v": 1,
        "context": redacted_context,
        "rejected": redacted_rejected,
        "chosen": stored_chosen,
        "entry_mode": "human_rewrite" if chosen_human_written else "critique_only",
        "chosen_human_written": chosen_human_written,
        "comment": redacted_comment,
        "edit_ratio": edit_ratio if has_rewrite else 0.0,
        "tool_trace": list(final_sample.get("tool_trace") or root_sample.get("tool_trace") or []),
        "root_tool_trace": root_ro_trace,
        "tool_feedback": redacted_tool_feedback,
        "divergence": divergence,
        "shared_tool_prefix": clean_shared,
        "tool_dpo_eligible": tool_dpo_eligible,
        "retry_count": max(0, len(chain) - 1),
        "redaction": merged_redaction,
    }
    if has_verified_wiki_sources:
        sample["wiki_sources"] = wiki_sources
    if stale:
        sample["stale"] = True
    if chosen_has_rejected_action:
        sample["chosen_has_rejected_action"] = True
    if not tools_consistent:
        sample["tool_contract_mismatch"] = True
    if frozen_tools:
        sample["tools"] = list(frozen_tools)
    if is_retry_chain:
        sample["lineage_draft_ids"] = [str(d["id"]) for d in chain]
    if divergence == "tool_path" and tools_consistent and clean_rejected_branch and clean_chosen_branch:
        sample["rejected_trajectory"] = clean_rejected_branch
        sample["chosen_trajectory"] = clean_chosen_branch
    if rej_names:
        sample["rejected_actions"] = rej_names

    sha = _sample_sha(redacted_context, stored_chosen, redacted_rejected, redacted_comment)
    draft_meta = root.get("meta") or draft.get("meta") or {}
    meta_fields = _annotation_meta(draft_meta)

    edits_payload = (
        [{"message_id": None, "bubbles": sent_texts, "comment": None}]
        if has_rewrite and sent_texts
        else []
    )
    return store.upsert_annotation(
        {
            "contact_id": contact_id,
            "turn_key": f"draft:{root['id']}",
            "message_ids": [int(m["id"]) for m in sent_list if m and m.get("id") is not None],
            "source": "draft_edit",
            "edits": edits_payload,
            "comment": raw_comment,
            "tool_feedback": norm_tool_feedback,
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
    lineage: list[dict[str, Any]] | None = None,
    redact_allow: Iterable[str] = (),
    config: dict[str, Any] | None = None,
) -> dict[str, Any] | None:
    """丢弃待审批方案时若人工填写了原因或此前有过拒稿重试，生成仅批注 draft_edit 记录供 提议归因（完整保留谱系反馈）。"""
    chain = [d for d in (lineage or [draft]) if isinstance(d, dict)] or [draft]
    root = chain[0]
    prior_reason_lines, norm_tool_feedback, _ = _collect_lineage_feedback(chain)
    raw_parts: list[str] = []
    for part in [*prior_reason_lines, str(comment or "").strip()]:
        s = part.strip()
        if s and s not in raw_parts:
            raw_parts.append(s)
    raw_comment = "\n".join(raw_parts)
    if not raw_comment and not norm_tool_feedback:
        return None
    stale = store.latest_customer_message_id(contact_id) != root.get("last_customer_id")
    combined_for_sample = _combined_comment(raw_comment, [], norm_tool_feedback)
    base_sample = root.get("sample") or draft.get("sample") or {}
    redacted_context = list(base_sample.get("context") or [])
    redacted_rejected = str(base_sample.get("rejected") or "")
    redactor = Redactor(
        names=_collect_redact_names(ws, contact_id),
        allow=_collect_redact_allow(ws, config, redact_allow),
    )
    redacted_comment = redactor(combined_for_sample) if combined_for_sample else ""
    redacted_tool_feedback = _redact_value(redactor, norm_tool_feedback)
    merged_redaction = dict(base_sample.get("redaction") or {})
    for k, v in redactor.counts.items():
        merged_redaction[k] = merged_redaction.get(k, 0) + v
    root_ro_trace = [
        ev for ev in (base_sample.get("tool_trace") or [])
        if isinstance(ev, dict) and not ev.get("staged")
    ]
    sample: dict[str, Any] = {
        "v": 1,
        "context": redacted_context,
        "rejected": redacted_rejected,
        "chosen": None,
        "comment": redacted_comment,
        "edit_ratio": 0.0,
        "tool_trace": list(base_sample.get("tool_trace") or []),
        "root_tool_trace": root_ro_trace,
        "tool_feedback": redacted_tool_feedback,
        "tool_dpo_eligible": False,
        "retry_count": max(0, len(chain) - 1),
        "redaction": merged_redaction,
        "discarded": True,
        "entry_mode": "critique_only",
        "chosen_human_written": False,
    }
    if stale:
        sample["stale"] = True
    if len(chain) >= 2:
        sample["lineage_draft_ids"] = [str(d["id"]) for d in chain]
    sha = _sample_sha(redacted_context, None, redacted_rejected, redacted_comment)
    draft_meta = root.get("meta") or draft.get("meta") or {}
    meta_fields = _annotation_meta(draft_meta)
    return store.upsert_annotation(
        {
            "contact_id": contact_id,
            "turn_key": f"draft:{root['id']}",
            "message_ids": [],
            "source": "draft_edit",
            "edits": [],
            "comment": raw_comment,
            "tool_feedback": norm_tool_feedback,
            "has_rewrite": False,
            "dpo_eligible": False,
            "ineligible_reason": "stale_context" if stale else "no_rewrite",
            "sample": sample,
            "sample_sha": sha,
            **meta_fields,
        }
    )


def record_human_reply(
    store: Store,
    ws: Any,
    contact_id: str,
    sent_messages: list[dict[str, Any]] | dict[str, Any],
    *,
    staff_meta: dict[str, Any] | None = None,
    redact_allow: Iterable[str] = (),
    config: dict[str, Any] | None = None,
) -> dict[str, Any] | None:
    """人工亲自打字发出的回复记为学习材料（不经 AI 草稿，不进 DPO）；连续几条人工气泡算同一轮。"""
    sent_list = sent_messages if isinstance(sent_messages, list) else ([sent_messages] if sent_messages else [])
    sent_list = [m for m in sent_list if m and m.get("id") is not None and str(m.get("text") or "").strip()]
    if not sent_list:
        return None
    first_id = min(int(m["id"]) for m in sent_list)
    prior = store.all_messages(contact_id, before_id=first_id)
    # 紧接在骑手消息后的连续人工回复并成一轮：往前找同一轮里已发出的人工气泡（已属于其他标注的不并入）
    claimed = {
        int(mid)
        for a in store.annotations(contact_id)
        if a.get("source") != "human_reply"
        for mid in (a.get("message_ids") or [])
    }
    earlier: list[dict[str, Any]] = []
    for m in reversed(prior):
        if not is_dialog_message(m):
            continue
        if (
            m["role"] == "human"
            and m.get("kind") == "text"
            and int(m["id"]) not in claimed
            and not (m.get("meta") or {}).get("from_draft")
        ):
            earlier.insert(0, m)
            continue
        break
    bubbles = [*earlier, *sorted(sent_list, key=lambda m: int(m["id"]))]
    turn_first = int(bubbles[0]["id"])
    raw_context = build_context(store.all_messages(contact_id, before_id=turn_first), limit=CONTEXT_LIMIT)
    if not raw_context or raw_context[-1]["role"] != "user":
        return None  # 主动开场、没有骑手提问的人工消息不当作回复样本
    raw_reply = join_bubbles(str(m.get("text") or "") for m in bubbles)
    redactor = Redactor(
        names=_collect_redact_names(ws, contact_id),
        allow=_collect_redact_allow(ws, config, redact_allow),
    )
    context = [{"role": m["role"], "content": redactor(m["content"])} for m in raw_context]
    reply = redactor(raw_reply)
    if agent_loop._unsafe_text(raw_reply):
        return None
    sample = {
        "v": 1,
        "context": context,
        "rejected": "",
        "chosen": reply,
        "comment": "",
        "edit_ratio": 0.0,
        "tool_trace": [],
        "tool_feedback": [],
        "human_written": True,
        "entry_mode": "human_reply",
        "chosen_human_written": True,
        "redaction": dict(redactor.counts),
    }
    meta = _annotation_meta(staff_meta or {})
    return store.upsert_annotation(
        {
            "contact_id": contact_id,
            "turn_key": f"human:{turn_first}",
            "message_ids": [int(m["id"]) for m in bubbles],
            "source": "human_reply",
            "edits": [],
            "comment": "",
            "tool_feedback": [],
            "has_rewrite": False,
            "dpo_eligible": False,
            "ineligible_reason": "human_reply",
            "sample": sample,
            "sample_sha": _sample_sha(context, reply, "", ""),
            **meta,
        }
    )


def update_annotation_feedback(
    store: Store,
    ws: Any,
    annotation_id: int,
    *,
    comment: str | None = None,
    chosen_bubbles: list[str] | None = None,
    tool_feedback: list[dict[str, Any]] | None = None,
    expected_revision: int | None = None,
    redact_allow: Iterable[str] = (),
    config: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """复盘编辑已有标注（含实时审批 draft_edit 的批注、工具标错与改写定稿），重新脱敏并重置 提议状态。"""
    existing = store.annotation(annotation_id)
    if existing is None:
        raise AnnotationNotFoundError(f"标注不存在：{annotation_id}")
    cid = existing["contact_id"]
    base_sample = dict(existing.get("sample") or {})
    redacted_context = list(base_sample.get("context") or [])
    redacted_rejected = str(base_sample.get("rejected") or "")
    is_stale = bool(base_sample.get("stale")) or existing.get("ineligible_reason") == "stale_context"

    redactor = Redactor(
        names=_collect_redact_names(ws, cid),
        allow=_collect_redact_allow(ws, config, redact_allow),
    )

    next_comment = existing["comment"] if comment is None else str(comment).strip()
    next_tool_feedback = (
        list(existing.get("tool_feedback") or [])
        if tool_feedback is None
        else _normalize_tool_feedback(tool_feedback)
    )
    next_edits = list(existing.get("edits") or [])
    has_rewrite = bool(existing["has_rewrite"])
    dpo_eligible = bool(existing["dpo_eligible"])
    ineligible_reason = existing.get("ineligible_reason")
    stored_chosen = base_sample.get("chosen")
    edit_ratio = float(base_sample.get("edit_ratio") or 0.0)

    prev_chosen = str(base_sample.get("chosen") or "")
    prev_raw_bubbles = next(
        (
            e.get("bubbles")
            for e in (existing.get("edits") or [])
            if isinstance(e, dict) and e.get("message_id") is None and isinstance(e.get("bubbles"), list)
        ),
        None,
    )
    prev_raw_chosen = join_bubbles(str(b) for b in prev_raw_bubbles if str(b).strip()) if prev_raw_bubbles else ""
    is_legacy_human_reply = existing.get("source") == "human_reply" or bool(base_sample.get("human_written"))
    if "chosen_human_written" in base_sample:
        was_human_written = bool(base_sample["chosen_human_written"]) and bool(prev_chosen.strip())
    elif base_sample.get("entry_mode") == "critique_only":
        was_human_written = False
    elif base_sample.get("entry_mode") in ("human_reply", "human_rewrite"):
        was_human_written = bool(prev_chosen.strip())
    elif is_legacy_human_reply:
        was_human_written = bool(prev_chosen.strip())
    else:
        was_human_written = bool(has_rewrite and prev_chosen.strip() and int(base_sample.get("retry_count") or 0) == 0)

    chosen_substantively_changed = False
    if chosen_bubbles is not None:
        if not isinstance(chosen_bubbles, list) or any(not isinstance(b, str) for b in chosen_bubbles):
            raise AnnotationValidationError("chosen_bubbles 必须是字符串列表")
        cleaned = [clean_bubble_text(b) for b in chosen_bubbles if clean_bubble_text(b)]
        if not cleaned:
            if not next_comment and not next_tool_feedback:
                raise AnnotationValidationError("改写内容、工具标错与批注不能同时为空")
            next_edits = []
            stored_chosen = None
            has_rewrite = False
            dpo_eligible = False
            ineligible_reason = "stale_context" if is_stale else "no_rewrite"
            edit_ratio = 0.0
            chosen_substantively_changed = True
        else:
            raw_chosen = join_bubbles(cleaned)
            # 先对未脱敏原稿做去空白比较，避免插入空格打断地址等脱敏模式后误判为实质改写
            same_as_prev_raw = bool(prev_raw_chosen) and _compact_ws(raw_chosen) == _compact_ws(prev_raw_chosen)
            redacted_chosen = redactor(raw_chosen) if not (not was_human_written and same_as_prev_raw) else prev_chosen
            same_as_prev_redacted = bool(prev_chosen) and _compact_ws(redacted_chosen) == _compact_ws(prev_chosen)
            if not was_human_written and (same_as_prev_raw or same_as_prev_redacted):
                chosen_substantively_changed = False
            else:
                chosen_substantively_changed = True
                has_rewrite, dpo_eligible, ineligible_reason = _evaluate_dpo(
                    context=redacted_context,
                    raw_rejected=redacted_rejected,
                    raw_chosen=raw_chosen,
                    redacted_rejected=redacted_rejected,
                    redacted_chosen=redacted_chosen,
                    has_rewrite_input=True,
                    stale=is_stale,
                )
                if not has_rewrite and not next_comment and not next_tool_feedback:
                    raise AnnotationValidationError("改写内容与原文相同且批注为空")
                stored_chosen = redacted_chosen if has_rewrite else None
                edit_ratio = normalized_edit_distance(redacted_rejected, stored_chosen) if stored_chosen is not None else 0.0
                next_edits = [{"message_id": None, "bubbles": cleaned, "comment": None}] if has_rewrite else []
    elif not has_rewrite and not next_comment and not next_tool_feedback:
        raise AnnotationValidationError("改写内容、工具标错与批注不能同时为空")

    if is_stale:
        dpo_eligible = False
        ineligible_reason = "stale_context"

    combined_for_sample = _combined_comment(next_comment, next_edits, next_tool_feedback)
    redacted_comment = redactor(combined_for_sample) if combined_for_sample else ""
    redacted_tool_feedback = _redact_value(redactor, next_tool_feedback)
    merged_redaction = dict(base_sample.get("redaction") or {})
    for k, v in redactor.counts.items():
        merged_redaction[k] = merged_redaction.get(k, 0) + v

    next_sample = {
        **base_sample,
        "chosen": stored_chosen,
        "comment": redacted_comment,
        "tool_feedback": redacted_tool_feedback,
        "edit_ratio": edit_ratio,
        "redaction": merged_redaction,
    }
    if chosen_bubbles is not None and chosen_substantively_changed:
        written = bool(has_rewrite and stored_chosen)
        next_sample["chosen_human_written"] = written
        next_sample["entry_mode"] = "human_rewrite" if written else "critique_only"
    elif is_legacy_human_reply:
        has_chosen = bool(str(stored_chosen or "").strip())
        next_sample["chosen_human_written"] = bool(next_sample.get("chosen_human_written", has_chosen)) and has_chosen
        next_sample.setdefault("entry_mode", "human_reply" if next_sample["chosen_human_written"] else "critique_only")
    else:
        next_sample["chosen_human_written"] = was_human_written and bool(str(stored_chosen or "").strip())
        if "entry_mode" not in next_sample or not next_sample["chosen_human_written"]:
            next_sample["entry_mode"] = "human_rewrite" if next_sample["chosen_human_written"] else "critique_only"
    if is_stale:
        next_sample["stale"] = True
        next_sample["tool_dpo_eligible"] = False
    if next_sample.get("divergence") == "tool_path" and stored_chosen is not None and base_sample.get("chosen_trajectory"):
        next_sample["chosen_trajectory"] = _strip_internal_traj_fields(
            _finalize_trajectory(base_sample.get("chosen_trajectory"), stored_chosen)
        )
    if (
        is_stale
        or ineligible_reason == "unsafe_text"
        or next_sample.get("chosen_has_rejected_action")
        or _contains_feedback_leak(next_sample)
    ):
        next_sample["tool_dpo_eligible"] = False

    sha = _sample_sha(redacted_context, stored_chosen, redacted_rejected, redacted_comment)
    updated = store.update_annotation_by_id(
        annotation_id,
        {
            "edits": next_edits,
            "comment": next_comment,
            "tool_feedback": next_tool_feedback,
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


def _readonly_trace_to_openai_messages(tool_trace: list[dict[str, Any]] | None) -> list[dict[str, Any]]:
    """将只读 tool_trace 转为 OpenAI 格式的 assistant(tool_calls) + tool 消息对，供工具型 DPO 前缀注入。"""
    msgs: list[dict[str, Any]] = []
    for idx, ev in enumerate(tool_trace or []):
        if not isinstance(ev, dict) or ev.get("staged"):
            continue
        name = str(ev.get("name") or "").strip()
        if not name:
            continue
        call_id = f"call_{idx + 1}"
        args_json = json.dumps(ev.get("arguments") or {}, ensure_ascii=False)
        res_val = ev.get("result")
        res_content = res_val if isinstance(res_val, str) else json.dumps(res_val, ensure_ascii=False, default=str)
        msgs.append({
            "role": "assistant",
            "content": "",
            "tool_calls": [{
                "id": call_id,
                "type": "function",
                "function": {"name": name, "arguments": args_json},
            }],
        })
        msgs.append({
            "role": "tool",
            "tool_call_id": call_id,
            "name": name,
            "content": res_content,
        })
    return msgs


def _normalize_trl_messages(msgs: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """TRL 工具型 DPO：移除内部字段并将 tool_calls[*].function.arguments 解析为 JSON dict 对象（无法解析时保留原串）。"""
    out: list[dict[str, Any]] = []
    for m in _strip_internal_traj_fields(msgs):
        item = dict(m)
        if item.get("role") == "assistant" and item.get("tool_calls"):
            norm_tcs: list[dict[str, Any]] = []
            for tc in item["tool_calls"]:
                if not isinstance(tc, dict):
                    continue
                tc_copy = dict(tc)
                fn = tc_copy.get("function")
                if isinstance(fn, dict):
                    fn_copy = dict(fn)
                    raw_args = fn_copy.get("arguments")
                    if isinstance(raw_args, str):
                        try:
                            parsed = json.loads(raw_args)
                            if isinstance(parsed, dict):
                                fn_copy["arguments"] = parsed
                        except ValueError:
                            pass
                    tc_copy["function"] = fn_copy
                norm_tcs.append(tc_copy)
            item["tool_calls"] = norm_tcs
        out.append(item)
    return out


def _trajectory_to_sharegpt(traj: list[dict[str, Any]]) -> list[dict[str, str]]:
    """将 OpenAI 消息轨迹转为 LLaMA-Factory ShareGPT（function_call / observation / gpt）序列，合并并行调用保持角色交替。"""
    turns: list[dict[str, str]] = []
    steps = _strip_internal_traj_fields(traj)
    i = 0
    n = len(steps)
    while i < n:
        m = steps[i]
        role = m.get("role")
        if role == "assistant":
            tcs = [tc for tc in (m.get("tool_calls") or []) if isinstance(tc, dict)]
            if tcs:
                calls_payload: list[dict[str, Any]] = []
                for tc in tcs:
                    fn = tc.get("function") or {}
                    raw_args = fn.get("arguments")
                    if isinstance(raw_args, str):
                        try:
                            parsed_args = json.loads(raw_args)
                        except ValueError:
                            parsed_args = {"_raw": raw_args}
                    else:
                        parsed_args = raw_args if raw_args is not None else {}
                    calls_payload.append({"name": fn.get("name") or "", "arguments": parsed_args})
                val: Any = calls_payload[0] if len(calls_payload) == 1 else calls_payload
                turns.append({
                    "from": "function_call",
                    "value": json.dumps(val, ensure_ascii=False),
                })
            elif str(m.get("content") or ""):
                turns.append({"from": "gpt", "value": str(m["content"])})
            i += 1
        elif role == "tool":
            obs_items: list[str] = []
            while i < n and steps[i].get("role") == "tool":
                obs_items.append(str(steps[i].get("content") or ""))
                i += 1
            obs_val = obs_items[0] if len(obs_items) == 1 else json.dumps(obs_items, ensure_ascii=False)
            turns.append({"from": "observation", "value": obs_val})
        else:
            i += 1
    return turns


def _single_sharegpt_turn(turns: list[dict[str, str]]) -> dict[str, str] | None:
    """将单步决策分支压为 LLaMA-Factory ShareGPT 单个对象；多步工具链路无法压成单对象时返回 None。"""
    if not turns:
        return None
    if len(turns) == 1 and turns[0].get("from") in ("gpt", "function_call"):
        return turns[0]
    if len(turns) == 2 and turns[0].get("from") == "function_call" and turns[1].get("from") == "observation":
        return turns[0]
    return None


def format_dpo_record(
    ann: dict[str, Any],
    *,
    fmt: str = "trl",
    system: str = "sft",
    include_meta: bool = False,
    include_tools: bool = False,
) -> dict[str, Any]:
    """将单条合格标注转为 TRL / LLaMA-Factory / MLX 偏好对记录（可选含工具轨迹与分歧点对齐）。"""
    sample = ann["sample"]
    context = [dict(m) for m in (sample.get("context") or [])]
    chosen_text = str(sample.get("chosen") or "")
    rejected_text = str(sample.get("rejected") or "")

    base_prompt_msgs = [{"role": "system", "content": SFT_SYSTEM}, *context] if system == "sft" else list(context)

    divergence = str(sample.get("divergence") or "shared_readonly_prefix")
    shared_prefix = _strip_internal_traj_fields(sample.get("shared_tool_prefix"))
    has_tool_path_trajs = (
        include_tools
        and divergence == "tool_path"
        and bool(sample.get("chosen_trajectory"))
        and bool(sample.get("rejected_trajectory"))
    )
    if include_tools and sample.get("tool_contract_mismatch"):
        raise AnnotationValidationError("工具轨迹与声明的工具契约不一致")
    if include_tools and has_tool_path_trajs:
        if not _trajectory_tools_consistent(
            [shared_prefix, sample["chosen_trajectory"], sample["rejected_trajectory"]],
            sample.get("tools"),
        ):
            raise AnnotationValidationError("工具轨迹与声明的工具契约不一致")
        ro_msgs = shared_prefix
        prompt_msgs = [*base_prompt_msgs, *shared_prefix]
    elif include_tools:
        ro_msgs = shared_prefix if shared_prefix else _readonly_trace_to_openai_messages(sample.get("tool_trace"))
        if ro_msgs and not _trajectory_tools_consistent([ro_msgs], sample.get("tools")):
            raise AnnotationValidationError("工具前缀与声明的工具契约不一致")
        prompt_msgs = [*base_prompt_msgs, *ro_msgs]
    else:
        ro_msgs = []
        prompt_msgs = base_prompt_msgs

    if fmt == "trl":
        if has_tool_path_trajs:
            record: dict[str, Any] = {
                "prompt": _normalize_trl_messages(prompt_msgs),
                "chosen": _normalize_trl_messages(sample["chosen_trajectory"]),
                "rejected": _normalize_trl_messages(sample["rejected_trajectory"]),
            }
        elif include_tools:
            record = {
                "prompt": _normalize_trl_messages(prompt_msgs),
                "chosen": [{"role": "assistant", "content": chosen_text}],
                "rejected": [{"role": "assistant", "content": rejected_text}],
            }
        else:
            record = {
                "prompt": prompt_msgs,
                "chosen": [{"role": "assistant", "content": chosen_text}],
                "rejected": [{"role": "assistant", "content": rejected_text}],
            }
        if include_tools and sample.get("tools"):
            record["tools"] = list(sample["tools"])
    elif fmt == "llamafactory":
        role_map = {"user": "human", "assistant": "gpt", "system": "system"}
        convs = [{"from": role_map.get(m["role"], m["role"]), "value": m["content"]} for m in context]
        if ro_msgs:
            convs.extend(_trajectory_to_sharegpt(ro_msgs))
        if has_tool_path_trajs:
            c_single = _single_sharegpt_turn(_trajectory_to_sharegpt(sample["chosen_trajectory"]))
            r_single = _single_sharegpt_turn(_trajectory_to_sharegpt(sample["rejected_trajectory"]))
            if c_single is None or r_single is None:
                raise AnnotationValidationError("LLaMA-Factory 格式不支持多步工具轨迹分歧")
            record = {
                "conversations": convs,
                "chosen": c_single,
                "rejected": r_single,
            }
        else:
            record = {
                "conversations": convs,
                "chosen": {"from": "gpt", "value": chosen_text},
                "rejected": {"from": "gpt", "value": rejected_text},
            }
        if system == "sft":
            record["system"] = SFT_SYSTEM
    elif fmt == "mlx":
        last_user = next((m["content"] for m in reversed(context) if m.get("role") == "user"), "")
        if has_tool_path_trajs:
            chosen_steps = _strip_internal_traj_fields(sample["chosen_trajectory"])
            rejected_steps = _strip_internal_traj_fields(sample["rejected_trajectory"])
            record = {
                "prompt": last_user,
                "chosen": {"messages": [*prompt_msgs, *chosen_steps]},
                "rejected": {"messages": [*prompt_msgs, *rejected_steps]},
            }
        else:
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
            "tool_feedback": list(sample.get("tool_feedback") or []),
            "divergence": divergence,
            "retry_count": int(sample.get("retry_count") or 0),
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


def _dpo_record_dedupe_key(rec: dict[str, Any], fmt: str) -> str:
    if fmt == "llamafactory":
        core: Any = {
            "system": rec.get("system"),
            "conversations": rec.get("conversations"),
            "chosen": rec.get("chosen"),
            "rejected": rec.get("rejected"),
        }
    else:
        core = {
            "prompt": rec.get("prompt"),
            "chosen": rec.get("chosen"),
            "rejected": rec.get("rejected"),
        }
    return hashlib.sha256(json.dumps(core, ensure_ascii=False, sort_keys=True).encode("utf-8")).hexdigest()[:24]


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
    include_tools: bool = False,
) -> Iterator[dict[str, Any]]:
    """按筛选条件、防泄漏门禁、去重与按骑手 eval 划分流式产出 DPO 偏好对。"""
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
        include_tools=include_tools,
    )
    seen_keys: set[str] = set()
    for ann in rows:
        is_eval = is_eval_contact(ann["contact_id"])
        if split_norm == "eval" and not is_eval:
            continue
        if split_norm == "train" and is_eval:
            continue
        sample = ann.get("sample") or {}
        if bool(sample.get("stale")) or ann.get("ineligible_reason") == "stale_context":
            continue
        if _contains_feedback_leak(
            {
                "context": sample.get("context"),
                "chosen": sample.get("chosen"),
                "rejected": sample.get("rejected"),
                "shared_tool_prefix": sample.get("shared_tool_prefix"),
                "chosen_trajectory": sample.get("chosen_trajectory"),
                "rejected_trajectory": sample.get("rejected_trajectory"),
                "tool_trace": sample.get("tool_trace"),
            }
        ):
            continue

        if include_tools:
            if sample.get("chosen_has_rejected_action") or sample.get("tool_dpo_eligible") is False:
                continue
            is_tool_path = (
                sample.get("divergence") == "tool_path"
                and bool(sample.get("chosen_trajectory"))
                and bool(sample.get("rejected_trajectory"))
                and bool(sample.get("tool_dpo_eligible"))
            )
            if not is_tool_path:
                if not ann.get("dpo_eligible") or not sample.get("chosen") or not sample.get("rejected"):
                    continue
        else:
            if not ann.get("dpo_eligible") or not sample.get("chosen") or not sample.get("rejected"):
                continue

        try:
            rec = format_dpo_record(
                ann,
                fmt=fmt_norm,
                system=system_norm,
                include_meta=include_meta,
                include_tools=include_tools,
            )
        except AnnotationValidationError:
            # 例如 LLaMA-Factory 不支持多步 tool_path 分歧时跳过
            continue

        if _contains_feedback_leak(rec):
            continue

        dedupe_key = _dpo_record_dedupe_key(rec, fmt_norm) if include_tools else str(ann.get("sample_sha") or "")
        if dedupe_key and dedupe_key in seen_keys:
            continue
        if dedupe_key:
            seen_keys.add(dedupe_key)
        yield rec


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
    "prepare_draft_record",
    "record_draft_discard",
    "record_draft_edit",
    "record_human_reply",
    "resolve_turn",
    "save_annotation",
    "update_annotation_feedback",
    "validate_export_params",
]
