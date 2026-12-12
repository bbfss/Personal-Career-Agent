"""handoff_human：转人工客服。"""

from __future__ import annotations

from core.tools import ToolContext, ToolError, tool

from .._common import resolve_cid


@tool(
    name="handoff_human",
    description=(
        "将当前会话交给人工接待，生效后 AI 不再自动回复。仅请求信息时不要调用。"
        "需转交时，先调用本工具或与 send_message(..., continuing=false) 同轮调用，单独发最终消息会结束本轮。"
        "转交记录不保证后续联系或时间。"
    ),
    parameters={
        "type": "object",
        "properties": {
            "reason": {"type": "string", "description": "给人工看的转接原因和已了解的情况，一两句话"},
            "urgency": {"type": "string", "enum": ["low", "normal", "high"], "default": "normal",
                        "description": "high：投诉、事故、紧急情况；low：不急的咨询"},
            "contact_id": {"type": "string", "description": "客户编号，省略则为当前对话客户"},
        },
        "required": ["reason"],
    },
    writes=True,
)
def handoff_human(ctx: ToolContext, reason: str, urgency: str = "normal", contact_id: str | None = None) -> dict:
    reason = (reason or "").strip()
    if not reason:
        raise ToolError("请写明转人工原因")
    if urgency not in ("low", "normal", "high"):
        raise ToolError("urgency 只能是 low / normal / high")
    cid = resolve_cid(ctx, contact_id)
    handoff = ctx.store.create_handoff(
        cid,
        reason,
        urgency,
        turn_version=ctx.turn_version,
        control_version=ctx.control_version,
        event_actor=ctx.actor,
    )
    if not handoff:
        raise ToolError("会话负责人已变更")
    return {"handoff_id": handoff["id"], "contact_id": cid, "urgency": urgency,
            "status": (ctx.store.conversation(cid) or {}).get("status")}
