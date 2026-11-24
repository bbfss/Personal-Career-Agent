"""所有渠道共用的出站投递层：双符号拆气泡、气泡间停顿、遇插话/接管即时截断与投递回执。"""

from __future__ import annotations

import time
from typing import Any

BUBBLE_SEP = "<sep>"


def split_bubbles(text: str) -> list[str]:
    """双符号分段：含 `<sep>` 按 `<sep>` 拆气泡（保留气泡内换行），否则兼容按 `splitlines()` 拆，去掉空白项。"""
    raw = str(text or "")
    parts = raw.split(BUBBLE_SEP) if BUBBLE_SEP in raw else raw.splitlines()
    return [b.strip() for b in parts if b.strip()]


def deliver_with_receipt(
    channel: Any,
    contact_id: str,
    text: str,
    *,
    role: str | None = None,
    delay: float | None = None,
) -> dict[str, Any]:
    """按气泡拆分并逐条发送；若中途被 turn_version 变化或人工接管截断则立即停发后续气泡。"""
    bubbles = split_bubbles(text)
    if not bubbles:
        return {"sent": [], "total": 0, "interrupted": False}

    if delay is None:
        cfg = getattr(channel, "config", None)
        bubble_delay = float(cfg.get("bubble_delay", 0.8)) if isinstance(cfg, dict) else 0.8
    else:
        bubble_delay = float(delay)

    send_one = getattr(channel, "send_one_text", None)
    if callable(send_one):
        sent: list[dict[str, Any]] = []
        interrupted = False
        for i, bubble in enumerate(bubbles):
            if i and bubble_delay > 0:
                time.sleep(bubble_delay)
            msg = send_one(contact_id, bubble, role=role) if role is not None else send_one(contact_id, bubble)
            if not msg:
                interrupted = True
                break
            sent.append(msg)
        return {"sent": sent, "total": len(bubbles), "interrupted": interrupted}

    # 兼容仅实现 send_text 的单测/旧版 mock 渠道
    res = channel.send_text(contact_id, text, role=role) if role is not None else channel.send_text(contact_id, text)
    if isinstance(res, list):
        return {"sent": res, "total": len(bubbles), "interrupted": len(res) < len(bubbles)}
    if isinstance(res, dict):
        return {"sent": [res], "total": len(bubbles), "interrupted": False}
    return {"sent": [], "total": len(bubbles), "interrupted": res is False}


def deliver_text(
    channel: Any,
    contact_id: str,
    text: str,
    *,
    role: str | None = None,
    delay: float | None = None,
) -> list[dict[str, Any]]:
    """投递文本并返回实际成功发出的消息列表。"""
    return deliver_with_receipt(channel, contact_id, text, role=role, delay=delay)["sent"]
