"""所有渠道共用的出站投递层：双符号拆气泡、拟人随机气泡停顿、遇插话/接管即时截断与投递回执。"""

from __future__ import annotations

import random
import time
from typing import Any

BUBBLE_SEP = "<sep>"
DEFAULT_BUBBLE_DELAY = 0.8
DEFAULT_BUBBLE_JITTER = 0.35


def split_bubbles(text: str) -> list[str]:
    """双符号分段：含 `<sep>` 按 `<sep>` 拆气泡（保留气泡内换行），否则兼容按 `splitlines()` 拆，去掉空白项。"""
    raw = str(text or "")
    parts = raw.split(BUBBLE_SEP) if BUBBLE_SEP in raw else raw.splitlines()
    return [b.strip() for b in parts if b.strip()]


def compute_bubble_delay(
    base_delay: float,
    bubble_text: str = "",
    *,
    jitter: float = DEFAULT_BUBBLE_JITTER,
    min_delay: float | None = None,
    max_delay: float | None = None,
) -> float:
    """按基准间隔、下一条气泡字数和随机抖动计算气泡停顿秒数；base_delay <= 0 时返回 0。"""
    base = float(base_delay)
    if base <= 0:
        return 0.0
    chars = len("".join(str(bubble_text or "").split()))
    length_scale = 1.0 if chars == 0 else min(max(chars / 18.0, 0.65), 1.8)
    j = min(max(float(jitter), 0.0), 0.9)
    factor = 1.0 if j == 0.0 else random.uniform(1.0 - j, 1.0 + j)
    sec = base * length_scale * factor
    lo = base * 0.4 if min_delay is None else max(0.0, float(min_delay))
    hi = base * 2.4 if max_delay is None else max(lo, float(max_delay))
    return round(min(max(sec, lo), hi), 3)


def _resolve_delay_params(channel: Any, delay: float | None) -> tuple[float, float, float | None, float | None]:
    cfg = getattr(channel, "config", None)
    cfg = cfg if isinstance(cfg, dict) else {}
    min_d = float(cfg["bubble_delay_min"]) if cfg.get("bubble_delay_min") is not None else None
    max_d = float(cfg["bubble_delay_max"]) if cfg.get("bubble_delay_max") is not None else None
    jitter = float(cfg.get("bubble_delay_jitter", DEFAULT_BUBBLE_JITTER))
    if delay is not None:
        base = float(delay)
    elif cfg.get("bubble_delay") is not None:
        base = float(cfg["bubble_delay"])
    elif min_d is not None and max_d is not None:
        base = (max(0.0, min_d) + max(max(0.0, min_d), max_d)) / 2.0
    else:
        base = DEFAULT_BUBBLE_DELAY
    return base, jitter, min_d, max_d


def deliver_with_receipt(
    channel: Any,
    contact_id: str,
    text: str,
    *,
    role: str | None = None,
    delay: float | None = None,
) -> dict[str, Any]:
    """按气泡拆分并逐条发送（气泡间按字数与随机抖动停顿）；若中途被 turn_version 变化或人工接管截断则立即停发。"""
    bubbles = split_bubbles(text)
    if not bubbles:
        return {"sent": [], "total": 0, "interrupted": False}

    bubble_delay, bubble_jitter, min_delay, max_delay = _resolve_delay_params(channel, delay)

    send_one = getattr(channel, "send_one_text", None)
    if callable(send_one):
        sent: list[dict[str, Any]] = []
        interrupted = False
        for i, bubble in enumerate(bubbles):
            if i and bubble_delay > 0:
                wait_sec = compute_bubble_delay(
                    bubble_delay,
                    bubble,
                    jitter=bubble_jitter,
                    min_delay=min_delay,
                    max_delay=max_delay,
                )
                if wait_sec > 0:
                    time.sleep(wait_sec)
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
