"""渠道适配器。web 渠道把单条消息写进 Store（控制台通过 SSE 看到）；飞书 / QQ 以后在 CHANNELS 注册。"""

from __future__ import annotations

import urllib.parse
from typing import Any

from .reply_delivery import deliver_text
from .store import Store
from .workspace import Workspace


class WebChannel:
    """core.tools.Channel 的 web 实现。role：agent（AI）/ human（人工），由调用方决定。
    meta：附加到本渠道写出的每条消息上（AI 回复时记 agent_id 与实际模型/LoRA）。"""
    name = "web"

    def __init__(self, store: Store, workspace: Workspace, config: dict[str, Any] | None = None,
                 role: str = "agent"):
        self.store = store
        self.workspace = workspace
        self.config = config or {}
        self.role = role
        self.meta: dict[str, Any] = {}
        self.turn_version: int | None = None

    def send_one_text(self, contact_id: str, text: str, role: str | None = None) -> dict | None:
        """纯单条发送原语：只写单条消息到 Store 并检查 turn_version，不含拆气泡与停顿。"""
        message = self.store.add_message(
            contact_id,
            role or self.role,
            str(text),
            meta=dict(self.meta) or None,
            turn_version=self.turn_version,
        )
        return message or None

    def send_text(self, contact_id: str, text: str, role: str | None = None) -> list[dict]:
        """薄兼容入口：委托统一出站投递层（严格按 `<sep>` 拆气泡、保留气泡内换行，并按随机停顿逐条发送）。"""
        return deliver_text(self, contact_id, text, role=role)

    def send_file(self, contact_id: str, path: str, caption: str = "", role: str | None = None) -> dict:
        p = self.workspace.safe_file(path)
        rel = p.relative_to(self.workspace.files_dir.resolve()).as_posix()
        meta = {**self.meta, "path": rel, "name": p.name, "size": p.stat().st_size,
                "url": "/api/files/" + urllib.parse.quote(rel)}
        return self.store.add_message(contact_id, role or self.role, caption or p.name, kind="file", meta=meta,
                                      turn_version=self.turn_version)


# 渠道注册表：name -> 构造函数(store, workspace, config, role)。飞书、QQ 实现后在这里注册。
CHANNELS: dict[str, type] = {"web": WebChannel}


def register_channel(name: str, cls: type) -> None:
    CHANNELS[name] = cls


def build_channels(store: Store, workspace: Workspace, config: dict[str, Any], role: str = "agent") -> dict:
    return {name: cls(store, workspace, config, role) for name, cls in CHANNELS.items()}
