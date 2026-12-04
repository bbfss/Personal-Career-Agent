"""send_file：把 workspace/files/ 里的文件发给骑手；不传 path 时列出可发送文件。"""

from __future__ import annotations

from core.tools import ToolContext, ToolError, tool

from .._common import resolve_cid


def list_files(ctx: ToolContext) -> list[dict]:
    root = ctx.workspace.files_dir
    if not root.exists():
        return []
    return [{"path": p.relative_to(root).as_posix(), "name": p.name, "size": p.stat().st_size}
            for p in sorted(root.rglob("*")) if p.is_file() and not p.name.startswith(".")]


@tool(
    name="send_file",
    description=(
        "给骑手发送资料文件（入职须知、岗位一览等），只能发可发送目录里的文件。"
        "不确定有哪些文件时，先不带 path 调用一次，会返回可发送文件列表（名字和大小）。"
        "骑手要资料、或文字说明太长时用；简单问题直接用 send_message 回答，不要用文件代替回复。"
    ),
    parameters={
        "type": "object",
        "properties": {
            "path": {"type": "string", "description": "文件相对路径，如“入职须知.md”；不传则返回可发送文件列表"},
            "caption": {"type": "string", "default": "", "description": "随文件附带的一句纯文本说明，可空"},
            "contact_id": {"type": "string", "description": "骑手编号，省略则为当前对话骑手"},
        },
    },
    writes=True,
)
def send_file(ctx: ToolContext, path: str | None = None, caption: str = "", contact_id: str | None = None) -> dict:
    if not path:
        return {"files": list_files(ctx)}
    try:
        p = ctx.workspace.safe_file(path)
    except ValueError:
        names = ", ".join(f["path"] for f in list_files(ctx)) or "无"
        raise ToolError(f"不能发送“{path}”：只能发送可发送目录内已有的文件。可发送：{names}") from None
    cid = resolve_cid(ctx, contact_id)
    channel = ctx.channel_for(cid)
    sent_msg = channel.send_file(cid, str(p), caption or "")
    if sent_msg == {} or sent_msg is False:
        raise ToolError("会话负责人或轮次已变更，文件未发送")
    return {"sent": True, "contact_id": cid, "file": p.relative_to(ctx.workspace.files_dir.resolve()).as_posix(),
            "size": p.stat().st_size}
