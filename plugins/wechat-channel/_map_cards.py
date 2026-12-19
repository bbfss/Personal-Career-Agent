"""Opt-in, per-account GeWe card transport. MimicWX itself only sends text/files."""
from __future__ import annotations

import math
import re
from typing import Any
from urllib.parse import urlencode, urlsplit
from xml.etree import ElementTree as ET

import httpx

from core.channels_adapter import ChannelDeliveryError, ChannelError, DeliveryReceipt

TEXT = "text_link"
AMAP = "amap_link_card"
PIN = "wechat_location"


def mode(config: dict) -> str:
    return str(config.get("map_delivery_mode") or TEXT)


def validate(config: dict, accounts: list[dict], account_id: str) -> None:
    style = mode(config)
    if style == TEXT:
        return
    if style not in (AMAP, PIN):
        raise ChannelError("未知的微信地图投递方式")
    if config.get("connection_mode") == "home_bridge":
        raise ChannelError("桌面桥只有会话显示名，不能用于 GeWe 原生地图卡片")
    origin = str(config.get("gewe_api_origin") or "").strip()
    try:
        url = urlsplit(origin)
        valid = (url.scheme == "https" and bool(url.hostname) and url.path in ("", "/")
                 and not url.username and not url.password and not url.query and not url.fragment)
        _ = url.port  # also reject malformed ports
    except ValueError:
        valid = False
    if not valid:
        raise ChannelError("请填写可信 GeWe 服务的 HTTPS 根地址，不含路径、凭据或查询参数")
    app_id = str(config.get("gewe_app_id") or "").strip()
    if not app_id or not str(config.get("gewe_token") or "").strip():
        raise ChannelError("原生地图卡片需要此微信账号自己的 GeWe App ID 和 Token")
    if any(a.get("id") != account_id and a.get("driver") == "wechat-channel"
           and str((a.get("config") or {}).get("gewe_app_id") or "").strip() == app_id for a in accounts):
        raise ChannelError("这个 GeWe App ID 已绑定另一个微信渠道账号")


def _post(url: str, **kwargs) -> httpx.Response:
    # Separate from MimicWX cookies/credentials; never follow a redirect carrying this token.
    with httpx.Client(timeout=20.0, follow_redirects=False, trust_env=False) as client:
        return client.post(url, **kwargs)


def send(config: dict, target: dict, *, title: str, address: str, longitude: float,
         latitude: float) -> DeliveryReceipt:
    style = mode(config)
    if style not in (AMAP, PIN):
        raise ChannelDeliveryError("未启用原生地图卡片")
    try:
        validate(config, [], "")
    except ChannelError as exc:
        raise ChannelDeliveryError(str(exc)) from exc
    meta = target.get("meta") or {}
    peer = str(meta.get("wechat_conversation_id") or "")
    # A bridge display name, changing remark, or the sender of a group event is not a peer ID.
    if (meta.get("wechat_delivery") == "home_bridge" or peer != target.get("external_chat_id")
            or not re.fullmatch(r"(?:wxid_[A-Za-z0-9_-]+|[0-9]+@chatroom)", peer)):
        raise ChannelDeliveryError("缺少已绑定的微信会话 ID，不能按显示名或群成员发送卡片")
    if not all(math.isfinite(n) and abs(n) <= limit for n, limit in ((longitude, 180), (latitude, 90))):
        raise ChannelDeliveryError("地图坐标无效")
    body: dict[str, Any] = {"appId": str(config["gewe_app_id"]).strip(), "toWxid": peer}
    if style == AMAP:
        path, receipt_type = "postLink", 5
        query = urlencode({"position": f"{longitude},{latitude}", "name": title})
        body.update(title=title, desc=address or title, linkUrl=f"https://uri.amap.com/marker?{query}",
                    thumbUrl="https://webapi.amap.com/theme/v1.3/markers/n/mark_b.png")
    else:
        path, receipt_type = "postLocation", 48
        element = ET.Element("msg")
        ET.SubElement(element, "location", x=f"{latitude:.7f}", y=f"{longitude:.7f}",
                      scale="15", label=address or title, maptype="0", poiname=title)
        body["content"] = ET.tostring(element, encoding="unicode")
    try:
        response = _post(f"{str(config['gewe_api_origin']).strip().rstrip('/')}/gewe/v2/api/message/{path}",
                         headers={"X-GEWE-TOKEN": str(config["gewe_token"]).strip()}, json=body)
        response.raise_for_status()
        data = response.json()
    except (httpx.HTTPError, ValueError):
        raise ChannelDeliveryError("GeWe 未确认本次地图发送；请核对微信会话，未重试或补发链接") from None
    rec = data.get("data") if isinstance(data, dict) else None
    if (not isinstance(rec, dict) or str(data.get("ret")) != "200" or rec.get("toWxid") != peer
            or str(rec.get("type")) != str(receipt_type)
            or not re.fullmatch(r"[1-9][0-9]*", str(rec.get("newMsgId") or ""))):
        raise ChannelDeliveryError("GeWe 未返回匹配此会话、类型及消息 ID 的成功回执；未重试或补发链接")
    return DeliveryReceipt(ok=True, delivery="gewe", external_msg_id=str(rec["newMsgId"]),
                           meta={"conversation_id": peer, "location_format": style})
