"""Agent Prompt 模板与拼装模块：彻底分离会话级静态头与单轮动态尾。"""

from .per_turn_context import attach_turn_context, render_turn_context, retrieve_golden_examples
from .system_prompt import ConversationScope, render_agent_instruction

__all__ = [
    "ConversationScope",
    "attach_turn_context",
    "render_agent_instruction",
    "render_turn_context",
    "retrieve_golden_examples",
]
