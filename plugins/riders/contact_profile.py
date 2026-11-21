"""contact_profile：读取或修改骑手档案（字段按 clients/_schema.yaml 校验）。"""

from __future__ import annotations

import re
from typing import Any

from core.tools import ToolContext, ToolError, tool

from .._common import jsonable, resolve_cid

_DATE = re.compile(r"\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2})?)?")


def _profile(ctx: ToolContext, cid: str) -> dict:
    doc = ctx.workspace.client(cid)
    if doc is None:
        raise ToolError(f"骑手档案不存在：{cid}")
    fields = [{
        "name": f["name"], "label": f.get("label", f["name"]), "type": f.get("type", "string"),
        "options": f.get("options"), "editable": bool(f.get("editable", False)),
        "value": jsonable(doc.meta.get(f["name"])),
    } for f in ctx.workspace.client_schema()]
    return {"id": doc.id, "fields": fields, "body": doc.body.strip()}


@tool(
    name="contact_profile",
    description=(
        "读取或更新骑手档案。不传 updates：返回全部字段（名称、类型、可选值、是否可改、当前值）和沟通摘要。"
        "传 updates：按字段名写回，只能改 editable 为 true 的字段，枚举字段必须取 options 里的值，日期用 YYYY-MM-DD。"
        "骑手明确透露或更正城市、区县、住址、有无电动车、有无健康证、班次等资料时，"
        "必须在本轮回复前用一次 updates 写入所有新事实。例：「我在杭州滨江，有电动车，想跑全职」"
        "写入 city=杭州、district=滨江区、has_ebike=true、shift=全职；没有健康证写 health_cert=false。"
        "推进招聘阶段（stage）、记意向岗位（intended_job，填岗位编号）、约下次跟进时间（next_followup）都用它。"
        "不确定字段名或可选值时先不带 updates 读一次。不要写入骑手没说过的信息。"
    ),
    parameters={
        "type": "object",
        "properties": {
            "contact_id": {"type": "string", "description": "骑手编号，省略则为当前对话骑手"},
            "updates": {"type": "object", "additionalProperties": True,
                        "description": "要修改的字段及新值，如 {\"stage\": \"待面试\", \"next_followup\": \"2026-11-25\"}"},
        },
    },
    writes=True,
)
def contact_profile(ctx: ToolContext, contact_id: str | None = None,
                    updates: dict[str, Any] | None = None) -> dict:
    cid = resolve_cid(ctx, contact_id)
    if updates is None:
        return _profile(ctx, cid)
    if not isinstance(updates, dict) or not updates:
        raise ToolError("updates 必须是非空的 {字段: 值} 映射")
    if ctx.workspace.client(cid) is None:
        raise ToolError(f"骑手档案不存在：{cid}")
    types = {f["name"]: f.get("type") for f in ctx.workspace.client_schema()}
    for key, value in updates.items():
        if types.get(key) == "date" and value not in (None, "") and not _DATE.fullmatch(str(value).strip()):
            raise ToolError(f"{key} 需要日期格式 YYYY-MM-DD（可带 HH:MM），收到：{value!r}")
    try:
        ctx.workspace.update_client(cid, updates, actor=ctx.actor)
    except (ValueError, KeyError) as e:
        raise ToolError(str(e).strip("'\"")) from None
    ctx.store.publish({"type": "contact", "contact_id": cid})
    profile = _profile(ctx, cid)
    profile["updated"] = {f["name"]: f["value"] for f in profile["fields"] if f["name"] in updates}
    return profile
