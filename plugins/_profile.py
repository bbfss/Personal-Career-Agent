"""Schema-based profile operations used by both customer and rider tools."""

import re

from core.tools import ToolContext, ToolError
from core.workspace import ai_readable, ai_writable
from ._common import jsonable, resolve_cid

_DATE = re.compile(r"\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2})?)?")


def read_profile(ctx: ToolContext, contact_id: str | None = None, *, include_history=True) -> dict:
    cid = resolve_cid(ctx, contact_id)
    doc = ctx.workspace.client(cid)
    if doc is None:
        raise ToolError(f"档案不存在：{cid}")
    schema = ctx.workspace.client_schema()
    fields = [
        {
            "name": f["name"],
            "label": f.get("label", f["name"]),
            "type": f.get("type", "string"),
            "options": f.get("options"),
            "editable": bool(ai_writable(f)),
            "value": jsonable(doc.meta.get(f["name"])),
        }
        for f in schema
        if ai_readable(f)
    ]
    body = doc.body
    if not include_history or ctx.workspace.preset == "general" or len(fields) < len(schema):
        body = body.partition("## 变更记录")[0]
    return {"id": doc.id, "fields": fields, "body": body.strip()}


def write_profile(ctx, updates, contact_id=None, *, include_history=True):
    cid = resolve_cid(ctx, contact_id)
    if not isinstance(updates, dict) or not updates:
        raise ToolError("updates 必须是非空的 {字段: 值} 映射")
    if ctx.workspace.client(cid) is None:
        raise ToolError(f"档案不存在：{cid}")
    types = {f["name"]: f.get("type") for f in ctx.workspace.client_schema()}
    for key, value in updates.items():
        if types.get(key) == "date" and value not in (None, "") and not _DATE.fullmatch(str(value).strip()):
            raise ToolError(f"{key} 需要日期格式 YYYY-MM-DD（可带 HH:MM），收到：{value!r}")
    try:
        ctx.workspace.update_client(cid, updates, actor=ctx.actor, ai_tool=True)
    except (ValueError, KeyError) as e:
        raise ToolError(str(e).strip("'\"")) from None
    ctx.store.publish({"type": "contact", "contact_id": cid})
    profile = read_profile(ctx, cid, include_history=include_history)
    profile["updated"] = {f["name"]: f["value"] for f in profile["fields"] if f["name"] in updates}
    return profile
