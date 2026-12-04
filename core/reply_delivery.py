"""所有渠道共用的出站投递层：双符号拆气泡、拟人随机气泡停顿、遇插话/接管即时截断与投递回执。"""

from __future__ import annotations

import os
import random
import re
import time
from typing import Any

BUBBLE_SEP = "<sep>"
DEFAULT_BUBBLE_DELAY = 0.8
DEFAULT_BUBBLE_JITTER = 0.35
AUTO_SPLIT_BUBBLES_ENV = "PCA_AUTO_SPLIT_BUBBLES"
DEFAULT_AUTO_SPLIT_MIN_CHARS = 28
PAUSE_TIERS = ("none", "brief", "natural")
PAUSE_BASE_SECONDS: dict[str, float] = {
    "none": 0.0,
    "brief": 1.0,
    "natural": 1.5,
}

_SEP_VARIANT_RE = re.compile(r"<\s*sep\s*/?\s*>", re.IGNORECASE)
_BLANK_LINE_RE = re.compile(r"\n[ \t]*\n+")
_URL_RE = re.compile(r"https?://[^\s\u4e00-\u9fff，。！？；：、（）【】《》“”\"'<>]+", re.IGNORECASE)
_HEADER_COLON_RE = re.compile(r"[：:]\s*$")
_OPEN_CLOSE_PAIRS = {"“": "”", "（": "）", "(": ")", "【": "】", "[": "]", "《": "》", "「": "」", "『": "』"}
_CLOSING_MARKS = frozenset("”’）)】】》」』\"")
_TERMINAL_CHARS = frozenset("。！？!?～…")


def _compact_len(text: str) -> int:
    return len("".join(str(text or "").split()))


def normalize_bubble_sep(text: str) -> str:
    """将模型偶发的 `<SEP>` / `<sep/>` / `< sep >` 变体统一规整为标准 `<sep>`。"""
    raw = str(text or "").replace("\r\n", "\n").replace("\r", "\n")
    if not _SEP_VARIANT_RE.search(raw):
        return raw
    return _SEP_VARIANT_RE.sub(BUBBLE_SEP, raw)


def auto_split_enabled(config: dict[str, Any] | None = None) -> bool:
    """是否对未显式输出 `<sep>` 的 AI 回复启用自然多气泡兜底拆分（默认开启）。"""
    cfg = config if isinstance(config, dict) else {}
    raw = cfg.get("auto_split_bubbles")
    if raw is None:
        raw = os.environ.get(AUTO_SPLIT_BUBBLES_ENV)
    if raw is None or raw == "":
        return True
    if isinstance(raw, bool):
        return raw
    return str(raw).strip().lower() not in {"0", "false", "off", "no"}


def _split_complete_sentences(text: str) -> list[str]:
    """在保护 URL、小数点、成对引号与括号的前提下，按中文/通用句末标点切分完整句子。"""
    url_spans = [(m.start(), m.end()) for m in _URL_RE.finditer(text)]
    span_idx = 0
    n = len(text)
    i = 0
    start = 0
    stack: list[str] = []
    in_ascii_quote = False
    out: list[str] = []

    while i < n:
        while span_idx < len(url_spans) and url_spans[span_idx][1] <= i:
            span_idx += 1
        if span_idx < len(url_spans) and url_spans[span_idx][0] <= i < url_spans[span_idx][1]:
            i = url_spans[span_idx][1]
            continue

        ch = text[i]
        if ch == '"':
            in_ascii_quote = not in_ascii_quote
            i += 1
            continue
        if ch in _OPEN_CLOSE_PAIRS:
            stack.append(_OPEN_CLOSE_PAIRS[ch])
            i += 1
            continue
        if stack and ch == stack[-1]:
            stack.pop()
            i += 1
            continue

        if not stack and not in_ascii_quote and ch in _TERMINAL_CHARS:
            j = i + 1
            while j < n and text[j] in (_TERMINAL_CHARS | {"~"}):
                j += 1
            while j < n and text[j] in _CLOSING_MARKS:
                j += 1
            piece = text[start:j].strip()
            if piece:
                out.append(piece)
            start = j
            i = j
            continue

        i += 1

    tail = text[start:].strip()
    if tail:
        out.append(tail)
    return out


