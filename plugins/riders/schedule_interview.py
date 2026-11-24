"""登记骑手已经确认的面试或到站安排。"""

from __future__ import annotations

import re
from datetime import date

from core.tools import ToolContext, ToolError, tool

from .._common import resolve_cid


@tool(
    name="schedule_interview",
    description=(
        "双方已确认面试、到站或到店办理入职的日期和地点时，用来登记或改约。"
        "日期和时段按站点当地时间，具体时间未知时可留空。"
        "目前只写入本地骑手档案的预约时间、地点、下次跟进日期和正文变更记录。"
        "还在询问空档或等待确认时先沟通，通知骑手用 send_message，单纯设置提醒用 update_rider_profile。"
    ),
    parameters={
        "type": "object",
        "properties": {
            "date": {"type": "string", "format": "date", "description": "已确认日期 YYYY-MM-DD"},
            "location": {"type": "string", "description": "已确认的集合地点或站点"},
            "time": {"type": "string", "description": "可选，HH:MM，或上午、中午、下午、晚上"},
            "contact_id": {"type": "string", "description": "骑手编号，省略则为当前对话骑手"},
        },
        "required": ["date", "location"],
    },
    writes=True,
)
def schedule_interview(ctx: ToolContext, date: str, location: str, time: str | None = None,
                       contact_id: str | None = None) -> dict:
    cid = resolve_cid(ctx, contact_id)
    followup = _appointment_date(date)
    if time is not None and (
        not isinstance(time, str)
        or (time not in {"上午", "中午", "下午", "晚上"} and not re.fullmatch(r"(?:[01][0-9]|2[0-3]):[0-5][0-9]", time))
    ):
        raise ToolError("time 应为 HH:MM 或上午、中午、下午、晚上")
    if not isinstance(location, str) or not location.strip():
        raise ToolError("需要已确认的预约地点")

    updates = {
        "interview_at": f"{followup} {time}" if time else followup,
        "interview_location": " ".join(location.split()),
        "next_followup": followup,
    }
    try:
        ctx.workspace.update_client(cid, updates, actor=ctx.actor)
    except KeyError:
        raise ToolError(f"骑手档案不存在：{cid}") from None
    except OSError:
        raise ToolError("无法写入本地骑手档案") from None
    ctx.store.publish({"type": "contact", "contact_id": cid})
    return {"contact_id": cid, "recorded_in": "local_profile", **updates}


def _appointment_date(value: str) -> str:
    try:
        parsed = date.fromisoformat(value)
        if value == parsed.isoformat():
            return value
    except (ValueError, TypeError):
        pass
    raise ToolError("date 需要有效日期 YYYY-MM-DD")
