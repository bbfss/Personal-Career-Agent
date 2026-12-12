"""请求同事协助与正式移交会话。"""

from __future__ import annotations

from core.tools import ToolContext, ToolError, tool

from .._common import resolve_cid


_PARAMETERS = {
    "type": "object",
    "properties": {
        "reason": {"type": "string", "description": "给同事看的请求原因和已了解的情况，一两句话"},
        "urgency": {"type": "string", "enum": ["low", "normal", "high"], "default": "normal",
                    "description": "high：投诉、事故、紧急情况；low：不急的咨询"},
        "contact_id": {"type": "string", "description": "客户编号，省略则为当前对话客户"},
    },
    "required": ["reason"],
}


@tool(
    name="request_assistance",
    description=(
        "请同事核实具体事项，创建待办，AI 继续接待。仅需同事协助时用它，不要同时移交会话。"
        "先等成功回执再告知客户已请同事核实；不代表同事已经接手、确认或联系了第三方。"
        "同一事项已提交时不重复请求。"
    ),
    parameters=_PARAMETERS,
    writes=True,
)
def request_assistance(ctx: ToolContext, reason: str, urgency: str = "normal", contact_id: str | None = None) -> dict:
    return _submit(ctx, reason, urgency, contact_id, assistance=True)


@tool(
    name="handoff_human",
    description=(
        "将当前会话交给人工接待，生效后 AI 不再自动回复。仅在需要真人接管对话时使用，核实信息不移交。"
        "需转交时，先调用本工具或与 send_message(..., continuing=false) 同轮调用，单独发最终消息会结束本轮。"
        "转交记录不保证后续联系或时间。"
    ),
    parameters=_PARAMETERS,
    writes=True,
)
def handoff_human(ctx: ToolContext, reason: str, urgency: str = "normal", contact_id: str | None = None) -> dict:
    return _submit(ctx, reason, urgency, contact_id, assistance=False)


def _submit(ctx: ToolContext, reason: str, urgency: str, contact_id: str | None, *, assistance: bool) -> dict:
    reason = (reason or "").strip()
    if not reason:
        raise ToolError("请写明协助原因" if assistance else "请写明转人工原因")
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
        assistance=assistance,
    )
    if not handoff:
        raise ToolError("会话负责人已变更")
    if assistance:
        return {"assistance_id": handoff["id"], "contact_id": cid, "status": handoff["status"]}
    return {"handoff_id": handoff["id"], "contact_id": cid, "urgency": urgency,
            "status": (ctx.store.conversation(cid) or {}).get("status")}
