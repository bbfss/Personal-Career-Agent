"""amap_query：高德 Web 服务 API（地理编码、POI、距离、路线），只用标准库。

另导出 amap_key(ctx) 与 geocode(ctx, address, city=None) 给其他工具复用。
"""

from __future__ import annotations

import json
import os
import urllib.parse
import urllib.request
from typing import Any

from core.tools import ToolContext, ToolError, tool

BASE = "https://restapi.amap.com"
TIMEOUT = 8
_GEO_CACHE: dict[tuple[str, str], tuple[float, float] | None] = {}


def amap_key(ctx: ToolContext) -> str | None:
    if ctx.plugins is not None:
        if not ctx.plugins.enabled("amap"):
            return None
        key = ctx.plugins.config_for("amap").get("api_key")
        if key:
            return key
    return ctx.config.get("amap_key") or os.environ.get("AMAP_KEY") or None


def _get(ctx: ToolContext, path: str, params: dict[str, Any]) -> dict:
    key = amap_key(ctx)
    if not key:
        raise ToolError("未配置高德 key")
    query = {k: v for k, v in params.items() if v not in (None, "")}
    query["key"] = key
    url = f"{BASE}{path}?{urllib.parse.urlencode(query)}"
    try:
        with urllib.request.urlopen(url, timeout=TIMEOUT) as resp:
            data = json.loads(resp.read().decode("utf-8"))
    except ToolError:
        raise
    except Exception as e:  # 网络、超时、非 JSON
        raise ToolError(f"高德接口请求失败：{type(e).__name__}: {e}") from None
    # v3 用 status/info；v4（骑行）用 errcode/errmsg
    if str(data.get("status", "1")) != "1" or data.get("errcode") not in (None, 0, "0"):
        raise ToolError(f"高德接口返回错误：{data.get('info') or data.get('errmsg') or data}")
    return data


def _s(v: Any) -> str:
    """高德空值常返回 []，统一成字符串。"""
    if isinstance(v, list):
        return "".join(map(str, v))
    return "" if v is None else str(v)


def _int(v: Any) -> int | None:
    try:
        return int(float(_s(v)))
    except ValueError:
        return None


def _poi(p: dict) -> dict:
    out = {"name": _s(p.get("name")), "address": _s(p.get("address")), "location": _s(p.get("location")),
           "type": _s(p.get("type")), "district": _s(p.get("adname"))}
    if p.get("distance") not in (None, "", []):
        out["distance_m"] = _int(p.get("distance"))
    if _s(p.get("tel")):
        out["tel"] = _s(p.get("tel"))
    return out


def _need(**kw: Any) -> None:
    missing = [k for k, v in kw.items() if not v]
    if missing:
        raise ToolError(f"缺少参数：{', '.join(missing)}")


def geocode(ctx: ToolContext, address: str, city: str | None = None) -> tuple[float, float] | None:
    """地址 → (lng, lat)；没有 key、查不到或请求失败返回 None。结果缓存在进程内。"""
    if not address or not amap_key(ctx):
        return None
    ck = (address.strip(), (city or "").strip())
    if ck in _GEO_CACHE:
        return _GEO_CACHE[ck]
    try:
        data = _get(ctx, "/v3/geocode/geo", {"address": address, "city": city})
        loc = _s((data.get("geocodes") or [{}])[0].get("location"))
        lng, lat = (float(x) for x in loc.split(","))
        result: tuple[float, float] | None = (lng, lat)
    except (ToolError, ValueError, IndexError):
        result = None
    _GEO_CACHE[ck] = result
    return result


def _route(ctx: ToolContext, mode: str, origin: str, destination: str, city: str | None) -> dict:
    if mode == "transit":
        _need(city=city)
        data = _get(ctx, "/v3/direction/transit/integrated",
                    {"origin": origin, "destination": destination, "city": city, "cityd": city})
        route = data.get("route") or {}
        plans = []
        for t in (route.get("transits") or [])[:3]:
            lines = []
            for seg in t.get("segments") or []:
                for bl in ((seg.get("bus") or {}).get("buslines") or [])[:1]:
                    lines.append(_s(bl.get("name")))
                rail = seg.get("railway") or {}
                if _s(rail.get("name")):
                    lines.append(_s(rail.get("name")))
            plans.append({"duration_min": round((_int(t.get("duration")) or 0) / 60),
                          "walking_m": _int(t.get("walking_distance")),
                          "cost_yuan": _s(t.get("cost")) or None, "lines": lines})
        return {"mode": mode, "distance_m": _int(route.get("distance")), "plans": plans}

    path = {"walking": "/v3/direction/walking", "driving": "/v3/direction/driving",
            "bicycling": "/v4/direction/bicycling"}.get(mode)
    if not path:
        raise ToolError("mode 只能是 walking / bicycling / driving / transit")
    data = _get(ctx, path, {"origin": origin, "destination": destination})
    paths = (data.get("data") or {}).get("paths") if mode == "bicycling" else (data.get("route") or {}).get("paths")
    if not paths:
        raise ToolError("没有找到路线")
    p = paths[0]
    out = {"mode": mode, "distance_m": _int(p.get("distance")),
           "duration_min": round((_int(p.get("duration")) or 0) / 60),
           "steps": [_s(s.get("instruction")) for s in (p.get("steps") or [])[:8]]}
    if mode == "driving" and _s((data.get("route") or {}).get("taxi_cost")):
        out["taxi_cost_yuan"] = _s(data["route"]["taxi_cost"])
    return out


