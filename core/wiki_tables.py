"""知识库多维数据表（Wiki Tables / Bases）：跨行业通用结构化台账与多视图插件引擎。

设计原则：
- 存储于 workspace/wiki/_tables/<table_id>.json（保留目录，避免与文档路径冲突），
  不进入 search_wiki 全文检索；所有数据表均为工作区共享表，通过表级 agent_access 与字段级
  ai_access（默认 read，显式开启 write 才允许 AI 写）控制访问边界。
- 复用与客户档案一致的基础字段类型（string / number / int / date / bool / enum / list），
  并支持可选的展示格式插件（currency / percent / progress / rating / url / phone / email）与单位。
- 支持服务端持久化的多视图插件声明（table / board / gallery / calendar，含分组、日期列、卡片字段、
  密度、底栏统计汇总、筛选与排序），以及行级 Markdown 正文备注（body），供前端 Notion 级视图引擎与
  助理 Agent 组合编排。
- 写操作在 ws.transaction() 内原子落盘，带 (mtime_ns, size) 元数据缓存与确定性多设备逐行/逐字段/逐视图合并。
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
from .workspace_files import Problem, atomic, local_path, revision

TABLES_DIR_NAME = "_tables"
MAX_TABLES = 100
MAX_FIELDS = 50
MAX_ROWS = 5000
MAX_VIEWS = 24
MAX_ROW_BODY_BYTES = 32 * 1024
MAX_TOMBSTONES = 2000

_TABLE_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,47}$")
_FIELD_NAME_RE = re.compile(r"^[a-z][a-z0-9_]{0,39}$")
_VIEW_ID_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_-]{0,39}$")
_VALID_TYPES = ("string", "number", "int", "date", "bool", "enum", "list")
_VALID_FORMATS = ("plain", "currency", "percent", "progress", "rating", "url", "phone", "email")
_VALID_TONES = ("gray", "blue", "ok", "warn", "danger")
_VALID_AI_ACCESS = ("write", "read", "none")
_VALID_LAYOUTS = ("table", "board", "gallery", "calendar")
_VALID_DENSITIES = ("compact", "normal", "tall")
_VALID_AGGREGATIONS = ("count", "filled", "empty", "sum", "avg", "min", "max")
_VALID_OPS = (
    "contains", "not_contains", "eq", "neq", "gt", "gte", "lt", "lte",
    "before", "after", "any", "none", "empty", "not_empty", "yes", "no",
)

TABLE_PLUGINS_MANIFEST: dict[str, Any] = {
    "layouts": list(_VALID_LAYOUTS),
    "field_types": list(_VALID_TYPES),
    "field_formats": list(_VALID_FORMATS),
    "densities": list(_VALID_DENSITIES),
    "aggregations": list(_VALID_AGGREGATIONS),
}

# 元数据缓存：path -> (mtime_ns, size, raw_summary_dict)，避免每轮对话解析海量行
_META_CACHE: dict[Path, tuple[int, int, dict[str, Any]]] = {}


def tables_dir(ws: Workspace) -> Path:
    return ws.wiki_dir / TABLES_DIR_NAME


def invalidate_cache(path: Path | None = None) -> None:
    if path is None:
        _META_CACHE.clear()
    else:
        _META_CACHE.pop(path, None)


def _today() -> str:
    return date.today().isoformat()


def _now_ts(prev: float = 0.0) -> float:
    return round(max(time.time(), float(prev or 0.0) + 0.001), 3)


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


def _prune_tombstones(raw: dict[str, Any], limit: int = MAX_TOMBSTONES) -> dict[str, float]:
    out: dict[str, float] = {}
    for k, v in (raw or {}).items():
        ks = str(k or "").strip()
        if not ks:
            continue
        try:
            out[ks] = round(float(v), 3)
        except (TypeError, ValueError):
            continue
    if len(out) <= limit:
        return out
    kept = sorted(out.items(), key=lambda kv: kv[1], reverse=True)[:limit]
    return dict(kept)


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

    raw_fmt = str(raw.get("format") or "").strip().lower()
    if raw_fmt and raw_fmt != "plain":
        if raw_fmt not in _VALID_FORMATS:
            raise Problem(f"不支持的字段格式：{raw_fmt}")
        if raw_fmt in ("currency", "percent", "progress", "rating") and ftype not in ("number", "int"):
            raise Problem(f"格式「{raw_fmt}」仅适用于数字或整数字段")
        if raw_fmt in ("url", "phone", "email") and ftype != "string":
            raise Problem(f"格式「{raw_fmt}」仅适用于文本字段")
        spec["format"] = raw_fmt

    raw_unit = str(raw.get("unit") or "").strip()[:12]
    if raw_unit:
        spec["unit"] = raw_unit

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

    if "updated_at" in raw:
        try:
            spec["updated_at"] = round(float(raw["updated_at"]), 3)
        except (TypeError, ValueError):
            pass

    return spec


def _default_view(now_f: float = 0.0) -> dict[str, Any]:
    return {
        "id": "default",
        "name": "默认视图",
        "layout": "table",
        "conds": [],
        "match": "and",
        "sorts": [],
        "hidden": [],
        "order": [],
        "widths": {},
        "density": "normal",
        "aggregations": {},
        "updated_at": round(now_f, 3),
    }


def _resolve_field_key(raw_key: Any, fields: list[dict[str, Any]]) -> str | None:
    key = str(raw_key or "").strip()
    if not key:
        return None
    by_name = {str(f["name"]) for f in fields}
    if key in by_name:
        return key
    by_label = {str(f.get("label") or ""): str(f["name"]) for f in fields}
    return by_label.get(key)


def normalize_view(raw: dict[str, Any], fields: list[dict[str, Any]]) -> dict[str, Any]:
    """校验并规范化服务端存储的多视图插件配置（table / board / gallery / calendar）。"""
    if not isinstance(raw, dict):
        raise Problem("视图配置必须为对象")
    vid = str(raw.get("id") or "").strip()
    if vid:
        if not _VIEW_ID_RE.fullmatch(vid):
            raise Problem("视图编号仅支持字母、数字、下划线或连字符（最长 40 位）")
    else:
        vid = f"v_{uuid4().hex[:8]}"

    name = str(raw.get("name") or "未命名视图").strip()[:24] or "未命名视图"
    layout = str(raw.get("layout") or "table").strip().lower()
    if layout not in _VALID_LAYOUTS:
        raise Problem(f"不支持的视图布局：{layout}（支持 {', '.join(_VALID_LAYOUTS)}）")

    density = str(raw.get("density") or "normal").strip().lower()
    if density not in _VALID_DENSITIES:
        density = "normal"

    match_mode = str(raw.get("match") or "and").strip().lower()
    if match_mode not in ("and", "or"):
        match_mode = "and"

    conds: list[dict[str, Any]] = []
    for c in (raw.get("conds") or [])[:30]:
        if not isinstance(c, dict):
            continue
        ckey = _resolve_field_key(c.get("key"), fields)
        op = str(c.get("op") or "").strip()
        if not ckey or op not in _VALID_OPS:
            continue
        val = c.get("value", "")
        if isinstance(val, list):
            clean_val: Any = [str(x) for x in val[:50]]
        else:
            clean_val = "" if val is None else str(val)[:200]
        conds.append({
            "id": str(c.get("id") or uuid4().hex[:7])[:24],
            "key": ckey,
            "op": op,
            "value": clean_val,
        })

    sorts: list[dict[str, Any]] = []
    seen_sort: set[str] = set()
    for s in (raw.get("sorts") or [])[:10]:
        if not isinstance(s, dict):
            continue
        skey = _resolve_field_key(s.get("key"), fields)
        sdir = str(s.get("dir") or "asc").strip().lower()
        if skey and skey not in seen_sort and sdir in ("asc", "desc"):
            seen_sort.add(skey)
            sorts.append({"key": skey, "dir": sdir})

    hidden: list[str] = []
    for h in (raw.get("hidden") or []):
        hkey = _resolve_field_key(h, fields)
        if hkey and hkey not in hidden:
            hidden.append(hkey)

    order: list[str] = []
    for o in (raw.get("order") or []):
        okey = _resolve_field_key(o, fields)
        if okey and okey not in order:
            order.append(okey)

    widths: dict[str, int] = {}
    if isinstance(raw.get("widths"), dict):
        for wk, wv in raw["widths"].items():
            wkey = _resolve_field_key(wk, fields)
            if not wkey:
                continue
            try:
                widths[wkey] = max(64, min(480, int(wv)))
            except (TypeError, ValueError):
                pass

    aggregations: dict[str, str] = {}
    if isinstance(raw.get("aggregations"), dict):
        for ak, av in raw["aggregations"].items():
            akey = _resolve_field_key(ak, fields)
            aval = str(av or "").strip().lower()
            if akey and aval in _VALID_AGGREGATIONS:
                aggregations[akey] = aval

    group_by = _resolve_field_key(raw.get("group_by"), fields)
    date_field = _resolve_field_key(raw.get("date_field"), fields)
    card_fields: list[str] = []
    for cf in (raw.get("card_fields") or [])[:12]:
        cfkey = _resolve_field_key(cf, fields)
        if cfkey and cfkey not in card_fields:
            card_fields.append(cfkey)

    out: dict[str, Any] = {
        "id": vid,
        "name": name,
        "layout": layout,
        "conds": conds,
        "match": match_mode,
        "sorts": sorts,
        "hidden": hidden,
        "order": order,
        "widths": widths,
        "density": density,
        "aggregations": aggregations,
    }
    if group_by:
        out["group_by"] = group_by
    if date_field:
        out["date_field"] = date_field
    if card_fields:
        out["card_fields"] = card_fields
    if "updated_at" in raw:
        try:
            out["updated_at"] = round(float(raw["updated_at"]), 3)
        except (TypeError, ValueError):
            pass
    return out


def _public_field(f: dict[str, Any]) -> dict[str, Any]:
    return {k: v for k, v in f.items() if k != "updated_at"}


def _public_view(v: dict[str, Any]) -> dict[str, Any]:
    return {k: val for k, val in v.items() if k != "updated_at"}


def _public_row(r: dict[str, Any], *, allowed_keys: set[str] | None = None, include_body: bool = True) -> dict[str, Any]:
    vals = r.get("values") or {}
    if allowed_keys is not None:
        vals = {k: v for k, v in vals.items() if k in allowed_keys}
    out: dict[str, Any] = {
        "id": r["id"],
        "values": vals,
    }
    if r.get("contact_id"):
        out["contact_id"] = r["contact_id"]
    if include_body and r.get("body"):
        out["body"] = str(r["body"])
    if r.get("created_at") is not None:
        out["created_at"] = r["created_at"]
    if r.get("updated_at") is not None:
        out["updated_at"] = r["updated_at"]
    return out


def _read_raw(path: Path) -> dict[str, Any]:
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise Problem("数据表文件损坏", "INTERNAL_ERROR", 500)
    data.setdefault("fields", [])
    data.setdefault("rows", [])
    data.setdefault("description", "")
    data.setdefault("category", "")
    data.setdefault("agent_access", True)
    data.setdefault("deleted_row_ids", {})
    data.setdefault("deleted_field_names", {})
    data.setdefault("deleted_view_ids", {})
    if not isinstance(data.get("views"), list) or not data["views"]:
        data["views"] = [_default_view(float(data.get("meta_updated_at") or 0.0))]
    data.pop("scope", None)
    return data


def _write_raw(path: Path, data: dict[str, Any]) -> None:
    data.pop("scope", None)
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
        "agent_access": data.get("agent_access") is not False,
        "row_count": len(data.get("rows") or []),
        "updated": str(data.get("updated") or ""),
        "revision": rev,
        "fields": [_public_field(f) for f in (data.get("fields") or [])],
        "views": [_public_view(v) for v in (data.get("views") or [])],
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
        "agent_access": meta["agent_access"],
        "row_count": meta["row_count"],
        "field_count": len(visible_fields),
        "view_count": len(meta.get("views") or []),
        "updated": meta["updated"],
        "revision": meta["revision"],
    }
    if actor != "human":
        out["fields"] = [
            {
                "name": f["name"],
                "label": f.get("label", f["name"]),
                "type": f.get("type", "string"),
                **({"format": f["format"]} if f.get("format") else {}),
                "writable": ai_writable(f),
            }
            for f in visible_fields
        ]
        out["views"] = [
            {"id": v["id"], "name": v["name"], "layout": v.get("layout", "table")}
            for v in (meta.get("views") or [])
        ]
    return out


def _table_payload(path: Path, data: dict[str, Any], *, actor: str = "human") -> dict[str, Any]:
    raw_fields = [_public_field(f) for f in (data.get("fields") or [])]
    raw_rows = list(data.get("rows") or [])
    raw_views = [_public_view(v) for v in (data.get("views") or [])]
    if actor != "human":
        fields = [f for f in raw_fields if not f.get("hidden") and ai_readable(f)]
        allowed = {f["name"] for f in fields}
        rows = [_public_row(r, allowed_keys=allowed, include_body=True) for r in raw_rows]
    else:
        fields = raw_fields
        rows = [_public_row(r, include_body=True) for r in raw_rows]
    return {
        "id": str(data.get("id") or path.stem),
        "title": str(data.get("title") or path.stem),
        "description": str(data.get("description") or ""),
        "category": str(data.get("category") or ""),
        "agent_access": data.get("agent_access") is not False,
        "updated": str(data.get("updated") or ""),
        "revision": revision(path),
        "fields": fields,
        "views": raw_views or [_public_view(_default_view())],
        "rows": rows,
    }


def iter_table_paths(ws: Workspace) -> list[Path]:
    root = tables_dir(ws)
    if not root.is_dir() or root.is_symlink():
        return []
    return [p for p in sorted(root.glob("*.json")) if not p.is_symlink() and p.is_file()]


def private_table_ids(ws: Workspace) -> list[str]:
    out: list[str] = []
    with ws.transaction():
        for path in iter_table_paths(ws):
            meta = _cached_meta(path)
            if meta and not meta["agent_access"]:
                out.append(meta["id"])
    return sorted(out)


def private_field_keys(ws: Workspace) -> list[str]:
    """返回所有隐藏或 ai_access=none 的「表ID.字段名」列表，供助理历史权限收紧核对。"""
    out: list[str] = []
    with ws.transaction():
        for path in iter_table_paths(ws):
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
            for path in iter_table_paths(ws):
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
            if isinstance(res.get("tables"), list):
                for item in res["tables"]:
                    if isinstance(item, dict) and str(item.get("id") or "") in priv_tables:
                        return True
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
                    return True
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
        for path in iter_table_paths(ws):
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
        for path in iter_table_paths(ws):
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
    for path in iter_table_paths(ws):
        meta = _cached_meta(path)
        if meta and meta["id"] != exclude_id and meta["title"].strip().casefold() == needle:
            raise Problem(f"已存在同名数据表：{title.strip()}", "CONFLICT", 409)


def create_table(
    ws: Workspace,
    *,
    title: str,
    description: str = "",
    category: str = "",
    agent_access: bool = True,
    fields: list[dict[str, Any]] | None = None,
    views: list[dict[str, Any]] | None = None,
    table_id: str | None = None,
) -> dict[str, Any]:
    clean_title = (title or "").strip()
    if not clean_title or len(clean_title) > 60:
        raise Problem("数据表名称不能为空且不超过 60 字")
    clean_desc = (description or "").strip()[:300]
    clean_cat = (category or "").strip()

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
                "ai_access": "read",
                "in_table": True,
            }]
        if len(raw_fields) > MAX_FIELDS:
            raise Problem(f"单表字段数不能超过 {MAX_FIELDS} 个")
        now_f = _now_ts()
        norm_fields: list[dict[str, Any]] = []
        seen_names: set[str] = set()
        seen_labels: set[str] = set()
        for raw in raw_fields:
            spec = normalize_field(
                raw,
                existing_names=seen_names,
                existing_labels=seen_labels,
                default_ai_access="read",
            )
            spec["updated_at"] = now_f
            seen_names.add(spec["name"])
            seen_labels.add(spec["label"])
            norm_fields.append(spec)

        norm_views: list[dict[str, Any]] = []
        seen_vids: set[str] = set()
        for raw_v in (views or [])[:MAX_VIEWS]:
            v = normalize_view(raw_v, norm_fields)
            if v["id"] in seen_vids:
                v["id"] = f"v_{uuid4().hex[:8]}"
            seen_vids.add(v["id"])
            v["updated_at"] = now_f
            norm_views.append(v)
        if not norm_views:
            norm_views = [_default_view(now_f)]

        today = _today()
        data = {
            "id": tid,
            "title": clean_title,
            "description": clean_desc,
            "category": clean_cat,
            "agent_access": bool(agent_access),
            "created_at": today,
            "updated": today,
            "meta_updated_at": now_f,
            "fields": norm_fields,
            "deleted_field_names": {},
            "views": norm_views,
            "deleted_view_ids": {},
            "rows": [],
            "deleted_row_ids": {},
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
        if agent_access is not None:
            data["agent_access"] = bool(agent_access)
        data["updated"] = _today()
        data["meta_updated_at"] = _now_ts(float(data.get("meta_updated_at") or 0.0))
        _write_raw(path, data)
        return _table_payload(path, data, actor="human")


def migrate_table_categories(ws: Workspace, moves: dict[str, str]) -> list[dict[str, Any]]:
    """在删除知识库分类时同步迁移挂在被删分类下的数据表，返回发生变更的表摘要列表。"""
    if not moves:
        return []
    changed: list[dict[str, Any]] = []
    with ws.transaction():
        for path in iter_table_paths(ws):
            data = _read_raw(path)
            cur = str(data.get("category") or "")
            if cur in moves:
                data["category"] = moves[cur]
                data["updated"] = _today()
                data["meta_updated_at"] = _now_ts(float(data.get("meta_updated_at") or 0.0))
                _write_raw(path, data)
                changed.append({
                    "id": str(data.get("id") or path.stem),
                    "title": str(data.get("title") or path.stem),
                    "agent_access": data.get("agent_access") is not False,
                })
    return changed


def delete_table(ws: Workspace, table_id: str, *, revision_str: str) -> dict[str, Any]:
    path = table_path(ws, table_id)
    with ws.transaction():
        if not path.is_file():
            raise Problem("数据表不存在", "NOT_FOUND", 404)
        _check_rev(revision_str, path)
        data = _read_raw(path)
        title = str(data.get("title") or path.stem)
        is_private = data.get("agent_access") is False
        rel = f"{TABLES_DIR_NAME}/{path.name}"
        trash = local_path(ws.root, Path(".trash") / uuid4().hex / rel)
        trash.parent.mkdir(parents=True, exist_ok=True)
        path.replace(trash)
        _META_CACHE.pop(path, None)
        return {"ok": True, "id": table_id, "title": title, "is_private": is_private}


def upsert_view(
    ws: Workspace,
    table_id: str,
    raw_view: dict[str, Any],
    *,
    view_id: str | None = None,
    revision_str: str | None = None,
) -> dict[str, Any]:
    """创建或更新数据表的声明式多视图插件配置（同步落盘，供前后端及助理共享）。"""
    path = table_path(ws, table_id)
    with ws.transaction():
        if not path.is_file():
            raise Problem("数据表不存在", "NOT_FOUND", 404)
        _check_rev(revision_str, path)
        data = _read_raw(path)
        fields = list(data.get("fields") or [])
        views = list(data.get("views") or [])
        target_id = (view_id or str(raw_view.get("id") or "")).strip()
        existing_idx = next((i for i, v in enumerate(views) if v.get("id") == target_id), None) if target_id else None
        if existing_idx is None and len(views) >= MAX_VIEWS:
            raise Problem(f"单表视图数已达上限（{MAX_VIEWS} 个）")
        merged_raw = {**(views[existing_idx] if existing_idx is not None else {}), **raw_view}
        if target_id:
            merged_raw["id"] = target_id
        norm = normalize_view(merged_raw, fields)
        del_views = _prune_tombstones(data.get("deleted_view_ids") or {}, limit=500)
        prev_ts = max(
            float((views[existing_idx] if existing_idx is not None else {}).get("updated_at") or 0.0),
            float(del_views.pop(norm["id"], 0.0)),
        )
        norm["updated_at"] = _now_ts(prev_ts)
        if existing_idx is not None:
            views[existing_idx] = norm
        else:
            views.append(norm)
        data["views"] = views
        data["deleted_view_ids"] = del_views
        data["updated"] = _today()
        _write_raw(path, data)
        return {**_table_payload(path, data, actor="human"), "view": _public_view(norm)}


def delete_view(
    ws: Workspace,
    table_id: str,
    view_id: str,
    *,
    revision_str: str | None = None,
) -> dict[str, Any]:
    path = table_path(ws, table_id)
    with ws.transaction():
        if not path.is_file():
            raise Problem("数据表不存在", "NOT_FOUND", 404)
        _check_rev(revision_str, path)
        data = _read_raw(path)
        views = list(data.get("views") or [])
        if len(views) <= 1:
            raise Problem("数据表至少需要保留一个视图")
        target = next((v for v in views if v.get("id") == view_id), None)
        if target is None:
            raise Problem("视图不存在", "NOT_FOUND", 404)
        del_views = _prune_tombstones(data.get("deleted_view_ids") or {}, limit=500)
        del_views[view_id] = _now_ts(float(target.get("updated_at") or 0.0))
        data["views"] = [v for v in views if v.get("id") != view_id]
        data["deleted_view_ids"] = del_views
        data["updated"] = _today()
        _write_raw(path, data)
        return _table_payload(path, data, actor="human")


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
        del_fields = _prune_tombstones(data.get("deleted_field_names") or {}, limit=500)
        prev_del = float(del_fields.pop(spec["name"], 0.0))
        spec["updated_at"] = _now_ts(prev_del)
        fields.append(spec)
        data["fields"] = fields
        data["deleted_field_names"] = del_fields
        data["updated"] = _today()
        _write_raw(path, data)
        return {**_table_payload(path, data, actor="human"), "created": _public_field(spec)}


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
            if "format" not in changes:
                merged.pop("format", None)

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
        now_f = _now_ts(float(old.get("updated_at") or 0.0))
        spec["updated_at"] = now_f

        if rep and old.get("type") in ("enum", "list"):
            for row in rows:
                vals = row.get("values") or {}
                if field_name not in vals:
                    continue
                cur = vals[field_name]
                changed_row = False
                if old.get("type") == "enum" and isinstance(cur, str) and cur in rep:
                    nxt = rep[cur]
                    if nxt in (None, ""):
                        vals.pop(field_name, None)
                    else:
                        vals[field_name] = nxt
                    changed_row = True
                elif old.get("type") == "list" and isinstance(cur, list):
                    nxt_list = []
                    for item in cur:
                        mapped = rep.get(item, item) if isinstance(item, str) else item
                        if mapped not in (None, "") and mapped not in nxt_list:
                            nxt_list.append(mapped)
                    if nxt_list != cur:
                        vals[field_name] = nxt_list
                        changed_row = True
                if changed_row:
                    fts = dict(row.get("field_ts") or {})
                    r_now = _now_ts(max(float(fts.get(field_name) or 0.0), float(row.get("updated_ts") or row.get("updated_at") or 0.0)))
                    fts[field_name] = r_now
                    row["field_ts"] = fts
                    row["updated_at"] = int(r_now)
                    row["updated_ts"] = r_now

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
        target = next((f for f in fields if f["name"] == field_name), None)
        if target is None:
            raise Problem("字段不存在", "NOT_FOUND", 404)
        next_fields = [f for f in fields if f["name"] != field_name]
        for row in data.get("rows") or []:
            (row.get("values") or {}).pop(field_name, None)
            if isinstance(row.get("field_ts"), dict):
                row["field_ts"].pop(field_name, None)
        # 同步清理各视图里对已删字段的引用
        for v in data.get("views") or []:
            if not isinstance(v, dict):
                continue
            v["hidden"] = [k for k in (v.get("hidden") or []) if k != field_name]
            v["order"] = [k for k in (v.get("order") or []) if k != field_name]
            v["sorts"] = [s for s in (v.get("sorts") or []) if s.get("key") != field_name]
            v["conds"] = [c for c in (v.get("conds") or []) if c.get("key") != field_name]
            if isinstance(v.get("widths"), dict):
                v["widths"].pop(field_name, None)
            if isinstance(v.get("aggregations"), dict):
                v["aggregations"].pop(field_name, None)
            if v.get("group_by") == field_name:
                v.pop("group_by", None)
            if v.get("date_field") == field_name:
                v.pop("date_field", None)
            if isinstance(v.get("card_fields"), list):
                v["card_fields"] = [k for k in v["card_fields"] if k != field_name]
        del_fields = _prune_tombstones(data.get("deleted_field_names") or {}, limit=500)
        del_fields[field_name] = _now_ts(float(target.get("updated_at") or 0.0))
        data["fields"] = next_fields
        data["deleted_field_names"] = del_fields
        data["updated"] = _today()
        _write_raw(path, data)
        return _table_payload(path, data, actor="human")


def _validate_row_body(body: str | None) -> str:
    text = "" if body is None else str(body)
    if len(text.encode("utf-8")) > MAX_ROW_BODY_BYTES:
        raise Problem("记录正文备注超过 32 KiB 限制")
    return text


def _validate_row_values(
    fields: list[dict[str, Any]],
    values: dict[str, Any],
    *,
    actor: str,
    existing: dict[str, Any] | None = None,
    enforce_required: bool = True,
) -> tuple[dict[str, Any], list[str]]:
    if not isinstance(values, dict):
        raise Problem("行数据 values 必须为对象")
    by_name = {f["name"]: f for f in fields if not f.get("hidden")}
    by_label = {str(f.get("label") or ""): f["name"] for f in fields if not f.get("hidden")}
    out = dict(existing or {})
    touched: list[str] = []
    if existing is None:
        for f in fields:
            if not f.get("hidden") and "default" in f and f["default"] not in (None, ""):
                out.setdefault(f["name"], f["default"])
                touched.append(f["name"])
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
        if key not in touched:
            touched.append(key)
    if enforce_required:
        for f in fields:
            if not f.get("hidden") and f.get("required"):
                if actor != "human" and not ai_writable(f):
                    continue
                if out.get(f["name"]) in (None, "", []):
                    raise Problem(f"{f.get('label', f['name'])}（{f['name']}）为必填字段")
    return out, touched


def add_row(
    ws: Workspace,
    table_id: str,
    values: dict[str, Any],
    *,
    actor: str = "human",
    contact_id: str | None = None,
    body: str | None = None,
) -> dict[str, Any]:
    path = table_path(ws, table_id)
    with ws.transaction():
        if not path.is_file():
            raise Problem("数据表不存在", "NOT_FOUND", 404)
        data = _read_raw(path)
        if actor != "human" and data.get("agent_access") is False:
            raise Problem("无权访问该数据表", "FORBIDDEN", 403)
        if actor != "human":
            if not any(not f.get("hidden") and ai_writable(f) for f in (data.get("fields") or [])):
                raise Problem("该数据表当前为只读表，不允许 AI 写入", "FORBIDDEN", 403)
        rows = list(data.get("rows") or [])
        if len(rows) >= MAX_ROWS:
            raise Problem(f"该数据表记录数已达上限（{MAX_ROWS} 条），已满请勿重试写入，需提醒管理员清理或分表")
        clean_vals, touched = _validate_row_values(
            data.get("fields") or [], values, actor=actor, existing=None, enforce_required=True,
        )
        clean_body = _validate_row_body(body)
        now_f = _now_ts()
        now_ts = int(now_f)
        fts = {k: now_f for k in touched}
        if clean_body:
            fts["__body__"] = now_f
        row: dict[str, Any] = {
            "id": f"row-{uuid4().hex[:10]}",
            "contact_id": (contact_id or "").strip() or None,
            "values": clean_vals,
            "created_at": now_ts,
            "updated_at": now_ts,
            "updated_ts": now_f,
            "field_ts": fts,
        }
        if clean_body:
            row["body"] = clean_body
        rows.append(row)
        data["rows"] = rows
        data["updated"] = _today()
        _write_raw(path, data)
        return {
            "row": _public_row(row),
            "revision": revision(path),
            "table_id": str(data.get("id") or path.stem),
            "title": str(data.get("title") or path.stem),
            "is_private": data.get("agent_access") is False,
        }


def update_row(
    ws: Workspace,
    table_id: str,
    row_id: str,
    values: dict[str, Any],
    *,
    actor: str = "human",
    contact_id: str | None = None,
    update_contact_id: bool = False,
    body: str | None = None,
    update_body: bool = False,
    expected: dict[str, Any] | None = None,
) -> dict[str, Any]:
    path = table_path(ws, table_id)
    with ws.transaction():
        if not path.is_file():
            raise Problem("数据表不存在", "NOT_FOUND", 404)
        data = _read_raw(path)
        if actor != "human" and data.get("agent_access") is False:
            raise Problem("无权访问该数据表", "FORBIDDEN", 403)
        if actor != "human":
            if not any(not f.get("hidden") and ai_writable(f) for f in (data.get("fields") or [])):
                raise Problem("该数据表当前为只读表，不允许 AI 修改", "FORBIDDEN", 403)
        rows = list(data.get("rows") or [])
        idx = next((i for i, r in enumerate(rows) if r.get("id") == row_id), None)
        if idx is None:
            raise Problem("记录不存在", "NOT_FOUND", 404)
        cur = rows[idx]
        if expected:
            cur_vals = cur.get("values") or {}
            if any(not _same_value(cur_vals.get(k), v) for k, v in expected.items()):
                raise Problem(
                    "这项内容刚被别人修改过",
                    "ROW_CONFLICT",
                    409,
                    row=_public_row(cur),
                    revision=revision(path),
                )
        next_vals, touched = _validate_row_values(
            data.get("fields") or [],
            values,
            actor=actor,
            existing=cur.get("values") or {},
            enforce_required=False,
        )
        prev_fts = dict(cur.get("field_ts") or {})
        prev_max = max(
            [float(cur.get("updated_ts") or cur.get("updated_at") or 0.0), *(float(t) for t in prev_fts.values())]
        )
        now_f = _now_ts(prev_max)
        for k in touched:
            prev_fts[k] = now_f
        updated_row = {
            **cur,
            "values": next_vals,
            "updated_at": int(now_f),
            "updated_ts": now_f,
            "field_ts": prev_fts,
        }
        if update_body:
            clean_body = _validate_row_body(body)
            if clean_body:
                updated_row["body"] = clean_body
            else:
                updated_row.pop("body", None)
            prev_fts["__body__"] = now_f
        if update_contact_id and actor == "human":
            updated_row["contact_id"] = (contact_id or "").strip() or None
        rows[idx] = updated_row
        data["rows"] = rows
        data["updated"] = _today()
        _write_raw(path, data)
        return {
            "row": _public_row(updated_row),
            "revision": revision(path),
            "table_id": str(data.get("id") or path.stem),
            "title": str(data.get("title") or path.stem),
            "is_private": data.get("agent_access") is False,
        }


def delete_row(ws: Workspace, table_id: str, row_id: str) -> dict[str, Any]:
    path = table_path(ws, table_id)
    with ws.transaction():
        if not path.is_file():
            raise Problem("数据表不存在", "NOT_FOUND", 404)
        data = _read_raw(path)
        rows = list(data.get("rows") or [])
        target = next((r for r in rows if r.get("id") == row_id), None)
        if target is None:
            raise Problem("记录不存在", "NOT_FOUND", 404)
        next_rows = [r for r in rows if r.get("id") != row_id]
        row_max = max(
            [
                float(target.get("updated_ts") or target.get("updated_at") or 0.0),
                *(float(t) for t in (target.get("field_ts") or {}).values()),
            ]
        )
        del_rows = _prune_tombstones(data.get("deleted_row_ids") or {})
        del_rows[row_id] = _now_ts(max(row_max, float(del_rows.get(row_id) or 0.0)))
        data["rows"] = next_rows
        data["deleted_row_ids"] = _prune_tombstones(del_rows)
        data["updated"] = _today()
        _write_raw(path, data)
        return {
            "ok": True,
            "id": row_id,
            "revision": revision(path),
            "title": str(data.get("title") or path.stem),
            "is_private": data.get("agent_access") is False,
        }


def query_rows(
    ws: Workspace,
    table_ref: str,
    *,
    actor: str = "agent",
    query: str = "",
    filters: dict[str, Any] | None = None,
    contact_id: str | None = None,
    limit: int = 20,
) -> dict[str, Any]:
    table = resolve_table(ws, table_ref, actor=actor)
    if table is None:
        raise Problem(f"数据表不存在或无权访问：{table_ref}", "NOT_FOUND", 404)
    fields = table["fields"]
    by_label = {str(f.get("label") or ""): f["name"] for f in fields}
    needle = (query or "").strip().casefold()
    cid = (contact_id or "").strip()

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
                [
                    *(
                        " ".join(map(str, v)) if isinstance(v, list) else str(v)
                        for v in vals.values()
                        if v not in (None, "", [])
                    ),
                    str(row.get("body") or ""),
                ]
            ).casefold()
            if needle not in hay:
                continue
        matched.append(row)

    cap = max(1, min(100, int(limit or 20)))
    return {
        "table_id": table["id"],
        "title": table["title"],
        "description": table["description"],
        "fields": [
            {
                "name": f["name"],
                "label": f.get("label", f["name"]),
                "type": f.get("type", "string"),
                **({"format": f["format"]} if f.get("format") else {}),
                **({"options": f["options"]} if f.get("options") else {}),
                "required": bool(f.get("required")),
                "writable": ai_writable(f) if actor != "human" else bool(f.get("editable", True)),
            }
            for f in fields
        ],
        "views": [{"id": v["id"], "name": v["name"], "layout": v.get("layout", "table")} for v in table.get("views") or []],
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
    body: str | None = None,
) -> dict[str, Any]:
    with ws.transaction():
        table = resolve_table(ws, table_ref, actor=actor)
        if table is None:
            raise Problem(f"数据表不存在或无权访问：{table_ref}", "NOT_FOUND", 404)
        tid = table["id"]
        cid = (contact_id or "").strip() or None

        if actor != "human":
            if not any(ai_writable(f) for f in table["fields"]):
                raise Problem("该数据表当前为只读表，不允许 AI 写入", "FORBIDDEN", 403)

        if row_id and row_id.strip():
            res = update_row(
                ws, tid, row_id.strip(), values, actor=actor, body=body, update_body=(body is not None),
            )
            return {"action": "updated", **res}

        target_row_id: str | None = None
        if match and isinstance(match, dict):
            hit = query_rows(ws, tid, actor=actor, filters=match, limit=1)
            if hit["rows"]:
                target_row_id = hit["rows"][0]["id"]

        if target_row_id:
            res = update_row(
                ws, tid, target_row_id, values, actor=actor, body=body, update_body=(body is not None),
            )
            return {"action": "updated", **res}
        res = add_row(ws, tid, values, actor=actor, contact_id=cid, body=body)
        return {"action": "created", **res}


# ==================== 多设备去中心化同步校验与逐行/逐字段/逐视图合并 ====================


def parse_sync_table(raw_text: str, *, expected_id: str) -> dict[str, Any]:
    """严格校验远端同步过来的数据表 JSON，阻止非法结构落盘。"""
    parsed = json.loads(raw_text)
    if not isinstance(parsed, dict):
        raise ValueError("table payload must be an object")
    title = str(parsed.get("title") or expected_id).strip()[:60]
    if not title:
        raise ValueError("table title required")
    raw_fields = parsed.get("fields")
    if not isinstance(raw_fields, list) or not raw_fields or len(raw_fields) > MAX_FIELDS:
        raise ValueError("invalid fields list")

    norm_fields: list[dict[str, Any]] = []
    seen_names: set[str] = set()
    seen_labels: set[str] = set()
    for raw_f in raw_fields:
        spec = normalize_field(raw_f, existing_names=seen_names, existing_labels=seen_labels, default_ai_access="read")
        seen_names.add(spec["name"])
        seen_labels.add(spec["label"])
        norm_fields.append(spec)

    try:
        meta_ts = round(float(parsed.get("meta_updated_at") or 0.0), 3)
    except (TypeError, ValueError):
        meta_ts = 0.0

    norm_views: list[dict[str, Any]] = []
    seen_vids: set[str] = set()
    raw_views = parsed.get("views")
    if isinstance(raw_views, list):
        for raw_v in raw_views[:MAX_VIEWS]:
            try:
                v = normalize_view(raw_v, norm_fields)
            except Problem:
                continue
            if v["id"] in seen_vids:
                continue
            seen_vids.add(v["id"])
            norm_views.append(v)
    if not norm_views:
        norm_views = [_default_view(meta_ts)]

    raw_rows = parsed.get("rows")
    if raw_rows is None:
        raw_rows = []
    if not isinstance(raw_rows, list) or len(raw_rows) > MAX_ROWS:
        raise ValueError("invalid rows list")

    clean_rows: list[dict[str, Any]] = []
    seen_row_ids: set[str] = set()
    for raw_r in raw_rows:
        if not isinstance(raw_r, dict):
            raise ValueError("row must be an object")
        rid = str(raw_r.get("id") or "").strip()
        vals = raw_r.get("values")
        if not rid or len(rid) > 80 or rid in seen_row_ids or not isinstance(vals, dict):
            raise ValueError("invalid row entry")
        seen_row_ids.add(rid)
        created_at = int(float(raw_r.get("created_at") or 0))
        updated_at = int(float(raw_r.get("updated_at") or created_at))
        updated_ts = round(float(raw_r.get("updated_ts") or updated_at), 3)
        raw_fts = raw_r.get("field_ts")
        fts: dict[str, float] = {}
        if isinstance(raw_fts, dict):
            for k, v in raw_fts.items():
                ks = str(k)
                if ks in seen_names or ks == "__body__":
                    try:
                        fts[ks] = round(float(v), 3)
                    except (TypeError, ValueError):
                        pass
        clean_row: dict[str, Any] = {
            "id": rid,
            "contact_id": str(raw_r["contact_id"]).strip() if raw_r.get("contact_id") else None,
            "values": {str(k): _jsonable(v) for k, v in vals.items() if str(k) in seen_names and v not in (None, "", [])},
            "created_at": created_at,
            "updated_at": updated_at,
            "updated_ts": updated_ts,
            "field_ts": fts,
        }
        if raw_r.get("body"):
            clean_row["body"] = _validate_row_body(str(raw_r["body"]))
        clean_rows.append(clean_row)

    return {
        "id": expected_id,
        "title": title,
        "description": str(parsed.get("description") or "").strip()[:300],
        "category": str(parsed.get("category") or "").strip(),
        "agent_access": parsed.get("agent_access") is not False,
        "created_at": str(parsed.get("created_at") or _today()),
        "updated": str(parsed.get("updated") or _today()),
        "meta_updated_at": meta_ts,
        "fields": norm_fields,
        "deleted_field_names": _prune_tombstones(parsed.get("deleted_field_names") or {}, limit=500),
        "views": norm_views,
        "deleted_view_ids": _prune_tombstones(parsed.get("deleted_view_ids") or {}, limit=500),
        "rows": clean_rows,
        "deleted_row_ids": _prune_tombstones(parsed.get("deleted_row_ids") or {}),
    }


def _canon(value: Any) -> str:
    return json.dumps(_jsonable(value), sort_keys=True, ensure_ascii=False)


def _row_latest_ts(row: dict[str, Any]) -> float:
    fts = row.get("field_ts") or {}
    return max([float(row.get("updated_ts") or row.get("updated_at") or 0.0), *(float(v) for v in fts.values())])


def _merge_row(local_row: dict[str, Any], remote_row: dict[str, Any], valid_fields: set[str]) -> dict[str, Any]:
    l_vals = local_row.get("values") or {}
    r_vals = remote_row.get("values") or {}
    l_fts = local_row.get("field_ts") or {}
    r_fts = remote_row.get("field_ts") or {}
    l_def = float(local_row.get("updated_ts") or local_row.get("updated_at") or 0.0)
    r_def = float(remote_row.get("updated_ts") or remote_row.get("updated_at") or 0.0)

    all_keys = (set(l_vals.keys()) | set(r_vals.keys()) | set(l_fts.keys()) | set(r_fts.keys())) & valid_fields
    merged_vals: dict[str, Any] = {}
    merged_fts: dict[str, float] = {}
    for k in sorted(all_keys):
        l_has = k in l_vals
        r_has = k in r_vals
        l_ts = float(l_fts.get(k, l_def if l_has else 0.0))
        r_ts = float(r_fts.get(k, r_def if r_has else 0.0))
        if r_ts > l_ts:
            pick_remote = True
        elif l_ts > r_ts:
            pick_remote = False
        else:
            pick_remote = _canon(r_vals.get(k) if r_has else None) > _canon(l_vals.get(k) if l_has else None)
        win_has = r_has if pick_remote else l_has
        win_val = r_vals.get(k) if pick_remote else l_vals.get(k)
        win_ts = max(l_ts, r_ts)
        if win_has and win_val not in (None, "", []):
            merged_vals[k] = win_val
        if win_ts > 0:
            merged_fts[k] = round(win_ts, 3)

    # 合并行级 Markdown 备注正文（__body__）
    l_body = str(local_row.get("body") or "")
    r_body = str(remote_row.get("body") or "")
    l_bts = float(l_fts.get("__body__", l_def if l_body else 0.0))
    r_bts = float(r_fts.get("__body__", r_def if r_body else 0.0))
    if r_bts > l_bts:
        merged_body = r_body
    elif l_bts > r_bts:
        merged_body = l_body
    else:
        merged_body = r_body if r_body > l_body else l_body
    if max(l_bts, r_bts) > 0:
        merged_fts["__body__"] = round(max(l_bts, r_bts), 3)

    l_c = int(local_row.get("created_at") or 0)
    r_c = int(remote_row.get("created_at") or 0)
    created_at = min(c for c in (l_c, r_c) if c > 0) if (l_c > 0 or r_c > 0) else 0
    updated_ts = round(max([l_def, r_def, *merged_fts.values()]), 3)
    contact_id = remote_row.get("contact_id") if r_def > l_def else (local_row.get("contact_id") or remote_row.get("contact_id"))
    out: dict[str, Any] = {
        "id": local_row["id"],
        "contact_id": contact_id or None,
        "values": merged_vals,
        "created_at": created_at,
        "updated_at": int(updated_ts),
        "updated_ts": updated_ts,
        "field_ts": merged_fts,
    }
    if merged_body:
        out["body"] = merged_body
    return out


def merge_table_data(
    local_data: dict[str, Any],
    remote_data: dict[str, Any],
    *,
    local_ts: float = 0.0,
    remote_ts: float = 0.0,
) -> dict[str, Any]:
    """确定性、可交换的逐行/逐字段/逐视图合并算法（LWW + 软删除墓碑），确保多设备最终一致且不丢行。"""
    l_meta_ts = float(local_data.get("meta_updated_at") or local_ts or 0.0)
    r_meta_ts = float(remote_data.get("meta_updated_at") or remote_ts or 0.0)
    if r_meta_ts > l_meta_ts:
        meta_src = remote_data
    elif l_meta_ts > r_meta_ts:
        meta_src = local_data
    else:
        l_tuple = (local_data.get("title", ""), local_data.get("description", ""), local_data.get("category", ""), bool(local_data.get("agent_access", True)))
        r_tuple = (remote_data.get("title", ""), remote_data.get("description", ""), remote_data.get("category", ""), bool(remote_data.get("agent_access", True)))
        meta_src = remote_data if _canon(r_tuple) > _canon(l_tuple) else local_data

    # 1) 合并字段墓碑与字段定义
    del_fields: dict[str, float] = {}
    for src in (local_data.get("deleted_field_names") or {}, remote_data.get("deleted_field_names") or {}):
        for k, v in src.items():
            try:
                ts_v = round(float(v), 3)
            except (TypeError, ValueError):
                continue
            if ts_v > del_fields.get(str(k), 0.0):
                del_fields[str(k)] = ts_v
    del_fields = _prune_tombstones(del_fields, limit=500)

    l_fmap = {str(f["name"]): dict(f) for f in (local_data.get("fields") or []) if isinstance(f, dict) and f.get("name")}
    r_fmap = {str(f["name"]): dict(f) for f in (remote_data.get("fields") or []) if isinstance(f, dict) and f.get("name")}
    field_order: list[str] = []
    for f in (local_data.get("fields") or []):
        if isinstance(f, dict) and f.get("name") and f["name"] not in field_order:
            field_order.append(f["name"])
    for f in (remote_data.get("fields") or []):
        if isinstance(f, dict) and f.get("name") and f["name"] not in field_order:
            field_order.append(f["name"])

    merged_fields: list[dict[str, Any]] = []
    for fname in field_order:
        lf = l_fmap.get(fname)
        rf = r_fmap.get(fname)
        if lf is not None and rf is not None:
            l_fts = float(lf.get("updated_at") or l_meta_ts)
            r_fts = float(rf.get("updated_at") or r_meta_ts)
            if r_fts > l_fts:
                chosen = dict(rf)
            elif l_fts > r_fts:
                chosen = dict(lf)
            else:
                chosen = dict(rf) if _canon(_public_field(rf)) > _canon(_public_field(lf)) else dict(lf)
            chosen_ts = max(l_fts, r_fts)
            if del_fields.get(fname, 0.0) >= chosen_ts and chosen_ts > 0:
                continue
            chosen["updated_at"] = round(chosen_ts, 3)
            merged_fields.append(chosen)
        else:
            only = dict(lf if lf is not None else rf)  # type: ignore[arg-type]
            fts = float(only.get("updated_at") or (l_meta_ts if lf is not None else r_meta_ts))
            if del_fields.get(fname, 0.0) >= fts and del_fields.get(fname, 0.0) > 0:
                continue
            only["updated_at"] = round(fts, 3)
            merged_fields.append(only)

    if not merged_fields:
        fallback = list(local_data.get("fields") or remote_data.get("fields") or [])
        if fallback:
            merged_fields = [dict(fallback[0])]
    merged_fields = merged_fields[:MAX_FIELDS]

    seen_labels: set[str] = set()
    for f in sorted(merged_fields, key=lambda x: (float(x.get("updated_at") or 0.0), str(x.get("name") or ""))):
        lbl = str(f.get("label") or f["name"]).strip()
        if lbl in seen_labels:
            lbl = f"{lbl[:30]} ({str(f['name'])[-4:]})"
            f["label"] = lbl
        seen_labels.add(lbl)

    valid_fields = {str(f["name"]) for f in merged_fields}

    # 2) 合并多视图插件配置与视图软删除墓碑
    del_views: dict[str, float] = {}
    for src in (local_data.get("deleted_view_ids") or {}, remote_data.get("deleted_view_ids") or {}):
        for k, v in src.items():
            try:
                ts_v = round(float(v), 3)
            except (TypeError, ValueError):
                continue
            if ts_v > del_views.get(str(k), 0.0):
                del_views[str(k)] = ts_v
    del_views = _prune_tombstones(del_views, limit=500)

    l_vmap = {str(v["id"]): dict(v) for v in (local_data.get("views") or []) if isinstance(v, dict) and v.get("id")}
    r_vmap = {str(v["id"]): dict(v) for v in (remote_data.get("views") or []) if isinstance(v, dict) and v.get("id")}
    view_order: list[str] = []
    for v in (local_data.get("views") or []):
        if isinstance(v, dict) and v.get("id") and v["id"] not in view_order:
            view_order.append(v["id"])
    for v in (remote_data.get("views") or []):
        if isinstance(v, dict) and v.get("id") and v["id"] not in view_order:
            view_order.append(v["id"])

    merged_views: list[dict[str, Any]] = []
    for vid in view_order:
        lv = l_vmap.get(vid)
        rv = r_vmap.get(vid)
        if lv is not None and rv is not None:
            l_vts = float(lv.get("updated_at") or l_meta_ts)
            r_vts = float(rv.get("updated_at") or r_meta_ts)
            if r_vts > l_vts:
                chosen_v = dict(rv)
            elif l_vts > r_vts:
                chosen_v = dict(lv)
            else:
                chosen_v = dict(rv) if _canon(_public_view(rv)) > _canon(_public_view(lv)) else dict(lv)
            chosen_ts = max(l_vts, r_vts)
            if del_views.get(vid, 0.0) >= chosen_ts and chosen_ts > 0:
                continue
            chosen_v["updated_at"] = round(chosen_ts, 3)
            merged_views.append(chosen_v)
        else:
            only_v = dict(lv if lv is not None else rv)  # type: ignore[arg-type]
            vts = float(only_v.get("updated_at") or (l_meta_ts if lv is not None else r_meta_ts))
            if del_views.get(vid, 0.0) >= vts and del_views.get(vid, 0.0) > 0:
                continue
            only_v["updated_at"] = round(vts, 3)
            merged_views.append(only_v)
    if not merged_views:
        merged_views = [_default_view(max(l_meta_ts, r_meta_ts))]
    merged_views = merged_views[:MAX_VIEWS]

    # 3) 合并行软删除墓碑与逐行逐字段数据
    del_rows: dict[str, float] = {}
    for src in (local_data.get("deleted_row_ids") or {}, remote_data.get("deleted_row_ids") or {}):
        for k, v in src.items():
            try:
                ts_v = round(float(v), 3)
            except (TypeError, ValueError):
                continue
            if ts_v > del_rows.get(str(k), 0.0):
                del_rows[str(k)] = ts_v
    del_rows = _prune_tombstones(del_rows)

    l_rmap = {str(r["id"]): r for r in (local_data.get("rows") or []) if isinstance(r, dict) and r.get("id")}
    r_rmap = {str(r["id"]): r for r in (remote_data.get("rows") or []) if isinstance(r, dict) and r.get("id")}
    all_row_ids = sorted(
        set(l_rmap.keys()) | set(r_rmap.keys()),
        key=lambda rid: (
            min(
                int((l_rmap.get(rid) or {}).get("created_at") or 999999999999),
                int((r_rmap.get(rid) or {}).get("created_at") or 999999999999),
            ),
            rid,
        ),
    )

    merged_rows: list[dict[str, Any]] = []
    for rid in all_row_ids:
        lr = l_rmap.get(rid)
        rr = r_rmap.get(rid)
        if lr is not None and rr is not None:
            row = _merge_row(lr, rr, valid_fields)
        else:
            src_row = lr if lr is not None else rr
            assert src_row is not None
            row = {
                "id": rid,
                "contact_id": src_row.get("contact_id") or None,
                "values": {k: v for k, v in (src_row.get("values") or {}).items() if k in valid_fields and v not in (None, "", [])},
                "created_at": int(src_row.get("created_at") or 0),
                "updated_at": int(src_row.get("updated_at") or src_row.get("created_at") or 0),
                "updated_ts": round(float(src_row.get("updated_ts") or src_row.get("updated_at") or 0.0), 3),
                "field_ts": {k: round(float(v), 3) for k, v in (src_row.get("field_ts") or {}).items() if k in valid_fields or k == "__body__"},
            }
            if src_row.get("body"):
                row["body"] = str(src_row["body"])
        del_ts = del_rows.get(rid, 0.0)
        if del_ts > 0 and del_ts >= _row_latest_ts(row):
            continue
        merged_rows.append(row)

    if len(merged_rows) > MAX_ROWS:
        merged_rows = sorted(merged_rows, key=_row_latest_ts, reverse=True)[:MAX_ROWS]

    created_dates = [str(d) for d in (local_data.get("created_at"), remote_data.get("created_at")) if d]
    updated_dates = [str(d) for d in (local_data.get("updated"), remote_data.get("updated")) if d]
    return {
        "id": str(local_data.get("id") or remote_data.get("id")),
        "title": str(meta_src.get("title") or local_data.get("title") or remote_data.get("title")),
        "description": str(meta_src.get("description") or ""),
        "category": str(meta_src.get("category") or ""),
        "agent_access": meta_src.get("agent_access") is not False,
        "created_at": min(created_dates) if created_dates else _today(),
        "updated": max(updated_dates) if updated_dates else _today(),
        "meta_updated_at": round(max(l_meta_ts, r_meta_ts), 3),
        "fields": merged_fields,
        "deleted_field_names": del_fields,
        "views": merged_views,
        "deleted_view_ids": del_views,
        "rows": merged_rows,
        "deleted_row_ids": del_rows,
    }
