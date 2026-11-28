import shutil
import sys
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from core.channels_adapter import WebChannel  # noqa: E402
from core.store import Store  # noqa: E402
from core.tools import ToolContext, call_tool, load_tools  # noqa: E402
from core.workspace import Workspace  # noqa: E402
from plugins.amap import amap_query  # noqa: E402


@pytest.fixture
def ctx(tmp_path):
    ws_root = tmp_path / "workspace"
    shutil.copytree(ROOT / "examples" / "workspace", ws_root)
    workspace = Workspace(ws_root)
    store = Store(":memory:")
    tools = load_tools()
    assert tools["schedule_interview"].writes and tools["send_map_location"].writes
    return ToolContext(workspace, store, {"web": WebChannel(store, workspace)}, contact_id="demo-r001")


def test_schedule_interview_records_followup_and_body_once(ctx):
    events = []
    ctx.store.subscribe(events.append)
    args = {"date": "2026-12-03", "time": "09:30", "location": "演示站点"}
    response = call_tool(ctx, "schedule_interview", args)
    assert response == {"ok": True, "result": {
        "contact_id": "demo-r001", "recorded_in": "local_profile",
        "interview_at": "2026-12-03 09:30", "interview_location": "演示站点", "next_followup": "2026-12-03",
    }}
    doc = ctx.workspace.client("demo-r001")
    assert doc.meta["interview_at"] == "2026-12-03 09:30"
    assert doc.meta["interview_location"] == "演示站点"
    assert doc.meta["next_followup"] == "2026-12-03"
    assert "面试或到站时间：None → 2026-12-03 09:30" in doc.body
    assert "面试或到站地点：None → 演示站点" in doc.body
    assert any({"type": "contact", "contact_id": "demo-r001"}.items() <= ev.items() for ev in events)
    assert call_tool(ctx, "schedule_interview", args) == response
    assert ctx.workspace.client("demo-r001").body == doc.body

    revised = call_tool(ctx, "schedule_interview", {**args, "date": "2026-12-04", "time": "下午"})
    assert revised["ok"] and revised["result"]["interview_at"] == "2026-12-04 下午"
    assert "2026-12-03 09:30 → 2026-12-04 下午" in ctx.workspace.client("demo-r001").body


@pytest.mark.parametrize(("changes", "error"), [
    ({"date": "2026-02-30"}, "有效日期"),
    ({"date": "20261203"}, "有效日期"),
    ({"time": "25:30"}, "time"),
    ({"location": "   "}, "预约地点"),
    ({"contact_id": "missing-rider"}, "档案不存在"),
])
def test_schedule_interview_rejects_invalid_appointment(ctx, changes, error):
    ctx.actor = "human"
    path = ctx.workspace.client_path("demo-r001")
    before = path.read_bytes()
    args = {"date": "2026-12-03", "location": "演示站点", **changes}
    response = call_tool(ctx, "schedule_interview", args)
    assert not response["ok"] and error in response["error"]
    assert path.read_bytes() == before


def test_send_map_location_creates_local_message(ctx):
    ctx.store.ensure_conversation("demo-r001", channel="wechat")
    ctx.channels["web"].meta = {"agent_id": "demo-agent"}
    response = call_tool(ctx, "send_map_location", {"job_id": "hz-sc-002"})
    assert response["ok"], response
    result = response["result"]
    assert result["delivery"] == "local" and result["channel"] == "wechat"
    message, = ctx.store.messages("demo-r001")
    assert message["id"] == result["message_id"]
    assert message["kind"] == "location" and message["role"] == "agent"
    assert message["meta"]["job_id"] == "hz-sc-002"
    assert message["meta"]["agent_id"] == "demo-agent"
    assert message["meta"]["address"] in message["text"]
    assert result["map_url"] in message["text"]
    link = urlsplit(result["map_url"])
    assert link.netloc == "uri.amap.com" and link.path == "/marker"
    assert parse_qs(link.query)["position"] == [
        f"{message['meta']['longitude']},{message['meta']['latitude']}"
    ]


def test_send_map_location_uses_channel_hook_and_geocode(ctx, monkeypatch):
    class LocationChannel:
        def __init__(self):
            self.calls = []

        def send_location(self, contact_id, **location):
            self.calls.append((contact_id, location))

    channel = LocationChannel()
    ctx.channels["wechat"] = channel
    ctx.store.ensure_conversation("demo-r001", channel="wechat")
    job = next(job for job in ctx.workspace.jobs() if job.id == "sh-xh-005")
    seen = []

    def geocode(_ctx, address, city):
        seen.append((address, city))
        return 120.2, 30.1

    monkeypatch.setattr(amap_query, "geocode", geocode)
    response = call_tool(ctx, "send_map_location", {"job_id": job.id})
    assert response["ok"] and response["result"]["delivery"] == "channel"
    assert seen == [(job.meta["address"], job.meta["city"])]
    assert channel.calls == [("demo-r001", {
        "title": job.meta["company"], "address": job.meta["address"], "longitude": 120.2, "latitude": 30.1,
    })]
    assert ctx.store.messages("demo-r001") == []


@pytest.mark.parametrize(("job_id", "error"), [("missing-job", "岗位不存在"), ("sh-xh-005", "缺少有效坐标")])
def test_send_map_location_rejects_unknown_or_unlocated_job(ctx, monkeypatch, job_id, error):
    monkeypatch.setattr(amap_query, "geocode", lambda *_: None)
    response = call_tool(ctx, "send_map_location", {"job_id": job_id})
    assert not response["ok"] and error in response["error"]
    assert not ctx.store.conversations()
