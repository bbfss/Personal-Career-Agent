"""参数与请求约定在邮件和日历连接器之间复用。"""

from datetime import UTC, datetime

from core.oauth import request_json
from core.tools import ToolContext, ToolError

TIME_FIELDS = {
    "start": {"type": "string", "format": "date-time", "description": "起始时间，包含时区的 RFC3339 时间"},
    "end": {"type": "string", "format": "date-time", "description": "结束时间，包含时区的 RFC3339 时间"},
}
EVENT_FIELDS = {
    **TIME_FIELDS,
    "title": {"type": "string", "description": "日程标题"},
    "description": {"type": "string", "description": "日程说明"},
    "location": {"type": "string", "description": "日程地点"},
}
MAIL_FIELDS = {
    "to": {"type": "string", "description": "收件邮箱，多个地址用逗号分隔"},
    "subject": {"type": "string", "description": "邮件主题"},
    "body": {"type": "string", "description": "邮件纯文本正文"},
}


def parameters(properties: dict, *required: str) -> dict:
    return {"type": "object", "properties": properties, "required": list(required)}


def datetime_range(start: str, end: str) -> tuple[datetime, datetime]:
    first, last = datetime.fromisoformat(start), datetime.fromisoformat(end)
    if first.tzinfo is None or last.tzinfo is None or first >= last:
        raise ToolError("起止时间需要带时区，且结束时间必须晚于开始时间")
    return first.astimezone(UTC), last.astimezone(UTC)


def limit(value: int, maximum: int = 50) -> int:
    if not 1 <= value <= maximum:
        raise ToolError(f"limit 需要在 1 到 {maximum} 之间")
    return value


def api(ctx: ToolContext, pid: str, url: str, **kwargs) -> dict:
    return request_json(url, token=ctx.plugins.access_token(pid), **kwargs)