def _pack_sentences_into_bubbles(sentences: list[str], target_cap: int) -> list[str]:
    """将完整句子打包为 2..target_cap 条自然气泡，合并过短碎句并尽量保留末尾追问的独立短气泡。"""
    chunks = [s.strip() for s in sentences if s.strip()]
    if len(chunks) <= 1:
        return chunks

    # 先合并 < 4 字的极短碎片，避免发出“嗯。”之类空气泡
    merged: list[str] = []
    for chunk in chunks:
        if merged and _compact_len(chunk) < 4:
            merged[-1] = f"{merged[-1]}{chunk}"
        elif merged and _compact_len(merged[-1]) < 4:
            merged[-1] = f"{merged[-1]}{chunk}"
        else:
            merged.append(chunk)
    chunks = merged
    if len(chunks) <= 1:
        return chunks

    cap = max(2, min(int(target_cap), 3))
    total_chars = sum(_compact_len(c) for c in chunks)

    # 3 句时仅当内容足够饱满且每句均独立成段才保 3 条，否则合并较短相邻两句做出“长短反差”的 2 条
    if len(chunks) == 3 and (cap < 3 or total_chars < 42 or any(_compact_len(c) < 7 for c in chunks)):
        cap = 2

    while len(chunks) > cap:
        best_idx = 0
        best_score = float("inf")
        last_is_question = chunks[-1].endswith(("？", "?")) and _compact_len(chunks[-1]) >= 6
        for idx in range(len(chunks) - 1):
            combined = _compact_len(chunks[idx]) + _compact_len(chunks[idx + 1])
            # 略微倾向保留最后一句独立追问气泡，更贴近微信真人先说事再发问的节奏
            penalty = 12 if (last_is_question and idx == len(chunks) - 2) else 0
            score = combined + penalty
            if score < best_score:
                best_score = score
                best_idx = idx
        chunks[best_idx : best_idx + 2] = [f"{chunks[best_idx]}{chunks[best_idx + 1]}"]

    return chunks


def humanize_ai_bubbles(
    text: str,
    *,
    max_bubbles: int | None = 4,
    min_chars: int = DEFAULT_AUTO_SPLIT_MIN_CHARS,
) -> str:
    """对 AI 生成的出站文本做 `<sep>` 气泡规范化与自然拆分兜底（不改动人工手打消息）。

    策略分层：
    1. 已含 `<sep>`（含大小写/空白变体）：规整为 `<sep>` 后原样尊重模型显式拆分；
    2. 无 `<sep>` 但含空行分段（`\\n\\n+`）：若不涉及冒号标题头且每段非碎片，则按空行拆为 `<sep>`，
       并完整保留每段内部的单换行排版；
    3. 无 `<sep>` 且仅有单换行（无空行）：视为单气泡结构化卡片/地址，原样保留不误拆；
    4. 无 `<sep>` 且为纯单段长句（去空白 >= min_chars）：按完整句界拆为 2–3 条自然气泡，
       保护 URL、小数点、引号和括号，不改写原文字面事实。
    """
    raw = normalize_bubble_sep(text)
    stripped = raw.strip()
    if not stripped:
        return ""

    if BUBBLE_SEP in stripped:
        parts = [p.strip() for p in stripped.split(BUBBLE_SEP) if p.strip()]
        return BUBBLE_SEP.join(parts)

    cap = max_bubbles if (max_bubbles is not None and max_bubbles > 0) else None
    if cap == 1:
        return stripped

    # Tier A: 空行分段（保护“站点地址：\n\n文三路88号”这类冒号标题头）
    if _BLANK_LINE_RE.search(stripped):
        paras = [p.strip() for p in _BLANK_LINE_RE.split(stripped) if p.strip()]
        if (
            len(paras) >= 2
            and all(_compact_len(p) >= 4 for p in paras)
            and not any(_HEADER_COLON_RE.search(p) for p in paras[:-1])
        ):
            if cap is not None and len(paras) > cap:
                paras = [*paras[: cap - 1], "\n".join(paras[cap - 1 :])]
            return BUBBLE_SEP.join(paras)
        return stripped

    # 仅有单换行（地址/清单/卡片排版）：严格保留单气泡
    if "\n" in stripped:
        return stripped

    # Tier B: 纯单段较长回复按完整句界做自然拆条（不改写原话）
    if _compact_len(stripped) < max(1, int(min_chars)):
        return stripped

    sentences = _split_complete_sentences(stripped)
    if len(sentences) < 2:
        return stripped
    packed = _pack_sentences_into_bubbles(sentences, cap or 3)
    if len(packed) < 2:
        return stripped
    return BUBBLE_SEP.join(packed)


def split_bubbles(text: str) -> list[str]:
    """严格按 `<sep>` 拆气泡，保留每条气泡内部的普通换行符 `\\n`，去掉空白项。"""
    raw = str(text or "").replace("\r\n", "\n").replace("\r", "\n")
    return [b.strip() for b in raw.split(BUBBLE_SEP) if b.strip()]


