"""search_chat_history：按关键词搜索已存的聊天消息。"""

from __future__ import annotations

from datetime import datetime

from core.prompt.prompt_data import contact_noun
from core.tools import ToolContext, ToolError, tool

from .._common import resolve_cid


@tool(
    name="search_chat_history",
    description=(
        "按关键词搜索聊天记录（只搜文字消息，多个关键词用空格分开，需全部命中，结果从新到旧）。"
        "骑手说“之前说过”“上次聊的那个站点”，或你要确认他以前提过的住址、电动车、健康证等情况时用。"
        "scope=current 只查当前骑手；scope=all 仅人工客服可用。"
        "当前对话里最近几条消息已经在上下文中，不必为它们调用；查岗位政策用 search_wiki。"
    ),
    parameters={
        "type": "object",
        "properties": {
            "query": {"type": "string", "description": "关键词，空格分隔，如“健康证 办理”"},
            "scope": {"type": "string", "enum": ["current", "all"], "default": "current",
                      "description": "current 当前（或指定）骑手；all 全部骑手"},
            "contact_id": {"type": "string", "description": "scope=current 时要查的骑手编号，省略则为当前对话骑手"},
            "limit": {"type": "integer", "minimum": 1, "maximum": 100, "default": 20},
        },
        "required": ["query"],
    },
)
def search_chat_history(ctx: ToolContext, query: str, scope: str = "current",
                        contact_id: str | None = None, limit: int = 20) -> list[dict]:
    if not (query or "").strip():
        raise ToolError("关键词为空")
    if scope not in ("current", "all"):
        raise ToolError("scope 只能是 current 或 all")
    if scope == "all" and ctx.actor == "agent" and ctx.contact_id:
        raise ToolError(f"只能查当前{contact_noun(ctx.workspace.preset)}的聊天记录")
    cid = resolve_cid(ctx, contact_id) if scope == "current" else None
    rows = ctx.store.search_messages(query, contact_id=cid, limit=max(1, min(int(limit), 100)))
    return [{
        "contact_id": r["contact_id"],
        "role": r["role"],
        "time": datetime.fromtimestamp(r["created_at"]).isoformat(timespec="seconds"),
        "text": r["text"],
    } for r in rows]
