"""Agent Prompt 模板与拼装模块：彻底分离会话级静态头与单轮动态尾。"""

from .context_compaction import (
    COMPACTION_SECTIONS,
    COMPACTION_SYSTEM_PROMPT,
    COMPACT_KEEP_RECENT,
    COMPACT_TRIGGER_COUNT,
    build_compaction_messages,
    format_messages_for_compaction,
    is_dialog_message,
    maybe_compact_conversation,
    render_compacted_history_message,
)
from .memory_delta import (
    build_profile_snapshot,
    diff_markdown_memory,
    diff_profile_snapshot,
    render_profile_snapshot,
)
from .pre_turn_context import (
    ReplyRhythmSettings,
    attach_turn_context,
    build_reply_rhythm,
    render_reply_rhythm_directive,
    render_turn_context,
    resolve_reply_rhythm_settings,
    should_activate_reply_rhythm,
)
from .prompt_data import UNTRUSTED_DATA_NOTICE, contact_noun, counterpart, escape_prompt_text, serialize_prompt_data
from .system_prompt import (
    ConversationScope,
    POST_TOOL_VOICE_REMINDER,
    compile_voice_profile,
    post_tool_voice_reminder,
    render_agent_instruction,
)

__all__ = [
    "COMPACTION_SECTIONS",
    "COMPACTION_SYSTEM_PROMPT",
    "COMPACT_KEEP_RECENT",
    "COMPACT_TRIGGER_COUNT",
    "ConversationScope",
    "POST_TOOL_VOICE_REMINDER",
    "ReplyRhythmSettings",
    "UNTRUSTED_DATA_NOTICE",
    "attach_turn_context",
    "build_compaction_messages",
    "build_profile_snapshot",
    "build_reply_rhythm",
    "contact_noun",
    "counterpart",
    "compile_voice_profile",
    "diff_markdown_memory",
    "diff_profile_snapshot",
    "escape_prompt_text",
    "format_messages_for_compaction",
    "is_dialog_message",
    "maybe_compact_conversation",
    "post_tool_voice_reminder",
    "render_agent_instruction",
    "render_compacted_history_message",
    "render_profile_snapshot",
    "render_reply_rhythm_directive",
    "render_turn_context",
    "resolve_reply_rhythm_settings",
    "serialize_prompt_data",
    "should_activate_reply_rhythm",
]
