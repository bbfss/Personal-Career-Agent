"""check_job_available：筛选在招且还有名额的岗位，可按离骑手的距离排序。"""

from __future__ import annotations

import math
import re
from typing import Any

from core.tools import ToolContext, tool
from core.workspace import Doc

from ..amap import amap_query
from .._common import jsonable

_FACT_COMMENT = re.compile(r"<!--\s*/?fact:[^>]*?-->")
_MAX_DETAIL_CHARS = 800
_DETAIL_ITEM_CAP = 5
_UNAVAILABLE_DETAIL_CAP = 3


def haversine_km(a: tuple[float, float], b: tuple[float, float]) -> float:
    lng1, lat1, lng2, lat2 = map(math.radians, (*a, *b))
    h = math.sin((lat2 - lat1) / 2) ** 2 + math.cos(lat1) * math.cos(lat2) * math.sin((lng2 - lng1) / 2) ** 2
    return 6371.0088 * 2 * math.asin(math.sqrt(h))


def _parse_loc(v: Any) -> tuple[float, float] | None:
    try:
        lng, lat = (float(x) for x in str(v).split(","))
        return lng, lat
    except (ValueError, TypeError):
        return None


def _as_list(v: Any) -> list[str]:
    if v in (None, ""):
        return []
    return [str(x) for x in v] if isinstance(v, list) else [str(v)]


def _remaining(m: dict) -> int | None:
    """剩余名额；headcount 为空表示名额待确认，返回 None（仍视为在招）。"""
    if m.get("headcount") in (None, ""):
        return None
    try:
        return int(m.get("headcount") or 0) - int(m.get("filled") or 0)
    except (TypeError, ValueError):
        return None


def _unavailable_reason(m: dict) -> str | None:
    if str(m.get("status", "open")) != "open":
        return f"岗位状态为 {m.get('status')}，暂不招人"
    left = _remaining(m)
    if left is not None and left <= 0:
        return "岗位已招满"
    return None


def _match(job: Doc, city, district, keyword, shift) -> bool:
    m = job.meta
    if city and city not in str(m.get("city", "")) and str(m.get("city", "")) not in city:
        return False
    if district and district not in str(m.get("district", "")) and str(m.get("district", "")) not in district:
        return False
    if shift and shift != "不限":
        shifts = _as_list(m.get("shift")) + _as_list(m.get("tags"))
        if not any(shift in s for s in shifts):
            return False
    if keyword:
        hay = " ".join([str(m.get(k, "")) for k in ("title", "company", "address", "salary")]
                       + _as_list(m.get("tags")) + _as_list(m.get("requirements")) + [job.body])
        if not all(k in hay for k in keyword.split()):
            return False
    return True


def _job_details(job: Doc, actor: str = "agent") -> str:
    body = _FACT_COMMENT.sub("", job.body) if actor == "agent" else job.body
    body = body.strip()
    if len(body) > _MAX_DETAIL_CHARS:
        return body[:_MAX_DETAIL_CHARS].rstrip() + "…"
    return body


def _summary(job: Doc, *, actor: str = "agent", include_details: bool = False) -> dict:
    m = job.meta
    data = {
        "id": job.id, "title": m.get("title"), "company": m.get("company"), "city": m.get("city"),
        "district": m.get("district"), "address": m.get("address"), "salary": m.get("salary"),
        "shift": m.get("shift"), "requirements": m.get("requirements"), "tags": m.get("tags"),
        "remaining": _remaining(m),
        "quota": "名额待确认，推荐前需和站点核实" if _remaining(m) is None else None,
        "path": job.path.relative_to(job.path.parents[1]).as_posix(),
    }
    if include_details:
        details = _job_details(job, actor)
        if details:
            data["details"] = details
    return jsonable(data)


