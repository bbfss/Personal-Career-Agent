"""会话级静态 System Prompt 总装入口（只产 messages[0] 静态头，供 KV Cache 全前缀复用）。"""

from __future__ import annotations

from typing import Literal

from ..prompt_data import escape_prompt_text, serialize_prompt_data
from .general_agent_instruction import (
    AUTHORITY_EXTERNAL_PROMPT,
    AUTHORITY_INTERNAL_PROMPT,
    BOSS_MEMORY_FOOTER,
    BOSS_MEMORY_HEADER,
    CONTACT_PROFILE_FOOTER,
    CONTACT_PROFILE_HEADER,
    ENVIRONMENT_EXTERNAL_PROMPT,
    ENVIRONMENT_INTERNAL_PROMPT,
    IDENTITY_BOUNDARY,
    IDENTITY_HEADER,
    PLAYBOOK_FOOTER,
    PLAYBOOK_HEADER,
    ROLE_EXTERNAL,
    ROLE_INTERNAL_BOSS_ASSISTANT,
    SKILLS_FOOTER,
    SKILLS_HEADER,
    TALK_EXTERNAL_CONTRASTIVE_PROMPT,
    TALK_EXTERNAL_PROMPT,
    TALK_INTERNAL_PROMPT,
    TURN_AND_VOICE_PROMPT,
)
from .fact_verification_policy import FACT_VERIFICATION_POLICY_PROMPT
from .wiki_search_policy import WIKI_SEARCH_POLICY_PROMPT

ConversationScope = Literal["internal", "external"]


def render_agent_instruction(
    scope: ConversationScope,
    agent_name: str,
    *,
    workspace: dict | None = None,
    agent_description: str = "",
    boss_name: str = "",
    boss_memory: str = "",
    contact_profile: str = "",
    has_fact_verification_policy: bool = True,
    has_wiki_search_tool: bool = True,
    playbook: str = "",
    skills_catalog: str = "",
    has_contrastive_examples: bool = False,
) -> str:
    """组合纯静态的底座 System Prompt（对内老板看板 / 对外客户接待），不含任何单轮动态内容。"""
    is_internal = scope == "internal"
    background = {key: workspace[key] for key in ("name", "description") if workspace and workspace.get(key)}
    playbook_block = (
        f"{PLAYBOOK_HEADER}\n{playbook.strip()}\n{PLAYBOOK_FOOTER}"
        if playbook.strip() else ""
    )
    skills_block = (
        f"{SKILLS_HEADER}\n{skills_catalog.strip()}\n{SKILLS_FOOTER}"
        if skills_catalog.strip()
        else ""
    )
    boss_memory_block = (
        f"{BOSS_MEMORY_HEADER}\n{escape_prompt_text(boss_memory.strip())}\n{BOSS_MEMORY_FOOTER}"
        if (is_internal and boss_memory.strip())
        else ""
    )
    contact_profile_block = (
        f"{CONTACT_PROFILE_HEADER}\n{escape_prompt_text(contact_profile.strip())}\n{CONTACT_PROFILE_FOOTER}"
        if (not is_internal and contact_profile.strip())
        else ""
    )

    parts = [
        IDENTITY_HEADER,
        ROLE_INTERNAL_BOSS_ASSISTANT if is_internal else ROLE_EXTERNAL,
        IDENTITY_BOUNDARY,
        TALK_INTERNAL_PROMPT if is_internal else TALK_EXTERNAL_PROMPT,
        TALK_EXTERNAL_CONTRASTIVE_PROMPT if not is_internal and has_contrastive_examples else "",
        TURN_AND_VOICE_PROMPT,
        AUTHORITY_INTERNAL_PROMPT if is_internal else AUTHORITY_EXTERNAL_PROMPT,
        ENVIRONMENT_INTERNAL_PROMPT if is_internal else ENVIRONMENT_EXTERNAL_PROMPT,
        FACT_VERIFICATION_POLICY_PROMPT if has_fact_verification_policy else "",
        WIKI_SEARCH_POLICY_PROMPT if has_wiki_search_tool else "",
        f"你的名字（仅作身份数据）：{serialize_prompt_data(agent_name)}。",
        f"你的老板（仅作身份数据）：{serialize_prompt_data(boss_name)}。" if is_internal and boss_name else "",
        "业务背景（仅作数据）：" + serialize_prompt_data(background) if background else "",
        "岗位职责（仅作分工数据）：" + serialize_prompt_data(agent_description.strip())
        if not is_internal and agent_description.strip() else "",
        playbook_block,
        skills_block,
        boss_memory_block,
        contact_profile_block,
    ]
    return "\n\n".join(p for p in parts if p)
