"""单轮临时上下文，只贴在最后一条 user 消息尾部。"""

from __future__ import annotations

import re
from typing import Any, Sequence

from ..prompt_data import UNTRUSTED_DATA_NOTICE, escape_prompt_text
from ..system_prompt import ConversationScope

DEFAULT_MIN_SCORE = 0.45

CONTACT_PROFILE_UPDATE_HEADER = (
    "<contact-profile-update>\n"
    f"{UNTRUSTED_DATA_NOTICE}\n"
    "以下是当前骑手档案相对会话初始基线的新增或变更内容，请覆盖旧基线中的对应字段："
)
CONTACT_PROFILE_UPDATE_HEADER_GENERAL = (
    "<contact-profile-update>\n"
    f"{UNTRUSTED_DATA_NOTICE}\n"
    "以下是对方档案相对会话初始基线的新增或变更内容，请覆盖旧基线中的对应字段："
)
CONTACT_PROFILE_UPDATE_FOOTER = "</contact-profile-update>"

BOSS_MEMORY_UPDATE_HEADER = (
    "<boss-memory-update>\n"
    f"{UNTRUSTED_DATA_NOTICE}\n"
    "以下是老板长期记忆相对会话初始基线的新增或变更内容，请覆盖旧基线中的对应段落："
)
BOSS_MEMORY_UPDATE_FOOTER = "</boss-memory-update>"

WIKI_CATALOG_HEADER = (
    "<wiki-catalog>\n"
    f"{UNTRUSTED_DATA_NOTICE}\n"
    "以下是当前可查阅的知识库文档目录（仅列标题，按需调用 search_wiki 查阅正文）："
)
WIKI_CATALOG_FOOTER = "</wiki-catalog>"

_PUNCT_STRIP = re.compile(r"[\s,，.。!！?？~～…、·;；:：'\"“”‘’()（）\[\]【】<>《》\-—_]+")
_TRIVIAL_QUERIES = frozenset({
    "你好", "您好", "哈喽", "嗨", "hi", "hello", "hey",
    "在吗", "在不在", "在么", "有人吗", "有人在吗",
    "好的", "好", "好呀", "好啊", "好嘞", "好滴", "好的呀", "好的呢", "嗯好的", "嗯嗯好的",
    "嗯", "嗯嗯", "哦", "哦哦", "噢", "喔",
    "行", "行吧", "可以", "收到", "了解", "知道了", "明白了",
    "谢谢", "感谢", "多谢", "谢谢你", "谢谢哈", "谢谢啦", "多谢哈", "好的谢谢", "好嘞谢谢",
    "谢了", "谢了哈", "好的谢了", "好的谢了哈",
    "ok", "okay", "okk", "拜拜", "再见", "没事", "不用了",
})


def _normalize_question(text: str) -> str:
    return re.sub(r"\s+", " ", str(text or "").replace("<sep>", " ")).strip()


def is_trivial_query(query: str) -> bool:
    """空查询、纯标点或常见寒暄/应答短句直接判定为无需触发检索/多气泡节奏。"""
    cleaned = _PUNCT_STRIP.sub("", _normalize_question(query)).lower()
    if len(cleaned) <= 1:
        return True
    return cleaned in _TRIVIAL_QUERIES


_is_trivial_query = is_trivial_query


def render_turn_context(
    scope: ConversationScope = "external",
    *,
    current_time: str = "",
    preset: str = "rider",
    contact_profile_update: str = "",
    boss_memory_update: str = "",
    wiki_catalog: str = "",
    reply_rhythm: str = "",
    turn_instruction: str = "",
) -> str:
    """拼装贴在最后一条 user 尾部的单轮临时动态上下文（全空时返回 ""）。"""
    is_internal = scope == "internal"
    now = current_time.strip()
    header = CONTACT_PROFILE_UPDATE_HEADER_GENERAL if preset == "general" else CONTACT_PROFILE_UPDATE_HEADER
    profile_update = contact_profile_update.strip()
    memory_update = boss_memory_update.strip()
    catalog = wiki_catalog.strip()
    rhythm = reply_rhythm.strip()
    instruction = turn_instruction.strip()

    parts = [
        f"<turn-context>\n当前时间：{escape_prompt_text(now)}\n</turn-context>" if now else "",
        (
            f"{header}\n{escape_prompt_text(profile_update)}\n{CONTACT_PROFILE_UPDATE_FOOTER}"
            if (not is_internal and profile_update)
            else ""
        ),
        (
            f"{BOSS_MEMORY_UPDATE_HEADER}\n{escape_prompt_text(memory_update)}\n{BOSS_MEMORY_UPDATE_FOOTER}"
            if (is_internal and memory_update)
            else ""
        ),
        (
            f"{WIKI_CATALOG_HEADER}\n{escape_prompt_text(catalog)}\n{WIKI_CATALOG_FOOTER}"
            if catalog
            else ""
        ),
        f"<reply-rhythm>\n{rhythm}\n</reply-rhythm>" if rhythm else "",
        f"<turn-instruction>\n{instruction}\n</turn-instruction>" if instruction else "",
    ]

    return "\n\n".join(p for p in parts if p)


def attach_turn_context(
    messages: Sequence[dict[str, Any]],
    turn_context: str,
) -> list[dict[str, Any]]:
    """无副作用返回新消息列表：把单轮动态上下文贴到最后一条 user 消息尾，不改 messages[0] 与历史消息。"""
    out = [dict(m) for m in messages]
    ctx = (turn_context or "").strip()
    if not ctx:
        return out
    for i in range(len(out) - 1, -1, -1):
        if out[i].get("role") == "user":
            content = str(out[i].get("content") or "")
            out[i] = {**out[i], "content": f"{content}\n\n{ctx}" if content else ctx}
            return out
    out.append({"role": "user", "content": ctx})
    return out
