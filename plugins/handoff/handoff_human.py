"""handoff_human：转人工客服。"""

from __future__ import annotations

from core.tools import ToolContext, ToolError, tool

from .._common import resolve_cid


@tool(
    name="handoff_human",
    description=(
        "把当前骑手转给人工招聘专员，会话状态变为人工接待，AI 之后不再自动回复。"
        "以下情况使用：骑手明确要找真人；投诉、纠纷、工伤或事故；要求破例处理（特殊薪资、借支、押金减免等）；"
        "需要人工协调且你无法处理的面试或入职安排；对话情绪激动。已确认并成功写入档案的面试不用因此转人工。"
        "常规岗位、薪资和流程咨询不用转人工。转人工时与 send_message(..., continuing=false) 同轮调用，或先调用 handoff_human 再调用 send_message(..., continuing=false) 告知骑手稍后会有专员联系；不要先单独发送 continuing=false 的 send_message（发完本轮会立刻结束，导致漏转）。"
        "投诉有人要求转账时，提醒先不要付款，交由人工核实。"
    ),
    parameters={
        "type": "object",
        "properties": {
            "reason": {"type": "string", "description": "给人工看的转接原因和已了解的情况，一两句话"},
            "urgency": {"type": "string", "enum": ["low", "normal", "high"], "default": "normal",
                        "description": "high：投诉、事故、马上要到岗；low：不急的咨询"},
            "contact_id": {"type": "string", "description": "骑手编号，省略则为当前对话骑手"},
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
    )
    if not handoff:
        raise ToolError("会话负责人已变更")
    ctx.store.add_message(cid, "system", f"已转人工：{reason}", kind="event",
                          meta={"event": "handoff", "reason": reason, "urgency": urgency, "actor": ctx.actor})
    return {"handoff_id": handoff["id"], "contact_id": cid, "urgency": urgency,
            "status": (ctx.store.conversation(cid) or {}).get("status")}
