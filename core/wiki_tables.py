"""知识库多维数据表（Wiki Tables / Bases）：跨行业通用结构化台账引擎。

设计原则：
- 存储于 workspace/wiki/_tables/<table_id>.json（保留目录，避免与文档路径冲突），
  不进入 search_wiki 全文检索；支持表级 scope（per_contact 按联系人隔离 / shared 共享参考）、
  表级 agent_access 与字段级 ai_access（默认 read，显式开启 write 才允许 AI 写）。
- 复用与客户档案一致的字段类型与校验体系（string / number / int / date / bool / enum / list）。
- 写操作在 ws.transaction() 内原子落盘，结构变更做乐观 revision 校验，行修改支持 expected 冲突校验；
  元数据查询带 (mtime_ns, size) 缓存，避免每轮对话重复解析整表。
"""

from __future__ import annotations

import json
import re
import time
from collections import Counter
from datetime import date, datetime
from pathlib import Path
from typing import Any
from uuid import uuid4

from .workspace import Workspace, ai_readable, ai_writable, coerce
from .workspace_files import Problem, atomic, revision

TABLES_DIR_NAME = "_tables"
MAX_TABLES = 100
MAX_FIELDS = 50
MAX_ROWS = 5000

_TABLE_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,47}$")
_FIELD_NAME_RE = re.compile(r"^[a-z][a-z0-9_]{0,39}$")
_VALID_TYPES = ("string", "number", "int", "date", "bool", "enum", "list")
_VALID_TONES = ("gray", "blue", "ok", "warn", "danger")
_VALID_AI_ACCESS = ("write", "read", "none")
_VALID_SCOPES = ("per_contact", "shared")

# 元数据缓存：path -> (mtime_ns, size, raw_summary_dict)，避免每轮对话解析海量行
_META_CACHE: dict[Path, tuple[int, int, dict[str, Any]]] = {}


def tables_dir(ws: Workspace) -> Path:
    return ws.wiki_dir / TABLES_DIR_NAME


def _today() -> str:
    return date.today().isoformat()


def _jsonable(value: Any) -> Any:
    if isinstance(value, (date, datetime)):
        return value.isoformat()
    if isinstance(value, list):
        return [_jsonable(v) for v in value]
    if isinstance(value, dict):
        return {str(k): _jsonable(v) for k, v in value.items()}
    return value


def _same_value(left: Any, right: Any) -> bool:
    if left in (None, "") and right in (None, ""):
        return True
    return _jsonable(left) == _jsonable(right)


def table_path(ws: Workspace, table_id: str) -> Path:
    tid = (table_id or "").strip()
    if not _TABLE_ID_RE.fullmatch(tid):
        raise Problem("数据表编号须为小写字母、数字、下划线或连字符（最长 48 位）")
    root = tables_dir(ws)
    if ws.wiki_dir.is_symlink() or root.is_symlink():
        raise Problem("非法的数据表目录", "FORBIDDEN_PATH", 403)
    path = root / f"{tid}.json"
    if path.is_symlink():
        raise Problem("非法的数据表链接", "FORBIDDEN_PATH", 403)
    if root.resolve() not in path.resolve().parents:
        raise Problem("非法的数据表路径", "FORBIDDEN_PATH", 403)
    return path


def _normalize_scope(raw: str | None) -> str:
    val = (raw or "per_contact").strip().lower()
    if val not in _VALID_SCOPES:
        raise Problem(f"无效的数据表范围：{val}（仅支持 per_contact 或 shared）")
    return val


def _slug_table_id(ws: Workspace, title: str, explicit_id: str | None = None) -> str:
    if explicit_id and explicit_id.strip():
        tid = explicit_id.strip().lower()
        if not _TABLE_ID_RE.fullmatch(tid):
            raise Problem("数据表编号须为小写字母、数字、下划线或连字符")
        if table_path(ws, tid).exists():
            raise Problem(f"数据表编号已存在：{tid}", "CONFLICT", 409)
        return tid
    ascii_part = re.sub(r"[^a-z0-9]+", "_", title.lower()).strip("_")[:24]
    base = ascii_part if ascii_part and _TABLE_ID_RE.fullmatch(ascii_part) else f"t_{uuid4().hex[:8]}"
    candidate = base
    while table_path(ws, candidate).exists():
        candidate = f"{base[:38]}_{uuid4().hex[:6]}"
    return candidate