def parse_bubble_messages(
    messages: Any = None,
    *,
    text: str | None = None,
) -> list[dict[str, str]]:
    """解析并校验结构化气泡数组 `[{text, pause}]`（兼容旧版纯文本 `text` 入参）。"""
    if messages is not None:
        if not isinstance(messages, list) or not messages:
            raise ValueError("messages 必须是非空数组，每项为 {\"text\": ..., \"pause\": \"none\"|\"brief\"|\"natural\"}")
        items: list[dict[str, str]] = []
        for idx, raw_item in enumerate(messages):
            if not isinstance(raw_item, dict):
                raise ValueError(f"第 {idx + 1} 条气泡必须是包含 text 与 pause 字段的对象")
            raw_text = raw_item.get("text")
            if raw_text is None and "content" in raw_item:
                raw_text = raw_item.get("content")
            if not isinstance(raw_text, str):
                raise ValueError(f"第 {idx + 1} 条气泡的 text 必须是字符串")
            clean_text = raw_text.replace("\r\n", "\n").replace("\r", "\n").strip()
            if not clean_text:
                raise ValueError(f"第 {idx + 1} 条气泡的 text 不能为空")
            raw_pause = raw_item.get("pause")
            if raw_pause is None and "pause_before" in raw_item:
                raw_pause = raw_item.get("pause_before")
            if raw_pause is None or (isinstance(raw_pause, str) and not raw_pause.strip()):
                pause = "none" if idx == 0 else "brief"
            elif isinstance(raw_pause, str) and raw_pause.strip().lower() in PAUSE_TIERS:
                pause = raw_pause.strip().lower()
            else:
                raise ValueError(f"第 {idx + 1} 条气泡的 pause 只能是 none、brief 或 natural")
            if idx == 0 and pause != "none":
                raise ValueError("第 1 条气泡的 pause 必须是 none（首条应立刻发出）")
            items.append({"text": clean_text, "pause": pause})
        return items

    raw_legacy = normalize_bubble_sep((text or "").strip()).strip()
    parts = split_bubbles(raw_legacy)
    if not parts:
        raise ValueError("消息内容不能为空，请通过 messages 数组传入至少 1 条气泡")
    return [{"text": part, "pause": "none" if i == 0 else "brief"} for i, part in enumerate(parts)]


def join_bubble_messages(items: list[dict[str, str]]) -> str:
    """将结构化气泡列表规整为内部 `<sep>` 序列化字符串（供草稿箱、兼容渠道与历史回放使用）。"""
    return BUBBLE_SEP.join(item["text"] for item in items if item.get("text"))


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


def deliver_bubbles_with_receipt(
    channel: Any,
    contact_id: str,
    items: list[dict[str, str]],
    *,
    role: str | None = None,
    delay: float | None = None,
) -> dict[str, Any]:
    """按结构化气泡序列 `[{text, pause}]` 逐条发送；按每条 pause 档位停顿，遇插话/接管即时截断。"""
    if not items:
        return {"sent": [], "total": 0, "interrupted": False}

    bubble_delay, bubble_jitter, min_delay, max_delay = _resolve_delay_params(channel, delay)

    send_one = getattr(channel, "send_one_text", None)
    if callable(send_one):
        sent: list[dict[str, Any]] = []
        interrupted = False
        error: str | None = None
        for i, item in enumerate(items):
            bubble = item["text"]
            pause = str(item.get("pause") or ("none" if i == 0 else "brief")).lower()
            tier_base = PAUSE_BASE_SECONDS.get(pause, PAUSE_BASE_SECONDS["brief"])
            if i and bubble_delay > 0 and tier_base > 0:
                wait_sec = compute_bubble_delay(
                    tier_base,
                    bubble,
                    jitter=bubble_jitter,
                    min_delay=min_delay,
                    max_delay=max_delay,
                )
                if wait_sec > 0:
                    time.sleep(wait_sec)
            try:
                msg = send_one(contact_id, bubble, role=role) if role is not None else send_one(contact_id, bubble)
            except Exception as exc:
                interrupted = True
                error = str(exc) or type(exc).__name__
                break
            if not msg:
                interrupted = True
                break
            sent.append(msg)
        out: dict[str, Any] = {"sent": sent, "total": len(items), "interrupted": interrupted}
        if error is not None:
            out["error"] = error
        return out

    # 兼容仅实现 send_text 的单测/旧版 mock 渠道
    joined = join_bubble_messages(items)
    try:
        res = channel.send_text(contact_id, joined, role=role) if role is not None else channel.send_text(contact_id, joined)
    except Exception as exc:
        return {
            "sent": [],
            "total": len(items),
            "interrupted": True,
            "error": str(exc) or type(exc).__name__,
        }
    if isinstance(res, list):
        return {"sent": res, "total": len(items), "interrupted": len(res) < len(items)}
    if isinstance(res, dict):
        return {"sent": [res], "total": len(items), "interrupted": False}
    return {"sent": [], "total": len(items), "interrupted": res is False}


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
