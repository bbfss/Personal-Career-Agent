"""生成结构化地图定位（支持按岗位编号或通用地点/地址/坐标），并按会话渠道发送或记录。"""

from __future__ import annotations

import math
from urllib.parse import urlencode

from core.prompt.prompt_data import contact_noun
from core.tools import ToolContext, ToolError, tool

from ..amap import amap_query
from .._common import resolve_cid


def _parse_loc(v) -> tuple[float, float] | None:
    try:
        lng, lat = (float(x) for x in str(v).split(","))
        return lng, lat
    except (ValueError, TypeError):
        return None


@tool(
    name="send_map_location",
    description=(
        "向对方发送结构化地图定位卡片（如站点、门店或约定地点）。"
        "先通过 search_wiki 查出地点名称、地址、坐标或岗位编号，再按需传入 job_id，或直接填写 title + address（可配 city）或经纬度 longitude/latitude。"
        "查距离或通勤路线用 amap_query，询问对方位置用 send_message。"
        "有支持定位的渠道时发送原生位置消息，自带的控制台将地址和地图链接写入本地会话。"
        "按返回的 delivery 区分本地记录和渠道发送。"
    ),
    parameters={
        "type": "object",
        "properties": {
            "job_id": {"type": "string", "description": "可选，知识库里已核实的岗位编号（传入时自动读取该岗位的名称、地址与坐标）"},
            "title": {"type": "string", "description": "地点名称（未传 job_id 时必填，如站点名、门店名或地标）"},
            "address": {"type": "string", "description": "详细地址；未传经纬度时将通过高德地图解析坐标"},
            "city": {"type": "string", "description": "可选，所在城市，用于提高地址解析准确度"},
            "longitude": {"type": "number", "description": "可选，经度（-180 到 180），与 latitude 成对传入时跳过地址解析"},
            "latitude": {"type": "number", "description": "可选，纬度（-90 到 90），与 longitude 成对传入时跳过地址解析"},
            "contact_id": {"type": "string", "description": "联系人编号，省略则为当前对话对象"},
        },
        "required": [],
    },
    writes=True,
)
def send_map_location(
    ctx: ToolContext,
    job_id: str | None = None,
    *,
    title: str | None = None,
    address: str | None = None,
    city: str | None = None,
    longitude: float | None = None,
    latitude: float | None = None,
    contact_id: str | None = None,
) -> dict:
    cid = resolve_cid(ctx, contact_id)
    subject = contact_noun(ctx.workspace.preset)
    job = None
    resolved_job_id: str | None = None

    if job_id is not None and str(job_id).strip():
        resolved_job_id = str(job_id).strip()
        job = next((j for j in ctx.workspace.jobs(actor=ctx.actor) if j.id == resolved_job_id), None)
        if job is None:
            raise ToolError(f"岗位不存在：{resolved_job_id}")
        loc_title = str(job.meta.get("company") or job.meta.get("title") or job.id)
        loc_address = str(job.meta.get("address") or "").strip()
        coordinates = _parse_loc(job.meta.get("location"))
        if not _valid_coordinates(coordinates) and loc_address:
            coordinates = amap_query.geocode(ctx, loc_address, job.meta.get("city"))
        if not _valid_coordinates(coordinates):
            raise ToolError("岗位缺少有效坐标，无法生成定位，请核对岗位地址或高德配置")
    else:
        loc_title = str(title or "").strip()
        loc_address = str(address or "").strip()
        if not loc_title:
            if loc_address:
                loc_title = loc_address
            else:
                raise ToolError("请提供地点名称（title），并传入经纬度或详细地址（address）")
        coordinates = None
        if longitude is not None or latitude is not None:
            if (
                longitude is None
                or latitude is None
                or isinstance(longitude, bool)
                or isinstance(latitude, bool)
            ):
                raise ToolError("经度（longitude）和纬度（latitude）必须成对提供且为数字")
            try:
                lon, lat = float(longitude), float(latitude)
            except (TypeError, ValueError):
                raise ToolError("经度（longitude）和纬度（latitude）必须是有效数字")
            if not (math.isfinite(lon) and math.isfinite(lat)):
                raise ToolError("经度（longitude）和纬度（latitude）必须是有限数字")
            coordinates = (lon, lat)
        elif loc_address:
            coordinates = amap_query.geocode(ctx, loc_address, str(city or "").strip() or None)
        if not _valid_coordinates(coordinates):
            raise ToolError("缺少有效坐标，无法生成定位，请提供经纬度或核对地址与高德配置")

    conversation = ctx.store.conversation(cid)
    channel_account_id = ""
    if conversation is None:
        contact = ctx.workspace.client(cid)
        if contact is None:
            raise ToolError(f"{subject}档案不存在：{cid}")
        channel_name = str(contact.meta.get("channel") or "web")
    else:
        channel_name = conversation["channel"]
        channel_account_id = str(conversation.get("channel_account_id") or "").strip()

    lon, lat = coordinates
    location = {"title": loc_title, "address": loc_address, "longitude": lon, "latitude": lat}
    query = urlencode({"position": f"{lon},{lat}", "name": loc_title})
    map_url = f"https://uri.amap.com/marker?{query}"

    if channel_account_id and channel_account_id != "web":
        channel = ctx.channels.get(channel_account_id)
        if channel is None:
            raise ToolError(f"渠道账号不可用或未连接：{channel_account_id}")
    else:
        channel = ctx.channels.get(channel_name)
    send_location = getattr(channel, "send_location", None)
    result: dict = {"contact_id": cid, "channel": channel_name, "map_url": map_url}
    if resolved_job_id is not None:
        result["job_id"] = resolved_job_id
    else:
        result["title"] = loc_title
    if channel_account_id and channel_account_id != "web":
        result["account_id"] = channel_account_id
    if callable(send_location):
        sent_msg = send_location(cid, **location)
        if sent_msg == {} or sent_msg is False:
            raise ToolError("会话负责人或轮次已变更，定位未发送")
        return {**result, "delivery": "channel"}

    ctx.store.ensure_conversation(cid, channel=channel_name)
    text = "\n".join(part for part in (loc_title, loc_address, map_url) if part)
    channel_meta = getattr(ctx.channels.get("web"), "meta", {})
    msg_meta = {**channel_meta, **location, "map_url": map_url, "delivery": "local"}
    if resolved_job_id is not None:
        msg_meta["job_id"] = resolved_job_id
    message = ctx.store.add_message(
        cid, ctx.actor, text, kind="location",
        meta=msg_meta,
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
