"""Workspace management. File migrations are replayable sets of final file contents."""

import json
import re
from collections import Counter
from datetime import date
from pathlib import Path
from typing import Any, Literal
from uuid import uuid4

import yaml
from fastapi import APIRouter, Request
from pydantic import BaseModel, ConfigDict, Field

from . import wiki_sync, wiki_tables
from .workspace import Doc, coerce, dump_doc, dump_wiki, parse_wiki
from .workspace_files import Problem, atomic, commit, local_path, revision, sha
from .workspace_config import SYSTEM_FIELDS, config

router = APIRouter(prefix="/api")


class Body(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class Revision(Body):
    revision: str


class WorkspacePatch(Revision):
    name: str = Field(default="", max_length=80)
    description: str = Field(default="", max_length=200)


class FieldSpec(Body):
    name: str
    label: str = Field(min_length=1, max_length=40)
    type: Literal["string", "number", "int", "date", "bool", "enum", "list"]
    editable: bool = True
    options: list[str] = []
    option_tones: dict[str, Literal["gray", "blue", "ok", "warn", "danger"]] = {}
    system: bool = False
    required: bool = False
    default: Any = None
    placement: Literal["key", "more"] = "more"
    in_table: bool = False
    hidden: bool = False
    ai_access: Literal["write", "read", "none"] = "none"


class CreateField(Revision):
    field: dict
    request_id: str | None = None


class ChangeField(Revision):
    changes: dict
    replacements: dict[str, str | None] = {}


class Placement(Body):
    name: str
    placement: Literal["key", "more"]


class Order(Revision):
    items: list[Placement]


class WikiContent(Body):
    title: str = Field(min_length=1)
    category: str = ""
    body: str
    agent_access: bool = True


class CreateDoc(WikiContent):
    request_id: str | None = None


class UpdateDoc(Revision):
    path: str
    title: str = Field(default="", min_length=1)
    category: str = ""
    body: str = ""
    agent_access: bool = True


class Category(Body):
    id: str | None = None
    name: str = Field(min_length=1)


class Categories(Revision):
    items: list[Category]
    moves: dict[str, str] = {}


def dump(data):
    return yaml.safe_dump(data, allow_unicode=True, sort_keys=False)


def check(rev, actual):
    if rev != actual:
        raise Problem("资料已变更，请刷新", "REVISION_CONFLICT", 409, revision=actual)


def receipt(ws, operation, body):
    if not body.request_id:
        return None, None
    path = local_path(ws.root, Path(".requests") / operation / sha(body.request_id))
    if path.exists():
        saved = json.loads(path.read_text())
        if saved["request"] != body.model_dump(exclude_unset=True):
            raise Problem("请求编号已用于其他内容", "IDEMPOTENCY_CONFLICT", 409)
        return path, saved["result"]
    return path, None


def save_receipt(writes, path, body, result):
    if path:
        writes.append(
            (
                path,
                json.dumps(
                    dict(request=body.model_dump(exclude_unset=True), result=result),
                    ensure_ascii=False,
                    default=str,
                ),
            )
        )


def state(request):
    return request.app.state.pca


def workspace_info(s):
    data = config(s.ws.root)
    modules = ["jobs", "interview"] if data["preset"] == "rider" and s.plugins.enabled("riders") else []
    return {
        **{k: data[k] for k in ("name", "description", "preset")},
        "revision": revision(s.ws.root / "workspace.yaml"),
        "modules": modules,
    }


@router.get("/workspace")
def get_workspace(request: Request):
    s = state(request)
    with s.ws.transaction():
        return workspace_info(s)


@router.patch("/workspace")
def patch_workspace(request: Request, body: WorkspacePatch):
    s = state(request)
    with s.ws.transaction():
        path = s.ws.root / "workspace.yaml"
        check(body.revision, revision(path))
        atomic(path, dump({**config(s.ws.root), **body.model_dump(exclude={"revision"}, exclude_unset=True)}))
        info = workspace_info(s)
        s.store.publish(dict(type="workspace", revision=info["revision"]))
        return info


def schema_path(s):
    return s.ws.clients_dir / "_schema.yaml"


def schema_info(s, fields=None, rev=None):
    fields = s.ws.client_schema() if fields is None else fields
    rider = s.ws.preset == "rider"
    primary = (
        ("name", "nickname", "phone", "channel", "stage", "city", "district", "address", "intended_job", "interview_at", "interview_location", "next_followup")
        if rider
        else ("name", "nickname", "phone", "channel", "stage")
    )
    table_defaults = (
        ("stage", "city", "intended_job", "has_ebike", "health_cert", "next_followup")
        if rider
        else ("stage", "channel")
    )
    all_fields = []
    for raw in fields:
        f = dict(raw, system=raw["name"] in SYSTEM_FIELDS)
        f.setdefault("placement", "key" if f["name"] in primary else "more")
        f.setdefault("in_table", f["name"] in table_defaults)
        f.setdefault("ai_access", "write" if f.get("editable") else "read")
        if f["name"] == "name":
            f["required"] = True
        if f["name"] == "stage" and rider:
            tones = {"待面试": "warn", "已入职": "ok", "不合适": "danger", "流失": "danger"}
            f.setdefault("option_tones", {o: tones.get(o, "blue") for o in f.get("options", [])})
        if f["name"] == "channel":
            f["options"] = list(
                dict.fromkeys(
                    [
                        *f.get("options", []),
                        *(d["channel_type"] for d in s.channels.drivers() if d.get("channel_type")),
                    ]
                )
            )
        all_fields.append(f)
    effective = [dict(f) for f in all_fields if not f.get("hidden")]
    return dict(fields=all_fields, effective_fields=effective, revision=rev or revision(schema_path(s)))


@router.get("/client-schema")
def get_schema(request: Request):
    s = state(request)
    with s.ws.transaction():
        return schema_info(s)


def find_field(fields, key):
    for f in fields:
        if f["name"] == key:
            return f
    raise Problem("字段不存在", "NOT_FOUND", 404)


def usage(s, field):
    key = field["name"]
    filled = invalid = 0
    options = Counter()
    for d in s.ws.clients():
        value = d.meta.get(key)
        if value in ("", None, []):
            continue
        filled += 1
        try:
            coerce(field, value)
        except (ValueError, TypeError):
            invalid += 1
        if field["type"] in ("enum", "list"):
            options.update(map(str, value if isinstance(value, list) else [value]))
    return dict(revision=revision(schema_path(s)), filled=filled, invalid=invalid, options=dict(options))


@router.get("/client-schema/fields/{name}/usage")
def field_usage(name: str, request: Request):
    s = state(request)
    with s.ws.transaction():
        return usage(s, find_field(s.ws.client_schema(), name))


def validate_field(field, others):
    try:
        spec = FieldSpec.model_validate(field)
        if "default" in field and field["default"] is not None:
            field["default"] = coerce(field, field["default"])
    except (TypeError, ValueError) as exc:
        raise Problem(str(exc)) from None
    if not spec.label.strip() or any(f["name"] != spec.name and f["label"] == spec.label for f in others):
        raise Problem("字段标签为空或重复")
    if (
        len(set(spec.options)) != len(spec.options)
        or any(not opt.strip() for opt in spec.options)
        or spec.type == "enum"
        and not spec.options
        or spec.options
        and spec.type not in ("enum", "list")
        or spec.option_tones
        and (spec.type != "enum" or spec.option_tones.keys() - set(spec.options))
    ):
        raise Problem("字段选项无效")


def save_schema(s, fields, writes=None, created=None, receipt_path=None, body=None):
    text = dump({"fields": fields})
    writes = list(writes or []) + [(schema_path(s), text)]
    result = schema_info(s, fields, sha(text))
    if created:
        result["created"] = created
    save_receipt(writes, receipt_path, body, result)
    commit(s.ws.root, writes)
    s.store.publish(dict(type="client_schema", revision=result["revision"]))
    return result


@router.post("/client-schema/fields")
def create_field(request: Request, body: CreateField):
    s = state(request)
    with s.ws.transaction():
        path, previous = receipt(s.ws, "field", body)
        if previous:
            return previous
        check(body.revision, revision(schema_path(s)))
        fields = s.ws.client_schema()
        raw = dict(body.field)
        if raw.get("name") in (None, ""):
            raw["name"] = "f_" + uuid4().hex[:12]
        if isinstance(raw.get("label"), str):
            raw["label"] = raw["label"].strip()
        field = {
            "editable": True,
            "required": False,
            "placement": "more",
            "in_table": False,
            "hidden": False,
            "ai_access": "none",
            **raw,
        }
        key = field["name"]
        if (
            not isinstance(key, str)
            or not re.fullmatch("[a-z][a-z0-9_]{0,63}", key)
            or any(f["name"] == key for f in fields)
            or key in SYSTEM_FIELDS
            or field.get("system")
        ):
            raise Problem("字段编号无效或已存在")
        validate_field(field, fields)
        return save_schema(s, fields + [field], created=field, receipt_path=path, body=body)


@router.patch("/client-schema/fields/{name}")
def patch_field(name: str, request: Request, body: ChangeField):
    s = state(request)
    with s.ws.transaction():
        check(body.revision, revision(schema_path(s)))
        fields = s.ws.client_schema()
        old = find_field(fields, name)
        if {"name", "system"} & body.changes.keys():
            raise Problem("字段编号和系统标志为只读")
        changes = dict(body.changes)
        if isinstance(changes.get("label"), str):
            changes["label"] = changes["label"].strip()
        new = {**old, **changes}
        if new["type"] != old["type"]:
            if new["type"] not in ("list", "enum") and "options" not in changes:
                new.pop("options", None)
            if new["type"] != "enum" and "option_tones" not in changes:
                new.pop("option_tones", None)
        stats = usage(s, old)
        if stats["filled"] and old["type"] != new["type"] and (old["type"], new["type"]) != ("int", "number"):
            raise Problem("已有值的字段不能更改类型", "TYPE_LOCKED", 409, filled=stats["filled"])
        if name in SYSTEM_FIELDS and old["type"] != new["type"]:
            raise Problem("系统字段类型固定")
        if (
            (name == "id" and (new.get("editable") or new.get("hidden")))
            or (name == "name" and (new.get("hidden") or not new.get("editable", True) or ("required" in changes and not new.get("required"))))
            or (name == "nickname" and (new.get("hidden") or new.get("editable")))
            or (name == "channel" and (new.get("hidden") or new.get("editable") or "options" in changes))
        ):
            raise Problem("系统字段配置无效")
        try:
            FieldSpec.model_validate(new)
        except ValueError as exc:
            raise Problem(str(exc)) from None
        removed = set(old.get("options", [])) - set(new.get("options", []))
        used = removed & stats["options"].keys()
        if used - body.replacements.keys():
            raise Problem(
                "选项正在使用", "OPTIONS_IN_USE", 409, usage=stats["options"], revision=stats["revision"]
            )
        if any(
            k not in removed or v is not None and v not in new.get("options", [])
            for k, v in body.replacements.items()
        ):
            raise Problem("选项替换无效")
        if new.get("required") and any(body.replacements.get(k) is None for k in used):
            raise Problem("必填字段的选项替换不能为空")
        if new["type"] == "enum" and "option_tones" not in changes and "option_tones" in old:
            new["option_tones"] = {k: v for k, v in old["option_tones"].items() if k not in removed}
        if "default" not in changes:
            old_default = old.get("default")
            if isinstance(old_default, str) and old_default in removed:
                replacement = body.replacements.get(old_default)
                if replacement is None:
                    new.pop("default", None)
                else:
                    new["default"] = replacement
            elif isinstance(old_default, list) and any(isinstance(v, str) and v in removed for v in old_default):
                mapped_def = [body.replacements.get(v, v) for v in old_default]
                new["default"] = list(dict.fromkeys(v for v in mapped_def if v is not None))
        validate_field(new, fields)
        if new["type"] not in ("enum", "list") and not new.get("options"):
            new.pop("options", None)
        if new["type"] != "enum" and not new.get("option_tones"):
            new.pop("option_tones", None)
        if new.get("default") is None:
            new.pop("default", None)
        writes = []
        label_renamed = bool(old.get("label") and new.get("label") and old["label"] != new["label"])
        if used:
            transitional = {**old, "options": list(dict.fromkeys(old["options"] + new["options"]))}
            writes.append((schema_path(s), dump({"fields": [transitional if f is old else f for f in fields]})))
        if used or label_renamed:
            for doc in s.ws.clients():
                changed = False
                if used:
                    val = doc.meta.get(name)
                    vals = val if isinstance(val, list) else [val]
                    if any(isinstance(v, str) and v in used for v in vals):
                        mapped = [body.replacements.get(v, v) for v in vals]
                        doc.meta[name] = (
                            list(dict.fromkeys(v for v in mapped if v is not None)) if isinstance(val, list) else mapped[0]
                        )
                        changed = True
                if label_renamed:
                    new_body = _rewrite_changelog_label(doc.body, str(old["label"]), str(new["label"]))
                    if new_body != doc.body:
                        doc.body = new_body
                        changed = True
                if changed:
                    writes.append((doc.path, dump_doc(doc)))
        return save_schema(s, [new if f is old else f for f in fields], writes)


_CHANGELOG_PREFIX_RE = re.compile(r"^(- \d{4}-\d{2}-\d{2} \d{2}:\d{2} [^：]+：)(.*)$")


def _rewrite_changelog_label(body: str, old_label: str, new_label: str) -> str:
    if "## 变更记录" not in body or not old_label or not new_label or old_label == new_label:
        return body
    head, sep, tail = body.partition("## 变更记录")
    prefix = f"{old_label}："
    changed = False
    out_lines: list[str] = []
    for line in tail.splitlines():
        m = _CHANGELOG_PREFIX_RE.match(line)
        if m and m.group(2).startswith(prefix):
            out_lines.append(m.group(1) + f"{new_label}：" + m.group(2)[len(prefix):])
            changed = True
        else:
            out_lines.append(line)
    if not changed:
        return body
    return head + sep + "\n".join(out_lines) + ("\n" if tail.endswith("\n") else "")


def _strip_changelog_field(body: str, labels: tuple[str, ...]) -> str:
    if "## 变更记录" not in body:
        return body
    prefixes = tuple(f"{lbl}：" for lbl in dict.fromkeys(labels) if lbl)
    if not prefixes:
        return body
    head, sep, tail = body.partition("## 变更记录")
    kept_lines: list[str] = []
    for line in tail.splitlines():
        m = _CHANGELOG_PREFIX_RE.match(line)
        if m and m.group(2).startswith(prefixes):
            continue
        kept_lines.append(line)
    if any(line.strip() for line in kept_lines):
        return head + sep + "\n".join(kept_lines) + ("\n" if tail.endswith("\n") else "")
    return head.rstrip() + "\n"


@router.put("/client-schema/order")
def reorder(request: Request, body: Order):
    s = state(request)
    with s.ws.transaction():
        check(body.revision, revision(schema_path(s)))
        fields = s.ws.client_schema()
        visible = {f["name"] for f in fields if not f.get("hidden") and f["name"] != "id"}
        if len(visible) != len(body.items) or visible != {i.name for i in body.items}:
            raise Problem("排序需包含全部可见字段")
        ordered = iter([{**find_field(fields, i.name), "placement": i.placement} for i in body.items])
        return save_schema(s, [next(ordered) if f["name"] in visible else f for f in fields])


@router.delete("/client-schema/fields/{name}")
def delete_field(name: str, rev: str, request: Request, confirm_name: str = ""):
    s = state(request)
    with s.ws.transaction():
        check(rev, revision(schema_path(s)))
        fields = s.ws.client_schema()
        f = find_field(fields, name)
        if name in SYSTEM_FIELDS:
            raise Problem("系统字段不可删除")
        if not f.get("hidden"):
            raise Problem("请先停用字段", "FIELD_NOT_HIDDEN", 409)
        if usage(s, f)["filled"] and confirm_name != f["label"]:
            raise Problem("确认标签不匹配", "CONFIRM_NAME_MISMATCH")
        writes = []
        for doc in s.ws.clients():
            changed = False
            if name in doc.meta:
                del doc.meta[name]
                changed = True
            new_body = _strip_changelog_field(doc.body, (str(f.get("label") or ""), name))
            if new_body != doc.body:
                doc.body = new_body
                changed = True
            if changed:
                writes.append((doc.path, dump_doc(doc)))
        return save_schema(s, [field for field in fields if field is not f], writes)


def safe_path(ws, path, *, write=False):
    try:
        return ws.wiki_path(path, write=write)
    except ValueError as exc:
        raise Problem(str(exc), "FORBIDDEN_PATH", 403) from None


def wiki_info(ws, doc, rev=None):
    path = doc.path.relative_to(ws.wiki_dir).as_posix()
    heading = re.search(r"^#\s+(.+)$", doc.body, re.M)
    category = str(doc.meta.get("category") or ("jobs" if path.startswith("jobs/") else ""))
    return dict(
        path=path,
        title=doc.meta.get("title") or (heading[1] if heading else doc.path.stem),
        category=category,
        updated=str(doc.meta.get("updated") or ""),
        agent_access=doc.meta.get("agent_access") is not False,
        readonly=path.startswith("jobs/"),
        revision=rev or revision(doc.path),
    )


def wiki_doc(ws, path, *, write=False):
    dest = safe_path(ws, path, write=write)
    if not dest.is_file():
        raise Problem("文档不存在", "NOT_FOUND", 404)
    return parse_wiki(dest)


@router.get("/wiki")
def list_wiki(request: Request):
    ws = state(request).ws
    with ws.transaction():
        return [wiki_info(ws, doc) for doc in ws.wiki_docs()]


@router.get("/wiki/doc")
def get_doc(request: Request, path: str):
    ws = state(request).ws
    with ws.transaction():
        doc = wiki_doc(ws, path)
        return {**wiki_info(ws, doc), "meta": doc.meta, "body": doc.body}


def categories_path(ws):
    path = ws.wiki_dir / "_categories.yaml"
    if path.is_symlink() or ws.wiki_dir.is_symlink():
        raise Problem("非法分类路径", "FORBIDDEN_PATH", 403)
    return path


def categories(ws):
    path = categories_path(ws)
    if path.exists():
        data = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
        return list(data.get("categories", []))
    names = sorted({
        str(d.meta["category"])
        for d in ws.wiki_docs()
        if d.meta.get("category") and not d.path.relative_to(ws.wiki_dir).as_posix().startswith("jobs/")
    })
    return [dict(id=n, name=n) for n in names]


def _wiki_actor_label(request: Request, s) -> str:
    remote = request.scope.get("extensions", {}).get("pca.remote") if hasattr(request, "scope") else None
    if isinstance(remote, dict):
        label = str(remote.get("label") or remote.get("client_label") or "").strip()
        if label:
            return label
    _, name = wiki_sync.device_identity(s)
    return name


def _schedule_wiki_push(s, op: dict[str, Any] | None) -> None:
    if not op:
        return
    conn = getattr(s, "connector", None)
    fn = getattr(conn, "schedule_wiki_push", None)
    if callable(fn):
        fn(op)


def write_wiki(s, doc, changes, receipt_path=None, body=None, *, action: str = "update", actor: str = "本机"):
    if (
        "category" in changes
        and changes["category"]
        and changes["category"] not in {c["id"] for c in categories(s.ws)}
    ):
        raise Problem("分类不存在")
    if "title" in changes and not changes["title"].strip():
        raise Problem("文档标题不能为空")
    if "body" in changes:
        doc.body = changes.pop("body")
        if len(doc.body.encode()) > 200 * 1024:
            raise Problem("正文超过 200 KiB")
    doc.meta.update(changes, updated=date.today().isoformat())
    text = dump_wiki(doc)
    result = {**wiki_info(s.ws, doc, sha(text)), "meta": doc.meta, "body": doc.body}
    writes = [(doc.path, text)]
    save_receipt(writes, receipt_path, body, result)
    commit(s.ws.root, writes)
    is_private = doc.meta.get("agent_access") is False
    op = None
    if hasattr(s.store, "record_wiki_op"):
        op = wiki_sync.record_local_op(
            s,
            action,
            result["path"],
            title=str(result.get("title") or ""),
            content=text,
            actor=actor,
        )
    if hasattr(s.store, "add_wiki_change"):
        s.store.add_wiki_change(
            action,
            result["path"],
            title=str(result.get("title") or ""),
            actor=actor,
            is_private=is_private,
        )
    ev: dict[str, Any] = dict(
        type="wiki",
        path=result["path"],
        action=action,
        actor=actor,
        origin_device=op["origin_device"] if op else wiki_sync.device_identity(s)[0],
        origin_name=op["origin_name"] if op else actor,
    )
    if op:
        ev["op_id"] = op["op_id"]
    if not is_private:
        ev["title"] = str(result.get("title") or "")
    s.store.publish(ev)
    _schedule_wiki_push(s, op)
    return result


@router.post("/wiki/doc")
def create_doc(request: Request, body: CreateDoc):
    s = state(request)
    actor = _wiki_actor_label(request, s)
    with s.ws.transaction():
        path, previous = receipt(s.ws, "wiki", body)
        if previous:
            return previous
        doc = Doc(safe_path(s.ws, uuid4().hex + ".md", write=True))
        return write_wiki(s, doc, body.model_dump(exclude={"request_id"}), path, body, action="create", actor=actor)


@router.put("/wiki/doc")
def update_doc(request: Request, body: UpdateDoc):
    s = state(request)
    actor = _wiki_actor_label(request, s)
    with s.ws.transaction():
        doc = wiki_doc(s.ws, body.path, write=True)
        check(body.revision, revision(doc.path))
        return write_wiki(s, doc, body.model_dump(exclude={"revision", "path"}, exclude_unset=True), action="update", actor=actor)


@router.delete("/wiki/doc")
def delete_doc(request: Request, path: str, rev: str):
    s = state(request)
    actor = _wiki_actor_label(request, s)
    with s.ws.transaction():
        doc = wiki_doc(s.ws, path, write=True)
        check(rev, revision(doc.path))
        rel = doc.path.relative_to(s.ws.wiki_dir).as_posix()
        title = str(doc.meta.get("title") or doc.path.stem)
        is_private = doc.meta.get("agent_access") is False
        trash = local_path(s.ws.root, Path(".trash") / uuid4().hex / rel)
        trash.parent.mkdir(parents=True, exist_ok=True)
        doc.path.replace(trash)
        op = None
        if hasattr(s.store, "record_wiki_op"):
            op = wiki_sync.record_local_op(s, "delete", rel, title=title, content=None, actor=actor)
        if hasattr(s.store, "add_wiki_change"):
            s.store.add_wiki_change("delete", rel, title=title, actor=actor, is_private=is_private)
        ev: dict[str, Any] = dict(
            type="wiki",
            path=rel,
            action="delete",
            actor=actor,
            origin_device=op["origin_device"] if op else wiki_sync.device_identity(s)[0],
            origin_name=op["origin_name"] if op else actor,
            deleted=True,
        )
        if op:
            ev["op_id"] = op["op_id"]
        if not is_private:
            ev["title"] = title
        s.store.publish(ev)
        _schedule_wiki_push(s, op)
        return dict(ok=True, path=rel)


class WikiSyncApplyBody(Body):
    ops: list[dict[str, Any]] = Field(default_factory=list, max_length=500)


@router.get("/wiki/sync/ops")
def list_wiki_sync_ops(request: Request, since: float = 0.0, limit: int = 500):
    s = state(request)
    with s.ws.transaction():
        wiki_sync.bootstrap_local_wiki_ops(s)
    did, dname = wiki_sync.device_identity(s)
    return {
        "device_id": did,
        "device_name": dname,
        "ops": s.store.list_wiki_ops(since=since, limit=limit),
    }


@router.post("/wiki/sync/apply")
def apply_wiki_sync_ops(request: Request, body: WikiSyncApplyBody):
    s = state(request)
    return wiki_sync.apply_remote_ops(s, body.ops)


@router.get("/wiki/categories")
def get_categories(request: Request):
    ws = state(request).ws
    with ws.transaction():
        items = categories(ws)
        return dict(items=items, revision=sha(dump(items)))


@router.put("/wiki/categories")
def update_categories(request: Request, body: Categories):
    s = state(request)
    ws = s.ws
    with ws.transaction():
        current = get_categories(request)
        check(body.revision, current["revision"])
        items = [
            dict(id=c.id.strip() if (c.id and c.id.strip()) else f"cat_{uuid4().hex[:8]}", name=c.name.strip())
            for c in body.items
        ]
        ids = {c["id"] for c in items}
        names = {c["name"] for c in items}
        if "" in ids or "jobs" in ids or "" in names or len(ids) != len(items) or len(names) != len(items):
            raise Problem("分类编号和名称不能为空、保留名或重复")
        removed = {c["id"] for c in current["items"]} - ids
        if any(k not in removed or v not in ids | {""} for k, v in body.moves.items()):
            raise Problem("分类迁移目标无效")
        docs = [d for d in ws.wiki_docs() if d.meta.get("category") in removed]
        tables_in_removed = [t for t in wiki_tables.list_tables(ws, actor="human") if t.get("category") in removed]
        counts = Counter(d.meta["category"] for d in docs) + Counter(t["category"] for t in tables_in_removed)
        if counts.keys() - body.moves.keys():
            raise Problem("分类中仍有文档或数据表", "CATEGORY_IN_USE", 409, counts=counts, revision=current["revision"])
        writes = []
        for d in docs:
            safe_path(ws, d.path.relative_to(ws.wiki_dir).as_posix(), write=True)
            d.meta.update(category=body.moves[d.meta["category"]], updated=date.today().isoformat())
            writes.append((d.path, dump_wiki(d)))
        writes.append((categories_path(ws), dump(dict(categories=items))))
        commit(ws.root, writes)
        if tables_in_removed:
            actor = _wiki_actor_label(request, s)
            for item in wiki_tables.migrate_table_categories(ws, body.moves):
                wiki_sync.publish_table_mutation(
                    ws,
                    s.store,
                    item["id"],
                    action="update",
                    title=item["title"],
                    is_private=not item["agent_access"],
                    actor=actor,
                    state=s,
                )
        s.store.publish(dict(type="wiki", categories=True))
        return get_categories(request)


# ==================== 知识库多维数据表（Wiki Tables / Bases） ====================


class WikiTableCreate(Body):
    id: str | None = None
    title: str = Field(min_length=1, max_length=60)
    description: str = Field(default="", max_length=300)
    category: str = ""
    agent_access: bool = True
    fields: list[dict[str, Any]] = Field(default_factory=list)
    views: list[dict[str, Any]] = Field(default_factory=list)


class WikiTableMetaPatch(Revision):
    title: str | None = Field(default=None, min_length=1, max_length=60)
    description: str | None = Field(default=None, max_length=300)
    category: str | None = None
    agent_access: bool | None = None


class WikiTableViewBody(Body):
    revision: str | None = None
    view: dict[str, Any] = Field(default_factory=dict)


class WikiTableRowCreate(Body):
    values: dict[str, Any] = Field(default_factory=dict)
    contact_id: str | None = None
    body: str | None = None


class WikiTableRowPatch(Body):
    values: dict[str, Any] = Field(default_factory=dict)
    contact_id: str | None = None
    body: str | None = None
    expected: dict[str, Any] | None = None


@router.get("/wiki/table-plugins")
def get_wiki_table_plugins():
    return wiki_tables.TABLE_PLUGINS_MANIFEST


@router.get("/wiki/tables")
def list_wiki_tables(request: Request):
    return wiki_tables.list_tables(state(request).ws, actor="human")


@router.post("/wiki/tables")
def create_wiki_table(request: Request, body: WikiTableCreate):
    s = state(request)
    actor = _wiki_actor_label(request, s)
    created = wiki_tables.create_table(
        s.ws,
        title=body.title,
        description=body.description,
        category=body.category,
        agent_access=body.agent_access,
        fields=body.fields,
        views=body.views,
        table_id=body.id,
    )
    wiki_sync.publish_table_mutation(
        s.ws,
        s.store,
        created["id"],
        action="create",
        title=created["title"],
        is_private=not created["agent_access"],
        actor=actor,
        state=s,
    )
    return created


@router.get("/wiki/tables/{table_id}")
def get_wiki_table(table_id: str, request: Request):
    table = wiki_tables.get_table(state(request).ws, table_id, actor="human")
    if table is None:
        raise Problem("数据表不存在", "NOT_FOUND", 404)
    return table


@router.patch("/wiki/tables/{table_id}")
def patch_wiki_table(table_id: str, request: Request, body: WikiTableMetaPatch):
    s = state(request)
    actor = _wiki_actor_label(request, s)
    updated = wiki_tables.update_table_meta(
        s.ws,
        table_id,
        revision_str=body.revision,
        title=body.title,
        description=body.description,
        category=body.category,
        agent_access=body.agent_access,
    )
    wiki_sync.publish_table_mutation(
        s.ws,
        s.store,
        table_id,
        action="update",
        title=updated["title"],
        is_private=not updated["agent_access"],
        actor=actor,
        state=s,
    )
    return updated


@router.delete("/wiki/tables/{table_id}")
def delete_wiki_table(table_id: str, rev: str, request: Request):
    s = state(request)
    actor = _wiki_actor_label(request, s)
    res = wiki_tables.delete_table(s.ws, table_id, revision_str=rev)
    wiki_sync.publish_table_mutation(
        s.ws,
        s.store,
        table_id,
        action="delete",
        title=res.get("title", table_id),
        is_private=bool(res.get("is_private")),
        actor=actor,
        state=s,
    )
    return {"ok": True, "id": table_id}


@router.post("/wiki/tables/{table_id}/views")
def upsert_wiki_table_view(table_id: str, request: Request, body: WikiTableViewBody):
    s = state(request)
    actor = _wiki_actor_label(request, s)
    updated = wiki_tables.upsert_view(s.ws, table_id, body.view, revision_str=body.revision)
    wiki_sync.publish_table_mutation(
        s.ws,
        s.store,
        table_id,
        action="update",
        title=updated["title"],
        is_private=not updated["agent_access"],
        actor=actor,
        table_row=True,
        state=s,
    )
    return updated


@router.patch("/wiki/tables/{table_id}/views/{view_id}")
def patch_wiki_table_view(table_id: str, view_id: str, request: Request, body: WikiTableViewBody):
    s = state(request)
    actor = _wiki_actor_label(request, s)
    updated = wiki_tables.upsert_view(s.ws, table_id, body.view, view_id=view_id, revision_str=body.revision)
    wiki_sync.publish_table_mutation(
        s.ws,
        s.store,
        table_id,
        action="update",
        title=updated["title"],
        is_private=not updated["agent_access"],
        actor=actor,
        table_row=True,
        state=s,
    )
    return updated


@router.delete("/wiki/tables/{table_id}/views/{view_id}")
def delete_wiki_table_view(table_id: str, view_id: str, request: Request, rev: str | None = None):
    s = state(request)
    actor = _wiki_actor_label(request, s)
    updated = wiki_tables.delete_view(s.ws, table_id, view_id, revision_str=rev)
    wiki_sync.publish_table_mutation(
        s.ws,
        s.store,
        table_id,
        action="update",
        title=updated["title"],
        is_private=not updated["agent_access"],
        actor=actor,
        table_row=True,
        state=s,
    )
    return updated


@router.post("/wiki/tables/{table_id}/fields")
def add_wiki_table_field(table_id: str, request: Request, body: CreateField):
    s = state(request)
    actor = _wiki_actor_label(request, s)
    updated = wiki_tables.add_field(s.ws, table_id, body.field, revision_str=body.revision)
    wiki_sync.publish_table_mutation(
        s.ws,
        s.store,
        table_id,
        action="update",
        title=updated["title"],
        is_private=not updated["agent_access"],
        actor=actor,
        state=s,
    )
    return updated


@router.patch("/wiki/tables/{table_id}/fields/{field_name}")
def patch_wiki_table_field(table_id: str, field_name: str, request: Request, body: ChangeField):
    s = state(request)
    actor = _wiki_actor_label(request, s)
    updated = wiki_tables.update_field(
        s.ws,
        table_id,
        field_name,
        body.changes,
        revision_str=body.revision,
        replacements=body.replacements,
    )
    wiki_sync.publish_table_mutation(
        s.ws,
        s.store,
        table_id,
        action="update",
        title=updated["title"],
        is_private=not updated["agent_access"],
        actor=actor,
        state=s,
    )
    return updated


@router.delete("/wiki/tables/{table_id}/fields/{field_name}")
def delete_wiki_table_field(table_id: str, field_name: str, rev: str, request: Request):
    s = state(request)
    actor = _wiki_actor_label(request, s)
    updated = wiki_tables.delete_field(s.ws, table_id, field_name, revision_str=rev)
    wiki_sync.publish_table_mutation(
        s.ws,
        s.store,
        table_id,
        action="update",
        title=updated["title"],
        is_private=not updated["agent_access"],
        actor=actor,
        state=s,
    )
    return updated


@router.post("/wiki/tables/{table_id}/rows")
def add_wiki_table_row(table_id: str, request: Request, body: WikiTableRowCreate):
    s = state(request)
    actor = _wiki_actor_label(request, s)
    res = wiki_tables.add_row(s.ws, table_id, body.values, actor="human", contact_id=body.contact_id, body=body.body)
    wiki_sync.publish_table_mutation(
        s.ws,
        s.store,
        table_id,
        action="update",
        title=res.get("title", table_id),
        is_private=bool(res.get("is_private")),
        actor=actor,
        table_row=True,
        state=s,
    )
    return {"row": res["row"], "revision": res["revision"], "table_id": res["table_id"]}


@router.patch("/wiki/tables/{table_id}/rows/{row_id}")
def patch_wiki_table_row(table_id: str, row_id: str, request: Request, body: WikiTableRowPatch):
    s = state(request)
    actor = _wiki_actor_label(request, s)
    res = wiki_tables.update_row(
        s.ws,
        table_id,
        row_id,
        body.values,
        actor="human",
        contact_id=body.contact_id,
        update_contact_id="contact_id" in body.model_fields_set,
        body=body.body,
        update_body="body" in body.model_fields_set,
        expected=body.expected,
    )
    wiki_sync.publish_table_mutation(
        s.ws,
        s.store,
        table_id,
        action="update",
        title=res.get("title", table_id),
        is_private=bool(res.get("is_private")),
        actor=actor,
        table_row=True,
        state=s,
    )
    return {"row": res["row"], "revision": res["revision"], "table_id": res["table_id"]}


@router.delete("/wiki/tables/{table_id}/rows/{row_id}")
def delete_wiki_table_row(table_id: str, row_id: str, request: Request):
    s = state(request)
    actor = _wiki_actor_label(request, s)
    res = wiki_tables.delete_row(s.ws, table_id, row_id)
    wiki_sync.publish_table_mutation(
        s.ws,
        s.store,
        table_id,
        action="update",
        title=res.get("title", table_id),
        is_private=bool(res.get("is_private")),
        actor=actor,
        table_row=True,
        state=s,
    )
    return {"ok": True, "id": row_id, "revision": res["revision"]}
