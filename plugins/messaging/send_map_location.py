"""从岗位资料生成结构化定位，并按会话渠道发送或记录。"""

from __future__ import annotations

from urllib.parse import urlencode

from core.tools import ToolContext, ToolError, tool

from ..amap import amap_query
from .._common import resolve_cid
from ..riders.check_job_available import _parse_loc


@tool(
    name="send_map_location",
    description=(
        "向骑手推荐在招站点或骑手问站点位置时，按岗位编号发送结构化地图定位。"
        "先通过 check_job_available 或 search_wiki 核实岗位。查地址或路线用 amap_query，询问骑手位置用 send_message。"
        "按 delivery 区分本地记录和渠道发送；微信的 location_format 为 text_link 时仅发送了文字链接，"
        "amap_link_card 是可打开高德的链接卡片，wechat_location 是微信原生定位。不要把文字链接称为卡片。"
    ),
    parameters={
        "type": "object",
        "properties": {
            "job_id": {"type": "string", "description": "工作区里已核实的岗位编号"},
            "contact_id": {"type": "string", "description": "骑手编号，省略则为当前对话骑手"},
        },
        "required": ["job_id"],
    },
    writes=True,
)
def send_map_location(ctx: ToolContext, job_id: str, contact_id: str | None = None) -> dict:
    cid = resolve_cid(ctx, contact_id)
    job = next((job for job in ctx.workspace.jobs(actor=ctx.actor) if job.id == job_id), None)
    if job is None:
        raise ToolError(f"岗位不存在：{job_id}")

    conversation = ctx.store.conversation(cid)
    channel_account_id = ""
    if conversation is None:
        contact = ctx.workspace.client(cid)
        if contact is None:
            raise ToolError(f"骑手档案不存在：{cid}")
        channel_name = str(contact.meta.get("channel") or "web")
    else:
        channel_name = conversation["channel"]
        channel_account_id = str(conversation.get("channel_account_id") or "").strip()

    title = str(job.meta.get("company") or job.meta.get("title") or job.id)
    address = str(job.meta.get("address") or "").strip()
    coordinates = _parse_loc(job.meta.get("location"))
    if not _valid_coordinates(coordinates) and address:
        coordinates = amap_query.geocode(ctx, address, job.meta.get("city"))
    if not _valid_coordinates(coordinates):
        raise ToolError("岗位缺少有效坐标，无法生成定位，请核对岗位地址或高德配置")
    longitude, latitude = coordinates
    location = {"title": title, "address": address, "longitude": longitude, "latitude": latitude}
    query = urlencode({"position": f"{longitude},{latitude}", "name": title})
    map_url = f"https://uri.amap.com/marker?{query}"

    if channel_account_id and channel_account_id != "web":
        channel = ctx.channels.get(channel_account_id)
        if channel is None:
            raise ToolError(f"渠道账号不可用或未连接：{channel_account_id}")
    else:
        channel = ctx.channels.get(channel_name)
    send_location = getattr(channel, "send_location", None)
    result = {"contact_id": cid, "job_id": job.id, "channel": channel_name, "map_url": map_url}
    if channel_account_id and channel_account_id != "web":
        result["account_id"] = channel_account_id
    if callable(send_location):
        sent_msg = send_location(cid, **location)
        if sent_msg == {} or sent_msg is False:
            raise ToolError("会话负责人或轮次已变更，定位未发送")
        meta = (sent_msg.get("meta") or {}) if isinstance(sent_msg, dict) else {}
        return {**result, "delivery": "channel",
                **({"location_format": meta["location_format"]} if "location_format" in meta else {})}

    ctx.store.ensure_conversation(cid, channel=channel_name)
    text = "\n".join(part for part in (title, address, map_url) if part)
    channel_meta = getattr(ctx.channels.get("web"), "meta", {})
    message = ctx.store.add_message(
        cid, ctx.actor, text, kind="location",
        meta={**channel_meta, **location, "job_id": job.id, "map_url": map_url, "delivery": "local"},
        turn_version=ctx.turn_version,
    )
    if not message:
        raise ToolError("会话负责人已变更")
    return {**result, "delivery": "local", "message_id": message["id"]}


def _valid_coordinates(coordinates: tuple[float, float] | None) -> bool:
    if coordinates is None:
        return False
    longitude, latitude = coordinates
    return -180 <= longitude <= 180 and -90 <= latitude <= 90
