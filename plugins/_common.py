"""工具共用的小函数。"""

from __future__ import annotations

from datetime import date, datetime
from typing import Any

from core.prompt.prompt_data import contact_noun
from core.tools import ToolContext, ToolError


def resolve_cid(ctx: ToolContext, contact_id: str | None) -> str:
    cid = contact_id or ctx.contact_id
    subject = contact_noun(ctx.workspace.preset)
    if not cid:
        raise ToolError(f"缺少 contact_id：当前没有对话对象，请指定{subject}编号")
    if (ctx.actor == "agent" or ctx.config.get("enforce_contact_scope")) and ctx.contact_id and cid != ctx.contact_id:
        raise ToolError(f"只能操作当前{subject}的会话")
    return cid


def jsonable(obj: Any) -> Any:
    """把 YAML 读出来的 date/datetime 等转成 JSON 可序列化的值。"""
    if isinstance(obj, (date, datetime)):
        return obj.isoformat()
    if isinstance(obj, dict):
        return {str(k): jsonable(v) for k, v in obj.items()}
    if isinstance(obj, (list, tuple)):
        return [jsonable(v) for v in obj]
    return obj
