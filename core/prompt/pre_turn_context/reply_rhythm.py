"""单轮回复节奏策略与指令渲染（参照 Linger reply-rhythm，适配结构化 `send_message` 多气泡投递）。"""

from __future__ import annotations

import hashlib
import math
import os
from dataclasses import dataclass

from .agent_turn_context_builder import is_trivial_query

REPLY_RHYTHM_RATE_ENV = "PCA_REPLY_RHYTHM_RATE"


@dataclass(frozen=True)
class ReplyRhythmSettings:
    """回复节奏采样与气泡条数边界配置。"""

    enabled: bool = True
    activation_rate: float = 0.55
    min_bubbles: int = 2
    max_bubbles: int = 4
    version: str = "v1"

    def __post_init__(self) -> None:
        if not isinstance(self.enabled, bool):
            raise ValueError("enabled 必须是布尔值")
        if isinstance(self.activation_rate, bool) or not isinstance(self.activation_rate, (int, float)):
            raise ValueError("activation_rate 必须是 0 到 1 之间的数字")
        rate = float(self.activation_rate)
        if not math.isfinite(rate) or rate < 0.0 or rate > 1.0:
            raise ValueError("activation_rate 必须在 [0.0, 1.0] 范围内")
        if isinstance(self.min_bubbles, bool) or not isinstance(self.min_bubbles, int) or self.min_bubbles < 2:
            raise ValueError("min_bubbles 必须是 >= 2 的整数")
        if (
            isinstance(self.max_bubbles, bool)
            or not isinstance(self.max_bubbles, int)
            or self.max_bubbles < self.min_bubbles
        ):
            raise ValueError("max_bubbles 必须是 >= min_bubbles 的整数")
        if not isinstance(self.version, str) or not self.version.strip():
            raise ValueError("version 必须是非空字符串")


DEFAULT_REPLY_RHYTHM_SETTINGS = ReplyRhythmSettings(enabled=False, activation_rate=0.0)


def resolve_reply_rhythm_settings(settings: ReplyRhythmSettings | None = None) -> ReplyRhythmSettings:
    """解析回复节奏配置：显式传入优先，否则支持通过环境变量 PCA_REPLY_RHYTHM_RATE 覆盖默认激活率。"""
    if settings is not None:
        return settings
    raw_rate = str(os.environ.get(REPLY_RHYTHM_RATE_ENV) or "").strip()
    if not raw_rate:
        return DEFAULT_REPLY_RHYTHM_SETTINGS
    try:
        rate = float(raw_rate)
    except ValueError:
        return DEFAULT_REPLY_RHYTHM_SETTINGS
    if not math.isfinite(rate) or rate <= 0.0 or rate > 1.0:
        return DEFAULT_REPLY_RHYTHM_SETTINGS
    return ReplyRhythmSettings(activation_rate=rate)


def stable_fraction(seed: str) -> float:
    """基于 SHA-256 生成 [0.0, 1.0) 均匀确定性采样值（对递增消息 ID 无聚集偏差）。"""
    digest = hashlib.sha256(seed.encode("utf-8")).digest()
    return int.from_bytes(digest[:8], "big") / (1 << 64)


def should_activate_reply_rhythm(
    *,
    agent_id: str,
    contact_id: str,
    turn_key: str,
    query: str = "",
    settings: ReplyRhythmSettings | None = None,
) -> bool:
    """确定性决定本轮是否注入多气泡节奏指令；空查询、寒暄短句或关闭配置直接返回 False。"""
    cfg = resolve_reply_rhythm_settings(settings)
    if not cfg.enabled or cfg.activation_rate <= 0.0:
        return False
    if is_trivial_query(query):
        return False
    if cfg.activation_rate >= 1.0:
        return True
    seed = f"reply-rhythm:{cfg.version}:{agent_id}:{contact_id}:{turn_key}"
    return stable_fraction(seed) < cfg.activation_rate


def render_reply_rhythm_directive(*, max_bubbles: int = 4, min_bubbles: int = 2) -> str:
    """渲染适配结构化 `send_message(messages=[...])` 气泡序列的回复节奏指令。"""
    if isinstance(min_bubbles, bool) or not isinstance(min_bubbles, int) or min_bubbles < 2:
        raise ValueError("min_bubbles 必须是 >= 2 的整数")
    if isinstance(max_bubbles, bool) or not isinstance(max_bubbles, int) or max_bubbles < min_bubbles:
        raise ValueError("max_bubbles 必须是 >= min_bubbles 的整数")
    return (
        "本轮回复节奏要求（通过 `send_message` 的 `messages` 数组发送结构化气泡序列）：\n"
        "1. 豁免直答：极短确认、紧急提醒或一句话就彻底说完的答复只发 1 条，不要硬拆；"
        "只要内容包含两层以上意思（例如“先答复/共情 + 再追问/补充下一步”“先报情况 + 再给建议”），就自然拆成多条气泡。\n"
        "2. 长短气泡反差：走多气泡时，必须做出“展开讲清细节的长气泡 + 简短有力的完整短气泡”的反差；"
        "短气泡可灵活放在开头、中间或结尾（承接情绪、直接下结论或轻反问），"
        "禁止固定套用“先长后短”的死模板，也不要连续两轮使用相同的气泡结构。\n"
        "3. 按完整表达单元拆进数组：每一项 `{\"text\": ..., \"pause\": ...}` 都必须是完整的一段话；"
        "第 1 条 `pause` 必须填 `none`，后续气泡按聊天呼吸感选 `brief`（约 1 秒）或 `natural`（约 1.5 秒）；"
        "禁止把一句话硬劈成半截装打字，禁止发“稍等/让我想想”等装思考停顿的空气泡。\n"
        f"4. 动态控制条数：触发多气泡时按内容深度自然控制在 {min_bubbles} 到 {max_bubbles} 条，"
        f"不要默认只发最低 {min_bubbles} 条，也不要超过 {max_bubbles} 条刷屏。"
    )


def build_reply_rhythm(
    *,
    agent_id: str,
    contact_id: str,
    turn_key: str,
    query: str = "",
    settings: ReplyRhythmSettings | None = None,
) -> str:
    """按策略判断并生成本轮 `<reply-rhythm>` 正文；未激活时返回空字符串。"""
    cfg = resolve_reply_rhythm_settings(settings)
    if not should_activate_reply_rhythm(
        agent_id=agent_id,
        contact_id=contact_id,
        turn_key=turn_key,
        query=query,
        settings=cfg,
    ):
        return ""
    return render_reply_rhythm_directive(min_bubbles=cfg.min_bubbles, max_bubbles=cfg.max_bubbles)
