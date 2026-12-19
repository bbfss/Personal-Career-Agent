"""知识库多维数据表工具：query_wiki_table（只读查询）与 upsert_wiki_table_row（登记/更新记录）。"""

from __future__ import annotations

from typing import Any

from core import wiki_tables
from core.tools import ToolContext, ToolError, tool
from core.workspace_files import Problem


@tool(
    name="query_wiki_table",
    description=(
        "查询知识库中的结构化业务数据表（如登记表、预约表、产品或项目台账等）。"
        "不传 table_id 时列出当前可访问的全部数据表及其范围（per_contact 按联系人隔离 / shared 共享参考）与字段结构；"
        "传入 table_id（优先传表编号）时按关键词或字段条件筛选记录。"
        "对按联系人隔离的表，自动且强制仅返回当前对话联系人的记录；仅返回对当前角色可见的表和字段。"
    ),
    parameters={
        "type": "object",
        "properties": {
            "table_id": {
                "type": "string",
                "description": "数据表编号（优先）或名称；留空则列出全部可用数据表及其字段说明",
            },
            "query": {
                "type": "string",
                "description": "可选，跨字段模糊搜索关键词",
            },
            "filters": {
                "type": "object",
                "description": "可选，按字段精确筛选，如 {\"status\": \"待确认\"}（支持字段编号或中文名）",
            },
            "contact_id": {
                "type": "string",
                "description": "可选，按关联联系人筛选；仅支持当前对话联系人或传 \"current\"，对按联系人隔离的表会自动绑定当前联系人",
            },
            "limit": {
                "type": "integer",
                "minimum": 1,
                "maximum": 50,
                "default": 20,
                "description": "最多返回条数（默认 20）",
            },
        },
        "required": [],
    },
    writes=False,
)
def query_wiki_table(
    ctx: ToolContext,
    table_id: str | None = None,
    query: str | None = None,
    filters: dict[str, Any] | None = None,
    contact_id: str | None = None,
    limit: int = 20,
) -> dict[str, Any]:
    ref = (table_id or "").strip()
    try:
        if not ref:
            tables = wiki_tables.list_tables(ctx.workspace, actor=ctx.actor)
            return {"total": len(tables), "tables": tables}
        raw_cid = (contact_id or "").strip()
        if ctx.actor != "human":
            if raw_cid and raw_cid != "current" and ctx.contact_id and raw_cid != ctx.contact_id:
                raise ToolError("无权按其他联系人编号筛选记录")
            table = wiki_tables.resolve_table(ctx.workspace, ref, actor=ctx.actor)
            if table is None:
                raise ToolError(f"数据表不存在或无权访问：{ref}")
            # per_contact 表强制绑定当前联系人，绝不返回其他联系人记录；shared 表按需可选筛选当前联系人
            if table.get("scope", "per_contact") == "per_contact":
                effective_cid = ctx.contact_id
            else:
                effective_cid = ctx.contact_id if raw_cid in ("current", ctx.contact_id or "") else None
        else:
            effective_cid = ctx.contact_id if raw_cid == "current" else (raw_cid or None)
        return wiki_tables.query_rows(
            ctx.workspace,
            ref,
            actor=ctx.actor,
            query=query or "",
            filters=filters,
            contact_id=effective_cid,
            enforce_scope=(ctx.actor != "human"),
            limit=limit,
        )
    except Problem as exc:
        raise ToolError(str(exc.payload.get("detail") or exc)) from None


@tool(
    name="upsert_wiki_table_row",
    description=(
        "在知识库结构化数据表中为当前对话联系人新增或更新一条记录（如登记信息、记录预约或更新跟进状态）。"
        "写入前若不确定表编号或可写字段名，先调用 query_wiki_table 查看表结构。"
        "严格限制在当前联系人归属记录及已开放可写（write）的字段内操作，不要臆造未核实信息。"
    ),
    parameters={
        "type": "object",
        "properties": {
            "table_id": {
                "type": "string",
                "description": "目标数据表编号（优先）或名称",
            },
            "values": {
                "type": "object",
                "description": "要写入的字段键值对象（支持字段编号或中文名）",
            },
            "row_id": {
                "type": "string",
                "description": "可选，明确指定要更新的记录编号（仅允许更新属于当前联系人的记录）；省略则按 match 或当前联系人匹配，无匹配时新建记录",
            },
            "match": {
                "type": "object",
                "description": "可选，用于在当前联系人记录范围内定位待更新记录的字段条件",
            },
        },
        "required": ["table_id", "values"],
    },
    writes=True,
)
def upsert_wiki_table_row(
    ctx: ToolContext,
    table_id: str,
    values: dict[str, Any],
    row_id: str | None = None,
    match: dict[str, Any] | None = None,
) -> dict[str, Any]:
    ref = (table_id or "").strip()
    if not ref:
        raise ToolError("请提供目标数据表编号或名称")
    if not isinstance(values, dict) or not values:
        raise ToolError("values 不能为空对象")
    cid = ctx.contact_id or None
    try:
        res = wiki_tables.upsert_row(
            ctx.workspace,
            ref,
            values,
            actor=ctx.actor,
            row_id=row_id,
            match=match,
            contact_id=cid,
        )
    except Problem as exc:
        raise ToolError(str(exc.payload.get("detail") or exc)) from None
    if getattr(ctx, "store", None) is not None and hasattr(ctx.store, "publish"):
        ctx.store.publish({"type": "wiki", "table_id": res["table_id"], "table_row": True, "action": "update"})
    return res
