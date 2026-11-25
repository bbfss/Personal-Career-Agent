"""send_message：给骑手发纯文本消息。"""

from __future__ import annotations

import re

from core.reply_delivery import deliver_with_receipt
from core.tools import ToolContext, ToolError, tool

from .._common import resolve_cid

_MARKDOWN = [
    (re.compile(r"\*\*|__"), "粗体符号 ** 或 __"),
    (re.compile(r"^\s{0,3}#{1,6}\s", re.M), "标题符号 #"),
    (re.compile(r"```|~~~"), "代码块 ```"),
    (re.compile(r"^\s*\|.*\|\s*$", re.M), "表格 |…|"),
    (re.compile(r"^\s*\|?\s*:?-{3,}:?\s*\|", re.M), "表格分隔线"),
    (re.compile(r"\[[^\]\n]+\]\([^)\n]+\)"), "Markdown 链接 [文字](网址)"),
]


def markdown_issue(text: str) -> str | None:
    for pat, what in _MARKDOWN:
        if pat.search(text):
            return what
    return None


@tool(
    name="send_message",
    description=(
        "给骑手发送必须立即发出的文字，例如转人工前的告知。普通回复直接输出文字即可。"
        "必须是纯文本：微信、QQ 不渲染 Markdown，不要用 **、#、```、表格或 [文字](链接)；列要点就用“1. 2. 3.”或换行。"
        "像真人聊天一样口语、简短；想分成几个气泡发就用换行分开，每行一条。"
        "薪资只说政策里写明的区间和构成，不承诺具体收入。发文件用 send_file。"
    ),
    parameters={
        "type": "object",
        "properties": {
            "text": {"type": "string", "description": "纯文本内容，换行会拆成多条气泡"},
            "contact_id": {"type": "string", "description": "骑手编号，省略则为当前对话骑手"},
        },
        "required": ["text"],
    },
    writes=True,
)
def send_message(ctx: ToolContext, text: str, contact_id: str | None = None) -> dict:
    text = (text or "").strip()
    if not text:
        raise ToolError("消息为空，不能发送")
    issue = markdown_issue(text)
    if issue:
        raise ToolError(f"消息含 Markdown（{issue}），微信、QQ 不会渲染，请改成纯文本后重发")
    cid = resolve_cid(ctx, contact_id)
    channel = ctx.channel_for(cid)
    receipt = deliver_with_receipt(channel, cid, text)
    total = int(receipt["total"])
    if callable(getattr(channel, "send_one_text", None)):
        delivered = len(receipt["sent"])
        interrupted = bool(receipt["interrupted"]) or (delivered < total) or not ctx.turn_current()
    else:
        if receipt["sent"]:
            delivered = len(receipt["sent"])
        elif not receipt["interrupted"]:
            delivered = total
        else:
            delivered = 0
        interrupted = bool(receipt["interrupted"]) or not ctx.turn_current()
    return {
        "sent": delivered > 0,
        "delivered": delivered,
        "bubbles": total,
        "interrupted": interrupted,
        "contact_id": cid,
        "channel": getattr(channel, "name", None),
    }