def normalize_field(
    raw: dict[str, Any],
    *,
    existing_names: set[str] | None = None,
    existing_labels: set[str] | None = None,
    default_ai_access: str = "read",
) -> dict[str, Any]:
    if not isinstance(raw, dict):
        raise Problem("字段定义必须为对象")
    label = str(raw.get("label") or "").strip()
    if not label or len(label) > 40:
        raise Problem("字段名称不能为空且不超过 40 字")
    if existing_labels and label in existing_labels:
        raise Problem(f"字段名称重复：{label}")

    ftype = str(raw.get("type") or "string").strip()
    if ftype not in _VALID_TYPES:
        raise Problem(f"不支持的字段类型：{ftype}")

    raw_name = str(raw.get("name") or "").strip()
    if raw_name:
        if not _FIELD_NAME_RE.fullmatch(raw_name):
            raise Problem("字段编号须以小写字母开头，仅含小写字母、数字与下划线")
        fname = raw_name
    else:
        fname = f"f_{uuid4().hex[:8]}"
    if existing_names and fname in existing_names:
        raise Problem(f"字段编号重复：{fname}")

    editable = bool(raw.get("editable", True))
    required = bool(raw.get("required", False))
    hidden = bool(raw.get("hidden", False))
    in_table = bool(raw.get("in_table", True))
    placement = str(raw.get("placement") or "key")
    if placement not in ("key", "more"):
        placement = "key"

    fallback_access = default_ai_access if default_ai_access in _VALID_AI_ACCESS else "read"
    ai_access = str(raw.get("ai_access") or fallback_access).strip()
    if ai_access not in _VALID_AI_ACCESS:
        raise Problem(f"无效的 AI 权限：{ai_access}")
    if not editable and ai_access == "write":
        ai_access = "read"

    spec: dict[str, Any] = {
        "name": fname,
        "label": label,
        "type": ftype,
        "editable": editable,
        "required": required,
        "hidden": hidden,
        "in_table": in_table,
        "placement": placement,
        "ai_access": ai_access,
    }

    options_raw = raw.get("options")
    if ftype in ("enum", "list"):
        options = [str(x).strip() for x in (options_raw or []) if str(x or "").strip()]
        options = list(dict.fromkeys(options))
        if ftype == "enum" and not options:
            raise Problem(f"单选字段「{label}」至少需要一个选项")
        if options:
            spec["options"] = options
        if ftype == "enum" and isinstance(raw.get("option_tones"), dict):
            tones = {
                str(k): str(v)
                for k, v in raw["option_tones"].items()
                if str(k) in options and str(v) in _VALID_TONES
            }
            if tones:
                spec["option_tones"] = tones

    if "default" in raw and raw["default"] not in (None, ""):
        try:
            spec["default"] = _jsonable(coerce({**spec, "required": False}, raw["default"]))
        except ValueError as exc:
            raise Problem(f"字段「{label}」默认值无效：{exc}") from None

    return spec


def _read_raw(path: Path) -> dict[str, Any]:
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise Problem("数据表文件损坏", "INTERNAL_ERROR", 500)
    data.setdefault("fields", [])
    data.setdefault("rows", [])
    data.setdefault("description", "")
    data.setdefault("category", "")
    data.setdefault("scope", "per_contact")
    if data["scope"] not in _VALID_SCOPES:
        data["scope"] = "per_contact"
    data.setdefault("agent_access", True)
    return data