@tool(
    name="amap_query",
    description=(
        "调用高德地图查询地址、周边和通勤。用于：把骑手说的地址转成坐标（geocode）、坐标转地址（reverse_geocode）、"
        "搜某地点或站点（search_poi）、查某坐标周边（around，如附近的地铁站、电动车维修点）、"
        "算两地距离（distance）、规划通勤路线和时长（route）。"
        "需要比较多个地点的距离或规划路线时，先用 search_wiki 查出各地点的地址或坐标，再填入本工具（geocode / distance / route）计算。"
        "坐标格式均为 '经度,纬度'，如 '120.1551,30.2741'。"
    ),
    parameters={
        "type": "object",
        "properties": {
            "action": {"type": "string",
                       "enum": ["geocode", "reverse_geocode", "search_poi", "around", "distance", "route"]},
            "address": {"type": "string", "description": "geocode：结构化或口语地址"},
            "city": {"type": "string", "description": "城市名，geocode / search_poi 可选，route 的 transit 必填"},
            "location": {"type": "string", "description": "reverse_geocode / around：'经度,纬度'"},
            "keywords": {"type": "string", "description": "search_poi 必填、around 可选：如“地铁站”"},
            "types": {"type": "string", "description": "search_poi：高德 POI 类型码，可选"},
            "radius": {"type": "integer", "description": "around：半径米，默认 1000，最大 50000"},
            "origins": {"type": "string", "description": "distance：起点坐标，多个用 | 分隔"},
            "destination": {"type": "string", "description": "distance / route：终点坐标"},
            "type": {"type": "integer", "enum": [0, 1, 3], "default": 1,
                     "description": "distance：1 驾车，0 直线，3 步行"},
            "mode": {"type": "string", "enum": ["walking", "bicycling", "driving", "transit"],
                     "description": "route：出行方式"},
            "origin": {"type": "string", "description": "route：起点坐标"},
        },
        "required": ["action"],
    },
)
def amap_query(ctx: ToolContext, action: str, address: str | None = None, city: str | None = None,
               location: str | None = None, keywords: str | None = None, types: str | None = None,
               radius: int | None = None, origins: str | None = None, destination: str | None = None,
               type: int = 1, mode: str | None = None, origin: str | None = None) -> dict:
    if not amap_key(ctx):
        raise ToolError("未配置高德 key")
    if action == "geocode":
        _need(address=address)
        data = _get(ctx, "/v3/geocode/geo", {"address": address, "city": city})
        return {"results": [{"formatted_address": _s(g.get("formatted_address")), "province": _s(g.get("province")),
                             "city": _s(g.get("city")), "district": _s(g.get("district")),
                             "location": _s(g.get("location")), "level": _s(g.get("level"))}
                            for g in (data.get("geocodes") or [])[:5]]}
    if action == "reverse_geocode":
        _need(location=location)
        rg = _get(ctx, "/v3/geocode/regeo", {"location": location, "extensions": "base"}).get("regeocode") or {}
        ac = rg.get("addressComponent") or {}
        return {"formatted_address": _s(rg.get("formatted_address")), "province": _s(ac.get("province")),
                "city": _s(ac.get("city")) or _s(ac.get("province")), "district": _s(ac.get("district")),
                "township": _s(ac.get("township"))}
    if action == "search_poi":
        _need(keywords=keywords)
        data = _get(ctx, "/v3/place/text", {"keywords": keywords, "city": city, "types": types,
                                            "citylimit": "true" if city else None, "offset": 10})
        return {"pois": [_poi(p) for p in (data.get("pois") or [])[:10]]}
    if action == "around":
        _need(location=location)
        data = _get(ctx, "/v3/place/around", {"location": location, "keywords": keywords,
                                              "radius": min(int(radius or 1000), 50000),
                                              "sortrule": "distance", "offset": 10})
        return {"pois": [_poi(p) for p in (data.get("pois") or [])[:10]]}
    if action == "distance":
        _need(origins=origins, destination=destination)
        if type not in (0, 1, 3):
            raise ToolError("type 只能是 1（驾车）/ 0（直线）/ 3（步行）")
        data = _get(ctx, "/v3/distance", {"origins": origins, "destination": destination, "type": type})
        return {"results": [{"origin_index": _int(r.get("origin_id")), "distance_m": _int(r.get("distance")),
                             "distance_km": round((_int(r.get("distance")) or 0) / 1000, 2),
                             "duration_min": round((_int(r.get("duration")) or 0) / 60)}
                            for r in data.get("results") or []]}
    if action == "route":
        _need(mode=mode, origin=origin, destination=destination)
        return _route(ctx, mode, origin, destination, city)
    raise ToolError("action 只能是 geocode / reverse_geocode / search_poi / around / distance / route")