@tool(
    name="check_job_available",
    description=(
        "查当前还在招、且仍有名额的岗位，一次返回剩余名额、基本要求与岗位正文详情（details，含薪资构成、租车/宿舍福利、面试流程等）；给了骑手位置 near 时按直线距离从近到远排序。"
        "若命中已招满或暂停的岗位，也会在 unavailable 里直接返回状态与原因，不必再重复检索确认。"
        "骑手问“附近有没有活”“还招不招人”“XX 站还有名额吗”，或你准备给他推荐岗位前，用它一次拿齐名额、地址与核心细节，不要推荐已招满或暂停的岗位。"
        "返回结果已包含该岗位的 details 正文时，不要为同一岗位重复调用 search_wiki；只有 details 被截断或需查非岗位类通用政策时再调用 search_wiki。"
        "距离是直线距离，不是通勤距离；需要通勤时长用 amap_query 的 route。"
    ),
    parameters={
        "type": "object",
        "properties": {
            "job_id": {"type": "string", "description": "只查这个岗位编号"},
            "city": {"type": "string", "description": "城市，如“杭州”"},
            "district": {"type": "string", "description": "区县，如“西湖区”"},
            "keyword": {"type": "string", "description": "岗位名称、站点、标签或正文里的关键词，空格分隔需全部命中"},
            "near": {"type": "string", "description": "骑手的住址或常驻位置文字，如“杭州东站附近”"},
            "max_km": {"type": "number", "description": "只保留直线距离不超过多少公里的岗位（需要 near）"},
            "shift": {"type": "string", "description": "班次：全职 / 兼职 / 早班 / 晚班 / 不限"},
            "limit": {"type": "integer", "minimum": 1, "maximum": 50, "default": 5},
        },
    },
)
def check_job_available(ctx: ToolContext, job_id: str | None = None, city: str | None = None,
                        district: str | None = None, keyword: str | None = None, near: str | None = None,
                        max_km: float | None = None, shift: str | None = None, limit: int = 5) -> dict:
    jobs = ctx.workspace.jobs(actor=ctx.actor)
    if not jobs:
        return {
            "jobs": [],
            "total": 0,
            "catalog_empty": True,
            "catalog": "jobs",
            "note": "当前工作区尚未录入任何岗位文档，请勿继续重复检索岗位，直接依据已有知识库答复或说明需核实。",
        }
    notes: list[str] = []
    if job_id:
        jobs = [j for j in jobs if j.id == job_id]
        if not jobs:
            return {"jobs": [], "total": 0, "note": f"没有编号为 {job_id} 的岗位"}
        reason = _unavailable_reason(jobs[0].meta)
        if reason:
            return {
                "jobs": [],
                "total": 0,
                "unavailable": [{
                    **_summary(jobs[0], actor=ctx.actor, include_details=True),
                    "status": str(jobs[0].meta.get("status", "open")),
                    "reason": reason,
                }],
                "note": f"{job_id}：{reason}",
            }

    matched = [j for j in jobs if _match(j, city, district, keyword, shift)]
    hits = [j for j in matched if _unavailable_reason(j.meta) is None]
    unavailable_docs = [j for j in matched if _unavailable_reason(j.meta) is not None]
    unavailable = [
        {
            **_summary(j, actor=ctx.actor, include_details=(idx < _UNAVAILABLE_DETAIL_CAP)),
            "status": str(j.meta.get("status", "open")),
            "reason": _unavailable_reason(j.meta),
        }
        for idx, j in enumerate(unavailable_docs[:5])
    ]
    doc_by_id = {j.id: j for j in hits}
    items = [_summary(j, actor=ctx.actor) for j in hits]

    if near:
        origin = None
        if not amap_query.amap_key(ctx):
            notes.append("未配置高德 key，无法计算距离，结果未按距离排序")
        else:
            origin = amap_query.geocode(ctx, near, city)
            if origin is None:
                notes.append(f"无法定位“{near}”，结果未按距离排序；可请骑手说得更具体（如小区或地铁站名）")
        if origin is not None:
            missing = 0
            for job, item in zip(hits, items):
                loc = _parse_loc(job.meta.get("location"))
                if loc is None and job.meta.get("address"):
                    loc = amap_query.geocode(ctx, str(job.meta["address"]), str(job.meta.get("city") or "") or None)
                if loc is None:
                    missing += 1
                    item["distance_km"] = None
                else:
                    item["distance_km"] = round(haversine_km(origin, loc), 1)
            if max_km is not None:
                items = [i for i in items if i["distance_km"] is not None and i["distance_km"] <= float(max_km)]
            items.sort(key=lambda i: (i["distance_km"] is None, i["distance_km"] or 0))
            if missing:
                notes.append(f"{missing} 个岗位缺少坐标，未算距离" + ("，已被 max_km 过滤" if max_km is not None else "，排在最后"))
    elif max_km is not None:
        notes.append("max_km 需要同时提供 near，已忽略")

    total = len(items)
    returned = items[:max(1, int(limit))]
    for item in returned[:_DETAIL_ITEM_CAP]:
        doc = doc_by_id.get(item["id"])
        if doc is not None:
            details = _job_details(doc, ctx.actor)
            if details:
                item["details"] = details
    out: dict[str, Any] = {"jobs": returned, "total": total}
    if unavailable:
        out["unavailable"] = unavailable
    if total == 0:
        if unavailable:
            reasons = "；".join(f"{u['title'] or u['id']}（{u['reason']}）" for u in unavailable[:3])
            notes.append(f"命中岗位当前均不可招：{reasons}")
        else:
            notes.append("没有符合条件且仍有名额的岗位，可放宽城市、区县或班次条件")
    if notes:
        out["note"] = "；".join(notes)
    return out
