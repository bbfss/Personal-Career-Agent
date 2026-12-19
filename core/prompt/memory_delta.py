"""统一「静态基线 + 动态增量更新」记忆辅助模块（供 contact_profile 与 boss_memory 共用）。"""

from __future__ import annotations

import difflib
import re
from datetime import date, datetime
from typing import Any, Sequence

from core.workspace import ai_readable, ai_writable

from .prompt_data import contact_noun

_H2_RE = re.compile(r"^##\s+.+")


def _normalize_value(value: Any) -> Any:
    if isinstance(value, (date, datetime)):
        return value.isoformat()
    if isinstance(value, list):
        return [_normalize_value(item) for item in value]
    if isinstance(value, dict):
        return {str(k): _normalize_value(v) for k, v in value.items()}
    return value


def _values_equal(left: Any, right: Any) -> bool:
    a, b = _normalize_value(left), _normalize_value(right)
    if isinstance(a, bool) or isinstance(b, bool):
        return isinstance(a, bool) and isinstance(b, bool) and a == b
    if isinstance(a, list) and isinstance(b, list):
        return len(a) == len(b) and all(_values_equal(x, y) for x, y in zip(a, b))
    if isinstance(a, dict) and isinstance(b, dict):
        return a.keys() == b.keys() and all(_values_equal(a[k], b[k]) for k in a)
    return a == b


def _format_field_value(value: Any) -> str:
    val = _normalize_value(value)
    if isinstance(val, list):
        return ", ".join(map(str, val))
    return str(val)


# ==================== 1. 结构化骑手档案（contact_profile） ====================


def build_profile_snapshot(
    contact_id: str,
    doc: Any | None,
    schema: Sequence[dict[str, Any]],
    preset: str = "rider",
    *,
    channel_nicknames: Sequence[str] | None = None,
) -> dict[str, Any]:
    """将联系人档案与字段 schema 规范化为可持久化对比的快照结构。"""
    if doc is None:
        return {
            "contact_id": str(contact_id),
            "exists": False,
            "fields": {},
            "empty": [],
        }

    meta = getattr(doc, "meta", None) or {}
    nicknames = [str(x).strip() for x in (channel_nicknames or ()) if str(x or "").strip()]
    fields: dict[str, dict[str, Any]] = {}
    empty: list[str] = []
    nick_spec: dict[str, Any] | None = None
    for spec in schema:
        if str(spec.get("name") or "") == "nickname":
            nick_spec = spec
        if not ai_readable(spec):
            continue
        name = str(spec["name"])
        label = str(spec.get("label") or name)
        val = meta.get(name)
        if val not in (None, "", []):
            fields[name] = {"label": label, "value": _normalize_value(val)}
        elif ai_writable(spec):
            empty.append(f"{label} ({name})" if preset == "general" else name)

    # 兼容未写入 meta.nickname 的存量渠道档案：若允许读取 nickname 且仅有渠道昵称，则补齐展示；
    # 若旧档案把渠道昵称直接写进了 name，则标注尚未核实，避免误判为已登记真实姓名。
    nick_allowed = nick_spec is None or ai_readable(nick_spec)
    name_matches_nickname = False
    if "nickname" not in fields and nicknames and nick_allowed:
        if "name" not in fields:
            label = str((nick_spec or {}).get("label") or "渠道昵称")
            fields["nickname"] = {"label": label, "value": nicknames[0]}
        elif str(fields["name"].get("value") or "").strip() in nicknames:
            name_matches_nickname = True

    cid = str(getattr(doc, "id", None) or contact_id)
    snap: dict[str, Any] = {
        "contact_id": cid,
        "exists": True,
        "fields": fields,
        "empty": empty,
    }
    if name_matches_nickname:
        snap["name_matches_nickname"] = True
    return snap


def render_profile_snapshot(snapshot: dict[str, Any] | None) -> str:
    """渲染联系人档案基线摘要（用于注入 messages[0] 静态头的 <contact-profile>）。"""
    if not snapshot:
        return ""
    cid = str(snapshot.get("contact_id") or "")
    subject = contact_noun(snapshot.get("preset"))
    if not snapshot.get("exists"):
        return f"当前{subject}：{cid}（还没有档案）"

    fields = snapshot.get("fields") or {}
    has_real_name = "name" in fields and not snapshot.get("name_matches_nickname")
    lines = []
    for name, info in fields.items():
        val = _format_field_value(info.get("value"))
        suffix = ""
        if name == "nickname" and not has_real_name:
            suffix = "（仅平台昵称，并非已核实真实姓名）"
        elif name == "name" and snapshot.get("name_matches_nickname"):
            suffix = "（与渠道昵称一致，尚未核实是否为真实姓名）"
        lines.append(f"- {info.get('label', name)}（{name}）：{val}{suffix}")
    text = f"当前{subject}档案（编号 {cid}）：\n" + ("\n".join(lines) or "- 暂无信息")
    empty = [str(x) for x in (snapshot.get("empty") or [])]
    if empty:
        text += f"\n尚未了解的字段：{', '.join(empty)}"
    return text


