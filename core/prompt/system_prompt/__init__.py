"""会话级静态 System Prompt 子包（只产 messages[0] 静态头）。"""

from .agent_system_instruction_builder import ConversationScope, render_agent_instruction
from .meta_instructions import CONTACT_PROFILE_TOOL_PROMPT

__all__ = ["CONTACT_PROFILE_TOOL_PROMPT", "ConversationScope", "render_agent_instruction"]
