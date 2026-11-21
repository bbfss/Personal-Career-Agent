"""Google Calendar API 的日程与空闲时间工具。"""

from datetime import datetime, timedelta

from core.tools import ToolContext, ToolError, tool
from .._connector import EVENT_FIELDS, TIME_FIELDS, api, datetime_range, limit as page_size, parameters

PID = "google-calendar"
BASE = "https://www.googleapis.com/calendar/v3"
EVENTS = f"{BASE}/calendars/primary/events"


@tool("google_calendar_list_events", "列出 Google 主日历指定时间段的日程。",
      parameters({**TIME_FIELDS, "limit": {"type": "integer", "default": 20}}, "start", "end"))
def list_events(ctx: ToolContext, start: str, end: str, limit: int = 20) -> dict:
    first, last = datetime_range(start, end)
    return api(ctx, PID, EVENTS, query={"timeMin": first.isoformat(), "timeMax": last.isoformat(),
                                        "singleEvents": "true", "orderBy": "startTime", "maxResults": page_size(limit)})


@tool("google_calendar_create_event", "在 Google 主日历创建日程。", parameters(EVENT_FIELDS, "title", "start", "end"),
      writes=True)
def create_event(ctx: ToolContext, title: str, start: str, end: str, description: str = "", location: str = "") -> dict:
    first, last = datetime_range(start, end)
    return api(ctx, PID, EVENTS, method="POST",
               body={"summary": title, "description": description, "location": location,
                     "start": {"dateTime": first.isoformat()}, "end": {"dateTime": last.isoformat()}})


@tool("google_calendar_find_free_slots", "查询 Google 主日历，并返回指定时间段里满足时长的连续空档。",
      parameters({**TIME_FIELDS, "duration_minutes": {"type": "integer", "minimum": 1, "default": 30}}, "start", "end"))
def find_free_slots(ctx: ToolContext, start: str, end: str, duration_minutes: int = 30) -> dict:
    first, last = datetime_range(start, end)
    if duration_minutes < 1:
        raise ToolError("duration_minutes 需要大于 0")
    duration = timedelta(minutes=duration_minutes)
    result = api(ctx, PID, f"{BASE}/freeBusy", method="POST",
                 body={"timeMin": first.isoformat(), "timeMax": last.isoformat(), "items": [{"id": "primary"}]})
    calendars = result.get("calendars") or {}
    calendar = calendars.get("primary") or next(iter(calendars.values()), None)
    if calendar is None or calendar.get("errors"):
        raise ToolError("无法读取 Google 主日历的空闲情况")
    busy = sorted((datetime.fromisoformat(event["start"]), datetime.fromisoformat(event["end"]))
                  for event in calendar.get("busy", []))
    slots = []
    cursor = first
    for busy_start, busy_end in busy:
        if min(busy_start, last) - cursor >= duration:
            slots.append({"start": cursor.isoformat(), "end": min(busy_start, last).isoformat()})
        cursor = max(cursor, busy_end)
    if last - cursor >= duration:
        slots.append({"start": cursor.isoformat(), "end": last.isoformat()})
    return {"slots": slots}
