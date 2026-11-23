"""Agent Prompt 模板与拼装模块：彻底分离会话级静态头与单轮动态尾。"""

from .memory_delta import (
    build_profile_snapshot,
    diff_markdown_memory,
    diff_profile_snapshot,
    render_profile_snapshot,
)
from .per_turn_context import (
    ReplyRhythmSettings,
    attach_turn_context,
    build_reply_rhythm,
    render_reply_rhythm_directive,
    render_turn_context,
    retrieve_golden_examples,
    should_activate_reply_rhythm,
)
from .prompt_data import UNTRUSTED_DATA_NOTICE, escape_prompt_text, serialize_prompt_data
from .system_prompt import ConversationScope, render_agent_instruction

__all__ = [
    "ConversationScope",
    "ReplyRhythmSettings",
    "UNTRUSTED_DATA_NOTICE",
    "attach_turn_context",
    "build_profile_snapshot",
    "build_reply_rhythm",
    "diff_markdown_memory",
    "diff_profile_snapshot",
    "escape_prompt_text",
    "render_agent_instruction",
    "render_profile_snapshot",
    "render_reply_rhythm_directive",
    "render_turn_context",
    "retrieve_golden_examples",
    "serialize_prompt_data",
    "should_activate_reply_rhythm",
]
