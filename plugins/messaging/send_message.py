"""send_message：给骑手发纯文本消息。"""

from __future__ import annotations

import re

from core.reply_delivery import (
    BUBBLE_SEP,
    auto_split_enabled,
    deliver_bubbles_with_receipt,
    humanize_ai_bubbles,
    join_bubble_messages,
    normalize_bubble_sep,
    parse_bubble_messages,
    split_bubbles,
)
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


# 限定为消息流转状态，保留“预支要走审批”等面向骑手的业务说明。
INTERNAL_MESSAGE_STATE = re.compile(
    r"(?:等待?|待)人工确认|人工(?:核实|处理)?请求|已暂存|待确认发送|(?:回复|请求)[^。！？\n]{0,8}(?:均|都)?待确认|"
    r"(?:回复|消息|草稿|话术)[^。！？\n]{0,16}(?:审批|审核|暂存|确认发送)|"
    r"(?:审批|审核)(?:通过)?后(?:才|再|才能)?发送|"
    r"^\s*(?:正在|等待|待|已提交)?(?:审批|审核)(?:中|通过)?[。！…\s]*$"
)


def rider_message_bubbles(messages: list[dict] | None = None, *, text: str | None = None) -> list[dict[str, str]]:
    items = parse_bubble_messages(messages, text=text)
    for item in items:  # 模型偶尔模仿历史里的同事标记：只去掉标记，保留内容
        item["text"] = item["text"].replace("【同事已发】", "").strip()
    visible = [item for item in items if item["text"] and not INTERNAL_MESSAGE_STATE.search(item["text"])]
    if not visible:
        return [{"text": "我帮你看下。", "pause": "none"}]
    visible[0]["pause"] = "none"
    return visible


def markdown_issue(text: str) -> str | None:
    chunks = [text, *split_bubbles(text)] if BUBBLE_SEP in text else [text]
    for chunk in chunks:
        for pat, what in _MARKDOWN:
            if pat.search(chunk):
                return what
    return None


@tool(
    name="send_message",
    description=(
        "向当前骑手发送微信聊天回复（所有给骑手看的话都必须通过本工具发出，直接输出的纯文本骑手看不到）。"
        "把回复按完整语义单元放进 messages 数组（通常 1 到 3 条气泡，最多 4 条，每条内部可正常用 \\n 排版换行）。"
        "第 1 条气泡 pause 必须是 none（立刻发出）；后续气泡按聊天节奏选 none、brief（约 1 秒）或 natural（约 1.5 秒）。"
        "continuing=false（默认）表示本轮最终回复，发完即结束（若还需调用 handoff_human 等工具，须先调用或与本工具同轮调用，不要先单独发 continuing=false）；"
        "常规查岗位、查知识库查完直接发最终回复，不要先发“我帮你看看/查一下”等过场应声（仅耗时较长确实需先安抚时才偶用 continuing=true）。"
        "必须是纯文本：微信、QQ 不渲染 Markdown，不要用 **、#、```、表格或 [文字](链接)。"
        "薪资只说政策里写明的区间和构成，不承诺具体收入。发文件用 send_file。"
    ),
    parameters={
        "type": "object",
        "properties": {
            "messages": {
                "type": "array",
                "minItems": 1,
                "maxItems": 4,
                "description": "按发送顺序排列的聊天气泡数组；单句直答放 1 条，多层次回复拆成 2 到 4 条",
                "items": {
                    "type": "object",
                    "properties": {
                        "text": {
                            "type": "string",
                            "description": "单条纯文本气泡内容（气泡内排版换行直接用 \\n，严禁 Markdown）",
                        },
                        "pause": {
                            "type": "string",
                            "enum": ["none", "brief", "natural"],
                            "description": "发送本条气泡前的停顿档位；第 1 条必须为 none",
                        },
                    },
                    "required": ["text", "pause"],
                },
            },
            "continuing": {
                "type": "boolean",
                "description": "为 true 表示这只是过程应声，本轮还需继续查工具并再发最终回复；最终回复请填 false 或省略",
            },
            "contact_id": {"type": "string", "description": "骑手编号，省略则为当前对话骑手"},
        },
        "required": ["messages"],
    },
    writes=True,
)
def send_message(
    ctx: ToolContext,
    messages: list[dict] | None = None,
    continuing: bool = False,
    text: str | None = None,
    contact_id: str | None = None,
) -> dict:
    try:
        items = rider_message_bubbles(messages, text=text)
    except ValueError as e:
        raise ToolError(str(e))
    for item in items:
        issue = markdown_issue(item["text"])
        if issue:
            raise ToolError(f"消息含 Markdown（{issue}），微信、QQ 不会渲染，请改成纯文本后重发")
    # 兼容旧版纯文本入参：仅在未传结构化 messages 且由 agent 调用时允许按需兜底拆气泡
    if messages is None and ctx.actor == "agent" and auto_split_enabled(ctx.config):
        raw_max = ctx.config.get("max_bubbles")
        max_b = int(raw_max) if isinstance(raw_max, int) and not isinstance(raw_max, bool) and raw_max > 0 else 4
        humanized = humanize_ai_bubbles(join_bubble_messages(items), max_bubbles=max_b)
        items = parse_bubble_messages(None, text=humanized)
    cid = resolve_cid(ctx, contact_id)
    channel = ctx.channel_for(cid)
    receipt = deliver_bubbles_with_receipt(channel, cid, items)
    total = int(receipt["total"])
    err = receipt.get("error")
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
    out = {
        "sent": not interrupted and delivered > 0,
        "delivered": delivered,
        "bubbles": total,
        "continuing": bool(continuing),
        "interrupted": interrupted,
        "contact_id": cid,
        "channel": getattr(channel, "name", None),
        "_delivered_messages": receipt["sent"],
    }
    if err:
        if ctx.actor != "agent":
            raise ToolError(f"发送失败（已发出 {delivered}/{total} 条）：{err}" if delivered else err)
        out["error"] = err
    return out
