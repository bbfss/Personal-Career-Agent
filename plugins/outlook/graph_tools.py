"""Microsoft Graph 的 Outlook 邮件和日历工具。"""

from core.tools import ToolContext, ToolError, tool
from .._connector import EVENT_FIELDS, MAIL_FIELDS, TIME_FIELDS, api, datetime_range, limit as page_size, parameters

PID = "outlook"
BASE = "https://graph.microsoft.com/v1.0/me"


@tool("outlook_list_messages", "列出 Outlook 邮件的主题、发件人及时间，可按关键字搜索。",
      parameters({"query": {"type": "string"}, "limit": {"type": "integer", "default": 20}}))
def list_messages(ctx: ToolContext, query: str = "", limit: int = 20) -> dict:
    params = {"$top": page_size(limit), "$select": "id,subject,from,toRecipients,receivedDateTime,webLink"}
    if query:
        params["$search"] = '"' + query.replace("\\", "\\\\").replace('"', '\\"') + '"'
    else:
        params["$orderby"] = "receivedDateTime desc"
    return api(ctx, PID, f"{BASE}/messages", query=params)


@tool("outlook_send_mail", "使用已连接的 Outlook 账号发送邮件。", parameters(MAIL_FIELDS, "to", "subject", "body"),
      writes=True)
def send_mail(ctx: ToolContext, to: str, subject: str, body: str) -> dict:
    recipients = [{"emailAddress": {"address": address.strip()}} for address in to.split(",") if address.strip()]
    if not recipients:
        raise ToolError("请填写收件邮箱")
    api(ctx, PID, f"{BASE}/sendMail", method="POST",
        body={"message": {"subject": subject, "body": {"contentType": "Text", "content": body},
                          "toRecipients": recipients}})
    return {"accepted": True}


@tool("outlook_list_events", "列出 Outlook 默认日历指定时间段的日程。",
      parameters({**TIME_FIELDS, "limit": {"type": "integer", "default": 20}}, "start", "end"))
def list_events(ctx: ToolContext, start: str, end: str, limit: int = 20) -> dict:
    first, last = datetime_range(start, end)
    return api(ctx, PID, f"{BASE}/calendarView",
               query={"startDateTime": first.isoformat(), "endDateTime": last.isoformat(), "$top": page_size(limit)})


@tool("outlook_create_event", "在 Outlook 默认日历创建日程。", parameters(EVENT_FIELDS, "title", "start", "end"),
      writes=True)
def create_event(ctx: ToolContext, title: str, start: str, end: str, description: str = "", location: str = "") -> dict:
    first, last = datetime_range(start, end)
    return api(ctx, PID, f"{BASE}/events", method="POST",
               body={"subject": title, "body": {"contentType": "Text", "content": description},
                     "location": {"displayName": location},
                     "start": {"dateTime": first.replace(tzinfo=None).isoformat(), "timeZone": "UTC"},
                     "end": {"dateTime": last.replace(tzinfo=None).isoformat(), "timeZone": "UTC"}})
