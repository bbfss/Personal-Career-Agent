"""渠道适配器。web 渠道把消息写进 Store（控制台通过 SSE 看到）；飞书 / QQ 以后在 CHANNELS 注册。"""

from __future__ import annotations

import time
import urllib.parse
from typing import Any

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

    def send_text(self, contact_id: str, text: str, role: str | None = None) -> list[dict]:
        """按换行拆成多条气泡，气泡间隔 config.bubble_delay 秒（默认 0.8）。返回写入的消息。"""
        delay = float(self.config.get("bubble_delay", 0.8))
        bubbles = [line.strip() for line in str(text).splitlines() if line.strip()]
        sent = []
        for i, line in enumerate(bubbles):
            if i and delay > 0:
                time.sleep(delay)
            message = self.store.add_message(contact_id, role or self.role, line, meta=dict(self.meta) or None,
                                             turn_version=self.turn_version)
            if not message:
                break
            sent.append(message)
        return sent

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
