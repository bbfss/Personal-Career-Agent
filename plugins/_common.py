"""工具共用的小函数。"""

from __future__ import annotations

from datetime import date, datetime
from typing import Any

from core.tools import ToolContext, ToolError


def resolve_cid(ctx: ToolContext, contact_id: str | None) -> str:
    cid = contact_id or ctx.contact_id
    if not cid:
        raise ToolError("缺少 contact_id：当前没有对话对象，请指定骑手编号")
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