def _write_raw(path: Path, data: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    atomic(path, json.dumps(data, ensure_ascii=False, indent=2) + "\n")
    _META_CACHE.pop(path, None)


def _cached_meta(path: Path) -> dict[str, Any] | None:
    try:
        st = path.stat()
    except OSError:
        _META_CACHE.pop(path, None)
        return None
    hit = _META_CACHE.get(path)
    if hit and hit[0] == st.st_mtime_ns and hit[1] == st.st_size:
        return hit[2]
    try:
        data = _read_raw(path)
        rev = revision(path)
    except (OSError, ValueError, Problem):
        return None
    meta = {
        "id": str(data.get("id") or path.stem),
        "title": str(data.get("title") or path.stem),
        "description": str(data.get("description") or ""),
        "category": str(data.get("category") or ""),
        "scope": str(data.get("scope") or "per_contact"),
        "agent_access": data.get("agent_access") is not False,
        "row_count": len(data.get("rows") or []),
        "updated": str(data.get("updated") or ""),
        "revision": rev,
        "fields": list(data.get("fields") or []),
    }
    if len(_META_CACHE) > 256:
        _META_CACHE.clear()
    _META_CACHE[path] = (st.st_mtime_ns, st.st_size, meta)
    return meta


def _check_rev(expected: str | None, path: Path) -> None:
    if expected is None:
        return
    actual = revision(path)
    if expected != actual:
        raise Problem("数据表已被其他人修改，请刷新后重试", "REVISION_CONFLICT", 409, revision=actual)


def _summary_from_meta(meta: dict[str, Any], *, actor: str = "human") -> dict[str, Any]:
    fields = meta.get("fields") or []
    visible_fields = [f for f in fields if not f.get("hidden")] if actor == "human" else [
        f for f in fields if not f.get("hidden") and ai_readable(f)
    ]
    out: dict[str, Any] = {
        "id": meta["id"],
        "title": meta["title"],
        "description": meta["description"],
        "category": meta["category"],
        "scope": meta["scope"],
        "agent_access": meta["agent_access"],
        "row_count": meta["row_count"],
        "field_count": len(visible_fields),
        "updated": meta["updated"],
        "revision": meta["revision"],
    }
    if actor != "human":
        out["fields"] = [
            {"name": f["name"], "label": f.get("label", f["name"]), "type": f.get("type", "string"), "writable": ai_writable(f)}
            for f in visible_fields
        ]
    return out


def _table_payload(path: Path, data: dict[str, Any], *, actor: str = "human") -> dict[str, Any]:
    fields = list(data.get("fields") or [])
    rows = list(data.get("rows") or [])
    if actor != "human":
        fields = [f for f in fields if not f.get("hidden") and ai_readable(f)]
        allowed = {f["name"] for f in fields}
        rows = [
            {
                "id": r["id"],
                **({"contact_id": r["contact_id"]} if r.get("contact_id") else {}),
                "values": {k: v for k, v in (r.get("values") or {}).items() if k in allowed},
                "updated_at": r.get("updated_at"),
            }
            for r in rows
        ]
    return {
        "id": str(data.get("id") or path.stem),
        "title": str(data.get("title") or path.stem),
        "description": str(data.get("description") or ""),
        "category": str(data.get("category") or ""),
        "scope": str(data.get("scope") or "per_contact"),
        "agent_access": data.get("agent_access") is not False,
        "updated": str(data.get("updated") or ""),
        "revision": revision(path),
        "fields": fields,
        "rows": rows,
    }


def _iter_table_paths(ws: Workspace) -> list[Path]:
    root = tables_dir(ws)
    if not root.is_dir() or root.is_symlink():
        return []
    return [p for p in sorted(root.glob("*.json")) if not p.is_symlink() and p.is_file()]


def private_table_ids(ws: Workspace) -> list[str]:
    out: list[str] = []
    with ws.transaction():
        for path in _iter_table_paths(ws):
            meta = _cached_meta(path)
            if meta and not meta["agent_access"]:
                out.append(meta["id"])
    return sorted(out)


def private_field_keys(ws: Workspace) -> list[str]:
    """返回所有隐藏或 ai_access=none 的「表ID.字段名」列表，供助理历史权限收紧核对。"""
    out: list[str] = []
    with ws.transaction():
        for path in _iter_table_paths(ws):
            meta = _cached_meta(path)
            if not meta:
                continue
            tid = meta["id"]
            for f in meta["fields"]:
                if f.get("hidden") or not ai_readable(f):
                    out.append(f"{tid}.{f['name']}")
    return sorted(out)


def trace_references_private_table(ws: Workspace, tool_trace: Any = None, trajectory: Any = None) -> bool:
    """判断历史草稿/标注工具轨迹是否引用了已设为仅内部的数据表或已隐藏的字段。"""
    priv_tables = set(private_table_ids(ws))
    priv_fields = set(private_field_keys(ws))
    if not priv_tables and not priv_fields:
        return False

    priv_titles: set[str] = set()
    if priv_tables:
        with ws.transaction():
            for path in _iter_table_paths(ws):
                meta = _cached_meta(path)
                if meta and meta["id"] in priv_tables:
                    priv_titles.add(meta["title"])

    def _inspect(args: Any, res: Any) -> bool:
        tid = ""
        if isinstance(res, dict):
            tid = str(res.get("table_id") or "").strip()
        if not tid and isinstance(args, dict):
            ref = str(args.get("table_id") or "").strip()
            if ref in priv_tables or ref in priv_titles:
                return True
            tid = ref
        if tid in priv_tables:
            return True
        if isinstance(res, dict):
            # 列表查询命中已设为私有的表
            if isinstance(res.get("tables"), list):
                for item in res["tables"]:
                    if isinstance(item, dict) and str(item.get("id") or "") in priv_tables:
                        return True
            # 行记录查询里含后来改为不可读的字段
            if tid and isinstance(res.get("rows"), list):
                for row in res["rows"]:
                    if isinstance(row, dict) and isinstance(row.get("values"), dict):
                        for k in row["values"].keys():
                            if f"{tid}.{k}" in priv_fields:
                                return True
        return False

    if isinstance(tool_trace, list):
        for ev in tool_trace:
            if not isinstance(ev, dict) or ev.get("name") != "query_wiki_table" or ev.get("ok") is False:
                continue
            res = ev.get("result")
            if isinstance(res, str):
                try:
                    res = json.loads(res)
                except ValueError:
                    return True  # 截断/无法解析的轨迹保守视为受污染
            if _inspect(ev.get("arguments"), res):
                return True

    if isinstance(trajectory, list):
        for msg in trajectory:
            if not isinstance(msg, dict) or msg.get("role") != "tool" or msg.get("name") != "query_wiki_table":
                continue
            content = msg.get("content")
            if isinstance(content, str):
                try:
                    parsed = json.loads(content)
                except ValueError:
                    return True
                inner = parsed.get("result") if isinstance(parsed, dict) and "result" in parsed else parsed
                if _inspect(None, inner):
                    return True
    return False


def list_tables(ws: Workspace, *, actor: str = "human") -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    with ws.transaction():
        for path in _iter_table_paths(ws):
            meta = _cached_meta(path)
            if meta is None:
                continue
            if actor != "human" and not meta["agent_access"]:
                continue
            out.append(_summary_from_meta(meta, actor=actor))
    return out


def get_table(ws: Workspace, table_id: str, *, actor: str = "human") -> dict[str, Any] | None:
    path = table_path(ws, table_id)
    with ws.transaction():
        if not path.is_file():
            return None
        data = _read_raw(path)
        if actor != "human" and data.get("agent_access") is False:
            return None
        return _table_payload(path, data, actor=actor)


def resolve_table(ws: Workspace, table_ref: str, *, actor: str = "human") -> dict[str, Any] | None:
    ref = (table_ref or "").strip()
    if not ref:
        return None
    if _TABLE_ID_RE.fullmatch(ref):
        hit = get_table(ws, ref, actor=actor)
        if hit is not None:
            return hit
    with ws.transaction():
        for path in _iter_table_paths(ws):
            meta = _cached_meta(path)
            if meta is None:
                continue
            if actor != "human" and not meta["agent_access"]:
                continue
            if meta["title"].strip() == ref or meta["id"] == ref:
                data = _read_raw(path)
                return _table_payload(path, data, actor=actor)
    return None


def _check_unique_title(ws: Workspace, title: str, *, exclude_id: str | None = None) -> None:
    needle = title.strip().casefold()
    for path in _iter_table_paths(ws):
        meta = _cached_meta(path)
        if meta and meta["id"] != exclude_id and meta["title"].strip().casefold() == needle:
            raise Problem(f"已存在同名数据表：{title.strip()}", "CONFLICT", 409)


def create_table(
    ws: Workspace,
    *,
    title: str,
    description: str = "",
    category: str = "",
    scope: str = "per_contact",
    agent_access: bool = True,
    fields: list[dict[str, Any]] | None = None,
    table_id: str | None = None,
) -> dict[str, Any]:
    clean_title = (title or "").strip()
    if not clean_title or len(clean_title) > 60:
        raise Problem("数据表名称不能为空且不超过 60 字")
    clean_desc = (description or "").strip()[:300]
    clean_cat = (category or "").strip()
    clean_scope = _normalize_scope(scope)
    default_access = "read"

    with ws.transaction():
        existing = list_tables(ws, actor="human")
        if len(existing) >= MAX_TABLES:
            raise Problem(f"数据表数量已达上限（{MAX_TABLES} 张）")
        _check_unique_title(ws, clean_title)
        tid = _slug_table_id(ws, clean_title, table_id)
        path = table_path(ws, tid)
        raw_fields = list(fields or [])
        if not raw_fields:
            raw_fields = [{
                "name": "name",
                "label": "名称",
                "type": "string",
                "required": True,
                "editable": True,
                "ai_access": "write" if clean_scope == "per_contact" else "read",
                "in_table": True,
            }]
        if len(raw_fields) > MAX_FIELDS:
            raise Problem(f"单表字段数不能超过 {MAX_FIELDS} 个")
        norm_fields: list[dict[str, Any]] = []
        seen_names: set[str] = set()
        seen_labels: set[str] = set()
        for raw in raw_fields:
            spec = normalize_field(
                raw,
                existing_names=seen_names,
                existing_labels=seen_labels,
                default_ai_access=default_access,
            )
            seen_names.add(spec["name"])
            seen_labels.add(spec["label"])
            norm_fields.append(spec)
        today = _today()
        data = {
            "id": tid,
            "title": clean_title,
            "description": clean_desc,
            "category": clean_cat,
            "scope": clean_scope,
            "agent_access": bool(agent_access),
            "created_at": today,
            "updated": today,
            "fields": norm_fields,
            "rows": [],
        }
        _write_raw(path, data)
        return _table_payload(path, data, actor="human")


def update_table_meta(
    ws: Workspace,
    table_id: str,
    *,
    revision_str: str | None = None,
    title: str | None = None,
    description: str | None = None,
    category: str | None = None,
    scope: str | None = None,
    agent_access: bool | None = None,
) -> dict[str, Any]:
    path = table_path(ws, table_id)
    with ws.transaction():
        if not path.is_file():
            raise Problem("数据表不存在", "NOT_FOUND", 404)
        _check_rev(revision_str, path)
        data = _read_raw(path)
        if title is not None:
            clean = title.strip()
            if not clean or len(clean) > 60:
                raise Problem("数据表名称不能为空且不超过 60 字")
            _check_unique_title(ws, clean, exclude_id=str(data.get("id") or path.stem))
            data["title"] = clean
        if description is not None:
            data["description"] = description.strip()[:300]
        if category is not None:
            data["category"] = category.strip()
        if scope is not None:
            data["scope"] = _normalize_scope(scope)
        if agent_access is not None:
            data["agent_access"] = bool(agent_access)
        data["updated"] = _today()
        _write_raw(path, data)
        return _table_payload(path, data, actor="human")


def migrate_table_categories(ws: Workspace, moves: dict[str, str]) -> int:
    """在删除知识库分类时同步迁移挂在被删分类下的数据表。"""
    if not moves:
        return 0
    changed = 0
    with ws.transaction():
        for path in _iter_table_paths(ws):
            data = _read_raw(path)
            cur = str(data.get("category") or "")
            if cur in moves:
                data["category"] = moves[cur]
                data["updated"] = _today()
                _write_raw(path, data)
                changed += 1
    return changed


def delete_table(ws: Workspace, table_id: str, *, revision_str: str) -> dict[str, Any]:
    path = table_path(ws, table_id)
    with ws.transaction():
        if not path.is_file():
            raise Problem("数据表不存在", "NOT_FOUND", 404)
        _check_rev(revision_str, path)
        path.unlink()
        _META_CACHE.pop(path, None)
        return {"ok": True, "id": table_id}


def add_field(
    ws: Workspace,
    table_id: str,
    raw_field: dict[str, Any],
    *,
    revision_str: str | None = None,
) -> dict[str, Any]:
    path = table_path(ws, table_id)
    with ws.transaction():
        if not path.is_file():
            raise Problem("数据表不存在", "NOT_FOUND", 404)
        _check_rev(revision_str, path)
        data = _read_raw(path)
        fields = list(data.get("fields") or [])
        if len(fields) >= MAX_FIELDS:
            raise Problem(f"单表字段数已达上限（{MAX_FIELDS} 个）")
        seen_names = {str(f["name"]) for f in fields}
        seen_labels = {str(f.get("label") or f["name"]) for f in fields}
        spec = normalize_field(
            raw_field,
            existing_names=seen_names,
            existing_labels=seen_labels,
            default_ai_access="read",
        )
        fields.append(spec)
        data["fields"] = fields
        data["updated"] = _today()
        _write_raw(path, data)
        return {**_table_payload(path, data, actor="human"), "created": spec}


def update_field(
    ws: Workspace,
    table_id: str,
    field_name: str,
    changes: dict[str, Any],
    *,
    revision_str: str,
    replacements: dict[str, str | None] | None = None,
) -> dict[str, Any]:
    path = table_path(ws, table_id)
    with ws.transaction():
        if not path.is_file():
            raise Problem("数据表不存在", "NOT_FOUND", 404)
        _check_rev(revision_str, path)
        data = _read_raw(path)
        fields = list(data.get("fields") or [])
        idx = next((i for i, f in enumerate(fields) if f["name"] == field_name), None)
        if idx is None:
            raise Problem("字段不存在", "NOT_FOUND", 404)
        if "name" in changes and changes["name"] != field_name:
            raise Problem("字段编号不可修改")
        old = fields[idx]
        merged = {**old, **changes, "name": field_name}
        rows = data.get("rows") or []
        if merged.get("type") != old.get("type"):
            has_vals = any((r.get("values") or {}).get(field_name) not in (None, "", []) for r in rows)
            if has_vals and (old.get("type"), merged.get("type")) != ("int", "number"):
                raise Problem("已有数据的字段不能更改类型", "TYPE_LOCKED", 409)
            if merged.get("type") not in ("enum", "list") and "options" not in changes:
                merged.pop("options", None)
            if merged.get("type") != "enum" and "option_tones" not in changes:
                merged.pop("option_tones", None)

        # 检查被删除的选项是否仍在行数据中使用，未提供替换映射时拒绝（409 OPTIONS_IN_USE）
        old_opts = set(old.get("options") or [])
        new_opts = set(merged.get("options") or []) if merged.get("type") in ("enum", "list") else set()
        removed = old_opts - new_opts
        rep = dict(replacements or {})
        if removed and old.get("type") in ("enum", "list"):
            used: Counter[str] = Counter()
            for r in rows:
                cur = (r.get("values") or {}).get(field_name)
                if old.get("type") == "enum" and isinstance(cur, str) and cur in removed:
                    used[cur] += 1
                elif old.get("type") == "list" and isinstance(cur, list):
                    for item in cur:
                        if isinstance(item, str) and item in removed:
                            used[item] += 1
            missing_reps = used.keys() - rep.keys()
            if missing_reps:
                raise Problem(
                    "选项正在使用，请先指定替换值",
                    "OPTIONS_IN_USE",
                    409,
                    usage=dict(used),
                    revision=revision(path),
                )
            if any(k not in removed or (v is not None and v not in new_opts) for k, v in rep.items()):
                raise Problem("选项替换映射无效")

        if rep and "default" in merged:
            cur_def = merged.get("default")
            if isinstance(cur_def, str) and cur_def in rep:
                nxt_def = rep[cur_def]
                if nxt_def in (None, ""):
                    merged.pop("default", None)
                else:
                    merged["default"] = nxt_def
            elif isinstance(cur_def, list):
                merged["default"] = [rep.get(x, x) for x in cur_def if rep.get(x, x) not in (None, "")]

        other_names = {f["name"] for i, f in enumerate(fields) if i != idx}
        other_labels = {str(f.get("label") or f["name"]) for i, f in enumerate(fields) if i != idx}
        spec = normalize_field(merged, existing_names=other_names, existing_labels=other_labels, default_ai_access="read")

        if rep and old.get("type") in ("enum", "list"):
            for row in rows:
                vals = row.get("values") or {}
                if field_name not in vals:
                    continue
                cur = vals[field_name]
                if old.get("type") == "enum" and isinstance(cur, str) and cur in rep:
                    nxt = rep[cur]
                    if nxt in (None, ""):
                        vals.pop(field_name, None)
                    else:
                        vals[field_name] = nxt
                elif old.get("type") == "list" and isinstance(cur, list):
                    nxt_list = []
                    for item in cur:
                        mapped = rep.get(item, item) if isinstance(item, str) else item
                        if mapped not in (None, "") and mapped not in nxt_list:
                            nxt_list.append(mapped)
                    vals[field_name] = nxt_list

        fields[idx] = spec
        data["fields"] = fields
        data["updated"] = _today()
        _write_raw(path, data)
        return _table_payload(path, data, actor="human")


def delete_field(ws: Workspace, table_id: str, field_name: str, *, revision_str: str) -> dict[str, Any]:
    path = table_path(ws, table_id)
    with ws.transaction():
        if not path.is_file():
            raise Problem("数据表不存在", "NOT_FOUND", 404)
        _check_rev(revision_str, path)
        data = _read_raw(path)
        fields = list(data.get("fields") or [])
        if len(fields) <= 1:
            raise Problem("数据表至少需要保留一个字段")
        next_fields = [f for f in fields if f["name"] != field_name]
        if len(next_fields) == len(fields):
            raise Problem("字段不存在", "NOT_FOUND", 404)
        for row in data.get("rows") or []:
            (row.get("values") or {}).pop(field_name, None)
        data["fields"] = next_fields
        data["updated"] = _today()
        _write_raw(path, data)
        return _table_payload(path, data, actor="human")


def _validate_row_values(
    fields: list[dict[str, Any]],
    values: dict[str, Any],
    *,
    actor: str,
    existing: dict[str, Any] | None = None,
    enforce_required: bool = True,
) -> dict[str, Any]:
    if not isinstance(values, dict):
        raise Problem("行数据 values 必须为对象")
    by_name = {f["name"]: f for f in fields if not f.get("hidden")}
    by_label = {str(f.get("label") or ""): f["name"] for f in fields if not f.get("hidden")}
    out = dict(existing or {})
    if existing is None:
        for f in fields:
            if not f.get("hidden") and "default" in f and f["default"] not in (None, ""):
                out.setdefault(f["name"], f["default"])
    for raw_key, raw_val in values.items():
        key = raw_key if raw_key in by_name else by_label.get(str(raw_key))
        if not key:
            raise Problem(f"未知字段：{raw_key}")
        spec = by_name[key]
        if not spec.get("editable", True) or (actor != "human" and not ai_writable(spec)):
            raise Problem(f"字段不可修改：{spec.get('label', key)}（{key}）", "FORBIDDEN", 403)
        try:
            coerced = _jsonable(coerce(spec, raw_val))
        except ValueError as exc:
            raise Problem(str(exc)) from None
        if coerced in (None, "", []):
            out.pop(key, None)
        else:
            out[key] = coerced
    if enforce_required:
        for f in fields:
            if not f.get("hidden") and f.get("required"):
                if actor != "human" and not ai_writable(f):
                    continue
                if out.get(f["name"]) in (None, "", []):
                    raise Problem(f"{f.get('label', f['name'])}（{f['name']}）为必填字段")
    return out


def add_row(
    ws: Workspace,
    table_id: str,
    values: dict[str, Any],
    *,
    actor: str = "human",
    contact_id: str | None = None,
) -> dict[str, Any]:
    path = table_path(ws, table_id)
    with ws.transaction():
        if not path.is_file():
            raise Problem("数据表不存在", "NOT_FOUND", 404)
        data = _read_raw(path)
        if actor != "human" and data.get("agent_access") is False:
            raise Problem("无权访问该数据表", "FORBIDDEN", 403)
        if actor != "human":
            scope = str(data.get("scope") or "per_contact")
            if scope == "per_contact" and not (contact_id or "").strip():
                raise Problem("缺少当前联系人上下文，无法写入按联系人隔离的数据表", "FORBIDDEN", 403)
            if not any(not f.get("hidden") and ai_writable(f) for f in (data.get("fields") or [])):
                raise Problem("该数据表当前为只读表，不允许 AI 写入", "FORBIDDEN", 403)
        rows = list(data.get("rows") or [])
        if len(rows) >= MAX_ROWS:
            raise Problem(f"该数据表记录数已达上限（{MAX_ROWS} 条），已满请勿重试写入，需提醒管理员清理或分表")
        clean_vals = _validate_row_values(data.get("fields") or [], values, actor=actor, existing=None, enforce_required=True)
        now_ts = int(time.time())
        row = {
            "id": f"row-{uuid4().hex[:10]}",
            "contact_id": (contact_id or "").strip() or None,
            "values": clean_vals,
            "created_at": now_ts,
            "updated_at": now_ts,
        }
        rows.append(row)
        data["rows"] = rows
        data["updated"] = _today()
        _write_raw(path, data)
        return {"row": row, "revision": revision(path), "table_id": str(data.get("id") or path.stem)}


def update_row(
    ws: Workspace,
    table_id: str,
    row_id: str,
    values: dict[str, Any],
    *,
    actor: str = "human",
    owner_contact_id: str | None = None,
    contact_id: str | None = None,
    update_contact_id: bool = False,
    expected: dict[str, Any] | None = None,
) -> dict[str, Any]:
    path = table_path(ws, table_id)
    with ws.transaction():
        if not path.is_file():
            raise Problem("数据表不存在", "NOT_FOUND", 404)
        data = _read_raw(path)
        if actor != "human" and data.get("agent_access") is False:
            raise Problem("无权访问该数据表", "FORBIDDEN", 403)
        rows = list(data.get("rows") or [])
        idx = next((i for i, r in enumerate(rows) if r.get("id") == row_id), None)
        if idx is None:
            raise Problem("记录不存在", "NOT_FOUND", 404)
        cur = rows[idx]
        if actor != "human":
            scope = str(data.get("scope") or "per_contact")
            owner = (owner_contact_id or "").strip()
            if scope == "per_contact":
                if not owner or (cur.get("contact_id") or "") != owner:
                    raise Problem("无权修改其他联系人的记录", "FORBIDDEN", 403)
            elif not any(not f.get("hidden") and ai_writable(f) for f in (data.get("fields") or [])):
                raise Problem("该共享数据表为只读表，不允许 AI 修改", "FORBIDDEN", 403)
        if expected:
            cur_vals = cur.get("values") or {}
            if any(not _same_value(cur_vals.get(k), v) for k, v in expected.items()):
                raise Problem(
                    "这项内容刚被别人修改过",
                    "ROW_CONFLICT",
                    409,
                    row=cur,
                    revision=revision(path),
                )
        next_vals = _validate_row_values(
            data.get("fields") or [],
            values,
            actor=actor,
            existing=cur.get("values") or {},
            enforce_required=False,
        )
        updated_row = {
            **cur,
            "values": next_vals,
            "updated_at": int(time.time()),
        }
        if update_contact_id and actor == "human":
            updated_row["contact_id"] = (contact_id or "").strip() or None
        rows[idx] = updated_row
        data["rows"] = rows
        data["updated"] = _today()
        _write_raw(path, data)
        return {"row": updated_row, "revision": revision(path), "table_id": str(data.get("id") or path.stem)}


def delete_row(ws: Workspace, table_id: str, row_id: str) -> dict[str, Any]:
    path = table_path(ws, table_id)
    with ws.transaction():
        if not path.is_file():
            raise Problem("数据表不存在", "NOT_FOUND", 404)
        data = _read_raw(path)
        rows = list(data.get("rows") or [])
        next_rows = [r for r in rows if r.get("id") != row_id]
        if len(next_rows) == len(rows):
            raise Problem("记录不存在", "NOT_FOUND", 404)
        data["rows"] = next_rows
        data["updated"] = _today()
        _write_raw(path, data)
        return {"ok": True, "id": row_id, "revision": revision(path)}


def query_rows(
    ws: Workspace,
    table_ref: str,
    *,
    actor: str = "agent",
    query: str = "",
    filters: dict[str, Any] | None = None,
    contact_id: str | None = None,
    enforce_scope: bool = True,
    limit: int = 20,
) -> dict[str, Any]:
    table = resolve_table(ws, table_ref, actor=actor)
    if table is None:
        raise Problem(f"数据表不存在或无权访问：{table_ref}", "NOT_FOUND", 404)
    fields = table["fields"]
    scope = str(table.get("scope") or "per_contact")
    by_label = {str(f.get("label") or ""): f["name"] for f in fields}
    needle = (query or "").strip().casefold()
    cid = (contact_id or "").strip()

    # 强制按联系人隔离：外部 AI 查询 per_contact 表时，绝不返回其他联系人的记录（无当前联系人时直接返回空）
    if actor != "human" and enforce_scope and scope == "per_contact" and not cid:
        return {
            "table_id": table["id"],
            "title": table["title"],
            "description": table["description"],
            "scope": scope,
            "fields": [
                {
                    "name": f["name"],
                    "label": f.get("label", f["name"]),
                    "type": f.get("type", "string"),
                    **({"options": f["options"]} if f.get("options") else {}),
                    "required": bool(f.get("required")),
                    "writable": ai_writable(f),
                }
                for f in fields
            ],
            "total": 0,
            "rows": [],
        }

    norm_filters: dict[str, Any] = {}
    if isinstance(filters, dict):
        for k, v in filters.items():
            key = k if any(f["name"] == k for f in fields) else by_label.get(str(k))
            if key and v not in (None, ""):
                norm_filters[key] = v

    matched = []
    for row in reversed(table["rows"]):
        if cid and (row.get("contact_id") or "") != cid:
            continue
        vals = row.get("values") or {}
        if norm_filters:
            ok = True
            for fk, fv in norm_filters.items():
                cur = vals.get(fk)
                if isinstance(cur, list):
                    if str(fv) not in [str(x) for x in cur]:
                        ok = False
                        break
                elif str(cur or "").strip().casefold() != str(fv).strip().casefold():
                    ok = False
                    break
            if not ok:
                continue
        if needle:
            hay = " ".join(
                " ".join(map(str, v)) if isinstance(v, list) else str(v)
                for v in vals.values()
                if v not in (None, "", [])
            ).casefold()
            if needle not in hay:
                continue
        matched.append(row)

    cap = max(1, min(100, int(limit or 20)))
    return {
        "table_id": table["id"],
        "title": table["title"],
        "description": table["description"],
        "scope": scope,
        "fields": [
            {
                "name": f["name"],
                "label": f.get("label", f["name"]),
                "type": f.get("type", "string"),
                **({"options": f["options"]} if f.get("options") else {}),
                "required": bool(f.get("required")),
                "writable": ai_writable(f) if actor != "human" else bool(f.get("editable", True)),
            }
            for f in fields
        ],
        "total": len(matched),
        "rows": matched[:cap],
    }


def upsert_row(
    ws: Workspace,
    table_ref: str,
    values: dict[str, Any],
    *,
    actor: str = "agent",
    row_id: str | None = None,
    match: dict[str, Any] | None = None,
    contact_id: str | None = None,
) -> dict[str, Any]:
    with ws.transaction():
        table = resolve_table(ws, table_ref, actor=actor)
        if table is None:
            raise Problem(f"数据表不存在或无权访问：{table_ref}", "NOT_FOUND", 404)
        tid = table["id"]
        scope = str(table.get("scope") or "per_contact")
        cid = (contact_id or "").strip() or None

        if actor != "human":
            if scope == "per_contact" and not cid:
                raise Problem("缺少当前联系人上下文，无法写入按联系人隔离的数据表", "FORBIDDEN", 403)
            if not any(ai_writable(f) for f in table["fields"]):
                raise Problem("该数据表当前为只读表，不允许 AI 写入", "FORBIDDEN", 403)

        if row_id and row_id.strip():
            res = update_row(
                ws,
                tid,
                row_id.strip(),
                values,
                actor=actor,
                owner_contact_id=cid,
            )
            return {"action": "updated", **res}

        search_cid = cid if (scope == "per_contact" or cid) else None
        target_row_id: str | None = None
        if match and isinstance(match, dict):
            hit = query_rows(ws, tid, actor=actor, filters=match, contact_id=search_cid, limit=1)
            if hit["rows"]:
                target_row_id = hit["rows"][0]["id"]
        elif scope == "per_contact" and cid:
            hit = query_rows(ws, tid, actor=actor, contact_id=cid, limit=1)
            if hit["rows"]:
                target_row_id = hit["rows"][0]["id"]

        if target_row_id:
            res = update_row(
                ws,
                tid,
                target_row_id,
                values,
                actor=actor,
                owner_contact_id=cid,
            )
            return {"action": "updated", **res}
        res = add_row(ws, tid, values, actor=actor, contact_id=cid if scope == "per_contact" else None)
        return {"action": "created", **res}