def diff_profile_snapshot(
    baseline: dict[str, Any] | None,
    current: dict[str, Any] | None,
) -> str:
    """对比当前骑手档案相对会话基线的增量变更；完全无变化时返回 ""。"""
    if current is None:
        return ""
    if baseline is None:
        return render_profile_snapshot(current)

    subject = contact_noun(current.get("preset"))
    base_exists = bool(baseline.get("exists"))
    curr_exists = bool(current.get("exists"))
    if not base_exists and not curr_exists:
        return ""
    if base_exists and not curr_exists:
        cid = str(current.get("contact_id") or baseline.get("contact_id") or "")
        return f"{subject}档案已删除或暂不可用（编号 {cid}）。"

    base_fields: dict[str, dict[str, Any]] = baseline.get("fields") or {}
    curr_fields: dict[str, dict[str, Any]] = current.get("fields") or {}
    base_empty = [str(x) for x in (baseline.get("empty") or [])]
    curr_empty = [str(x) for x in (current.get("empty") or [])]

    changes: list[str] = []
    for name, info in curr_fields.items():
        label = str(info.get("label") or name)
        curr_val = info.get("value")
        if name not in base_fields:
            changes.append(f"- {label}（{name}）：{_format_field_value(curr_val)}（新增）")
        else:
            base_val = base_fields[name].get("value")
            if not _values_equal(base_val, curr_val):
                changes.append(
                    f"- {label}（{name}）：{_format_field_value(base_val)} → {_format_field_value(curr_val)}"
                )

    for name, info in base_fields.items():
        if name not in curr_fields:
            label = str(info.get("label") or name)
            changes.append(f"- {label}（{name}）：已清空")

    empty_changed = base_empty != curr_empty
    if base_exists and not changes and not empty_changed:
        return ""

    cid = str(current.get("contact_id") or baseline.get("contact_id") or "")
    header = (
        f"{subject}档案最新更新（编号 {cid}）："
        if base_exists
        else f"{subject}档案已新建（编号 {cid}）："
    )
    parts = [header]
    if changes:
        parts.append("\n".join(changes))
    elif not base_exists:
        parts.append("- 暂无已填字段")

    if empty_changed or not base_exists:
        if curr_empty:
            parts.append(f"仍未了解的字段：{', '.join(curr_empty)}")
        elif base_empty:
            parts.append("所有可编辑字段均已补齐。")

    return "\n".join(parts)


# ==================== 2. Markdown 记忆文档（boss_memory） ====================


def _normalize_markdown(text: str) -> str:
    if not text:
        return ""
    lines = text.replace("\r\n", "\n").replace("\r", "\n").strip().splitlines()
    return "\n".join(line.rstrip() for line in lines)


def _split_markdown_sections(text: str) -> tuple[str, list[tuple[tuple[str, int], str]]]:
    """按二级标题 `## ` 分段，返回 (前言文本, [((规范标题, 出现序号), 完整段落文本), ...])。"""
    normalized = _normalize_markdown(text)
    if not normalized:
        return "", []

    preamble_lines: list[str] = []
    sections: list[tuple[tuple[str, int], str]] = []
    seen_counts: dict[str, int] = {}
    cur_heading: str | None = None
    cur_lines: list[str] = []

    def _flush() -> None:
        if cur_heading is None:
            return
        idx = seen_counts.get(cur_heading, 0)
        seen_counts[cur_heading] = idx + 1
        sections.append(((cur_heading, idx), "\n".join(cur_lines).strip()))

    for line in normalized.splitlines():
        if _H2_RE.match(line):
            _flush()
            cur_heading = line.strip()
            cur_lines = [line]
        elif cur_heading is None:
            preamble_lines.append(line)
        else:
            cur_lines.append(line)
    _flush()

    return "\n".join(preamble_lines).strip(), sections


def _diff_lines(base_text: str, curr_text: str) -> str:
    base_lines = base_text.splitlines() if base_text else []
    curr_lines = curr_text.splitlines() if curr_text else []
    matcher = difflib.SequenceMatcher(None, base_lines, curr_lines)
    out: list[str] = []
    for tag, i1, i2, j1, j2 in matcher.get_opcodes():
        if tag == "equal":
            continue
        if tag in ("insert", "replace"):
            added = [line for line in curr_lines[j1:j2] if line.strip()]
            if added:
                out.extend(added)
            elif tag == "replace":
                removed = [line.strip() for line in base_lines[i1:i2] if line.strip()]
                out.extend(f"（已移除：{line}）" for line in removed)
        elif tag == "delete":
            removed = [line.strip() for line in base_lines[i1:i2] if line.strip()]
            out.extend(f"（已移除：{line}）" for line in removed)
    return "\n".join(out).strip()


def diff_markdown_memory(baseline: str, current: str) -> str:
    """对比 Markdown 记忆文档相对会话基线的增量变更；无变化返回 ""。"""
    base_norm = _normalize_markdown(baseline or "")
    curr_norm = _normalize_markdown(current or "")
    if base_norm == curr_norm:
        return ""
    if not base_norm:
        return curr_norm
    if not curr_norm:
        return "（原记忆文档内容已清空）"

    base_preamble, base_sections = _split_markdown_sections(base_norm)
    curr_preamble, curr_sections = _split_markdown_sections(curr_norm)

    if not base_sections and not curr_sections:
        return _diff_lines(base_norm, curr_norm)

    blocks: list[str] = []
    if base_preamble != curr_preamble:
        preamble_diff = _diff_lines(base_preamble, curr_preamble)
        if preamble_diff:
            blocks.append(preamble_diff)

    base_map = dict(base_sections)
    curr_keys = set()
    for key, body in curr_sections:
        curr_keys.add(key)
        if key not in base_map or base_map[key] != body:
            blocks.append(body)

    for key, _body in base_sections:
        if key not in curr_keys:
            blocks.append(f"（已移除段落：{key[0]}）")

    return "\n\n".join(b for b in blocks if b).strip()
