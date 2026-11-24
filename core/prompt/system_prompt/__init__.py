"""会话级静态 System Prompt 子包（只产 messages[0] 静态头）。"""

from .agent_system_instruction_builder import ConversationScope, render_agent_instruction

__all__ = ["ConversationScope", "render_agent_instruction"]
