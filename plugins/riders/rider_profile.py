"""骑手档案读写工具：get_rider_profile（只读）与 update_rider_profile（写入，按 clients/_schema.yaml 校验）。"""

from __future__ import annotations

from typing import Any

from core.tools import ToolContext, tool

from .._profile import read_profile, write_profile

@tool(
    name="get_rider_profile",
    description=(
        "读取骑手完整档案，返回全部字段（名称、类型、可选值、是否可改、当前值）和沟通摘要正文。"
        "不确定可写字段名、枚举可选值，或需要查看骑手历史备注正文时调用；已注入上下文的已知基础字段无需重复调用。"
    ),
    parameters={
        "type": "object",
        "properties": {
            "contact_id": {"type": "string", "description": "骑手编号，省略则为当前对话骑手"},
        },
    },
    writes=False,
)
def get_rider_profile(ctx: ToolContext, contact_id: str | None = None) -> dict:
    return read_profile(ctx, contact_id)


@tool(
    name="update_rider_profile",
    description=(
        "更新骑手档案字段。按字段名写回，只能改 editable 为 true 的字段，枚举字段必须取 options 里的值，日期用 YYYY-MM-DD。"
        "骑手明确透露或更正城市、区县、住址、有无电动车、有无健康证、班次等资料时，"
        "必须在本轮回复前用一次 updates 写入所有新事实。例：「我在杭州滨江，有电动车，想跑全职」"
        "写入 city=杭州、district=滨江区、has_ebike=true、shift=全职；没有健康证写 health_cert=false。"
        "推进招聘阶段（stage）、记意向岗位（intended_job，填岗位编号）、约下次跟进时间（next_followup）都用它。"
        "不确定字段名或可选值时先调 get_rider_profile 查看。不要写入骑手没说过的信息。"
    ),
    parameters={
        "type": "object",
        "properties": {
            "updates": {"type": "object", "additionalProperties": True,
                        "description": "要修改的字段及新值，如 {\"stage\": \"待面试\", \"next_followup\": \"2026-11-25\"}"},
            "contact_id": {"type": "string", "description": "骑手编号，省略则为当前对话骑手"},
        },
        "required": ["updates"],
    },
    writes=True,
)
def update_rider_profile(ctx: ToolContext, updates: dict[str, Any] | None = None,
                         contact_id: str | None = None) -> dict:
    return write_profile(ctx, updates, contact_id)
